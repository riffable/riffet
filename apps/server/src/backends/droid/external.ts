import { execFile } from 'node:child_process';
import { open, readdir, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import type { Project, Session } from '../../../../../packages/contracts/src/index.js';
import { AppError } from '../../errors.js';
import { isPlaceholderTitle } from '../../session-title.js';
import type {
  ExternalHolder,
  ExternalSessionEntry,
  NativeBackendHost,
  NativeBackendProfileConfig,
  NativePtyLaunchSpec,
} from '../types.js';
import { droidSessionsRoot, findDroidTranscript } from './history.js';
import { launchCommand } from './runtime-shared.js';

const execFileAsync = promisify(execFile);

const HEAD_TAIL_BYTES = 64 * 1024;
const PS_TIMEOUT_MS = 2_000;
const FOLLOW_INTERVAL_MS = 1_000;
const MAX_ENTRY_CACHE = 512;
const YIELD_EVERY = 16;

interface ParsedDroidSession {
  readonly id: string;
  readonly cwd: string;
  readonly title: string;
  readonly preview?: string;
}

interface CachedDroidSession {
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly value: ParsedDroidSession | null;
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

function isDroidPlaceholderTitle(title: string | undefined): boolean {
  const trimmed = title?.trim();
  if (!trimmed) return true;
  if (/^(?:start new chat|new session)$/i.test(trimmed)) return true;
  return isPlaceholderTitle(trimmed);
}

function extractHumanPrompt(entry: Record<string, unknown>): string | undefined {
  if (entry.type !== 'message') return undefined;
  if (typeof entry.id === 'string' && entry.id.startsWith('context-')) return undefined;
  const message = entry.message;
  if (!message || typeof message !== 'object' || Array.isArray(message)) return undefined;
  const msg = message as Record<string, unknown>;
  if (msg.role !== 'user') return undefined;
  const raw = typeof msg.content === 'string'
    ? msg.content
    : Array.isArray(msg.content)
      ? msg.content
          .flatMap(part => {
            if (!part || typeof part !== 'object' || Array.isArray(part)) return [];
            const p = part as Record<string, unknown>;
            return p.type === 'text' && typeof p.text === 'string' ? [p.text] : [];
          })
          .join('\n')
      : '';
  const stripped = raw.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
  return stripped || undefined;
}

async function readHeadLines(path: string, size: number): Promise<string[]> {
  let handle;
  try {
    handle = await open(path, 'r');
    const length = Math.min(size, HEAD_TAIL_BYTES);
    const buf = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buf, 0, length, 0);
    const lines = buf.toString('utf8', 0, bytesRead).split('\n');
    if (size > length && lines.length > 1) lines.pop();
    return lines.filter(Boolean);
  } catch {
    return [];
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function parseDroidSessionFile(path: string, size: number): Promise<ParsedDroidSession | null> {
  const lines = await readHeadLines(path, size);
  if (!lines.length) return null;

  let sessionId: string | undefined;
  let cwd: string | undefined;
  let headerTitle: string | undefined;
  let firstPrompt: string | undefined;

  for (let i = 0; i < lines.length; i += 1) {
    let parsed: unknown;
    try { parsed = JSON.parse(lines[i]!); } catch { continue; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const entry = parsed as Record<string, unknown>;
    if (entry.type === 'session_start') {
      if (typeof entry.id === 'string' && entry.id.trim()) sessionId = entry.id.trim();
      if (typeof entry.cwd === 'string' && entry.cwd.trim()) cwd = entry.cwd.trim();
      if (typeof entry.title === 'string' && entry.title.trim()) headerTitle = entry.title.trim();
      continue;
    }
    if (!firstPrompt) {
      firstPrompt = extractHumanPrompt(entry);
      if (firstPrompt && sessionId && cwd) break;
    }
  }

  if (!sessionId || !cwd) return null;
  const hasCustomTitle = !isDroidPlaceholderTitle(headerTitle);
  if (!firstPrompt && !hasCustomTitle) return null;
  const clippedPrompt = firstPrompt ? clipText(firstPrompt, 120) : undefined;
  const title = hasCustomTitle ? clipText(headerTitle!, 120) : clippedPrompt!;
  const preview = hasCustomTitle && clippedPrompt && clippedPrompt !== title ? clipText(firstPrompt!, 200) : undefined;
  return {
    id: sessionId,
    cwd,
    title,
    ...(preview ? { preview } : {}),
  };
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

function isDroidProcess(tokens: string[], executableNames: Set<string>): boolean {
  for (let i = 0; i < Math.min(tokens.length, 3); i += 1) {
    const token = tokens[i]!;
    if (token.startsWith('-')) continue;
    if (executableNames.has(basename(token))) return true;
  }
  return false;
}

function sessionIdFromArgs(tokens: string[]): string | undefined {
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if ((token === '--resume' || token === '-r' || token === '--session-id' || token === 'resume') && i + 1 < tokens.length) {
      const value = tokens[i + 1]!;
      if (value && !value.startsWith('-')) return value;
    }
    for (const prefix of ['--resume=', '-r=', '--session-id=']) {
      if (token.startsWith(prefix)) {
        const value = token.slice(prefix.length);
        if (value) return value;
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

export function droidHoldersFromProcesses(
  processes: readonly ProcessEntry[],
  ownPids: ReadonlySet<number>,
  executable?: string,
): Map<string, ExternalHolder> {
  const names = new Set(['droid']);
  if (executable && !executable.startsWith('shell:')) {
    const base = basename(executable);
    if (base) names.add(base);
  }
  const parentByPid = new Map<number, number>();
  for (const proc of processes) parentByPid.set(proc.pid, proc.ppid);

  const holders = new Map<string, ExternalHolder>();
  for (const proc of processes) {
    const tokens = tokenizeArgs(proc.args);
    if (!tokens.length || !isDroidProcess(tokens, names)) continue;
    const id = sessionIdFromArgs(tokens);
    if (!id) continue;
    const ours = isDescendantOf(proc.pid, ownPids, parentByPid);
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

async function collectSessionFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return files;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const subDir = join(root, entry.name);
    const subEntries = await readdir(subDir, { withFileTypes: true }).catch(() => []);
    for (const sub of subEntries) {
      if (sub.isFile() && sub.name.endsWith('.jsonl')) files.push(join(subDir, sub.name));
    }
  }
  return files;
}

export class DroidExternalSessions {
  private readonly entryCache = new Map<string, CachedDroidSession>();

  clear(): void {
    this.entryCache.clear();
  }

  async list(
    profile: NativeBackendProfileConfig,
    ownPids: ReadonlySet<number>,
    options: { includeNonInteractive: boolean; limit: number; signal: AbortSignal },
    root = droidSessionsRoot(),
  ): Promise<ExternalSessionEntry[]> {
    const [files, processes] = await Promise.all([collectSessionFiles(root), listProcesses()]);
    const configured = typeof profile.config.executable === 'string' ? profile.config.executable : undefined;
    const holders = droidHoldersFromProcesses(processes, ownPids, configured);

    const results: ExternalSessionEntry[] = [];
    let readCount = 0;

    for (const filePath of files) {
      if (options.signal.aborted) break;
      const fileStat = await stat(filePath).catch(() => undefined);
      if (!fileStat?.isFile()) continue;

      let parsed: ParsedDroidSession | null;
      const cached = lruGet(this.entryCache, filePath);
      if (cached && cached.ino === fileStat.ino && cached.size === fileStat.size && cached.mtimeMs === fileStat.mtimeMs) {
        parsed = cached.value;
      } else {
        parsed = await parseDroidSessionFile(filePath, fileStat.size);
        lruSet(this.entryCache, filePath, {
          ino: fileStat.ino,
          size: fileStat.size,
          mtimeMs: fileStat.mtimeMs,
          value: parsed,
        }, MAX_ENTRY_CACHE);
        readCount += 1;
        if (readCount % YIELD_EVERY === 0) await yieldTurn();
      }

      if (!parsed) continue;
      const live = holders.get(parsed.id);
      results.push({
        nativeSessionId: parsed.id,
        cwd: parsed.cwd,
        title: parsed.title,
        ...(parsed.preview ? { preview: parsed.preview } : {}),
        updatedAt: Math.round(fileStat.mtimeMs),
        source: 'cli',
        ...(live ? { live } : {}),
      });
    }

    results.sort((a, b) => b.updatedAt - a.updatedAt);
    return options.limit > 0 ? results.slice(0, options.limit) : results;
  }

  async holder(profile: NativeBackendProfileConfig, ownPids: ReadonlySet<number>, nativeSessionId: string): Promise<ExternalHolder | undefined> {
    const processes = await listProcesses();
    const configured = typeof profile.config.executable === 'string' ? profile.config.executable : undefined;
    return droidHoldersFromProcesses(processes, ownPids, configured).get(nativeSessionId);
  }

  resumeCommand(session: Session, profile: NativeBackendProfileConfig): { argv: string[]; env: Record<string, string>; credentialsOmitted?: boolean } {
    if (!session.nativeSessionId) throw new AppError('NATIVE_SESSION_NOT_STARTED', 'This conversation has not started yet', 409);
    const configured = typeof profile.config.executable === 'string' && profile.config.executable.trim()
      ? profile.config.executable.trim()
      : 'droid';
    const command = configured.startsWith('shell:') ? configured.slice('shell:'.length) : configured;
    const hasApiKey = typeof profile.config.apiKey === 'string' && profile.config.apiKey.trim().length > 0;
    return {
      argv: [command, '--resume', session.nativeSessionId],
      env: {},
      ...(hasApiKey ? { credentialsOmitted: true } : {}),
    };
  }

  async terminalLaunch(session: Session, project: Project, profile: NativeBackendProfileConfig, root = droidSessionsRoot()): Promise<{ spec: NativePtyLaunchSpec }> {
    const id = session.nativeSessionId;
    const file = id ? await findDroidTranscript(id, project.cwd, root) : undefined;
    if (!id || !file) throw new AppError('DROID_SESSION_NOT_FOUND', 'The saved Droid session could not be found in this profile', 404);
    const launch = launchCommand(profile);
    const apiKey = typeof profile.config.apiKey === 'string' && profile.config.apiKey.trim() ? profile.config.apiKey.trim() : undefined;
    return {
      spec: {
        command: launch.command,
        args: [...launch.args, '--resume', id],
        ...(apiKey ? { secretEnv: { FACTORY_API_KEY: apiKey } } : {}),
        cwd: project.cwd,
        title: 'Droid',
      },
    };
  }

  follow(host: NativeBackendHost, session: Session, onChange: () => void, root = droidSessionsRoot()): () => void {
    let file: string | undefined;
    let located: string | undefined;
    let seen = '';
    let busy = false;
    const timer = setInterval(() => {
      if (busy) return;
      busy = true;
      void (async () => {
        const current = host.getSession(session.id);
        const id = current?.nativeSessionId ?? session.nativeSessionId;
        const cwd = host.getProject(current?.projectId ?? session.projectId).cwd;
        if (id !== located || !file) {
          located = id;
          file = id ? await findDroidTranscript(id, cwd, root) : undefined;
        }
        const info = file ? await stat(file).catch(() => undefined) : undefined;
        const stamp = info ? `${info.size}:${info.mtimeMs}` : '';
        if (stamp !== seen) {
          seen = stamp;
          if (info) onChange();
        }
      })().catch(() => undefined).finally(() => { busy = false; });
    }, FOLLOW_INTERVAL_MS);
    timer.unref?.();
    return () => { clearInterval(timer); };
  }
}
