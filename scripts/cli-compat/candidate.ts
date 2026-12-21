import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import type { BuiltinCliBackendId } from './manifest.js';
import { resolveAntigravityManifestTarget, resolveAntigravityManifestUrl, UPSTREAM_CHANNELS } from './upstream.js';

const execFileAsync = promisify(execFile);

/**
 * Installs a candidate CLI into a directory of its own, for `cli:compat run --bin` (docs/guide/cli-compat.md
 * §5.2). npm packages install at any published version with lifecycle scripts off; TRAE CLI and Antigravity
 * publish only their latest build, so those take that version, checked against the manifest's digest.
 * Droid and Cursor have no public channel and are verified from a local install.
 */
export async function fetchCandidate(backendId: BuiltinCliBackendId, version: string | undefined, into: string): Promise<string> {
  const dir = resolve(into);
  mkdirSync(dir, { recursive: true });
  const channel = UPSTREAM_CHANNELS[backendId];
  if (channel.kind === 'npm') {
    const spec = `${channel.packageName}@${version ?? 'latest'}`;
    await execFileAsync('npm', ['install', '--prefix', dir, '--no-audit', '--no-fund', '--ignore-scripts', '--no-save', spec], { maxBuffer: 4 * 1024 * 1024 });
    if (backendId === 'claude') {
      const nativeBin = resolveClaudeNativeBinary(dir);
      if (nativeBin) return nativeBin;
    }
    return existing(join(dir, 'node_modules', '.bin', channel.command));
  }
  if (backendId === 'traex') return fetchTraex(version, dir);
  if (backendId === 'antigravity') return fetchAntigravity(version, dir);
  throw new Error(`${backendId} has no public release channel; verify it from a local install with --bin`);
}

function existing(path: string): string {
  if (!existsSync(path)) throw new Error(`the candidate did not install ${path}`);
  return path;
}

/**
 * `@anthropic-ai/claude-code` ships its native binary in platform `optionalDependencies` and copies it over
 * `bin/claude.exe` in a postinstall script. With `--ignore-scripts`, resolve the platform binary directly.
 */
function resolveClaudeNativeBinary(dir: string): string | undefined {
  const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';
  const suffixes = process.platform === 'linux'
    ? [`linux-${process.arch}`, `linux-${process.arch}-musl`]
    : [`${process.platform}-${process.arch}`];
  for (const suffix of suffixes) {
    const candidate = join(dir, 'node_modules', '@anthropic-ai', `claude-code-${suffix}`, exe);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

async function download(url: string): Promise<Buffer> {
  const response = await fetch(url, { signal: AbortSignal.timeout(10 * 60_000) });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

function checkDigest(data: Buffer, algorithm: 'sha256' | 'sha512', expected: unknown, what: string): void {
  if (typeof expected !== 'string' || !expected) throw new Error(`${what}: the manifest has no ${algorithm}`);
  if (createHash(algorithm).update(data).digest('hex') !== expected.toLowerCase()) throw new Error(`${what}: ${algorithm} does not match the manifest`);
}

function requireVersion(backendId: string, wanted: string | undefined, published: unknown): string {
  if (typeof published !== 'string') throw new Error(`${backendId}: the manifest has no version`);
  if (wanted && wanted !== published) throw new Error(`${backendId} publishes only its latest build (${published}), not ${wanted}`);
  return published;
}

const TRAEX_PLATFORMS: Record<string, string> = { 'darwin-arm64': 'macos-aarch64', 'darwin-x64': 'macos-x86_64', 'linux-arm64': 'linux-aarch64', 'linux-x64': 'linux-x86_64' };

interface TraexFile { name?: string; filename: string; url: string; sha256: string; compression?: string }

async function fetchTraex(version: string | undefined, dir: string): Promise<string> {
  const platform = TRAEX_PLATFORMS[`${process.platform}-${process.arch}`];
  if (!platform) throw new Error(`TRAE CLI publishes no build for ${process.platform}-${process.arch}`);
  const manifest = await (await download(UPSTREAM_CHANNELS.traex.url!)).toString('utf8');
  const parsed = JSON.parse(manifest) as { version?: unknown; artifacts?: Array<TraexFile & { platform: string; sidecars?: TraexFile[] }> };
  requireVersion('traex', version, parsed.version);
  const artifact = parsed.artifacts?.find(item => item.platform === platform);
  if (!artifact) throw new Error(`TRAE CLI's manifest has no ${platform} build`);
  if (artifact.compression === 'tar.gz' || artifact.filename.endsWith('.tar.gz')) {
    const packed = await download(artifact.url);
    checkDigest(packed, 'sha256', artifact.sha256, artifact.filename);
    const archivePath = join(dir, artifact.filename);
    writeFileSync(archivePath, packed);
    await execFileAsync('tar', ['-xzf', archivePath, '-C', dir]);
    const target = existing(join(dir, 'traex'));
    chmodSync(target, 0o755);
    return target;
  }
  // Legacy layout: raw gzipped binary plus separate sidecars found next to the binary.
  for (const file of [{ ...artifact, name: 'traex' }, ...(artifact.sidecars ?? []).map(sidecar => ({ ...sidecar, name: `traex-${sidecar.name!.replaceAll('_', '-')}` }))]) {
    const packed = await download(file.url);
    checkDigest(packed, 'sha256', file.sha256, file.filename);
    const target = join(dir, file.name);
    writeFileSync(target, gunzipSync(packed));
    chmodSync(target, 0o755);
  }
  return join(dir, 'traex');
}

async function fetchAntigravity(version: string | undefined, dir: string): Promise<string> {
  const goArch = process.arch === 'x64' ? 'amd64' : process.arch;
  if (resolveAntigravityManifestTarget() !== `${process.platform}_${goArch}`) throw new Error(`Antigravity publishes no build for ${process.platform}-${process.arch}`);
  const manifest = JSON.parse((await download(resolveAntigravityManifestUrl())).toString('utf8')) as { version?: unknown; url?: unknown; sha512?: unknown };
  requireVersion('antigravity', version, manifest.version);
  if (typeof manifest.url !== 'string') throw new Error('Antigravity: the manifest has no download URL');
  const archive = await download(manifest.url);
  checkDigest(archive, 'sha512', manifest.sha512, 'Antigravity archive');
  const file = join(dir, 'antigravity.tar.gz');
  writeFileSync(file, archive);
  await execFileAsync('tar', ['-xzf', file, '-C', dir]);
  const binary = readdirSync(dir).map(name => join(dir, name)).find(path => !path.endsWith('.tar.gz') && statSync(path).isFile() && (statSync(path).mode & 0o111) !== 0);
  return existing(binary ?? join(dir, 'antigravity'));
}
