import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type {
  AgentContext,
  AgentExternalHolder,
  AgentExternalScan,
  AgentExternalSession,
  AgentHost,
  AgentLaunchSpec,
  AgentProfile,
  AgentSessionView,
} from '@riffet/plugin-api/experimental/agent';
import { AppError } from '@riffet/plugin-api/kit';
import { agyLaunchConfig, agyProfileEnvironment, parseAgyProfile } from './config.js';
import { AGY_ID } from './protocol.js';

const execFileAsync = promisify(execFile);

const PS_TIMEOUT_MS = 2_000;
const FOLLOW_INTERVAL_MS = 1_000;
const MAX_ENTRY_CACHE = 512;
const YIELD_EVERY = 16;
const utf8 = new TextDecoder('utf-8', { fatal: false });

type Wire = bigint | Uint8Array;
type Fields = Map<number, Wire[]>;

interface ParsedAgyEntry {
  readonly conversationId: string;
  readonly cwd: string;
  readonly title: string;
  readonly gitBranch?: string;
  readonly createdAt?: number;
}

interface CachedAgyEntry {
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly walSize: number;
  readonly walMtimeMs: number;
  readonly value: ParsedAgyEntry | null;
}

export interface ProcessEntry {
  readonly pid: number;
  readonly ppid: number;
  readonly args: string;
}

const yieldTurn = (): Promise<void> => new Promise(resolveYield => { setImmediate(resolveYield); });

function lruGet<K, V>(map: Map<K, V>, key: K): V | undefined {
  const value = map.get(key);
  if (value === undefined) return undefined;
  map.delete(key);
  map.set(key, value);
  return value;
}

function lruSet<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function clipText(value: string, max: number): string {
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (normalized.length <= max) return normalized;
  return `${normalized.slice(0, max - 1).trimEnd()}…`;
}

function decodeVarint(bytes: Uint8Array, state: { at: number }): bigint | undefined {
  let value = 0n;
  for (let shift = 0; shift < 70; shift += 7) {
    const byte = bytes[state.at++];
    if (byte === undefined || (shift === 63 && byte > 1)) return undefined;
    value |= BigInt(byte & 127) << BigInt(shift);
    if (!(byte & 128)) return value;
  }
  return undefined;
}

function decodeFields(bytes: Uint8Array): Fields {
  const out: Fields = new Map();
  const state = { at: 0 };
  while (state.at < bytes.length) {
    const tag = decodeVarint(bytes, state);
    if (tag === undefined) break;
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (!field) break;
    let value: Wire;
    if (wire === 0) {
      const next = decodeVarint(bytes, state);
      if (next === undefined) break;
      value = next;
    } else if (wire === 1 || wire === 5 || wire === 2) {
      const len = wire === 2 ? Number(decodeVarint(bytes, state) ?? -1n) : wire === 1 ? 8 : 4;
      if (len < 0 || len > bytes.length - state.at) break;
      value = bytes.subarray(state.at, state.at + len);
      state.at += len;
    } else {
      break;
    }
    const bucket = out.get(field) ?? [];
    bucket.push(value);
    out.set(field, bucket);
  }
  return out;
}

function protoBytesList(f: Fields, n: number): Uint8Array[] {
  return (f.get(n) ?? []).filter((value): value is Uint8Array => value instanceof Uint8Array);
}

function protoString(f: Fields, n: number): string | undefined {
  const raw = protoBytesList(f, n)[0];
  return raw ? utf8.decode(raw) : undefined;
}

function protoNumber(f: Fields, n: number): number | undefined {
  const raw = f.get(n)?.[0];
  return typeof raw === 'bigint' && raw <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(raw) : undefined;
}

function decodeTimestampMs(bytes: Uint8Array | undefined): number | undefined {
  if (!bytes) return undefined;
  const f = decodeFields(bytes);
  const seconds = protoNumber(f, 1);
  if (seconds === undefined || seconds <= 0) return undefined;
  const nanos = protoNumber(f, 2) ?? 0;
  return seconds * 1000 + Math.floor(nanos / 1_000_000);
}

function uriToPath(uri: string | undefined): string | undefined {
  if (!uri) return undefined;
  if (uri.startsWith('file://')) {
    try { return fileURLToPath(uri); } catch { return undefined; }
  }
  return uri.startsWith('/') ? uri : undefined;
}

function isBridgeWorkspace(path: string): boolean {
  return /(?:^|\/)riffet\.antigravity\/sessions\/[^/]+\/workspace$/.test(path)
    || /\/riffet-agy-[^/]+\/[^/]+\/bridge$/.test(path);
}

function extractWorkspace(metaFields: Fields): { cwd?: string; gitBranch?: string } {
  const candidates: Array<{ cwd: string; hasGit: boolean; gitBranch?: string }> = [];
  for (const raw of protoBytesList(metaFields, 1)) {
    const ws = decodeFields(raw);
    const cwd = uriToPath(protoString(ws, 1));
    if (!cwd || isBridgeWorkspace(cwd)) continue;
    const gitRoot = uriToPath(protoString(ws, 2));
    const branch = protoString(ws, 4)?.trim();
    const gitBranch = branch && branch !== 'HEAD' ? branch : undefined;
    candidates.push({ cwd, hasGit: Boolean(gitRoot), ...(gitBranch ? { gitBranch } : {}) });
  }
  const preferred = candidates.find(item => item.hasGit) ?? candidates[candidates.length - 1];
  if (preferred) return { cwd: preferred.cwd, ...(preferred.gitBranch ? { gitBranch: preferred.gitBranch } : {}) };

  const fallbackUris = protoBytesList(metaFields, 7).map(bytes => uriToPath(utf8.decode(bytes))).filter((p): p is string => Boolean(p && !isBridgeWorkspace(p)));
  return fallbackUris.length ? { cwd: fallbackUris[fallbackUris.length - 1]! } : {};
}

function extractUserStepText(stepPayload: Uint8Array): string | undefined {
  const top = decodeFields(stepPayload);
  const userInputBytes = protoBytesList(top, 19)[0];
  if (!userInputBytes) return undefined;
  const userInput = decodeFields(userInputBytes);
  const direct = protoString(userInput, 2)?.trim();
  if (direct) return direct;
  const items = protoBytesList(userInput, 3)
    .map(item => protoString(decodeFields(item), 1)?.trim())
    .filter((text): text is string => Boolean(text));
  return items.length ? items.join('\n') : undefined;
}

function readConversationDb(dbPath: string, expectedId: string): ParsedAgyEntry | null {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=250;');
    const metaRow = db.prepare('SELECT cascade_id FROM trajectory_meta LIMIT 1').get() as { cascade_id?: string } | undefined;
    const conversationId = metaRow?.cascade_id;
    if (!conversationId || conversationId !== expectedId || !AGY_ID.test(conversationId)) return null;

    const blobRow = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get() as { data?: Uint8Array } | undefined;
    if (!blobRow?.data) return null;
    const metaFields = decodeFields(blobRow.data);
    // Skip subagent conversations (parentConversationId = 5, subagentSpec = 8).
    if (protoString(metaFields, 5) || metaFields.has(8)) return null;

    const { cwd, gitBranch } = extractWorkspace(metaFields);
    if (!cwd) return null;

    const stepRows = db.prepare('SELECT step_payload FROM steps WHERE step_type = 14 ORDER BY idx LIMIT 4').all() as Array<{ step_payload?: Uint8Array }>;
    let firstPrompt: string | undefined;
    for (const row of stepRows) {
      if (!row.step_payload) continue;
      firstPrompt = extractUserStepText(row.step_payload);
      if (firstPrompt) break;
    }
    if (!firstPrompt) return null;

    const createdAt = decodeTimestampMs(protoBytesList(metaFields, 2)[0]);
    return {
      conversationId,
      cwd,
      title: clipText(firstPrompt, 120),
      ...(gitBranch ? { gitBranch } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}),
    };
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* already closed */ }
  }
}

function tokenizeArgs(args: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const ch = args[i]!;
    if (quote) {
      if (ch === quote) quote = undefined;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (/\s/.test(ch)) {
      if (current) { tokens.push(current); current = ''; }
    } else current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

function isAgyProcess(tokens: string[], executableNames: Set<string>): boolean {
  for (let i = 0; i < Math.min(tokens.length, 3); i += 1) {
    const token = tokens[i]!;
    if (token.startsWith('-')) continue;
    if (executableNames.has(basename(token))) return true;
  }
  return false;
}

function conversationIdFromArgs(tokens: string[]): string | undefined {
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if ((token === '--conversation' || token === '--resume' || token === '-r') && i + 1 < tokens.length) {
      const value = tokens[i + 1]!;
      return AGY_ID.test(value) ? value : undefined;
    }
    for (const prefix of ['--conversation=', '--resume=', '-r=']) {
      if (token.startsWith(prefix)) {
        const value = token.slice(prefix.length);
        return AGY_ID.test(value) ? value : undefined;
      }
    }
  }
  return undefined;
}

function isDescendantOf(pid: number, ancestors: ReadonlySet<number>, parentByPid: ReadonlyMap<number, number>): boolean {
  let current: number | undefined = pid;
  for (let depth = 0; depth < 32 && current !== undefined && current > 1; depth += 1) {
    if (ancestors.has(current)) return true;
    const parent = parentByPid.get(current);
    if (parent === undefined || parent === current) break;
    current = parent;
  }
  return false;
}

export function parsePsOutput(stdout: string): ProcessEntry[] {
  const entries: ProcessEntry[] = [];
  for (const line of stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    entries.push({ pid, ppid, args: match[3]!.trim() });
  }
  return entries;
}

export function agyHoldersFromProcesses(
  processes: readonly ProcessEntry[],
  ownPanePids: ReadonlySet<number>,
  executable?: string,
): Map<string, AgentExternalHolder> {
  const names = new Set(['agy', 'antigravity']);
  if (executable) {
    const base = basename(executable);
    if (base) names.add(base);
  }
  const parentByPid = new Map<number, number>();
  for (const proc of processes) parentByPid.set(proc.pid, proc.ppid);

  const holders = new Map<string, AgentExternalHolder>();
  for (const proc of processes) {
    const tokens = tokenizeArgs(proc.args);
    if (!tokens.length || !isAgyProcess(tokens, names)) continue;
    const id = conversationIdFromArgs(tokens);
    if (!id) continue;
    const ours = isDescendantOf(proc.pid, ownPanePids, parentByPid);
    const existing = holders.get(id);
    if (!existing || (!ours && existing.ours)) {
      holders.set(id, { pid: proc.pid, ours });
    }
  }
  return holders;
}

async function listProcesses(): Promise<ProcessEntry[]> {
  if (process.platform === 'win32') return [];
  try {
    const { stdout } = await execFileAsync('ps', ['-axwwo', 'pid=,ppid=,args='], {
      timeout: PS_TIMEOUT_MS,
      encoding: 'utf8',
    });
    return parsePsOutput(stdout);
  } catch {
    return [];
  }
}

async function collectOwnPanePids(host: AgentHost): Promise<Set<number>> {
  const pids = new Set<number>();
  const terminals = host.view.terminals().filter(terminal => terminal.state === 'running');
  await Promise.all(terminals.map(async terminal => {
    const pid = await host.terminals.panePid(terminal.id).catch(() => undefined);
    if (pid !== undefined) pids.add(pid);
  }));
  return pids;
}

function defaultAgySourceDir(): string {
  return resolve(join(homedir(), '.gemini'));
}

function conversationDbPath(sourceDir: string, conversationId: string): string {
  return join(sourceDir, 'antigravity-cli', 'conversations', `${conversationId}.db`);
}

export class AntigravityExternalSessions {
  private readonly entryCache = new Map<string, CachedAgyEntry>();

  clear(): void {
    this.entryCache.clear();
  }

  async list(host: AgentHost, profile: AgentProfile, options: Partial<AgentExternalScan> = {}): Promise<AgentExternalSession[]> {
    const parsed = parseAgyProfile(profile.config);
    const root = join(parsed.sourceDir, 'antigravity-cli', 'conversations');
    let entries;
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch {
      return [];
    }

    const [processes, ownPanePids] = await Promise.all([listProcesses(), collectOwnPanePids(host)]);
    const holders = agyHoldersFromProcesses(processes, ownPanePids, parsed.executable);

    const results: AgentExternalSession[] = [];
    let readCount = 0;

    for (const entry of entries) {
      if (options.signal?.aborted) break;
      if (!entry.isFile() || !entry.name.endsWith('.db')) continue;
      const id = entry.name.slice(0, -3);
      if (!AGY_ID.test(id)) continue;

      const dbPath = join(root, entry.name);
      const dbStat = await stat(dbPath).catch(() => undefined);
      if (!dbStat?.isFile()) continue;
      const walStat = await stat(`${dbPath}-wal`).catch(() => undefined);
      const walSize = walStat?.isFile() ? walStat.size : 0;
      const walMtimeMs = walStat?.isFile() ? walStat.mtimeMs : 0;

      let record: ParsedAgyEntry | null;
      const cached = lruGet(this.entryCache, dbPath);
      if (
        cached
        && cached.ino === dbStat.ino
        && cached.size === dbStat.size
        && cached.mtimeMs === dbStat.mtimeMs
        && cached.walSize === walSize
        && cached.walMtimeMs === walMtimeMs
      ) {
        record = cached.value;
      } else {
        record = readConversationDb(dbPath, id);
        lruSet(this.entryCache, dbPath, {
          ino: dbStat.ino,
          size: dbStat.size,
          mtimeMs: dbStat.mtimeMs,
          walSize,
          walMtimeMs,
          value: record,
        }, MAX_ENTRY_CACHE);
        readCount += 1;
        if (readCount % YIELD_EVERY === 0) await yieldTurn();
      }

      if (!record) continue;
      const updatedAt = Math.max(Math.round(dbStat.mtimeMs), walSize > 0 ? Math.round(walMtimeMs) : 0, record.createdAt ?? 0);
      const live = holders.get(record.conversationId);
      results.push({
        nativeSessionId: record.conversationId,
        cwd: record.cwd,
        title: record.title,
        ...(record.gitBranch ? { gitBranch: record.gitBranch } : {}),
        updatedAt,
        source: 'cli',
        ...(live ? { live } : {}),
      });
    }

    results.sort((a, b) => b.updatedAt - a.updatedAt);
    return typeof options.limit === 'number' && options.limit > 0 ? results.slice(0, options.limit) : results;
  }

  async holder(host: AgentHost, profile: AgentProfile, nativeSessionId: string): Promise<AgentExternalHolder | undefined> {
    if (!AGY_ID.test(nativeSessionId)) return undefined;
    const parsed = parseAgyProfile(profile.config);
    const [processes, ownPanePids] = await Promise.all([listProcesses(), collectOwnPanePids(host)]);
    return agyHoldersFromProcesses(processes, ownPanePids, parsed.executable).get(nativeSessionId);
  }

  resumeCommand(session: AgentSessionView, profile: AgentProfile): { argv: string[]; env: Record<string, string>; credentialsOmitted?: boolean } {
    if (!session.nativeSessionId) throw new AppError('NATIVE_SESSION_NOT_STARTED', 'This conversation has not started yet', 409);
    const parsed = parseAgyProfile(profile.config);
    const command = typeof profile.config.executable === 'string' && profile.config.executable.trim()
      ? profile.config.executable.trim()
      : typeof profile.config.cliPath === 'string' && profile.config.cliPath.trim()
        ? profile.config.cliPath.trim()
        : 'agy';
    const nonDefaultDir = resolve(parsed.sourceDir) !== defaultAgySourceDir();
    return {
      argv: [
        command,
        ...(nonDefaultDir ? [`--gemini_dir=${parsed.sourceDir}`] : []),
        '--conversation',
        session.nativeSessionId,
      ],
      env: parsed.apiEndpoint ? { GOOGLE_GEMINI_BASE_URL: parsed.apiEndpoint } : {},
      ...(parsed.hasApiKey || profile.config.modelSource ? { credentialsOmitted: true } : {}),
    };
  }

  async terminalLaunch(host: AgentHost, context: AgentContext): Promise<{ spec: AgentLaunchSpec; keepsRuntime?: boolean }> {
    const id = context.session.nativeSessionId;
    const config = await agyLaunchConfig(host, context.profile);
    const parsed = parseAgyProfile(config);
    if (!id || !AGY_ID.test(id) || !existsSync(conversationDbPath(parsed.sourceDir, id))) {
      throw new AppError('AGY_SESSION_NOT_FOUND', 'The saved Antigravity session could not be found in this profile', 404);
    }
    const { env, secretEnv } = agyProfileEnvironment(parsed);
    const nonDefaultDir = resolve(parsed.sourceDir) !== defaultAgySourceDir();
    return {
      spec: {
        command: parsed.executable,
        args: [
          ...(nonDefaultDir ? [`--gemini_dir=${parsed.sourceDir}`] : []),
          '--conversation',
          id,
        ],
        ...(Object.keys(env).length ? { env } : {}),
        ...(Object.keys(secretEnv).length ? { secretEnv } : {}),
        cwd: context.project.cwd,
        title: 'Antigravity',
      },
    };
  }

  follow(host: AgentHost, context: AgentContext): () => void {
    const parsed = parseAgyProfile(context.profile.config);
    let seen = '';
    let busy = false;
    const timer = setInterval(() => {
      if (busy) return;
      busy = true;
      void (async () => {
        const id = host.view.session(context.session.id)?.nativeSessionId ?? context.session.nativeSessionId;
        if (!id || !AGY_ID.test(id)) return;
        const dbPath = conversationDbPath(parsed.sourceDir, id);
        const [dbStat, walStat] = await Promise.all([
          stat(dbPath).catch(() => undefined),
          stat(`${dbPath}-wal`).catch(() => undefined),
        ]);
        const stamp = dbStat ? `${dbStat.size}:${dbStat.mtimeMs}:${walStat?.size ?? 0}:${walStat?.mtimeMs ?? 0}` : '';
        if (stamp !== seen) {
          seen = stamp;
          if (dbStat) host.transcript.wake(context.session.id);
        }
      })().catch(() => undefined).finally(() => { busy = false; });
    }, FOLLOW_INTERVAL_MS);
    timer.unref?.();
    return () => { clearInterval(timer); };
  }
}
