import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { exec } from '../exec.js';
import { details, mapProcesses, snapshot, terminateInstance, type ProcessSnapshot } from '../process/index.js';

/**
 * Markers a Riffet tmux server carries on its command line (docs/guide/performance.md §3.10): the state
 * directory it serves and the process that started it. Recent hosts set them after starting the server.
 */
export const TMUX_STATE_DIR_OPTION = '@riffet-state-dir';
export const TMUX_OWNER_PID_OPTION = '@riffet-owner-pid';

export interface TmuxServerProcess {
  pid: number;
  /** Seconds since it started. */
  ageSec: number;
  socket: string;
  stateDir?: string;
  ownerPid?: number;
}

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
  /** The calling service's own socket: never touched. */
  ownSocket?: string;
  /** The calling service's own socket directory (used when sweeping `riffet-mux` daemons). */
  ownSocketDir?: string;
  /** The calling service's own state directory: never touched. */
  ownStateDir?: string;
  /** A server younger than this is left alone; it may be starting up for a test or a probe. */
  graceMs: number;
  /** Lists servers without ending any. */
  dryRun?: boolean;
}

/**
 * Ends the Riffet tmux servers nobody can reach again, with the CLIs in their panes. A server is kept
 * while anything still owns it: a client attached to its socket, the process that started or last
 * claimed it (`claimTmuxServer`), or the service holding its state directory's `server.lock`. Of the
 * rest, one is ended when:
 *
 * - its socket is gone: no client can ever attach again (a test removed its temp directory, say);
 * - its state directory is gone;
 * - its state directory is in the system temp directory. A temp instance is a test, a probe or a demo;
 *   nothing comes back for it.
 *
 * A server whose state directory is anywhere else stays while its socket does: a service restarting
 * there adopts it. Servers started before the markers existed are judged by their socket alone, plus,
 * for a socket inside a temp state directory that holds a workbench database, the absence of clients.
 */
export async function sweepOrphanTmuxServers(options: OrphanSweepOptions, sample?: ProcessSnapshot): Promise<TmuxServerProcess[]> {
  const table = sample ?? await snapshot();
  if (!table?.complete) return [];
  const { servers, attached, complete } = await listRiffetTmux(table);
  if (!complete) return [];
  const temps = tempRoots();
  const own = options.ownSocket ? canonical(options.ownSocket) : undefined;
  const ended: TmuxServerProcess[] = [];
  for (const server of servers) {
    // A server that has just started may be one a test or a probe is still setting up; so may a short-lived
    // client starting a session with the same command line.
    if (!(server.ageSec * 1000 >= options.graceMs) || (own && canonical(server.socket) === own)) continue;
    if (attached.has(canonical(server.socket)) || !await unreachable(server, temps)) continue;
    if (!options.dryRun && !await terminateInstance(table.rows.get(server.pid)!, 'SIGTERM')) continue;
    ended.push(server);
  }
  return ended;
}

/**
 * Restates the markers on a server this service adopted from an earlier instance: its argv names the
 * process that started it, which may be long gone (docs/guide/performance.md §3.10).
 */
export function claimTmuxServerCommands(stateDir: string): string[] {
  return ['set-option', '-g', TMUX_STATE_DIR_OPTION, stateDir, ';', 'set-option', '-g', TMUX_OWNER_PID_OPTION, String(process.pid)];
}

async function unreachable(server: TmuxServerProcess, temps: readonly string[]): Promise<boolean> {
  const socketGone = !existsSync(server.socket);
  // What the server says now wins over its argv: a service that adopted it restated them.
  const current = socketGone ? {} : await serverMarkers(server.socket);
  if (!current) return false;
  const stateDir = current.stateDir ?? server.stateDir, ownerPid = current.ownerPid ?? server.ownerPid;
  if (processExists(ownerPid) || stateLocked(stateDir ?? dirname(server.socket))) return false;
  if (socketGone) return true;
  if (stateDir) return !existsSync(stateDir) || inside(stateDir, temps);
  // Before the markers: only `<state dir>/tmux.sock` inside a temp directory says whose it was.
  const legacyDir = dirname(server.socket);
  if (!inside(legacyDir, temps) || !existsSync(join(legacyDir, 'workbench.db'))) return false;
  const clients = await exec('tmux', ['-S', server.socket, 'list-clients', '-F', '#{client_pid}'], { timeout: 2000 }).catch(() => undefined);
  return clients !== undefined && !clients.stdout.trim();
}

async function serverMarkers(socket: string): Promise<{ stateDir?: string; ownerPid?: number } | undefined> {
  const read = async (option: string) => (await exec('tmux', ['-S', socket, 'show-options', '-gqv', option], { timeout: 2000 }).catch(() => undefined))?.stdout.trim();
  const [stateDir, owner] = await Promise.all([read(TMUX_STATE_DIR_OPTION), read(TMUX_OWNER_PID_OPTION)]);
  if (stateDir === undefined || owner === undefined) return undefined;
  const ownerPid = Number(owner);
  return { ...(stateDir ? { stateDir } : {}), ...(ownerPid > 0 ? { ownerPid } : {}) };
}

/** Riffet tmux servers of this user. */
export async function listRiffetTmuxServers(): Promise<TmuxServerProcess[]> {
  const table = await snapshot();
  return table ? (await listRiffetTmux(table)).servers : [];
}

/**
 * Ends unreachable `riffet-mux serve` daemons belonging to other instances.
 * Uses the same reachability rules as `sweepOrphanTmuxServers`:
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
  const ownSocketDir = options.ownSocketDir
    ? canonical(options.ownSocketDir)
    : options.ownSocket
      ? canonical(dirname(options.ownSocket))
      : undefined;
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

/** The startup command identifies a host. An unreadable client can still be attached to it. */
async function listRiffetTmux(table: ProcessSnapshot) {
  const servers: TmuxServerProcess[] = [], attached = new Set<string>();
  const candidates = [...table.rows.values()].filter(row => row.name.startsWith('tmux'));
  const inspected = await mapProcesses(candidates, async row => {
    const argv = (await details(row, ['argv']))?.argv;
    if (!argv) return false;
    const socket = argv[2];
    if (!socket || basename(argv[0] ?? '') !== 'tmux' || argv[1] !== '-S') return true;
    if (argv[3] === '-C' && argv[4] === 'attach-session' && row.ppid > 1) attached.add(canonical(socket));
    if (argv[3] !== 'start-server' || argv[4] !== ';') return true;
    // Older servers received all options on the startup command. Current launches stage the
    // server with exit-empty off and set the Riffet markers via a second, secret-bearing client.
    const staged = argv.slice(5).join(' ') === 'show-options -sv exit-empty ; set-option -s exit-empty off';
    let stateDir = option(argv, TMUX_STATE_DIR_OPTION), ownerPid = Number(option(argv, TMUX_OWNER_PID_OPTION));
    if (staged) {
      const markers = await serverMarkers(socket);
      if (!markers?.stateDir || !markers.ownerPid) return true;
      stateDir = markers.stateDir;
      ownerPid = markers.ownerPid;
    } else if (option(argv, 'remain-on-exit') !== 'on') return true;
    servers.push({ pid: row.pid, ageSec: row.elapsedSec, socket, ...(stateDir ? { stateDir } : {}), ...(ownerPid > 0 ? { ownerPid } : {}) });
    return true;
  });
  return { servers, attached, complete: inspected.every(Boolean) };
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
