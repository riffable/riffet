import { changesExecutable, supportedChangesFormat } from './changes/client.js';
import { listRiffetTaskHosts, probe, probeTaskHostVersion, processBinaryInfo, snapshot, type ProcessBinaryInfo, type ProcessSnapshot } from './process/index.js';
import { proseBinaryInfo, type ProseBinaryInfo } from './prose/index.js';
import { constants as fsConstants, existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SERVER_BUDGET, TERMINAL_BUDGET, type MachineReport, type NativeBackendId } from '../../../packages/contracts/src/index.js';
export type { MachineReport };
import { type DoctorCheck, type DoctorStatus } from '@riffet/plugin-api';
import { detectTailscale, resolveCliExecutable } from '@riffet/plugin-api/kit';
import { CLAUDE_CLI_VERSIONS } from './backends/claude/index.js';
import { codexFlavor, traexFlavor } from './backends/codex/flavors.js';
import { DSH_CLI_VERSIONS } from './backends/dsh/settings.js';
import { PI_CLI_VERSIONS } from './backends/pi/index.js';
import { cliCheck } from './backends/shared/cli-check.js';
import { parseVersion, versionAtLeast, type CliVersionRange } from './backends/shared/cli-version.js';
import { runProcess } from '../../../packages/plugin-api/src/kit/exec.js';
import { RESTORE_HINT, runIntegrityChecks, type IntegrityCheckId } from './storage/integrity.js';
import { isMuxSourceCheckout, muxOriginLabel, probeMux, type MachineMuxInfo } from './terminal/mux-bin.js';
import { isIndexSourceCheckout, probeIndex, type MachineIndexInfo } from './workspace/index-bin.js';
import { muxRequestOnce } from './terminal/mux-client.js';
import type { MuxStatus } from './terminal/mux-host.js';
import { listRiffetMuxDaemons } from './terminal/orphans.js';
import { inWsl, onWindowsDrive } from './wsl.js';
import { BUNDLED_NODE } from './version.js';
import { PluginRegistry } from './plugins/registry.js';
import type { SettingsService } from './settings/index.js';
import { formatCrashSummary, readCrashGuard, readRecentCrashes } from './crash-diagnostics.js';
import { readCompatSignals, type CompatSignalKind } from './compat-signals.js';
import { readSurfaceDriftSamples, summarizeSurfaceDriftSamples } from './surface-drift.js';

export type { DoctorCheck, DoctorStatus };

/** The CLIs the core still checks itself, in report order; an Agent from a plugin reports through `doctorChecks`. */
const BACKENDS: Record<string, { label: string; env?: string; command: string; install: string; versions: CliVersionRange }> = {
  codex: { label: 'Codex CLI', env: 'CODEX_CLI', command: 'codex', install: 'Install it with `npm i -g @openai/codex`, or set CODEX_CLI / the profile executable.', versions: codexFlavor.cliVersions },
  claude: { label: 'Claude Code', env: 'CLAUDE_CLI', command: 'claude', install: 'Install it with `npm i -g @anthropic-ai/claude-code`, or set CLAUDE_CLI / the profile executable.', versions: CLAUDE_CLI_VERSIONS },
  dsh: { label: 'DeepSeek Harness', command: 'dsh', install: `Install it with \`npm i -g @deepseek-ai/dsh@${DSH_CLI_VERSIONS.minimum}\`, or set the profile executable.`, versions: DSH_CLI_VERSIONS },
  traex: { label: 'TRAE CLI', env: 'TRAEX_CLI', command: 'traex', install: 'Install the TRAE CLI (`traex`), or set TRAEX_CLI / the profile executable.', versions: traexFlavor.cliVersions },
  pi: { label: 'pi', env: 'PI_CLI', command: 'pi', install: 'Install it with `npm i -g @earendil-works/pi-coding-agent`, or set PI_CLI / the profile executable.', versions: PI_CLI_VERSIONS },
};

/** The bundled CLI and the TypeScript source sit at different depths, so look upward for our own manifest. */
function packageManifest(): { dir: string; engines?: { node?: string }; private?: boolean } | undefined {
  let directory = dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 6; depth++) {
    const file = join(directory, 'package.json');
    if (existsSync(file)) {
      try {
        const manifest = JSON.parse(readFileSync(file, 'utf8')) as { name?: string; engines?: { node?: string }; private?: boolean };
        if (manifest.name === 'riffet') return { dir: directory, engines: manifest.engines, private: manifest.private };
      } catch { /* keep looking */ }
    }
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return undefined;
}

function globalManager(packageDir: string | undefined): 'npm' | 'pnpm' | 'bun' | 'yarn' {
  if (!packageDir) return 'npm';
  let real = packageDir;
  try { real = realpathSync(packageDir); } catch { /* keep the declared directory */ }
  const parts = real.split(sep);
  if (parts.includes('pnpm') || parts.some(part => part.startsWith('.pnpm'))) return 'pnpm';
  if (parts.includes('.bun')) return 'bun';
  if (parts.includes('.yarn') || parts.includes('yarn')) return 'yarn';
  return 'npm';
}

export function satisfiesMinimum(version: string, range: string): boolean | undefined {
  const minimum = /^\s*>=\s*(\d+\.\d+\.\d+)\s*$/.exec(range)?.[1];
  if (!minimum || !parseVersion(version)) return undefined;
  return versionAtLeast(version, minimum);
}

export function nodeUpgradeHint(minimum: string, executable = process.execPath, needsNpmReinstall = false): string {
  const major = /^(\d+)/.exec(minimum)?.[1] ?? '22';
  const reinstall = needsNpmReinstall ? ' && npm install -g riffet' : '';
  let resolved = executable;
  try { resolved = realpathSync(executable); } catch { /* keep the invoked path */ }
  const locations = `${executable}\n${resolved}`;
  const tail = ', or check `which -a node` if already installed';
  if (/[\\/]\.nvm[\\/]/.test(locations)) return `Run \`nvm install ${major} && nvm alias default ${major}${reinstall}\`${tail}`;
  if (/[\\/](?:\.fnm|fnm_multishells|fnm)[\\/]/.test(locations)) return `Run \`fnm install ${major} && fnm default ${major}${reinstall}\`${tail}`;
  if (/[\\/]\.?mise[\\/]/.test(locations)) return `Run \`mise use -g node@${major}${reinstall}\`${tail}`;
  if (/[\\/]\.?volta[\\/]/.test(locations)) return `Run \`volta install node@${major}${reinstall}\`${tail}`;
  if (/[\\/]\.asdf[\\/]/.test(locations)) return `Run \`asdf install nodejs latest:${major} && asdf set -u nodejs latest:${major}${reinstall}\`${tail}`;
  if (/[\\/]n[\\/]versions[\\/]node[\\/]/.test(locations)) return `Run \`n ${major}${reinstall}\`${tail}`;
  if (/[\\/](?:Cellar|opt)[\\/]node@/.test(locations)) return `Run \`brew install node\`${tail}`;
  if (/[\\/](?:opt[\\/]homebrew|linuxbrew|Cellar[\\/]node)[\\/]/.test(locations)) return `Run \`brew upgrade node\`${tail}`;
  return `Install Node.js ${minimum} or newer (\`nvm install ${major}\` / \`brew install node\`), or check \`which -a node\``;
}

/** Scans common version-manager locations for an already-installed Node that satisfies `range`. */
export function findCompatibleNode(range: string, currentExecutable = process.execPath): { path: string; version: string } | undefined {
  const home = homedir();
  const listVersionBins = (dir: string, suffix: string[]) => {
    try { return readdirSync(dir).sort().reverse().map(name => join(dir, name, ...suffix)); }
    catch { return []; }
  };
  const candidates = [
    ...listVersionBins(join(home, '.nvm', 'versions', 'node'), ['bin', 'node']),
    ...listVersionBins(join(home, '.fnm', 'node-versions'), ['installation', 'bin', 'node']),
    ...listVersionBins(join(home, '.local', 'share', 'fnm', 'node-versions'), ['installation', 'bin', 'node']),
    ...listVersionBins(join(home, '.local', 'share', 'mise', 'installs', 'node'), ['bin', 'node']),
    ...listVersionBins(join(home, '.volta', 'tools', 'image', 'node'), ['bin', 'node']),
    ...listVersionBins(join(home, '.asdf', 'installs', 'nodejs'), ['bin', 'node']),
    join(home, '.local', 'bin', 'node', 'bin', 'node'),
    '/opt/homebrew/bin/node',
    '/usr/local/bin/node',
  ];
  let currentReal = currentExecutable;
  try { currentReal = realpathSync(currentExecutable); } catch { /* ignore */ }
  const seen = new Set<string>([currentReal]);
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    let real = candidate;
    try { real = realpathSync(candidate); } catch { /* ignore */ }
    if (seen.has(real)) continue;
    seen.add(real);
    try {
      const version = execFileSync(candidate, ['-v'], { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (satisfiesMinimum(version, range) === true) return { path: candidate, version };
    } catch { /* ignore broken binary */ }
  }
  return undefined;
}

export function unsupportedNodeMessage(version = process.version, executable = process.execPath, rangeOverride?: string): { message: string; hint: string } | undefined {
  const manifest = packageManifest();
  const range = rangeOverride ?? manifest?.engines?.node ?? '>=22.21.0';
  if (satisfiesMinimum(version, range) !== false) return undefined;
  const minimum = range.replace(/^>=\s*/, '').trim();
  const needsNpmReinstall = Boolean(manifest && manifest.private !== true && globalManager(manifest.dir) === 'npm');
  const found = findCompatibleNode(range, executable);
  const foundNote = found ? `Found ${found.version} at ${found.path}. ` : '';
  return {
    message: `Riffet requires Node.js ${range.trim()}, but this is ${version} (${executable})`,
    hint: `${foundNote}${nodeUpgradeHint(minimum, executable, needsNpmReinstall)}`,
  };
}

function nodeCheck(): DoctorCheck {
  const manifest = packageManifest();
  const range = manifest?.engines?.node;
  const label = 'Node.js';
  if (!range) return { id: 'node', label, status: 'warn', detail: `${process.version}; package.json engines.node was not found` };
  const result = satisfiesMinimum(process.version, range);
  if (result === undefined) return { id: 'node', label, status: 'warn', detail: `${process.version}; cannot evaluate engines range “${range}”` };
  const minimum = range.replace(/^>=\s*/, '').trim();
  const needsNpmReinstall = manifest.private !== true && globalManager(manifest.dir) === 'npm';
  return result
    ? { id: 'node', label, status: 'ok', detail: `${process.version} (requires ${range})` }
    : { id: 'node', label, status: 'fail', detail: `${process.version} does not satisfy ${range}`, fix: nodeUpgradeHint(minimum, process.execPath, needsNpmReinstall) };
}

/** What `--version` printed; a CLI that fails or hangs only leaves its version unknown. */
async function readVersion(executable: string): Promise<string | undefined> {
  const result = await runProcess(executable, ['--version'], { cwd: process.cwd(), timeoutMs: 8_000, maxOutputBytes: 64 * 1024 });
  return result.code === 0 ? `${result.stdout}\n${result.stderr}` : undefined;
}

async function backendChecks(settings: SettingsService): Promise<Array<DoctorCheck & { installed: boolean }>> {
  return Promise.all(Object.entries(BACKENDS).map(async ([id, backend]) => {
    const commands = [(backend.env && process.env[backend.env]?.trim()) || backend.command];
    let note = '';
    try {
      for (const profile of settings.getNativeBackendProfiles(id as NativeBackendId).profiles) if (profile.executable?.trim()) commands.push(profile.executable.trim());
    } catch { note = '; saved profiles could not be read'; }
    return cliCheck({
      id, name: backend.label, commands, note, install: backend.install, versions: backend.versions, readVersion,
      blocked: where => inWsl() && onWindowsDrive(where)
        ? { detail: `${where} · on a Windows drive`, fix: 'Install and sign in to the Linux CLI inside this distribution, or set the profile executable.' }
        : undefined,
    });
  }));
}

export function portFree(host: string, port: number): Promise<NodeJS.ErrnoException | undefined> {
  return new Promise(resolve => {
    const server = createServer();
    server.once('error', error => resolve(error as NodeJS.ErrnoException));
    server.listen({ host, port, exclusive: true }, () => server.close(() => resolve(undefined)));
  });
}

async function portCheck(host: string, portText: string, daemon: { host: string; port: number } | undefined): Promise<DoctorCheck> {
  const port = Number(portText);
  const label = `Port ${host}:${portText}`;
  if (!Number.isInteger(port) || port < 0 || port > 65535) return { id: 'port', label, status: 'fail', detail: 'not a valid port', fix: 'Pass --port 0–65535.' };
  if (daemon && daemon.port === port) return { id: 'port', label, status: 'ok', detail: 'served by the running Riffet daemon' };
  const error = await portFree(host, port);
  if (!error) return { id: 'port', label, status: 'ok', detail: 'available' };
  if (error.code === 'EADDRINUSE') return { id: 'port', label, status: 'fail', detail: 'already in use by another process', fix: `Stop the other process (lsof -i :${port}) or start with --port <other>.` };
  if (error.code === 'EACCES') return { id: 'port', label, status: 'fail', detail: 'permission denied', fix: 'Use a port above 1024.' };
  if (error.code === 'EADDRNOTAVAIL') return { id: 'port', label, status: 'fail', detail: `${host} is not an address of this machine`, fix: 'Pass --host 127.0.0.1 or a local interface address.' };
  return { id: 'port', label, status: 'warn', detail: `could not be probed (${error.code ?? error.message})` };
}

async function stateDirCheck(stateDir: string): Promise<DoctorCheck> {
  const label = 'State directory';
  try {
    await access(stateDir, fsConstants.R_OK | fsConstants.W_OK | fsConstants.X_OK);
  } catch {
    return { id: 'state-dir', label, status: 'fail', detail: `${stateDir} is not readable and writable by this user`, fix: `chown -R "$USER" ${JSON.stringify(stateDir)} && chmod 700 ${JSON.stringify(stateDir)}` };
  }
  const exposed: string[] = [];
  if ((await stat(stateDir)).mode & 0o077) exposed.push(stateDir);
  for (const name of ['access-token', 'cookie-secret']) {
    try { if ((await stat(join(stateDir, name))).mode & 0o077) exposed.push(join(stateDir, name)); } catch { /* not created yet */ }
  }
  if (exposed.length) return { id: 'state-dir', label, status: 'warn', detail: `readable by other users: ${exposed.join(', ')}`, fix: `chmod 700 ${JSON.stringify(stateDir)} && chmod 600 ${JSON.stringify(stateDir)}/access-token ${JSON.stringify(stateDir)}/cookie-secret` };
  return { id: 'state-dir', label, status: 'ok', detail: `${stateDir} (private)` };
}

const STORAGE_CHECKS: Array<{ id: IntegrityCheckId; label: string; fix?: string }> = [
  { id: 'workbench', label: 'workbench.db', fix: RESTORE_HINT },
  { id: 'journal', label: 'journal.db', fix: RESTORE_HINT },
  { id: 'derived', label: 'derived.db', fix: 'It is rebuilt from journal.db at the next start.' },
  { id: 'blob-refs', label: 'Journal blobs', fix: RESTORE_HINT },
  { id: 'blob-orphans', label: 'Unreferenced blobs', fix: 'They are removed by the periodic cleanup.' },
  { id: 'journal-sessions', label: 'Conversation logs', fix: 'They are removed by the periodic cleanup.' },
  { id: 'derived-watermark', label: 'Timeline positions', fix: 'derived.db is rebuilt from journal.db when it is deleted while Riffet is stopped.' },
];

/** Reads the databases through read-only connections in a worker; a running server is not disturbed. */
async function storageChecks(stateDir: string): Promise<DoctorCheck[]> {
  if (!existsSync(join(stateDir, 'workbench.db'))) return [];
  const results = await runIntegrityChecks(stateDir, STORAGE_CHECKS.map(check => check.id));
  return STORAGE_CHECKS.map(({ id, label, fix }) => {
    const result = results.find(entry => entry.id === id);
    if (!result) return { id: `storage:${id}`, label, status: 'warn' as const, detail: 'could not be checked' };
    return { id: `storage:${id}`, label, status: result.status, detail: `${result.detail} (${(result.ms / 1000).toFixed(1)}s)`, ...(result.status === 'ok' || !fix ? {} : { fix }) };
  });
}

/** MachineReport extended with riffet-mux host diagnostics while keeping legacy fields intact. */
export type DoctorMachineReport = MachineReport & {
  mux?: boolean;
  muxInfo?: MachineMuxInfo;
};

export async function machineReport(): Promise<DoctorMachineReport> {
  const cwd = process.cwd();
  const [muxInfo, tailscale] = await Promise.all([
    probeMux({ fresh: true, cwd }),
    detectTailscale(cwd),
  ]);
  const minVersion = packageManifest()?.engines?.node?.replace(/^>=\s*/, '').trim();
  const muxOk = muxInfo.status === 'ok';
  const warnings: string[] = [];
  if (!muxOk) {
    warnings.push(muxInfo.reason ?? (muxInfo.status === 'unsupported' ? 'riffet-mux is not supported on this platform.' : 'riffet-mux was not found or could not be started.'));
  }
  return {
    mux: muxOk,
    muxInfo,
    tmux: false,
    node: { version: process.version, ...(minVersion ? { minVersion } : {}), ...(BUNDLED_NODE ? { bundled: true } : {}) },
    tailscale,
    warnings,
    checkedAt: new Date().toISOString(),
  };
}

/** Terminal-host check for the Runtime section (`riffet-mux`). */
export function runtimeTerminalChecks(input: {
  machine: DoctorMachineReport;
  sourceCheckout?: boolean;
}): DoctorCheck[] {
  const muxInfo = input.machine.muxInfo;
  const muxOk = muxInfo ? muxInfo.status === 'ok' : Boolean(input.machine.mux);
  const sourceCheckout = input.sourceCheckout ?? isMuxSourceCheckout();
  const missingMuxFix = sourceCheckout
    ? 'Run `pnpm build:mux` to build or download riffet-mux, or set RIFFET_MUX.'
    : 'Reinstall Riffet with bundled riffet-mux binaries, or set RIFFET_MUX.';

  if (muxOk) {
    const origin = muxOriginLabel(muxInfo);
    const muxDetail = [muxInfo?.version ?? 'available', origin].filter(Boolean).join(' · ');
    if (muxInfo?.stale) {
      return [{
        id: 'mux',
        label: 'riffet-mux',
        status: 'warn',
        detail: `${muxDetail} (stale: crates/riffet-mux/ changed since this binary was built)`,
        fix: 'Run `pnpm build:mux` to rebuild riffet-mux from the updated source.',
      }];
    }
    return [{ id: 'mux', label: 'riffet-mux', status: 'ok', detail: muxDetail }];
  }

  const reason = muxInfo?.reason ?? (muxInfo?.status === 'unsupported' ? 'not supported on this platform' : 'not found');
  return [{ id: 'mux', label: 'riffet-mux', status: 'fail', detail: reason, fix: missingMuxFix }];
}

/** Workspace index binary check for the Runtime section (`riffet-index`). */
export function runtimeIndexCheck(input: { info: MachineIndexInfo; sourceCheckout?: boolean }): DoctorCheck {
  const { info } = input;
  const sourceCheckout = input.sourceCheckout ?? isIndexSourceCheckout();
  if (info.status === 'ok') {
    const detail = [info.version ?? 'available', info.origin].filter(Boolean).join(' · ');
    if (info.stale) {
      return {
        id: 'riffet-index',
        label: 'riffet-index',
        status: 'warn',
        detail: `${detail} (stale: crates/riffet-index/ changed since this binary was built)`,
        fix: 'Run `pnpm build:index` to rebuild riffet-index from the updated source.',
      };
    }
    return { id: 'riffet-index', label: 'riffet-index', status: 'ok', detail };
  }
  const detail = info.status === 'unsupported'
    ? 'not supported on this platform (legacy fallback active)'
    : info.path
      ? `${info.reason ?? `failed to run ${info.path}`} (legacy fallback active)`
      : 'not installed (legacy fallback active)';
  return {
    id: 'riffet-index',
    label: 'riffet-index',
    status: 'warn',
    detail,
    fix: sourceCheckout
      ? 'Run `pnpm build:index` to build riffet-index, or set RIFFET_INDEX.'
      : 'Reinstall Riffet with bundled riffet-index binaries, or set RIFFET_INDEX.',
  };
}

export interface InspectedMuxDaemon {
  pid: number;
  terminalId?: string;
  rssBytes: number;
  buildHash?: string;
  vtMemoryUsageBytes?: number;
  statusAnswered: boolean;
}

function formatRssMiB(bytes: number): string {
  const mib = bytes / (1024 * 1024);
  if (mib >= 10 || mib === 0 || Number.isInteger(mib)) return `${Math.round(mib)} MiB`;
  return `${mib.toFixed(1)} MiB`;
}

function canonicalPath(path: string): string {
  try { return realpathSync(path); } catch { return resolve(path); }
}

/** Classifies running `riffet-mux` daemons for one state directory by RSS ceilings and build hash drift. */
export function evaluateMuxDaemonsCheck(
  daemons: readonly InspectedMuxDaemon[],
  expectedBuildHash?: string,
): DoctorCheck | undefined {
  if (!daemons.length) return undefined;
  const expected = expectedBuildHash?.trim().toLowerCase() || undefined;
  const totalRssBytes = daemons.reduce((sum, daemon) => sum + daemon.rssBytes, 0);
  const critical = daemons.filter(daemon => daemon.rssBytes >= TERMINAL_BUDGET.muxRssCriticalBytes);
  const warning = daemons.filter(
    daemon => daemon.rssBytes >= TERMINAL_BUDGET.muxRssWarnBytes && daemon.rssBytes < TERMINAL_BUDGET.muxRssCriticalBytes,
  );
  const stale = expected
    ? daemons.filter(daemon => daemon.statusAnswered && daemon.buildHash?.toLowerCase() !== expected)
    : [];

  const status: DoctorStatus = critical.length > 0 ? 'fail' : (warning.length > 0 || stale.length > 0) ? 'warn' : 'ok';
  const parts = [`${daemons.length} running`, `total ${formatRssMiB(totalRssBytes)} RSS`];
  if (critical.length > 0) {
    parts.push(`${critical.length} critical (${critical.map(d => `pid ${d.pid} ${formatRssMiB(d.rssBytes)}`).join(', ')})`);
  }
  if (warning.length > 0) {
    parts.push(`${warning.length} high RSS (${warning.map(d => `pid ${d.pid} ${formatRssMiB(d.rssBytes)}`).join(', ')})`);
  }
  if (stale.length > 0) {
    parts.push(`${stale.length} on an older binary (${stale.map(d => `pid ${d.pid}`).join(', ')})`);
  }

  let fix: string | undefined;
  if (critical.length > 0 || warning.length > 0) {
    fix = stale.length > 0
      ? 'Close or recreate high-RSS/older-binary terminals, or stop idle sessions so they restart on a fresh current riffet-mux binary.'
      : 'Close or recreate the high-RSS terminal(s), or stop idle sessions so they restart on a fresh riffet-mux daemon.';
  } else if (stale.length > 0) {
    fix = 'Persistent terminals keep their existing riffet-mux binary across server restarts; close or recreate those terminals to switch to the current binary.';
  }

  return {
    id: 'mux:daemons',
    label: 'riffet-mux daemons',
    status,
    detail: parts.join(' · '),
    ...(fix ? { fix } : {}),
  };
}

/** Inspects live `riffet-mux` daemons belonging to `stateDir` for RSS anomalies and binary build-hash drift. */
export async function muxDaemonsCheck(
  stateDir: string,
  machine: DoctorMachineReport,
  sample?: ProcessSnapshot,
): Promise<DoctorCheck[]> {
  const table = sample ?? await snapshot();
  if (!table) return [];
  const daemons = await listRiffetMuxDaemons(table);
  const targetStateDir = canonicalPath(stateDir);
  const matching = daemons.filter(daemon => canonicalPath(daemon.stateDir ?? dirname(daemon.socket)) === targetStateDir);
  if (!matching.length) return [];

  const inspected = await Promise.all(matching.map(async (daemon): Promise<InspectedMuxDaemon> => {
    const rssBytes = table.rows.get(daemon.pid)?.rssBytes ?? 0;
    const status = await muxRequestOnce<MuxStatus>(daemon.socket, 'status', {}, 1_000).catch(() => undefined);
    const buildHash = typeof status?.buildHash === 'string' && status.buildHash.trim()
      ? status.buildHash.trim().toLowerCase()
      : undefined;
    const vtMemoryUsageBytes = typeof status?.memoryUsageBytes === 'number' && Number.isFinite(status.memoryUsageBytes)
      ? status.memoryUsageBytes
      : undefined;
    return {
      pid: daemon.pid,
      ...(daemon.terminalId ? { terminalId: daemon.terminalId } : {}),
      rssBytes,
      ...(buildHash ? { buildHash } : {}),
      ...(vtMemoryUsageBytes !== undefined ? { vtMemoryUsageBytes } : {}),
      statusAnswered: status !== undefined,
    };
  }));

  const expectedBuildHash = machine.muxInfo?.status === 'ok' ? machine.muxInfo.buildHash : undefined;
  const check = evaluateMuxDaemonsCheck(inspected, expectedBuildHash);
  return check ? [check] : [];
}

export interface InspectedTaskHost {
  pid: number;
  taskId?: string;
  rssBytes: number;
  treeMode: boolean;
}

/** Summarizes running `riffet-task` hosts for one state directory. */
export function evaluateTaskHostsCheck(hosts: readonly InspectedTaskHost[]): DoctorCheck | undefined {
  if (!hosts.length) return undefined;
  const totalRssBytes = hosts.reduce((sum, host) => sum + host.rssBytes, 0);
  const treeScoped = hosts.filter(host => host.treeMode).length;
  const parts = [`${hosts.length} running`, `total ${formatRssMiB(totalRssBytes)} RSS`];
  if (treeScoped > 0) parts.push(`${treeScoped} tree-scoped`);
  return {
    id: 'process:task-hosts',
    label: 'riffet-task hosts',
    status: 'ok',
    detail: parts.join(' · '),
  };
}

/** Inspects live `riffet-task` hosts belonging to `stateDir`. */
export async function taskHostsCheck(stateDir: string, sample?: ProcessSnapshot): Promise<DoctorCheck[]> {
  const table = sample ?? await snapshot();
  if (!table) return [];
  const hosts = await listRiffetTaskHosts(table);
  const targetStateDir = canonicalPath(stateDir);
  const matching = hosts.filter(host => canonicalPath(host.stateDir) === targetStateDir);
  if (!matching.length) return [];
  const check = evaluateTaskHostsCheck(matching.map(host => ({
    pid: host.pid,
    taskId: host.taskId,
    rssBytes: host.rssBytes,
    treeMode: host.treeMode,
  })));
  return check ? [check] : [];
}

/** Process observation and task-host check for the Runtime section, including source-checkout staleness. */
export function runtimeProcessCheck(input: {
  processReady: boolean;
  info?: ProcessBinaryInfo;
  taskHostBuildHash?: string;
  platform?: NodeJS.Platform;
}): DoctorCheck {
  const info = input.info ?? processBinaryInfo();
  const platform = input.platform ?? process.platform;
  const parts = [
    input.processReady ? 'native queries available' : 'native queries unavailable',
    info.taskHostInstalled ? 'task host installed' : 'task host missing',
    info.canTerminate
      ? (platform === 'darwin' ? 'audit token control' : 'pidfd control')
      : 'host control only',
  ];
  if (info.origin) parts.push(info.origin);
  if (!input.processReady || !info.taskHostInstalled) {
    return {
      id: 'riffet-process',
      label: 'riffet-process',
      status: 'warn',
      detail: parts.join(', '),
      fix: 'Reinstall Riffet or run pnpm build:process in a source checkout.',
    };
  }
  if (info.stale) {
    return {
      id: 'riffet-process',
      label: 'riffet-process',
      status: 'warn',
      detail: `${parts.join(', ')} (stale: crates/riffet-process/ changed since this binary was built)`,
      fix: 'Run pnpm build:process to rebuild riffet-process from the updated source.',
    };
  }
  const addonHash = info.buildHash?.trim().toLowerCase() || undefined;
  const hostHash = input.taskHostBuildHash?.trim().toLowerCase() || undefined;
  if (addonHash && hostHash && addonHash !== hostHash) {
    return {
      id: 'riffet-process',
      label: 'riffet-process',
      status: 'warn',
      detail: `${parts.join(', ')} (addon and task host build hash mismatch: ${addonHash.slice(0, 12)} vs ${hostHash.slice(0, 12)})`,
      fix: 'Reinstall Riffet or run pnpm build:process so the native addon and riffet-task are built from the same source.',
    };
  }
  return {
    id: 'riffet-process',
    label: 'riffet-process',
    status: 'ok',
    detail: parts.join(', '),
  };
}

/** Native prose engine addon check for the Runtime section (`riffet-prose`), including staleness and build hash. */
export function runtimeProseCheck(input?: {
  info?: ProseBinaryInfo;
}): DoctorCheck {
  const info = input?.info ?? proseBinaryInfo();
  const buildHash = info.buildHash?.trim().toLowerCase() || undefined;
  const metaHash = info.metaSourceHash?.trim().toLowerCase() || undefined;
  const parts = [
    info.nativeAvailable
      ? 'native addon available'
      : info.addonInstalled
        ? 'native addon failed to load'
        : 'native addon missing',
  ];
  if (buildHash) parts.push(`build ${buildHash.slice(0, 12)}`);
  if (info.origin) parts.push(info.origin);

  if (!info.nativeAvailable) {
    return {
      id: 'riffet-prose',
      label: 'riffet-prose',
      status: 'warn',
      detail: parts.join(', '),
      fix: 'Reinstall Riffet or run `node scripts/build-prose.mjs` in a source checkout.',
    };
  }
  if (info.stale) {
    return {
      id: 'riffet-prose',
      label: 'riffet-prose',
      status: 'warn',
      detail: `${parts.join(', ')} (stale: crates/riffet-prose/ changed since this binary was built)`,
      fix: 'Run `node scripts/build-prose.mjs` to rebuild riffet-prose from the updated source.',
    };
  }
  if (buildHash && metaHash && buildHash !== metaHash) {
    return {
      id: 'riffet-prose',
      label: 'riffet-prose',
      status: 'warn',
      detail: `${parts.join(', ')} (build hash mismatch: addon ${buildHash.slice(0, 12)} vs meta ${metaHash.slice(0, 12)})`,
      fix: 'Reinstall Riffet or run `node scripts/build-prose.mjs --force` to rebuild riffet-prose cleanly.',
    };
  }
  return {
    id: 'riffet-prose',
    label: 'riffet-prose',
    status: 'ok',
    detail: parts.join(', '),
  };
}

function wslChecks(): DoctorCheck[] {
  if (!inWsl()) return [];
  const distro = process.env.WSL_DISTRO_NAME || 'Linux';
  // The browser launcher and npm update run bare commands, without Agent install-directory fallbacks.
  const checks: DoctorCheck[] = [resolveCliExecutable({ command: 'rundll32.exe' }).source === 'path'
    ? { id: 'wsl', label: 'WSL', status: 'ok', detail: distro }
    : { id: 'wsl', label: 'WSL', status: 'warn', detail: `${distro} · Windows browser launcher not found`,
        fix: 'Run `riffet start` and open the address printed by `riffet url` in Windows.' }];
  const npm = resolveCliExecutable({ command: 'npm' });
  if (npm.source === 'path' && onWindowsDrive(npm.executable)) {
    checks.push({ id: 'wsl:npm', label: 'npm', status: 'warn', detail: `${npm.executable} · on a Windows drive`,
      fix: 'Use Linux Node.js and npm in this distribution before running `riffet update`.' });
  }
  return checks;
}

export interface DoctorSection { title: 'Runtime' | 'Agents' | 'Server' | 'Storage' | 'Plugins'; checks: DoctorCheck[] }

/**
 * The rows of every enabled integration, grouped. An Agent that a plugin provides (Cursor) reports with the
 * Agents, where the core's own CLIs are listed; any other plugin's rows come last.
 */
export async function doctorChecks(input: { stateDir: string; host: string; port: string; settings: SettingsService; machine: DoctorMachineReport; daemon?: { host: string; port: number } }): Promise<DoctorSection[]> {
  const { agents, others } = await pluginChecks(input.stateDir, input.settings);
  const core = await backendChecks(input.settings);
  const processInfo = processBinaryInfo();
  const processReady = processInfo.nativeAvailable && (await probe(process.pid)).kind === 'found';
  const taskHostVersion = processInfo.taskHostInstalled ? probeTaskHostVersion() : undefined;
  const processCheck = runtimeProcessCheck({
    processReady,
    info: processInfo,
    ...(taskHostVersion?.buildHash ? { taskHostBuildHash: taskHostVersion.buildHash } : {}),
  });
  const proseCheck = runtimeProseCheck();
  const terminalChecks = runtimeTerminalChecks({
    machine: input.machine,
  });
  const changesCheck: DoctorCheck = { id: 'riffet-changes', label: 'riffet-changes', status: 'warn', detail: 'Native file history unavailable' };
  const bin = changesExecutable();
  if (bin) {
    try {
      const info = JSON.parse(execFileSync(bin, ['version'], { encoding: 'utf8', timeout: 3000 }));
      if (info.service === changesCheck.id && info.protocolVersion === 1 && supportedChangesFormat(info.formatVersion)) {
        changesCheck.status = 'ok';
        changesCheck.detail = info.version;
      }
    } catch { changesCheck.detail = 'Failed to probe native file history'; }
  }
  const indexCheck = runtimeIndexCheck({ info: await probeIndex({ fresh: true }) });
  const processTable = await snapshot();
  const [daemonChecks, taskHostChecks] = processTable
    ? await Promise.all([
        muxDaemonsCheck(input.stateDir, input.machine, processTable),
        taskHostsCheck(input.stateDir, processTable),
      ])
    : [[], []];
  const installed = [...agents, ...core, ...others].some(check => check.installed);
  const strip = (checks: DoctorCheck[]) => checks.map(({ installed: _installed, requiresTmux: _requiresTmux, ...check }) => check);
  return [
    { title: 'Runtime' as const, checks: [nodeCheck(), ...wslChecks(), processCheck, ...taskHostChecks, proseCheck, indexCheck, changesCheck, ...terminalChecks, ...daemonChecks] },
    { title: 'Agents' as const, checks: strip([
      ...agents, ...core, ...compatSignalChecks(input.stateDir),
      ...installed ? [] : [{ id: 'backend:any', label: 'Agent CLIs', status: 'fail' as const, detail: 'none of the supported agent CLIs could be found', fix: inWsl() ? 'Install and sign in to an Agent CLI inside this WSL distribution.' : 'Install and sign in to at least one of the CLIs above.' }],
    ]) },
    { title: 'Server' as const, checks: [await portCheck(input.host, input.port, input.daemon), await stateDirCheck(input.stateDir), crashHistoryCheck(input.stateDir)] },
    { title: 'Storage' as const, checks: await storageChecks(input.stateDir) },
    { title: 'Plugins' as const, checks: strip(others) },
  ].filter(section => section.checks.length);
}

/** The registry only evaluates here, so whatever a plugin opened is released before the command ends. */
async function pluginChecks(stateDir: string, settings: SettingsService): Promise<{ agents: DoctorCheck[]; others: DoctorCheck[] }> {
  const plugins = new PluginRegistry({ stateDir, savedModelSources: () => settings.savedModelSources(), agentProfiles: backendId => settings.agentProfiles(backendId) });
  try {
    const checks = await plugins.doctorChecks();
    const owners = [...new Set(plugins.declaredAgentBackends().filter(declared => declared.enabled).map(declared => `integration:${declared.owner}:`))];
    const isAgent = (check: DoctorCheck) => owners.some(prefix => check.id.startsWith(prefix));
    return { agents: checks.filter(isAgent), others: checks.filter(check => !isAgent(check)) };
  } finally { await plugins.close(); }
}
const SIGNAL_NOUNS: Partial<Record<CompatSignalKind, [string, string]>> = {
  'screen-drift': ['screen read that disagreed with the transcript', 'screen reads that disagreed with the transcript'],
  'conservative-hold': ['action left to the terminal', 'actions left to the terminal'],
  'delivery-uncertain': ['message whose delivery could not be confirmed', 'messages whose delivery could not be confirmed'],
  'surface-unknown': ['operation blocked by an unknown terminal surface', 'operations blocked by an unknown terminal surface'],
  'reconfigure-blocked': ['blocked settings change', 'blocked settings changes'],
  'receipt-orphan': ['unmatched input receipt', 'unmatched input receipts'],
};

/** Signs, counted by the server (`compat-signals.ts`), that a CLI version behaves differently from the one Riffet was verified on. */
export function compatSignalChecks(stateDir: string): DoctorCheck[] {
  const byBackend = new Map<string, Map<string | undefined, Map<CompatSignalKind, number>>>();
  for (const row of readCompatSignals(stateDir)) {
    if (!SIGNAL_NOUNS[row.kind]) continue;
    const versions = byBackend.get(row.backendId) ?? new Map();
    const counts = versions.get(row.cliVersion) ?? new Map();
    counts.set(row.kind, (counts.get(row.kind) ?? 0) + row.count);
    versions.set(row.cliVersion, counts);
    byBackend.set(row.backendId, versions);
  }
  const checks: DoctorCheck[] = [...byBackend].map(([backendId, versions]) => {
    const parts = [...versions].map(([version, counts]) => {
      const summary = [...counts].map(([kind, count]) => `${count} ${SIGNAL_NOUNS[kind]![count === 1 ? 0 : 1]}`).join(', ');
      return `${summary} on ${version ?? 'an unknown CLI version'}`;
    });
    return {
      id: `compat:${backendId}`,
      label: `${BACKENDS[backendId]?.label ?? backendId} compatibility`,
      status: 'warn' as const,
      detail: `Last ${SERVER_BUDGET.compatSignalDays} days. ${parts.join('. ')}`,
      fix: 'Update Riffet, or install the CLI version it was verified on (shown in the row above).',
    };
  });
  const ids = readSurfaceDriftSamples(stateDir).map(({ sample }) => sample.id.slice(0, 12));
  const groups = summarizeSurfaceDriftSamples(stateDir);
  const noun = ids.length === 1 ? 'sample' : 'samples';
  const summary = groups.map(group => {
    const tag = [group.reason, group.stage].filter(Boolean).join('/') || 'unknown';
    return `${group.backendId}${group.cliVersion ? ` ${group.cliVersion}` : ''} ${tag} ×${group.count}`;
  }).join(', ');
  checks.push({
    id: 'surface-drift',
    label: 'Terminal surface drift',
    status: ids.length ? 'warn' : 'ok',
    detail: `${ids.length} local structural ${noun} in the last ${SERVER_BUDGET.compatSignalDays} days${ids.length ? ` (${ids.join(', ')}) — ${summary}` : ''}`,
  });
  return checks;
}

/** Recent uncaught server crashes (`diagnostics/crash-*.json`) so silent exits show up in `riffet doctor`. */
function crashHistoryCheck(stateDir: string): DoctorCheck {
  const crashes = readRecentCrashes(stateDir);
  const guard = readCrashGuard(stateDir);
  if (!crashes.length) return { id: 'server-crashes', label: 'Crash history', status: 'ok', detail: 'no server crashes in the last 24h' };
  const latest = crashes[0]!;
  const guardNote = guard && Date.now() - Date.parse(guard.at) <= SERVER_BUDGET.recentCrashWindowMs
    ? guard.action === 'disabled-plugin' && guard.pluginId
      ? `; auto-disabled plugin ${guard.pluginId}`
      : '; auto-enabled plugin recovery mode'
    : '';
  return {
    id: 'server-crashes',
    label: 'Crash history',
    status: 'warn',
    detail: `${crashes.length} server crash${crashes.length === 1 ? '' : 'es'} in the last 24h; latest ${formatCrashSummary(latest)} (${latest.at})${guardNote}`,
    fix: latest.file ? `Inspect ${latest.file} and \`riffet logs\`.` : 'Run `riffet logs` to inspect the crash stack.',
  };
}

