import { readdir, realpath, rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { canonicalPath } from '@riffet/plugin-api/kit';
import { details, loopbackListeners, mapProcesses, probe, snapshot, type ProcessRow, type ProcessSnapshot } from '../../process/index.js';
import { stopVerifiedGroup } from './child-process.js';
import { loopbackPort, verifiedLoopbackCredential } from './codex-app-server.js';

/** Normalizes `unix://` app-server socket endpoints through symlinks so stored addresses match `listWorkbenchAppServers`. */
export async function canonicalAppServerAddress(address: string): Promise<string> {
  if (!address.startsWith('unix://')) return address;
  const socketPath = address.slice('unix://'.length);
  if (!socketPath) return address;
  return `unix://${await canonicalPath(socketPath)}`;
}

/** Where loopback app-servers of the Codex flavor `id` keep their token files: private to this user, outside any project. */
export function appServerCredentialDir(id: string): string {
  return join(homedir(), '.riffet', id, 'endpoints');
}

/** Every Codex flavor's credential directory, for code that looks for app-servers of any flavor. */
export function appServerCredentialDirs(): string[] {
  return ['codex', 'traex'].map(appServerCredentialDir);
}

/** A private socket directory or token file younger than this may belong to a spawn still under way. */
const ARTIFACT_GRACE_MS = 10 * 60_000;
const SOCKET_DIR_PREFIX = 'cw-cx-';

/**
 * An app-server some workbench process spawned: `CodexAppServer.start()` runs it `detached`, so its
 * process group is its own and outlives the server that started it.
 */
export interface WorkbenchAppServer {
  /** The process group shared by a detached wrapper and its native child. */
  pgid: number;
  /** A live member of the group as listed: the leader may have exited while its native child serves. */
  pid: number;
  ppid: number;
  /** The address sessions store as `nativeRuntime.address`; absent once a Unix socket is gone. */
  address?: string;
  /** What `CodexAppServer.dispose()` removes for its own spawn. */
  directory?: string;
  tokenFile?: string;
  /** The spawning service's `setAppServerOwner` tag; absent on spawns from before tags existed. */
  owner?: string;
}

interface Row extends ProcessRow { argv: string[] }

/** A detached wrapper leads its group. A child can own the listener before or after its parent exits. */
async function candidates(table: ProcessSnapshot): Promise<{ rows: Row[]; complete: boolean }> {
  const possible = [...table.rows.values()].filter(row => row.pgid > 1 && (
    row.pid === row.pgid || row.ppid === row.pgid || row.ppid === 1 || !table.rows.has(row.pgid)
    || row.name.startsWith('codex') || row.name.startsWith('traex')
  ));
  const matches = await mapProcesses(possible, async row => {
    const argv = (await details(row, ['argv']))?.argv;
    if (!argv) return undefined;
    return argv.includes('app-server') && flag(argv, '--listen') ? { ...row, argv } : null;
  });
  return { rows: matches.filter((row): row is Row => Boolean(row)), complete: table.complete && !matches.includes(undefined) };
}

export async function listWorkbenchAppServers(credentialDirs: readonly string[], sample?: ProcessSnapshot): Promise<WorkbenchAppServer[]> {
  const table = sample ?? await snapshot();
  return table ? appServersIn((await candidates(table)).rows, credentialDirs) : [];
}

/**
 * True if we stopped the owner, false if it was already gone, undefined if still unconfirmed.
 * Replacement requires a verified stop. Idempotent retirement may also accept a known exit.
 */
export async function stopWorkbenchAppServerAt(
  address: string, credentialDirs: readonly string[], expectedGroup?: number,
): Promise<boolean | undefined> {
  const targetAddress = await canonicalAppServerAddress(address);
  const table = await snapshot();
  if (!table?.complete) return undefined;
  const scanned = await candidates(table);
  const targets = (await appServersIn(scanned.rows, credentialDirs)).filter(server => server.address === targetAddress);
  if (!targets.length) {
    if (!scanned.complete || (expectedGroup && table.groups.has(expectedGroup))) return undefined;
    // A missing socket or token alone cannot prove that the writer has stopped.
    if (scanned.rows.some(row => flag(row.argv, '--listen') === address)) return undefined;
    const port = loopbackPort(address);
    if (port) return (await loopbackListeners(port).catch(() => undefined))?.length === 0 ? false : undefined;
    if (targetAddress.startsWith('unix://')) {
      try { await stat(targetAddress.slice('unix://'.length)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; }
    }
    return undefined;
  }
  const target = targets[0]!;
  if (targets.length !== 1 || (expectedGroup !== undefined && expectedGroup !== target.pgid)) return undefined;
  return await stopWorkbenchAppServer(target, table) ? true : undefined;
}

export interface AppServerSweep {
  stopped: WorkbenchAppServer[];
  /** The workbench app-servers still running after the sweep. */
  live: WorkbenchAppServer[];
  removedArtifacts: number;
}

export interface AppServerSweepScope {
  /** This service's owner tag: an orphan carrying it and bound to nothing here is unreachable. */
  owner?: string;
  /** Bindings of this store's conversations that are not archived: always kept. */
  bound: ReadonlySet<string>;
  /** Bindings of archived conversations: unreachable whoever spawned them. */
  archived: ReadonlySet<string>;
}

/**
 * Ends the app-servers no conversation can reach again and removes leftover socket directories and
 * token files.
 *
 * Only orphans are considered: a daemon whose parent is still alive belongs to a running service
 * whose binding may not be written yet. One a running TUI names with `--remote` is in use. Of the
 * rest, only what this service can prove is its own goes — its owner tag, or a binding of one of its
 * archived conversations — since another workbench instance on this machine binds its daemons in a
 * store this one cannot read.
 */
export async function sweepWorkbenchAppServers(
  scope: AppServerSweepScope, credentialDirs: readonly string[], table: ProcessSnapshot,
): Promise<AppServerSweep> {
  const scanned = await candidates(table);
  const servers = await appServersIn(scanned.rows, credentialDirs);
  const keepAll = { stopped: [], live: servers, removedArtifacts: 0 };
  if (!scanned.complete) return keepAll;
  const bound = new Set(await Promise.all([...scope.bound].map(canonicalAppServerAddress)));
  const archived = new Set(await Promise.all([...scope.archived].map(canonicalAppServerAddress)));
  const orphans = servers.filter(server => server.ppid === 1 && !(server.address && bound.has(server.address))
    && ((scope.owner !== undefined && server.owner === scope.owner) || (server.address && archived.has(server.address))));

  // A launch in progress and an attached TUI can both refer to a socket by a different spelling.
  const liveNames = new Set(servers.flatMap(server => [server.directory, server.tokenFile].flatMap(path => path ? [basename(path)] : [])));
  const staleFiles = new Map<string, string>();
  const inspect = async (dir: string, accept: (name: string) => boolean) => {
    for (const name of await readdir(dir).catch(() => [] as string[])) {
      if (accept(name) && !liveNames.has(name) && await stale(join(dir, name))) staleFiles.set(join(dir, name), name);
    }
  };
  await inspect(tmpdir(), name => name.startsWith(SOCKET_DIR_PREFIX));
  for (const root of await credentialRoots(credentialDirs)) await inspect(root, name => name.endsWith('.token'));
  if (!orphans.length && !staleFiles.size) return keepAll;

  // Only a destructive pass needs to exclude references in arbitrary command lines (including wrappers).
  const known = new Map(scanned.rows.map(row => [row.pid, row.argv]));
  const remotes = new Set<string>();
  const checked = await mapProcesses([...table.rows.values()], async row => {
    const argv = known.get(row.pid) ?? (await details(row, ['argv']))?.argv;
    if (!argv) return (await probe(row.pid)).kind === 'gone';
    const remote = flag(argv, '--remote');
    if (remote) {
      const port = loopbackPort(remote);
      remotes.add(port === undefined ? await canonicalAppServerAddress(remote) : `ws://127.0.0.1:${port}`);
    }
    for (const [path, name] of staleFiles) if (argv.some(arg => arg.includes(name))) staleFiles.delete(path);
    return true;
  });
  if (!checked.every(Boolean)) return keepAll;
  const stopped: WorkbenchAppServer[] = [];
  for (const server of orphans) {
    if (server.address && remotes.has(server.address)) continue;
    if (await stopWorkbenchAppServer(server, table)) stopped.push(server);
  }
  let removedArtifacts = 0;
  for (const path of staleFiles.keys()) {
    if (!await stale(path)) continue;
    await rm(path, { recursive: true, force: true }).then(() => { removedArtifacts++; }, () => undefined);
  }
  return { stopped, live: servers.filter(server => !stopped.includes(server)), removedArtifacts };
}

async function stopWorkbenchAppServer(server: WorkbenchAppServer, table: ProcessSnapshot): Promise<boolean> {
  let anchor = table.rows.get(server.pid);
  if (server.tokenFile) {
    const port = server.address && loopbackPort(server.address);
    if (!port) return false;
    // A launcher can advertise a port its child never obtained. Only the verified listener
    // from this scan, using this exact token file, may authorize the stop.
    const listener = await verifiedLoopbackCredential(port, dirname(server.tokenFile)).catch(() => undefined);
    if (!listener || listener.tokenFile !== server.tokenFile) return false;
    anchor = table.rows.get(listener.pid);
    if (anchor?.start !== listener.start) return false;
  }
  if (!anchor || anchor.pgid !== server.pgid || !await stopVerifiedGroup(anchor, table)) return false;
  if (server.directory) await rm(server.directory, { recursive: true, force: true }).catch(() => undefined);
  if (server.tokenFile) await rm(server.tokenFile, { force: true }).catch(() => undefined);
  return true;
}

async function appServersIn(rows: readonly Row[], credentialDirs: readonly string[]): Promise<WorkbenchAppServer[]> {
  const temps = new Set(await tempRoots());
  const credentials = await credentialRoots(credentialDirs);
  const found = new Map<number, WorkbenchAppServer>();
  for (const row of rows) {
    // A wrapper and its native child share the group; either may be the one still alive.
    if (found.has(row.pgid)) continue;
    const listen = flag(row.argv, '--listen');
    if (listen?.startsWith('unix://')) {
      const socketPath = listen.slice('unix://'.length), directory = dirname(socketPath);
      if (basename(socketPath) !== 's' || !basename(directory).startsWith(SOCKET_DIR_PREFIX) || !temps.has(dirname(directory))) continue;
      const canonical = await realpath(socketPath).catch(() => undefined);
      const owner = /^cw-cx-([0-9a-f]{12})-/.exec(basename(directory))?.[1];
      found.set(row.pgid, { pgid: row.pgid, pid: row.pid, ppid: row.ppid, directory, ...(canonical ? { address: `unix://${canonical}` } : {}), ...(owner ? { owner } : {}) });
    } else if (listen && loopbackPort(listen) !== undefined) {
      const named = flag(row.argv, '--ws-token-file');
      const tokenFile = named ? await realpath(named).catch(() => undefined) : undefined;
      if (!tokenFile || !credentials.some(root => dirname(tokenFile) === root)) continue;
      const owner = /^([0-9a-f]{12})-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.token$/.exec(basename(tokenFile))?.[1];
      found.set(row.pgid, { pgid: row.pgid, pid: row.pid, ppid: row.ppid, tokenFile, address: `ws://127.0.0.1:${loopbackPort(listen)}`, ...(owner ? { owner } : {}) });
    }
  }
  return [...found.values()];
}

function flag(argv: readonly string[], name: string): string | undefined {
  const i = argv.findIndex(arg => arg === name || arg.startsWith(`${name}=`));
  if (i < 0) return undefined;
  return argv[i] === name ? argv[i + 1] : argv[i]!.slice(name.length + 1);
}

/** `tmpdir()` as spawned (`/var/folders/…`) and resolved (`/private/var/folders/…`). */
async function tempRoots(): Promise<string[]> {
  const root = tmpdir();
  return [...new Set([root, await canonicalPath(root)])];
}

async function credentialRoots(credentialDirs: readonly string[]): Promise<string[]> {
  return (await Promise.all(credentialDirs.map(dir => realpath(dir).catch(() => undefined)))).filter((dir): dir is string => Boolean(dir));
}

async function stale(path: string): Promise<boolean> {
  const details = await stat(path).catch(() => undefined);
  return Boolean(details && Date.now() - details.mtimeMs > ARTIFACT_GRACE_MS);
}
