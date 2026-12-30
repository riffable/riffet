#!/usr/bin/env node
import { mkdir, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { manifestJsonSchema } from './manifest.js';
import { buildPlugin, packSource, validatePackage, watchPlugin, type ArchiveFormat } from './tooling.js';

const args = process.argv.slice(2);
const command = args.shift() ?? 'help';
const flag = (name: string): string | undefined => { const at = args.indexOf(name); if (at < 0) return undefined; const value = args[at + 1]; if (!value || value.startsWith('--')) throw new Error(`${name} needs a value`); args.splice(at, 2); return value; };
const entries = () => { const values: string[] = []; let value: string | undefined; while ((value = flag('--entry')) !== undefined) values.push(value); return values; };
const directory = (fallback = '.') => { const source = args.shift() ?? fallback; if (source.startsWith('--') || args.length) throw new Error(`Unknown argument: ${args[0] ?? source}`); return resolve(source); };

// Commands that need the installed host use its SDK and development state.
function delegate(executable: string, args: string[]) {
  const child = spawn(executable, ['plugin', ...args], { stdio: 'inherit' });
  child.once('error', error => { console.error(error.message); process.exitCode = 1; });
  child.once('exit', code => { process.exitCode = code ?? 1; });
  const interrupt = () => { child.kill('SIGINT'); }, terminate = () => { child.kill('SIGTERM'); };
  process.once('SIGINT', interrupt); process.once('SIGTERM', terminate);
  child.once('close', () => { process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', terminate); });
}

async function main(): Promise<void> {
  if (command === 'help' || command === '--help' || command === '-h') {
    console.log(`riffet-plugin init <directory> [--template basic|speech] [--riffet executable]
riffet-plugin build [directory] [--entry name=source] [--sdk checkout]
riffet-plugin check [directory] [--source] [--entry name=source] [--sdk checkout]
riffet-plugin pack [directory] [--format tgz|tar|zip] [--out file] [--entry name=source] [--sdk checkout]
riffet-plugin dev [directory] [--entry name=source] [--sdk checkout] [--riffet executable] [--build-only]
riffet-plugin schema [--out file]`);
    return;
  }
  if (command === 'schema') { const out = flag('--out'); const text = `${JSON.stringify(manifestJsonSchema, null, 2)}\n`; if (args.length) throw new Error(`Unknown argument: ${args[0]}`); if (out) { await mkdir(dirname(resolve(out)), { recursive: true }); await writeFile(out, text); } else process.stdout.write(text); return; }
  if (command === 'init') {
    const template = flag('--template');
    const executable = flag('--riffet') ?? 'riffet';
    if (!args.length) throw new Error('init needs a directory');
    delegate(executable, ['init', directory(), ...(template ? ['--template', template] : [])]);
    return;
  }
  const sdk = flag('--sdk');
  const extra = entries();
  if (command === 'check') {
    const source = args.indexOf('--source');
    if (source >= 0) args.splice(source, 1);
    const result = source >= 0 || sdk || extra.length
      ? (await buildPlugin(directory(), { entries: extra, sdk })).checked
      : await validatePackage(directory('dist/package'));
    console.log(`${result.manifest.id} ${result.manifest.version}: valid`);
    for (const warning of result.warnings) console.warn(`warning: ${warning}`);
    return;
  }
  if (command === 'pack') {
    const out = flag('--out'), requested = flag('--format');
    const format = requested === 'tar.gz' ? 'tgz' : requested;
    if (format && !['tgz', 'tar', 'zip'].includes(format)) throw new Error('format must be tgz, tar or zip');
    const result = await packSource(directory(), { out, format: format as ArchiveFormat | undefined, entries: extra, sdk });
    console.log(`${result.file}\n${result.integrity}\ncapabilities: ${result.capabilities.join(', ') || 'none'}`);
    for (const warning of result.warnings) console.warn(warning);
    return;
  }
  if (command === 'build') {
    const result = await buildPlugin(directory(), { entries: extra, sdk });
    console.log(`${result.manifest.id} ${result.manifest.version}: ${result.directory}`);
    return;
  }
  if (command === 'dev') {
    const executable = flag('--riffet') ?? 'riffet';
    // --reload was previously opt-in; host development now always links and reloads.
    const reload = args.indexOf('--reload'); if (reload >= 0) args.splice(reload, 1);
    const buildOnly = args.indexOf('--build-only'); if (buildOnly >= 0) args.splice(buildOnly, 1);
    const source = directory();
    if (buildOnly >= 0) {
      const watcher = await watchPlugin(source, { entries: extra, sdk, onBuild: result => { console.log(`${result.manifest.id} ${result.manifest.version}: ${result.directory}`); }, onError: error => { console.error(error instanceof Error ? error.message : error); } });
      const close = () => { watcher.close(); process.removeListener('SIGINT', close); process.removeListener('SIGTERM', close); };
      process.once('SIGINT', close); process.once('SIGTERM', close);
      return;
    }
    delegate(executable, ['dev', source, ...(sdk ? ['--sdk', resolve(sdk)] : []), ...extra.flatMap(entry => ['--entry', entry])]);
    return;
  }
  throw new Error(`Unknown command: ${command}`);
}
main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
