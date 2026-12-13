#!/usr/bin/env node
// Build the Node-API binding and the task host from the same Rust sources.
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { accessSync, chmodSync, constants, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const CRATE_DIR = join(ROOT, 'crates/riffet-process');
const FIXED_HASH_FILES = ['Cargo.toml', 'Cargo.lock', 'build.rs', 'binding.c', 'port.c'];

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

/** Deterministic SHA-256 over every file that affects the native process addon and task host. */
export function computeProcessSourceHash(crateDir = CRATE_DIR) {
  const files = [];
  for (const fixed of FIXED_HASH_FILES) {
    if (existsSync(join(crateDir, fixed))) files.push(fixed);
  }
  collectSourceFiles(join(crateDir, 'src'), crateDir, files);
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

function isExecutable(candidate) {
  if (!candidate || !existsSync(candidate)) return false;
  try {
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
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

function readMeta(metaPath) {
  try {
    return JSON.parse(readFileSync(metaPath, 'utf8'));
  } catch {
    return undefined;
  }
}

function writeMetaAtomic(metaPath, payload, tempSuffix) {
  const tmp = `${metaPath}${tempSuffix}`;
  try {
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`);
    renameSync(tmp, metaPath);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

function printHelp() {
  console.log([
    'Usage: node scripts/build-process.mjs [options]',
    '',
    'Options:',
    '  --check        inspect whether staged binaries exist and match the current source hash',
    '  --force        rebuild even when staged binaries match the current source hash',
    '  --source       alias for --force',
    '  --static-task  (Linux) build riffet-task statically against musl with +crt-static',
    '  --from-build   copy from RIFFET_PROCESS_PREBUILT when set, otherwise build normally',
    '  -h, --help     show this help',
    '',
    'Environment:',
    '  RIFFET_PROCESS_BUILD=skip      skip building and exit 0',
    '  RIFFET_PROCESS_ARCH=<arch>     target arch (cross-compile supported on macOS only)',
    '  RIFFET_PROCESS_DIST=<dir>      output directory (default: bin/process)',
    '  RIFFET_PROCESS_PREBUILT=<dir>  prebuilt binary directory used with --from-build',
    '  RIFFET_TASK_STATIC=1           (Linux) equivalent to --static-task',
    '  NODE_INCLUDE_DIR=<dir>         directory containing node_api.h',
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
  const envBuild = (process.env.RIFFET_PROCESS_BUILD ?? '').trim().toLowerCase();
  if (!checkOnly && (envBuild === 'skip' || envBuild === '0' || envBuild === 'false')) {
    console.log('riffet-process: skipped (RIFFET_PROCESS_BUILD=skip)');
    return;
  }

  const platform = process.platform;
  if (!['darwin', 'linux'].includes(platform)) return;

  const requestedArch = process.env.RIFFET_PROCESS_ARCH?.trim();
  const arch = requestedArch || process.arch;
  if (platform === 'linux' && requestedArch && arch !== process.arch) {
    throw new Error(`Cross-compiling riffet-process on Linux is not supported (RIFFET_PROCESS_ARCH=${arch}, host is ${process.arch}).`);
  }

  const musl = platform === 'linux' && !process.report.getReport().header.glibcVersionRuntime;
  const suffix = `${platform}-${arch}${musl ? '-musl' : ''}`;
  const dest = process.env.RIFFET_PROCESS_DIST || join(ROOT, 'bin/process');
  const addon = join(dest, `riffet-process-${suffix}.node`);
  const host = join(dest, `riffet-task-${suffix}`);
  const metaPath = join(dest, `riffet-process-${suffix}.meta.json`);
  const temp = `.${process.pid}.tmp`;

  if (checkOnly) {
    const addonExists = existsSync(addon);
    const hostExists = existsSync(host);
    const meta = readMeta(metaPath);
    const sourceHash = existsSync(CRATE_DIR) ? computeProcessSourceHash(CRATE_DIR) : '';
    const fresh = addonExists && hostExists && Boolean(sourceHash) && meta?.sourceHash === sourceHash;
    console.log(JSON.stringify({
      platform: suffix,
      fresh,
      addon: { path: addon, exists: addonExists },
      host: { path: host, exists: hostExists },
      sourceHash,
      meta: meta ?? null,
    }, null, 2));
    if (!fresh) process.exit(1);
    return;
  }

  const prebuilt = process.env.RIFFET_PROCESS_PREBUILT?.trim();
  if (fromBuild && prebuilt) {
    mkdirSync(dest, { recursive: true });
    try {
      for (const item of [addon, host]) {
        const src = join(prebuilt, basename(item));
        if (!existsSync(src)) {
          throw new Error(`Prebuilt native process binary not found: ${src}`);
        }
        copyFileSync(src, item + temp);
        chmodSync(item + temp, 0o755);
        renameSync(item + temp, item);
      }
      writeMetaAtomic(metaPath, {
        origin: 'prebuilt',
        platform: suffix,
        updatedAt: new Date().toISOString(),
      }, temp);
    } catch (error) {
      for (const item of [addon, host]) rmSync(item + temp, { force: true });
      throw error;
    }
    return;
  }

  const staticTask = platform === 'linux' && (args.has('--static-task') || process.env.RIFFET_TASK_STATIC === '1');
  const force = args.has('--force') || args.has('--source') || envBuild === 'source' || envBuild === 'force' || staticTask;
  const sourceHash = computeProcessSourceHash(CRATE_DIR);

  if (!force && existsSync(addon) && existsSync(host)) {
    const meta = readMeta(metaPath);
    if (meta?.sourceHash === sourceHash) {
      return;
    }
  }

  const cargo = resolveCargoBin();
  if (!cargo) {
    throw new Error('cargo is required to build riffet-process from source. Install Rust (https://rustup.rs) or add ~/.cargo/bin to PATH.');
  }

  const node = [process.env.NODE_INCLUDE_DIR, resolve(dirname(process.execPath), '../include/node'), '/usr/include/node', '/usr/local/include/node']
    .find(dir => dir && existsSync(join(dir, 'node_api.h')));
  if (!node) throw new Error('Node headers missing. Set NODE_INCLUDE_DIR to the directory containing node_api.h.');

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
  const target = platform === 'darwin' && process.arch !== arch
    ? (arch === 'x64' ? 'x86_64-apple-darwin' : 'aarch64-apple-darwin')
    : '';
  const release = join(targetDir, target, 'release');
  let hostBuilt;

  if (staticTask) {
    if (arch !== 'x64' && arch !== 'arm64') {
      throw new Error(`Static musl riffet-task build is only supported on x64 and arm64 (got ${arch}).`);
    }
    const muslTarget = `${arch === 'x64' ? 'x86_64' : 'aarch64'}-unknown-linux-musl`;
    run(cargo.bin, ['build', '--locked', '--release', '--lib', '--target-dir', targetDir]);
    run(
      cargo.bin,
      ['build', '--locked', '--release', '--bin', 'riffet-task', '--target-dir', targetDir, '--target', muslTarget],
      ['-C', 'target-feature=+crt-static'],
    );
    hostBuilt = join(targetDir, muslTarget, 'release', 'riffet-task');
  } else {
    run(cargo.bin, ['build', '--locked', '--release', '--target-dir', targetDir, ...(target ? ['--target', target] : [])]);
    hostBuilt = join(release, 'riffet-task');
  }

  mkdirSync(dest, { recursive: true });
  const flags = platform === 'darwin'
    ? ['-arch', arch === 'x64' ? 'x86_64' : 'arm64', '-bundle', '-undefined', 'dynamic_lookup', '-Wl,-dead_strip']
    : ['-shared', '-Wl,--gc-sections', '-Wl,--exclude-libs,ALL', '-s', '-ldl', '-lpthread', '-lm'];

  try {
    run(process.env.CC || 'cc', ['-O2', '-fPIC', '-I', node, 'binding.c', join(release, 'libriffet_process.a'), ...flags, '-o', addon + temp]);
    copyFileSync(hostBuilt, host + temp);
    for (const file of [addon, host]) {
      chmodSync(file + temp, 0o755);
      if (platform === 'darwin') run('codesign', ['--force', '--sign', '-', file + temp]);
      renameSync(file + temp, file);
    }
    writeMetaAtomic(metaPath, {
      origin: 'source',
      sourceHash,
      platform: suffix,
      updatedAt: new Date().toISOString(),
    }, temp);
  } catch (error) {
    for (const file of [addon, host]) rmSync(file + temp, { force: true });
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
