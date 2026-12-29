#!/usr/bin/env node
// Build and stage riffet-prose for Node-API, WebAssembly, JNI, Windows, and Apple platforms.
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeCrateTreeHash, isExecutable, readMeta, resolveCargoBin, writeMetaAtomic } from './native-build-lib.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const CRATE_DIR = join(ROOT, 'crates/riffet-prose');
const FIXED_HASH_FILES = ['Cargo.toml', 'Cargo.lock', 'build.rs', 'binding.c'];
const WASM_TARGET = 'wasm32-unknown-unknown';
const WEB_WASM_DEST = join(ROOT, 'apps/web/src/lib/generated/riffet_prose.wasm');
const ANDROID_JNILIBS_DIR = join(ROOT, 'apps/mobile/shared/src/androidMain/jniLibs');
const ANDROID_ABIS = ['arm64-v8a', 'armeabi-v7a', 'x86_64'];
const APPLE_TARGETS = ['aarch64-apple-darwin', 'aarch64-apple-ios', 'aarch64-apple-ios-sim'];

function proseHashSpecs(crateDir = CRATE_DIR) {
  return [
    { dir: crateDir, fixedFiles: FIXED_HASH_FILES, subdirs: ['src', 'include'] },
  ];
}

/** Deterministic SHA-256 over every file that affects `riffet-prose`, matching `crates/riffet-prose/build.rs`. */
export function computeProseSourceHash(crateDir = CRATE_DIR) {
  return computeCrateTreeHash(proseHashSpecs(crateDir));
}

// Inspect the build hash exported by nativeBuildHash in the actual JNI library.
// A cached manifest can outlive a copied or partially rebuilt .so.
function androidLibraryFresh(abi, sourceHash) {
  const file = join(ANDROID_JNILIBS_DIR, abi, 'libriffet_prose.so');
  return existsSync(file) && readFileSync(file).includes(sourceHash + '\0');
}

function commandOnPath(cmd, pathEnv = process.env.PATH ?? '') {
  return pathEnv.split(delimiter).filter(Boolean).some(dir => isExecutable(join(dir, cmd)));
}

function hasWasm32Target(env) {
  try {
    const res = spawnSync('rustup', ['target', 'list', '--installed'], {
      encoding: 'utf8',
      env,
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (res.status === 0 && typeof res.stdout === 'string') {
      if (res.stdout.split(/\r?\n/).some(line => line.trim() === WASM_TARGET)) return true;
    }
  } catch { /* fall through to sysroot probe */ }
  try {
    const res = spawnSync('rustc', ['--print', 'sysroot'], {
      encoding: 'utf8',
      env,
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const sysroot = res.status === 0 ? res.stdout.trim() : '';
    if (sysroot && existsSync(join(sysroot, 'lib', 'rustlib', WASM_TARGET))) return true;
  } catch { /* ignore */ }
  return false;
}

function resolveAndroidNdk(env) {
  for (const key of ['ANDROID_NDK_HOME', 'ANDROID_NDK_ROOT', 'NDK_HOME']) {
    const candidate = env[key]?.trim();
    if (candidate && existsSync(candidate)) return candidate;
  }
  for (const sdkKey of ['ANDROID_HOME', 'ANDROID_SDK_ROOT']) {
    const sdk = env[sdkKey]?.trim();
    if (!sdk) continue;
    const ndkParent = join(sdk, 'ndk');
    if (!existsSync(ndkParent)) continue;
    try {
      const versions = readdirSync(ndkParent).sort().reverse();
      if (versions[0]) return join(ndkParent, versions[0]);
    } catch { /* ignore */ }
  }
  return undefined;
}

function atomicCopyFile(src, dest, tempSuffix, mode) {
  mkdirSync(dirname(dest), { recursive: true });
  const staged = dest + tempSuffix;
  try {
    copyFileSync(src, staged);
    if (mode !== undefined) chmodSync(staged, mode);
    renameSync(staged, dest);
  } catch (error) {
    rmSync(staged, { force: true });
    throw error;
  }
}

function printHelp() {
  console.log([
    'Usage: node scripts/build-prose.mjs [options]',
    '',
    'Options:',
    '  --check        inspect whether staged binaries exist and match the current source hash',
    '  --force        rebuild even when staged binaries match the current source hash',
    '  --source       alias for --force',
    '  --from-build   copy from RIFFET_PROSE_PREBUILT when set, otherwise build normally',
    '  --wasm-only    build only riffet_prose.wasm for Web (requires wasm32-unknown-unknown)',
    '  --jni          build host JNI cdylib (.so, .dylib, or .dll) into bin/prose',
    '  --windows      build the MSVC C-ABI riffet_prose.dll and its import library when emitted',
    '  --xcframework  (macOS) build RiffetProse.xcframework for macOS, iOS, and iOS Simulator',
    '  --android      build Android JNI libraries (arm64-v8a/armeabi-v7a/x86_64) via cargo-ndk',
    '  -h, --help     show this help',
    '',
    'Environment:',
    '  RIFFET_PROSE_BUILD=skip|source|force  skip or force source rebuild',
    '  RIFFET_PROSE_ARCH=<arch>              target arch (x64 or arm64 for macOS and Windows)',
    '  RIFFET_PROSE_DIST=<dir>               output directory (default: bin/prose)',
    '  RIFFET_PROSE_PREBUILT=<dir>           prebuilt binary directory used with --from-build',
    '  NODE_INCLUDE_DIR=<dir>                directory containing node_api.h',
    '  MACOSX_DEPLOYMENT_TARGET=<ver>        macOS deployment target (default: 13.0)',
    '  IPHONEOS_DEPLOYMENT_TARGET=<ver>      iOS deployment target for --xcframework (default: 16.0)',
    '  ANDROID_NDK_HOME=<dir>                Android NDK path for --android',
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
  const wasmOnly = args.has('--wasm-only');
  const wantJni = args.has('--jni');
  const wantWindows = args.has('--windows');
  const wantXcframework = args.has('--xcframework');
  const wantAndroid = args.has('--android');
  const envBuild = (process.env.RIFFET_PROSE_BUILD ?? '').trim().toLowerCase();
  if (!checkOnly && (envBuild === 'skip' || envBuild === '0' || envBuild === 'false')) {
    console.log('riffet-prose: skipped (RIFFET_PROSE_BUILD=skip)');
    return;
  }

  const platform = process.platform;
  const windowsJni = platform === 'win32' && wantJni;
  const requestedArch = process.env.RIFFET_PROSE_ARCH?.trim();
  const arch = requestedArch || process.arch;
  const musl = platform === 'linux' && !process.report.getReport().header.glibcVersionRuntime;
  const suffix = `${platform}-${arch}${musl ? '-musl' : ''}`;
  const dest = process.env.RIFFET_PROSE_DIST || join(ROOT, 'bin/prose');
  const addon = join(dest, `riffet-prose-${suffix}.node`);
  const metaPath = join(dest, `riffet-prose-${suffix}.meta.json`);
  const wasmBinDest = join(dest, 'riffet_prose.wasm');
  const wasmMetaPath = join(dest, 'riffet_prose.wasm.meta.json');
  const temp = `.${process.pid}.tmp`;

  if (checkOnly && wantAndroid && !wantWindows) {
    const sourceHash = computeProseSourceHash();
    const abis = existsSync(ANDROID_JNILIBS_DIR) ? readdirSync(ANDROID_JNILIBS_DIR)
      .filter(abi => existsSync(join(ANDROID_JNILIBS_DIR, abi, 'libriffet_prose.so'))) : [];
    const stale = abis.filter(abi => !androidLibraryFresh(abi, sourceHash));
    if (!abis.length || stale.length) {
      console.error(`riffet-prose: ${stale.length ? 'stale JNI libraries for ' + stale.join(', ') : 'no JNI libraries'}. Run pnpm build:prose --android`);
      process.exitCode = 1;
    }
    return;
  }

  if (checkOnly && !wantWindows && !windowsJni) {
    const addonExists = existsSync(addon);
    const wasmExists = existsSync(wasmBinDest);
    const webWasmExists = existsSync(WEB_WASM_DEST);
    const meta = readMeta(metaPath);
    const wasmMeta = readMeta(wasmMetaPath);
    const sourceHash = existsSync(CRATE_DIR) ? computeProseSourceHash(CRATE_DIR) : '';
    const addonFresh = addonExists && Boolean(sourceHash) && meta?.sourceHash === sourceHash;
    const wasmFresh = wasmExists && webWasmExists && Boolean(sourceHash) && wasmMeta?.sourceHash === sourceHash;
    const checkCargo = resolveCargoBin();
    const checkEnv = checkCargo?.extraPathDir
      ? { ...process.env, PATH: `${checkCargo.extraPathDir}${delimiter}${process.env.PATH ?? ''}` }
      : process.env;
    const wasmRequired = wasmOnly || hasWasm32Target(checkEnv);
    const fresh = wasmOnly ? wasmFresh : (addonFresh && (!wasmRequired || wasmFresh));
    console.log(JSON.stringify({
      platform: suffix,
      fresh,
      addon: { path: addon, exists: addonExists, fresh: addonFresh },
      wasm: { path: wasmBinDest, webPath: WEB_WASM_DEST, exists: wasmExists, webExists: webWasmExists, fresh: wasmFresh, required: wasmRequired },
      sourceHash,
      meta: meta ?? null,
      wasmMeta: wasmMeta ?? null,
    }, null, 2));
    if (!fresh) process.exit(1);
    return;
  }

  const prebuilt = process.env.RIFFET_PROSE_PREBUILT?.trim();
  if (fromBuild && prebuilt && !wantWindows && !windowsJni) {
    mkdirSync(dest, { recursive: true });
    const srcAddon = join(prebuilt, basename(addon));
    if (!wasmOnly) {
      if (!existsSync(srcAddon)) {
        throw new Error(`Prebuilt native prose addon not found: ${srcAddon}`);
      }
      atomicCopyFile(srcAddon, addon, temp, 0o755);
      const srcMeta = readMeta(join(prebuilt, basename(metaPath)));
      const sourceHash = typeof srcMeta?.sourceHash === 'string' && /^[0-9a-f]{64}$/i.test(srcMeta.sourceHash)
        ? srcMeta.sourceHash.toLowerCase()
        : undefined;
      writeMetaAtomic(metaPath, {
        origin: 'prebuilt',
        ...(sourceHash ? { sourceHash } : {}),
        platform: suffix,
        updatedAt: new Date().toISOString(),
      }, temp);
    }
    const srcWasm = join(prebuilt, 'riffet_prose.wasm');
    if (existsSync(srcWasm)) {
      atomicCopyFile(srcWasm, wasmBinDest, temp, 0o644);
      atomicCopyFile(srcWasm, WEB_WASM_DEST, temp, 0o644);
      const srcWasmMeta = readMeta(join(prebuilt, basename(wasmMetaPath)));
      const sourceHash = typeof srcWasmMeta?.sourceHash === 'string' && /^[0-9a-f]{64}$/i.test(srcWasmMeta.sourceHash)
        ? srcWasmMeta.sourceHash.toLowerCase()
        : undefined;
      writeMetaAtomic(wasmMetaPath, {
        origin: 'prebuilt',
        ...(sourceHash ? { sourceHash } : {}),
        target: WASM_TARGET,
        updatedAt: new Date().toISOString(),
      }, temp);
    } else if (wasmOnly) {
      throw new Error(`Prebuilt riffet_prose.wasm not found: ${srcWasm}`);
    }
    return;
  }

  if (!existsSync(join(CRATE_DIR, 'Cargo.toml'))) {
    throw new Error(`riffet-prose crate not found at ${CRATE_DIR}`);
  }

  const runDefault = !wasmOnly && !wantXcframework && !wantAndroid && !wantWindows && !windowsJni;
  const needsUnixBuild = runDefault || (wantJni && !wantWindows && !windowsJni);
  if (needsUnixBuild && !['darwin', 'linux'].includes(platform)) return;
  if (needsUnixBuild && platform === 'linux' && requestedArch && arch !== process.arch) {
    throw new Error(`Cross-compiling riffet-prose on Linux is not supported (RIFFET_PROSE_ARCH=${arch}, host is ${process.arch}).`);
  }
  if (needsUnixBuild && platform === 'darwin' && arch !== 'x64' && arch !== 'arm64') {
    throw new Error(`Unsupported macOS architecture for riffet-prose (RIFFET_PROSE_ARCH=${arch}; expected x64 or arm64).`);
  }

  const force = args.has('--force') || args.has('--source') || envBuild === 'source' || envBuild === 'force';
  const sourceHash = computeProseSourceHash(CRATE_DIR);
  const lockArgs = existsSync(join(CRATE_DIR, 'Cargo.lock')) ? ['--locked'] : [];
  const targetDir = join(CRATE_DIR, 'target');

  let cargo;
  let baseEnv;
  const ensureCargoEnv = () => {
    if (cargo && baseEnv) return { cargo, baseEnv };
    cargo = resolveCargoBin();
    if (!cargo) {
      throw new Error('cargo is required to build riffet-prose from source. Install Rust (https://rustup.rs) or add ~/.cargo/bin to PATH.');
    }
    baseEnv = { ...process.env };
    if (cargo.extraPathDir) {
      baseEnv.PATH = `${cargo.extraPathDir}${delimiter}${baseEnv.PATH ?? ''}`;
    }
    if (platform === 'darwin') {
      baseEnv.MACOSX_DEPLOYMENT_TARGET = process.env.MACOSX_DEPLOYMENT_TARGET || '13.0';
    }
    return { cargo, baseEnv };
  };

  const flagsEnv = process.env.CARGO_ENCODED_RUSTFLAGS
    ? process.env.CARGO_ENCODED_RUSTFLAGS.split('\x1f')
    : (process.env.RUSTFLAGS?.trim().split(/\s+/) ?? []);

  const run = (bin, cmdArgs, extraRustFlags = [], extraEnv = {}) => {
    const envObj = baseEnv ?? process.env;
    return execFileSync(bin, cmdArgs, {
      cwd: CRATE_DIR,
      stdio: 'inherit',
      env: {
        ...envObj,
        ...extraEnv,
        CARGO_ENCODED_RUSTFLAGS: [...flagsEnv, `--remap-path-prefix=${ROOT}=/riffet/`, ...extraRustFlags].filter(Boolean).join('\x1f'),
      },
    });
  };

  const buildNativeAddon = () => {
    if (!force && existsSync(addon)) {
      const meta = readMeta(metaPath);
      if (meta?.sourceHash === sourceHash) return;
    }

    const { cargo: resolvedCargo } = ensureCargoEnv();
    const node = [process.env.NODE_INCLUDE_DIR, resolve(dirname(process.execPath), '../include/node'), '/usr/include/node', '/usr/local/include/node']
      .find(dir => dir && existsSync(join(dir, 'node_api.h')));
    if (!node) throw new Error('Node headers missing. Set NODE_INCLUDE_DIR to the directory containing node_api.h.');

    const bindingSource = join(CRATE_DIR, 'binding.c');
    if (!existsSync(bindingSource)) {
      throw new Error(`riffet-prose N-API binding source missing: ${bindingSource}`);
    }

    const target = platform === 'darwin' && process.arch !== arch
      ? (arch === 'x64' ? 'x86_64-apple-darwin' : 'aarch64-apple-darwin')
      : '';
    const release = join(targetDir, target, 'release');

    run(resolvedCargo.bin, ['build', ...lockArgs, '--release', '--lib', '--features', 'node-preview', '--target-dir', targetDir, ...(target ? ['--target', target] : [])]);

    mkdirSync(dest, { recursive: true });
    const includeDir = join(CRATE_DIR, 'include');
    const includeFlags = existsSync(includeDir) ? ['-I', includeDir] : [];
    const linkFlags = platform === 'darwin'
      ? ['-arch', arch === 'x64' ? 'x86_64' : 'arm64', '-bundle', '-undefined', 'dynamic_lookup', '-Wl,-dead_strip']
      : ['-shared', '-Wl,--gc-sections', '-Wl,--exclude-libs,ALL', '-s', '-ldl', '-lpthread', '-lm'];

    try {
      run(process.env.CC || 'cc', [
        '-O2',
        '-fPIC',
        '-I',
        node,
        ...includeFlags,
        'binding.c',
        join(release, 'libriffet_prose.a'),
        ...linkFlags,
        '-o',
        addon + temp,
      ]);
      chmodSync(addon + temp, 0o755);
      if (platform === 'darwin') run('codesign', ['--force', '--sign', '-', addon + temp]);
      renameSync(addon + temp, addon);
      writeMetaAtomic(metaPath, {
        origin: 'source',
        sourceHash,
        platform: suffix,
        updatedAt: new Date().toISOString(),
      }, temp);
    } catch (error) {
      rmSync(addon + temp, { force: true });
      throw error;
    }
  };

  const buildWasm = ({ required }) => {
    if (!force && existsSync(wasmBinDest) && existsSync(WEB_WASM_DEST)) {
      const wasmMeta = readMeta(wasmMetaPath);
      if (wasmMeta?.sourceHash === sourceHash) return;
    }

    const { cargo: resolvedCargo, baseEnv: env } = ensureCargoEnv();
    if (!hasWasm32Target(env)) {
      if (required) {
        throw new Error(`Rust target ${WASM_TARGET} is not installed. Run \`rustup target add ${WASM_TARGET}\` first.`);
      }
      console.log(`riffet-prose: ${WASM_TARGET} target not installed; skipping wasm build.`);
      return;
    }

    run(
      resolvedCargo.bin,
      ['build', ...lockArgs, '--release', '--target', WASM_TARGET, '--lib', '--target-dir', targetDir],
      ['-C', 'panic=abort'],
    );
    const builtWasm = join(targetDir, WASM_TARGET, 'release', 'riffet_prose.wasm');
    if (!existsSync(builtWasm)) {
      throw new Error(`Expected wasm output not found at ${builtWasm}`);
    }

    mkdirSync(dest, { recursive: true });
    atomicCopyFile(builtWasm, wasmBinDest, temp, 0o644);
    atomicCopyFile(builtWasm, WEB_WASM_DEST, temp, 0o644);
    writeMetaAtomic(wasmMetaPath, {
      origin: 'source',
      sourceHash,
      target: WASM_TARGET,
      updatedAt: new Date().toISOString(),
    }, temp);
  };

  const buildWindowsLibrary = () => {
    const windowsArch = requestedArch || (platform === 'win32' ? process.arch : 'x64');
    if (windowsArch !== 'x64' && windowsArch !== 'arm64') {
      throw new Error(`Unsupported Windows architecture for riffet-prose: ${windowsArch} (expected x64 or arm64).`);
    }
    const target = `${windowsArch === 'arm64' ? 'aarch64' : 'x86_64'}-pc-windows-msvc`;
    const libName = 'riffet_prose.dll';
    const dll = join(dest, libName);
    const dllMetaPath = `${dll}.meta.json`;
    const features = windowsJni ? ['jni-bridge'] : [];
    const meta = readMeta(dllMetaPath);
    // The C-ABI and JNI builds share the staged filename across architectures.
    const staticCrt = !windowsJni;
    const fresh = existsSync(dll) && meta?.sourceHash === sourceHash && meta.target === target
      && meta.staticCrt === staticCrt
      && JSON.stringify(meta.features) === JSON.stringify(features);
    if (checkOnly) {
      console.log(JSON.stringify({ target, fresh, dll, sourceHash, meta: meta ?? null }, null, 2));
      if (!fresh) process.exitCode = 1;
      return;
    }
    if (fresh && !force) return;

    const { cargo: resolvedCargo } = ensureCargoEnv();
    const featureArgs = windowsJni ? ['--features', 'jni-bridge'] : [];
    run(resolvedCargo.bin, [
      'build', ...lockArgs, '--release', '--lib', '--target', target, '--target-dir', targetDir, ...featureArgs,
    ], staticCrt ? ['-Ctarget-feature=+crt-static'] : []);
    const builtDll = join(targetDir, target, 'release', libName);
    if (!existsSync(builtDll)) throw new Error(`Expected Windows DLL not found at ${builtDll}`);

    // MSVC's import library is distinct from the Rust static library (riffet_prose.lib).
    rmSync(dllMetaPath, { force: true });
    if (existsSync(`${builtDll}.lib`)) {
      atomicCopyFile(`${builtDll}.lib`, `${dll}.lib`, temp);
    } else {
      rmSync(`${dll}.lib`, { force: true });
    }
    atomicCopyFile(builtDll, dll, temp);
    writeMetaAtomic(dllMetaPath, {
      origin: 'source',
      sourceHash,
      platform: `win32-${windowsArch}`,
      target,
      staticCrt,
      features,
      updatedAt: new Date().toISOString(),
    }, temp);
  };

  const buildHostJni = () => {
    if (platform === 'win32') {
      buildWindowsLibrary();
      return;
    }
    const libName = platform === 'darwin' ? 'libriffet_prose.dylib' : 'libriffet_prose.so';
    const jniDest = join(dest, libName);
    const jniMetaPath = join(dest, `${libName}.meta.json`);
    if (!force && existsSync(jniDest)) {
      const jniMeta = readMeta(jniMetaPath);
      if (jniMeta?.sourceHash === sourceHash) return;
    }

    const { cargo: resolvedCargo } = ensureCargoEnv();
    const target = platform === 'darwin' && process.arch !== arch
      ? (arch === 'x64' ? 'x86_64-apple-darwin' : 'aarch64-apple-darwin')
      : '';
    run(resolvedCargo.bin, [
      'build',
      ...lockArgs,
      '--release',
      '--lib',
      '--features',
      'jni-bridge',
      '--target-dir',
      targetDir,
      ...(target ? ['--target', target] : []),
    ]);

    const builtLib = join(targetDir, target, 'release', libName);
    if (!existsSync(builtLib)) {
      throw new Error(`Expected JNI library not found at ${builtLib}`);
    }

    mkdirSync(dest, { recursive: true });
    try {
      copyFileSync(builtLib, jniDest + temp);
      chmodSync(jniDest + temp, 0o755);
      if (platform === 'darwin') run('codesign', ['--force', '--sign', '-', jniDest + temp]);
      renameSync(jniDest + temp, jniDest);
      writeMetaAtomic(jniMetaPath, {
        origin: 'source',
        sourceHash,
        platform: suffix,
        features: ['jni-bridge'],
        updatedAt: new Date().toISOString(),
      }, temp);
    } catch (error) {
      rmSync(jniDest + temp, { force: true });
      throw error;
    }
  };

  const buildXcframework = () => {
    if (platform !== 'darwin') {
      throw new Error('--xcframework is only supported on macOS.');
    }
    const xcOut = join(dest, 'RiffetProse.xcframework');
    const xcMetaPath = join(dest, 'RiffetProse.xcframework.meta.json');
    if (!force && existsSync(xcOut)) {
      const xcMeta = readMeta(xcMetaPath);
      if (xcMeta?.sourceHash === sourceHash) return;
    }

    const { cargo: resolvedCargo } = ensureCargoEnv();
    const includeDir = join(CRATE_DIR, 'include');
    if (!existsSync(includeDir)) {
      throw new Error(`C header directory missing for XCFramework: ${includeDir}`);
    }

    const iosDeploymentTarget = process.env.IPHONEOS_DEPLOYMENT_TARGET || '16.0';
    const xcArgs = ['-create-xcframework'];
    for (const appleTarget of APPLE_TARGETS) {
      const extraEnv = appleTarget.includes('ios') ? { IPHONEOS_DEPLOYMENT_TARGET: iosDeploymentTarget } : {};
      run(resolvedCargo.bin, ['build', ...lockArgs, '--release', '--lib', '--target', appleTarget, '--target-dir', targetDir], [], extraEnv);
      const staticLib = join(targetDir, appleTarget, 'release', 'libriffet_prose.a');
      if (!existsSync(staticLib)) {
        throw new Error(`Expected static library not found at ${staticLib}`);
      }
      xcArgs.push('-library', staticLib, '-headers', includeDir);
    }

    mkdirSync(dest, { recursive: true });
    const stagedXc = join(dest, `RiffetProse.${process.pid}.tmp.xcframework`);
    rmSync(stagedXc, { recursive: true, force: true });
    try {
      run('xcodebuild', [...xcArgs, '-output', stagedXc]);
      rmSync(xcOut, { recursive: true, force: true });
      renameSync(stagedXc, xcOut);
      writeMetaAtomic(xcMetaPath, {
        origin: 'source',
        sourceHash,
        targets: APPLE_TARGETS,
        updatedAt: new Date().toISOString(),
      }, temp);
    } catch (error) {
      rmSync(stagedXc, { recursive: true, force: true });
      throw error;
    }
  };

  const buildAndroid = () => {
    if (!force && ANDROID_ABIS.every(abi => androidLibraryFresh(abi, sourceHash))) return;

    const { cargo: resolvedCargo, baseEnv: env } = ensureCargoEnv();
    const ndk = resolveAndroidNdk(env);
    if (!ndk) {
      throw new Error('Android NDK not found. Set ANDROID_NDK_HOME (or install NDK under ANDROID_HOME/ndk).');
    }
    const hasCargoNdk = commandOnPath('cargo-ndk', env.PATH) ||
      spawnSync(resolvedCargo.bin, ['ndk', '--version'], { env, stdio: 'ignore', timeout: 5_000 }).status === 0;
    if (!hasCargoNdk) {
      throw new Error('cargo-ndk is required for --android builds. Install it with `cargo install cargo-ndk`.');
    }

    mkdirSync(ANDROID_JNILIBS_DIR, { recursive: true });
    mkdirSync(dest, { recursive: true });
    const ndkArgs = ['ndk'];
    for (const abi of ANDROID_ABIS) ndkArgs.push('-t', abi);
    ndkArgs.push(
      '-o',
      ANDROID_JNILIBS_DIR,
      'build',
      ...lockArgs,
      '--release',
      '--lib',
      '--features',
      'jni-bridge',
      '--target-dir',
      targetDir,
    );
    run(resolvedCargo.bin, ndkArgs, [], { ANDROID_NDK_HOME: ndk });
    for (const abi of ANDROID_ABIS) {
      if (!androidLibraryFresh(abi, sourceHash)) throw new Error(`riffet-prose: stale JNI output for ${abi}`);
    }
  };

  if (wantWindows) {
    buildWindowsLibrary();
    return;
  }
  if (checkOnly && windowsJni) {
    buildHostJni();
    return;
  }
  if (runDefault) {
    buildNativeAddon();
    buildWasm({ required: false });
  } else if (wasmOnly) {
    buildWasm({ required: true });
  }
  if (wantJni) buildHostJni();
  if (wantXcframework) buildXcframework();
  if (wantAndroid) buildAndroid();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
