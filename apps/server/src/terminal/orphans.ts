import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { details, mapProcesses, snapshot, terminateInstance, type ProcessSnapshot } from '../process/index.js';

export interface MuxDaemonProcess {
  pid: number;
  start?: string;
  /** Seconds since it started. */
  ageSec: number;
  socket: string;
  stateDir?: string;
  terminalId?: string;
}

export interface OrphanSweepOptions {
  /** The calling service's own socket directory (never touched). */
  ownSocketDir?: string;
  /** The calling service's own state directory (never touched). */
  ownStateDir?: string;
  /** A daemon younger than this is left alone; it may be starting up for a test or a probe. */
  graceMs: number;
  /** Lists daemons without ending any. */
  dryRun?: boolean;
}

/**
 * Ends unreachable `riffet-mux serve` daemons belonging to other instances:
 *  - skip daemons younger than `graceMs` or belonging to `ownSocketDir` / `ownStateDir`;
 *  - keep daemons whose `stateDir`'s `server.lock` holder process is still alive;
 *  - end daemons whose socket is gone, whose state directory is gone, or whose state directory
 *    lives inside the system temp directory.
 */
export async function sweepOrphanMuxDaemons(options: OrphanSweepOptions, sample?: ProcessSnapshot): Promise<MuxDaemonProcess[]> {
  const table = sample ?? await snapshot();
  if (!table?.complete) return [];
  const daemons = await listRiffetMuxDaemons(table);
  const temps = tempRoots();
  const ownSocketDir = options.ownSocketDir ? canonical(options.ownSocketDir) : undefined;
  const ownStateDir = options.ownStateDir ? canonical(options.ownStateDir) : undefined;
  const ended: MuxDaemonProcess[] = [];

  for (const daemon of daemons) {
    if (!(daemon.ageSec * 1000 >= options.graceMs)) continue;
    if (ownSocketDir && canonical(dirname(daemon.socket)) === ownSocketDir) continue;
    if (ownStateDir && daemon.stateDir && canonical(daemon.stateDir) === ownStateDir) continue;
    const row = table.rows.get(daemon.pid);
    if (!row || (daemon.start && row.start !== daemon.start)) continue;
    // A live parent still owns a detached host, even before a test server creates its state lock.
    const parent = row.ppid;
    if (parent && parent > 1 && processExists(parent)) continue;
    if (!muxDaemonUnreachable(daemon, temps)) continue;
    if (!options.dryRun && !await terminateInstance(row, 'SIGTERM')) continue;
    ended.push(daemon);
  }
  return ended;
}

function muxDaemonUnreachable(daemon: MuxDaemonProcess, temps: readonly string[]): boolean {
  const stateDir = daemon.stateDir ?? dirname(daemon.socket);
  if (stateLocked(stateDir)) return false;
  if (!existsSync(daemon.socket)) return true;
  return !existsSync(stateDir) || inside(stateDir, temps);
}

/** Riffet `riffet-mux serve` daemons of this user. */
export async function listRiffetMuxDaemons(sample?: ProcessSnapshot): Promise<MuxDaemonProcess[]> {
  const table = sample ?? await snapshot();
  if (!table) return [];
  const candidates = [...table.rows.values()].filter(row => row.name.startsWith('riffet-mux'));
  const daemons = await mapProcesses(candidates, async (row): Promise<MuxDaemonProcess | undefined> => {
    const argv = (await details(row, ['argv']))?.argv;
    if (!argv || !/^riffet-mux(?:-.+)?$/.test(basename(argv[0] ?? '')) || argv[1] !== 'serve') return undefined;
    const socket = option(argv, '--socket');
    if (!socket) return undefined;
    const stateDir = option(argv, '--state-dir');
    const terminalId = option(argv, '--terminal-id');
    return { pid: row.pid, start: row.start, ageSec: row.elapsedSec, socket, ...(stateDir ? { stateDir } : {}), ...(terminalId ? { terminalId } : {}) };
  });
  return daemons.filter((daemon): daemon is MuxDaemonProcess => Boolean(daemon));
}

function option(argv: string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : undefined;
}

/** An unreadable or partially written lock is not evidence that its owner exited. */
function stateLocked(stateDir: string): boolean {
  try {
    const pid = Number(readFileSync(join(stateDir, 'server.lock'), 'utf8'));
    return !Number.isSafeInteger(pid) || pid < 1 || processExists(pid);
  } catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT'; }
}

export function processExists(pid: number | undefined): boolean {
  if (!pid || pid < 1 || !Number.isSafeInteger(pid)) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

/** The system temp directory and `/tmp`, each by both of its paths (macOS links `/tmp` to `/private/tmp`). */
export function tempRoots(): string[] {
  const roots = [tmpdir(), '/tmp'].filter(root => existsSync(root));
  return [...new Set(roots.flatMap(root => [root, canonical(root)]))];
}

/** Whether a state directory is a temp instance's: a test's, a probe's or a demo's (docs/guide/performance.md §3.10). */
export function isTempStateDir(stateDir: string): boolean { return inside(stateDir, tempRoots()); }

/** Whether `path` lies inside one of `roots`, by either of its paths. */
export function inside(path: string, roots: readonly string[]): boolean {
  const paths = [path, canonical(path)];
  return roots.some(root => paths.some(candidate => candidate.startsWith(root.endsWith(sep) ? root : root + sep)));
}

function canonical(path: string): string {
  try { return realpathSync(path); } catch {
    // A socket or directory that is gone: canonicalise what is left of it.
    try { return join(realpathSync(dirname(path)), path.slice(dirname(path).length + 1)); } catch { return path; }
  }
}
