import type { NativeWorkbenchEvent, Session } from '../../../../../packages/contracts/src/index.js';
import { SERVER_BUDGET } from '../../../../../packages/contracts/src/budgets.js';
import { SHARE_MAX_CHILDREN, shareChildReferences, shareUnavailable } from '../../../../../packages/plugin-api/src/kit/share-read.js';
import { AppError } from '../../errors.js';
import { projectTranscript } from '../shared/context-transcript.js';
import { shareModelInfo } from '../shared/share-model.js';
import { captureTranscriptFile, inheritedBytes, transcriptChunks, transcriptLines, type TranscriptFileStamp } from '../shared/transcript-file.js';
import type { NativeShareReadOptions, NativeShareTranscript } from '../types.js';
import { ClaudeActivities } from './activity.js';
import { claudeReadingProjection, trimClaudeReadingRow } from './context-transcript.js';
import { applyClaudeTurnBoundary, type Turn } from './lane-read.js';
import { mapRow, type ClaudeTranscriptHooks, type MapperState } from './row-mapper.js';
import { CLAUDE_TURN_FAILED, claudeRowSignals, leadingRowType, MAPPED_TYPES, parseRow, string, subagentSettles, subagentWake, type ClaudeRow } from './rows.js';
import { ClaudeSubagentDiscovery } from './subagents.js';
import { findClaudeTranscript } from './transcript-files.js';

const tooLarge = () => new AppError('SHARE_HISTORY_TOO_LARGE', 'The Claude Code conversation history exceeds the read limit', 413);
const historyChanged = () => new AppError('NATIVE_HISTORY_CHANGED', 'The Claude Code conversation history changed during the read', 409);

function sameStamp(left: TranscriptFileStamp, right: TranscriptFileStamp): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size
    && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
}

interface ShareRead {
  signal: AbortSignal;
  messagesOnly?: boolean;
  rowBytes: number;
  stamps: Map<string, TranscriptFileStamp>;
}

function keepStamp(read: ShareRead, file: string, stamp: TranscriptFileStamp): void {
  const before = read.stamps.get(file);
  if (before && !sameStamp(before, stamp)) throw historyChanged();
  read.stamps.set(file, stamp);
}

/** Map each committed row once. A reading share projects oversized rows without allocating inline media or tool payloads. */
async function readRows(read: ShareRead, file: string, stamp: TranscriptFileStamp, start: number, cursor: { line: number }, take: (row: ClaudeRow, line: number) => void): Promise<boolean> {
  keepStamp(read, file, stamp);
  let committed = false;
  let since = performance.now();
  for await (const line of transcriptLines(file, { stamp, start, signal: read.signal })) {
    committed = true;
    if (performance.now() - since >= 25) {
      await new Promise<void>(resolve => setImmediate(resolve));
      read.signal.throwIfAborted();
      since = performance.now();
    }
    const prefix = line.prefix ?? line.text?.slice(0, SERVER_BUDGET.transcriptIdChars) ?? '';
    const type = leadingRowType(prefix);
    if (type && (!MAPPED_TYPES.has(type) || type === 'api-request')) { cursor.line++; continue; }
    if (line.text === '') continue;
    const index = ++cursor.line;
    let row: ClaudeRow | undefined;
    if (line.text !== undefined) row = parseRow(line.text, true);
    else {
      if (!read.messagesOnly) throw tooLarge();
      const chunks = transcriptChunks(file, { stamp, start: line.start, end: line.end, signal: read.signal });
      for await (const projected of projectTranscript(chunks, claudeReadingProjection, { maxRowBytes: SERVER_BUDGET.transcriptLineBytes })) {
        if (projected.overflow) throw tooLarge();
        row = projected.row as ClaudeRow | undefined;
      }
      if (!row) throw tooLarge();
    }
    if (!row?.type || !MAPPED_TYPES.has(row.type) || row.type === 'api-request') continue;
    if (read.messagesOnly) trimClaudeReadingRow(row);
    read.rowBytes += Buffer.byteLength(JSON.stringify(row));
    if (read.rowBytes > SERVER_BUDGET.parsedTranscriptBytes) throw tooLarge();
    take(row, index);
  }
  return committed;
}

const mapperState = (): MapperState => ({ turnAt: '', calls: new Map(), tasks: new Map() });
const append = (events: NativeWorkbenchEvent[], event: Omit<NativeWorkbenchEvent, 'sequence'>) =>
  events.push({ ...event, sequence: events.length + 1 });

function readMain(session: Session, events: NativeWorkbenchEvent[], modelInfo: NonNullable<NativeShareTranscript['modelInfo']>) {
  const mapper = { ...mapperState(), activities: new ClaudeActivities(session.id) };
  const parents = new Map<string, string>();
  const seen = new Set<string>();
  let turn: Turn | undefined;
  const hooks: ClaudeTranscriptHooks = { unbounded: true, onMessageModel(id, model) {
    const info = shareModelInfo(model, 'claude', 'history');
    if (info) modelInfo[id] = info;
  } };
  return (row: ClaudeRow, line: number, nativeId: string) => {
    if (row.isSidechain === true || row.agentId !== undefined) return;
    const signals = claudeRowSignals(row, parents, turn?.p);
    for (const event of mapRow(row, line, session, mapper, hooks)) append(events, event);
    for (const signal of signals) {
      if (signal.type === 'prompt') {
        const promptId = signal.promptId;
        if (promptId && seen.has(promptId)) continue;
        if (promptId) seen.add(promptId);
        turn = { k: promptId ?? `claude-turn:${signal.uuid ?? `line-${line}`}`, open: true,
          ...(promptId ? { p: promptId } : {}), ...(signal.compact ? { c: 1 } : {}), ...(signal.slash ? { s: 1 } : {}) };
      }
      if (!turn) continue;
      const ended = applyClaudeTurnBoundary(turn, signal);
      if (!ended) continue;
      // A local command or compaction has its own activity row. The share needs transcript turn outcomes.
      const turnId = turn.p;
      turn = undefined;
      if (!turnId || signal.type !== 'turn_end') continue;
      const type = ended.status === 'completed' ? 'run_completed' : ended.status === 'failed' ? 'run_failed' : 'run_cancelled';
      append(events, {
        sessionId: session.id, nativeId: `claude:${session.nativeSessionId}:${string(row.uuid) ?? `line-${line}`}:turn-end`,
        nativeTurnId: turnId, createdAt: string(row.timestamp) ?? session.updatedAt, type,
        data: { nativeSessionId: string(row.sessionId) ?? nativeId,
          ...(type === 'run_cancelled' ? { reason: 'Claude confirmed that the turn was interrupted.' } : {}),
          ...(type === 'run_failed' ? { error: ended.error ?? CLAUDE_TURN_FAILED } : {}) },
      });
    }
  };
}

async function readChild(read: ShareRead, file: string, agentId: string, session: Session): Promise<NativeWorkbenchEvent[] | undefined> {
  const stamp = await captureTranscriptFile(file).catch(() => undefined);
  if (!stamp) return undefined;
  const mapper = mapperState(), events: NativeWorkbenchEvent[] = [];
  let settled = false;
  const before = read.rowBytes;
  try {
    await readRows(read, file, stamp, 0, { line: 0 }, (row, line) => {
      if (row.agentId !== undefined && row.agentId !== agentId) return;
      if (settled && subagentWake(row)) {
        mapper.turnId = `claude-turn:${string(row.uuid) ?? `line-${line}`}`;
        mapper.turnAt = string(row.timestamp) ?? mapper.turnAt;
        settled = false;
      }
      settled = subagentSettles(row) ?? settled;
      // Child rounds use the mapper's run id. Some Claude versions stamp every row with the parent's prompt id.
      for (const { nativeTurnId: _parentTurn, ...event } of mapRow(row, line, session, mapper, { unbounded: true }, true)) append(events, event);
    });
  } catch (error) {
    read.signal.throwIfAborted();
    if (error instanceof AppError && ['NATIVE_HISTORY_CHANGED', 'SHARE_HISTORY_TOO_LARGE'].includes(error.code)) throw error;
    read.rowBytes = before;
    return undefined;
  }
  return events;
}

async function verifyStamps(read: ShareRead): Promise<void> {
  for (const [file, before] of read.stamps) {
    read.signal.throwIfAborted();
    const after = await captureTranscriptFile(file).catch(() => undefined);
    if (!after || !sameStamp(before, after)) throw historyChanged();
  }
  read.signal.throwIfAborted();
}

/** On-demand projection of a stable native history. It holds no runtime cursor or execution state. */
export async function readClaudeShare(session: Session, configDir: string, options: NativeShareReadOptions = {}): Promise<NativeShareTranscript> {
  const deadline = AbortSignal.timeout(SERVER_BUDGET.transcriptReadMs);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  signal.throwIfAborted();
  if (!session.nativeSessionId) return { events: [], subagents: [] };
  const files: { id: string; file: string }[] = [];
  for (const id of [...(session.previousNativeSessionIds ?? []), session.nativeSessionId]) {
    const file = await findClaudeTranscript(configDir, id, undefined, signal);
    signal.throwIfAborted();
    if (!file) throw shareUnavailable('The Claude Code conversation history file is incomplete');
    files.push({ id, file });
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    signal.throwIfAborted();
    const read: ShareRead = { signal, messagesOnly: options.messagesOnly, rowBytes: 0, stamps: new Map() };
    const modelInfo: NonNullable<NativeShareTranscript['modelInfo']> = Object.create(null);
    const events: NativeWorkbenchEvent[] = [], subagents: NativeShareTranscript['subagents'] = [], warnings: string[] = [];
    try {
      for (const { file } of files) keepStamp(read, file, await captureTranscriptFile(file).catch(() => { throw historyChanged(); }));
      const take = readMain(session, events, modelInfo), cursor = { line: 0 };
      let committed = false;
      for (const { id, file } of files) {
        const stamp = read.stamps.get(file)!;
        committed = await readRows(read, file, stamp, inheritedBytes(session, id, stamp.size), cursor, (row, line) => take(row, line, id)) || committed;
      }
      if (!committed) throw shareUnavailable('The Claude Code conversation history could not be parsed');
      if (!options.messagesOnly) {
        const discovery = new ClaudeSubagentDiscovery();
        let remaining = SHARE_MAX_CHILDREN;
        for (const { file } of files) {
          if (remaining === 0) break;
          const children = await discovery.read(file, signal, false, (path, stamp) => keepStamp(read, path, stamp));
          const candidates = new Map(children.map(child => [child.toolUseId, child]));
          for (const child of candidates.values()) {
            if (remaining === 0) { warnings.push('部分子 Agent 的历史不可用'); break; }
            remaining--;
            const childEvents = await readChild(read, child.file, child.agentId, session);
            if (childEvents) subagents.push({ toolCallId: child.toolUseId, agentId: child.agentId,
              ...(child.info.subagentType ? { subagentType: child.info.subagentType } : {}), events: childEvents });
          }
        }
        const loaded = new Set(subagents.map(child => child.agentId));
        for (const child of shareChildReferences(events)) if (!loaded.has(child.agentId)) warnings.push(`子 Agent ${child.agentId} 的历史不可用`);
      }
      await verifyStamps(read);
      return { events, subagents, warnings, modelInfo };
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof AppError && error.code === 'NATIVE_HISTORY_CHANGED') continue;
      if (error instanceof AppError && ['SHARE_HISTORY_TOO_LARGE', 'SHARE_HISTORY_UNAVAILABLE'].includes(error.code)) throw error;
      throw shareUnavailable('The Claude Code conversation history could not be parsed');
    }
  }
  throw new AppError('SHARE_HISTORY_CHANGED', 'The conversation is still being written; try sharing again shortly', 409);
}
