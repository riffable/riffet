import { realpathSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { NativeWorkbenchEvent } from '@contracts';
import {
  AppError, captureTranscriptFile, projectTranscript, transcriptChunks, transcriptLines,
  type Projection, type TranscriptFileStamp, type TranscriptLine,
} from '@riffet/plugin-api/kit';
import { SERVER_BUDGET } from '@contracts';
import { droidSubagentReport, isDroidPrompt, isHiddenMessage, messageFromJsonl, projectDroidMessage, projectDroidTurnEnd, type DroidMessage, type DroidProjectionOptions } from './events.js';

const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface DroidTurnOutcome { reason: string; lastSeq?: number; createdAt: string }

/** One session file, reduced to the branch Droid would resume. */
export interface DroidTranscript {
  path: string;
  title?: string;
  cwd?: string;
  /** Root-to-leaf messages of the active branch, hidden ones included. */
  chain: DroidMessage[];
  /** Turn outcomes by turn id, each remembering the highest `seq` written before it. */
  outcomes: Map<string, DroidTurnOutcome>;
  /** Highest `seq` in the file: where the next live message continues. */
  lastSeq?: number;
  generation: string;
}

export interface DroidSessionSettings {
  model?: string;
  reasoningEffort?: string;
  autonomyLevel?: string;
  interactionMode?: string;
}

export function validateDroidSessionId(value: string): void {
  if (!SAFE_SESSION_ID.test(value)) throw new AppError('INVALID_NATIVE_SESSION_ID', 'Droid session id is invalid', 400);
}

export function droidSessionsRoot(): string {
  return join(homedir(), '.factory', 'sessions');
}

/** Droid names a project's directory after its real path with every `/` turned into `-`. */
export function droidProjectSessionDir(cwd: string, root = droidSessionsRoot()): string {
  let real = resolve(cwd);
  try { real = realpathSync(real); } catch { /* a missing workspace still has a predictable name */ }
  return join(root, real.replace(/[\\/]/g, '-'));
}

/** Session ids with a located transcript path; the FIFO cap keeps a long-lived process from retaining every session ever opened. */
const LOCATED_LIMIT = 256;
// perf-rules: allow bounded at LOCATED_LIMIT (256) session ids, oldest first; an evicted id simply rescans the session directories on next read
const located = new Map<string, string>();

/** The JSONL file of a session, or `undefined` when Droid has not written one. */
export async function findDroidTranscript(nativeSessionId: string, cwd: string, root = droidSessionsRoot(), signal?: AbortSignal): Promise<string | undefined> {
  signal?.throwIfAborted();
  validateDroidSessionId(nativeSessionId);
  const remembered = located.get(nativeSessionId);
  if (remembered && await exists(remembered)) { signal?.throwIfAborted(); return remembered; }
  const candidates = [join(droidProjectSessionDir(cwd, root), `${nativeSessionId}.jsonl`)];
  try {
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (entry.isDirectory()) candidates.push(join(root, entry.name, `${nativeSessionId}.jsonl`));
    }
  } catch { /* no sessions directory yet */ }
  for (const candidate of candidates) {
    signal?.throwIfAborted();
    if (!await exists(candidate)) continue;
    signal?.throwIfAborted();
    located.set(nativeSessionId, candidate);
    while (located.size > LOCATED_LIMIT) located.delete(located.keys().next().value!);
    return candidate;
  }
  signal?.throwIfAborted();
  return undefined;
}

async function exists(path: string): Promise<boolean> {
  try { return (await stat(path)).isFile(); } catch { return false; }
}

const droidBlockMetadata = {
  type: true, id: true, name: true, tool_use_id: true, toolUseId: true, is_error: true, isError: true,
  mediaType: true, mimeType: true, source: { media_type: true },
} as const;

const droidRecordMetadata = {
  type: true, id: true, parentId: true, seq: true, timestamp: true,
  cwd: true, title: true, turnId: true, reason: true,
  message: { role: true, visibility: true, content: { '*': droidBlockMetadata } },
} as const satisfies Record<string, Projection>;

/** A tool may write a very large result in a single row. Keep its identity and result status. */
export async function projectOversizedDroidRecord(path: string, line: TranscriptLine, stamp: TranscriptFileStamp, signal?: AbortSignal, allowAppend = false): Promise<Record<string, unknown> | undefined> {
  const range = { stamp, start: line.start, end: line.end, signal, allowAppend };
  const read = async (schema: Record<string, Projection>) => {
    let row: Record<string, unknown> | undefined;
    for await (const result of projectTranscript(transcriptChunks(path, range), schema, { maxRowBytes: SERVER_BUDGET.transcriptLineBytes, includeUnterminated: true })) {
      if (result.overflow) throw new AppError('NATIVE_HISTORY_TOO_LARGE', 'A Droid history record exceeds the read limit', 413);
      row = result.row;
    }
    return row;
  };
  const row = await read(droidRecordMetadata);
  const message = messageFromJsonl(row);
  if (!message || isHiddenMessage(message) || (!isDroidPrompt(message) && message.role !== 'assistant' && message.visibility !== 'user_only')) return row;
  return read({ ...droidRecordMetadata, message: { ...droidRecordMetadata.message, content: { '*': { ...droidBlockMetadata, text: true } } } });
}

// perf-rules: allow FIFO-capped at 32 transcripts or SERVER_BUDGET.parsedTranscriptBytes total; the oldest entries are evicted after each write
const parsed = new Map<string, { stamp: TranscriptFileStamp; bytes: number; transcript: DroidTranscript }>();

/** Parses a stable file; only normal runtime reads reuse the bounded cache. */
export async function readDroidTranscript(
  path: string,
  nativeSessionId: string,
  options: { share?: boolean; messagesOnly?: boolean; signal?: AbortSignal } = {},
): Promise<DroidTranscript> {
  options.signal?.throwIfAborted();
  const stamp = await captureTranscriptFile(path);
  options.signal?.throwIfAborted();
  const key = `${path}\0${nativeSessionId}`;
  const cached = !options.share && parsed.get(key);
  if (cached && cached.stamp.dev === stamp.dev && cached.stamp.ino === stamp.ino
    && cached.stamp.size === stamp.size && cached.stamp.mtimeMs === stamp.mtimeMs && cached.stamp.ctimeMs === stamp.ctimeMs) return cached.transcript;
  const tooLarge = () => new AppError(options.share ? 'SHARE_HISTORY_TOO_LARGE' : 'NATIVE_HISTORY_TOO_LARGE', 'The Droid conversation history exceeds the read limit', 413);
  const entries: unknown[] = [];
  let bytes = 0;
  for await (const line of transcriptLines(path, { stamp, signal: options.signal, includeUnterminated: true })) {
    let item: Record<string, unknown> | undefined;
    if (line.text === undefined) {
      try { item = await projectOversizedDroidRecord(path, line, stamp, options.signal); }
      catch (error) {
        if (error instanceof AppError && error.code === 'NATIVE_HISTORY_TOO_LARGE') throw tooLarge();
        throw error;
      }
      if (options.share && !item && line.terminated) throw new AppError('SHARE_HISTORY_UNAVAILABLE', 'The Droid conversation history contains a corrupted record', 409);
      const message = messageFromJsonl(item);
      if (options.share && !options.messagesOnly && message && !isHiddenMessage(message)) throw tooLarge();
    } else {
      if (!line.text.trim()) continue;
      try { item = historyRecord(JSON.parse(line.text)); }
      catch {
        if (options.share && line.terminated) {
          throw new AppError('SHARE_HISTORY_UNAVAILABLE', 'The Droid conversation history contains a corrupted record', 409);
        }
        continue;
      }
    }
    if (!item) continue;
    if (item.type === 'message') {
      const message = messageFromJsonl(item);
      const body = historyRecord(item.message);
      if (!message || !body) continue;
      if (isHiddenMessage(message)) body.content = [];
      else if (options.messagesOnly) {
        body.content = message.content.map(value => {
          const block = historyRecord(value);
          if (block?.type === 'text') return { type: 'text', text: block.text };
          if (block?.type === 'image' && message.role === 'user') return { type: 'image', mediaType: block.mediaType ?? block.mimeType, source: { media_type: historyRecord(block.source)?.media_type } };
          // A user-role tool result still keeps its role in the native branch, but must not turn into a prompt.
          if (block?.type === 'tool_result') {
            const report = typeof block.content === 'string' ? droidSubagentReport(block.content) : undefined;
            return {
              type: 'tool_result', tool_use_id: block.tool_use_id, toolUseId: block.toolUseId, is_error: block.is_error, isError: block.isError,
              ...(report ? { content: `session_id: ${report.childId}\n` } : {}),
            };
          }
          if (block?.type === 'tool_use') return { type: 'tool_use', id: block.id, name: block.name };
          if (block?.type === 'thinking') return { type: 'thinking', thinking: block.thinking ? '…' : undefined };
          return null; // Preserve the native content index in projected message ids.
        });
      }
      const { id, parentId, seq, timestamp } = item;
      item = { type: item.type, id, parentId, seq, timestamp, message: { role: body.role, content: body.content, visibility: body.visibility } };
    } else if (!['session_start', 'agent_turn_outcome', 'session_title_updated'].includes(String(item.type))) continue;
    bytes += Buffer.byteLength(JSON.stringify(item));
    if (bytes > (options.share ? SERVER_BUDGET.shareTranscriptBytes : SERVER_BUDGET.parsedTranscriptBytes)
      || entries.length >= SERVER_BUDGET.transcriptIndexEntries) throw tooLarge();
    entries.push(item);
  }
  const transcript = parseDroidEntries(entries, path, nativeSessionId);
  if (!options.share) {
    parsed.delete(key);
    parsed.set(key, { stamp, bytes, transcript });
    let held = 0;
    for (const entry of parsed.values()) held += entry.bytes;
    while (parsed.size > 32 || held > SERVER_BUDGET.parsedTranscriptBytes) {
      const [oldest, entry] = parsed.entries().next().value!;
      held -= entry.bytes;
      parsed.delete(oldest);
    }
  }
  return transcript;
}

function historyRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function parseDroidTranscript(content: string, path: string, nativeSessionId: string): DroidTranscript {
  return parseDroidEntries((function* () {
    for (const line of content.split('\n')) {
      if (!line.trim()) continue;
      try { yield JSON.parse(line); } catch { /* a partial append */ }
    }
  })(), path, nativeSessionId);
}

export function parseDroidEntries(records: Iterable<unknown>, path: string, nativeSessionId: string): DroidTranscript {
  const byId = new Map<string, DroidMessage>();
  const outcomes = new Map<string, DroidTurnOutcome>();
  let leaf: DroidMessage | undefined;
  let lastSeq: number | undefined;
  let lastTime = new Date(0).toISOString();
  let title: string | undefined;
  let cwd: string | undefined;
  for (const value of records) {
    const entry = value !== null && typeof value === 'object' ? value as Record<string, unknown> : undefined;
    if (!entry) continue;
    if (entry.type === 'session_start') {
      if (typeof entry.title === 'string') title = entry.title;
      if (typeof entry.cwd === 'string') cwd = entry.cwd;
      continue;
    }
    if (entry.type === 'agent_turn_outcome') {
      if (typeof entry.turnId === 'string' && typeof entry.reason === 'string') {
        outcomes.set(entry.turnId, { reason: entry.reason, createdAt: lastTime, ...(lastSeq !== undefined ? { lastSeq } : {}) });
      }
      continue;
    }
    if (entry.type === 'session_title_updated' && typeof entry.title === 'string') {
      title = entry.title;
      continue;
    }
    const message = messageFromJsonl(entry);
    if (!message) continue;
    byId.set(message.id, message);
    leaf = message;
    lastTime = message.createdAt;
    if (message.seq !== undefined) lastSeq = Math.max(lastSeq ?? message.seq, message.seq);
  }
  const chain: DroidMessage[] = [];
  const seen = new Set<string>();
  for (let current = leaf; current && !seen.has(current.id); current = current.parentId ? byId.get(current.parentId) : undefined) {
    seen.add(current.id);
    chain.push(current);
  }
  chain.reverse();
  return {
    path,
    chain,
    outcomes,
    generation: `${nativeSessionId}:${chain[0]?.id ?? 'empty'}`,
    ...(title ? { title } : {}),
    ...(cwd ? { cwd } : {}),
    ...(lastSeq !== undefined ? { lastSeq } : {}),
  };
}

/** The settings sidecar Droid keeps beside a session file. */
export async function readDroidSessionSettings(transcriptPath: string): Promise<DroidSessionSettings | undefined> {
  try {
    const value = JSON.parse(await readFile(transcriptPath.replace(/\.jsonl$/, '.settings.json'), 'utf8')) as Record<string, unknown>;
    const pick = (key: string) => typeof value[key] === 'string' ? value[key] as string : undefined;
    return {
      ...(pick('model') ? { model: pick('model') } : {}),
      ...(pick('reasoningEffort') ? { reasoningEffort: pick('reasoningEffort') } : {}),
      ...(pick('autonomyLevel') ? { autonomyLevel: pick('autonomyLevel') } : {}),
      ...(pick('interactionMode') ? { interactionMode: pick('interactionMode') } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * The whole chain as events, in order, each turn's outcome right after the last message Droid wrote
 * before it, numbered from 1.
 *
 * @param commandFor - the workbench command a user message answered, when it is known; `false` for a
 *   subagent, whose turns are not workbench runs and so have no outcomes to show.
 */
export function projectDroidChain(
  transcript: DroidTranscript,
  options: Omit<DroidProjectionOptions, 'commandId' | 'runId'>,
  commandFor: ((messageId: string) => { commandId: string; runId?: string } | undefined) | false = () => undefined,
): NativeWorkbenchEvent[] {
  const ended = new Map<number, NativeWorkbenchEvent[]>();
  if (commandFor) {
    for (const message of transcript.chain) {
      const outcome = message.role === 'user' ? transcript.outcomes.get(message.id) : undefined;
      if (!outcome || outcome.lastSeq === undefined) continue;
      const command = commandFor(message.id);
      const event = projectDroidTurnEnd({ turnId: message.id, reason: outcome.reason }, outcome.lastSeq, outcome.createdAt, { ...options, ...(command ? { commandId: command.commandId, ...(command.runId ? { runId: command.runId } : {}) } : {}) });
      if (event) ended.set(outcome.lastSeq, [...ended.get(outcome.lastSeq) ?? [], event]);
    }
  }
  const events: NativeWorkbenchEvent[] = [];
  for (const message of transcript.chain) {
    const command = message.role === 'user' && commandFor ? commandFor(message.id) : undefined;
    events.push(...projectDroidMessage(message, { ...options, ...(command ? { commandId: command.commandId, ...(command.runId ? { runId: command.runId } : {}) } : {}) }));
    if (message.seq !== undefined) events.push(...ended.get(message.seq) ?? []);
  }
  return events.map((event, index) => ({ ...event, sequence: index + 1 }));
}
