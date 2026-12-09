import { existsSync, readFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { MachineTmuxInfo, RuntimePrerequisite } from '../../../../packages/contracts/src/index.js';
import { TMUX_MIN_VERSION, tmuxTooOld } from '../../../../packages/plugin-api/src/kit/machine.js';
import { BUNDLED_TMUX } from '../version.js';

const execFileAsync = promisify(execFile);

/** Cache a passing probe briefly so catalog reads share one check; failures re-probe on demand. */
const PROBE_FRESH_MS = 10_000;
let cachedProbe: { at: number; info: MachineTmuxInfo } | undefined;
let inFlightProbe: Promise<MachineTmuxInfo> | undefined;

/**
 * Executable used for Riffet's private tmux server.
 *
 * Precedence: explicit `RIFFET_TMUX` override -> macOS App's bundled private binary -> `tmux` on PATH.
 * The bundled path is never added to PATH, so user shells and agents keep their own environment.
 */
export function tmuxExecutable(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.RIFFET_TMUX?.trim();
  if (explicit) return explicit;
  if (BUNDLED_TMUX && existsSync(BUNDLED_TMUX)) return BUNDLED_TMUX;
  return 'tmux';
}

export function isBundledTmuxActive(env: NodeJS.ProcessEnv = process.env): boolean {
  return !env.RIFFET_TMUX?.trim() && Boolean(BUNDLED_TMUX && existsSync(BUNDLED_TMUX));
}

/** Extracts the version token (e.g. `3.6b`, `3.0a`, `next-3.7`) from `tmux -V` output. */
export function parseTmuxVersion(output: string): string | undefined {
  const line = output.split(/\r?\n/, 1)[0]?.trim();
  if (!line) return undefined;
  return line.replace(/^tmux\s+/i, '').trim() || undefined;
}

/** Best-effort single-line install/upgrade command for this host's platform and package manager. */
export function tmuxInstallCommand(platform: NodeJS.Platform = process.platform, osRelease?: string): string {
  if (platform === 'darwin') return 'brew install tmux';
  if (platform !== 'linux') return 'Install tmux 3.2 or newer';
  let release = osRelease;
  if (release === undefined) {
    try { release = readFileSync('/etc/os-release', 'utf8'); } catch { release = ''; }
  }
  const text = release.toLowerCase();
  if (/(?:^|\n)id(?:_like)?=.*(?:fedora|rhel|centos|rocky|alma)/.test(text)) return 'sudo dnf install tmux';
  if (/(?:^|\n)id(?:_like)?=.*(?:arch|manjaro|endeavour)/.test(text)) return 'sudo pacman -S tmux';
  if (/(?:^|\n)id(?:_like)?=.*alpine/.test(text)) return 'sudo apk add tmux';
  if (/(?:^|\n)id(?:_like)?=.*(?:suse|opensuse)/.test(text)) return 'sudo zypper install tmux';
  return 'sudo apt install tmux';
}

export function invalidateTmuxProbe(): void {
  cachedProbe = undefined;
}

export function tmuxPrerequisiteFrom(info: MachineTmuxInfo): RuntimePrerequisite | undefined {
  if (info.status === 'ok') return undefined;
  return {
    kind: 'tmux',
    status: info.status,
    ...(info.version ? { version: info.version } : {}),
    minVersion: info.minVersion,
    installCommand: info.installCommand ?? tmuxInstallCommand(),
  };
}

async function runTmuxProbe(cwd: string): Promise<MachineTmuxInfo> {
  const executable = tmuxExecutable();
  const bundled = isBundledTmuxActive();
  try {
    const { stdout } = await execFileAsync(executable, ['-V'], { cwd, timeout: 3_000, maxBuffer: 16 * 1024, encoding: 'utf8' });
    const raw = stdout.trim();
    const version = parseTmuxVersion(raw);
    if (tmuxTooOld(raw)) {
      return {
        status: 'too_old',
        ...(version ? { version } : {}),
        minVersion: TMUX_MIN_VERSION,
        ...(bundled ? { bundled: true } : {}),
        installCommand: tmuxInstallCommand(),
      };
    }
    return {
      status: 'ok',
      ...(version ? { version } : {}),
      minVersion: TMUX_MIN_VERSION,
      ...(bundled ? { bundled: true } : {}),
    };
  } catch {
    return {
      status: 'missing',
      minVersion: TMUX_MIN_VERSION,
      installCommand: tmuxInstallCommand(),
    };
  }
}

export async function probeTmux(options: { fresh?: boolean; cwd?: string } = {}): Promise<MachineTmuxInfo> {
  if (options.fresh) invalidateTmuxProbe();
  if (!options.fresh && cachedProbe && Date.now() - cachedProbe.at < PROBE_FRESH_MS) return cachedProbe.info;
  if (!options.fresh && inFlightProbe) return inFlightProbe;
  const pending = runTmuxProbe(options.cwd ?? process.cwd()).then(info => {
    cachedProbe = { at: Date.now(), info };
    return info;
  }).finally(() => {
    if (inFlightProbe === pending) inFlightProbe = undefined;
  });
  inFlightProbe = pending;
  return pending;
}
