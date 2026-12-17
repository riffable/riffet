#!/usr/bin/env node
// Compiles `apps/mobile/t2-daemon/src/riffet/t2/*.java` into a tiny standalone Dalvik dex
// (`bin/t2/riffet-t2.dex`) launched via `app_process / riffet.t2.T2Daemon` (R4/T2 virtual display).

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = join(root, 'apps/mobile/t2-daemon/src/riffet/t2');
const outDir = join(root, 'bin/t2');
const outDex = join(outDir, 'riffet-t2.dex');
const outSha = join(outDir, 'riffet-t2.dex.sha256');

function findAndroidSdk() {
  const candidates = [
    process.env.ANDROID_SDK_ROOT,
    process.env.ANDROID_HOME,
    join(homedir(), 'Android/Sdk'),
    join(homedir(), 'Library/Android/sdk'),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (existsSync(join(dir, 'platforms')) && existsSync(join(dir, 'build-tools'))) return dir;
  }
  throw new Error('Android SDK with platforms/ and build-tools/ not found. Set ANDROID_HOME.');
}

function highestVersionDir(parent, prefix = '') {
  const items = readdirSync(parent)
    .filter(name => name.startsWith(prefix))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  if (items.length === 0) throw new Error(`No entries in ${parent}`);
  return join(parent, items[items.length - 1]);
}

const sdk = findAndroidSdk();
const androidJar = join(highestVersionDir(join(sdk, 'platforms'), 'android-'), 'android.jar');
const d8Bin = join(highestVersionDir(join(sdk, 'build-tools')), process.platform === 'win32' ? 'd8.bat' : 'd8');
if (!existsSync(androidJar)) throw new Error(`android.jar missing: ${androidJar}`);
if (!existsSync(d8Bin)) throw new Error(`d8 missing: ${d8Bin}`);

const javaFiles = readdirSync(srcDir).filter(f => f.endsWith('.java')).sort().map(f => join(srcDir, f));
const work = mkdtempSync(join(tmpdir(), 'riffet-t2-build-'));
const classesDir = join(work, 'classes');
const dexOutDir = join(work, 'dex');
mkdirSync(classesDir, { recursive: true });
mkdirSync(dexOutDir, { recursive: true });

try {
  execFileSync('javac', [
    '--release', '8',
    '-classpath', androidJar,
    '-d', classesDir,
    ...javaFiles,
  ], { stdio: 'inherit' });

  const classFiles = readdirSync(join(classesDir, 'riffet/t2'))
    .filter(f => f.endsWith('.class'))
    .map(f => join(classesDir, 'riffet/t2', f));

  execFileSync(d8Bin, [
    '--min-api', '26',
    '--lib', androidJar,
    '--output', dexOutDir,
    ...classFiles,
  ], { stdio: 'inherit' });

  mkdirSync(outDir, { recursive: true });
  const builtDex = join(dexOutDir, 'classes.dex');
  copyFileSync(builtDex, outDex);
  const bytes = readFileSync(outDex);
  const sha = createHash('sha256').update(bytes).digest('hex');
  writeFileSync(outSha, `${sha}  riffet-t2.dex\n`);
  console.log(`Built ${outDex} (${bytes.length} bytes, sha256=${sha.slice(0, 12)})`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
