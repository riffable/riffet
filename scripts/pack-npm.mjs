#!/usr/bin/env node
// Stages and packs the `riffet` npm package from an existing dist/ (run `pnpm build` first):
//
//   RIFFET_PUBLIC_BUILD=1 pnpm build
//   pnpm pack:npm            # build/npm/ and build/npm/riffet-<version>.tgz
//   npm publish build/npm    # by a maintainer, after inspecting `tar tzf` of the tarball
//
// The package carries dist/ (without source maps), the `riffet` launcher and the legal files;
// its dependencies are exactly what dist/ loads at runtime (dist/runtime-package.json, the same
// manifest the macOS App payload installs). dist/ embeds the build identity, so a build that
// recorded this machine's checkout path (sourceRoot) is refused: build with RIFFET_PUBLIC_BUILD=1.
// A vendor left out with RIFFET_EXCLUDED_VENDORS must also be left out of that build; to verify
// it, run `RIFFET_ARTIFACT_DENYLIST=... node scripts/check-public-artifacts.mjs build/npm`
// (without markers that script exits 2 by design, so it is not run here).
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'build/npm');
const read = (path) => JSON.parse(readFileSync(join(root, path), 'utf8'));
const fail = (message) => { console.error(`pack-npm: ${message}`); process.exit(1); };

const project = read('package.json');
let runtime, info;
try { runtime = read('dist/runtime-package.json'); info = read('dist/build-info.json'); }
catch { fail('dist/ is missing or incomplete; run `RIFFET_PUBLIC_BUILD=1 pnpm build` first.'); }
if (info.sourceRoot) fail('dist/ was built with a source checkout path; rebuild with RIFFET_PUBLIC_BUILD=1 so the package carries no build-machine path.');
if (runtime.version !== project.version) fail(`dist/ was built for ${runtime.version}, but package.json is ${project.version}; rebuild.`);
// The command line is dist/cli.js; scripts/riffet.mjs only runs it.
for (const name of ['commander', '@clack/prompts']) if (!runtime.dependencies[name]) fail(`dist/runtime-package.json does not list ${name}, which the riffet command needs.`);

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, 'scripts'), { recursive: true });
cpSync(join(root, 'dist'), join(out, 'dist'), {
  recursive: true,
  // Source maps stay out (the App payload does the same); runtime-package.json becomes package.json below.
  filter: (source) => !source.endsWith('.map') && source !== join(root, 'dist/runtime-package.json'),
});
copyFileSync(join(root, 'scripts/riffet.mjs'), join(out, 'scripts/riffet.mjs'));
for (const file of ['LICENSE', 'NOTICE', 'README.md', 'README.zh-CN.md']) copyFileSync(join(root, file), join(out, file));

// Bundle prebuilt static riffet-mux platform binaries into bin/mux/ when present (docs/RIFFET-MUX.md §7).
// Set RIFFET_REQUIRE_MUX_BINS=1 in release builds to fail unless all 4 target binaries are staged.
const MUX_TARGETS = [
  'riffet-mux-darwin-arm64',
  'riffet-mux-darwin-x64',
  'riffet-mux-linux-x64',
  'riffet-mux-linux-arm64',
];
const requireMuxBins = process.env.RIFFET_REQUIRE_MUX_BINS === '1';
const muxSearchDirs = [
  process.env.RIFFET_MUX_DIST_DIR?.trim(),
  join(root, 'crates/riffet-mux/dist'),
  join(root, 'bin/mux'),
].filter(Boolean);
const packagedMux = [];
const missingMux = [];
for (const target of MUX_TARGETS) {
  const source = muxSearchDirs.map((dir) => join(dir, target)).find((candidate) => existsSync(candidate));
  if (!source) {
    missingMux.push(target);
    continue;
  }
  const destDir = join(out, 'bin/mux');
  mkdirSync(destDir, { recursive: true });
  const dest = join(destDir, target);
  copyFileSync(source, dest);
  chmodSync(dest, 0o755);
  packagedMux.push(target);
}
if (requireMuxBins && missingMux.length) {
  fail(`RIFFET_REQUIRE_MUX_BINS=1 requires all ${MUX_TARGETS.length} riffet-mux platform binaries; missing: ${missingMux.join(', ')}`);
}
if (packagedMux.length) {
  console.log(`pack-npm: bundled riffet-mux binaries (${packagedMux.length}/${MUX_TARGETS.length}): ${packagedMux.join(', ')}`);
  if (missingMux.length) {
    console.warn(`pack-npm: warning: missing riffet-mux binaries for ${missingMux.join(', ')} (set RIFFET_REQUIRE_MUX_BINS=1 to require all targets).`);
  }
} else {
  console.warn('pack-npm: no prebuilt riffet-mux binaries found in crates/riffet-mux/dist/ or bin/mux/; packaging without bin/mux/ (set RIFFET_REQUIRE_MUX_BINS=1 for release builds).');
}

// Release builds must contain both binaries for every Node runtime we distribute.
const processTargets = ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64', 'linux-x64-musl', 'linux-arm64-musl'];
const processRoot = process.env.RIFFET_PROCESS_PREBUILT || join(root, 'bin/process');
const processDest = join(out, 'bin/process');
for (const target of processTargets) {
  const names = [`riffet-task-${target}`, `riffet-process-${target}.node`];
  if (!names.every(name => existsSync(join(processRoot, name)))) {
    if (process.env.RIFFET_PROCESS_PREBUILT) fail(`missing native process binaries for ${target}`);
    continue;
  }
  mkdirSync(processDest, { recursive: true });
  for (const name of names) {
    copyFileSync(join(processRoot, name), join(processDest, name));
    chmodSync(join(processDest, name), 0o755);
  }
}
if (!existsSync(processDest)) fail('run pnpm build:process before packing');

// Bundle prebuilt static riffet-index platform binaries into bin/index/ when present (docs/RIFFET-INDEX.md).
const INDEX_TARGETS = [
  'riffet-index-darwin-arm64',
  'riffet-index-darwin-x64',
  'riffet-index-linux-x64',
  'riffet-index-linux-arm64',
];
const requireIndexBins = process.env.RIFFET_REQUIRE_INDEX_BINS === '1';
const indexSearchDirs = [
  process.env.RIFFET_INDEX_DIST_DIR?.trim(),
  process.env.RIFFET_INDEX_DIST?.trim(),
  join(root, 'crates/riffet-index/dist'),
  join(root, 'bin/index'),
].filter(Boolean);
const packagedIndex = [];
const missingIndex = [];
for (const target of INDEX_TARGETS) {
  const source = indexSearchDirs.map((dir) => join(dir, target)).find((candidate) => existsSync(candidate));
  if (!source) {
    missingIndex.push(target);
    continue;
  }
  const destDir = join(out, 'bin/index');
  mkdirSync(destDir, { recursive: true });
  const dest = join(destDir, target);
  copyFileSync(source, dest);
  chmodSync(dest, 0o755);
  packagedIndex.push(target);
}
if (requireIndexBins && missingIndex.length) {
  fail(`RIFFET_REQUIRE_INDEX_BINS=1 requires all ${INDEX_TARGETS.length} riffet-index platform binaries; missing: ${missingIndex.join(', ')}`);
}
if (packagedIndex.length) {
  console.log(`pack-npm: bundled riffet-index binaries (${packagedIndex.length}/${INDEX_TARGETS.length}): ${packagedIndex.join(', ')}`);
  if (missingIndex.length) {
    console.warn(`pack-npm: warning: missing riffet-index binaries for ${missingIndex.join(', ')} (set RIFFET_REQUIRE_INDEX_BINS=1 to require all targets).`);
  }
} else {
  console.warn('pack-npm: no prebuilt riffet-index binaries found in crates/riffet-index/dist/ or bin/index/; packaging without bin/index/ (set RIFFET_REQUIRE_INDEX_BINS=1 for release builds).');
}

const changesDest = join(out, 'bin/changes');
for (const target of INDEX_TARGETS.map(name => name.replace('riffet-index-', 'riffet-changes-'))) {
  const src = [...indexSearchDirs, join(root, 'bin/changes')].map(dir => join(dir, target)).find(file => existsSync(file));
  if (!src) {
    if (process.env.RIFFET_REQUIRE_CHANGES_BINS === '1') fail('missing ' + target);
    continue;
  }
  mkdirSync(changesDest, { recursive: true });
  copyFileSync(src, join(changesDest, target));
  chmodSync(join(changesDest, target), 0o755);
}

// Bundle prebuilt riffet-prose native addons (and WASM) into bin/prose/ when present (docs/RIFFET-PROSE.md).
const proseTargets = ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64', 'linux-x64-musl', 'linux-arm64-musl'];
const proseRoot = process.env.RIFFET_PROSE_PREBUILT || join(root, 'bin/prose');
const proseDest = join(out, 'bin/prose');
const packagedProse = [];
for (const target of proseTargets) {
  const name = `riffet-prose-${target}.node`;
  const src = join(proseRoot, name);
  if (!existsSync(src)) {
    if (process.env.RIFFET_PROSE_PREBUILT) fail(`missing native prose addon for ${target}`);
    continue;
  }
  mkdirSync(proseDest, { recursive: true });
  copyFileSync(src, join(proseDest, name));
  chmodSync(join(proseDest, name), 0o755);
  packagedProse.push(name);
}
if (existsSync(join(proseRoot, 'riffet_prose.wasm'))) {
  mkdirSync(proseDest, { recursive: true });
  copyFileSync(join(proseRoot, 'riffet_prose.wasm'), join(proseDest, 'riffet_prose.wasm'));
  packagedProse.push('riffet_prose.wasm');
}

const repository = 'https://github.com/riffable/riffet';
const manifest = {
  name: 'riffet',
  version: project.version,
  description: project.description,
  license: project.license,
  type: 'module',
  bin: { riffet: 'scripts/riffet.mjs', 'riffet-server': 'dist/cli.js' },
  engines: project.engines,
  os: ['darwin', 'linux'],
  repository: { type: 'git', url: `git+${repository}.git` },
  homepage: `${repository}#readme`,
  bugs: { url: `${repository}/issues` },
  keywords: ['riffet', 'cursor', 'codex', 'claude-code', 'coding-agent', 'workbench'],
  files: [
    'dist/',
    'bin/process/',
    ...(existsSync(changesDest) ? ['bin/changes/'] : []),
    ...(packagedMux.length ? ['bin/mux/'] : []),
    ...(packagedIndex.length ? ['bin/index/'] : []),
    ...(packagedProse.length ? ['bin/prose/'] : []),
    'scripts/riffet.mjs',
    'LICENSE',
    'NOTICE',
    'README.md',
    'README.zh-CN.md',
  ],
  publishConfig: { access: 'public' },
  dependencies: runtime.dependencies,
};
writeFileSync(join(out, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);

// The same build-machine check on what is actually shipped: the checkout path must not appear in any file.
const leaks = [];
const scan = (directory) => {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) scan(path);
    else if (readFileSync(path).includes(root)) leaks.push(path.slice(out.length + 1));
  }
};
scan(out);
if (leaks.length) fail(`the build-machine path ${root} appears in: ${leaks.join(', ')}`);

execFileSync('npm', ['pack', '--pack-destination', out], { cwd: out, stdio: 'inherit' });
