import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import type {
  AgentExternalHolder,
  AgentExternalScan,
  AgentExternalSession,
  AgentHost,
  AgentLaunchSpec,
  AgentProfile,
  AgentProjectView,
  AgentSessionView,
} from '@riffet/plugin-api/experimental/agent';
import { AppError, isPlaceholderTitle } from '@riffet/plugin-api/kit';
import { cursorLaunchSpec, resolveCursorExecutable, type CursorLaunchProfile } from '../cli-driver.js';
import { chatStorePath, decodeRoot, protoFields, userQuery, type ChatMessage, type ChatMeta } from '../native/chat-store.js';

const execFileAsync = promisify(execFile);

/** Matches an MD5 hex digest used by cursor-agent for `<configDir>/chats/<md5(cwd)>/`. */
const MD5_HEX = /^[a-f0-9]{32}$/;
/** Process scan timeout; failing or timing out treats live detection as absent rather than blocking the list. */
const PS_TIMEOUT_MS = 2_000;
/** Poll interval when following an external terminal session's `store.db` for transcript updates. */
const FOLLOW_INTERVAL_MS = 1_000;
/** Max cached parsed `store.db` entries per `CursorExternalSessions` instance. */
const MAX_ENTRY_CACHE = 512;
/** Max cached `md5(cwd)` → `cwd` resolutions per `CursorExternalSessions` instance. */
const MAX_HASH_CWD_CACHE = 256;
/** Max message blobs inspected per `store.db` to find the first human prompt and workspace path. */
const MAX_SCAN_MESSAGES = 16;
/** Fallback blob scan limit when `Workspace Path` is not in the early root messages. */
const MAX_CWD_FALLBACK_BLOBS = 12;
/** Yield back to the event loop after reading this many `store.db` files. */
const YIELD_EVERY = 16;

interface ParsedStoreEntry {
  readonly agentId: string;
  readonly title: string;
  readonly preview?: string;
  readonly gitBranch?: string;
  readonly createdAt?: number;
  readonly cwd?: string;
}

interface CachedStoreEntry {
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly walSize: number;
  readonly walMtimeMs: number;
  readonly value: ParsedStoreEntry | null;
}

export interface ProcessEntry {
  readonly pid: number;
  readonly ppid: number;
  readonly args: string;
}

const md5 = (value: string): string => createHash('md5').update(value).digest('hex');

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

function parseMessageBlob(data: Uint8Array | undefined): ChatMessage | undefined {
  if (!data || data[0] !== 0x7b) return undefined;
  try {
    const value = JSON.parse(Buffer.from(data).toString('utf8')) as ChatMessage;
    return typeof value.role === 'string' && (typeof value.content === 'string' || Array.isArray(value.content)) ? value : undefined;
  } catch {
    return undefined;
  }
}

function messageRawText(message: ChatMessage): string {
  if (typeof message.content === 'string') return message.content;
  return message.content
    .flatMap(part => (part.type === 'text' && typeof part.text === 'string' ? [part.text] : []))
    .join('\n');
}

function extractGitBranch(text: string): string | undefined {
  const match = /<git_status>[\s\S]*?^##\s+([^\s.]+)/m.exec(text);
  const branch = match?.[1]?.trim();
  if (!branch || branch === 'HEAD' || branch === 'No') return undefined;
  return branch;
}

/**
 * Extracts and MD5-verifies the workspace path corresponding to `dirHash` from raw message/blob text.
 * Matches only candidates whose `md5(candidate) === dirHash` (also trying unescaped JSON newlines and
 * `realpathSync`), so an unrelated path mentioned in conversation text is never mistakenly adopted.
 */
export function resolveHashCwdFromText(text: string, dirHash: string): string | undefined {
  const candidates = new Set<string>();
  const addCandidate = (raw: string | undefined) => {
    if (!raw) return;
    // Inside JSON-encoded blobs, newlines appear as literal `\n`; split before stripping trailing noise.
    const firstLine = raw.split(/\\r|\\n|\r|\n/)[0]?.trim();
    if (!firstLine) return;
    const cleaned = firstLine.replace(/[",;)`']+$/g, '').trim();
    if (!cleaned.startsWith('/')) return;
    candidates.add(cleaned);
    if (cleaned.length > 1 && cleaned.endsWith('/')) candidates.add(cleaned.replace(/\/+$/, ''));
  };

  for (const pattern of [
    /Workspace Path:\s*([^\r\n"]+)/g,
    /Git repo:\s*([^\r\n"]+)/g,
    /Current working directory:\s*([^\r\n"]+)/gi,
  ]) {
    for (const match of text.matchAll(pattern)) addCandidate(match[1]);
  }

  for (const candidate of candidates) {
    if (md5(candidate) === dirHash) return candidate;
    try {
      const real = realpathSync(candidate);
      if (real !== candidate && md5(real) === dirHash) return real;
    } catch { /* path may no longer exist locally */ }
  }
  return undefined;
}

function firstArchiveMessageIds(db: DatabaseSync, archiveId: string): string[] {
  const row = db.prepare('SELECT data FROM blobs WHERE id = ?').get(archiveId) as { data?: Uint8Array } | undefined;
  if (!row?.data) return [];
  try {
    return protoFields(row.data)
      .filter(([field, value]) => field === 1 && value instanceof Uint8Array && value.length === 32)
      .map(([, value]) => Buffer.from(value as Uint8Array).toString('hex'));
  } catch {
    return [];
  }
}

function readStoreDb(dbPath: string, dirHash: string, knownCwd: string | undefined): ParsedStoreEntry | null {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1_000 });
    const metaRow = db.prepare("SELECT value FROM meta WHERE key = '0'").get() as { value?: string } | undefined;
    if (!metaRow?.value) return null;
    let meta: ChatMeta;
    try {
      meta = JSON.parse(Buffer.from(metaRow.value, 'hex').toString('utf8')) as ChatMeta;
    } catch {
      return null;
    }
    if (!meta.agentId || meta.subagentInfo || !meta.latestRootBlobId) return null;

    const blobStmt = db.prepare('SELECT data FROM blobs WHERE id = ?');
    const rootRow = blobStmt.get(meta.latestRootBlobId) as { data?: Uint8Array } | undefined;
    if (!rootRow?.data) return null;
    const root = decodeRoot(rootRow.data);

    const candidateIds: string[] = [];
    if (root.compactionIds?.length) {
      candidateIds.push(...firstArchiveMessageIds(db, root.compactionIds[0]!).slice(0, MAX_SCAN_MESSAGES));
    }
    for (const id of root.messageIds) {
      if (candidateIds.length >= MAX_SCAN_MESSAGES) break;
      candidateIds.push(id);
    }

    let firstPrompt: string | undefined;
    let gitBranch: string | undefined;
    let resolvedCwd = knownCwd;

    for (const id of candidateIds) {
      const row = blobStmt.get(id) as { data?: Uint8Array } | undefined;
      const message = parseMessageBlob(row?.data);
      if (!message) continue;
      const rawText = messageRawText(message);
      if (!resolvedCwd && rawText) resolvedCwd = resolveHashCwdFromText(rawText, dirHash);
      if (!gitBranch && rawText) gitBranch = extractGitBranch(rawText);
      if (!firstPrompt && message.role === 'user') firstPrompt = userQuery(message)?.text;
      if (firstPrompt && resolvedCwd) break;
    }

    if (!resolvedCwd) {
      const fallbackRows = db.prepare(`SELECT data FROM blobs LIMIT ${MAX_CWD_FALLBACK_BLOBS}`).all() as Array<{ data?: Uint8Array }>;
      for (const row of fallbackRows) {
        if (!row.data) continue;
        const text = Buffer.from(row.data).toString('utf8');
        const found = resolveHashCwdFromText(text, dirHash);
        if (found) {
          resolvedCwd = found;
          break;
        }
      }
    }

    const rawName = typeof meta.name === 'string' ? meta.name.trim() : '';
    const hasCustomName = rawName.length > 0 && !isPlaceholderTitle(rawName);
    if (!firstPrompt && !hasCustomName) return null;
    if (!firstPrompt && root.messageIds.length === 0 && !root.compactionIds?.length) return null;

    const clippedPrompt = firstPrompt ? clipText(firstPrompt, 120) : undefined;
    const title = hasCustomName ? clipText(rawName, 120) : clippedPrompt!;
    const preview = hasCustomName && clippedPrompt && clippedPrompt !== title ? clipText(firstPrompt!, 200) : undefined;
    const createdAt = typeof meta.createdAt === 'number' && Number.isFinite(meta.createdAt) ? meta.createdAt : undefined;

    return {
      agentId: meta.agentId,
      title,
      ...(preview ? { preview } : {}),
      ...(gitBranch ? { gitBranch } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}),
      ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
    };
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* already closed */ }
  }
}

/** Splits a `ps` argument string into tokens while respecting simple single/double quotes. */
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
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

function isCursorProcess(tokens: string[], executableNames: Set<string>): boolean {
  const head = tokens.slice(0, 4);
  for (let i = 0; i < head.length; i += 1) {
    const token = head[i]!;
    if (token.startsWith('-')) continue;
    const base = basename(token);
    if (i < 2 && executableNames.has(base)) return true;
    if (token.includes('/cursor-agent/') || token.includes('\\cursor-agent\\')) return true;
  }
  return false;
}

function resumedChatId(tokens: string[]): string | undefined {
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token === '--resume' && i + 1 < tokens.length) {
      const value = tokens[i + 1]!;
      return value && !value.startsWith('-') ? value : undefined;
    }
    if (token.startsWith('--resume=')) {
      const value = token.slice('--resume='.length);
      return value || undefined;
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

/**
 * Pure process-table matcher: finds live `cursor-agent --resume <id>` processes and tags whether
 * each belongs to one of Riffet's own terminal panes (`ownPanePids`).
 */
export function cursorHoldersFromProcesses(
  processes: readonly ProcessEntry[],
  ownPanePids: ReadonlySet<number>,
  executable?: string,
): Map<string, AgentExternalHolder> {
  const executableNames = new Set(['cursor-agent', 'agent']);
  if (executable && !executable.startsWith('shell:')) {
    const base = basename(executable);
    if (base) executableNames.add(base);
  }
  const parentByPid = new Map<number, number>();
  for (const proc of processes) parentByPid.set(proc.pid, proc.ppid);

  const holders = new Map<string, AgentExternalHolder>();
  for (const proc of processes) {
    const tokens = tokenizeArgs(proc.args);
    if (!tokens.length || !isCursorProcess(tokens, executableNames)) continue;
    const chatId = resumedChatId(tokens);
    if (!chatId) continue;
    const ours = isDescendantOf(proc.pid, ownPanePids, parentByPid);
    const existing = holders.get(chatId);
    // Prefer an external holder over an internal one if both ever appear, so conflict detection stays conservative.
    if (!existing || (!ours && existing.ours)) {
      holders.set(chatId, { pid: proc.pid, ours });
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

function defaultCursorConfigDir(): string {
  return resolve(join(homedir(), '.cursor'));
}

function resolveResumeExecutable(launch: CursorLaunchProfile, profile: AgentProfile): { command: string; legacy?: true } {
  if (launch.executable.startsWith('shell:')) return { command: launch.executable.slice('shell:'.length) };
  const configured = typeof profile.config.executable === 'string' && profile.config.executable.trim()
    ? profile.config.executable.trim()
    : typeof profile.config.cliPath === 'string' && profile.config.cliPath.trim()
      ? profile.config.cliPath.trim()
      : undefined;
  const command = configured || 'cursor-agent';
  // A launcher that now runs Grok Build hands the chat to the Cursor CLI it replaced.
  const target = resolveCursorExecutable(command);
  return target.legacy ? { command: target.executable, legacy: true } : { command };
}

export class CursorExternalSessions {
  private readonly entryCache = new Map<string, CachedStoreEntry>();
  private readonly hashCwdCache = new Map<string, string>();

  clear(): void {
    this.entryCache.clear();
    this.hashCwdCache.clear();
  }

  async list(host: AgentHost, launch: CursorLaunchProfile, options: Partial<AgentExternalScan> = {}): Promise<AgentExternalSession[]> {
    const chatsRoot = join(launch.configDir, 'chats');
    let hashEntries;
    try {
      hashEntries = await readdir(chatsRoot, { withFileTypes: true });
    } catch {
      return [];
    }

    const knownHashToCwd = this.buildKnownHashMap(host);
    const [processes, ownPanePids] = await Promise.all([listProcesses(), collectOwnPanePids(host)]);
    const holders = cursorHoldersFromProcesses(processes, ownPanePids, launch.executable);

    const results: AgentExternalSession[] = [];
    let readCount = 0;

    for (const hashEntry of hashEntries) {
      if (options.signal?.aborted) break;
      if (!hashEntry.isDirectory() || !MD5_HEX.test(hashEntry.name)) continue;
      const dirHash = hashEntry.name;

      const hashDir = join(chatsRoot, dirHash);
      let chatEntries;
      try {
        chatEntries = await readdir(hashDir, { withFileTypes: true });
      } catch {
        continue;
      }

      let resolvedCwd = knownHashToCwd.get(dirHash) ?? lruGet(this.hashCwdCache, dirHash);
      if (resolvedCwd) lruSet(this.hashCwdCache, dirHash, resolvedCwd, MAX_HASH_CWD_CACHE);

      const dirSessions: Array<{ entry: ParsedStoreEntry; updatedAt: number; live?: AgentExternalHolder }> = [];
      for (const chatEntry of chatEntries) {
        if (options.signal?.aborted) break;
        if (!chatEntry.isDirectory()) continue;
        const dbPath = join(hashDir, chatEntry.name, 'store.db');
        const dbStat = await stat(dbPath).catch(() => undefined);
        if (!dbStat?.isFile()) continue;
        const walStat = await stat(`${dbPath}-wal`).catch(() => undefined);
        const walSize = walStat?.isFile() ? walStat.size : 0;
        const walMtimeMs = walStat?.isFile() ? walStat.mtimeMs : 0;

        let parsed: ParsedStoreEntry | null;
        const cached = lruGet(this.entryCache, dbPath);
        if (
          cached
          && cached.ino === dbStat.ino
          && cached.size === dbStat.size
          && cached.mtimeMs === dbStat.mtimeMs
          && cached.walSize === walSize
          && cached.walMtimeMs === walMtimeMs
          && (resolvedCwd !== undefined || cached.value === null || cached.value.cwd !== undefined)
        ) {
          parsed = cached.value;
        } else {
          parsed = readStoreDb(dbPath, dirHash, resolvedCwd);
          lruSet(this.entryCache, dbPath, {
            ino: dbStat.ino,
            size: dbStat.size,
            mtimeMs: dbStat.mtimeMs,
            walSize,
            walMtimeMs,
            value: parsed,
          }, MAX_ENTRY_CACHE);
          readCount += 1;
          if (readCount % YIELD_EVERY === 0) await yieldTurn();
        }

        if (!parsed) continue;
        if (!resolvedCwd && parsed.cwd) {
          resolvedCwd = parsed.cwd;
          lruSet(this.hashCwdCache, dirHash, resolvedCwd, MAX_HASH_CWD_CACHE);
        }
        const updatedAt = Math.max(Math.round(dbStat.mtimeMs), walSize > 0 ? Math.round(walMtimeMs) : 0, parsed.createdAt ?? 0);
        const live = holders.get(parsed.agentId);
        dirSessions.push({ entry: parsed, updatedAt, ...(live ? { live } : {}) });
      }

      if (!resolvedCwd) continue;
      for (const item of dirSessions) {
        results.push({
          nativeSessionId: item.entry.agentId,
          cwd: resolvedCwd,
          title: item.entry.title,
          ...(item.entry.preview ? { preview: item.entry.preview } : {}),
          ...(item.entry.gitBranch ? { gitBranch: item.entry.gitBranch } : {}),
          updatedAt: item.updatedAt,
          source: 'cli',
          ...(item.live ? { live: item.live } : {}),
        });
      }
    }

    results.sort((a, b) => b.updatedAt - a.updatedAt);
    return typeof options.limit === 'number' && options.limit > 0 ? results.slice(0, options.limit) : results;
  }

  async holder(host: AgentHost, launch: CursorLaunchProfile, nativeSessionId: string): Promise<AgentExternalHolder | undefined> {
    const [processes, ownPanePids] = await Promise.all([listProcesses(), collectOwnPanePids(host)]);
    return cursorHoldersFromProcesses(processes, ownPanePids, launch.executable).get(nativeSessionId);
  }

  resumeCommand(launch: CursorLaunchProfile, session: AgentSessionView, profile: AgentProfile): { argv: string[]; env: Record<string, string>; credentialsOmitted?: boolean } {
    if (!session.nativeSessionId) throw new AppError('NATIVE_SESSION_NOT_STARTED', 'This conversation has not started yet', 409);
    const { command, legacy } = resolveResumeExecutable(launch, profile);
    const argv = [
      command,
      ...(legacy ? ['--disable-auto-update'] : []),
      ...(launch.apiEndpoint ? ['--endpoint', launch.apiEndpoint] : []),
      ...(launch.agentEndpoint ? ['--agent-endpoint', launch.agentEndpoint] : []),
      '--resume',
      session.nativeSessionId,
    ];
    const resolvedDir = resolve(launch.configDir);
    const env: Record<string, string> = resolvedDir !== defaultCursorConfigDir()
      ? { CURSOR_CONFIG_DIR: resolvedDir }
      : {};
    const hasApiKey = typeof profile.config.apiKey === 'string' && profile.config.apiKey.trim().length > 0;
    return {
      argv,
      env,
      ...(hasApiKey ? { credentialsOmitted: true } : {}),
    };
  }

  async terminalLaunch(launch: CursorLaunchProfile, session: AgentSessionView, project: AgentProjectView): Promise<{ spec: AgentLaunchSpec; keepsRuntime?: boolean }> {
    const id = session.nativeSessionId;
    if (!id || !existsSync(chatStorePath(launch.configDir, project.cwd, id))) {
      throw new AppError('CURSOR_SESSION_NOT_FOUND', 'The saved Cursor session could not be found in this profile', 404);
    }
    return {
      spec: cursorLaunchSpec(launch, ['--resume', id], {}, project.cwd, { title: 'Cursor Agent' }),
    };
  }

  follow(
    host: AgentHost,
    launch: CursorLaunchProfile,
    session: AgentSessionView,
    onChange: () => void,
  ): () => void {
    const projectCwd = host.view.project(session.projectId)?.cwd;
    let seen = '';
    let busy = false;
    const timer = setInterval(() => {
      if (busy) return;
      busy = true;
      void (async () => {
        const current = host.view.session(session.id);
        const id = current?.nativeSessionId ?? session.nativeSessionId;
        const cwd = projectCwd ?? host.view.project(current?.projectId ?? session.projectId)?.cwd;
        if (!id || !cwd) return;
        const dbPath = chatStorePath(launch.configDir, cwd, id);
        const [dbStat, walStat] = await Promise.all([
          stat(dbPath).catch(() => undefined),
          stat(`${dbPath}-wal`).catch(() => undefined),
        ]);
        const stamp = dbStat ? `${dbStat.size}:${dbStat.mtimeMs}:${walStat?.size ?? 0}:${walStat?.mtimeMs ?? 0}` : '';
        if (stamp !== seen) {
          seen = stamp;
          if (dbStat) onChange();
        }
      })().catch(() => undefined).finally(() => { busy = false; });
    }, FOLLOW_INTERVAL_MS);
    timer.unref?.();
    return () => { clearInterval(timer); };
  }

  private buildKnownHashMap(host: AgentHost): Map<string, string> {
    const map = new Map<string, string>();
    for (const project of host.view.projects?.() ?? []) {
      map.set(md5(project.cwd), project.cwd);
      try {
        const real = realpathSync(project.cwd);
        if (real !== project.cwd) map.set(md5(real), project.cwd);
      } catch { /* project path may not exist right now */ }
    }
    return map;
  }
}
