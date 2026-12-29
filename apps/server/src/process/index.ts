import { spawnSync } from 'node:child_process';
import { setTimeout, clearTimeout } from 'node:timers';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { constants as osConstants } from 'node:os';
import { setProcessTableProvider, type ProcessEntry } from '@riffet/plugin-api/kit';
import { SERVER_BUDGET as budget } from '../../../../packages/contracts/src/budgets.js';
import { setTranscriptProjector, type ProjectJsonLines } from '../../../../packages/plugin-api/src/kit/context-transcript.js';

export interface ProcessRow {
  pid: number; ppid: number; pgid: number; uid: number;
  start: string; startSec: number; name: string; rssBytes: number; cpuSeconds: number; elapsedSec: number;
}
export interface ProcessSnapshot {
  rows: ReadonlyMap<number, ProcessRow>;
  children: ReadonlyMap<number, readonly number[]>;
  groups: ReadonlyMap<number, readonly number[]>;
  complete: boolean;
  sampledAt: number;
}

export interface ProcessDiagnostics {
  probes: number;
  probeFailures: number;
  snapshots: number;
  snapshotCoalesced: number;
  snapshotFailures: number;
  pins: number;
  pinFailures: number;
  signals: number;
  signalFailures: number;
  waitExits: number;
  activePins: number;
}

export interface ProcessBinaryInfo {
  nativeAvailable: boolean;
  taskHostInstalled: boolean;
  canTerminate: boolean;
  stale: boolean;
  origin?: string;
  buildHash?: string;
}

export interface TaskHostProcess {
  pid: number;
  start: string;
  ageSec: number;
  rssBytes: number;
  taskDir: string;
  stateDir: string;
  taskId: string;
  treeMode: boolean;
}

type Binding = { (input: string): Promise<string | undefined>; canSignal: boolean; buildHash?: string; projectJsonLines?: ProjectJsonLines };
const here = dirname(fileURLToPath(import.meta.url));
// The installed CLI is in dist/, the development module in apps/server/src/process/.
const base = resolve(here, here.endsWith('/src/process') ? '../../../..' : '..', 'bin/process');
const tag = `${process.platform}-${process.arch}`;
const musl = process.platform === 'linux' && existsSync(join(base, `riffet-process-${tag}-musl.node`)) &&
  !(process.report.getReport() as { header?: { glibcVersionRuntime?: string } }).header?.glibcVersionRuntime;
const suffix = tag + (musl ? '-musl' : '');
const addonPath = join(base, 'riffet-process-' + suffix + '.node');
const metaPath = join(base, 'riffet-process-' + suffix + '.meta.json');
const host = join(base, 'riffet-task-' + suffix);
export function taskHostBinary(): string | undefined { return existsSync(host) ? host : undefined; }

function load(): Binding | undefined {
  try { return createRequire(import.meta.url)(addonPath) as Binding; }
  catch { return undefined; }
}
const binding = load();
export const nativeProjectJsonLines = binding?.projectJsonLines;
if (nativeProjectJsonLines) setTranscriptProjector(nativeProjectJsonLines);
export const canTerminateInstance = binding?.canSignal === true;
export const nativeProcessAvailable = Boolean(binding);
export const processBuildHash: string | undefined =
  typeof binding?.buildHash === 'string' && /^[0-9a-f]{64}$/i.test(binding.buildHash)
    ? binding.buildHash.toLowerCase()
    : undefined;

const diagnostics: ProcessDiagnostics = {
  probes: 0,
  probeFailures: 0,
  snapshots: 0,
  snapshotCoalesced: 0,
  snapshotFailures: 0,
  pins: 0,
  pinFailures: 0,
  signals: 0,
  signalFailures: 0,
  waitExits: 0,
  activePins: 0,
};

export function processDiagnostics(): ProcessDiagnostics {
  return { ...diagnostics };
}

const compareByteOrder = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function collectCrateFiles(dir: string, baseDir: string, out: string[], prefix = ''): void {
  if (!existsSync(dir)) return;
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => compareByteOrder(a.name, b.name));
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectCrateFiles(full, baseDir, out, prefix);
    else if (entry.isFile()) out.push(`${prefix}${relative(baseDir, full).replaceAll('\\', '/')}`);
  }
}

function isRegularFile(path: string): boolean {
  try { return statSync(path).isFile(); }
  catch { return false; }
}

function processCrateInputFiles(crateDir: string): string[] {
  const files: string[] = [];
  for (const fixed of ['Cargo.toml', 'Cargo.lock', 'build.rs', 'binding.c', 'port.c']) {
    if (isRegularFile(join(crateDir, fixed))) files.push(fixed);
  }
  collectCrateFiles(join(crateDir, 'src'), crateDir, files);
  const procCoreDir = join(crateDir, '..', 'riffet-proc-core');
  if (isRegularFile(join(procCoreDir, 'Cargo.toml'))) files.push('../riffet-proc-core/Cargo.toml');
  collectCrateFiles(join(procCoreDir, 'src'), procCoreDir, files, '../riffet-proc-core/');
  files.sort(compareByteOrder);
  return files;
}

function computeProcessSourceHash(crateDir: string): string {
  const hash = createHash('sha256');
  for (const rel of processCrateInputFiles(crateDir)) {
    hash.update(rel);
    hash.update('\0');
    hash.update(readFileSync(join(crateDir, rel)));
    hash.update('\0');
  }
  return hash.digest('hex');
}

function readProcessMeta(): { origin?: string; sourceHash?: string } | undefined {
  try {
    const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const record = parsed as Record<string, unknown>;
    return {
      ...(typeof record.origin === 'string' && record.origin ? { origin: record.origin } : {}),
      ...(typeof record.sourceHash === 'string' && record.sourceHash ? { sourceHash: record.sourceHash } : {}),
    };
  } catch {
    return undefined;
  }
}

export function processBinaryInfo(): ProcessBinaryInfo {
  const meta = readProcessMeta();
  const origin = meta?.origin;
  const repoRoot = dirname(dirname(base));
  const crateDir = join(repoRoot, 'crates', 'riffet-process');
  let stale = false;
  if (existsSync(join(crateDir, 'Cargo.toml')) && existsSync(addonPath)) {
    try {
      if (meta?.sourceHash) {
        stale = meta.sourceHash !== computeProcessSourceHash(crateDir);
      } else {
        const binMtime = statSync(addonPath).mtimeMs;
        stale = processCrateInputFiles(crateDir).some(rel => statSync(join(crateDir, rel)).mtimeMs > binMtime);
      }
    } catch {
      stale = false;
    }
  }
  return {
    nativeAvailable: nativeProcessAvailable,
    taskHostInstalled: existsSync(host),
    canTerminate: canTerminateInstance,
    stale,
    ...(origin ? { origin } : {}),
    ...(processBuildHash ? { buildHash: processBuildHash } : {}),
  };
}

/** Probes `<riffet-task> version --json`, returning `undefined` for missing/older binaries or errors. */
export function probeTaskHostVersion(): { version?: string; buildHash?: string } | undefined {
  const bin = taskHostBinary();
  if (!bin) return undefined;
  try {
    const result = spawnSync(bin, ['version', '--json'], {
      encoding: 'utf8',
      timeout: 3_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (result.error || result.status !== 0 || !result.stdout) return undefined;
    const parsed = JSON.parse(result.stdout.trim()) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const record = parsed as Record<string, unknown>;
    const version = typeof record.version === 'string' && record.version.trim() ? record.version.trim() : undefined;
    const buildHash = typeof record.buildHash === 'string' && /^[0-9a-f]{64}$/i.test(record.buildHash.trim())
      ? record.buildHash.trim().toLowerCase()
      : undefined;
    if (!version && !buildHash) return undefined;
    return {
      ...(version ? { version } : {}),
      ...(buildHash ? { buildHash } : {}),
    };
  } catch {
    return undefined;
  }
}

async function query<T>(request: object): Promise<T | undefined> {
  try {
    const result = await binding?.(JSON.stringify(request));
    if (result) return JSON.parse(result) as T;
  } catch { /* A failed observation carries no evidence about a process. */ }
  return undefined;
}

export async function probe(pid: number): Promise<({kind: 'found'} & ProcessRow) | {kind: 'gone' | 'unknown'}> {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return { kind: 'unknown' };
  diagnostics.probes += 1;
  const row = await query<ProcessRow | 'gone'>({ op: 'probe', pid });
  if (row === 'gone') return { kind: 'gone' };
  if (row) return { kind: 'found', ...row };
  diagnostics.probeFailures += 1;
  try { process.kill(pid, 0); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return { kind: 'gone' };
  }
  return { kind: 'unknown' };
}

function add(index: Map<number, number[]>, key: number, pid: number) {
  const entries = index.get(key);
  if (entries) entries.push(pid);
  else index.set(key, [pid]);
}
async function scan(): Promise<ProcessSnapshot | undefined> {
  const sampledAt = Date.now();
  const data = await query<{ rows: ProcessRow[]; complete: boolean }>({ op: 'snapshot', limit: budget.processScanRows });
  if (!data) {
    diagnostics.snapshotFailures += 1;
    return undefined;
  }
  const rows = new Map<number, ProcessRow>(), children = new Map<number, number[]>(), groups = new Map<number, number[]>();
  for (const row of data.rows) {
    rows.set(row.pid, row);
    if (row.ppid > 0 && row.ppid !== row.pid) add(children, row.ppid, row.pid);
    add(groups, row.pgid, row.pid);
  }
  return { sampledAt, rows, children, groups, complete: data.complete };
}

// Share only in-flight work. Each observer keeps its own absolute deadline.
let pending: ReturnType<typeof scan> | undefined;
export async function snapshot(deadline = Date.now() + budget.nativeStopProcessLookupMs): Promise<ProcessSnapshot | undefined> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return undefined;
  if (pending) {
    diagnostics.snapshotCoalesced += 1;
  } else {
    diagnostics.snapshots += 1;
    pending = scan().finally(() => { pending = undefined; });
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    const table = await Promise.race([pending, new Promise<undefined>(resolve => {
      timer = setTimeout(() => resolve(undefined), remaining).unref();
    })]);
    return Date.now() < deadline ? table : undefined;
  } finally { clearTimeout(timer); }
}

export function details(row: ProcessRow, fields: readonly ('argv' | 'cwd' | 'exe')[]) {
  return query<{ argv?: string[]; cwd?: string; exe?: string }>({
    op: 'details',
    pid: row.pid,
    start: row.start,
    argv: fields.includes('argv'),
    cwd: fields.includes('cwd'),
    exe: fields.includes('exe'),
    limit: budget.processArgvBytes,
  });
}

const MAX_CONCURRENT_WAIT_EXITS = 2;
let activeWaitExits = 0;

/** Event-driven wait for a specific process instance to exit, bounded to `timeoutMs`. */
export async function waitExit(
  row: Pick<ProcessRow, 'pid' | 'start'>,
  timeoutMs: number,
): Promise<'exited' | 'timeout' | undefined> {
  if (!Number.isSafeInteger(row.pid) || row.pid <= 0 || row.pid > 0x7fffffff) return undefined;
  if (!row.start || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return undefined;
  if (activeWaitExits >= MAX_CONCURRENT_WAIT_EXITS) return undefined;
  activeWaitExits += 1;
  diagnostics.waitExits += 1;
  try {
    return await query<'exited' | 'timeout'>({
      op: 'waitExit',
      pid: row.pid,
      start: row.start,
      timeoutMs: Math.max(1, Math.min(60_000, Math.ceil(timeoutMs))),
    });
  } finally {
    activeWaitExits -= 1;
  }
}

/** Match just the private launch nonce. The environment never crosses the native boundary. */
export function hasLaunchMarker(row: ProcessRow, marker: string): Promise<boolean | undefined> {
  return query<boolean>({ op: 'launchMarker', pid: row.pid, start: row.start, token: marker, limit: budget.processArgvBytes });
}

export async function mapProcesses<Row, T>(rows: readonly Row[], read: (row: Row) => Promise<T>): Promise<T[]> {
  let next = 0;
  const results = new Array<T>(rows.length);
  await Promise.all(Array.from({ length: Math.min(rows.length, budget.processDetailConcurrency) }, async () => {
    while (next < rows.length) {
      const index = next++;
      results[index] = await read(rows[index]!);
    }
  }));
  return results;
}

/** Lists live `riffet-task` host processes visible in `table`. */
export async function listRiffetTaskHosts(table: ProcessSnapshot): Promise<TaskHostProcess[]> {
  const candidates = [...table.rows.values()].filter(
    row => row.pid !== process.pid && row.name.startsWith('riffet-task'),
  );
  const hosts = await mapProcesses(candidates, async (row): Promise<TaskHostProcess | undefined> => {
    const argv = (await details(row, ['argv']))?.argv;
    if (!argv || !/^riffet-task(?:-.+)?$/.test(basename(argv[0] ?? ''))) return undefined;
    const taskDir = argv[1];
    if (!taskDir) return undefined;
    const treeMode = argv[2] === '--tree-v1';
    const grace = treeMode ? argv[3] : argv[2];
    if (!grace || !/^\d+$/.test(grace)) return undefined;
    const taskId = basename(taskDir);
    if (!taskId) return undefined;
    const parent = dirname(taskDir);
    const stateDir = basename(parent) === 'tasks' ? dirname(parent) : parent;
    return {
      pid: row.pid,
      start: row.start,
      ageSec: row.elapsedSec,
      rssBytes: row.rssBytes,
      taskDir,
      stateDir,
      taskId,
      treeMode,
    };
  });
  return hosts.filter((item): item is TaskHostProcess => Boolean(item));
}

/** Keep an OS reference from list display through confirmation, scoped to one server. */
export class ProcessControls {
  private readonly pins = new Map<string, { token: string; timer: NodeJS.Timeout }>();
  private closed = false;

  async pin(row: ProcessRow): Promise<string | undefined> {
    if (!canTerminateInstance || this.closed) return undefined;
    const key = `${row.pid}/${row.pgid}/${row.start}`;
    const held = this.pins.get(key);
    if (held) return held.token;
    if (this.pins.size >= budget.processControlRefs) return undefined;
    const token = randomUUID();
    diagnostics.pins += 1;
    const pinned = await query<boolean>({
      op: 'pin',
      token,
      pid: row.pid,
      pgid: row.pgid,
      start: row.start,
      limit: budget.processControlRefs,
      ttlMs: budget.processControlMs + 5_000,
    });
    if (!pinned) {
      diagnostics.pinFailures += 1;
      return undefined;
    }
    const winner = this.pins.get(key);
    if (this.closed || winner) {
      await query({ op: 'release', token });
      return winner?.token;
    }
    const timer = setTimeout(() => {
      if (this.pins.delete(key)) diagnostics.activePins = Math.max(0, diagnostics.activePins - 1);
      void query({ op: 'release', token });
    }, budget.processControlMs).unref();
    this.pins.set(key, { token, timer });
    diagnostics.activePins += 1;
    return token;
  }

  /** A stop operation retains the original kernel reference through its grace period. */
  async signal(row: ProcessRow, signal: 'SIGINT' | 'SIGTERM' | 'SIGKILL'): Promise<boolean> {
    const held = this.pins.get(`${row.pid}/${row.pgid}/${row.start}`);
    if (!held) return false;
    diagnostics.signals += 1;
    const ok = await query<boolean>({ op: 'signal', token: held.token, keep: true, pid: row.pid,
      pgid: row.pgid, start: row.start, signal: osConstants.signals[signal] }) === true;
    if (!ok) diagnostics.signalFailures += 1;
    return ok;
  }

  async terminate(row: ProcessRow, token: string): Promise<boolean> {
    const key = `${row.pid}/${row.pgid}/${row.start}`, held = this.pins.get(key);
    if (!held || held.token !== token) return false;
    clearTimeout(held.timer);
    if (this.pins.delete(key)) diagnostics.activePins = Math.max(0, diagnostics.activePins - 1);
    diagnostics.signals += 1;
    const ok = await query<boolean>({ op: 'signal', token, pid: row.pid, pgid: row.pgid, start: row.start, signal: 15 }) === true;
    if (!ok) diagnostics.signalFailures += 1;
    return ok;
  }

  close(): void {
    this.closed = true;
    const removed = this.pins.size;
    for (const {timer, token} of this.pins.values()) {
      clearTimeout(timer);
      void query({ op: 'release', token });
    }
    this.pins.clear();
    diagnostics.activePins = Math.max(0, diagnostics.activePins - removed);
  }
}

export async function terminateInstance(row: ProcessRow, signal: 'SIGTERM' | 'SIGKILL'): Promise<boolean> {
  if (!canTerminateInstance) return false;
  diagnostics.signals += 1;
  const ok = await query<boolean>({ op: 'signal', pid: row.pid, pgid: row.pgid, start: row.start, signal: signal === 'SIGTERM' ? 15 : 9 }) === true;
  if (!ok) diagnostics.signalFailures += 1;
  return ok;
}

/** Only IPv4 127.0.0.1 TCP listeners can answer the local RPC transport. */
export async function loopbackPorts(pid: number, expectedStart?: string): Promise<number[] | undefined> {
  const row = await probe(pid);
  if (row.kind !== 'found' || (expectedStart !== undefined && expectedStart !== row.start)) return undefined;
  return query<number[]>({ op: 'ports', pid, start: row.start, limit: budget.processScanRows });
}

export function macMemoryPressure() {
  return query<number>({ op: 'memoryPressure' });
}

export async function loopbackListeners(port: number): Promise<ProcessRow[]> {
  const rows = await query<ProcessRow[]>({ op: 'listeners', port, limit: budget.processScanRows });
  if (!rows) throw new Error('Loopback listener identity unavailable');
  return rows;
}

const PROCESS_TABLE_CANDIDATES = [
  'node', 'nodejs', 'bun', 'deno', 'sh', 'bash', 'zsh', 'python', 'python3',
  'MainThread', 'pi', 'cursor', 'cursor-agent', 'agent', 'agy', 'antigravity',
  'droid', 'claude', 'codex', 'traex',
] as const;

function isProcessTableCandidate(name: string): boolean {
  return name.length > 0 && PROCESS_TABLE_CANDIDATES.some(candidate => name === candidate || name.startsWith(candidate));
}

function quoteArgForTokenizer(arg: string): string {
  const dq = '"';
  const sq = "'";
  if (!arg || !(/\s/.test(arg) || arg.includes(dq) || arg.includes(sq))) return arg;
  if (!arg.includes(dq)) return dq + arg + dq;
  if (!arg.includes(sq)) return sq + arg + sq;
  return arg.split(dq).map(part => dq + part + dq).join(sq + dq + sq);
}

function formatArgvForProcessTable(argv: readonly string[]): string {
  return argv.filter(arg => arg.length > 0).map(quoteArgForTokenizer).join(' ');
}

if (nativeProcessAvailable) {
  setProcessTableProvider({
    async listProcesses(timeoutMs: number): Promise<ProcessEntry[] | undefined> {
      const deadline = Date.now() + Math.max(1, timeoutMs);
      const table = await snapshot(deadline);
      if (!table?.complete) return undefined;
      const rows = [...table.rows.values()];
      const candidates = rows.length <= 512 ? rows : rows.filter(row => isProcessTableCandidate(row.name));
      const argvByPid = new Map<number, string>();
      await mapProcesses(candidates, async row => {
        if (Date.now() >= deadline) return;
        const info = await details(row, ['argv']);
        if (info?.argv?.length) argvByPid.set(row.pid, formatArgvForProcessTable(info.argv));
      });
      return rows.map((row): ProcessEntry => ({
        pid: row.pid,
        ppid: row.ppid,
        args: argvByPid.get(row.pid) ?? row.name,
      }));
    },

    async listChildren(ppid: number, timeoutMs: number): Promise<number[] | undefined> {
      if (!Number.isSafeInteger(ppid) || ppid <= 0) return [];
      const table = await snapshot(Date.now() + Math.max(1, timeoutMs));
      if (!table?.complete) return undefined;
      return [...(table.children.get(ppid) ?? [])];
    },

    async isDescendant(pid: number, ancestorPid: number, timeoutMs: number): Promise<boolean | undefined> {
      if (!Number.isSafeInteger(pid) || pid <= 1 || !Number.isSafeInteger(ancestorPid) || ancestorPid <= 0 || pid === ancestorPid) {
        return false;
      }
      const table = await snapshot(Date.now() + Math.max(1, timeoutMs));
      if (!table?.complete) return undefined;
      const seen = new Set<number>();
      let cur = pid;
      for (let hops = 0; hops < 32 && cur > 1; hops += 1) {
        if (seen.has(cur)) break;
        seen.add(cur);
        const parent = table.rows.get(cur)?.ppid;
        if (parent === undefined || parent <= 0 || parent === cur) break;
        if (parent === ancestorPid) return true;
        if (parent <= 1) break;
        cur = parent;
      }
      return false;
    },
  });
}

/** An unreadable, legacy or foreign-platform identity is not evidence of a reboot. */
export function sameBoot(a: string, b: string): boolean | undefined {
  const prefix = 'v1:' + process.platform + ':';
  if (!a.startsWith(prefix) || !b.startsWith(prefix)) return undefined;
  const left = a.split(':')[2], right = b.split(':')[2];
  return left && right ? left === right : undefined;
}

export function sameScope(a: string, b: string): boolean | undefined {
  const boot = sameBoot(a, b);
  if (boot !== true || process.platform !== 'linux') return boot;
  const namespace = (id: string) => id.slice(id.indexOf(':', 'v1:linux:'.length) + 1, id.lastIndexOf(':'));
  const left = namespace(a), right = namespace(b);
  return left.startsWith('pid:[') && right.startsWith('pid:[') ? left === right : undefined;
}
