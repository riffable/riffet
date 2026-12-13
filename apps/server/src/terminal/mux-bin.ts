import { createHash } from 'node:crypto';
import { accessSync, constants, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TerminalHostKind } from '../../../../packages/contracts/src/index.js';
import { exec } from '../exec.js';
import * as versionModule from '../version.js';

export type MuxBinaryOrigin = 'env' | 'bundled' | 'prebuilt' | 'source' | 'local-build';

export interface MachineMuxInfo {
  status: 'ok' | 'missing' | 'unsupported';
  version?: string;
  buildHash?: string;
  bundled?: boolean;
  origin?: MuxBinaryOrigin;
  path?: string;
  stale?: boolean;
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

/** Returns the repository root when running from a source checkout carrying `crates/riffet-mux/`. */
export function muxSourceCheckoutRoot(): string | undefined {
  for (const root of packageRoots()) {
    if (existsSync(join(root, 'crates', 'riffet-mux', 'Cargo.toml'))) return root;
  }
  return undefined;
}

export function isMuxSourceCheckout(): boolean {
  return muxSourceCheckoutRoot() !== undefined;
}

const compareByteOrder = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function isRegularFile(path: string): boolean {
  try { return statSync(path).isFile(); }
  catch { return false; }
}

function collectCrateFiles(dir: string, baseDir: string, out: string[], prefix = ''): void {
  if (!existsSync(dir)) return;
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => compareByteOrder(a.name, b.name));
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectCrateFiles(full, baseDir, out, prefix);
    else if (entry.isFile()) out.push(`${prefix}${relative(baseDir, full).replaceAll('\\', '/')}`);
  }
}

function crateInputFiles(crateDir: string): string[] {
  const files: string[] = [];
  for (const fixed of ['Cargo.toml', 'Cargo.lock', 'build.rs', 'scripts/build-libghostty-vt.sh']) {
    if (isRegularFile(join(crateDir, fixed))) files.push(fixed);
  }
  collectCrateFiles(join(crateDir, 'src'), crateDir, files);
  collectCrateFiles(join(crateDir, 'patches'), crateDir, files);
  const procCoreDir = join(crateDir, '..', 'riffet-proc-core');
  if (isRegularFile(join(procCoreDir, 'Cargo.toml'))) files.push('../riffet-proc-core/Cargo.toml');
  collectCrateFiles(join(procCoreDir, 'src'), procCoreDir, files, '../riffet-proc-core/');
  files.sort(compareByteOrder);
  return files;
}

function computeCrateSourceHash(crateDir: string): string {
  const hash = createHash('sha256');
  for (const rel of crateInputFiles(crateDir)) {
    hash.update(rel);
    hash.update('\0');
    hash.update(readFileSync(join(crateDir, rel)));
    hash.update('\0');
  }
  return hash.digest('hex');
}

function readStagedMeta(binPath: string): { origin?: string; sourceHash?: string } | undefined {
  try {
    return JSON.parse(readFileSync(`${binPath}.meta.json`, 'utf8')) as { origin?: string; sourceHash?: string };
  } catch {
    return undefined;
  }
}

function isBinaryStale(binPath: string, origin: MuxBinaryOrigin): boolean {
  if (origin === 'env') return false;
  const checkout = muxSourceCheckoutRoot();
  if (!checkout) return false;
  const crateDir = join(checkout, 'crates', 'riffet-mux');
  try {
    const meta = readStagedMeta(binPath);
    if (meta?.sourceHash) {
      return meta.sourceHash !== computeCrateSourceHash(crateDir);
    }
    if (origin === 'local-build') {
      const binMtime = statSync(binPath).mtimeMs;
      return crateInputFiles(crateDir).some(rel => statSync(join(crateDir, rel)).mtimeMs > binMtime);
    }
  } catch {
    return false;
  }
  return false;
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

function localReleaseCandidates(): string[] {
  return packageRoots().map(root => join(root, 'crates', 'riffet-mux', 'target', 'release', 'riffet-mux'));
}

function resolveMuxBinary(env: NodeJS.ProcessEnv = process.env): { path: string; origin: MuxBinaryOrigin; bundled: boolean } | undefined {
  const override = env.RIFFET_MUX?.trim();
  if (override) return isExecutableFile(override) ? { path: override, origin: 'env', bundled: false } : undefined;

  const bundled = bundledMuxCandidate(env);
  if (isExecutableFile(bundled)) return { path: bundled, origin: 'bundled', bundled: true };

  for (const candidate of packagedMuxBinaries()) {
    if (isExecutableFile(candidate)) {
      const meta = readStagedMeta(candidate);
      const origin: MuxBinaryOrigin = meta?.origin === 'prebuilt' ? 'prebuilt'
        : meta?.origin === 'source' ? 'source'
        : 'bundled';
      return { path: candidate, origin, bundled: true };
    }
  }

  for (const candidate of localReleaseCandidates()) {
    if (isExecutableFile(candidate)) return { path: candidate, origin: 'local-build', bundled: false };
  }
  return undefined;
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
  return resolveMuxBinary(env)?.path;
}

/** True when the resolved `riffet-mux` executable is the bundled binary (not overridden by `RIFFET_MUX`). */
export function isBundledMuxActive(env: NodeJS.ProcessEnv = process.env): boolean {
  return resolveMuxBinary(env)?.bundled ?? false;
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

/** Extracts the embedded source build hash from `<bin> version` output (`build <hex>`). */
export function parseMuxBuildHash(output: string): string | undefined {
  const match = /\bbuild\s+([0-9a-f]{12,64})\b/i.exec(output);
  return match?.[1]?.toLowerCase();
}

/**
 * Synchronously returns the resolved `riffet-mux` binary's build hash when available from
 * staged metadata (`.meta.json`) or the latest `probeMux()` cache, without spawning a process.
 */
export function currentMuxBuildHash(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const resolved = resolveMuxBinary(env);
  if (!resolved) return undefined;
  const metaHash = readStagedMeta(resolved.path)?.sourceHash?.trim().toLowerCase();
  if (metaHash) return metaHash;
  if (cachedProbe && cachedProbe.bin === resolved.path && cachedProbe.info.buildHash) {
    return cachedProbe.info.buildHash;
  }
  return undefined;
}

/** Probe the local `riffet-mux` binary by executing `<bin> version`, cached for 10 seconds. */
export async function probeMux(options?: { fresh?: boolean; cwd?: string }): Promise<MachineMuxInfo> {
  const resolved = resolveMuxBinary();
  const bin = resolved?.path;
  const bundled = resolved?.bundled ?? false;
  const origin = resolved?.origin;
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
    const output = stdout || stderr;
    const version = parseMuxVersion(output);
    const metaHash = readStagedMeta(bin)?.sourceHash?.trim().toLowerCase() || undefined;
    const buildHash = parseMuxBuildHash(output) ?? metaHash;
    const stale = origin ? isBinaryStale(bin, origin) : false;
    const info: MachineMuxInfo = {
      status: 'ok',
      ...(version ? { version } : {}),
      ...(buildHash ? { buildHash } : {}),
      bundled,
      ...(origin ? { origin } : {}),
      ...(stale ? { stale: true } : {}),
      path: bin,
    };
    cachedProbe = { at: now, bin, info };
    return info;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const info: MachineMuxInfo = {
      status: 'unsupported',
      bundled,
      ...(origin ? { origin } : {}),
      path: bin,
      reason: message,
    };
    cachedProbe = { at: now, bin, info };
    return info;
  }
}

export function muxOriginLabel(info: Pick<MachineMuxInfo, 'origin' | 'bundled'> | undefined): string | undefined {
  if (!info) return undefined;
  switch (info.origin) {
    case 'env': return 'RIFFET_MUX';
    case 'prebuilt': return 'prebuilt';
    case 'source': return 'built from source';
    case 'local-build': return 'local build';
    case 'bundled': return 'bundled';
    default: return info.bundled ? 'bundled' : undefined;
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

export interface TerminalHostSummary {
  host: TerminalHostKind;
  forced?: TerminalHostKind;
  mux: MachineMuxInfo;
  fallback: boolean;
  stale: boolean;
  sourceCheckout: boolean;
  fixHint?: string;
}

/** Concise runtime summary for startup logs and `riffet status`. */
export async function probeTerminalHostSummary(env: NodeJS.ProcessEnv = process.env): Promise<TerminalHostSummary> {
  const configured = env.RIFFET_TERMINAL_BACKEND?.trim().toLowerCase();
  const forced: TerminalHostKind | undefined = configured === 'tmux' || configured === 'mux' ? configured : undefined;
  const host = preferredTerminalHost(env);
  const mux = await probeMux();
  const sourceCheckout = isMuxSourceCheckout();
  const fallback = host === 'tmux' && forced !== 'tmux';
  const stale = host === 'mux' && mux.status === 'ok' && Boolean(mux.stale);
  let fixHint: string | undefined;
  if (stale) {
    fixHint = 'pnpm build:mux';
  } else if (fallback || (forced === 'mux' && mux.status !== 'ok')) {
    fixHint = sourceCheckout ? 'pnpm build:mux' : 'reinstall riffet or set RIFFET_MUX';
  }
  return { host, ...(forced ? { forced } : {}), mux, fallback, stale, sourceCheckout, ...(fixHint ? { fixHint } : {}) };
}
