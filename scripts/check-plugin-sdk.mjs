// Exercise the files that ship. The consumer must resolve neither workspace aliases
// nor a checkout's node_modules. Keep the host's install state disposable as well.
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const root = fileURLToPath(new URL('../', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'riffet-sdk-consumer-'));
const consumer = join(scratch, 'demo');
const built = process.argv.includes('--built');
const host = (...args) => execFileSync(process.execPath, [
  ...(built ? ['dist/cli.js'] : ['--import', 'tsx', 'apps/server/src/cli.ts']),
  '--state-dir', join(scratch, 'state'), 'plugin', ...args], { cwd: root, encoding: 'utf8' });
const run = (cmd, ...args) => execFileSync(cmd, args, { cwd: consumer, stdio: 'inherit' });
const json = file => JSON.parse(readFileSync(file, 'utf8'));
try {
  const exported = join(scratch, 'sdk');
  host('sdk', exported);
  const archives = readdirSync(exported);
  assert.equal(archives.length, 3);
  const initial = join(scratch, 'original');
  host('init', initial);
  renameSync(initial, consumer); // local file: dependencies survive a move
  const entry = join(consumer, 'server/index.mjs');
  const pkg = json(join(consumer, 'package.json'));
  for (const name of ['contracts', 'plugin-api']) {
    const { version } = json(join(root, 'packages', name, 'package.json'));
    const file = `riffet-${name}-${version}.tgz`;
    assert.equal(pkg.devDependencies[`@riffet/${name}`], `file:vendor/${file}`);
    assert.deepEqual(readFileSync(join(consumer, 'vendor', file)), readFileSync(join(exported, file)));
  }
  assert.equal(readdirSync(join(consumer, 'vendor')).length, 2);
  assert.throws(() => host('init', consumer), /not empty/);
  assert.throws(() => host('sdk', consumer), /not empty/);
  assert.deepEqual(json(join(consumer, 'package.json')), pkg);
  const voice = join(consumer, 'voice');
  host('init', voice, '--template', 'speech');
  host('check', voice);
  host('pack', voice, '--out', join(scratch, 'voice.tgz'));
  assert(!existsSync(join(voice, 'dist/package/vendor')));
  assert(!existsSync(join(voice, 'dist/package/package.json')));
  assert.equal(json(join(voice, 'dist/package/riffet-plugin.json')).id, 'local.voice');
  host('install', join(scratch, 'voice.tgz'), '--yes');
  const original = readFileSync(entry, 'utf8');
  // No installed SDK yet. Verify both the local override and the public entry boundary.
  appendFileSync(entry, "\nexport { SPEECH_OUTPUT_BUDGET } from '@riffet/plugin-api';\n");
  host('check', consumer, '--sdk', root);
  const map = json(join(consumer, 'dist/package/server/index.mjs.map'));
  assert(map.sources.includes('riffet-sdk:@riffet/plugin-api'));
  writeFileSync(entry, "import '@riffet/plugin-api/src/index.ts';");
  assert.throws(() => execFileSync(process.execPath, [join(root, 'packages/plugin-api/dist/cli.js'),
    'check', '--source', '--sdk', root], { cwd: consumer, stdio: 'pipe' }), /not exported/);
  writeFileSync(entry, original);
  // Never satisfy SDK imports from a registry, even if a matching version is published later.
  writeFileSync(join(consumer, '.npmrc'), '@riffet:registry=http://127.0.0.1:1/\nfetch-retries=0\n');
  const install = ['install', '--no-audit', '--no-fund', '--ignore-scripts', '--prefer-offline'];
  run('npm', ...install);
  run('npm', 'run', 'check');
  const web = archives.find(name => name.startsWith('riffet-plugin-web-'));
  assert(web);
  run('npm', ...install, '--save-dev', join(exported, web));
  const cli = (...args) => run(process.execPath, 'node_modules/@riffet/plugin-api/dist/cli.js', ...args);
  if (built) cli('init', 'delegated', '--riffet', join(root, 'dist/cli.js'));
  run(process.execPath, join(root, 'node_modules/typescript/bin/tsc'), '--noEmit', '--strict', '--allowJs', '--checkJs',
    '--target', 'esnext', '--module', 'nodenext', 'server/index.mjs', 'voice/server/index.mjs');
  run(process.execPath, '--input-type=module', '-e', `
    import { SPEECH_OUTPUT_BUDGET } from '@riffet/plugin-api';
    import { BRIDGE_VERSION } from '@riffet/plugin-web/bridge';
    if (!SPEECH_OUTPUT_BUDGET.sampleRate || !BRIDGE_VERSION) process.exit(1);
  `);
  cli('pack', 'voice', '--out', join(scratch, 'independent.tgz'));
  cli('check', 'voice/dist/package');
  assert.deepEqual(readFileSync(join(scratch, 'independent.tgz')), readFileSync(join(scratch, 'voice.tgz')));
  console.log('Verified SDK export, portable templates, offline packaging and isolated installation.');
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
