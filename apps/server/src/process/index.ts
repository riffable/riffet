import { setTimeout, clearTimeout } from 'node:timers';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SERVER_BUDGET as budget } from '../../../../packages/contracts/src/budgets.js';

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

type Binding = { (input: string): Promise<string | undefined>; canSignal: boolean };
const here = dirname(fileURLToPath(import.meta.url));
// The installed CLI is in dist/, the development module in apps/server/src/process/.
const base = resolve(here, here.endsWith('/src/process') ? '../../../..' : '..', 'bin/process');
const tag = `${process.platform}-${process.arch}`;
const musl = process.platform === 'linux' && existsSync(join(base, `riffet-process-${tag}-musl.node`)) &&
  !(process.report.getReport() as { header?: { glibcVersionRuntime?: string } }).header?.glibcVersionRuntime;
const suffix = tag + (musl ? '-musl' : '');
const host = join(base, 'riffet-task-' + suffix);
export function taskHostBinary(): string | undefined { return existsSync(host) ? host : undefined; }

function load(): Binding | undefined {
  try { return createRequire(import.meta.url)(join(base, 'riffet-process-' + suffix + '.node')) as Binding; }
  catch { return undefined; }
}
const binding = load();
export const canTerminateInstance = binding?.canSignal === true;
export const nativeProcessAvailable = Boolean(binding);

async function query<T>(request: object): Promise<T | undefined> {
  try {
    const result = await binding?.(JSON.stringify(request));
    if (result) return JSON.parse(result) as T;
  } catch { /* A failed observation carries no evidence about a process. */ }
  return undefined;
}

export async function probe(pid: number): Promise<({kind: 'found'} & ProcessRow) | {kind: 'gone' | 'unknown'}> {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return { kind: 'unknown' };
  const row = await query<ProcessRow | 'gone'>({ op: 'probe', pid });
  if (row === 'gone') return { kind: 'gone' };
  if (row) return { kind: 'found', ...row };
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
  if (!data) return undefined;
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
  pending ??= scan().finally(() => { pending = undefined; });
  let timer: NodeJS.Timeout | undefined;
  try {
    const table = await Promise.race([pending, new Promise<undefined>(resolve => {
      timer = setTimeout(() => resolve(undefined), remaining).unref();
    })]);
    return Date.now() < deadline ? table : undefined;
  } finally { clearTimeout(timer); }
}

export function details(row: ProcessRow, fields: readonly ('argv' | 'cwd')[]) {
  return query<{ argv?: string[]; cwd?: string }>({ op: 'details', pid: row.pid, start: row.start,
    argv: fields.includes('argv'), cwd: fields.includes('cwd'), limit: budget.processArgvBytes });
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
    if (!await query<boolean>({ op: 'pin', token, pid: row.pid, pgid: row.pgid, start: row.start, limit: budget.processControlRefs })) return undefined;
    const winner = this.pins.get(key);
    if (this.closed || winner) {
      await query({ op: 'release', token });
      return winner?.token;
    }
    const timer = setTimeout(() => {
      this.pins.delete(key);
      void query({ op: 'release', token });
    }, budget.processControlMs).unref();
    this.pins.set(key, { token, timer });
    return token;
  }

  /** A stop operation retains the original kernel reference through its grace period. */
  async signal(row: ProcessRow, signal: 'SIGTERM' | 'SIGKILL'): Promise<boolean> {
    const held = this.pins.get(`${row.pid}/${row.pgid}/${row.start}`);
    if (!held) return false;
    return await query<boolean>({ op: 'signal', token: held.token, keep: true, pid: row.pid,
      pgid: row.pgid, start: row.start, signal: signal === 'SIGTERM' ? 15 : 9 }) === true;
  }

  async terminate(row: ProcessRow, token: string): Promise<boolean> {
    const key = `${row.pid}/${row.pgid}/${row.start}`, held = this.pins.get(key);
    if (!held || held.token !== token) return false;
    clearTimeout(held.timer);
    this.pins.delete(key);
    return await query<boolean>({ op: 'signal', token, pid: row.pid, pgid: row.pgid, start: row.start, signal: 15 }) === true;
  }

  close(): void {
    this.closed = true;
    for (const {timer, token} of this.pins.values()) {
      clearTimeout(timer);
      void query({ op: 'release', token });
    }
    this.pins.clear();
  }
}

export async function terminateInstance(row: ProcessRow, signal: 'SIGTERM' | 'SIGKILL'): Promise<boolean> {
  if (!canTerminateInstance) return false;
  return await query<boolean>({ op: 'signal', pid: row.pid, pgid: row.pgid, start: row.start, signal: signal === 'SIGTERM' ? 15 : 9 }) === true;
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
