import { open, readdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { isDescendantOf, listProcesses, tokenizeArgs, type ProcessEntry } from '@riffet/plugin-api/kit';
import type { Project, Session } from '../../../../../packages/contracts/src/index.js';
import { AppError } from '../../errors.js';
import { details, mapProcesses, nativeProcessAvailable, snapshot } from '../../process/index.js';
import { isPlaceholderTitle } from '../../session-title.js';
import type {
  ExternalHolder,
  ExternalSessionEntry,
  NativeBackendHost,
  NativeBackendProfileConfig,
  NativePtyLaunchSpec,
} from '../types.js';
import { findPiTranscript, piAgentDir } from './history.js';
import { piEnvironment, piLaunchCommand, piProfileAgentDir } from './models.js';
import { piCustomEndpoint, piProviderExtension } from './provider.js';

export { parsePsOutput, type ProcessEntry } from '@riffet/plugin-api/kit';

const HEAD_TAIL_BYTES = 64 * 1024;
const FOLLOW_INTERVAL_MS = 1_000;
const MAX_ENTRY_CACHE = 512;
const YIELD_EVERY = 16;

interface ParsedPiSession {
  readonly id: string;
  readonly cwd: string;
  readonly title: string;
  readonly preview?: string;
  readonly createdAt?: number;
}

interface CachedPiSession {
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly value: ParsedPiSession | null;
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

function extractMessageText(message: unknown): string | undefined {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return undefined;
  const record = message as Record<string, unknown>;
  if (record.role !== 'user') return undefined;
  const content = record.content;
  if (typeof content === 'string') return content.trim() || undefined;
  if (Array.isArray(content)) {
    const joined = content
      .flatMap(part => {
        if (!part || typeof part !== 'object' || Array.isArray(part)) return [];
        const p = part as Record<string, unknown>;
        return p.type === 'text' && typeof p.text === 'string' ? [p.text] : [];
      })
      .join('\n')
      .trim();
    return joined || undefined;
  }
  return undefined;
}

async function readHeadAndTailLines(path: string, size: number): Promise<string[]> {
  let handle;
  try {
    handle = await open(path, 'r');
    if (size <= HEAD_TAIL_BYTES * 2) {
      const buf = Buffer.alloc(size);
      const { bytesRead } = await handle.read(buf, 0, size, 0);
      return buf.toString('utf8', 0, bytesRead).split('\n').filter(Boolean);
    }
    const headBuf = Buffer.alloc(HEAD_TAIL_BYTES);
    const tailBuf = Buffer.alloc(HEAD_TAIL_BYTES);
    const [headRead, tailRead] = await Promise.all([
      handle.read(headBuf, 0, HEAD_TAIL_BYTES, 0),
      handle.read(tailBuf, 0, HEAD_TAIL_BYTES, Math.max(0, size - HEAD_TAIL_BYTES)),
    ]);
    const headLines = headBuf.toString('utf8', 0, headRead.bytesRead).split('\n');
    // Drop possibly truncated last line of head and first line of tail.
    if (headLines.length > 1) headLines.pop();
    const tailLines = tailBuf.toString('utf8', 0, tailRead.bytesRead).split('\n');
    if (tailLines.length > 1) tailLines.shift();
    return [...headLines, ...tailLines].filter(Boolean);
  } catch {
    return [];
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function parsePiSessionFile(path: string, size: number): Promise<ParsedPiSession | null> {
  const lines = await readHeadAndTailLines(path, size);
  if (!lines.length) return null;

  let headerId: string | undefined;
  let cwd: string | undefined;
  let createdAt: number | undefined;
  let latestName: string | undefined;
  let firstPrompt: string | undefined;

  for (let i = 0; i < lines.length; i += 1) {
    let parsed: unknown;
    try { parsed = JSON.parse(lines[i]!); } catch { continue; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const entry = parsed as Record<string, unknown>;
    if (i === 0) {
      if (entry.type !== 'session' || typeof entry.id !== 'string' || !entry.id.trim()) return null;
      headerId = entry.id.trim();
      if (typeof entry.cwd === 'string' && entry.cwd.trim()) cwd = entry.cwd.trim();
      if (typeof entry.timestamp === 'string') {
        const ms = Date.parse(entry.timestamp);
        if (Number.isFinite(ms)) createdAt = ms;
      }
      continue;
    }
    if (entry.type === 'session_info' && typeof entry.name === 'string' && entry.name.trim()) {
      latestName = entry.name.trim();
    } else if (!firstPrompt && entry.type === 'message') {
      firstPrompt = extractMessageText(entry.message);
    }
  }

  if (!headerId || !cwd) return null;
  const hasCustomName = Boolean(latestName && !isPlaceholderTitle(latestName));
  if (!firstPrompt && !hasCustomName) return null;
  const clippedPrompt = firstPrompt ? clipText(firstPrompt, 120) : undefined;
  const title = hasCustomName ? clipText(latestName!, 120) : clippedPrompt!;
  const preview = hasCustomName && clippedPrompt && clippedPrompt !== title ? clipText(firstPrompt!, 200) : undefined;
  return {
    id: headerId,
    cwd,
    title,
    ...(preview ? { preview } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
  };
}

function isPiProcess(tokens: string[], executableNames: Set<string>): boolean {
  for (let i = 0; i < Math.min(tokens.length, 3); i += 1) {
    const token = tokens[i]!;
    if (token.startsWith('-')) continue;
    if (executableNames.has(basename(token))) return true;
  }
  return false;
}

function sessionRefFromArgs(tokens: string[]): string | undefined {
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if ((token === '--session' || token === '--session-id') && i + 1 < tokens.length) {
      const value = tokens[i + 1]!;
      return value && !value.startsWith('-') ? value : undefined;
    }
    for (const prefix of ['--session=', '--session-id=']) {
      if (token.startsWith(prefix)) {
        const value = token.slice(prefix.length);
        return value || undefined;
      }
    }
  }
  return undefined;
}

function sessionIdFromRef(ref: string): string {
  const name = basename(ref);
  if (name.endsWith('.jsonl')) {
    const stem = name.slice(0, -'.jsonl'.length);
    const sep = stem.lastIndexOf('_');
    return sep >= 0 ? stem.slice(sep + 1) : stem;
  }
  return ref;
}

export function piHoldersFromProcesses(
  processes: readonly ProcessEntry[],
  ownPids: ReadonlySet<number>,
  executable?: string,
): Map<string, ExternalHolder> {
  const names = new Set(['pi']);
  if (executable && !executable.startsWith('shell:')) {
    const base = basename(executable);
    if (base) names.add(base);
  }
  const parentByPid = new Map<number, number>();
  for (const proc of processes) parentByPid.set(proc.pid, proc.ppid);

  const holders = new Map<string, ExternalHolder>();
  for (const proc of processes) {
    const tokens = tokenizeArgs(proc.args);
    if (!tokens.length || !isPiProcess(tokens, names)) continue;
    const ref = sessionRefFromArgs(tokens);
    if (!ref) continue;
    const id = sessionIdFromRef(ref);
    if (!id) continue;
    const ours = isDescendantOf(proc.pid, ownPids, parentByPid);
    const existing = holders.get(id);
    if (!existing || (!ours && existing.ours)) {
      holders.set(id, { pid: proc.pid, ours });
    }
  }
  return holders;
}

async function collectSessionFiles(sessionsRoot: string): Promise<string[]> {
  const files: string[] = [];
  let entries;
  try {
    entries = await readdir(sessionsRoot, { withFileTypes: true });
  } catch {
    return files;
  }
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      files.push(join(sessionsRoot, entry.name));
    } else if (entry.isDirectory()) {
      const subDir = join(sessionsRoot, entry.name);
      const subEntries = await readdir(subDir, { withFileTypes: true }).catch(() => []);
      for (const sub of subEntries) {
        if (sub.isFile() && sub.name.endsWith('.jsonl')) files.push(join(subDir, sub.name));
      }
    }
  }
  return files;
}

export async function collectOwnPiPanePids(host: NativeBackendHost, extraPids?: Iterable<number>): Promise<Set<number>> {
  const pids = new Set<number>(extraPids);
  const terminals = (host.listTerminals?.() ?? []).filter(terminal => terminal.state === 'running');
  await Promise.all(terminals.map(async terminal => {
    const pid = await host.terminal.panePid(terminal.id).catch(() => undefined);
    if (pid !== undefined) pids.add(pid);
  }));
  return pids;
}

const PI_INTERPRETERS = ['MainThread', 'node', 'nodejs', 'bun', 'deno', 'sh', 'bash', 'zsh', 'python', 'python3'] as const;

function quoteArg(arg: string): string {
  const dq = '"';
  const sq = "'";
  if (!arg || !(/\s/.test(arg) || arg.includes(dq) || arg.includes(sq))) return arg;
  if (!arg.includes(dq)) return dq + arg + dq;
  if (!arg.includes(sq)) return sq + arg + sq;
  return arg.split(dq).map(part => dq + part + dq).join(sq + dq + sq);
}

/**
 * Scans running processes for candidate `pi` CLIs using the native process snapshot when available,
 * reading argv only for `pi` / configured executable / script interpreters while keeping every row's
 * `(pid, ppid)` so `isDescendantOf` ancestry checks remain complete.
 */
export async function scanPiProcesses(executable?: string): Promise<ProcessEntry[]> {
  if (!nativeProcessAvailable) return listProcesses();
  const table = await snapshot();
  if (!table) return [];
  const names = ['pi'];
  if (executable && !executable.startsWith('shell:')) {
    const base = basename(executable);
    if (base && !names.includes(base)) names.push(base);
  }
  const rows = [...table.rows.values()];
  const candidates = rows.filter(row => row.pid !== process.pid
    && row.name.length > 0
    && (names.some(name => row.name.startsWith(name) || name.startsWith(row.name))
      || PI_INTERPRETERS.some(interp => row.name === interp || row.name.startsWith(interp))));
  const argvByPid = new Map<number, string>();
  await mapProcesses(candidates, async row => {
    const info = await details(row, ['argv']);
    if (info?.argv?.length) {
      argvByPid.set(row.pid, info.argv.filter(arg => arg.length > 0).map(quoteArg).join(' '));
    }
  });
  return rows.map((row): ProcessEntry => ({
    pid: row.pid,
    ppid: row.ppid,
    args: argvByPid.get(row.pid) ?? '',
  }));
}

export class PiExternalSessions {
  private readonly entryCache = new Map<string, CachedPiSession>();

  clear(): void {
    this.entryCache.clear();
  }

  async list(
    profile: NativeBackendProfileConfig,
    ownPids: ReadonlySet<number>,
    options: { includeNonInteractive: boolean; limit: number; signal: AbortSignal },
  ): Promise<ExternalSessionEntry[]> {
    const sessionsRoot = join(piProfileAgentDir(profile), 'sessions');
    const configured = typeof profile.config.executable === 'string' ? profile.config.executable : undefined;
    const [files, processes] = await Promise.all([collectSessionFiles(sessionsRoot), scanPiProcesses(configured)]);
    const holders = piHoldersFromProcesses(processes, ownPids, configured);

    const results: ExternalSessionEntry[] = [];
    let readCount = 0;

    for (const filePath of files) {
      if (options.signal.aborted) break;
      const fileStat = await stat(filePath).catch(() => undefined);
      if (!fileStat?.isFile()) continue;

      let parsed: ParsedPiSession | null;
      const cached = lruGet(this.entryCache, filePath);
      if (cached && cached.ino === fileStat.ino && cached.size === fileStat.size && cached.mtimeMs === fileStat.mtimeMs) {
        parsed = cached.value;
      } else {
        parsed = await parsePiSessionFile(filePath, fileStat.size);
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
      const updatedAt = Math.max(Math.round(fileStat.mtimeMs), parsed.createdAt ?? 0);
      const live = holders.get(parsed.id);
      results.push({
        nativeSessionId: parsed.id,
        cwd: parsed.cwd,
        title: parsed.title,
        ...(parsed.preview ? { preview: parsed.preview } : {}),
        updatedAt,
        source: 'cli',
        ...(live ? { live } : {}),
      });
    }

    results.sort((a, b) => b.updatedAt - a.updatedAt);
    return options.limit > 0 ? results.slice(0, options.limit) : results;
  }

  async holder(profile: NativeBackendProfileConfig, ownPids: ReadonlySet<number>, nativeSessionId: string): Promise<ExternalHolder | undefined> {
    const configured = typeof profile.config.executable === 'string' ? profile.config.executable : undefined;
    const processes = await scanPiProcesses(configured);
    return piHoldersFromProcesses(processes, ownPids, configured).get(nativeSessionId);
  }

  resumeCommand(session: Session, profile: NativeBackendProfileConfig): { argv: string[]; env: Record<string, string>; credentialsOmitted?: boolean } {
    if (!session.nativeSessionId) throw new AppError('NATIVE_SESSION_NOT_STARTED', 'This conversation has not started yet', 409);
    const configured = typeof profile.config.executable === 'string' && profile.config.executable.trim()
      ? profile.config.executable.trim()
      : 'pi';
    const command = configured.startsWith('shell:') ? configured.slice('shell:'.length) : configured;
    const agentDir = resolve(piProfileAgentDir(profile));
    const env: Record<string, string> = agentDir !== piAgentDir() ? { PI_CODING_AGENT_DIR: agentDir } : {};
    const hasCustomProvider = Boolean(piCustomEndpoint(profile) || (typeof profile.config.apiKey === 'string' && profile.config.apiKey.trim()));
    return {
      argv: [command, '--session', session.nativeSessionId],
      env,
      ...(hasCustomProvider ? { credentialsOmitted: true } : {}),
    };
  }

  async terminalLaunch(
    session: Session,
    project: Project,
    profile: NativeBackendProfileConfig,
    stateDir?: string,
  ): Promise<{ spec: NativePtyLaunchSpec }> {
    const id = session.nativeSessionId;
    const configDir = typeof profile.config.configDir === 'string' ? profile.config.configDir : undefined;
    const file = id ? await findPiTranscript(id, project.cwd, configDir) : undefined;
    if (!file) throw new AppError('PI_SESSION_NOT_FOUND', 'The saved pi session could not be found in this profile', 404);
    const launch = piLaunchCommand(profile);
    const piEnv = piEnvironment(profile);
    const env: Record<string, string> = piEnv.PI_CODING_AGENT_DIR ? { PI_CODING_AGENT_DIR: piEnv.PI_CODING_AGENT_DIR } : {};
    const providerExtension = piCustomEndpoint(profile)
      ? await piProviderExtension(profile, stateDir ?? join(tmpdir(), 'riffet-pi-runtime'))
      : undefined;
    const providerKey = providerExtension?.env.RIFFET_PI_PROVIDER_KEY;
    const secretEnv: Record<string, string> = typeof providerKey === 'string' && providerKey
      ? { RIFFET_PI_PROVIDER_KEY: providerKey }
      : {};
    return {
      spec: {
        command: launch.command,
        args: [
          ...launch.args,
          '--session', file,
          ...(providerExtension ? ['-e', providerExtension.path] : []),
        ],
        ...(Object.keys(env).length ? { env } : {}),
        ...(Object.keys(secretEnv).length ? { secretEnv } : {}),
        cwd: project.cwd,
        title: 'pi',
      },
    };
  }

  follow(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig, onChange: () => void): () => void {
    const configDir = typeof profile.config.configDir === 'string' ? profile.config.configDir : undefined;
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
          file = id ? await findPiTranscript(id, cwd, configDir) : undefined;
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
