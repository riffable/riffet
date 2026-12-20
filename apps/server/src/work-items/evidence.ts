import { CHANGES_BUDGET, OUTPUT_BUDGET, SESSION_REFERENCE_BUDGET, type WorkbenchEvent, type WorkItemCommand, type WorkItemEvidence, type WorkItemEvidenceCursor, type WorkItemFileEvidence, type WorkItemOutputSnapshot, type WorkItemVersionRef } from '../../../../packages/contracts/src/index.js';
import { toolFileChanges } from '../../../../packages/timeline/src/lineDiff.js';
import { projectEvents } from '../../../../packages/timeline/src/projectEvents.js';
import type { ChangesFile, ChangesPort } from '../changes/client.js';
import { laneOfKey, type Journal } from '../journal/journal.js';
import { fingerprint } from '../store/shared.js';
import { normalizeOutputPath } from '../timeline/outputs.js';

const MAX_COMMANDS = 30;
const MAX_FILES = 200;
const COMMAND_CHARS = 300;

interface ToolData {
  kind?: unknown; status?: unknown; title?: unknown; command?: unknown; exitCode?: unknown;
  rawInput?: unknown; locations?: unknown; content?: unknown; jobResult?: unknown;
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

/** The first text block of a tool result, where several CLIs put "Exit code N". */
function firstText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  for (const block of content) {
    const text = record(record(block)?.content)?.text;
    if (typeof text === 'string') return text;
  }
  return '';
}

/**
 * What one command came to, from what its CLI reported: Codex and TraeX give `exitCode`, Cursor a
 * job result; Claude Code starts a failed result with "Exit code N" and Antigravity says "exited with
 * code N". Anything else is the CLI's own success or failure.
 */
export function commandResult(data: ToolData): Pick<WorkItemCommand, 'result' | 'exitCode'> | undefined {
  const code = typeof data.exitCode === 'number' ? data.exitCode
    : typeof record(data.jobResult)?.exitCode === 'number' ? record(data.jobResult)!.exitCode as number
      : undefined;
  if (code !== undefined) return { result: code === 0 ? 'ok' : 'failed', exitCode: code };
  if (data.status === 'completed') return { result: 'ok' };
  if (data.status !== 'failed') return undefined;
  const said = /^Exit code (\d+)/.exec(firstText(data.content)) ?? /exited with code (\d+)/.exec(firstText(data.content));
  return said ? { result: 'failed', exitCode: Number(said[1]) } : { result: 'failed' };
}

function commandText(data: ToolData): string | undefined {
  const raw = typeof data.command === 'string' ? data.command
    : typeof record(data.rawInput)?.command === 'string' ? record(data.rawInput)!.command as string
      : typeof data.title === 'string' ? data.title : undefined;
  const text = raw?.trim();
  return text ? (text.length > COMMAND_CHARS ? `${text.slice(0, COMMAND_CHARS)}…` : text) : undefined;
}

/** Programs that only look: a command made of nothing else shows the reviewer nothing about the result. */
const LOOKING = new Set(['ls', 'cat', 'head', 'tail', 'less', 'grep', 'rg', 'ag', 'find', 'fd', 'tree', 'wc', 'pwd', 'cd', 'echo', 'printf', 'stat', 'file', 'which', 'type', 'nl', 'diff', 'true', 'sleep']);
const LOOKING_GIT = new Set(['status', 'diff', 'log', 'show', 'branch', 'rev-parse', 'ls-files', 'blame', 'remote']);

/** Whether every step of [command] only reads (`ls && cat a`, `git status; git diff`, `sed -n 1,9p a`). */
export function onlyLooks(command: string): boolean {
  // Quoted text is an argument, never a step: `grep "a\|b" src | wc -l` is two steps.
  const bare = command.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, 'ARG');
  return bare.split(/&&|\|\||[;|\n]/).every((step) => {
    const words = step.trim().split(/\s+/).filter((word) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word));
    const program = words[0] ?? '';
    if (!program || program.startsWith('2>') || program.startsWith('>')) return true;
    // `git -C dir log`: the subcommand is the first word that is neither an option nor an option's value.
    if (program === 'git') return LOOKING_GIT.has(words.find((word, index) => index > 0 && !word.startsWith('-') && !['-C', '-c'].includes(words[index - 1]!)) ?? '');
    if (program === 'sed') return words.includes('-n') && !words.some((word) => word.startsWith('-i'));
    return LOOKING.has(program);
  });
}

export interface EvidenceSession {
  id: string;
  projectId: string;
  cwd?: string;
}

/**
 * The tool calls touched within a submission's fixed Journal range. Read their earlier start and
 * latest revisions so an update arriving after a submission can still carry the right command.
 */
export function collectEvidence(
  journal: Journal, sessions: readonly EvidenceSession[], since: string, previous?: WorkItemEvidence, retainSnapshots = false,
): WorkItemEvidence {
  const cursors: WorkItemEvidenceCursor[] = [];
  const groups = new Map<string, Map<string, WorkItemFileEvidence['files'][number]>>();
  const commands = new Map<string, WorkItemCommand>();
  const snapshotRefs: WorkItemOutputSnapshot[] = [];
  let filesCollected = 0;
  let remainingBytes = SESSION_REFERENCE_BUDGET.toolScanBytes as number;
  let remainingRows = SESSION_REFERENCE_BUDGET.scanRows as number;
  let incomplete = Boolean(previous && !previous.cursors);
  const previousCursors = new Map(previous?.cursors?.map(cursor => [cursorKey(cursor.sessionId, cursor.lane), cursor]));
  const select = journal.db.prepare(`WITH touched AS (
      SELECT DISTINCT json_extract(payload,'$.data.toolCallId') AS id FROM journal_events
      WHERE session_id=?1 AND seq>?2 AND seq<=?3 AND (?4 IS NULL OR at>=?4)
        AND kind IN ('tool_call','tool_call_update')
    )
    SELECT latest.seq, latest.kind, latest.at, latest.turn_id, latest.payload, latest.blob_ref, b.size AS blob_size
    FROM journal_events first JOIN journal_events latest ON latest.session_id=first.session_id AND latest.seq=(
      SELECT seq FROM journal_events e WHERE e.session_id=first.session_id AND e.native_id=first.native_id AND e.seq<=?5 ORDER BY rev DESC LIMIT 1
    )
    LEFT JOIN blobs b ON b.hash=latest.blob_ref
    WHERE first.session_id=?1 AND first.rev=1 AND first.seq>?6 AND first.seq<=?5 AND latest.kind IN ('tool_call','tool_call_update')
      AND json_extract(latest.payload,'$.data.toolCallId') IN (SELECT id FROM touched)
    ORDER BY first.seq`);
  for (const session of sessions) {
    for (const key of journal.keysOf(session.id)) {
      const lane = laneOfKey(key);
      const head = journal.peek(key);
      if (!lane || !head) continue;
      if (lane.scratch) { incomplete = true; continue; }
      const cursor = { sessionId: session.id, lane: lane.lane, generation: head.generation, seq: head.lastSeq };
      const known = previousCursors.get(cursorKey(session.id, lane.lane));
      previousCursors.delete(cursorKey(session.id, lane.lane));
      const sameGeneration = known?.generation === head.generation;
      if (known && !sameGeneration) incomplete = true;
      cursors.push(cursor);
      const after = sameGeneration ? known.seq : 0;
      if (after === cursor.seq) continue;
      if (!remainingRows || !remainingBytes) { incomplete = true; continue; }
      const lookback = Math.max(0, cursor.seq - SESSION_REFERENCE_BUDGET.scanRows);
      if (lookback > 0) incomplete = true;

      const offset = sameGeneration ? null : since;
      const read = (through: number) => {
        const events: WorkbenchEvent[] = [];
        const rows = select.iterate(key, Math.max(after, lookback), cursor.seq, offset, through, lookback) as Iterable<{
          seq: number; kind: string; at: string; turn_id: string | null; payload: string; blob_ref: string | null; blob_size: number | null;
        }>;
        for (const row of rows) {
          const previewBytes = Buffer.byteLength(row.payload);
          if (!remainingRows || previewBytes > remainingBytes) { incomplete = true; break; }
          remainingRows--;
          const canLoad = row.blob_size !== null && row.blob_size <= SESSION_REFERENCE_BUDGET.toolEventBytes && row.blob_size <= remainingBytes;
          const stored = row.blob_ref && canLoad ? journal.storedRow(key, row.seq) : undefined;
          if (row.blob_ref && (!stored || stored.blobMissing)) incomplete = true;
          remainingBytes -= stored ? Buffer.byteLength(stored.text) : previewBytes;
          let payload: Record<string, unknown> | undefined;
          try { payload = record(JSON.parse(stored?.text ?? row.payload)); } catch { incomplete = true; continue; }
          const data = record(payload?.data);
          if (!data) continue;
          const runId = typeof payload?.runId === 'string' ? payload.runId : row.turn_id;
          events.push({ sequence: row.seq, type: row.kind, createdAt: row.at, sessionId: session.id, data, ...(runId ? { runId } : {}) });
        }
        return projectEvents(events).map(projected => {
          const latest = projected.sourceEvents.reduce((current, event) => event.sequence > current.sequence ? event : current, projected);
          return { ...projected, latestSeq: latest.sequence, lastAt: latest.createdAt };
        });
      };
      const prior = new Map((after > 0 ? read(after) : []).map(call => [call.projectionKey, call.data]));
      for (const call of read(cursor.seq)) {
        if (call.latestSeq <= after || (offset && call.lastAt < offset)) continue;
        const previousData = prior.get(call.projectionKey);
        const before = previousData ? toolFileChanges(previousData) : [];
        const changes = toolFileChanges(call.data).filter(change => !before.some(known => JSON.stringify(known) === JSON.stringify(change)));
        for (const change of changes) {
          const { path, outsideProject } = normalizeOutputPath(change.path, session.cwd);
          if (!path || outsideProject) continue;
          let files = groups.get(session.projectId);
          if (!files) { files = new Map(); groups.set(session.projectId, files); }
          const existing = files.get(path);
          if (!existing && filesCollected >= MAX_FILES) { incomplete = true; continue; }
          if (!existing) filesCollected++;
          files.set(path, { path, ...(change.observed || existing?.observed ? { observed: true } : {}) });
          if (retainSnapshots) {
            if (change.preHash === undefined || change.postHash === undefined || snapshotRefs.length >= OUTPUT_BUDGET.maxOutputs) {
              incomplete = true;
            } else if (change.preHash !== change.postHash) {
              snapshotRefs.push({
                projectId: session.projectId, sessionId: session.id, lane: lane.lane,
                generation: head.generation, seq: call.latestSeq, toolCallId: String(call.data.toolCallId),
                path, preHash: change.preHash, postHash: change.postHash,
                ...(change.observed ? { observed: true } : {}),
              });
            }
          }
        }
        if (call.data.kind !== 'execute') continue;
        const command = commandText(call.data);
        const result = commandResult(call.data);
        if (!command || !result || (!changes.length && onlyLooks(command))) continue;
        const previousResult = previousData && commandResult(previousData);
        if (!changes.length && previousResult && previousResult.result === result.result && previousResult.exitCode === result.exitCode && commandText(previousData) === command) continue;
        const known = commands.get(command);
        if (known && known.at > call.lastAt) continue;
        commands.set(command, { command, ...result, sessionId: session.id, at: call.lastAt });
        if (commands.size > MAX_COMMANDS) {
          const oldest = [...commands.values()].sort((a, b) => a.at.localeCompare(b.at))[0]!;
          commands.delete(oldest.command);
        }
      }
    }
  }
  if (previousCursors.size) incomplete = true;
  const fileGroups = Array.from(groups, ([projectId, files]) => ({ projectId, files: [...files.values()].sort((a, b) => a.path.localeCompare(b.path)) }));
  return {
    files: [...new Set(fileGroups.flatMap(group => group.files.map(file => file.path)))].sort(),
    commands: [...commands.values()].sort((a, b) => a.at.localeCompare(b.at)),
    fileGroups, cursors, ...(incomplete ? { incomplete: true } : {}),
    ...(snapshotRefs.length ? { snapshotRefs } : {}),
  };
}

function cursorKey(sessionId: string, lane: string): string { return `${sessionId}\u0000${lane}`; }

export async function freezeEvidence(
  changes: Pick<ChangesPort, 'freeze' | 'lookupRequest'>,
  journal: Journal,
  workItemId: string,
  submissionId: string,
  evidence: WorkItemEvidence,
  allowed: (source: WorkItemOutputSnapshot) => boolean,
  prepare: (projectId: string, requestId: string) => void,
): Promise<{ versions: WorkItemVersionRef[]; incomplete: boolean }> {
  const versions: WorkItemVersionRef[] = [];
  let incomplete = Boolean(evidence.incomplete);
  const groups = new Map<string, WorkItemOutputSnapshot[]>();
  for (const source of evidence.snapshotRefs ?? []) {
    const group = groups.get(source.projectId);
    if (group) group.push(source);
    else groups.set(source.projectId, [source]);
  }
  for (const [projectId, group] of groups) {
    let files = new Map<string, ChangesFile>();
    let references: WorkItemOutputSnapshot[] = [];
    let bytes = 0;
    let start = 0;
    const flush = async () => {
      if (!files.size) return;
      const requestId = `${submissionId}:${start}:${fingerprint(references)}`;
      const workspaceId = workItemVersionWorkspace(workItemId, projectId);
      try {
        prepare(projectId, requestId);
        const result = await changes.freeze({
          workspaceId, requestId,
          files: [...files.values()],
          meta: { workItemId, projectId, submissionId, sources: references },
        }).catch(() => changes.lookupRequest?.(workspaceId, requestId));
        if (result) versions.push({ id: result.id, projectId, requestId, sourceSessionIds: [...new Set(references.map(source => source.sessionId))] });
        incomplete ||= !result?.complete;
      } catch {
        incomplete = true;
      }
      files = new Map();
      references = [];
      bytes = 0;
    };
    for (const [index, source] of group.entries()) {
      if (!allowed(source)) { incomplete = true; continue; }
      const snapshot = (hash: string | null): Buffer | null | undefined => {
        if (hash === null) return null;
        const result = journal.sessionBlob(source.sessionId, hash);
        const content = result?.bytes();
        return content?.length === result?.size ? content : undefined;
      };
      const before = snapshot(source.preHash);
      const after = snapshot(source.postHash);
      if (before === undefined || after === undefined) { incomplete = true; continue; }
      const file: ChangesFile = {
        path: source.path, before: null, after: null,
        ...(before !== null ? { beforeBase64: before.toString('base64') } : {}),
        ...(after !== null ? { afterBase64: after.toString('base64') } : {}),
      };
      // Reserve space for the request envelope, provenance and framing alongside the file bodies.
      const size = Buffer.byteLength(JSON.stringify(file)) + Buffer.byteLength(JSON.stringify(source));
      if (files.has(source.path) || bytes + size > CHANGES_BUDGET.maxFrameBytes / 2) await flush();
      if (!files.size) start = index;
      files.set(source.path, file);
      references.push(source);
      bytes += size;
    }
    await flush();
  }
  return { versions, incomplete };
}

export function workItemVersionWorkspace(workItemId: string, projectId: string): string { return `task:${workItemId}:${projectId}`; }
