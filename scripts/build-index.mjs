#!/usr/bin/env node
// Build and stage the standalone `riffet-index` native workspace search & index daemon binary.
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { basename, delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeCrateTreeHash, isExecutable, readMeta, resolveCargoBin, writeMetaAtomic } from './native-build-lib.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const CRATE_DIR = join(ROOT, 'crates/riffet-index');
const FIXED_HASH_FILES = ['Cargo.toml', 'Cargo.lock', 'build.rs'];

export function computeIndexSourceHash(crateDir = CRATE_DIR) {
  return computeCrateTreeHash([
    { dir: crateDir, fixedFiles: FIXED_HASH_FILES, subdirs: ['src'] },
  ]);
}

function commandOnPath(cmd, pathEnv = process.env.PATH ?? '') {
  return pathEnv.split(delimiter).filter(Boolean).some(dir => isExecutable(join(dir, cmd)));
}

function probeBinaryBuildHash(binPath) {
  try {
    const out = execFileSync(binPath, ['version', '--json'], {
      encoding: 'utf8',
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const parsed = JSON.parse(out);
    return typeof parsed?.buildHash === 'string' && /^[0-9a-f]{64}$/.test(parsed.buildHash)
      ? parsed.buildHash
      : undefined;
  } catch {
    return undefined;
  }
}

function printHelp() {
  console.log([
    'Usage: node scripts/build-index.mjs [options]',
    '',
    'Options:',
    '  --check        inspect whether staged binary exists and matches current source hash',
    '  --force        rebuild even when staged binary matches current source hash',
    '  --source       alias for --force',
    '  --static       (Linux) build statically against musl with +crt-static',
    '  --from-build   copy from RIFFET_INDEX_PREBUILT when set, otherwise build if cargo exists',
    '  --require      fail instead of skipping when cargo or prebuilt is unavailable',
    '  -h, --help     show this help',
    '',
    'Environment:',
    '  RIFFET_INDEX_BUILD=skip        skip building and exit 0',
    '  RIFFET_INDEX_ARCH=<arch>       target arch (cross-compile supported on macOS)',
    '  RIFFET_INDEX_DIST=<dir>        output directory (default: bin/index)',
    '  RIFFET_INDEX_PREBUILT=<dir>    prebuilt binary directory used with --from-build',
    '  RIFFET_INDEX_STATIC=1          (Linux) equivalent to --static',
    '  MACOSX_DEPLOYMENT_TARGET=<ver> macOS deployment target (default: 13.0)',
  ].join('\n'));
}

function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has('--help') || args.has('-h')) {
    printHelp();
    return;
  }

  const checkOnly = args.has('--check');
  const fromBuild = args.has('--from-build');
  const required = args.has('--require');
  const envBuild = (process.env.RIFFET_INDEX_BUILD ?? '').trim().toLowerCase();
  if (!checkOnly && (envBuild === 'skip' || envBuild === '0' || envBuild === 'false')) {
    console.log('riffet-index: skipped (RIFFET_INDEX_BUILD=skip)');
    return;
  }

  const platform = process.platform;
  if (!['darwin', 'linux'].includes(platform)) return;

  const requestedArch = process.env.RIFFET_INDEX_ARCH?.trim();
  const arch = requestedArch || process.arch;
  if (platform === 'linux' && requestedArch && arch !== process.arch) {
    throw new Error(`Cross-compiling riffet-index on Linux is not supported (RIFFET_INDEX_ARCH=${arch}, host is ${process.arch}).`);
  }
  if (platform === 'darwin' && arch !== 'x64' && arch !== 'arm64') {
    throw new Error(`Unsupported macOS architecture for riffet-index (RIFFET_INDEX_ARCH=${arch}; expected x64 or arm64).`);
  }

  const suffix = `${platform}-${arch}`;
  const dest = process.env.RIFFET_INDEX_DIST || join(ROOT, 'bin/index');
  const binary = join(dest, `riffet-index-${suffix}`);
  const metaPath = join(dest, `riffet-index-${suffix}.meta.json`);
  const temp = `.${process.pid}.tmp`;

  if (checkOnly) {
    const exists = existsSync(binary);
    const meta = readMeta(metaPath);
    const sourceHash = existsSync(CRATE_DIR) ? computeIndexSourceHash(CRATE_DIR) : '';
    const fresh = exists && Boolean(sourceHash) && meta?.sourceHash === sourceHash;
    console.log(JSON.stringify({
      platform: suffix,
      fresh,
      binary: { path: binary, exists },
      sourceHash,
      meta: meta ?? null,
    }, null, 2));
    if (!fresh) process.exit(1);
    return;
  }

  const prebuilt = process.env.RIFFET_INDEX_PREBUILT?.trim();
  if (fromBuild && prebuilt) {
    const src = join(prebuilt, basename(binary));
    if (!existsSync(src)) {
      if (required) throw new Error(`Prebuilt riffet-index binary not found: ${src}`);
      console.warn(`riffet-index: prebuilt binary not found at ${src}; skipping.`);
      return;
    }
    mkdirSync(dest, { recursive: true });
    try {
      copyFileSync(src, binary + temp);
      chmodSync(binary + temp, 0o755);
      const srcMeta = readMeta(join(prebuilt, basename(metaPath)));
      let sourceHash = arch === process.arch ? probeBinaryBuildHash(binary + temp) : undefined;
      if (!sourceHash && typeof srcMeta?.sourceHash === 'string' && /^[0-9a-f]{64}$/.test(srcMeta.sourceHash)) {
        sourceHash = srcMeta.sourceHash;
      }
      renameSync(binary + temp, binary);
      writeMetaAtomic(metaPath, {
        origin: 'prebuilt',
        ...(sourceHash ? { sourceHash } : {}),
        platform: suffix,
        updatedAt: new Date().toISOString(),
      }, temp);
    } catch (error) {
      rmSync(binary + temp, { force: true });
      throw error;
    }
    return;
  }

  if (!existsSync(join(CRATE_DIR, 'Cargo.toml'))) {
    if (required) throw new Error(`riffet-index crate not found at ${CRATE_DIR}`);
    return;
  }

  const staticBuild = platform === 'linux' && (args.has('--static') || process.env.RIFFET_INDEX_STATIC === '1');
  const force = args.has('--force') || args.has('--source') || envBuild === 'source' || envBuild === 'force' || staticBuild;
  const sourceHash = computeIndexSourceHash(CRATE_DIR);

  if (!force && existsSync(binary)) {
    const meta = readMeta(metaPath);
    if (meta?.sourceHash === sourceHash) return;
  }

  const cargo = resolveCargoBin();
  if (!cargo) {
    const message = 'cargo is required to build riffet-index from source. Install Rust (https://rustup.rs) or add ~/.cargo/bin to PATH.';
    if (required) throw new Error(message);
    console.warn(`riffet-index: ${message} Falling back to legacy workspace engine.`);
    return;
  }

  const baseEnv = { ...process.env };
  if (cargo.extraPathDir) {
    baseEnv.PATH = `${cargo.extraPathDir}${delimiter}${baseEnv.PATH ?? ''}`;
  }
  if (platform === 'darwin') {
    baseEnv.MACOSX_DEPLOYMENT_TARGET = process.env.MACOSX_DEPLOYMENT_TARGET || '13.0';
  }

  const flagsEnv = process.env.CARGO_ENCODED_RUSTFLAGS
    ? process.env.CARGO_ENCODED_RUSTFLAGS.split('\x1f')
    : (process.env.RUSTFLAGS?.trim().split(/\s+/) ?? []);
  const run = (bin, cmdArgs, extraRustFlags = []) => execFileSync(bin, cmdArgs, {
    cwd: CRATE_DIR,
    stdio: 'inherit',
    env: {
      ...baseEnv,
      CARGO_ENCODED_RUSTFLAGS: [...flagsEnv, `--remap-path-prefix=${ROOT}=/riffet/`, ...extraRustFlags].filter(Boolean).join('\x1f'),
    },
  });

  const targetDir = join(CRATE_DIR, 'target');
  let target = '';
  const extraFlags = [];
  if (platform === 'darwin' && process.arch !== arch) {
    target = arch === 'x64' ? 'x86_64-apple-darwin' : 'aarch64-apple-darwin';
  } else if (staticBuild) {
    if (arch !== 'x64' && arch !== 'arm64') {
      throw new Error(`Static musl riffet-index build is only supported on x64 and arm64 (got ${arch}).`);
    }
    target = `${arch === 'x64' ? 'x86_64' : 'aarch64'}-unknown-linux-musl`;
    extraFlags.push('-C', 'target-feature=+crt-static');
    const ccEnvKey = `CC_${target.replaceAll('-', '_')}`;
    if (!baseEnv[ccEnvKey] && commandOnPath('musl-gcc', baseEnv.PATH)) {
      baseEnv[ccEnvKey] = 'musl-gcc';
    }
  }

  const lockArgs = existsSync(join(CRATE_DIR, 'Cargo.lock')) ? ['--locked'] : [];
  run(
    cargo.bin,
    ['build', ...lockArgs, '--release', '--bin', 'riffet-index', '--target-dir', targetDir, ...(target ? ['--target', target] : [])],
    extraFlags,
  );

  const built = join(targetDir, target, 'release', 'riffet-index');
  mkdirSync(dest, { recursive: true });
  try {
    copyFileSync(built, binary + temp);
    chmodSync(binary + temp, 0o755);
    if (platform === 'darwin') run('codesign', ['--force', '--sign', '-', binary + temp]);
    if (arch === process.arch) {
      execFileSync(binary + temp, ['version'], { stdio: 'ignore', timeout: 5_000 });
    }
    renameSync(binary + temp, binary);
    writeMetaAtomic(metaPath, {
      origin: 'source',
      sourceHash,
      platform: suffix,
      updatedAt: new Date().toISOString(),
    }, temp);
  } catch (error) {
    rmSync(binary + temp, { force: true });
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
