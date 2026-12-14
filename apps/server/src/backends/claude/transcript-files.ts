import { randomUUID } from 'node:crypto';
import { mkdir, open, opendir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { canonicalPath } from '@riffet/plugin-api/kit';
import { SERVER_BUDGET } from '../../../../../packages/contracts/src/budgets.js';
import { transcriptLines } from '../shared/transcript-file.js';
import { INTERRUPTED_MARKER, isTranscriptOnly, promptIdOf, record, rowText, type ClaudeRow } from './rows.js';

/** Search only Claude's own project transcript directory for an exact native UUID. */
export async function findClaudeTranscript(configDir: string, nativeSessionId: string, cwd?: string, signal?: AbortSignal): Promise<string | undefined> {
  signal?.throwIfAborted();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(nativeSessionId)) return undefined;
  const projectRoot = join(configDir, 'projects');
  const fileIn = async (directory: string) => {
    const path = join(projectRoot, directory, `${nativeSessionId}.jsonl`);
    return stat(path).then(info => info.isFile() ? path : undefined, () => undefined);
  };
  // Imported conversations can live under another cwd.
  if (cwd) {
    const canonicalSlug = claudeProjectSlug(await canonicalPath(cwd));
    const local = await fileIn(canonicalSlug);
    if (local) return local;
    const rawSlug = claudeProjectSlug(cwd);
    if (rawSlug !== canonicalSlug) {
      const rawLocal = await fileIn(rawSlug);
      if (rawLocal) return rawLocal;
    }
  }
  const directories = await opendir(projectRoot).catch(() => undefined);
  if (!directories) return undefined;
  for await (const entry of directories) {
    signal?.throwIfAborted();
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const found = await fileIn(entry.name);
    if (found) return found;
  }
  return undefined;
}

function claudeProjectSlug(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9-]/g, '-');
}

/**
 * Extracts a raw Claude row UUID from Riffet's persisted event/turn identifiers:
 * - `claude:<nativeSessionId>:<uuid>[:<part>]` (from `row-mapper.ts` / `transcript-source.ts`)
 * - `claude-turn:<uuid>` (fallback turn id when a row has no `promptId`)
 */
function normalizeClaudeRowUuid(value: string | undefined, sourceNativeSessionId: string): string | undefined {
  if (!value) return undefined;
  const prefix = `claude:${sourceNativeSessionId}:`;
  if (value.startsWith(prefix)) {
    const rest = value.slice(prefix.length);
    return rest.split(':')[0] || undefined;
  }
  if (value.startsWith('claude-turn:')) return value.slice('claude-turn:'.length) || undefined;
  return value;
}

function isClaudeHumanTurnRow(row: ClaudeRow): boolean {
  if (row.type !== 'user' || row.isMeta === true || row.isSidechain === true || row.agentId !== undefined
    || row.isCompactSummary === true || isTranscriptOnly(row)) return false;
  const content = record(row.message)?.content;
  if (Array.isArray(content) && content.some(block => record(block)?.type === 'tool_result')) return false;
  const text = rowText(content);
  if (text.startsWith(INTERRUPTED_MARKER)) return false;
  return true;
}

/**
 * Clones a Claude Code JSONL transcript into a new UUID session under `configDir/projects/...`,
 * optionally truncated through the turn matching `upToNativeTurnId` (`promptId` or `claude-turn:<uuid>`)
 * or `upToNativeMessageId` (`uuid` or `claude:<sid>:<uuid>:<part>`). Rewrites `sessionId` and `cwd`
 * on each copied row so Claude CLI resumes it cleanly as an independent conversation. `bytes` is the
 * size of the copy: the CLI appends the fork's own rows after it.
 */
export async function forkClaudeTranscript(
  configDir: string,
  sourceNativeSessionId: string,
  sourceCwd: string,
  targetCwd: string,
  options: { upToNativeTurnId?: string; upToNativeMessageId?: string; signal?: AbortSignal } = {},
): Promise<{ nativeSessionId: string; path: string; bytes: number } | undefined> {
  const sourcePath = await findClaudeTranscript(configDir, sourceNativeSessionId, undefined, options.signal);
  if (!sourcePath) return undefined;
  const canonicalSource = await canonicalPath(sourceCwd);
  const canonicalTarget = await canonicalPath(targetCwd);
  const targetDir = canonicalSource === canonicalTarget ? dirname(sourcePath) : join(configDir, 'projects', claudeProjectSlug(canonicalTarget));
  const newSessionId = randomUUID();
  const destPath = join(targetDir, `${newSessionId}.jsonl`);
  const tempPath = `${destPath}.${randomUUID()}.tmp`;
  const turnTarget = options.upToNativeTurnId;
  const turnUuid = normalizeClaudeRowUuid(turnTarget, sourceNativeSessionId);
  const messageUuid = normalizeClaudeRowUuid(options.upToNativeMessageId, sourceNativeSessionId);
  let matched = !turnTarget && !messageUuid;
  let matchedPromptId: string | undefined;
  let bytes = 0;
  let output: Awaited<ReturnType<typeof open>> | undefined;

  try {
    for await (const line of transcriptLines(sourcePath, { signal: options.signal })) {
      if (line.text === undefined) return undefined;
      if (!line.text.trim()) continue;
      let row: ClaudeRow | undefined;
      try { row = record(JSON.parse(line.text)) as ClaudeRow | undefined; }
      catch { continue; }
      if (!row) continue;
      if (matched && (turnTarget || messageUuid) && isClaudeHumanTurnRow(row)
        && (!matchedPromptId || promptIdOf(row) !== matchedPromptId)) break;
      if (!matched && ((turnTarget !== undefined && (promptIdOf(row) === turnTarget || (turnUuid !== undefined && row.uuid === turnUuid)))
        || (messageUuid !== undefined && row.uuid === messageUuid))) {
        matched = true;
        matchedPromptId = promptIdOf(row) ?? (turnTarget && !turnTarget.startsWith('claude-turn:') ? turnTarget : undefined);
      }

      if (typeof row.sessionId === 'string') row.sessionId = newSessionId;
      if (typeof row.cwd === 'string') row.cwd = canonicalTarget;
      const rewritten = JSON.stringify(row) + '\n';
      bytes += Buffer.byteLength(rewritten);
      if (bytes > SERVER_BUDGET.forkTranscriptBytes) return undefined;
      if (!output) {
        await mkdir(targetDir, { recursive: true, mode: 0o700 });
        output = await open(tempPath, 'wx', 0o600);
      }
      await output.writeFile(rewritten);
    }
    if (!output || !matched) return undefined;
    options.signal?.throwIfAborted();
    await output.close();
    await rename(tempPath, destPath);
    return { nativeSessionId: newSessionId, path: destPath, bytes };
  } finally {
    if (output) {
      await output.close().catch(() => undefined);
      await rm(tempPath, { force: true });
    }
  }
}
