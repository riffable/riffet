import { Command, Option } from 'commander';
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { AGENT_PROCESS_BUDGET, SERVER_BUDGET } from '../../../../packages/contracts/src/index.js';
import { isTempStateDir } from '../terminal/orphans.js';
import { muxOriginLabel, probeTerminalHostSummary } from '../terminal/mux-bin.js';
import { inWsl, wslHostPath } from '../wsl.js';
import { probe } from '../process/index.js';
import { createApp } from '../app.js';
import { isServerProfileInput, parseIdleExitMs, resolveServerProfile, serverProfileBudget, type ServerProfileInput } from '../memory/profile.js';
import { claimStateDirectory, StateDirectoryBusy } from '../compat.js';
import { runRequestedCompaction, runStorageMigrationIfNeeded } from '../storage/compaction.js';
import { startDiscovery, type DiscoveryHandle } from '../discovery.js';
import { LAUNCHED_BY, SERVER_VERSION, SUPERVISOR_PID } from '../version.js';
import { evaluateCrashLoop, registerProcessCrashHandlers, writeCrashGuard } from '../crash-diagnostics.js';
import { PluginStore } from '../plugins/store.js';
import { rotateServerLog, stampServerOutput, startupPhaseLine, type StartupPhase } from '../server-log.js';
import { portFree } from '../doctor.js';
import { APP_MANAGED_HINT, DEFAULT_HOST, DEFAULT_PORT, accessToken, active, entry, health, installRoot, isLoopback, ownsPid, pidExists, signalCli, readDaemon, serverUrl, stateDir, type DaemonRecord } from './context.js';
import { drainWithProgress } from './drain.js';
import { hasInstalledLoginService, isLoginServiceLoaded, restartLoginService, startLoginService, stopLoginService } from './service.js';
import { ownsSupervisorPid } from './supervise.js';
import { StartupStalled, logSize, startingServer, waitForStartup, type StartingServer } from './startup.js';
import { assertSourceStartAllowed } from './source-update.js';
import { serverSummary } from './status.js';
import { CliError, MARK, UsageError, duration, err, hint, note, out, printLines, spinner, tilde, warning } from './ui.js';

/** How a server is launched; `stateDir` comes from the global option, the rest from the command line or the saved launch. */
export interface LaunchOptions {
  stateDir: string; host: string; port: string; cli: string; allowHost?: string[]; trustNetwork?: string[];
  workspace?: string; auth?: boolean; mdns?: boolean; dev?: boolean;
  profile?: string; idleExit?: string; supervise?: boolean;
}

const collect = (value: string, previous: string[] = []) => [...previous, value];
/** `RIFFET_MDNS=0` mirrors `--no-mdns`; any other value keeps the default of advertising. */
const mdnsDisabled = (value: string | undefined) => /^(?:0|false|off)$/i.test(value?.trim() ?? '');
const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));

/** The options every command that launches a server takes: `open`, `start`, `restart`, `serve`. */
export function configure(command: Command): Command {
  return command
    .addOption(new Option('--host <host>', 'address to listen on; 0.0.0.0 for other devices').env('RIFFET_HOST').default(DEFAULT_HOST))
    .addOption(new Option('--port <port>', 'port to listen on').env('RIFFET_PORT').default(DEFAULT_PORT))
    .option('--auth', 'require the access token, also from this computer')
    .option('--no-auth', 'no token for this computer (loopback only)')
    .option('--allow-host <hostname>', 'also accept this hostname; repeatable', collect)
    .option('--trust-network <cidr>', 'treat browsers on this network as encrypted (a VPN subnet); repeatable', collect)
    .option('--workspace <path>', 'add this directory as a project')
    .hook('preAction', async action => {
      const workspace = action.opts<LaunchOptions>().workspace;
      if (workspace) action.setOptionValueWithSource('workspace', await wslHostPath(workspace), 'cli');
    })
    .addOption(new Option('--profile <profile>', 'memory profile: full, lite, or auto').env('RIFFET_PROFILE').default('full'))
    .addOption(new Option('--idle-exit <duration>', 'stop after being idle for this duration (e.g. 30m, 2h, 0 to disable)').env('RIFFET_IDLE_EXIT'))
    .addOption(new Option('--mdns', 'advertise on the local network').hideHelp())
    .option('--no-mdns', 'do not advertise on the local network')
    .addOption(new Option('--cli <command>', 'Cursor executable or shell:<function>').env('RIFFET_CLI').default('cursor-agent').hideHelp())
    .addOption(new Option('--dev', 'serve APIs for the Vite development frontend').hideHelp())
    // Earlier launchers, updaters and the App pass this; the token is never printed now.
    .addOption(new Option('--no-token').hideHelp());
}

/** Persistent launch intent survives `stop`; daemon.json only describes the live process. */
export function savedLaunchArgs(dir: string): string[] | undefined {
  try {
    const value = JSON.parse(readFileSync(join(dir, 'server-config.json'), 'utf8')) as { version?: unknown; args?: unknown };
    if (value.version !== 1 || !Array.isArray(value.args) || !value.args.every(arg => typeof arg === 'string') || value.args[0] !== 'serve') {
      throw new CliError(`${join(dir, 'server-config.json')} is not a saved launch configuration`, ['Remove it to start with the defaults']);
    }
    return value.args as string[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * Saved launch values, overridden by what this command line (or the environment) says. Authentication
 * follows the address unless asked for: an address other devices can reach requires the token.
 */
export function resolveLaunchOptions(options: LaunchOptions, command: Command, savedArgs?: string[]): LaunchOptions {
  const explicit = (name: string) => ['cli', 'env'].includes(command.getOptionValueSource(name) ?? '');
  let merged: LaunchOptions = { ...options };
  let savedAuth: boolean | undefined;
  if (savedArgs) {
    const parser = configure(new Command()).option('--state-dir <path>').exitOverride();
    parser.configureOutput({ writeErr: () => undefined });
    try { parser.parse(savedArgs.slice(1), { from: 'user' }); }
    catch (error) { throw new CliError(`The saved launch settings could not be read: ${error instanceof Error ? error.message.replace(/^error: /, '') : String(error)}`, ['Remove server-config.json in the state directory to start with the defaults']); }
    const saved = parser.opts() as LaunchOptions;
    // Earlier servers wrote only `--no-auth`; no flag meant the token was required.
    savedAuth = !savedArgs.includes('--no-auth');
    const overrides = Object.fromEntries(Object.entries(options).filter(([name]) => explicit(name)));
    merged = { ...saved, ...overrides, stateDir: options.stateDir, dev: options.dev };
  }
  if (!explicit('auth')) merged.auth = explicit('host') && !isLoopback(merged.host) ? true : savedAuth ?? !isLoopback(merged.host);
  return merged;
}

export function validateLaunchOptions(options: LaunchOptions): void {
  const port = Number(options.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError(`--port must be 0–65535, not ${options.port}`);
  if (options.auth === false && !isLoopback(options.host)) {
    throw new UsageError(`Token-free access only works on 127.0.0.1, localhost or ::1, not ${options.host}`, ['Use --auth so other devices sign in with the access token']);
  }
  if (options.workspace) {
    let directory = false;
    try { directory = statSync(realpathSync(resolve(options.workspace))).isDirectory(); } catch { /* reported below */ }
    if (!directory) throw new UsageError(`--workspace is not a directory: ${options.workspace}`);
  }
  if (options.profile !== undefined && !isServerProfileInput(options.profile)) {
    throw new UsageError(`--profile must be full, lite, or auto, not ${options.profile}`);
  }
  if (options.idleExit !== undefined) {
    try { parseIdleExitMs(options.idleExit); }
    catch (error) { throw new UsageError(error instanceof Error ? error.message : String(error)); }
  }
}

export function saveLaunchConfig(options: LaunchOptions, args: string[]): void {
  const path = join(stateDir(options.stateDir), 'server-config.json'), temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify({ version: 1, args }, null, 2) + '\n', { mode: 0o600 }); renameSync(temp, path);
}

/** The `serve` command line that reproduces `options`; saved as the launch intent. */
export function argsFor(options: LaunchOptions): string[] {
  const args = ['serve', '--state-dir', stateDir(options.stateDir), '--host', options.host, '--port', options.port, '--cli', options.cli];
  for (const host of options.allowHost ?? []) args.push('--allow-host', host);
  for (const network of options.trustNetwork ?? []) args.push('--trust-network', network);
  if (options.workspace) args.push('--workspace', resolve(options.workspace));
  if (options.profile && options.profile !== 'full') args.push('--profile', options.profile);
  if (options.idleExit !== undefined) args.push('--idle-exit', options.idleExit);
  args.push(options.auth === false ? '--no-auth' : '--auth');
  if (options.mdns === false) args.push('--no-mdns');
  return args;
}

function assertSourceStartable(): void {
  // Bundled standalone payloads do not share the clone's dependencies or build products.
  if (existsSync(join(installRoot, '.git'))) assertSourceStartAllowed(realpathSync(installRoot));
}

/** Automatically disables a repeatedly crashing plugin or enables plugin recovery mode before loading plugins. */
export function applyCrashLoopProtection(dir: string, now = Date.now()): ReturnType<typeof evaluateCrashLoop> {
  try {
    const store = new PluginStore(dir);
    const decision = evaluateCrashLoop(dir, now, {
      isPluginDisabled: id => store.enablement(id) === 'off',
      recoveryEnabled: store.recovery(),
    });
    if (!decision) return undefined;
    if (decision.action === 'disabled-plugin' && decision.pluginId) {
      store.update(decision.pluginId, { enablement: 'off' });
      writeCrashGuard(dir, decision);
      console.warn(`[riffet] crash-loop protection: disabled plugin ${decision.pluginId} after ${decision.crashCount} crashes in ${Math.round(SERVER_BUDGET.crashLoopWindowMs / 60_000)}m`);
      return decision;
    }
    if (decision.action === 'enabled-recovery') {
      store.setRecovery(true);
      writeCrashGuard(dir, decision);
      console.warn(`[riffet] crash-loop protection: enabled plugin recovery mode after ${decision.crashCount} crashes in ${Math.round(SERVER_BUDGET.crashLoopWindowMs / 60_000)}m`);
      return decision;
    }
  } catch (error) {
    console.warn('[riffet] crash-loop protection could not update plugins.json:', error instanceof Error ? error.message : String(error));
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------------
// serve

export async function serve(options: LaunchOptions): Promise<void> {
  stampServerOutput();
  assertSourceStartable();
  const dir = stateDir(options.stateDir);
  if (await active(dir)) throw new CliError('Riffet is already running on this state directory', ['riffet status']);
  validateLaunchOptions(options);
  const port = Number(options.port);
  const cwd = options.workspace ? realpathSync(resolve(options.workspace)) : undefined;
  let releaseState: () => void;
  try { releaseState = claimStateDirectory(dir); } catch (error) {
    if (error instanceof StateDirectoryBusy && error.pid) throw new CliError(`Riffet is already starting or running on this state directory (pid ${error.pid})`, ['riffet status']);
    throw error;
  }
  process.once('exit', releaseState);
  rotateServerLog(join(dir, 'server.log'));
  const began = Date.now();
  // Where each start-up phase began: logged as it is entered, so a launcher can follow it, and summed once listening.
  const phases: Array<[StartupPhase, number]> = [];
  const enter = (phase: StartupPhase) => { phases.push([phase, Date.now()]); if (!process.stdout.isTTY) console.log(startupPhaseLine(phase)); };
  // Migrate a legacy single-file workbench.db before opening databases, then run any requested compaction.
  enter('storage');
  runStorageMigrationIfNeeded(dir);
  runRequestedCompaction(dir);
  applyCrashLoopProtection(dir);
  const instanceId = randomUUID();
  const unregisterCrashHandlers = registerProcessCrashHandlers({ stateDir: dir, version: SERVER_VERSION, instanceId, ...(LAUNCHED_BY ? { managedBy: LAUNCHED_BY } : {}), startedAtMs: began });
  const webRoot = options.dev ? undefined : join(dirname(entry), 'public');
  // Development reads the plugin index `pnpm build:site` wrote, when there is one and nothing else was asked for.
  const localIndex = fileURLToPath(new URL('../../../../dist/site/plugins/index.json', import.meta.url));
  if (options.dev && !process.env.RIFFET_PLUGIN_INDEX?.trim() && existsSync(localIndex)) process.env.RIFFET_PLUGIN_INDEX = pathToFileURL(localIndex).href;
  const profile = resolveServerProfile(options.profile as ServerProfileInput | undefined);
  const idleExitMs = parseIdleExitMs(options.idleExit);
  let services: Awaited<ReturnType<typeof createApp>> | undefined;
  let discovery: DiscoveryHandle | undefined;
  const path = join(dir, 'daemon.json');
  let record: DaemonRecord;
  try {
    services = await createApp({ stateDir: dir, cliPath: options.cli, host: options.host, port, auth: options.auth !== false, allowedHosts: options.allowHost ?? [], trustedNetworks: options.trustNetwork ?? [], webRoot, instanceId, profile, profileStalls: true, onStartupPhase: enter });
    if (cwd) services.store.createProject(cwd, dirname(cwd) === cwd ? cwd : cwd.split('/').at(-1)!);
    enter('listening');
    await services.app.listen({ host: options.host, port });
    const address = services.app.server.address();
    if (!address || typeof address === 'string') throw new Error('Could not determine the listening port');
    const self = await probe(process.pid);
    const parent = SUPERVISOR_PID ? await probe(SUPERVISOR_PID) : undefined;
    record = {
      ...(self.kind === 'found' ? { processStart: self.start } : {}),
      ...(parent?.kind === 'found' ? { supervisorStart: parent.start } : {}),
      pid: process.pid, port: address.port, host: options.host, instanceId, startedAt: new Date().toISOString(),
      args: argsFor({ ...options, port: String(address.port) }),
      ...(LAUNCHED_BY === 'watchdog' && SUPERVISOR_PID ? { supervisorPid: SUPERVISOR_PID } : {}),
    };
    const temp = `${path}.${process.pid}.tmp`; writeFileSync(temp, JSON.stringify(record, null, 2), { mode: 0o600 }); renameSync(temp, path);
    saveLaunchConfig(options, record.args);
    // Discovery is best-effort: it must never keep the HTTP server from starting or stop it.
    if (options.mdns !== false && !mdnsDisabled(process.env.RIFFET_MDNS)) discovery = await startDiscovery({ port: address.port, host: options.host, name: 'Riffet', version: SERVER_VERSION });
  } catch (error) { unregisterCrashHandlers(); await discovery?.stop(); await services?.app.close(); releaseState(); throw error; }
  if (process.stdout.isTTY) {
    printLines(await serverSummary(record, dir, { readyMs: Date.now() - began }));
    if (options.dev) process.stdout.write(hint('`pnpm dev:web`, then open http://localhost:5173', out) + '\n');
    process.stdout.write(`\n  ${out.dim('Press Ctrl+C to stop')}\n`);
  } else {
    // The log of a background server: one plain line, stamped by stampServerOutput.
    const profileTag = profile === 'lite' ? ', profile lite' : '';
    console.log(`[riffet] ${SERVER_VERSION} listening on ${serverUrl(record)} (pid ${process.pid}, ${options.auth === false ? 'no token on loopback' : 'token required'}${profileTag})`);
    // What a slow start spent its time on: the phases that took a measurable part of it.
    const spent = phases.map(([phase, at], index) => [phase, (phases[index + 1]?.[1] ?? Date.now()) - at] as const).filter(([, ms]) => ms >= 100);
    console.log(`[riffet] ready in ${seconds(Date.now() - began)}${spent.length ? ` (${spent.map(([phase, ms]) => `${phase} ${seconds(ms)}`).join(', ')})` : ''}`);
    const terminalHost = await probeTerminalHostSummary();
    if (terminalHost.host === 'mux') {
      const origin = muxOriginLabel(terminalHost.mux);
      const tags = [origin, terminalHost.stale ? `stale; run \`${terminalHost.fixHint}\` to rebuild` : undefined].filter(Boolean).join(', ');
      console.log(`[riffet] terminal host: riffet-mux${terminalHost.mux.version ? ` ${terminalHost.mux.version}` : ''}${tags ? ` (${tags})` : ''}`);
    } else if (terminalHost.fallback) {
      const reason = terminalHost.mux.reason ?? 'riffet-mux binary is not installed';
      console.log(`[riffet] terminal host: tmux (fallback: ${reason}${terminalHost.fixHint ? `; run \`${terminalHost.fixHint}\` to enable riffet-mux` : ''})`);
    } else {
      console.log('[riffet] terminal host: tmux (forced via RIFFET_TERMINAL_BACKEND=tmux)');
    }
  }
  if (options.dev && process.env.RIFFET_PLUGIN_INDEX) console.log(`[riffet] plugin index: ${process.env.RIFFET_PLUGIN_INDEX}`);
  let shuttingDown = false;
  const stop = async () => {
    if (shuttingDown) process.exit(1);
    shuttingDown = true;
    // Keep crash handlers active through shutdown so stray rejections during close do not force exit(1).
    const timeout = setTimeout(() => process.exit(1), 8000); timeout.unref();
    try { await discovery?.stop(); await services!.app.close(); if (readDaemon(dir)?.instanceId === instanceId) unlinkSync(path); }
    finally { releaseState(); clearTimeout(timeout); process.exit(0); }
  };
  process.on('SIGINT', () => void stop()); process.on('SIGTERM', () => void stop());
  const effectiveIdleExitMs = idleExitMs ?? (isTempStateDir(dir) ? AGENT_PROCESS_BUDGET.tempInstanceIdleMinutes * 60_000 : undefined);
  if (effectiveIdleExitMs !== undefined && effectiveIdleExitMs > 0) {
    stopWhenUnused(services, effectiveIdleExitMs, isTempStateDir(dir) && idleExitMs === undefined ? 'temp instance unused' : 'idle-exit timeout reached', () => void stop());
  }
}

/**
 * Exits cleanly once nothing has used the server for `idleMs` — no request, no open connection,
 * no terminal viewer, and no active turn. Used for temp instances (docs/guide/performance.md §3.10)
 * and explicit `--idle-exit` scale-to-zero deployments.
 */
function stopWhenUnused(services: Awaited<ReturnType<typeof createApp>>, idleMs: number, reason: string, stop: () => void) {
  let usedAt = Date.now();
  services.app.server.on('request', () => { usedAt = Date.now(); });
  const intervalMs = Math.max(1_000, Math.min(60_000, Math.floor(idleMs / 2)));
  const timer = setInterval(() => {
    services.app.server.getConnections((error, open) => {
      const sessions = services.store.stateCounts().sessions;
      const working = ['starting', 'running', 'waiting', 'cancelling'].some(state => (sessions[state] ?? 0) > 0);
      const viewers = services.terminal.viewerCount() > 0;
      if (working || viewers || (!error && open > 0)) usedAt = Date.now();
      else if (Date.now() - usedAt >= idleMs) { clearInterval(timer); console.log(`[riffet] ${reason}; stopping`); stop(); }
    });
  }, intervalMs);
  timer.unref();
}

// ---------------------------------------------------------------------------------------------------
// start / stop / restart

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

const SERVICE_OVERRIDE_OPTIONS = ['host', 'port', 'cli', 'allowHost', 'trustNetwork', 'profile', 'auth', 'mdns'] as const;
const TRANSIENT_LAUNCH_OPTIONS = ['dev', 'workspace', 'idleExit'] as const;

function explicitOptionFlags(command: Command | undefined): { transient: boolean; serviceOverride: boolean } {
  if (!command) return { transient: false, serviceOverride: false };
  const isExplicit = (name: string) => ['cli', 'env'].includes(command.getOptionValueSource(name) ?? '');
  return {
    transient: TRANSIENT_LAUNCH_OPTIONS.some(isExplicit),
    serviceOverride: SERVICE_OVERRIDE_OPTIONS.some(isExplicit),
  };
}

/** Starts a background server unless one runs; resolves to it either way. A server already starting is waited for, not started twice. */
export async function start(options: LaunchOptions, report: { quietIfRunning?: boolean; command?: Command } = {}): Promise<DaemonRecord> {
  assertSourceStartable();
  const dir = stateDir(options.stateDir);
  const existing = await active(dir);
  if (existing) {
    if (!report.quietIfRunning) printLines(await serverSummary(existing, dir, { already: true }));
    return existing;
  }
  const starting = await startingServer(dir);
  if (starting) return await awaitStarting(dir, starting, report);
  validateLaunchOptions(options);
  if (await portFree(options.host, Number(options.port)).then(error => error?.code === 'EADDRINUSE')) {
    throw new CliError(`Port ${options.port} is already in use`, [`lsof -nP -iTCP:${options.port} -sTCP:LISTEN`, `riffet start --port ${Number(options.port) + 1}`]);
  }
  const flags = explicitOptionFlags(report.command);
  // Keep supervised installations under launchd/systemd unless this invocation explicitly asks for a transient mode or `--supervise`.
  if (!options.dev && !options.supervise && !flags.transient && hasInstalledLoginService(dir)) {
    return await startLoginService(dir, { quiet: report.quietIfRunning, ...(flags.serviceOverride ? { refreshOptions: options } : {}) });
  }
  const log = join(dir, 'server.log');
  // Only what this server writes is followed and quoted; earlier lines belong to the server it replaces.
  const offset = logSize(log);
  const fd = openSync(log, 'a', 0o600);
  const execArgv = [...process.execArgv];
  const resolvedProfile = resolveServerProfile(options.profile as ServerProfileInput | undefined);
  if (resolvedProfile === 'lite' && !execArgv.some(arg => arg.startsWith('--max-old-space-size'))) {
    execArgv.push(`--max-old-space-size=${serverProfileBudget('lite').v8MaxOldSpaceMb}`);
  }
  const began = Date.now();
  const spawnArgs = options.supervise ? ['supervise', ...argsFor(options).slice(1)] : argsFor(options);
  const child = spawn(process.execPath, [...execArgv, entry, ...spawnArgs], { cwd: process.cwd(), env: { ...process.env, ...(options.supervise ? {} : { RIFFET_MANAGED_BY: 'cli' }) }, detached: true, stdio: ['ignore', fd, fd] });
  child.unref();
  closeSync(fd);
  const progress = spinner('Starting Riffet');
  let record: DaemonRecord;
  try {
    if (options.supervise) {
      record = await waitForSupervisedStartup(dir, child, began, offset, progress);
    } else {
      record = await waitForStartup({ dir, pid: child.pid!, since: began, offset, exitCode: () => child.exitCode }, progress);
    }
  } finally { progress.stop(); }
  if (!report.quietIfRunning) printLines(await serverSummary(record, dir, { readyMs: Date.now() - began }));
  return record;
}

/** Waits for the server child spawned by a fresh `--supervise` watchdog to claim the state dir and start. */
async function waitForSupervisedStartup(dir: string, supervisor: ReturnType<typeof spawn>, since: number, offset: number, progress: ReturnType<typeof spinner>): Promise<DaemonRecord> {
  let spawnError: Error | undefined;
  supervisor.once('error', error => { spawnError = error; });
  const stopOrphanSupervisor = () => {
    if (!supervisor.pid || !pidExists(supervisor.pid)) return;
    try { supervisor.kill('SIGTERM'); } catch { /* ignore */ }
  };
  try {
    for (const deadline = Date.now() + SERVER_BUDGET.startupStallMs; ;) {
      if (spawnError) throw new CliError(`Riffet supervisor could not start: ${spawnError.message}`, ['riffet logs']);
      const running = await active(dir);
      if (running && (!running.supervisorPid || running.supervisorPid === supervisor.pid)) return running;
      const starting = await startingServer(dir);
      if (starting) return await waitForStartup({ dir, pid: starting.pid, since, offset }, progress);
      if (supervisor.exitCode !== null || supervisor.signalCode !== null || !supervisor.pid || !pidExists(supervisor.pid)) {
        throw new CliError('Riffet supervisor exited before the server became ready', ['riffet logs']);
      }
      if (Date.now() > deadline) throw new CliError('Riffet supervisor did not start the server in time', ['riffet logs']);
      await sleep(150);
    }
  } catch (error) {
    stopOrphanSupervisor();
    throw error;
  }
}

/** Waits for a server another command launched and that is still starting. */
async function awaitStarting(dir: string, starting: StartingServer, report: { quietIfRunning?: boolean } = {}): Promise<DaemonRecord> {
  note(`Riffet is still starting (pid ${starting.pid})`);
  const progress = spinner('Starting Riffet');
  let record: DaemonRecord;
  try { record = await waitForStartup({ dir, pid: starting.pid, since: starting.since }, progress); }
  finally { progress.stop(); }
  if (!report.quietIfRunning) printLines(await serverSummary(record, dir, { readyMs: Date.now() - starting.since }));
  return record;
}

/** The server on this state directory, waiting for one that is still starting; `undefined` when none runs. */
async function runningOrStarting(dir: string): Promise<DaemonRecord | undefined> {
  const record = await active(dir);
  if (record) return record;
  const starting = await startingServer(dir);
  return starting ? await awaitStarting(dir, starting, { quietIfRunning: true }) : undefined;
}

/** Stops the server on this state directory; resolves to whether one was running. */
export async function stop(options: { stateDir: string }, report: { quiet?: boolean } = {}): Promise<boolean> {
  const dir = stateDir(options.stateDir);
  let record = await active(dir), pid = record?.pid;
  const starting = record ? undefined : await startingServer(dir);
  if (starting) {
    // A server still starting may be migrating storage: it is stopped once it is up, not interrupted, unless it is stuck.
    try { record = await awaitStarting(dir, starting, { quietIfRunning: true }); pid = record.pid; }
    catch (error) {
      if (!(error instanceof StartupStalled) || !pidExists(starting.pid)) throw error;
      warning(`${error.summary}; stopping it`);
      pid = starting.pid;
    }
  }
  if (!pid) {
    // A `--supervise` watchdog may still be sleeping in crash backoff while no server child is live.
    const previous = readDaemon(dir);
    const sleepingSupervisor = previous?.supervisorPid;
    if (sleepingSupervisor && await ownsSupervisorPid(sleepingSupervisor, previous.supervisorStart)) {
      const progress = spinner('Stopping Riffet supervisor');
      let stopped = false;
      try {
        await signalCli(sleepingSupervisor, 'supervise', 'SIGTERM', previous.supervisorStart);
        for (let i = 0; i < 70 && !stopped; i++) { await sleep(150); stopped = !pidExists(sleepingSupervisor); }
        if (!stopped) await signalCli(sleepingSupervisor, 'supervise', 'SIGKILL', previous.supervisorStart);
      } catch (error) { progress.stop(); throw error; }
      if (!stopped) { progress.stop(); warning('Riffet supervisor did not stop in 10s and was killed'); }
      else progress.done(report.quiet ? 'Stopped' : `Stopped ${err.dim('· supervisor stopped')}`);
      return true;
    }
    if (!report.quiet) process.stdout.write(`${out.dim(MARK.stopped)} Riffet is not running\n`);
    return false;
  }
  const state = record ? await health(record) : undefined;
  if (state?.managedBy === 'app') throw new CliError('This server is run by Riffet.app', [APP_MANAGED_HINT]);
  if (record && !await ownsPid(record)) throw new CliError(`Process ${record.pid} does not look like this Riffet server; not signalling it`, ['riffet status']);
  const target = pid;
  const supervisor = record?.supervisorPid && await ownsSupervisorPid(record.supervisorPid, record.supervisorStart) ? record.supervisorPid : undefined;
  // Route through launchd/systemd whenever the service owns this process, including when `/health` timed out or startup stalled.
  if (hasInstalledLoginService(dir) && (state?.managedBy === 'launchd' || (!state && isLoginServiceLoaded()))) {
    if (await stopLoginService(pid, report)) return true;
    await signalCli(target, 'serve', 'SIGKILL', record?.processStart);
    warning('Riffet did not stop via the login service in 10s and was killed; check your conversations after the next start');
    return true;
  }
  const progress = spinner('Stopping Riffet');
  let stopped = false;
  try {
    // Signal the watchdog first so it marks `stopping = true` and forwards SIGTERM instead of respawning the child.
    if (supervisor) await signalCli(supervisor, 'supervise', 'SIGTERM', record?.supervisorStart);
    else await signalCli(target, 'serve', 'SIGTERM', record?.processStart);
    for (let i = 0; i < 70 && !stopped; i++) {
      await sleep(150);
      stopped = !pidExists(target) && (!supervisor || !pidExists(supervisor));
    }
    if (!stopped) {
      if (supervisor) await signalCli(supervisor, 'supervise', 'SIGKILL', record?.supervisorStart);
      await signalCli(target, 'serve', 'SIGKILL', record?.processStart);
      // Also kill a freshly respawned child if the supervisor restarted it right before SIGTERM arrived.
      const latest = readDaemon(dir);
      if (latest && supervisor && latest.supervisorPid === supervisor && latest.pid !== target && latest.processStart) {
        await signalCli(latest.pid, 'serve', 'SIGKILL', latest.processStart);
      }
    }
  } catch (error) { progress.stop(); throw error; }
  if (!stopped) { progress.stop(); warning('Riffet did not stop in 10s and was killed; check your conversations after the next start'); }
  else progress.done(report.quiet ? 'Stopped' : `Stopped ${err.dim('· terminals and agent sessions keep running')}`);
  return true;
}

/** `restart` and `update` alike: how long to wait for the turns a restart would end; 0 (`--force` or `--wait-idle 0`) does not wait. */
export interface RestartWaitOptions { waitIdle?: string; force?: boolean }
export function restartWaitSeconds(options: RestartWaitOptions): number {
  const seconds = options.waitIdle === undefined ? 180 : Number(options.waitIdle);
  if (!Number.isInteger(seconds) || seconds < 0) throw new UsageError('--wait-idle takes a whole number of seconds');
  return options.force ? 0 : seconds;
}

/** Restarts once it would end no turn, holding new deliveries back meanwhile (docs/DELIVERY.md, 重启); a service without those endpoints restarts as before. */
export async function restart(options: LaunchOptions & RestartWaitOptions, command: Command): Promise<void> {
  const dir = stateDir(options.stateDir);
  const previous = readDaemon(dir);
  const next = resolveLaunchOptions(options, command, previous?.args ?? savedLaunchArgs(dir));
  validateLaunchOptions(next);
  const waitSeconds = restartWaitSeconds(options);
  // A restart runs the build installed now, so one still starting is waited for and then restarted too.
  const record = await runningOrStarting(dir);
  const state = record ? await health(record) : undefined;
  if (state?.managedBy === 'app') throw new CliError('This server is run by Riffet.app', [APP_MANAGED_HINT]);
  const release = record && waitSeconds > 0 ? await drainWithProgress(record, accessToken(dir), waitSeconds) : undefined;
  const flags = explicitOptionFlags(command);
  const explicitSupervise = ['cli', 'env'].includes(command.getOptionValueSource('supervise') ?? '');
  const wantSupervise = explicitSupervise ? Boolean(options.supervise) : (state?.managedBy === 'watchdog' || Boolean(record?.supervisorPid));
  if (!next.dev && !wantSupervise && !flags.transient && hasInstalledLoginService(dir)) {
    try {
      // Only stop directly when a drifted unsupervised process holds the state dir; otherwise let launchd/systemd restart cleanly.
      const drifted = Boolean(record && (state?.managedBy === 'cli' || state?.managedBy === 'watchdog' || (!state && !isLoginServiceLoaded())));
      if (drifted) await stop({ stateDir: dir }, { quiet: true });
      await restartLoginService(dir, { previous: record, ...(flags.serviceOverride ? { refreshOptions: next } : {}) });
      return;
    } catch (error) {
      await release?.();
      throw error;
    }
  }
  // The service is still up if stopping failed: let it deliver again.
  try { await stop({ stateDir: dir }, { quiet: true }); } catch (error) { await release?.(); throw error; }
  await start({ ...next, ...(wantSupervise ? { supervise: true } : {}) }, { command });
}

// ---------------------------------------------------------------------------------------------------
// open

/** The default action: make sure a server runs, then open it in the browser. */
export async function open(options: LaunchOptions, command: Command): Promise<void> {
  const dir = stateDir(options.stateDir);
  const running = await active(dir);
  const record = running ?? await start(resolveLaunchOptions(options, command, savedLaunchArgs(dir)));
  const url = serverUrl(record) + '/';
  const launch = (file: string, ...args: string[]) => spawnSync(file, [...args, url], { stdio: 'ignore' }).status === 0;
  // Pass the address as one argument. No shell, login token or Windows-side server.
  const opened = process.platform === 'darwin' ? launch('open')
    : process.platform === 'linux' && ((inWsl() && launch('rundll32.exe', 'url.dll,FileProtocolHandler')) || launch('xdg-open'));
  if (!opened) throw new CliError(`Could not open a browser; visit ${out.url(url)}`);
  if (running) process.stdout.write(`${out.ok(MARK.running)} Opened ${out.url(url)} ${out.dim(`· running ${duration(Date.now() - Date.parse(running.startedAt))}`)}\n`);
  else note(`Opened ${err.url(url)}`);
}
