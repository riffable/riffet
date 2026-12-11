#!/usr/bin/env node
// Prepares the native `riffet-mux` single-binary terminal host for the current platform.
//
// Usage:
//   pnpm build:mux               # auto: reuse fresh binary, download verified prebuilt, or build with cargo
//   pnpm build:mux -- --source   # force local `cargo build --release --locked`
//   pnpm build:mux -- --download # force verified download from GitHub Releases
//   pnpm build:mux -- --check    # inspect status & freshness without changing files
//   pnpm build:mux -- --require  # exit non-zero if riffet-mux cannot be prepared
//   pnpm build:mux -- --help     # show all options and environment variables
//
// Environment controls:
//   RIFFET_MUX_BUILD=auto|source|download|skip  (default: auto)
//   RIFFET_MUX_RELEASE_URL=<base-url>           (override release download base URL)
//   RIFFET_MUX_RELEASE_TAG=<tag>                (override release tag, e.g. v0.13.0)
//   RIFFET_OFFLINE=1                            (skip network download attempts)
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { accessSync, chmodSync, constants, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CRATE_DIR = join(ROOT, 'crates', 'riffet-mux');
const REPO_SLUG = 'riffable/riffet';
const SUPPORTED_PLATFORMS = new Set(['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64']);
const FETCH_META_TIMEOUT_MS = 6_000;
const FETCH_BIN_TIMEOUT_MS = 45_000;

function makePalette(stream) {
  const color = Boolean(stream.isTTY && !process.env.NO_COLOR) || Boolean(process.env.FORCE_COLOR && process.env.FORCE_COLOR !== '0');
  const wrap = (code) => (text) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
  return {
    bold: wrap('1'),
    dim: wrap('2'),
    ok: wrap('32'),
    warn: wrap('33'),
    fail: wrap('31'),
    cmd: wrap('36'),
  };
}

const out = makePalette(process.stdout);
const err = makePalette(process.stderr);

export function currentPlatformKey(platform = process.platform, arch = process.arch) {
  return `${platform}-${arch}`;
}

export function stagedBinaryPath(root = ROOT, platformKey = currentPlatformKey()) {
  return join(root, 'bin', 'mux', `riffet-mux-${platformKey}`);
}

export function stagedMetaPath(root = ROOT, platformKey = currentPlatformKey()) {
  return join(root, 'bin', 'mux', `riffet-mux-${platformKey}.meta.json`);
}

function isExecutable(candidate) {
  if (!candidate || !existsSync(candidate)) return false;
  try {
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function collectSourceFiles(dir, baseDir, outFiles) {
  if (!existsSync(dir)) return;
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectSourceFiles(full, baseDir, outFiles);
    } else if (entry.isFile()) {
      outFiles.push(relative(baseDir, full).replaceAll('\\', '/'));
    }
  }
}

/** Deterministic SHA-256 over every file that affects the `riffet-mux` binary. */
export function computeMuxSourceHash(crateDir = CRATE_DIR) {
  const files = [];
  for (const fixed of ['Cargo.toml', 'Cargo.lock', 'build.rs', 'scripts/build-libghostty-vt.sh']) {
    if (existsSync(join(crateDir, fixed))) files.push(fixed);
  }
  collectSourceFiles(join(crateDir, 'src'), crateDir, files);
  collectSourceFiles(join(crateDir, 'patches'), crateDir, files);
  files.sort();
  const hash = createHash('sha256');
  for (const rel of files) {
    hash.update(rel);
    hash.update('\0');
    hash.update(readFileSync(join(crateDir, rel)));
    hash.update('\0');
  }
  return hash.digest('hex');
}

function newestSourceMtimeMs(crateDir = CRATE_DIR) {
  const files = [];
  for (const fixed of ['Cargo.toml', 'Cargo.lock', 'build.rs', 'scripts/build-libghostty-vt.sh']) {
    if (existsSync(join(crateDir, fixed))) files.push(fixed);
  }
  collectSourceFiles(join(crateDir, 'src'), crateDir, files);
  collectSourceFiles(join(crateDir, 'patches'), crateDir, files);
  let newest = 0;
  for (const rel of files) {
    const mtime = statSync(join(crateDir, rel)).mtimeMs;
    if (mtime > newest) newest = mtime;
  }
  return newest;
}

function readMeta(metaPath) {
  try {
    return JSON.parse(readFileSync(metaPath, 'utf8'));
  } catch {
    return undefined;
  }
}

function probeBinaryVersion(binPath) {
  try {
    const res = spawnSync(binPath, ['version'], { encoding: 'utf8', timeout: 5_000 });
    if (res.status !== 0) return undefined;
    const line = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.split(/\r?\n/).map(s => s.trim()).find(Boolean);
    if (!line) return 'unknown';
    const match = line.match(/(?:riffet-mux\s+)?v?(\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?)/i);
    return match?.[1] ?? line;
  } catch {
    return undefined;
  }
}

function probeTmuxVersion() {
  try {
    const res = spawnSync('tmux', ['-V'], { encoding: 'utf8', timeout: 3_000 });
    if (res.status !== 0) return undefined;
    return (res.stdout || res.stderr || '').trim().split(/\r?\n/)[0] || 'tmux';
  } catch {
    return undefined;
  }
}

/** Resolves `cargo` from PATH or `~/.cargo/bin/cargo` (for shells that have not sourced `~/.cargo/env`). */
function resolveCargoBin() {
  try {
    const res = spawnSync('cargo', ['--version'], { stdio: 'ignore', timeout: 3_000 });
    if (res.status === 0) return { bin: 'cargo' };
  } catch { /* fall through */ }
  const fallbackDir = join(homedir(), '.cargo', 'bin');
  const fallbackBin = join(fallbackDir, 'cargo');
  if (isExecutable(fallbackBin)) {
    try {
      const res = spawnSync(fallbackBin, ['--version'], { stdio: 'ignore', timeout: 3_000 });
      if (res.status === 0) return { bin: fallbackBin, extraPathDir: fallbackDir };
    } catch { /* ignore */ }
  }
  return undefined;
}

function hasGithubCli() {
  try {
    const res = spawnSync('gh', ['--version'], { encoding: 'utf8', timeout: 2_000 });
    return res.status === 0 && /github\.com\/cli\/cli/i.test(`${res.stdout ?? ''}\n${res.stderr ?? ''}`);
  } catch {
    return false;
  }
}

function hasLocalCrateChanges() {
  try {
    const text = execFileSync('git', ['status', '--porcelain', '--', 'crates/riffet-mux'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return text.length > 0;
  } catch {
    return false;
  }
}

function readPackageVersion() {
  try {
    return JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
  } catch {
    return undefined;
  }
}

function stageBinary(sourcePath, destPath, metaPath, meta) {
  mkdirSync(dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.${process.pid}.tmp`;
  copyFileSync(sourcePath, tmpPath);
  chmodSync(tmpPath, 0o755);
  if (process.platform === 'darwin') {
    const sign = spawnSync('codesign', ['--force', '--sign', '-', tmpPath], { stdio: 'pipe' });
    if (sign.status !== 0) {
      rmSync(tmpPath, { force: true });
      throw new Error(`codesign failed for ${destPath}: ${(sign.stderr || '').toString().trim()}`);
    }
  }
  const version = probeBinaryVersion(tmpPath);
  if (!version) {
    rmSync(tmpPath, { force: true });
    throw new Error(`staged binary at ${sourcePath} failed \`version\` verification`);
  }
  renameSync(tmpPath, destPath);
  writeFileSync(metaPath, `${JSON.stringify({ ...meta, version, updatedAt: new Date().toISOString() }, null, 2)}\n`);
  return version;
}

function buildFromCargo(cargo, destPath, metaPath, sourceHash, platformKey) {
  const relDest = relative(ROOT, destPath);
  console.log(`riffet-mux: building from crates/riffet-mux/ with cargo ${out.dim('(Zig & libghostty-vt download automatically on first build)')}`);
  const env = { ...process.env };
  if (cargo.extraPathDir) {
    env.PATH = `${cargo.extraPathDir}${delimiter}${env.PATH ?? ''}`;
  }
  if (process.platform === 'darwin' && !env.MACOSX_DEPLOYMENT_TARGET) {
    env.MACOSX_DEPLOYMENT_TARGET = '13.0';
  }
  // Pre-build libghostty-vt with live stderr so Zig/VT downloads and compiles are visible (cached for build.rs).
  const vtScript = join(CRATE_DIR, 'scripts', 'build-libghostty-vt.sh');
  if (existsSync(vtScript)) {
    const vtRes = spawnSync('bash', [vtScript], {
      cwd: ROOT,
      env,
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    if (vtRes.status !== 0) {
      throw new Error(`build-libghostty-vt.sh failed with exit code ${vtRes.status ?? 'unknown'}`);
    }
  }
  const res = spawnSync(cargo.bin, ['build', '--release', '--locked', '--manifest-path', join(CRATE_DIR, 'Cargo.toml')], {
    cwd: ROOT,
    env,
    stdio: 'inherit',
  });
  if (res.status !== 0) {
    throw new Error(`cargo build failed with exit code ${res.status ?? 'unknown'}`);
  }
  const built = join(CRATE_DIR, 'target', 'release', 'riffet-mux');
  if (!isExecutable(built)) {
    throw new Error(`cargo succeeded but ${relative(ROOT, built)} was not produced`);
  }
  const version = stageBinary(built, destPath, metaPath, {
    origin: 'source',
    sourceHash,
    platform: platformKey,
  });
  console.log(`${out.ok('✓')} riffet-mux ${version} ready ${out.dim(`(built from source -> ${relDest})`)}`);
  return version;
}

function parseSha256Sums(text) {
  const map = new Map();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (match) map.set(match[2].trim(), match[1].toLowerCase());
  }
  return map;
}

async function fetchWithTimeout(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { signal: controller.signal, redirect: 'follow' });
  } finally {
    clearTimeout(timer);
  }
}

async function tryDownloadPrebuilt(destPath, metaPath, sourceHash, platformKey) {
  if (process.env.RIFFET_OFFLINE === '1') {
    return { ok: false, reason: 'skipped because RIFFET_OFFLINE=1' };
  }
  const assetName = `riffet-mux-${platformKey}`;
  const explicitBase = process.env.RIFFET_MUX_RELEASE_URL?.trim()?.replace(/\/+$/, '');
  const explicitTag = process.env.RIFFET_MUX_RELEASE_TAG?.trim();
  const pkgVersion = readPackageVersion();
  const bases = explicitBase
    ? [{ label: explicitBase, baseUrl: explicitBase, releaseTag: explicitTag || 'custom' }]
    : [
        ...(explicitTag ? [{ label: explicitTag, baseUrl: `https://github.com/${REPO_SLUG}/releases/download/${explicitTag}`, releaseTag: explicitTag }] : []),
        ...(pkgVersion && !explicitTag ? [{ label: `v${pkgVersion}`, baseUrl: `https://github.com/${REPO_SLUG}/releases/download/v${pkgVersion}`, releaseTag: `v${pkgVersion}` }] : []),
        ...(!explicitTag ? [{ label: 'latest', baseUrl: `https://github.com/${REPO_SLUG}/releases/latest/download`, releaseTag: 'latest' }] : []),
      ];

  let lastReason = 'no matching release asset found';
  for (const candidate of bases) {
    try {
      const sumsRes = await fetchWithTimeout(`${candidate.baseUrl}/SHA256SUMS`, FETCH_META_TIMEOUT_MS);
      if (!sumsRes.ok) {
        lastReason = `${candidate.label} SHA256SUMS returned HTTP ${sumsRes.status}`;
        continue;
      }
      const sums = parseSha256Sums(await sumsRes.text());
      const expectedSha = sums.get(assetName);
      if (!expectedSha) {
        lastReason = `${candidate.label} release does not include ${assetName}`;
        continue;
      }
      console.log(`riffet-mux: downloading verified prebuilt ${assetName} (${candidate.label})...`);
      const binRes = await fetchWithTimeout(`${candidate.baseUrl}/${assetName}`, FETCH_BIN_TIMEOUT_MS);
      if (!binRes.ok) {
        lastReason = `${candidate.label} ${assetName} returned HTTP ${binRes.status}`;
        continue;
      }
      const buf = Buffer.from(await binRes.arrayBuffer());
      const actualSha = createHash('sha256').update(buf).digest('hex');
      if (actualSha !== expectedSha) {
        lastReason = `SHA256 mismatch for ${assetName} from ${candidate.label}`;
        continue;
      }
      mkdirSync(dirname(destPath), { recursive: true });
      const dlTmp = `${destPath}.${process.pid}.dl`;
      writeFileSync(dlTmp, buf, { mode: 0o755 });
      try {
        const version = stageBinary(dlTmp, destPath, metaPath, {
          origin: 'prebuilt',
          sourceHash,
          platform: platformKey,
          releaseTag: candidate.releaseTag,
          sha256: actualSha,
        });
        console.log(`${out.ok('✓')} riffet-mux ${version} ready ${out.dim(`(downloaded ${candidate.label} -> ${relative(ROOT, destPath)})`)}`);
        return { ok: true, version };
      } finally {
        rmSync(dlTmp, { force: true });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      lastReason = `${candidate.label}: ${message}`;
    }
  }
  return { ok: false, reason: lastReason };
}

function reportFallback(platformKey, details, fromBuild) {
  const tmux = probeTmuxVersion();
  const assetName = `riffet-mux-${platformKey}`;
  const relDest = relative(ROOT, stagedBinaryPath(ROOT, platformKey));
  const lines = [
    '',
    `${err.warn('!')} ${err.bold(`riffet-mux is not ready for ${platformKey}`)}`,
    ...details.map((line) => `  ${err.dim('·')} ${line}`),
    tmux
      ? `  ${err.dim('·')} Fallback: runtime will use ${err.bold(tmux)}`
      : `  ${err.fail('·')} ${err.fail('Warning: tmux was not found either — terminals will not start until riffet-mux or tmux 3.2+ is installed.')}`,
    '',
    `  ${err.bold('How to enable riffet-mux:')}`,
    `    ${err.bold('1.')} Build from source ${err.dim('(install Rust once; Zig & libghostty-vt download automatically)')}`,
    `       ${err.cmd("curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh")}`,
    `       ${err.cmd('source "$HOME/.cargo/env" && pnpm build:mux -- --source')}`,
    '',
    `    ${err.bold('2.')} Use a prebuilt binary ${err.dim(`(from GitHub Actions \`build-mux\` or another ${platformKey} host)`)}`,
    ...(hasGithubCli() ? [
      `       ${err.cmd(`gh run download -R ${REPO_SLUG} -n ${assetName} -D bin/mux`)}`,
      `       ${err.cmd(`chmod +x ${relDest}`)}`,
    ] : []),
    `       ${err.cmd(`mkdir -p bin/mux && cp /path/to/${assetName} bin/mux/`)}`,
    `       ${err.cmd(`chmod +x ${relDest}`)}`,
    `       ${err.dim(`or run directly: RIFFET_MUX=/path/to/${assetName} riffet start`)}`,
    '',
    `  ${err.bold('Helpful commands:')}`,
    `    ${err.cmd('pnpm build:mux -- --check')}     ${err.dim('check active binary and source freshness')}`,
    `    ${err.cmd('pnpm build:mux -- --help')}      ${err.dim('show all build/download options')}`,
    `    ${err.cmd('riffet doctor')}                 ${err.dim('verify terminal host and runtime health')}`,
    ...(fromBuild ? [
      `    ${err.cmd('RIFFET_MUX_BUILD=skip pnpm build')}  ${err.dim('skip this step during build')}`,
    ] : []),
    '',
  ];
  console.warn(lines.join('\n'));
}

function printHelp() {
  const platformKey = currentPlatformKey();
  const relDest = relative(ROOT, stagedBinaryPath(ROOT, platformKey));
  console.log([
    `${out.bold('Usage:')} pnpm build:mux [-- <flag>]`,
    '',
    `${out.bold('Flags:')}`,
    `  ${out.cmd('(default)')}      reuse up-to-date binary, download verified release, or build with cargo`,
    `  ${out.cmd('--source')}       force local build from crates/riffet-mux/ using cargo`,
    `  ${out.cmd('--download')}     download verified prebuilt binary from GitHub Releases`,
    `  ${out.cmd('--check')}        inspect binary status and source freshness without modifying files`,
    `  ${out.cmd('--require')}      exit non-zero if riffet-mux cannot be prepared`,
    `  ${out.cmd('-h, --help')}     show this help`,
    '',
    `${out.bold('Environment variables:')}`,
    `  ${out.cmd('RIFFET_MUX_BUILD')}        auto | source | download | skip`,
    `  ${out.cmd('RIFFET_MUX')}              explicit path to a riffet-mux executable`,
    `  ${out.cmd('RIFFET_MUX_RELEASE_TAG')}  release tag to download from (e.g. v0.13.0)`,
    `  ${out.cmd('RIFFET_MUX_RELEASE_URL')}  custom base URL serving SHA256SUMS and binaries`,
    `  ${out.cmd('RIFFET_ZIG_MIRROR')}       override Zig download base URL (SHA256-verified)`,
    `  ${out.cmd('RIFFET_OFFLINE=1')}        disable network download attempts`,
    '',
    `${out.bold('Staged path for this machine:')} ${out.dim(relDest)}`,
  ].join('\n'));
}

function printCheckStatus(platformKey, sourceHash) {
  const override = process.env.RIFFET_MUX?.trim();
  if (override) {
    const ok = isExecutable(override);
    const ver = ok ? probeBinaryVersion(override) : undefined;
    console.log(ok && ver
      ? `${out.ok('✓')} riffet-mux ${ver} active via RIFFET_MUX ${out.dim(`(${override})`)}`
      : `${err.fail('✗')} RIFFET_MUX is set to ${override}, but it is not a runnable riffet-mux binary`);
    return ok && Boolean(ver);
  }

  const staged = stagedBinaryPath(ROOT, platformKey);
  const metaPath = stagedMetaPath(ROOT, platformKey);
  if (isExecutable(staged)) {
    const ver = probeBinaryVersion(staged);
    const meta = readMeta(metaPath);
    const fresh = meta?.sourceHash ? meta.sourceHash === sourceHash : true;
    const origin = meta?.origin ?? 'staged';
    if (!ver) {
      console.log(`${err.fail('✗')} ${relative(ROOT, staged)} exists but failed \`version\` check`);
      return false;
    }
    if (!fresh) {
      console.log(`${out.warn('!')} riffet-mux ${ver} (${origin}, ${relative(ROOT, staged)}) is stale — crates/riffet-mux/ changed since build.`);
      console.log(`  ${out.dim('→')} Run ${out.cmd('pnpm build:mux')} to refresh.`);
      return false;
    }
    console.log(`${out.ok('✓')} riffet-mux ${ver} up to date ${out.dim(`(${origin}, ${relative(ROOT, staged)})`)}`);
    return true;
  }

  const localRelease = join(CRATE_DIR, 'target', 'release', 'riffet-mux');
  if (isExecutable(localRelease)) {
    const ver = probeBinaryVersion(localRelease);
    const stale = newestSourceMtimeMs() > statSync(localRelease).mtimeMs;
    if (!ver) {
      console.log(`${err.fail('✗')} ${relative(ROOT, localRelease)} exists but failed \`version\` check`);
      return false;
    }
    if (stale) {
      console.log(`${out.warn('!')} riffet-mux ${ver} (${relative(ROOT, localRelease)}) is stale.`);
      console.log(`  ${out.dim('→')} Run ${out.cmd('pnpm build:mux -- --source')} to rebuild.`);
      return false;
    }
    console.log(`${out.ok('✓')} riffet-mux ${ver} ready ${out.dim(`(local cargo build, ${relative(ROOT, localRelease)})`)}`);
    return true;
  }

  const tmux = probeTmuxVersion();
  console.log(`${out.warn('!')} riffet-mux is not installed for ${platformKey}${tmux ? out.dim(` (falling back to ${tmux})`) : err.fail(' (and tmux is missing)')}`);
  console.log(`  ${out.dim('→')} Run ${out.cmd('pnpm build:mux')} to build or download it, or ${out.cmd('pnpm build:mux -- --help')} for options.`);
  return false;
}

async function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has('--help') || args.has('-h')) {
    printHelp();
    return;
  }

  const fromBuild = args.has('--from-build');
  const checkOnly = args.has('--check');
  const requireBin = args.has('--require');
  const envMode = (process.env.RIFFET_MUX_BUILD ?? '').trim().toLowerCase();

  if (envMode === 'skip' || envMode === '0' || envMode === 'false') {
    if (!checkOnly) {
      console.log(`riffet-mux: skipped ${out.dim('(RIFFET_MUX_BUILD=skip)')}`);
      return;
    }
  }

  const mode = args.has('--source') ? 'source'
    : args.has('--download') ? 'download'
    : (envMode === 'source' || envMode === 'download') ? envMode
    : 'auto';

  const platformKey = currentPlatformKey();
  const sourceHash = existsSync(CRATE_DIR) ? computeMuxSourceHash(CRATE_DIR) : '';

  if (checkOnly) {
    const ok = printCheckStatus(platformKey, sourceHash);
    if (!ok) process.exit(1);
    return;
  }

  if (!SUPPORTED_PLATFORMS.has(platformKey)) {
    const detail = `Platform ${platformKey} is not in supported targets (${[...SUPPORTED_PLATFORMS].join(', ')})`;
    if (requireBin) {
      console.error(`${err.fail('✗')} riffet-mux: ${detail}`);
      process.exit(1);
    }
    reportFallback(platformKey, [detail], fromBuild);
    return;
  }

  const override = process.env.RIFFET_MUX?.trim();
  if (override && mode === 'auto') {
    const ver = isExecutable(override) ? probeBinaryVersion(override) : undefined;
    if (ver) {
      console.log(`${out.ok('✓')} riffet-mux ${ver} active via RIFFET_MUX ${out.dim(`(${override})`)}`);
      return;
    }
    console.warn(`${err.warn('!')} riffet-mux: RIFFET_MUX=${override} is not runnable; continuing with standard lookup.`);
  }

  const destPath = stagedBinaryPath(ROOT, platformKey);
  const metaPath = stagedMetaPath(ROOT, platformKey);
  const relDest = relative(ROOT, destPath);
  const localRelease = join(CRATE_DIR, 'target', 'release', 'riffet-mux');

  if (mode === 'source') {
    const cargo = resolveCargoBin();
    if (!cargo) {
      console.error([
        `${err.fail('✗')} ${err.bold('cargo is required to build riffet-mux from source')}`,
        `  Install Rust once (Zig & libghostty-vt download automatically):`,
        `    ${err.cmd("curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh")}`,
        `    ${err.cmd('source "$HOME/.cargo/env" && pnpm build:mux -- --source')}`,
      ].join('\n'));
      process.exit(1);
    }
    buildFromCargo(cargo, destPath, metaPath, sourceHash, platformKey);
    return;
  }

  if (mode === 'download') {
    const dl = await tryDownloadPrebuilt(destPath, metaPath, sourceHash, platformKey);
    if (!dl.ok) {
      console.error([
        `${err.fail('✗')} ${err.bold(`Prebuilt riffet-mux download failed for ${platformKey}`)}`,
        `  ${err.dim('·')} ${dl.reason}`,
        `  ${err.dim('→')} Try ${err.cmd('pnpm build:mux -- --source')} to build locally, or set ${err.cmd('RIFFET_MUX_RELEASE_TAG')} / ${err.cmd('RIFFET_MUX_RELEASE_URL')}.`,
      ].join('\n'));
      process.exit(1);
    }
    return;
  }

  // Auto mode:
  // 1. Reuse already-staged binary if source fingerprint matches.
  if (isExecutable(destPath)) {
    const meta = readMeta(metaPath);
    const ver = probeBinaryVersion(destPath);
    if (ver && meta?.sourceHash === sourceHash) {
      console.log(`${out.ok('✓')} riffet-mux ${ver} up to date ${out.dim(`(${meta.origin ?? 'staged'}, ${relDest})`)}`);
      return;
    }
    if (ver && !meta?.sourceHash) {
      // User manually placed a binary in bin/mux/: respect it without clobbering.
      console.log(`${out.ok('✓')} riffet-mux ${ver} present ${out.dim(`(manual, ${relDest})`)}`);
      return;
    }
    if (ver && meta?.sourceHash && meta.sourceHash !== sourceHash) {
      console.log('riffet-mux: crates/riffet-mux/ changed since last build, refreshing...');
    }
  }

  // 2. Reuse a fresh local `cargo build --release` binary if present.
  if (isExecutable(localRelease) && statSync(localRelease).mtimeMs >= newestSourceMtimeMs()) {
    const ver = stageBinary(localRelease, destPath, metaPath, {
      origin: 'source',
      sourceHash,
      platform: platformKey,
    });
    console.log(`${out.ok('✓')} riffet-mux ${ver} ready ${out.dim(`(staged local build -> ${relDest})`)}`);
    return;
  }

  // 3. When crates/riffet-mux/ is clean, try a verified prebuilt release first (fast, no Rust needed).
  const crateDirty = hasLocalCrateChanges();
  let downloadReason;
  if (!crateDirty) {
    const dl = await tryDownloadPrebuilt(destPath, metaPath, sourceHash, platformKey);
    if (dl.ok) return;
    downloadReason = dl.reason;
  }

  // 4. Fall back to local Cargo build when available.
  const cargo = resolveCargoBin();
  if (cargo) {
    if (downloadReason) {
      console.log(`riffet-mux: prebuilt unavailable (${downloadReason}); building locally with cargo...`);
    }
    buildFromCargo(cargo, destPath, metaPath, sourceHash, platformKey);
    return;
  }

  // 5. Neither prebuilt nor cargo is available: report clearly with copy-pasteable commands.
  const details = crateDirty
    ? ['Prebuilt: skipped (crates/riffet-mux/ has local changes)', 'Local build: cargo is not installed']
    : [`Prebuilt: ${downloadReason}`, 'Local build: cargo is not installed'];
  if (requireBin) {
    reportFallback(platformKey, details, fromBuild);
    process.exit(1);
  }
  reportFallback(platformKey, details, fromBuild);
}

const isEntrypoint = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().catch((error) => {
    console.error(`${err.fail('✗')} riffet-mux: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
