import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { currentEnvironmentReport, terminalEnvironment } from '../environment.js';
import { buildLaunchAgentPlist, buildSystemdUnit, xmlEscape, systemdValue } from '../service-files.js';
import { SERVER_BUDGET } from '../../../../packages/contracts/src/index.js';
import { APP_MANAGED_HINT, active, appAgentLoaded, entry, health, installRoot, pidExists, stateDir, type DaemonRecord } from './context.js';
import { logSize, startingServer, waitForStartup } from './startup.js';
import { serverSummary } from './status.js';
import type { LaunchOptions } from './launch.js';
import { CliError, MARK, err, fields, hint, note, out, printLines, spinner, success, tilde } from './ui.js';

/*
 * `riffet service`: a login service (launchd on macOS, systemd --user on Linux) that runs `serve` at
 * login and restarts it when it exits. The service manager owns that process, not `riffet start`.
 */

export const LAUNCH_AGENT_PATH = join(homedir(), 'Library/LaunchAgents/local.riffet.plist');
export const SYSTEMD_UNIT_PATH = join(homedir(), '.config/systemd/user/riffet.service');
export const SYSTEMD_UNIT = 'riffet.service';
export const LAUNCH_AGENT_LABEL = 'local.riffet';
export const serviceFile = (): string => (process.platform === 'darwin' ? LAUNCH_AGENT_PATH : SYSTEMD_UNIT_PATH);

/** Whether the installed service file runs this CLI on `dir`. */
export function serviceRunsThis(dir: string): boolean {
  const content = readFileSync(serviceFile(), 'utf8');
  const quote = process.platform === 'darwin' ? xmlEscape : systemdValue;
  return content.includes(quote(entry)) && content.includes(quote(dir));
}

/** Whether this checkout/install has a login service registered for `dir` that should own start/stop/restart. */
export function hasInstalledLoginService(dir: string): boolean {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return false;
  if (process.platform === 'darwin' && appAgentLoaded()) return false;
  if (!existsSync(serviceFile())) return false;
  try { return serviceRunsThis(dir); } catch { return false; }
}

/**
 * The environment a service manager has to hand the daemon. A background service gets none of the
 * user's shell startup — no PATH from nvm/asdf/mise, no pnpm or Android variables — so the snapshot
 * taken here is what keeps the daemon able to find node, the agent CLIs and the toolchains its
 * terminals promise. `riffet service install --refresh-environment` re-takes it after a new install.
 */
export function serviceEnvironment(): Record<string, string> {
  const report = currentEnvironmentReport();
  const environment = terminalEnvironment(report);
  if (report?.shell) environment.SHELL = report.shell;
  environment.RIFFET_MANAGED_BY = 'launchd';
  return environment;
}

/** `serve` in the foreground: a service manager owns the process lifecycle, not our daemonizer. */
function serviceArgs(options: LaunchOptions): string[] {
  const args = ['serve', '--state-dir', stateDir(options.stateDir), '--host', options.host, '--port', options.port, '--cli', options.cli];
  for (const host of options.allowHost ?? []) args.push('--allow-host', host);
  for (const network of options.trustNetwork ?? []) args.push('--trust-network', network);
  if (options.profile && options.profile !== 'full') args.push('--profile', options.profile);
  args.push(options.auth === false ? '--no-auth' : '--auth');
  if (options.mdns === false) args.push('--no-mdns');
  return args;
}

const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));

async function waitPidExit(pid: number | undefined): Promise<boolean> {
  if (!pid) return true;
  for (let i = 0; i < 70 && pidExists(pid); i++) await sleep(150);
  return !pidExists(pid);
}

async function waitServiceUnloaded(): Promise<void> {
  if (process.platform !== 'darwin') return;
  for (let i = 0; i < 20 && serviceState() !== 'stopped'; i++) await sleep(150);
}

function launchdDomain(): string { return `gui/${process.getuid!()}`; }

/** Whether the login service is currently loaded or running in launchd/systemd. */
export function isLoginServiceLoaded(): boolean {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return false;
  return serviceState() !== 'stopped';
}

function existingSystemdWorkingDirectory(): string | undefined {
  if (!existsSync(SYSTEMD_UNIT_PATH)) return undefined;
  try {
    const match = /^WorkingDirectory=(.+)$/m.exec(readFileSync(SYSTEMD_UNIT_PATH, 'utf8'));
    if (!match?.[1]) return undefined;
    const raw = match[1].trim().replaceAll('%%', '%');
    return raw.length > 1 && raw.endsWith('/') ? raw.slice(0, -1) : raw;
  } catch { return undefined; }
}

function resetSystemdFailed(): void {
  spawnSync('systemctl', ['--user', 'reset-failed', SYSTEMD_UNIT], { stdio: 'ignore' });
}

function writeLaunchAgentFile(options: LaunchOptions): void {
  const xml = buildLaunchAgentPlist({ label: LAUNCH_AGENT_LABEL, programArguments: [process.execPath, entry, ...serviceArgs(options)], environment: serviceEnvironment(), logPath: join(stateDir(options.stateDir), 'server.log') });
  mkdirSync(dirname(LAUNCH_AGENT_PATH), { recursive: true });
  writeFileSync(LAUNCH_AGENT_PATH, xml, { mode: 0o600 });
}

async function writeLaunchAgent(options: LaunchOptions, previousPid?: number): Promise<void> {
  writeLaunchAgentFile(options);
  const domain = launchdDomain();
  spawnSync('launchctl', ['bootout', domain, LAUNCH_AGENT_PATH], { stdio: 'ignore' });
  if (!(await waitPidExit(previousPid))) throw new CliError('The previous server did not stop in time', ['riffet logs']);
  await waitServiceUnloaded();
  const result = spawnSync('launchctl', ['bootstrap', domain, LAUNCH_AGENT_PATH], { encoding: 'utf8' });
  if (result.status !== 0) throw new CliError(`launchctl could not load the service: ${result.stderr.trim() || `exit code ${result.status}`}`);
}

function writeSystemdUnit(options: LaunchOptions, workingDirectory = process.cwd()): void {
  const unit = buildSystemdUnit({ description: 'Riffet — local agent workbench', programArguments: [process.execPath, entry, ...serviceArgs(options)], environment: serviceEnvironment(), workingDirectory, logPath: join(stateDir(options.stateDir), 'server.log') });
  mkdirSync(dirname(SYSTEMD_UNIT_PATH), { recursive: true });
  writeFileSync(SYSTEMD_UNIT_PATH, unit, { mode: 0o600 });
  const reloaded = spawnSync('systemctl', ['--user', 'daemon-reload'], { encoding: 'utf8' });
  if (reloaded.error) throw new CliError(`systemctl is unavailable: ${reloaded.error.message}`);
  spawnSync('systemctl', ['--user', 'enable', SYSTEMD_UNIT], { encoding: 'utf8' });
  resetSystemdFailed();
  const started = spawnSync('systemctl', ['--user', 'restart', SYSTEMD_UNIT], { encoding: 'utf8' });
  if (started.status !== 0) throw new CliError(`systemctl could not start the service: ${started.stderr.trim() || `exit code ${started.status}`}`);
}

/** Starts the installed login service through launchd or systemd so the daemon stays supervised. */
export async function startLoginService(dir: string, options: { previous?: DaemonRecord; quiet?: boolean; refreshOptions?: LaunchOptions } = {}): Promise<DaemonRecord> {
  const log = join(dir, 'server.log'), offset = logSize(log), since = Date.now();
  if (options.refreshOptions) {
    if (process.platform === 'darwin') await writeLaunchAgent(options.refreshOptions, options.previous?.pid);
    else writeSystemdUnit(options.refreshOptions, existingSystemdWorkingDirectory() ?? installRoot);
  } else if (process.platform === 'darwin') {
    const domain = launchdDomain();
    const state = serviceState();
    const result = state === 'stopped'
      ? spawnSync('launchctl', ['bootstrap', domain, LAUNCH_AGENT_PATH], { encoding: 'utf8' })
      : spawnSync('launchctl', ['kickstart', `${domain}/${LAUNCH_AGENT_LABEL}`], { encoding: 'utf8' });
    if (result.status !== 0) throw new CliError(`launchctl could not start the service: ${result.stderr.trim() || `exit code ${result.status}`}`, ['riffet service status']);
  } else {
    resetSystemdFailed();
    const result = spawnSync('systemctl', ['--user', 'start', SYSTEMD_UNIT], { encoding: 'utf8' });
    if (result.error || result.status !== 0) throw new CliError(`systemctl could not start the service: ${result.stderr?.trim() || result.error?.message || `exit code ${result.status}`}`, ['riffet service status']);
  }
  const record = await awaitServiceStart(dir, since, offset, options.previous);
  if (!options.quiet) printLines(await serverSummary(record, dir, { readyMs: Date.now() - since }));
  return record;
}

/** Stops the login service via launchd or systemd so the manager does not immediately respawn it. */
export async function stopLoginService(runningPid?: number, report: { quiet?: boolean } = {}): Promise<boolean> {
  const progress = spinner('Stopping Riffet');
  try {
    if (process.platform === 'darwin') {
      const result = spawnSync('launchctl', ['bootout', launchdDomain(), LAUNCH_AGENT_PATH], { encoding: 'utf8' });
      if (result.status !== 0 && serviceState() !== 'stopped') {
        throw new CliError(`launchctl could not stop the service: ${result.stderr.trim() || `exit code ${result.status}`}`, ['riffet service status']);
      }
      await waitServiceUnloaded();
    } else {
      const result = spawnSync('systemctl', ['--user', 'stop', SYSTEMD_UNIT], { encoding: 'utf8' });
      if (result.error || result.status !== 0) {
        throw new CliError(`systemctl could not stop the service: ${result.stderr?.trim() || result.error?.message || `exit code ${result.status}`}`, ['riffet service status']);
      }
    }
    const stopped = await waitPidExit(runningPid);
    if (!stopped) { progress.stop(); return false; }
    progress.done(report.quiet ? 'Stopped' : `Stopped ${err.dim('· terminals and agent sessions keep running')}`);
    return true;
  } catch (error) {
    progress.stop();
    throw error;
  }
}

/** Restarts the login service (optionally updating its launch options) without detaching from supervision. */
export async function restartLoginService(dir: string, options: { previous?: DaemonRecord; refreshOptions?: LaunchOptions } = {}): Promise<DaemonRecord> {
  const log = join(dir, 'server.log'), offset = logSize(log), since = Date.now();
  if (process.platform === 'darwin') {
    if (options.refreshOptions) {
      await writeLaunchAgent(options.refreshOptions, options.previous?.pid);
    } else {
      const domain = launchdDomain();
      spawnSync('launchctl', ['bootout', domain, LAUNCH_AGENT_PATH], { stdio: 'ignore' });
      if (!(await waitPidExit(options.previous?.pid))) throw new CliError('The previous server did not stop in time', ['riffet logs']);
      await waitServiceUnloaded();
      const result = spawnSync('launchctl', ['bootstrap', domain, LAUNCH_AGENT_PATH], { encoding: 'utf8' });
      if (result.status !== 0) throw new CliError(`launchctl could not restart the service: ${result.stderr.trim() || `exit code ${result.status}`}`, ['riffet service status']);
    }
  } else if (options.refreshOptions) {
    writeSystemdUnit(options.refreshOptions, existingSystemdWorkingDirectory() ?? installRoot);
  } else {
    resetSystemdFailed();
    const result = spawnSync('systemctl', ['--user', 'restart', SYSTEMD_UNIT], { encoding: 'utf8' });
    if (result.error || result.status !== 0) throw new CliError(`systemctl could not restart the service: ${result.stderr?.trim() || result.error?.message || `exit code ${result.status}`}`, ['riffet service status']);
  }
  const record = await awaitServiceStart(dir, since, offset, options.previous);
  printLines(await serverSummary(record, dir, { readyMs: Date.now() - since }));
  return record;
}

const unsupported = () => new CliError('Login services work on macOS (launchd) and Linux (systemd --user)');

export async function installService(options: LaunchOptions & { refreshEnvironment?: boolean }): Promise<void> {
  if (entry.endsWith('.ts')) throw new CliError('Build Riffet before installing a login service', ['`pnpm build`']);
  if (process.platform !== 'darwin' && process.platform !== 'linux') throw unsupported();
  if (options.refreshEnvironment && !existsSync(serviceFile())) throw new CliError('No login service is installed to refresh', ['riffet service install']);
  const dir = stateDir(options.stateDir);
  // The service's own server is replaced by the one it starts now; a server started otherwise keeps the state directory.
  const before = await active(dir);
  const replaced = before && (await health(before))?.managedBy === 'launchd' ? before : undefined;
  const log = join(dir, 'server.log'), offset = logSize(log), since = Date.now();
  if (process.platform === 'darwin') {
    if (appAgentLoaded()) throw new CliError('Riffet.app already runs a server at login; a second service would compete for the same state directory', [APP_MANAGED_HINT]);
    await writeLaunchAgent(options, replaced?.pid);
  } else writeSystemdUnit(options);
  success(`${options.refreshEnvironment ? 'Refreshed' : 'Installed'} the login service ${out.dim(tilde(serviceFile()))}`);
  if (process.platform === 'linux') note('It runs while you are logged in; `loginctl enable-linger $USER` keeps it running after logout');
  if (before && !replaced) return;
  const record = await awaitServiceStart(dir, since, offset, replaced);
  printLines(await serverSummary(record, dir, { readyMs: Date.now() - since }));
}

/** The server the service manager starts: found once it holds the state directory, then followed like `riffet start`. */
async function awaitServiceStart(dir: string, since: number, offset: number, previous: DaemonRecord | undefined): Promise<DaemonRecord> {
  const progress = spinner('Starting Riffet');
  try {
    for (const deadline = Date.now() + SERVER_BUDGET.startupStallMs; ;) {
      const record = await active(dir);
      if (record && record.instanceId !== previous?.instanceId) return record;
      const starting = await startingServer(dir);
      if (starting && starting.pid !== previous?.pid) return await waitForStartup({ dir, pid: starting.pid, since, offset }, progress);
      if (Date.now() > deadline) throw new CliError('The login service has not started Riffet', ['riffet service status', 'riffet logs']);
      await new Promise(done => setTimeout(done, 200));
    }
  } finally { progress.stop(); }
}

export async function uninstallService(): Promise<void> {
  if (process.platform === 'darwin' && existsSync(LAUNCH_AGENT_PATH)) {
    spawnSync('launchctl', ['bootout', `gui/${process.getuid!()}`, LAUNCH_AGENT_PATH], { stdio: 'ignore' });
    unlinkSync(LAUNCH_AGENT_PATH);
  } else if (process.platform === 'linux' && existsSync(SYSTEMD_UNIT_PATH)) {
    spawnSync('systemctl', ['--user', 'disable', '--now', SYSTEMD_UNIT], { stdio: 'ignore' });
    unlinkSync(SYSTEMD_UNIT_PATH);
    spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' });
  } else {
    note('No login service is installed');
    return;
  }
  success(`Removed the login service ${out.dim('· conversations and settings are kept')}`);
}

/** Whether launchd or systemd has the service loaded and running. */
function serviceState(): 'running' | 'loaded' | 'stopped' {
  if (process.platform === 'darwin') {
    const result = spawnSync('launchctl', ['print', `gui/${process.getuid!()}/${LAUNCH_AGENT_LABEL}`], { encoding: 'utf8' });
    if (result.status !== 0) return 'stopped';
    return /\bstate = running\b/.test(result.stdout) ? 'running' : 'loaded';
  }
  const result = spawnSync('systemctl', ['--user', 'is-active', SYSTEMD_UNIT], { encoding: 'utf8' });
  return result.stdout.trim() === 'active' ? 'running' : result.stdout.trim() === 'activating' ? 'loaded' : 'stopped';
}

export async function serviceStatus(options: { stateDir: string }): Promise<void> {
  if (process.platform !== 'darwin' && process.platform !== 'linux') throw unsupported();
  if (!existsSync(serviceFile())) {
    printLines([`${out.dim(MARK.stopped)} ${out.bold('Login service')} ${out.dim('not installed')}`, '', hint('riffet service install', out)]);
    return;
  }
  const state = serviceState();
  const marker = state === 'running' ? out.ok(MARK.running) : state === 'loaded' ? out.warn(MARK.running) : out.dim(MARK.stopped);
  const dir = stateDir(options.stateDir);
  printLines([
    `${marker} ${out.bold('Login service')} ${out.dim(state === 'running' ? 'running' : state === 'loaded' ? 'loaded, not running' : 'installed, not loaded')}`,
    '',
    ...fields([
      ['File', tilde(serviceFile())],
      ['Runs', serviceRunsThis(dir) ? `this Riffet ${out.dim('· ' + tilde(dir))}` : out.warn('another Riffet installation or state directory')],
    ]),
  ]);
}
