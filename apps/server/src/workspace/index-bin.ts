import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { exec } from '../exec.js';
import { packageRoots, readStagedMeta, resolveIndexBinary, type IndexBinaryOrigin } from '../process/index-bin.js';
export { indexExecutable, preferredIndexBackend, resolveIndexBinary, type IndexBinaryOrigin } from '../process/index-bin.js';

export interface MachineIndexInfo {
  status: 'ok' | 'missing' | 'unsupported';
  version?: string;
  buildHash?: string;
  origin?: IndexBinaryOrigin;
  path?: string;
  stale?: boolean;
  reason?: string;
}

const PROBE_TTL_MS = 10_000;
const PROBE_TIMEOUT_MS = 5_000;

let cachedProbe: { at: number; bin: string | undefined; info: MachineIndexInfo } | undefined;

export function indexSourceCheckoutRoot(): string | undefined {
  for (const root of packageRoots()) {
    if (existsSync(join(root, 'crates', 'riffet-index', 'Cargo.toml'))) return root;
  }
  return undefined;
}

export function isIndexSourceCheckout(): boolean {
  return indexSourceCheckoutRoot() !== undefined;
}

const compareByteOrder = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function isRegularFile(filePath: string): boolean {
  try { return statSync(filePath).isFile(); }
  catch { return false; }
}

function collectCrateFiles(dir: string, baseDir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => compareByteOrder(a.name, b.name));
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectCrateFiles(full, baseDir, out);
    else if (entry.isFile()) out.push(relative(baseDir, full).replaceAll('\\', '/'));
  }
}

function crateInputFiles(crateDir: string): string[] {
  const files: string[] = [];
  for (const fixed of ['Cargo.toml', 'Cargo.lock', 'build.rs']) {
    if (isRegularFile(join(crateDir, fixed))) files.push(fixed);
  }
  collectCrateFiles(join(crateDir, 'src'), crateDir, files);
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

function isBinaryStale(binPath: string, origin: IndexBinaryOrigin, embeddedBuildHash?: string): boolean {
  if (origin === 'env') return false;
  const checkout = indexSourceCheckoutRoot();
  if (!checkout) return false;
  const crateDir = join(checkout, 'crates', 'riffet-index');
  try {
    const hash = embeddedBuildHash?.trim().toLowerCase() || readStagedMeta(binPath)?.sourceHash?.trim().toLowerCase();
    if (hash) {
      const current = computeCrateSourceHash(crateDir);
      return hash.length < current.length ? !current.startsWith(hash) : hash !== current;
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

export async function probeIndex(options: { fresh?: boolean; cwd?: string; env?: NodeJS.ProcessEnv } = {}): Promise<MachineIndexInfo> {
  if (!['darwin', 'linux'].includes(process.platform)) {
    return { status: 'unsupported', reason: `riffet-index is not supported on ${process.platform}` };
  }
  const env = options.env ?? process.env;
  const resolved = resolveIndexBinary(env);
  const now = Date.now();
  if (!options.fresh && cachedProbe && cachedProbe.bin === resolved?.path && now - cachedProbe.at < PROBE_TTL_MS) {
    return cachedProbe.info;
  }
  if (!resolved) {
    const info: MachineIndexInfo = { status: 'missing', reason: 'riffet-index binary not found' };
    cachedProbe = { at: now, bin: undefined, info };
    return info;
  }
  try {
    const out = await exec(resolved.path, ['version'], { timeout: PROBE_TIMEOUT_MS, maxBuffer: 64 * 1024 });
    const rawVersion = out.stdout.trim() || 'available';
    const buildMatch = /\bbuild\s+([0-9a-f]{12,64})\b/i.exec(rawVersion);
    const embeddedBuildHash = buildMatch?.[1]?.toLowerCase();
    const buildHash = embeddedBuildHash ?? readStagedMeta(resolved.path)?.sourceHash?.trim().toLowerCase();
    const version = rawVersion.replace(/\s+build\s+[0-9a-f]{12,64}\b/i, '').trim() || rawVersion;
    const stale = isBinaryStale(resolved.path, resolved.origin, embeddedBuildHash);
    const info: MachineIndexInfo = { status: 'ok', version, ...(buildHash ? { buildHash } : {}), origin: resolved.origin, path: resolved.path, ...(stale ? { stale: true } : {}) };
    cachedProbe = { at: now, bin: resolved.path, info };
    return info;
  } catch (error) {
    const info: MachineIndexInfo = { status: 'missing', origin: resolved.origin, path: resolved.path, reason: error instanceof Error ? error.message : String(error) };
    cachedProbe = { at: now, bin: resolved.path, info };
    return info;
  }
}

export function resetIndexProbeCache(): void {
  cachedProbe = undefined;
}
