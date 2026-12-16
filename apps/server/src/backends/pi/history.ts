import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { canonicalPathSync, isWithinCanonicalSync, samePathSync } from '@riffet/plugin-api/kit';
import { AppError } from '../../errors.js';
import { SERVER_BUDGET } from '../../../../../packages/contracts/src/index.js';
import { captureTranscriptFile, transcriptChunks, transcriptLines, type TranscriptFileStamp, type TranscriptLine } from '../shared/transcript-file.js';
import { projectTranscript, type Projection } from '../shared/context-transcript.js';

/*
 * pi's own session file (docs/PI.md): an append-only JSONL tree. The first line is a session header
 * (`type: "session"`, version 3), every later line is an entry with its own `id` and `parentId`; the
 * last entry is the leaf the conversation would resume from. A read follows that leaf back to the
 * root, so an edited prompt starts another branch without rewriting the history it left.
 */

/** The same characters pi accepts for a session id; the file name adds a timestamp before it. */
const SAFE_SESSION_ID = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const HEADER_BYTES = 64 * 1024;

type RecordValue = Record<string, unknown>;

/** One entry of pi's session tree. Unknown fields stay as pi wrote them; projections read what they need. */
export type PiEntry = {
  id: string;
  parentId?: string | null;
  type: string;
  timestamp: string;
  [key: string]: unknown;
};

/** Token and cost totals over the entries a transcript holds. */
export interface PiUsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: number;
}

/** One pi session file, reduced to the branch pi would resume. */
export interface PiTranscript {
  path: string;
  /** The id in the file header, which is the conversation's stable identity. */
  sessionId: string;
  cwd?: string;
  title?: string;
  leafId?: string;
  /** Every entry read from the file, in append order, hidden ones included. */
  entries: PiEntry[];
  /** Root-to-leaf entries of the active branch, hidden ones included. */
  chain: PiEntry[];
  usage?: PiUsageTotals;
  /** `provider/modelId` of the last model change on the active branch. */
  model?: string;
  thinkingLevel?: string;
  generation: string;
}

export interface PiSessionHeader {
  type: 'session';
  version?: number;
  id: string;
  timestamp: string;
  cwd?: string;
  parentSession?: string;
}

export function validatePiSessionId(value: string): void {
  if (value.length > 200 || !SAFE_SESSION_ID.test(value)) throw new AppError('INVALID_NATIVE_SESSION_ID', 'pi session id is invalid', 400);
}

function expandHome(value: string): string {
  if (value === '~') return homedir();
  return value.startsWith('~/') ? join(homedir(), value.slice(2)) : value;
}

/** Where pi keeps sessions when no profile names another agent directory. */
export function piAgentDir(): string {
  return resolve(expandHome(process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), '.pi', 'agent')));
}

export function piSessionEnvOverride(cwd: string): string | undefined {
  const value = process.env.PI_CODING_AGENT_SESSION_DIR?.trim();
  return value ? resolve(cwd, expandHome(value)) : undefined;
}

async function configuredSessionDirectory(cwd: string, agentDir: string): Promise<string | undefined> {
  for (const file of [join(cwd, '.pi', 'settings.json'), join(agentDir, 'settings.json')]) {
    try {
      const value: unknown = JSON.parse(await readFile(file, 'utf8')).sessionDir;
      if (typeof value === 'string' && value.trim()) return resolve(cwd, expandHome(value.trim()));
    } catch { /* No readable sessionDir setting. */ }
  }
  return undefined;
}

/** pi names a project's session directory after its real path. */
function projectDirectory(cwd: string): string {
  const safe = `--${resolve(cwd).replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`;
  return safe;
}

async function exists(path: string): Promise<boolean> {
  try { return (await stat(path)).isFile(); } catch { return false; }
}

async function directoryExists(path: string): Promise<boolean> {
  try { return (await stat(path)).isDirectory(); } catch { return false; }
}

/** The first line of a session file, without reading a long conversation. */
async function readHeader(path: string): Promise<PiSessionHeader | undefined> {
  let file;
  try { file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    if (!(await file.stat()).isFile()) return undefined;
    const buffer = Buffer.alloc(HEADER_BYTES);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const end = buffer.subarray(0, bytesRead).indexOf(10);
    const line = buffer.toString('utf8', 0, end >= 0 ? end : bytesRead).trim();
    if (!line) return undefined;
    const value: unknown = JSON.parse(line);
    const record = value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
    if (record?.type !== 'session' || typeof record.id !== 'string') return undefined;
    return {
      type: 'session',
      id: record.id,
      timestamp: typeof record.timestamp === 'string' ? record.timestamp : '',
      ...(typeof record.version === 'number' ? { version: record.version } : {}),
      ...(typeof record.cwd === 'string' ? { cwd: record.cwd } : {}),
      ...(typeof record.parentSession === 'string' ? { parentSession: record.parentSession } : {}),
    };
  } catch {
    return undefined;
  } finally {
    await file.close();
  }
}

/** Whether a file really is this conversation in this project, whatever its name says. */
async function verify(path: string, nativeSessionId: string, cwd: string): Promise<boolean> {
  const header = await readHeader(path);
  if (!header || header.id !== nativeSessionId) return false;
  // Old sessions may carry no cwd; a header that names one must name this project.
  return !header.cwd || samePathSync(header.cwd, cwd);
}

const MAX_LOCATED = 512;
// perf-rules: allow bounded to MAX_LOCATED (512) roots+cwd+session keys with FIFO eviction; a miss rescans and revalidates the file
const located = new Map<string, string>();

/**
 * The JSONL file of a pi session, or `undefined` when pi has not written one. `sessionDir` is a
 * directory of session files (a project's session directory, or a `sessions` root); a profile's
 * agent directory is accepted too, since `readPiShare` hands over its configured config dir.
 */
export async function findPiTranscript(nativeSessionId: string, cwd: string, sessionDir?: string, signal?: AbortSignal): Promise<string | undefined> {
  signal?.throwIfAborted();
  validatePiSessionId(nativeSessionId);
  const roots: string[] = [];
  const addRoot = (root: string) => { if (!roots.includes(root)) roots.push(root); };
  const agentDir = resolve(expandHome(sessionDir?.trim() || piAgentDir()));
  const override = piSessionEnvOverride(cwd);
  if (override) {
    addRoot(override);
    addRoot(join(override, 'sessions'));
  }
  const settingsDir = await configuredSessionDirectory(cwd, agentDir);
  if (settingsDir) addRoot(settingsDir);
  if (sessionDir?.trim()) addRoot(agentDir);
  addRoot(join(agentDir, 'sessions'));

  // A profile root is part of the cache key: the same conversation under another root is another file.
  const canonicalCwd = canonicalPathSync(cwd);
  const cacheKey = JSON.stringify([roots, canonicalCwd, nativeSessionId]);
  const remembered = located.get(cacheKey);
  if (remembered && await exists(remembered) && await verify(remembered, nativeSessionId, cwd)
    && roots.some(root => isWithinCanonicalSync(root, remembered))) {
    signal?.throwIfAborted();
    return remembered;
  }

  const matches = (name: string) => name.endsWith(`_${nativeSessionId}.jsonl`) || name === `${nativeSessionId}.jsonl`;
  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (path: string) => { if (!seen.has(path)) { seen.add(path); candidates.push(path); } };
  for (const root of roots) {
    signal?.throwIfAborted();
    // A configured root may itself be one session file.
    if (await exists(root)) { if (matches(basename(root))) add(root); continue; }
    if (!await directoryExists(root)) continue;
    // A project session directory holds its files directly.
    try {
      for (const name of await readdir(root)) if (matches(name)) add(join(root, name));
    } catch { /* unreadable session directory */ }
    const preferredDirs = [...new Set([
      join(root, projectDirectory(canonicalCwd)),
      join(root, projectDirectory(cwd)),
    ])];
    for (const preferred of preferredDirs) {
      if (await directoryExists(preferred)) {
        try {
          for (const name of await readdir(preferred)) if (matches(name)) add(join(preferred, name));
        } catch { /* a vanished project directory */ }
      }
    }
    try {
      for (const entry of await readdir(root, { withFileTypes: true })) {
        signal?.throwIfAborted();
        if (!entry.isDirectory()) continue;
        const directory = join(root, entry.name);
        if (preferredDirs.includes(directory)) continue;
        try {
          for (const name of await readdir(directory)) if (matches(name)) add(join(directory, name));
        } catch { /* unreadable project directory */ }
      }
    } catch { signal?.throwIfAborted(); }
  }

  for (const candidate of candidates) {
    signal?.throwIfAborted();
    if (!await exists(candidate)) continue;
    if (!await verify(candidate, nativeSessionId, cwd)) continue;
    // A symlink inside the sessions root may still point elsewhere; only the real file is read.
    if (!roots.some(root => isWithinCanonicalSync(root, candidate))) continue;
    signal?.throwIfAborted();
    located.set(cacheKey, candidate);
    while (located.size > MAX_LOCATED) located.delete(located.keys().next().value!);
    return candidate;
  }
  signal?.throwIfAborted();
  return undefined;
}

const readingContent = { '': true, '*': { type: true, text: true, mimeType: true, id: true, name: true, argumentsError: true } } as const;
const usageProjection = { input: true, output: true, cacheRead: true, cacheWrite: true, totalTokens: true,
  cost: { '': true, total: true, input: true, output: true, cacheRead: true, cacheWrite: true } } as const;
const historyProjection = {
  type: true, id: true, parentId: true, timestamp: true,
  version: true, cwd: true, parentSession: true, name: true, provider: true, modelId: true,
  thinkingLevel: true, display: true, customType: true, usage: usageProjection,
  message: { role: true, provider: true, model: true, stopReason: true, errorMessage: true, timestamp: true,
    toolCallId: true, toolName: true, isError: true, usage: usageProjection },
} as const satisfies Record<string, Projection>;

/** Preserve route, branch and turn status even when a tool result cannot be decoded whole. */
export async function projectOversizedPiRecord(path: string, line: TranscriptLine, stamp: TranscriptFileStamp, options: {
  signal?: AbortSignal; allowAppend?: boolean; content?: 'messages' | 'prompts' | 'none';
} = {}): Promise<RecordValue | undefined> {
  const range = { stamp, start: line.start, end: line.end, signal: options.signal, allowAppend: options.allowAppend };
  const read = async (schema: Record<string, Projection>) => {
    let row: RecordValue | undefined;
    for await (const result of projectTranscript(transcriptChunks(path, range), schema, { maxRowBytes: SERVER_BUDGET.transcriptLineBytes })) {
      if (result.overflow) throw new AppError('NATIVE_HISTORY_TOO_LARGE', 'A pi history record exceeds the read limit', 413);
      row = result.row;
    }
    return row;
  };
  const row = await read(historyProjection);
  if (options.content === 'none') return row;
  const role = record(row?.message)?.role;
  const otherMessage = role === 'assistant' || (row?.type === 'custom_message' && row.display === true);
  if (role !== 'user' && (options.content === 'prompts' || !otherMessage)) return row;
  return read({ ...historyProjection, content: readingContent, message: { ...historyProjection.message, content: readingContent } });
}

// perf-rules: allow bounded to 32 transcripts and SERVER_BUDGET.parsedTranscriptBytes with FIFO eviction in readPiTranscript
const parsed = new Map<string, { stamp: TranscriptFileStamp; bytes: number; transcript: PiTranscript }>();

/** Parses rows after reducing them to what the runtime or share actually needs. */
export async function readPiTranscript(
  path: string,
  nativeSessionId: string,
  options: { share?: boolean; messagesOnly?: boolean; signal?: AbortSignal; inheritedBytes?: number } = {},
): Promise<PiTranscript> {
  options.signal?.throwIfAborted();
  const stamp = await captureTranscriptFile(path);
  options.signal?.throwIfAborted();
  // One file under another native session is another conversation: the header check belongs to the cache key.
  const key = `${path}\0${nativeSessionId}`;
  const cacheable = !options.share && !options.inheritedBytes;
  const cached = cacheable && parsed.get(key);
  if (cached && cached.stamp.dev === stamp.dev && cached.stamp.ino === stamp.ino
    && cached.stamp.size === stamp.size && cached.stamp.mtimeMs === stamp.mtimeMs && cached.stamp.ctimeMs === stamp.ctimeMs) return cached.transcript;
  const tooLarge = () => new AppError(options.share ? 'SHARE_HISTORY_TOO_LARGE' : 'NATIVE_HISTORY_TOO_LARGE', 'The pi conversation history exceeds the read limit', 413);
  const entries: RecordValue[] = [];
  /** Entries a fork copied from its source: read for the branch they root, left out of `chain`. */
  const inherited = new Set<string>();
  let bytes = 0;
  for await (const line of transcriptLines(path, { stamp, signal: options.signal })) {
    let item: RecordValue | undefined;
    if (line.text === undefined) {
      if (options.share && !options.messagesOnly) throw tooLarge();
      try { item = await projectOversizedPiRecord(path, line, stamp, { signal: options.signal, content: options.messagesOnly ? 'messages' : 'prompts' }); }
      catch (error) {
        if (error instanceof AppError && error.code === 'NATIVE_HISTORY_TOO_LARGE') throw tooLarge();
        throw error;
      }
    } else {
      if (!line.text.trim()) continue;
      try { item = record(JSON.parse(line.text)); }
      catch {
        if (options.share) throw new AppError('SHARE_HISTORY_UNAVAILABLE', 'The pi conversation history contains a corrupted record', 409);
        continue;
      }
    }
    if (!item && options.share) throw new AppError('SHARE_HISTORY_UNAVAILABLE', 'The pi conversation history contains a corrupted record', 409);
    if (!item || typeof item.id !== 'string' || typeof item.type !== 'string') continue;
    const row = options.share && !options.messagesOnly ? item : reducePiHistoryEntry(item, options.messagesOnly === true);
    bytes += Buffer.byteLength(JSON.stringify(row));
    if (bytes > (options.share ? SERVER_BUDGET.shareTranscriptBytes : SERVER_BUDGET.parsedTranscriptBytes)
      || entries.length >= SERVER_BUDGET.transcriptIndexEntries) throw tooLarge();
    entries.push(row);
    if (options.inheritedBytes && line.end <= options.inheritedBytes) inherited.add(item.id);
  }
  const parsedEntries = parsePiEntries(entries, path, nativeSessionId);
  const transcript = inherited.size ? { ...parsedEntries, chain: parsedEntries.chain.filter(entry => !inherited.has(entry.id)) } : parsedEntries;
  if (cacheable) {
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

function reducePiHistoryEntry(item: RecordValue, messagesOnly: boolean): RecordValue {
  const { type, id, parentId, timestamp, usage } = item;
  const row = { type, id, parentId, timestamp, usage };
  const contents = (content: unknown) => Array.isArray(content)
    ? content.map(value => {
      const block = record(value);
      if (block?.type === 'text') return { type: 'text', text: block.text };
      if (block?.type === 'image') return { type: 'image', mimeType: block.mimeType };
      if (block?.type === 'thinking') return { type: 'thinking', thinking: block.thinking ? '…' : undefined };
      if (block?.type === 'toolCall') return { type: 'toolCall', id: block.id, name: block.name };
      return null; // Preserve provider block indexes.
    })
    : typeof content === 'string' ? content : undefined;
  switch (type) {
    case 'session':
      return { ...row, version: item.version, cwd: item.cwd, parentSession: item.parentSession };
    case 'session_info':
      return { ...row, name: item.name };
    case 'model_change':
      return { ...row, provider: item.provider, modelId: item.modelId };
    case 'thinking_level_change':
      return { ...row, thinkingLevel: item.thinkingLevel };
    case 'custom_message':
      return { ...row, display: item.display, customType: item.customType, ...(item.display === true && messagesOnly ? { content: contents(item.content) } : {}) };
    case 'custom':
      return { ...row, customType: item.customType, ...(item.customType === 'riffet-native-input' ? { data: item.data } : {}) };
    case 'message': {
      const message = record(item.message);
      if (!message) return row;
      const { role, provider, model, stopReason, errorMessage, usage: messageUsage } = message;
      const keepContent = role === 'user' || (messagesOnly && role === 'assistant');
      return { ...row, message: {
        role, provider, model, stopReason, errorMessage, usage: messageUsage, timestamp: message.timestamp,
        content: keepContent ? contents(message.content) : role === 'assistant' ? [] : undefined,
        ...(messagesOnly && role === 'toolResult' ? { toolCallId: message.toolCallId, toolName: message.toolName, isError: message.isError } : {}),
      } };
    }
    default:
      return row;
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

function isoTime(value: unknown, fallback: string): string {
  if (typeof value === 'string' && Number.isFinite(Date.parse(value))) return new Date(value).toISOString();
  return fallback;
}

/** The usage of one entry, if it reports any (assistant messages, tool results, summaries, usage records). */
export function piEntryUsage(entry: PiEntry): PiUsageTotals | undefined {
  const message = record(entry.message);
  const usage = record(entry.type === 'message' ? message?.usage : entry.usage);
  if (!usage) return undefined;
  const count = (name: string, source: RecordValue = usage) => typeof source[name] === 'number' && Number.isFinite(source[name]) ? Math.max(0, source[name] as number) : 0;
  const cost = record(usage.cost);
  const input = count('input'), output = count('output'), cacheRead = count('cacheRead'), cacheWrite = count('cacheWrite');
  const total = count('totalTokens') || input + output + cacheRead + cacheWrite;
  // Older records may leave out `total`; the per-field costs still add up.
  const totalCost = cost
    ? count('total', cost) || count('input', cost) + count('output', cost) + count('cacheRead', cost) + count('cacheWrite', cost)
    : typeof usage.cost === 'number' && Number.isFinite(usage.cost) ? Math.max(0, usage.cost as number) : 0;
  if (!input && !output && !cacheRead && !cacheWrite && !total && !totalCost) return undefined;
  return { input, output, cacheRead, cacheWrite, totalTokens: total, cost: totalCost };
}

export function piMessageRole(entry: PiEntry): string | undefined {
  if (entry.type !== 'message' && entry.type !== 'custom_message') return undefined;
  if (entry.type === 'custom_message') return 'custom';
  return text(record(entry.message)?.role);
}

/** The last model change and thinking level on a branch. */
function branchSettings(chain: readonly PiEntry[]): { model?: string; thinkingLevel?: string } {
  let model: string | undefined;
  let thinkingLevel: string | undefined;
  for (const entry of chain) {
    if (entry.type === 'model_change') {
      const provider = text(entry.provider), modelId = text(entry.modelId);
      if (provider && modelId) model = `${provider}/${modelId}`;
    } else if (entry.type === 'thinking_level_change') {
      thinkingLevel = text(entry.thinkingLevel) ?? thinkingLevel;
    }
  }
  return { ...(model ? { model } : {}), ...(thinkingLevel ? { thinkingLevel } : {}) };
}

/** The latest user-visible session name on a branch. */
function branchTitle(chain: readonly PiEntry[]): string | undefined {
  for (let index = chain.length - 1; index >= 0; index -= 1) {
    const entry = chain[index]!;
    if (entry.type !== 'session_info') continue;
    const name = text(entry.name);
    if (name) return name;
  }
  return undefined;
}

export function parsePiTranscript(content: string, path: string, nativeSessionId: string): PiTranscript {
  return parsePiEntries((function* () {
    const lines = content.split('\n');
    lines.pop(); // Only LF-terminated lines are committed.
    for (const line of lines) {
      if (!line.trim()) continue;
      try { yield JSON.parse(line); } catch { /* a partial append */ }
    }
  })(), path, nativeSessionId);
}

export function parsePiEntries(records: Iterable<unknown>, path: string, nativeSessionId: string): PiTranscript {
  let header: PiSessionHeader | undefined;
  let lastTime = new Date(0).toISOString();
  const entries: PiEntry[] = [];
  const byId = new Map<string, PiEntry>();
  let leaf: PiEntry | undefined;
  for (const value of records) {
    const item = record(value);
    if (!item) continue;
    if (item.type === 'session' && typeof item.id === 'string') {
      header = {
        type: 'session', id: item.id,
        timestamp: typeof item.timestamp === 'string' ? item.timestamp : '',
        ...(typeof item.version === 'number' ? { version: item.version } : {}),
        ...(typeof item.cwd === 'string' ? { cwd: item.cwd } : {}),
        ...(typeof item.parentSession === 'string' ? { parentSession: item.parentSession } : {}),
      };
      lastTime = isoTime(item.timestamp, lastTime);
      continue;
    }
    const id = text(item.id), type = text(item.type);
    if (!id || !type) continue;
    const entry: PiEntry = {
      ...item,
      id,
      type,
      timestamp: isoTime(item.timestamp, lastTime),
      ...(typeof item.parentId === 'string' ? { parentId: item.parentId } : { parentId: null }),
    };
    entries.push(entry);
    byId.set(id, entry);
    leaf = entry;
    lastTime = entry.timestamp;
  }
  if (header && header.id !== nativeSessionId) throw new AppError('INVALID_NATIVE_SESSION_ID', 'The pi session file belongs to another conversation', 400);

  const chain: PiEntry[] = [];
  for (let current = leaf, seen = new Set<string>(); current && !seen.has(current.id); current = typeof current.parentId === 'string' ? byId.get(current.parentId) : undefined) {
    seen.add(current.id);
    chain.push(current);
  }
  chain.reverse();

  // A usage record counts once, however many times its entry is read.
  const counted = new Set<string>();
  const usage = entries.reduce<PiUsageTotals | undefined>((total, entry) => {
    if (counted.has(entry.id)) return total;
    const add = piEntryUsage(entry);
    if (!add) return total;
    counted.add(entry.id);
    total ??= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 };
    total.input += add.input; total.output += add.output; total.cacheRead += add.cacheRead;
    total.cacheWrite += add.cacheWrite; total.totalTokens += add.totalTokens; total.cost += add.cost;
    return total;
  }, undefined);

  const settings = branchSettings(chain);
  const title = branchTitle(chain);
  const root = chain[0]?.id ?? 'empty';
  return {
    path,
    sessionId: header?.id ?? nativeSessionId,
    entries,
    chain,
    generation: `${header?.id ?? nativeSessionId}:${root}`,
    ...(header?.cwd ? { cwd: header.cwd } : {}),
    ...(title ? { title } : {}),
    ...(leaf ? { leafId: leaf.id } : {}),
    ...(usage ? { usage } : {}),
    ...settings,
  };
}

/** Pi groups its default sessions by cwd. An explicit directory stores the files directly. */
async function piSessionDirectory(cwd: string, sessionDir?: string): Promise<string> {
  const agentDir = resolve(expandHome(sessionDir?.trim() || piAgentDir()));
  return piSessionEnvOverride(cwd) ?? await configuredSessionDirectory(cwd, agentDir)
    ?? join(agentDir, 'sessions', projectDirectory(canonicalPathSync(cwd)));
}

export async function createPiTranscript(
  cwd: string,
  sessionDir?: string,
  entries: Iterable<PiEntry> | AsyncIterable<PiEntry> = [],
  parentSession?: string,
  signal?: AbortSignal,
): Promise<{ nativeSessionId: string; path: string; bytes: number }> {
  signal?.throwIfAborted();
  const nativeSessionId = randomUUID();
  const timestamp = new Date().toISOString();
  const resolvedCwd = canonicalPathSync(cwd);
  const header: PiSessionHeader = {
    type: 'session', version: 3, id: nativeSessionId, timestamp, cwd: resolvedCwd,
    ...(parentSession ? { parentSession } : {}),
  };
  const directory = await piSessionDirectory(cwd, sessionDir);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, `${timestamp.replace(/[:.]/g, '-')}_${nativeSessionId}.jsonl`);
  const temporary = `${path}.${randomUUID()}.tmp`;
  const output = await open(temporary, 'wx', 0o600);
  let bytes = 0;
  try {
    const head = JSON.stringify(header) + '\n';
    bytes = Buffer.byteLength(head);
    await output.writeFile(head, { signal });
    for await (const entry of entries) {
      signal?.throwIfAborted();
      const line = JSON.stringify(entry) + '\n';
      bytes += Buffer.byteLength(line);
      if (bytes > SERVER_BUDGET.forkTranscriptBytes) throw new AppError('NATIVE_HISTORY_TOO_LARGE', 'The pi fork exceeds the history copy limit', 413);
      await output.writeFile(line, { signal });
    }
    await output.close();
    signal?.throwIfAborted();
    await rename(temporary, path);
  } finally {
    await output.close().catch(() => undefined);
    await rm(temporary, { force: true }).catch(() => undefined);
  }
  return { nativeSessionId, path, bytes };
}

function normalizePiEntryId(value?: string): string | undefined {
  if (!value) return undefined;
  return value.startsWith('msg:') ? value.slice(4) : value;
}

/**
 * Clones a pi session's active branch into a brand-new native session JSONL file for `targetCwd`,
 * optionally truncated through the turn identified by `upToNativeTurnId` / `upToNativeMessageId`.
 * Returns `undefined` if the source file or requested cutoff entry cannot be located cleanly.
 */
export async function forkPiTranscript(
  sourceNativeSessionId: string,
  sourceCwd: string,
  targetCwd: string,
  options: { sessionDir?: string; upToNativeTurnId?: string; upToNativeMessageId?: string; signal?: AbortSignal } = {},
): Promise<{ nativeSessionId: string; path: string; bytes: number } | undefined> {
  const sourcePath = await findPiTranscript(sourceNativeSessionId, sourceCwd, options.sessionDir, options.signal);
  if (!sourcePath) return undefined;
  const stamp = await captureTranscriptFile(sourcePath);
  const deadline = AbortSignal.timeout(SERVER_BUDGET.transcriptReadMs);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const metadata: RecordValue[] = [];
  const positions = new Map<string, { start: number; length: number }>();
  let bytes = 0;
  for await (const line of transcriptLines(sourcePath, { stamp, signal })) {
    let item: RecordValue | undefined;
    if (line.text === undefined) {
      const chunks = transcriptChunks(sourcePath, { stamp, signal, start: line.start, end: line.end });
      for await (const result of projectTranscript(chunks, {
        type: true, id: true, parentId: true, timestamp: true, message: { role: true },
      })) {
        if (result.overflow) return undefined;
        item = result.row;
      }
      if (!item) return undefined;
    } else {
      try { item = record(JSON.parse(line.text)); } catch { continue; }
    }
    if (!item || typeof item.id !== 'string' || typeof item.type !== 'string') continue;
    const row = {
      id: item.id, type: item.type, parentId: item.parentId, timestamp: item.timestamp,
      message: { role: record(item.message)?.role },
    };
    bytes += Buffer.byteLength(JSON.stringify(row));
    if (bytes > SERVER_BUDGET.parsedTranscriptBytes || metadata.length >= SERVER_BUDGET.transcriptIndexEntries) return undefined;
    metadata.push(row);
    positions.set(item.id, { start: line.start, length: line.end - line.start });
  }
  let entries = parsePiEntries(metadata, sourcePath, sourceNativeSessionId).chain;
  if (!entries.length || entries[0]?.parentId) return undefined;
  const targetId = normalizePiEntryId(options.upToNativeTurnId) ?? normalizePiEntryId(options.upToNativeMessageId);
  if (targetId) {
    const startIndex = entries.findIndex(entry => entry.id === targetId);
    if (startIndex < 0) return undefined;
    const nextTurn = entries.findIndex((entry, index) => index > startIndex && piMessageRole(entry) === 'user');
    if (nextTurn >= 0) entries = entries.slice(0, nextTurn);
  }
  const selected = new Map<number, PiEntry>();
  let previous = -1, copyBytes = 0;
  for (const entry of entries) {
    const position = positions.get(entry.id)!;
    if (position.start <= previous || position.length - 1 > SERVER_BUDGET.transcriptLineBytes) return undefined;
    previous = position.start;
    copyBytes += position.length;
    if (copyBytes > SERVER_BUDGET.forkTranscriptBytes) return undefined;
    selected.set(position.start, entry);
  }

  const copy = async function* (): AsyncGenerator<PiEntry> {
    for await (const line of transcriptLines(sourcePath, { stamp, signal })) {
      const entry = selected.get(line.start);
      if (entry && line.text !== undefined) {
        yield { ...JSON.parse(line.text) as RecordValue, id: entry.id, type: entry.type, parentId: entry.parentId, timestamp: entry.timestamp };
        selected.delete(line.start);
      }
      if (!selected.size) break;
    }
    if (selected.size) throw new AppError('NATIVE_HISTORY_CHANGED', 'The selected pi history changed while forking', 409);
    signal.throwIfAborted();
  };
  try { return await createPiTranscript(targetCwd, options.sessionDir, copy(), sourcePath, signal); } catch (error) {
    if (error instanceof AppError && error.code === 'NATIVE_HISTORY_TOO_LARGE') return undefined;
    throw error;
  }
}
