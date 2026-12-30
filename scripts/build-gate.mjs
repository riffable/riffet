#!/usr/bin/env node
import { chmodSync, copyFileSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeCrateTreeHash, isExecutable, readMeta, resolveCargoBin, writeMetaAtomic } from './native-build-lib.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const crate = join(root, 'crates/riffet-gate');

export function gateHash() {
  return computeCrateTreeHash([
    { dir: crate, fixedFiles: ['Cargo.toml', 'Cargo.lock'], subdirs: ['src'] },
  ]);
}

function build() {
  const suffix = `${process.platform}-${process.arch}`;
  const out = join(root, 'bin/gate', 'riffet-gate-' + suffix);
  const meta = out + '.meta.json';
  const hash = gateHash();
  if (process.argv.includes('--hash')) return console.log(hash);
  if (process.env.RIFFET_GATE_BUILD === 'skip') return;
  if (process.platform !== 'linux' && process.platform !== 'darwin') return;
  if (isExecutable(out) && readMeta(meta)?.sourceHash === hash && !process.argv.includes('--force')) return;
  const cargo = resolveCargoBin();
  if (!cargo && process.argv.includes('--from-build')) return console.warn('riffet-gate: cargo unavailable');
  if (!cargo) throw new Error('Rust toolchain required for riffet-gate');
  const env = { ...process.env, RIFFET_GATE_HASH: hash };
  if (cargo.extraPathDir) env.PATH = cargo.extraPathDir + ':' + env.PATH;
  execFileSync(cargo.bin, ['build', '--locked', '--offline', '--release', '--target-dir', 'target'], {
    cwd: crate,
    env,
    stdio: 'inherit',
  });
  if (gateHash() !== hash) throw new Error('riffet-gate sources changed during build');
  mkdirSync(dirname(out), { recursive: true });
  const pending = out + '.' + process.pid;
  try {
    copyFileSync(join(crate, 'target/release/riffet-gate'), pending);
    chmodSync(pending, 0o755);
    const version = JSON.parse(execFileSync(pending, ['version'], { encoding: 'utf8' }));
    if (version.service !== 'riffet-gate' || version.buildHash !== hash) {
      throw new Error('stale riffet-gate binary');
    }
    renameSync(pending, out);
    writeMetaAtomic(meta, { sourceHash: hash, origin: 'source', platform: suffix });
  } finally {
    rmSync(pending, { force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) build();
