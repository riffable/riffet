import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, constants as flags, fstatSync, openSync } from 'node:fs';
import { lstat, open, readFile } from 'node:fs/promises';
import { Socket } from 'node:net';
import { constants } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { SERVER_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import { probe, sameBoot, sameScope, taskHostBinary } from '../process/index.js';
import { treePopulated } from './tree.js';

// Source checkouts without a built host keep the old wrapper. Like the native
// command it waits for the database commit, then detaches its stdin.
const WRAPPER = `trap : TERM INT HUP
exit_file=$1; shift
IFS= read -r grant && [ "$grant" = run ] || exit 125
exec </dev/null
"$@"
code=$?
printf '%s\\n' "$code" > "$exit_file.tmp" && mv -f "$exit_file.tmp" "$exit_file"
`;

export interface SpawnRequest { file: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; logPath: string; exitPath: string; killGraceMs: number; treeRoot?: string }
interface Instance { pid: number; start?: string }
interface TaskHost extends Instance { token: string; pipe: string }
export interface ProcessIdentity extends Instance {
  pgid: number;
  /** Device and inode of the task leaf's cgroup.events, never a signal destination. */
  treeEvents?: string;
  /** Managed command's parent. Only this host can issue or escalate a cancellation after reconnect. */
  host?: TaskHost;
}

async function registration(child: ChildProcess, tree: boolean): Promise<{ pid: number; treeEvents?: string }> {
  const stdout = child.stdout!;
  const timeout = setTimeout(() => stdout.destroy(new Error('Timed out preparing task')), SERVER_BUDGET.taskHostStartMs);
  try {
    const bytes = Buffer.alloc(tree ? 20 : 4);
    let used = 0;
    for await (const chunk of stdout) {
      used += (chunk as Buffer).copy(bytes, used);
      if (used === bytes.length) {
        const pid = bytes.readInt32LE();
        if (pid <= 1) break;
        return { pid, ...(tree ? { treeEvents: `${bytes.readBigUInt64LE(4)}:${bytes.readBigUInt64LE(12)}` } : {}) };
      }
    }
    throw new Error('Task host exited before preparing the command');
  } finally { clearTimeout(timeout); }
}

/** The caller persists identity before releasing user code. Closing stdin without a grant aborts launch. */
export async function prepareTask(request: SpawnRequest): Promise<{ child: ChildProcess; identity: ProcessIdentity }> {
  const binary = taskHostBinary();
  const { treeRoot } = request;
  if (treeRoot && !binary) throw new Error('Whole-task completion requires the native task host');
  const directory = dirname(request.exitPath);
  const log = openSync(request.logPath, 'a', 0o600);
  let child: ChildProcess;
  try {
    const grace = String(request.killGraceMs);
    const args = treeRoot ? ['--tree-v1', grace, treeRoot] : [grace];
    const prefix = binary ? [directory, ...args] : ['-c', WRAPPER, 'riffet-task', request.exitPath];
    child = spawn(binary ?? '/bin/sh', [...prefix, request.file, ...request.args], {
      cwd: request.cwd, env: request.env, detached: true, stdio: ['pipe', binary ? 'pipe' : log, log],
    });
  } finally { closeSync(log); }
  // A host that fails during setup can close stdin before the grant is written.
  child.stdin?.on('error', () => undefined);
  try {
    await once(child, 'spawn');
    child.unref();
    const token = binary && randomBytes(32);
    if (token) child.stdin!.write(token);
    const prepared = token ? await registration(child, Boolean(treeRoot)) : { pid: child.pid! };
    let host: TaskHost | undefined;
    if (token) {
      const pipe = await lstat(join(dirname(request.exitPath), 'cancel'), { bigint: true });
      if (!pipe.isFIFO()) throw new Error('Invalid task control channel');
      host = { pid: child.pid!, token: token.toString('hex'), pipe: `${pipe.dev}:${pipe.ino}`, start: await processStart(child.pid!) };
    }
    const start = await processStart(prepared.pid);
    if (treeRoot && (!start || !host?.start || !prepared.treeEvents ||
      await treePopulated(join(treeRoot, 'riffet-task-' + basename(directory)), prepared.treeEvents) !== true)) {
      throw new Error('The task cgroup could not be verified before launch');
    }
    return { child, identity: { ...prepared, pgid: prepared.pid, host, start } };
  } catch (error) {
    child.stdin?.destroy();
    throw error;
  }
}

/** EOF is a wake-up, not proof of a command exit. Observe first, then check the
 * persisted receipt and the host's identity to cover a racing disconnect. */
export function watchHost(directory: string): Socket | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(join(directory, 'lifetime'), flags.O_RDONLY | flags.O_NONBLOCK | flags.O_NOFOLLOW);
    if (!fstatSync(fd).isFIFO()) return undefined;
    const socket = new Socket({ fd, readable: true, writable: false });
    fd = undefined; // Socket now owns it.
    socket.on('error', () => undefined); // close wakes the observer on failure as well.
    socket.unref();
    socket.resume();
    return socket;
  } catch { return undefined; }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** The pipe is unique to this task. Never block opening it if the host has gone. */
export async function requestHostCancel(directory: string, host: TaskHost): Promise<boolean> {
  try {
    const pipe = await open(join(directory, 'cancel'), flags.O_WRONLY | flags.O_NONBLOCK | flags.O_NOFOLLOW);
    try {
      const info = await pipe.stat({ bigint: true });
      if (!info.isFIFO() || host.pipe !== `${info.dev}:${info.ino}`) return false;
      const token = Buffer.from(host.token, 'hex');
      return token.length === 32 && (await pipe.write(token)).bytesWritten === token.length;
    } finally { await pipe.close(); }
  } catch { return false; }
}

/** Only ENOENT means no receipt yet. A temporarily unreadable result must not release a lock. */
export async function readExitCode(exitPath: string): Promise<number | undefined> {
  try {
    const text = await readFile(exitPath, 'utf8');
    if (/^\d{1,3}\s*$/.test(text)) return Number(text.trim());
    throw new Error('Invalid task exit record');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export function signalExitCode(signal: NodeJS.Signals | null): number | undefined {
  const number = signal ? constants.signals[signal] : undefined;
  return number === undefined ? undefined : 128 + number;
}

export async function processStart(pid: number): Promise<string | undefined> {
  const result = await probe(pid);
  return result.kind === 'found' ? result.start : undefined;
}

/** A legacy ps timestamp has neither the precision nor the scope to establish reuse. */
export async function identify(identity: Instance | undefined): Promise<'same' | 'gone' | 'reused' | 'unknown'> {
  if (!identity) return 'unknown';
  const result = await probe(identity.pid);
  if (!identity.start?.startsWith('v1:')) return result.kind === 'gone' ? 'gone' : 'unknown';
  if (result.kind === 'found' && result.start === identity.start) return 'same';
  // Even a hidden process cannot survive a known reboot. A different PID namespace
  // alone cannot prove absence, even if the PID is missing in the current one.
  const observed = result.kind === 'found' ? result.start : await processStart(process.pid);
  if (!observed) return 'unknown';
  if (sameBoot(identity.start, observed) === false) return 'gone';
  if (sameScope(identity.start, observed) !== true) return 'unknown';
  return result.kind === 'found' ? 'reused' : result.kind;
}
