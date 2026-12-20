#!/usr/bin/env node
// Build and stage the generic `riffet_wg` userspace WireGuard proxy JNI library for Android.
//
// Usage:
//   node scripts/build-wg.mjs --android         build arm64-v8a & armeabi-v7a into netcap-api jniLibs
//   node scripts/build-wg.mjs --check           run `cargo check` for crates/riffet-wg
//   node scripts/build-wg.mjs --check --android verify staged .so files exist
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveCargoBin } from './native-build-lib.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const CRATE_DIR = join(ROOT, 'crates/riffet-wg');
const JNILIBS_DIR = join(ROOT, 'apps/mobile/features/netcap-api/src/androidMain/jniLibs');
const LIB_NAME = 'libriffet_wg.so';
const ANDROID_ABIS = ['arm64-v8a', 'armeabi-v7a'];
const REDUNDANT_STAGED_LIBS = ['libboringtun.so'];

function resolveAndroidNdk(env) {
  for (const key of ['ANDROID_NDK_HOME', 'ANDROID_NDK_ROOT', 'NDK_HOME']) {
    const candidate = env[key]?.trim();
    if (candidate && existsSync(candidate)) return candidate;
  }
  const sdkCandidates = [
    env.ANDROID_HOME?.trim(),
    env.ANDROID_SDK_ROOT?.trim(),
    join(homedir(), 'Android', 'Sdk'),
    join(homedir(), 'Android', 'sdk'),
  ].filter(Boolean);
  for (const sdk of sdkCandidates) {
    const ndkParent = join(sdk, 'ndk');
    if (!existsSync(ndkParent)) continue;
    try {
      const versions = readdirSync(ndkParent).sort().reverse();
      if (versions[0]) return join(ndkParent, versions[0]);
    } catch { /* ignore */ }
  }
  return undefined;
}

function commandOnPath(cmd, pathEnv = process.env.PATH ?? '') {
  return pathEnv.split(delimiter).filter(Boolean).some(dir => {
    try { return statSync(join(dir, cmd)).isFile(); } catch { return false; }
  });
}

function pruneRedundantLibs() {
  for (const abi of ANDROID_ABIS) {
    for (const name of REDUNDANT_STAGED_LIBS) {
      const file = join(JNILIBS_DIR, abi, name);
      if (existsSync(file)) {
        try { rmSync(file); } catch { /* ignore */ }
      }
    }
  }
}

function verifyStaged() {
  const missing = ANDROID_ABIS.filter(abi => {
    const file = join(JNILIBS_DIR, abi, LIB_NAME);
    return !existsSync(file) || statSync(file).size === 0;
  });
  if (missing.length) {
    console.error(`riffet-wg: missing staged JNI libraries for ${missing.join(', ')}; run 'node scripts/build-wg.mjs --android'.`);
    return false;
  }
  for (const abi of ANDROID_ABIS) {
    console.log(`riffet-wg: ok ${abi} -> ${join(JNILIBS_DIR, abi, LIB_NAME)}`);
  }
  return true;
}

function buildAndroid() {
  const cargo = resolveCargoBin();
  if (!cargo) throw new Error('cargo is required. Install Rust (https://rustup.rs).');
  const env = {
    ...process.env,
    ...(cargo.extraPathDir ? { PATH: `${cargo.extraPathDir}${delimiter}${process.env.PATH ?? ''}` } : {}),
  };
  const ndk = resolveAndroidNdk(env);
  if (!ndk) throw new Error('Android NDK not found. Set ANDROID_NDK_HOME or ANDROID_HOME.');
  const hasCargoNdk =
    commandOnPath('cargo-ndk', env.PATH) ||
    spawnSync(cargo.bin, ['ndk', '--version'], { env, stdio: 'ignore', timeout: 5_000 }).status === 0;
  if (!hasCargoNdk) throw new Error('cargo-ndk is required for --android.');

  const args = ['ndk'];
  for (const abi of ANDROID_ABIS) args.push('-t', abi);
  args.push('-o', JNILIBS_DIR, 'build', '--release', '--lib', '--manifest-path', join(CRATE_DIR, 'Cargo.toml'));

  console.log(`riffet-wg: cargo ndk ${ANDROID_ABIS.join(' ')} -> ${JNILIBS_DIR}`);
  execFileSync(cargo.bin, args, { cwd: CRATE_DIR, stdio: 'inherit', env: { ...env, ANDROID_NDK_HOME: ndk } });
  pruneRedundantLibs();
  if (!verifyStaged()) process.exit(1);
}

function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has('--check') && args.has('--android')) {
    if (!verifyStaged()) process.exit(1);
    return;
  }
  if (args.has('--check')) {
    const cargo = resolveCargoBin();
    if (!cargo) throw new Error('cargo is required.');
    const res = spawnSync(cargo.bin, ['check', '--manifest-path', join(CRATE_DIR, 'Cargo.toml'), '--lib'], { stdio: 'inherit' });
    if (res.status !== 0) process.exit(res.status ?? 1);
    return;
  }
  if (args.has('--android')) {
    buildAndroid();
    return;
  }
  console.log('Usage: node scripts/build-wg.mjs [--android] [--check]');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
