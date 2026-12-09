import { accessSync, constants, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TerminalHostKind } from '../../../../packages/contracts/src/index.js';
import { exec } from '../exec.js';
import * as versionModule from '../version.js';

export interface MachineMuxInfo {
  status: 'ok' | 'missing' | 'unsupported';
  version?: string;
  bundled?: boolean;
  path?: string;
  reason?: string;
}

const PROBE_TTL_MS = 10_000;
const PROBE_TIMEOUT_MS = 5_000;

let cachedProbe: { at: number; bin: string | undefined; info: MachineMuxInfo } | undefined;

function isExecutableFile(candidate: string | undefined): candidate is string {
  if (!candidate || !existsSync(candidate)) return false;
  try {
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function bundledMuxCandidate(env: NodeJS.ProcessEnv): string | undefined {
  const fromEnv = env.RIFFET_BUNDLED_MUX?.trim();
  if (fromEnv) return fromEnv;
  const fromVersion = (versionModule as { BUNDLED_MUX?: string }).BUNDLED_MUX?.trim();
  if (fromVersion) return fromVersion;
  return undefined;
}

function packageRoots(): string[] {
  const roots: string[] = [];
  if (versionModule.SOURCE_ROOT) roots.push(versionModule.SOURCE_ROOT);
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    // Bundled dist/cli.js lives 1 level below package root; source apps/server/src/terminal/ lives 4 levels below.
    for (const rel of ['..', '../..', '../../../..']) {
      const candidate = resolve(here, rel);
      if (!roots.includes(candidate)) roots.push(candidate);
    }
  } catch { /* ignore */ }
  return roots;
}

function packagedMuxBinaries(): string[] {
  const platformName = `riffet-mux-${process.platform}-${process.arch}`;
  const out: string[] = [];
  for (const root of packageRoots()) {
    out.push(join(root, 'bin', 'mux', platformName));
    out.push(join(root, 'bin', platformName));
    out.push(join(root, 'bin', 'riffet-mux'));
  }
  return out;
}

function packagedMuxCandidates(): string[] {
  const out = packagedMuxBinaries();
  for (const root of packageRoots()) {
    out.push(join(root, 'crates', 'riffet-mux', 'target', 'release', 'riffet-mux'));
  }
  return out;
}

/**
 * Resolves the `riffet-mux` binary to launch.
 * Lookup order:
 *   1. `env.RIFFET_MUX`
 *   2. Bundled binary (`env.RIFFET_BUNDLED_MUX` or `version.ts#BUNDLED_MUX`)
 *   3. Install/repo `bin/mux/riffet-mux-<platform>-<arch>` (or `bin/riffet-mux-<platform>-<arch>`)
 *   4. Local release build `crates/riffet-mux/target/release/riffet-mux`
 */
export function muxExecutable(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const override = env.RIFFET_MUX?.trim();
  if (override) return isExecutableFile(override) ? override : undefined;

  const bundled = bundledMuxCandidate(env);
  if (isExecutableFile(bundled)) return bundled;

  for (const candidate of packagedMuxCandidates()) {
    if (isExecutableFile(candidate)) return candidate;
  }
  return undefined;
}

/** True when the resolved `riffet-mux` executable is the bundled binary (not overridden by `RIFFET_MUX`). */
export function isBundledMuxActive(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.RIFFET_MUX?.trim()) return false;
  const bundled = bundledMuxCandidate(env);
  if (isExecutableFile(bundled)) return true;
  return packagedMuxBinaries().some(isExecutableFile);
}

/** Clear the cached `probeMux` result. */
export function invalidateMuxProbe(): void {
  cachedProbe = undefined;
}

function parseMuxVersion(output: string): string | undefined {
  const line = output.split(/\r?\n/).map(item => item.trim()).find(Boolean);
  if (!line) return undefined;
  const match = line.match(/(?:riffet-mux\s+)?v?(\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?)/i);
  return match?.[1] ?? line;
}

/** Probe the local `riffet-mux` binary by executing `<bin> version`, cached for 10 seconds. */
export async function probeMux(options?: { fresh?: boolean; cwd?: string }): Promise<MachineMuxInfo> {
  const bin = muxExecutable();
  const bundled = isBundledMuxActive();
  const now = Date.now();
  if (!options?.fresh && cachedProbe && cachedProbe.bin === bin && now - cachedProbe.at < PROBE_TTL_MS) {
    return cachedProbe.info;
  }
  if (!bin) {
    const info: MachineMuxInfo = {
      status: 'missing',
      reason: process.env.RIFFET_MUX?.trim()
        ? `RIFFET_MUX is not an executable file: ${process.env.RIFFET_MUX.trim()}`
        : 'riffet-mux binary is not installed',
    };
    cachedProbe = { at: now, bin, info };
    return info;
  }
  try {
    const { stdout, stderr } = await exec(bin, ['version'], {
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: 16 * 1024,
    });
    const version = parseMuxVersion(stdout || stderr);
    const info: MachineMuxInfo = {
      status: 'ok',
      ...(version ? { version } : {}),
      bundled,
      path: bin,
    };
    cachedProbe = { at: now, bin, info };
    return info;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const info: MachineMuxInfo = {
      status: 'unsupported',
      bundled,
      path: bin,
      reason: message,
    };
    cachedProbe = { at: now, bin, info };
    return info;
  }
}

/**
 * Selects which terminal host to use for newly created terminals.
 * Honors `RIFFET_TERMINAL_BACKEND` (`tmux` | `mux`), otherwise prefers `mux` when a runnable
 * `riffet-mux` binary is available and falls back to `tmux`.
 */
export function preferredTerminalHost(env: NodeJS.ProcessEnv = process.env): TerminalHostKind {
  const configured = env.RIFFET_TERMINAL_BACKEND?.trim().toLowerCase();
  if (configured === 'tmux') return 'tmux';
  if (configured === 'mux') return 'mux';
  return muxExecutable(env) ? 'mux' : 'tmux';
}
