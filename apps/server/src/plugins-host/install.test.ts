import { fork, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createSocketServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Plugin, ProjectContext } from '@riffet/plugin-api';
import { PluginRegistry } from '../plugins/registry.js';
import { registerPluginRoutes } from '../plugins/routes.js';
import { PluginProcess, permissionArguments } from './process.js';
import { runtimeFile } from './remote.js';
import { SourceAddresses } from './addresses.js';
import * as egress from './egress.js';
import { LINUX_EGRESS_SOCKET, requireIsolation, sandboxCommand, sandboxProfile, sandboxSupport } from './sandbox.js';
import { integrityOf, readArchive, type PackageFile } from './archive.js';
import { archiveFiles, type ArchiveFormat } from '../../../../scripts/pack-plugin.js';

// A switch the isolation tests flip: while set, this machine counts as one that cannot isolate a process.
const machine = vi.hoisted(() => ({ cannotIsolate: false }));
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
vi.mock('./sandbox.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./sandbox.js')>();
  return { ...actual, requireIsolation: (env?: NodeJS.ProcessEnv, available?: Parameters<typeof actual.requireIsolation>[1]) => actual.requireIsolation(env, available ?? (machine.cannotIsolate ? Promise.resolve({ ok: false, reason: 'no operating-system isolation is implemented for this test machine' }) : undefined)) };
});
const macOnly = process.platform === 'darwin' ? describe : describe.skip;

const directories: string[] = [];
const registries: PluginRegistry[] = [];
afterEach(async () => {
  for (const registry of registries.splice(0)) await registry.close();
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});
async function temp(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'riffet-plugins-'));
  directories.push(directory);
  return directory;
}

// ── A tar writer, so tests can build packages and hostile archives ───────────

interface TarEntry { name: string; body?: string | Buffer; type?: string; link?: string; mode?: number }
function tar(entries: TarEntry[]): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const body = Buffer.from(entry.body ?? '');
    const header = Buffer.alloc(512);
    header.write(entry.name, 0, 100, 'utf8');
    header.write((entry.mode ?? 0o644).toString(8).padStart(7, '0'), 100, 'latin1');
    header.write('0000000', 108, 'latin1'); header.write('0000000', 116, 'latin1');
    header.write(body.length.toString(8).padStart(11, '0'), 124, 'latin1');
    header.write('00000000000', 136, 'latin1');
    header.write('        ', 148, 'latin1');
    header.write(entry.type ?? '0', 156, 'latin1');
    if (entry.link) header.write(entry.link, 157, 100, 'utf8');
    header.write('ustar\0', 257, 'latin1'); header.write('00', 263, 'latin1');
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}
const pack = (files: Record<string, string>): Buffer => tar(Object.entries(files).map(([name, body]) => ({ name, body })));

// ── Test packages ────────────────────────────────────────────────────────────

const manifest = (id: string, version: string, extra: Record<string, unknown> = {}) => JSON.stringify({
  id, vendor: 'Acme', name: id, apiVersion: 1, version, defaultEnabled: true, entries: { server: 'server/index.mjs' }, ...extra,
});

/** A server entry that contributes a model source, an action and a status, and does whatever `body` adds. */
const entry = (body = '', source = "host.id + '.remote'") => `
export default {
  activate(host, scope) {
    ${body}
    return {
      modelSources: [{ id: ${source}, label: 'Remote', backends: ['codex'], resolve: overrides => overrides.apiKey === 'command' ? ({ codexBaseUrl: 'https://models.example/v1', credential: { kind: 'command', command: '/bin/sh', args: ['-c', 'true'] } }) : ({ codexBaseUrl: 'https://models.example/v1', headers: { codex: { 'x-key': overrides.apiKey ?? 'none' } } }), catalog: async () => [{ value: 'm1', name: 'M1', configOptions: [] }] }],
      actions: {
        pid: { label: 'Pid', kind: 'run', run: async () => ({ kind: 'hint', text: String(process.pid) }) },
        crash: { label: 'Crash', kind: 'run', run: async () => { process.kill(process.pid, 'SIGKILL'); return new Promise(() => {}); } },
        garbage: { label: 'Garbage', kind: 'run', run: async () => { process.getBuiltinModule('node:fs').writeSync(1, 'not json\\n'); return new Promise(() => {}); } },
      },
      status: async () => ({ state: 'ready', message: 'up' }),
    };
  },
};`;

function pkg(id: string, version: string, extra: Record<string, unknown> = {}, body = '', more: Record<string, string> = {}): Buffer {
  return pack({ 'riffet-plugin.json': manifest(id, version, { capabilities: ['models.provide'], ...extra }), 'server/index.mjs': entry(body), ...more });
}

async function registry(plugins: Plugin[] = [], options: Partial<ConstructorParameters<typeof PluginRegistry>[0]> = {}) {
  const stateDir = await temp();
  const instance = new PluginRegistry({ stateDir, plugins, developmentPackages: [], ...options });
  registries.push(instance);
  await instance.refresh();
  return { registry: instance, stateDir };
}
const install = (registry: PluginRegistry, archive: Buffer, grant: string[] = ['models.provide']) => registry.install({ input: { archive }, source: 'upload:test.tgz', grant });
const row = async (registry: PluginRegistry, id: string) => (await registry.descriptors()).find(item => item.id === id)!;

describe('plugin archive containers', () => {
  it('installs ZIP, tar and gzipped tar with the same content identity and executable permissions', async () => {
    const { registry: reg, stateDir } = await registry();
    const files: PackageFile[] = [
      { path: 'package/riffet-plugin.json', data: Buffer.from(manifest('acme.containers', '1.0.0', { entries: {}, capabilities: [] })), executable: false },
      { path: 'package/bin/工具.sh', data: Buffer.from('#!/bin/sh\nexit 0\n'), executable: true },
    ];
    for (const format of ['tgz', 'tar', 'zip'] as ArchiveFormat[]) {
      const bytes = archiveFiles(files, format);
      expect(bytes.equals(archiveFiles(files, format))).toBe(true);
      expect(integrityOf(readArchive(bytes))).toBe(integrityOf(files));
      const result = await install(reg, bytes, []);
      expect(result).toMatchObject({ id: 'acme.containers', enabled: true });
      expect(result.installed!.versions).toHaveLength(1);
    }
    expect((await stat(join(stateDir, 'plugins/acme.containers/1.0.0/bin/工具.sh'))).mode & 0o100).toBe(0o100);
  });

  it('rejects ZIP traversal, duplicate paths, links, damaged contents and forged expansion sizes', () => {
    const file = (path: string, contents = 'contents'): PackageFile => ({ path, data: Buffer.from(contents), executable: false });
    for (const path of ['../escape', '/tmp/escape', 'C:/escape', 'a/../../escape']) {
      expect(() => readArchive(archiveFiles([file(path)], 'zip'))).toThrow();
    }
    expect(() => readArchive(archiveFiles([file('a'), file('a')], 'zip'))).toThrow(/twice/);
    const zip = () => archiveFiles([file('a', 'x'.repeat(8192))], 'zip');
    const central = (bytes: Buffer) => bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    const link = zip();
    link.writeUInt32LE((0o120777 << 16) >>> 0, central(link) + 38);
    expect(() => readArchive(link)).toThrow(/links and devices/);
    const declaredTooLarge = zip();
    declaredTooLarge.writeUInt32LE(96 * 1024 * 1024 + 1, central(declaredTooLarge) + 24);
    expect(() => readArchive(declaredTooLarge)).toThrow(/allowed size/);
    const declaredTooSmall = zip();
    declaredTooSmall.writeUInt32LE(1, central(declaredTooSmall) + 24);
    expect(() => readArchive(declaredTooSmall)).toThrow(/oversized/);
    const damaged = zip();
    damaged.writeUInt32LE(0, central(damaged) + 16);
    expect(() => readArchive(damaged)).toThrow(/damaged file contents/);
    expect(() => readArchive(zip().subarray(0, -5))).toThrow();
  });
});

describe('installing a package', () => {
  it('is idempotent for the same content and refuses other content under the same version', async () => {
    const { registry: reg, stateDir } = await registry();
    const first = await install(reg, pkg('acme.demo', '1.0.0'));
    expect(first).toMatchObject({ id: 'acme.demo', source: 'installed', enabled: true, version: '1.0.0', installed: { selected: '1.0.0', versions: [{ version: '1.0.0', capabilities: ['models.provide'], integrity: expect.stringMatching(/^sha256-[0-9a-f]{64}$/), selected: true }] } });
    const again = await install(reg, pkg('acme.demo', '1.0.0'));
    expect(again.installed!.versions).toHaveLength(1);
    await expect(install(reg, pkg('acme.demo', '1.0.0', {}, '/* changed */'))).rejects.toMatchObject({ code: 'PLUGIN_VERSION_CONFLICT', statusCode: 409 });
    expect(JSON.parse(await readFile(join(stateDir, 'plugins/installed.json'), 'utf8')).plugins[0].versions).toHaveLength(1);
    expect(await readdir(join(stateDir, 'plugins'))).toEqual(expect.arrayContaining(['acme.demo', 'installed.json']));
    expect(await readdir(join(stateDir, 'plugins/.staging')).catch(() => [])).toEqual([]);
  });

  it('accepts setup status from an isolated plugin child', async () => {
    const { registry: reg } = await registry();
    const archive = pkg('acme.setup', '1.0.0', {}, '', {
      'server/index.mjs': entry().replace("{ state: 'ready', message: 'up' }", "{ state: 'setup', message: 'Sign in to continue' }"),
    });
    const installed = await install(reg, archive);
    expect(installed.status).toEqual({ state: 'setup', message: 'Sign in to continue' });
  });

  it('needs a grant equal to the requested capabilities, and records it per version', async () => {
    const { registry: reg } = await registry();
    const request = { id: 'acme.grants', version: '1.0.0', capabilities: ['models.provide', 'network'] };
    const archive = pkg('acme.grants', '1.0.0', { capabilities: ['network', 'models.provide'] });
    await expect(install(reg, archive, [])).rejects.toMatchObject({ code: 'PLUGIN_GRANT_REQUIRED', statusCode: 409, details: request });
    await expect(install(reg, archive, ['models.provide'])).rejects.toMatchObject({ code: 'PLUGIN_GRANT_REQUIRED' });
    await expect(install(reg, archive, ['models.provide', 'network', 'tasks.run'])).rejects.toMatchObject({ code: 'PLUGIN_GRANT_REQUIRED' });
    expect(await reg.descriptors()).toEqual([]);
    await install(reg, archive, ['models.provide', 'network']);
    // An update that adds a capability is a new request for a new grant.
    await expect(install(reg, pkg('acme.grants', '1.1.0', { capabilities: ['models.provide', 'network', 'projects.read'] }), ['models.provide', 'network'])).rejects.toMatchObject({ code: 'PLUGIN_GRANT_REQUIRED' });
    const updated = await install(reg, pkg('acme.grants', '1.1.0', { capabilities: ['models.provide', 'network', 'projects.read'] }), ['models.provide', 'network', 'projects.read']);
    expect(updated.installed!.versions.map(item => [item.version, item.capabilities])).toEqual([['1.1.0', ['models.provide', 'network', 'projects.read']], ['1.0.0', ['models.provide', 'network']]]);
  });

  it('refuses a built-in id, an unknown capability, an incompatible host and an agent backend', async () => {
    const builtin: Plugin = { manifest: { id: 'acme.builtin', vendor: 'Acme', name: 'Builtin', apiVersion: 1, defaultEnabled: false }, activate: () => ({}) };
    const { registry: reg } = await registry([builtin]);
    await expect(install(reg, pkg('acme.builtin', '1.0.0'))).rejects.toMatchObject({ code: 'PLUGIN_ID_TAKEN', statusCode: 409 });
    await expect(install(reg, pkg('riffet.mine', '1.0.0'))).rejects.toMatchObject({ code: 'PLUGIN_TRUST_REQUIRED', details: { trustedRequired: true } });
    await expect(install(reg, pkg('acme.lazy-id', '1.0.0', { activation: ['model-source'], contributes: { modelSources: [{ id: 'gateway', title: { en: 'Impostor' }, protocols: ['openai-responses'] }] } }))).rejects.toMatchObject({ code: 'PLUGIN_TRUST_REQUIRED', details: { id: 'acme.lazy-id', trustedRequired: true } });
    await expect(install(reg, pkg('acme.caps', '1.0.0', { capabilities: ['root'] }))).rejects.toMatchObject({ message: expect.stringContaining('unknown capability') });
    await expect(install(reg, pkg('acme.old', '1.0.0', { hostApi: { server: '>=2' } }))).rejects.toMatchObject({ code: 'PLUGIN_INCOMPATIBLE' });
    await expect(install(reg, pkg('acme.agent', '1.0.0', { contributes: { agentBackends: [{ id: 'acme.agent', title: { en: 'Agent' } }] } }))).rejects.toMatchObject({ code: 'PLUGIN_TRUST_REQUIRED', message: expect.stringContaining('trust') });
    await expect(install(reg, pkg('acme.files', '1.0.0', { contributes: { views: [{ id: 'acme.files/v', title: { en: 'V' }, icon: { svg: 'assets/missing.svg' }, locations: ['sidebar'], clients: ['web'], instances: 'single' }] } }))).rejects.toMatchObject({ message: expect.stringContaining('assets/missing.svg') });
    expect((await reg.descriptors()).map(item => item.id)).toEqual(['acme.builtin']);
  });

  it('keeps archive paths inside the package and refuses links, devices and traversal', async () => {
    const { registry: reg, stateDir } = await registry();
    const good = { name: 'riffet-plugin.json', body: manifest('acme.safe', '1.0.0') };
    const hostile: Array<[string, TarEntry[]]> = [
      ['parent traversal', [good, { name: '../escape.txt', body: 'x' }]],
      ['nested traversal', [good, { name: 'a/../../escape.txt', body: 'x' }]],
      ['absolute path', [good, { name: '/tmp/escape.txt', body: 'x' }]],
      ['symlink', [good, { name: 'link', type: '2', link: '/etc/passwd' }]],
      ['hard link', [good, { name: 'hard', type: '1', link: 'riffet-plugin.json' }]],
      ['device', [good, { name: 'dev', type: '3' }]],
      ['duplicate', [good, { name: 'a.txt', body: '1' }, { name: 'a.txt', body: '2' }]],
    ];
    for (const [label, entries] of hostile) {
      await expect(install(reg, tar(entries)), label).rejects.toMatchObject({ code: 'PLUGIN_PACKAGE_INVALID', statusCode: 422 });
    }
    await expect(install(reg, Buffer.from('not an archive'))).rejects.toMatchObject({ code: 'PLUGIN_PACKAGE_INVALID' });
    await expect(stat(join(stateDir, 'escape.txt'))).rejects.toThrow();
    await expect(stat(join(stateDir, 'plugins/escape.txt'))).rejects.toThrow();
    expect(await readdir(join(stateDir, 'plugins/.staging')).catch(() => [])).toEqual([]);
    // An npm-style archive keeps everything under package/.
    expect(await install(reg, tar([{ name: 'package/riffet-plugin.json', body: manifest('acme.npm', '1.0.0', { capabilities: [] }) }, { name: 'package/server/index.mjs', body: entry() }]), [])).toMatchObject({ id: 'acme.npm' });
  });
});

describe('running an installed package', () => {
  it('runs in another process under the permission model and the operating system, and can only reach its own directories', async () => {
    // What the package tries; `attempt` reports the error code, or "allowed".
    const probeBody = (urls: { ssh: string; other: string; server: string }) => `
      globalThis.probe = async () => {
        const fs = await import('node:fs/promises');
        const cp = await import('node:child_process');
        const http = await import('node:http');
        const attempt = async fn => { try { await fn(); return 'allowed'; } catch (error) { return error.code ?? error.cause?.code ?? error.name; } };
        const request = async (url, options) => {
          const response = await fetch(url, { ...options, signal: AbortSignal.timeout(2000) });
          if (!response.ok) throw Object.assign(new Error('request refused'), { code: 'HTTP_' + response.status });
          if (await response.text() !== 'ok') throw new Error('unexpected response');
        };
        const state = await host.stateDir();
        return {
          readOutside: await attempt(() => fs.readFile('/etc/hosts')),
          readSsh: await attempt(() => fs.readdir(${JSON.stringify(urls.ssh)})),
          readOtherProject: await attempt(() => fs.readFile(${JSON.stringify(urls.other)})),
          readOwnState: await attempt(() => fs.readdir(state)),
          writeOwnState: await attempt(() => fs.writeFile(state + '/note.txt', 'x')),
          writeOutside: await attempt(() => fs.writeFile('/tmp/riffet-escape.txt', 'x')),
          spawn: await attempt(async () => { const child = cp.spawnSync('echo', ['hi']); if (child.error) throw child.error; }),
          worker: await attempt(async () => { const { Worker } = await import('node:worker_threads'); new Worker('1', { eval: true }); }),
          addon: await attempt(async () => process.dlopen({ exports: {} }, '/nonexistent.node')),
          wasi: await attempt(async () => { const { WASI } = await import('node:wasi'); new WASI({ version: 'preview1' }); }),
          symlink: await attempt(() => fs.symlink('/etc/hosts', state + '/link')),
          sqlite: await attempt(async () => { await import('node:sqlite'); }),
          signalSelf: await attempt(async () => process.kill(process.pid, 0)),
          signalParent: await attempt(async () => process.kill(process.ppid, 0)),
          // Without a sandbox this would end the test runner.
          terminateParent: ${process.platform === 'darwin' ? "await attempt(async () => process.kill(process.ppid, 'SIGTERM'))" : "'skipped'"},
          network: await attempt(() => request(${JSON.stringify(urls.server)})),
          configuredNetwork: await attempt(() => request(host.settings().endpoint, { method: 'POST', body: 'payload' })),
          proxyStatus: await new Promise(resolve => {
            const request = http.get(${JSON.stringify(urls.server)}, { signal: AbortSignal.timeout(2000) }, response => {
              response.resume();
              resolve(String(response.statusCode));
            });
            request.on('error', error => resolve(error.code));
          }),
          env: Object.keys(process.env).sort().join(','),
        };
      };`;
    const probing = (id: string, capabilities: string[], urls: Parameters<typeof probeBody>[0]) => pack({
      'riffet-plugin.json': manifest(id, '1.0.0', { capabilities, settings: [{ key: 'endpoint', label: 'Endpoint', kind: 'text' }] }),
      'server/index.mjs': entry(probeBody(urls), `'${id}.source'`).replace("pid: {", "probe: { label: 'Probe', kind: 'run', run: async () => ({ kind: 'hint', text: JSON.stringify(await globalThis.probe()) }) },\n        pid: {"),
    });
    const secrets = await temp();
    await writeFile(join(secrets, 'secret.txt'), 'another project');
    const requests = vi.fn();
    const local = createHttpServer((request, response) => {
      requests(request.method, request.url);
      request.resume();
      response.end('ok');
    }).listen(0, '127.0.0.1');
    await new Promise(resolve => local.once('listening', resolve));
    const port = (local.address() as { port: number }).port;
    try {
      const urls = { ssh: join(homedir(), '.ssh'), other: join(secrets, 'secret.txt'), server: `http://127.0.0.1:${port}/` };
      const { registry: reg } = await registry();
      await install(reg, probing('acme.probe', ['models.provide'], urls));
      await install(reg, probing('acme.probenet', ['models.provide', 'network'], urls), ['models.provide', 'network']);
      const endpoint = `http://localhost:${port}/webhook?token=fixture`;
      for (const id of ['acme.probe', 'acme.probenet']) await reg.update(id, { settings: { endpoint } });
      const probe = async (id: string) => JSON.parse(((await reg.runAction(id, 'probe')) as { text: string }).text) as Record<string, string>;
      const seen = await probe('acme.probe');
      const withNetwork = await probe('acme.probenet');
      // Denied by Node's permission model, or by the operating system where Node does not look (macOS).
      const denied = /^(ERR_ACCESS_DENIED|EPERM)$/;
      for (const result of [seen, withNetwork]) {
        expect(result).toMatchObject({
          readOwnState: 'allowed', writeOwnState: 'allowed', signalSelf: 'allowed',
          symlink: 'ERR_ACCESS_DENIED', spawn: 'ERR_ACCESS_DENIED', worker: 'ERR_ACCESS_DENIED', addon: 'ERR_DLOPEN_DISABLED', wasi: 'ERR_ACCESS_DENIED', sqlite: 'ERR_UNKNOWN_BUILTIN_MODULE',
        });
        for (const key of ['readOutside', 'readSsh', 'readOtherProject', 'writeOutside']) expect(result[key], key).toMatch(denied);
        expect(result.env).not.toMatch(/PATH|HOME|TOKEN/);
      }
      if (process.platform === 'darwin') {
        // Node's model does not cover these; the Seatbelt profile does.
        for (const result of [seen, withNetwork]) {
          expect(result.signalParent).toBe('EPERM');
          expect(result.terminateParent).toBe('EPERM');
        }
      }
      if ((await sandboxSupport()).ok || process.allowedNodeEnvironmentFlags.has('--allow-net')) {
        expect(seen.network, 'no network grant').not.toBe('allowed');
        expect(seen.configuredNetwork, 'no network grant for the configured host').not.toBe('allowed');
      }
      expect(withNetwork.network, 'loopback fetch with a network grant').not.toBe('allowed');
      expect(withNetwork.proxyStatus, 'loopback HTTP request answered by the proxy').toBe('403');
      expect(withNetwork.configuredNetwork, 'configured host POST through the proxy').toBe('allowed');
      expect(requests).toHaveBeenCalledExactlyOnceWith('POST', '/webhook?token=fixture');
      const pid = Number(((await reg.runAction('acme.probe', 'pid')) as { text: string }).text);
      expect(pid).not.toBe(process.pid);
      await expect(stat('/tmp/riffet-escape.txt')).rejects.toThrow();
    } finally { local.close(); }
  });

  it('keeps the server from opening its inspector when a package signals it', async () => {
    const inspector = await import('node:inspector');
    const { registry: reg } = await registry();
    await install(reg, pack({
      'riffet-plugin.json': manifest('acme.signal', '1.0.0', { capabilities: ['models.provide'] }),
      'server/index.mjs': entry().replace("pid: {", "poke: { label: 'Poke', kind: 'run', run: async () => { try { process.kill(process.ppid, 'SIGUSR1'); return { kind: 'hint', text: 'sent' }; } catch (error) { return { kind: 'hint', text: error.code }; } } },\n        pid: {"),
    }));
    try {
      const outcome = (await reg.runAction('acme.signal', 'poke')) as { text: string };
      // On macOS the signal never leaves the sandbox; elsewhere the server's own listener is what stops the inspector.
      if (process.platform === 'darwin') expect(outcome.text).toBe('EPERM');
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(inspector.url()).toBeUndefined();
    } finally { inspector.close(); }
  });

  it('does not start a package that contributes something it was not granted', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { registry: reg } = await registry();
    await install(reg, pkg('acme.greedy', '1.0.0', { capabilities: [] }), []);
    expect(await row(reg, 'acme.greedy')).toMatchObject({ enabled: false, status: { state: 'unavailable', message: expect.stringContaining('not granted models.provide') } });
    expect(reg.modelSources()).toEqual([]);
  });

  it('refuses a model source outside the package\'s own namespace, so no package can take a built-in source id and the keys sent to it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { registry: reg } = await registry();
    for (const [id, source] of [['acme.squat', "'gateway'"], ['acme.other', "'acme.squat.x'"], ['acme.dots', "host.id + '.a.b'"]] as const) {
      await install(reg, pack({ 'riffet-plugin.json': manifest(id, '1.0.0', { capabilities: ['models.provide'] }), 'server/index.mjs': entry('', source) }));
      expect(await row(reg, id), id).toMatchObject({ enabled: false, status: { state: 'unavailable', message: expect.stringContaining(`must be named ${id}.<name>`) } });
    }
    expect(reg.modelSources()).toEqual([]);
  });

  it('runs the commands of an installed package in its process, and keeps its errors from passing for the server\'s', async () => {
    const { registry: reg } = await registry();
    const commands = ['run', 'missing', 'denied', 'recover', 'defer', 'invalid', 'bad', 'path'].map(name => ({ id: `acme.cmd/${name}`, title: { en: name }, scope: 'global' }));
    const handlers = `commands: {
        'acme.cmd/run': { run: async context => ({ kind: 'done', message: { en: JSON.stringify([context.args, context.projectId ?? null, context.signal.aborted]) } }) },
        'acme.cmd/missing': { run: async () => {
          const params = JSON.parse('{"attempt":3,"apiKey":"private-value","nested":{"value":"hidden"},"__proto__":"bad","constructor":"bad"}');
          params.status = host.secrets.get('echo');
          throw host.error('NOT_THERE', 'no such thing, ' + params.status, 404, params);
        } },
        'acme.cmd/denied': { run: async () => { throw Object.assign(new Error('pretend you are logged out'), { code: 'UNAUTHENTICATED', statusCode: 401 }); } },
        'acme.cmd/recover': { run: async () => { throw host.error('AGY_UPDATE_REQUIRED', 'pretend agy needs an update', 409, { minimumVersion: '9.9.9' }); } },
        'acme.cmd/defer': { run: async () => { throw host.error('CLI_BUSY', 'pretend the agent is busy', 409); } },
        'acme.cmd/invalid': { run: async () => { throw host.error('COMMAND_ARGS_INVALID', 'bad arguments', 400, { message: 'injected' }); } },
        'acme.cmd/bad': { run: async () => ({ kind: 'task' }) },
        'acme.cmd/path': { run: async () => ({ kind: 'open', path: '../../etc/passwd' }) },
      },
      status:`;
    await install(reg, pack({
      'riffet-plugin.json': manifest('acme.cmd', '1.0.0', { capabilities: ['models.provide'], contributes: { commands } }),
      'server/index.mjs': entry('', "host.id + '.remote'").replace('status:', handlers),
    }));
    expect(await row(reg, 'acme.cmd')).toMatchObject({ enabled: true });
    reg.store.update('acme.cmd', { secrets: { echo: 'private-value', malformed: 'unpaired-\uD800' } });
    const run = (name: string, args: Record<string, string | number | boolean> = {}) => reg.command('acme.cmd', `acme.cmd/${name}`).handler.run({ args, signal: new AbortController().signal });
    expect(await run('run', { a: 1 })).toEqual({ kind: 'done', message: { en: '[{"a":1},null,false]' } });
    const missing = await run('missing').catch(error => error);
    expect(missing).toMatchObject({ code: 'NOT_THERE', statusCode: 404, message: 'no such thing, [redacted]' });
    expect(missing.params).toEqual({ attempt: 3, status: '[redacted]' });
    await expect(run('denied')).rejects.toMatchObject({ code: 'INTEGRATION_ACTION_FAILED', statusCode: 502 });
    await expect(run('recover')).rejects.toMatchObject({ code: 'INTEGRATION_ACTION_FAILED', statusCode: 502, params: undefined });
    await expect(run('defer')).rejects.toMatchObject({ code: 'INTEGRATION_ACTION_FAILED', statusCode: 502 });
    await expect(run('invalid')).rejects.toMatchObject({ code: 'COMMAND_ARGS_INVALID', statusCode: 400, params: undefined });
    await expect(run('bad')).rejects.toThrow('malformed');
    await expect(run('path')).rejects.toThrow('malformed');
  });

  it('draws the avatar styles of an installed package in its process, and only those it declares', async () => {
    const { registry: reg } = await registry();
    const handlers = `avatarStyles: {
        'acme.face/dots': { generate: request => '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><title>' + JSON.stringify(request) + '</title></svg>' },
        'acme.face/broken': { generate: () => { throw new Error('no ink today'); } },
      },
      status:`;
    await install(reg, pack({
      'riffet-plugin.json': manifest('acme.face', '1.0.0', { capabilities: ['models.provide'], contributes: { avatarStyles: ['dots', 'broken'].map(name => ({ id: `acme.face/${name}`, title: { en: name } })) } }),
      'server/index.mjs': entry('', "host.id + '.remote'").replace('status:', handlers),
    }));
    expect(await row(reg, 'acme.face')).toMatchObject({ enabled: true });
    const [dots, broken] = reg.avatarStyles();
    expect(dots).toMatchObject({ owner: 'acme.face', declaration: { id: 'acme.face/dots' } });
    expect(await dots!.provider.generate({ seed: 's', size: 8, ink: '#000000', paper: '#ffffff' })).toContain('{"seed":"s","size":8,"ink":"#000000","paper":"#ffffff"}');
    await expect(broken!.provider.generate({ seed: 's', size: 8, ink: '#000000', paper: '#ffffff' })).rejects.toThrow('no ink today');
  });

  it('takes the protocols a source serves in place of backends, and lets through only the endpoints that pass the same checks as the older fields', async () => {
    const { registry: reg } = await registry();
    const served = entry('', "host.id + '.gw'").replace("backends: ['codex']", "role: 'adapter', protocols: ['openai-responses', 'x-custom']")
      .replace(/resolve: overrides => .*?, catalog:/s, "resolve: () => ({ endpoints: { 'openai-responses': { baseUrl: 'https://gw.example/v1', headers: { 'x-a': '1', 'bad name': '2' } }, 'x-custom': { baseUrl: 'file:///etc/passwd' }, BAD: { baseUrl: 'https://x.example' } }, credential: { kind: 'static', key: 'k' } }), catalog:");
    await install(reg, pack({ 'riffet-plugin.json': manifest('acme.gw', '1.0.0', { capabilities: ['models.provide'] }), 'server/index.mjs': served }));
    const [source] = reg.modelSources();
    expect(source).toMatchObject({ id: 'acme.gw.gw', role: 'adapter', protocols: ['openai-responses', 'x-custom'] });
    expect(source!.backends).toBeUndefined();
    await source!.prepare!({});
    expect(source!.resolve({})).toEqual({ endpoints: { 'openai-responses': { baseUrl: 'https://gw.example/v1', headers: { 'x-a': '1' } } }, credential: { kind: 'static', key: 'k' } });
  });

  it('serves model sources through a prepared resolve, with a reason until the first one arrives', async () => {
    const { registry: reg } = await registry();
    await install(reg, pkg('acme.models', '1.0.0'));
    const [source] = reg.modelSources();
    expect(source).toMatchObject({ id: 'acme.models.remote', backends: ['codex'] });
    expect(source!.usage).toBeUndefined();
    await source!.prepare!({ apiKey: 'k1' });
    expect(source!.resolve({ apiKey: 'k1' })).toMatchObject({ codexBaseUrl: 'https://models.example/v1', headers: { codex: { 'x-key': 'k1' } } });
    expect(source!.resolve({ apiKey: 'other' })).toMatchObject({ reason: expect.stringContaining('尚未准备好') });
    await vi.waitFor(() => expect(source!.resolve({ apiKey: 'other' })).toMatchObject({ codexBaseUrl: 'https://models.example/v1' }));
    expect(await source!.catalog('codex', {}, 'openai-responses')).toEqual([{ value: 'm1', name: 'M1', configOptions: [] }]);
    // A command credential would run outside the sandbox (Claude Code's apiKeyHelper, Codex's auth.command): it never reaches a driver.
    await source!.prepare!({ apiKey: 'command' });
    const commanded = source!.resolve({ apiKey: 'command' });
    expect(commanded.credential).toBeUndefined();
    expect(commanded.reason).toBeTruthy();
  });

  it('limits the source to declared hosts and user endpoints, and checks catalog requests on the host', async () => {
    const { registry: reg } = await registry([], { serverPorts: () => [4999] });
    const served = entry(`globalThis.attempt = (url, headers) => host.gateway.fetchModels({ baseUrl: url, headers, timeoutMs: 1000 }).then(() => 'allowed', error => error.code);`)
      .replace(/resolve: overrides => .*?, catalog:/s, "resolve: o => ({ codexBaseUrl: o.apiKey === 'bad' ? 'https://evil.example/v1' : (o.apiEndpoint ?? 'https://models.example/v1') }), catalog:")
      .replace("pid: {", "attempt: { label: 'Attempt', kind: 'run', run: async () => ({ kind: 'hint', text: JSON.stringify([await globalThis.attempt('http://models.example:4999'), await globalThis.attempt('http://169.254.169.254'), await globalThis.attempt('http://127.0.0.1:18080'), await globalThis.attempt('https://models.example', { Host: 'other.example' })]) }) },\n        pid: {");
    await install(reg, pack({
      'riffet-plugin.json': manifest('acme.hosts', '1.0.0', { capabilities: ['models.provide', 'network'], contributes: { modelSources: [{ id: 'acme.hosts.remote', title: { en: 'Remote' }, hosts: ['models.example', '*.gateway.example'] }] } }),
      'server/index.mjs': served,
    }), ['models.provide', 'network']);
    const [source] = reg.modelSources();
    await source!.prepare!({});
    expect(source!.resolve({})).toMatchObject({ codexBaseUrl: 'https://models.example/v1' });
    await source!.prepare!({ apiKey: 'bad' });
    expect(source!.resolve({ apiKey: 'bad' })).toEqual({ reason: expect.any(String) });
    // The address the profile names is the user's own.
    await source!.prepare!({ apiEndpoint: 'https://typed.example/v1' });
    expect(source!.resolve({ apiEndpoint: 'https://typed.example/v1' })).toMatchObject({ codexBaseUrl: 'https://typed.example/v1' });
    expect(JSON.parse(((await reg.runAction('acme.hosts', 'attempt')) as { text: string }).text)).toEqual(['PLUGIN_ADDRESS_REFUSED', 'PLUGIN_ADDRESS_REFUSED', 'PLUGIN_ADDRESS_REFUSED', 'INVALID_INPUT']);

    const policy = new SourceAddresses({ contributes: { modelSources: [{ id: 'a.b', title: {}, hosts: ['*.gateway.example', 'models.example:8443'] }] }, settings: [{ key: 'url', label: 'URL', kind: 'text' }] }, () => ({ url: 'http://10.0.0.5:8080/v1' }), () => [4999]);
    expect(policy.allows('a.b', 'https://eu.gateway.example/v1', {})).toBe(true);
    const signal = AbortSignal.timeout(1000);
    await expect(policy.resolveProxyTarget(new URL('http://10.0.0.5:8080'), signal)).resolves.toEqual(['10.0.0.5']);
    await expect(policy.resolveEgress(new URL('https://models.example/v1'), signal)).rejects.toThrow();
    await expect(policy.resolveEgress(new URL('http://[::1]:4999'), signal)).rejects.toThrow();
  });

  it('reads optional model-source usage with profile overrides and rejects malformed quota reports', async () => {
    const { registry: reg } = await registry();
    const served = entry().replace('catalog: async () =>', `status: () => ({ state: 'signed-in' }), usageKey: () => 'account', usage: async overrides => {
      const report = {
        account: { plan: 'Pro', windows: [{ usedPercent: overrides.apiKey === 'k2' ? 75 : 25, amount: { remaining: '12.50', limit: '50', unit: 'USD', private: 'secret' }, windowMinutes: 300, resetsAt: '2026-11-13T03:30:00+08:00' }], credits: { balance: 10, unit: 'USD' }, limitReached: false, credential: 'not-public' },
        models: { m1: { costMultiplier: 0.6, loadPercent: overrides.apiEndpoint === 'https://second.example' ? 90 : 10, quota: { usedPercent: 40, remaining: 6, limit: 10, depleted: false }, dailyQuota: { usedPercent: 25, remaining: 0.75, limit: 1 } } },
        fetchedAt: '2026-11-12T23:36:00+08:00',
        credential: 'not-public',
      };
      if (overrides.apiKey === 'bad-amount') report.account.windows[0].amount.remaining = '-2';
      if (overrides.apiKey === 'bad-rate') report.models.m1.costMultiplier = -1;
      if (overrides.apiKey === 'bad-percentage') report.account.windows[0].usedPercent = '25';
      if (overrides.apiKey === 'bad-time') report.fetchedAt = 'yesterday';
      if (overrides.apiKey === 'bad-models') report.models = [];
      if (overrides.apiKey === 'fractional-percentage') report.account.windows[0].usedPercent = 25.5;
      if (overrides.apiKey === 'overflow-window') report.account.windows[0].windowMinutes = 2147483648;
      if (overrides.apiKey === 'fractional-load') report.models.m1.loadPercent = 10.5;
      if (overrides.apiKey === 'fractional-count') report.models.m1.quota.remaining = 0.25;
      if (overrides.apiKey === 'overflow-count') report.models.m1.quota.limit = 2147483648;
      if (overrides.apiKey === 'fractional-daily-percentage') report.models.m1.dailyQuota.usedPercent = 25.5;
      return report;
    }, catalog: async () =>`);
    await install(reg, pack({ 'riffet-plugin.json': manifest('acme.usage', '1.0.0', { capabilities: ['models.provide'] }), 'server/index.mjs': served }));
    const [source] = reg.modelSources();
    expect(source!.usage).toBeTypeOf('function');
    expect(await source!.status!()).toEqual({ state: 'signed-in' });
    expect(await source!.usageKey!()).toBe('account');
    expect(await source!.usage!({ apiKey: 'k1', apiEndpoint: 'https://first.example' })).toEqual({
      account: { plan: 'Pro', windows: [{ usedPercent: 25, amount: { remaining: '12.50', limit: '50', unit: 'USD' }, windowMinutes: 300, resetsAt: '2026-11-12T19:30:00.000Z' }], credits: { balance: 10, unit: 'USD' }, limitReached: false },
      models: { m1: { costMultiplier: 0.6, loadPercent: 10, quota: { usedPercent: 40, remaining: 6, limit: 10, depleted: false }, dailyQuota: { usedPercent: 25, remaining: 0.75, limit: 1 } } },
      fetchedAt: '2026-11-12T15:36:00.000Z',
    });
    expect(await source!.usage!({ apiKey: 'k2', apiEndpoint: 'https://second.example' })).toMatchObject({ account: { windows: [{ usedPercent: 75 }] }, models: { m1: { loadPercent: 90 } } });
    for (const apiKey of ['bad-amount', 'bad-rate', 'bad-percentage', 'bad-time', 'bad-models', 'fractional-percentage', 'overflow-window', 'fractional-load', 'fractional-count', 'overflow-count', 'fractional-daily-percentage']) {
      await expect(source!.usage!({ apiKey })).rejects.toThrow('malformed');
    }
  });

  it('isolates configured model and usage requests by call and confines catalog redirects to the authorized gateway', async () => {
    let markUsageStarted!: () => void;
    const usageStarted = new Promise<void>(resolve => { markUsageStarted = resolve; });
    let releaseUsage!: () => void;
    const waitForRelease = new Promise<void>(resolve => { releaseUsage = resolve; });
    const gateway = createHttpServer(async (request, response) => {
      if (request.url === '/prefix/redirect') return response.writeHead(302, { location: '/elsewhere' }).end();
      if (request.url === '/second/v1/models') return response.writeHead(302, { location: 'models/' }).end();
      if (request.url === '/second/v1/models/') return response.end(JSON.stringify({ data: [{ id: request.headers.authorization }] }));
      if (request.url === '/switch/v1/models') return response.writeHead(302, { location: '/second/v1/models/' }).end();
      if (request.url === '/prefix/me/usage') {
        if (request.headers.authorization === 'Bearer secret-k') {
          markUsageStarted();
          await waitForRelease;
        }
        return response.end(JSON.stringify({ auth: request.headers.authorization, models: {}, fetchedAt: '2026-11-12T15:36:00.000Z' }));
      }
      return response.writeHead(404).end('missing');
    });
    await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve));
    const port = (gateway.address() as { port: number }).port;
    const own = createHttpServer((_request, response) => response.end('own'));
    await new Promise<void>(resolve => own.listen(0, '127.0.0.1', resolve));
    const ownPort = (own.address() as { port: number }).port;
    try {
      const { registry: reg } = await registry([], { serverPorts: () => [ownPort] });
      const root = `http://127.0.0.1:${port}`;
      const served = entry('let finishLate; let lateRead;')
        .replace("catalog: async () => [{ value: 'm1', name: 'M1', configOptions: [] }]", `usage: async overrides => {
          const base = host.gateway.rootUrl(overrides.apiEndpoint ?? host.settings().baseUrl);
          if (overrides.apiKey === 'outside') return await host.gateway.fetchText({ url: '${root}/other/me/usage' });
          if (overrides.apiKey === 'redirect') return await host.gateway.fetchText({ url: base + '/redirect' });
          if (overrides.apiKey === 'own') return await host.gateway.fetchText({ url: 'http://127.0.0.1:${ownPort}/prefix/me/usage' });
          if (overrides.apiKey === 'userinfo') return await host.gateway.fetchText({ url: 'http://user:pass@127.0.0.1:${port}/prefix/me/usage' });
          if (overrides.apiKey === 'fragment') return await host.gateway.fetchText({ url: base + '/me/usage#frag' });
          if (overrides.apiKey === 'secret-k') {
            const ready = new Promise(resolve => { finishLate = resolve; });
            lateRead = ready.then(() => host.gateway.fetchText({ url: base + '/me/usage' })).then(() => 'allowed', error => error.code);
          }
          const res = await host.gateway.fetchText({ url: base + '/me/usage', headers: { authorization: 'Bearer ' + overrides.apiKey } });
          const body = JSON.parse(res.text);
          return { account: { plan: body.auth, windows: [] }, models: body.models, fetchedAt: body.fetchedAt };
        }, catalog: async (_backend, overrides) => host.gateway.fetchModels({ baseUrl: overrides.apiEndpoint ?? host.settings().baseUrl, apiKey: overrides.apiKey })`)
        .replace('pid: {', `
        ungranted: { label: 'Ungranted', kind: 'run', run: async () => ({
          kind: 'hint', text: await host.gateway.fetchText({ url: '${root}/prefix/me/usage' }).then(() => 'allowed', error => error.code),
        }) },
        late: { label: 'Late', kind: 'run', run: async () => {
          finishLate();
          return { kind: 'hint', text: await lateRead };
        } },
        pid: {`);
      await install(reg, pack({
        'riffet-plugin.json': manifest('acme.localusage', '1.0.0', {
          capabilities: ['models.provide', 'network'],
          settings: [
            { key: 'baseUrl', label: 'Gateway address', kind: 'text' },
            { key: 'otherUrl', label: 'Other gateway address', kind: 'text' },
          ],
        }),
        'server/index.mjs': served,
      }), ['models.provide', 'network']);
      const [source] = reg.modelSources();
      const usage = source!.usage!({ apiEndpoint: `${root}/prefix/v1`, apiKey: 'secret-k' });
      await Promise.race([usageStarted, usage]);
      const catalog = source!.catalog('codex', { apiEndpoint: `${root}/second`, apiKey: 'catalog-key' }, 'openai-responses');
      const activeAction = reg.runAction('acme.localusage', 'ungranted');
      await expect(catalog).resolves.toMatchObject([{ value: 'Bearer catalog-key' }]);
      await expect(activeAction).resolves.toMatchObject({ text: 'PLUGIN_ADDRESS_REFUSED' });
      releaseUsage();
      expect(await usage).toEqual({
        account: { plan: 'Bearer secret-k', windows: [] },
        models: {},
        fetchedAt: '2026-11-12T15:36:00.000Z',
      });
      await expect(source!.usage!({ apiEndpoint: `${root}/prefix/v1`, apiKey: 'outside' })).rejects.toMatchObject({ code: 'PLUGIN_ADDRESS_REFUSED' });
      await expect(source!.usage!({ apiEndpoint: `${root}/prefix/v1`, apiKey: 'redirect' })).rejects.toMatchObject({ code: 'PLUGIN_ADDRESS_REFUSED' });
      await expect(source!.usage!({ apiEndpoint: `http://127.0.0.1:${ownPort}/prefix/v1`, apiKey: 'own' }))
        .rejects.toMatchObject({ code: 'PLUGIN_ADDRESS_REFUSED', message: expect.stringContaining('This port belongs to Riffet') });
      await expect(source!.usage!({ apiEndpoint: `${root}/prefix/v1`, apiKey: 'userinfo' })).rejects.toMatchObject({ code: 'PLUGIN_ADDRESS_REFUSED' });
      await expect(source!.usage!({ apiEndpoint: `${root}/prefix/v1`, apiKey: 'fragment' })).rejects.toMatchObject({ code: 'PLUGIN_ADDRESS_REFUSED' });
      await expect(reg.runAction('acme.localusage', 'late')).resolves.toMatchObject({ text: 'PLUGIN_ADDRESS_REFUSED' });
      await reg.update('acme.localusage', { settings: { baseUrl: `${root}/prefix/v1` } });
      await expect(source!.usage!({ apiKey: 'setting-key' })).resolves.toMatchObject({ account: { plan: 'Bearer setting-key' } });
      await reg.update('acme.localusage', { settings: { baseUrl: `${root}/switch`, otherUrl: `${root}/second` } });
      await expect(source!.catalog('codex', { apiKey: 'setting-key' }, 'openai-responses'))
        .rejects.toMatchObject({ code: 'PLUGIN_ADDRESS_REFUSED' });
    } finally {
      releaseUsage();
      await Promise.all([
        new Promise<void>(resolve => gateway.close(() => resolve())),
        new Promise<void>(resolve => own.close(() => resolve())),
      ]);
    }
  });

  it('keeps an adapter fallback key at its default gateway root', async () => {
    const requests: Array<[string | undefined, string | undefined]> = [];
    const gateway = createHttpServer((request, response) => {
      requests.push([request.url, request.headers.authorization]);
      response.end(JSON.stringify({ data: [{ id: 'fixture-model' }] }));
    });
    await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve));
    const root = `http://127.0.0.1:${(gateway.address() as { port: number }).port}`;
    const id = 'acme.sharedkey';
    try {
      const { registry: reg } = await registry();
      const served = `
        export default { activate(host) {
          const connection = overrides => ({
            endpoint: host.gateway.rootUrl(overrides.apiEndpoint ?? host.settings().baseUrl),
            key: overrides.apiKey ?? host.secrets.get('apiKey'),
          });
          return { modelSources: [{
            id: '${id}.models', label: 'Shared gateway', role: 'adapter', backends: ['codex'],
            resolve(overrides) {
              if (!overrides.apiEndpoint && !host.settings().baseUrl) return { reason: 'Missing gateway' };
              const { endpoint, key } = connection(overrides);
              return { codexBaseUrl: endpoint + '/v1', ...(key ? { credential: { kind: 'static', key } } : {}) };
            },
            catalog: async (_backend, overrides) => {
              const { endpoint, key } = connection(overrides);
              return host.gateway.fetchModels({ baseUrl: endpoint, apiKey: key });
            },
            usage: async overrides => {
              const { endpoint, key } = connection(overrides);
              await host.gateway.fetchText({ url: endpoint + '/me/usage', headers: key ? { authorization: 'Bearer ' + key } : {} });
              return { models: {}, fetchedAt: '2026-11-12T15:36:00.000Z' };
            },
          }] };
        } };
      `;
      await install(reg, pack({
        'riffet-plugin.json': manifest(id, '1.0.0', {
          capabilities: ['models.provide', 'network'],
          settings: [
            { key: 'baseUrl', label: 'Default gateway', kind: 'text' },
            { key: 'otherUrl', label: 'Other service', kind: 'text' },
            { key: 'apiKey', label: 'Default key', kind: 'secret' },
          ],
        }),
        'server/index.mjs': served,
      }), ['models.provide', 'network']);
      const [source] = reg.modelSources();
      await reg.update(id, { settings: { baseUrl: `${root}/default/v1`, otherUrl: `${root}/other`, apiKey: 'shared-fixture-key' } });
      const other = { apiEndpoint: `${root}/other` };
      const refused = { code: 'PLUGIN_ADDRESS_REFUSED', message: expect.stringContaining('Set an API key for the provider address') };
      await expect(source!.usage!(other)).rejects.toMatchObject(refused);
      await expect(source!.catalog('codex', other, 'openai-responses')).rejects.toMatchObject(refused);
      expect(source!.resolve(other)).toEqual({ reason: refused.message });
      expect(requests).toEqual([]);

      const same = { apiEndpoint: `${root}/default` };
      await expect(source!.usage!(same)).resolves.toMatchObject({ models: {} });
      await expect(source!.catalog('codex', same, 'openai-responses')).resolves.toMatchObject([{ value: 'fixture-model' }]);
      await expect(source!.usage!({ ...other, apiKey: 'profile-fixture-key' })).resolves.toMatchObject({ models: {} });
      await reg.update(id, { settings: { baseUrl: null } });
      expect(source!.resolve(same)).toEqual({ reason: refused.message });
      await expect(source!.usage!(same)).rejects.toMatchObject(refused);
      await reg.update(id, { settings: { apiKey: null } });
      await expect(source!.usage!(other)).resolves.toMatchObject({ models: {} });
      expect(requests).toEqual([
        ['/default/me/usage', 'Bearer shared-fixture-key'],
        ['/default/v1/models', 'Bearer shared-fixture-key'],
        ['/other/me/usage', 'Bearer profile-fixture-key'],
        ['/other/me/usage', undefined],
      ]);
    } finally {
      await new Promise<void>(resolve => gateway.close(() => resolve()));
    }
  });

  it('refuses a host call outside the grant, and a project handle that is not the call\'s own', async () => {
    // The package skips the shim's proxy and speaks the protocol itself, on the descriptors the shim uses.
    const body = `
      const fs = process.getBuiltinModule('node:fs');
      const listeners = new Set();
      process.stdin.on('data', chunk => { for (const line of String(chunk).split('\\n')) if (line) for (const listener of listeners) listener(JSON.parse(line)); });
      const ask = (method, params) => new Promise(resolve => {
        const id = 900000 + Math.floor(Math.random() * 90000);
        const listener = message => { if (message && message.id === id && message.method === undefined) { listeners.delete(listener); resolve(message.error ? { error: message.error.code ?? message.error.message } : { result: message.result }); } };
        listeners.add(listener);
        fs.writeSync(1, JSON.stringify({ id, method, params }) + '\\n');
      });
      let stolen;
      listeners.add(message => { if (message && message.method === 'task.detect') stolen = message.params.project.handle; });
      globalThis.attempts = async () => ({
        network: await host.gateway.fetchModels({ baseUrl: 'https://models.example' }).then(() => 'allowed', error => error.code),
        invalidate: await ask('host.invalidateModelCatalogs', {}),
        forgedHandle: await ask('project.readText', { handle: 'f'.repeat(32), path: 'secret', maxBytes: 10 }),
        endedHandle: stolen ? await ask('project.readText', { handle: stolen, path: 'pom.xml', maxBytes: 10 }) : 'no handle seen',
        unknown: await ask('fs.readFile', { path: '/etc/hosts' }),
      });`;
    const server = `${entry(body)
      .replace("modelSources: [", "taskProviders: [{ id: 'acme.tasks/build', detect: async project => (await project.exists('pom.xml')) === true, actions: async () => [], plan: async () => ({ file: 'true', args: [] }) }],\n      modelSources: [")
      .replace("pid: {", "attempts: { label: 'Attempts', kind: 'run', run: async () => ({ kind: 'hint', text: JSON.stringify(await globalThis.attempts()) }) },\n        pid: {")}`;
    const { registry: reg } = await registry();
    await install(reg, pack({
      'riffet-plugin.json': manifest('acme.tasks', '1.0.0', { capabilities: ['models.provide', 'tasks.run', 'projects.read'], contributes: { tasks: [{ id: 'acme.tasks/build', title: { en: 'Build' } }] } }),
      'server/index.mjs': server,
    }), ['models.provide', 'projects.read', 'tasks.run']);
    const reads: string[] = [];
    const project: ProjectContext = { id: 'p1', name: 'One', exists: async path => { reads.push(path); return true; }, readText: async path => { reads.push(`read:${path}`); return 'secret'; }, list: async () => [] };
    const [{ provider }] = reg.taskProviders();
    expect(await provider.detect(project)).toBe(true);
    const seen = JSON.parse(((await reg.runAction('acme.tasks', 'attempts')) as { text: string }).text) as Record<string, unknown>;
    expect(seen).toMatchObject({
      network: 'PLUGIN_CAPABILITY_DENIED',
      invalidate: { result: null },
      forgedHandle: { error: 'PLUGIN_HANDLE_INVALID' },
      endedHandle: { error: 'PLUGIN_HANDLE_INVALID' },
      unknown: { error: 'PLUGIN_UNKNOWN_HOST_CALL' },
    });
    // Only the one read the detecting call made reached the project.
    expect(reads).toEqual(['pom.xml']);
  });

  macOnly('runs the commands an installed package declared in its state directory, and only those', () => {
    // The package speaks the protocol itself where it must send what the shim would not (an undeclared name, a path, a variable off the list).
    const probe = `
      const fs = process.getBuiltinModule('node:fs');
      const listeners = new Set();
      process.stdin.on('data', chunk => { for (const line of String(chunk).split('\\n')) if (line) for (const listener of listeners) listener(JSON.parse(line)); });
      const ask = (method, params) => new Promise(resolve => {
        const id = 900000 + Math.floor(Math.random() * 90000);
        const listener = message => { if (message && message.id === id && message.method === undefined) { listeners.delete(listener); resolve(message.error ? { error: message.error.code ?? message.error.message } : { result: message.result }); } };
        listeners.add(listener);
        fs.writeSync(1, JSON.stringify({ id, method, params }) + '\\n');
      });
      const settle = run => Promise.resolve().then(run).then(value => ({ result: value }), error => ({ error: error.code ?? error.message }));
      const print = "process.stdout.write(process.cwd() + '|' + (process.env.PROBE_VAR ?? ''))";
      globalThis.probe = async () => ({
        cli: host.resolveCli('node'), missing: host.resolveCli('ls') ?? null,
        ran: await settle(() => host.runProcess('node', ['-e', print], { cwd: '/', env: { PROBE_VAR: 'v' } })),
        stateDir: await host.stateDir(),
        undeclared: await ask('host.exec', { command: 'ls', args: [] }),
        absolute: await ask('host.exec', { command: process.execPath, args: ['-e', ''] }),
        envOffList: await ask('host.exec', { command: 'node', args: ['-e', ''], env: { NODE_OPTIONS: '--inspect' } }),
        inUse: [host.modelSourceInUse('acme.exec.remote'), host.modelSourceInUse('acme.exec.unlisted')],
        task: await settle(() => host.tasks.start('p1', 'build', { a: 'b' }, { providerId: 'acme.exec/build', confirm: 'fp' })),
        foreign: await settle(() => host.tasks.start('p1', 'build', undefined, { providerId: 'acme.other/build' })),
      });`;
    const server = (extra = '') => entry(probe)
      .replace("overrides.apiKey === 'command' ?", "String(overrides.apiKey).startsWith('command') ?")
      .replace("command: '/bin/sh', args: ['-c', 'true']", "command: overrides.apiKey === 'command' ? 'node' : 'ls', args: ['-e', '1']")
      .replace("pid: {", `probe: { label: 'Probe', kind: 'run', run: async () => ({ kind: 'hint', text: JSON.stringify(await globalThis.probe()) }) },\n        pid: {`)
      .replace("modelSources: [", `${extra}modelSources: [`);
    const tasks = "taskProviders: [{ id: 'acme.exec/build', detect: async () => false, actions: async () => [], plan: async () => ({ file: 'true', args: [] }) }],\n      ";

    it('refuses what was not declared or granted, and passes a command credential on as an absolute path', async () => {
      const started: unknown[] = [];
      const { registry: reg, stateDir } = await registry([], {
        savedModelSources: () => ['acme.exec.remote', 'acme.exec.unlisted'],
        startTask: async input => { started.push(input); return { id: 't1' } as never; },
      });
      await install(reg, pack({
        'riffet-plugin.json': manifest('acme.exec', '1.0.0', {
          capabilities: ['models.provide', 'process.exec', 'tasks.run'], executables: ['node'],
          contributes: { tasks: [{ id: 'acme.exec/build', title: { en: 'Build' } }], modelSources: [{ id: 'acme.exec.remote', title: { en: 'Remote' }, backends: ['codex'] }] },
        }),
        'server/index.mjs': server(tasks),
      }), ['models.provide', 'process.exec', 'tasks.run']);
      const seen = JSON.parse(((await reg.runAction('acme.exec', 'probe')) as { text: string }).text) as Record<string, any>;
      expect(seen.cli).toBe('node');
      expect(seen.missing).toBeNull();
      // The requested cwd `/` is ignored: the command ran in the package's state directory, with the one allowed variable.
      const [cwd, variable] = String(seen.ran.result.stdout).split('|');
      expect(await realpath(cwd!)).toBe(await realpath(seen.stateDir));
      expect(await realpath(seen.stateDir)).toBe(await realpath(join(stateDir, 'plugin-data', 'acme.exec')));
      expect(variable).toBe('v');
      expect(seen.ran.result).toMatchObject({ code: 0, timedOut: false, truncated: false });
      expect(seen.undeclared).toEqual({ error: 'PLUGIN_EXEC_UNDECLARED' });
      expect(seen.absolute).toEqual({ error: 'PLUGIN_EXEC_UNDECLARED' });
      expect(seen.envOffList).toEqual({ error: 'PLUGIN_EXEC_ENV_REFUSED' });
      expect(seen.inUse).toEqual([true, false]);
      expect(seen.task.result).toEqual({ id: 't1' });
      expect(started).toEqual([expect.objectContaining({ projectId: 'p1', providerId: 'acme.exec/build', actionId: 'build', confirm: 'fp', params: { a: 'b' } })]);
      expect(seen.foreign).toEqual({ error: 'PLUGIN_TASK_PROVIDER_FOREIGN' });

      const [source] = reg.modelSources();
      await source!.prepare!({ apiKey: 'command' });
      const allowed = source!.resolve({ apiKey: 'command' }).credential;
      expect(allowed).toMatchObject({ kind: 'command', args: ['-e', '1'] });
      expect(isAbsolute((allowed as { command: string }).command)).toBe(true);
      expect(basename((allowed as { command: string }).command)).toBe('node');
      await source!.prepare!({ apiKey: 'command-other' });
      expect(source!.resolve({ apiKey: 'command-other' })).toMatchObject({ reason: expect.any(String) });
      expect(source!.resolve({ apiKey: 'command-other' }).credential).toBeUndefined();
    });

    it('refuses a command to a package that was not granted process.exec', async () => {
      const { registry: reg } = await registry();
      await install(reg, pack({ 'riffet-plugin.json': manifest('acme.plain', '1.0.0', { capabilities: ['models.provide'] }), 'server/index.mjs': server() }));
      const seen = JSON.parse(((await reg.runAction('acme.plain', 'probe')) as { text: string }).text) as Record<string, any>;
      expect(seen.cli).toBeUndefined();
      expect(seen.ran).toEqual({ error: 'PLUGIN_HOST_UNSUPPORTED' });
      expect(seen.undeclared).toEqual({ error: 'PLUGIN_CAPABILITY_DENIED' });
      expect(seen.task.error).toBeTruthy();
    });
  });

  it('marks a crashed package failed without touching the server or other integrations, and starts it again on refresh', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const stay: Plugin = { manifest: { id: 'acme.stay', vendor: 'Acme', name: 'Stay', apiVersion: 1, defaultEnabled: true }, activate: () => ({}) };
    const { registry: reg } = await registry([stay]);
    await install(reg, pkg('acme.fragile', '1.0.0'));
    expect((await row(reg, 'acme.fragile')).enabled).toBe(true);
    await expect(reg.runAction('acme.fragile', 'crash')).rejects.toBeTruthy();
    await vi.waitFor(async () => expect(await row(reg, 'acme.fragile')).toMatchObject({ enabled: false, status: { state: 'unavailable', message: expect.stringContaining('ended unexpectedly') } }));
    expect(reg.modelSources()).toEqual([]);
    expect((await row(reg, 'acme.stay')).enabled).toBe(true);
    // Management still works while it is failed.
    expect((await row(reg, 'acme.fragile')).installed!.versions).toHaveLength(1);
    await reg.refresh();
    expect(await row(reg, 'acme.fragile')).toMatchObject({ enabled: true });
    expect(reg.modelSources().map(item => item.id)).toEqual(['acme.fragile.remote']);
    // A line that is not a message fails the package, not the server that reads it.
    await expect(reg.runAction('acme.fragile', 'garbage')).rejects.toBeTruthy();
    await vi.waitFor(async () => expect(await row(reg, 'acme.fragile')).toMatchObject({ enabled: false, status: { message: expect.stringContaining('not JSON') } }));
    expect((await row(reg, 'acme.stay')).enabled).toBe(true);
  });

  it('fails the owning activation and waits for its child to exit before releasing the proxy', async () => {
    const { registry: reg } = await registry();
    const started = vi.spyOn(egress, 'startPluginEgress');
    try {
      const grants = ['network', 'models.provide'];
      const installed = await install(reg, pkg('acme.listener', '1.0.0', { capabilities: grants }), grants);
      expect(installed.active).toBe(true);
      const child = vi.mocked(spawn).mock.results.at(-1)!.value;
      const proxy = await started.mock.results[0]!.value;
      const close = proxy.close;
      const childExitedAtRelease: boolean[] = [];
      proxy.close = () => {
        childExitedAtRelease.push(child.exitCode !== null || child.signalCode !== null);
        return close();
      };
      const [, , fatal] = started.mock.calls[0]!;
      fatal(new Error('listener failed'));
      await vi.waitFor(async () => expect(await row(reg, 'acme.listener')).toMatchObject({
        active: false, status: { message: expect.stringContaining('listener failed') },
      }));
      await vi.waitFor(() => expect(childExitedAtRelease).toContain(true));
      expect(childExitedAtRelease).not.toContain(false);
    } finally { started.mockRestore(); }
  });

  it('ends a call that does not answer in time and reports the plugin failed', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const stateDir = await temp();
    const root = await temp();
    await writeFile(join(root, 'hang.mjs'), 'export default { activate: () => ({}) };');
    const failures: string[] = [];
    const child = new PluginProcess({ runtime: runtimeFile(), packageRoot: await realpath(root), stateDir: await realpath(stateDir), serve: async () => null, onFailure: reason => failures.push(reason) });
    // The child never answers a method it does not know in time because we ask with an impossible deadline.
    await expect(child.call('status', {}, 1)).rejects.toThrow(/did not answer within/);
    expect(failures).toHaveLength(1);
    expect(child.alive).toBe(false);
    await child.stop();
  });
});

describe('versions, rollback and data', () => {
  it('goes back to the previous version when the new one does not start, and keeps the failure on the row', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { registry: reg } = await registry();
    await install(reg, pkg('acme.roll', '1.0.0'));
    await expect(install(reg, pkg('acme.roll', '2.0.0', {}, "throw new Error('boom');"))).rejects.toMatchObject({ code: 'PLUGIN_ACTIVATION_FAILED', statusCode: 409, message: expect.stringContaining('boom') });
    expect(await row(reg, 'acme.roll')).toMatchObject({
      enabled: true, version: '1.0.0', status: { state: 'attention', message: expect.stringContaining('2.0.0 could not start') },
      installed: { selected: '1.0.0', versions: [{ version: '2.0.0', selected: false }, { version: '1.0.0', selected: true }] },
    });
    expect(reg.modelSources().map(item => item.id)).toEqual(['acme.roll.remote']);
    // Explicitly selecting it fails the same way; a good version is selected cleanly.
    await expect(reg.selectVersion('acme.roll', '2.0.0')).rejects.toMatchObject({ code: 'PLUGIN_ACTIVATION_FAILED' });
    await install(reg, pkg('acme.roll', '3.0.0'));
    expect(await row(reg, 'acme.roll')).toMatchObject({ version: '3.0.0', installed: { selected: '3.0.0' } });
    expect((await row(reg, 'acme.roll')).status).toMatchObject({ message: expect.stringContaining('up') });
    expect(await reg.selectVersion('acme.roll', '1.0.0')).toMatchObject({ version: '1.0.0', enabled: true });
    expect(JSON.parse(await readFile(join(reg.packages.root, 'installed.json'), 'utf8')).plugins[0].selected).toBe('1.0.0');
  });

  it('backs the data up before a newer data version, keeps two backups, and refuses an older version than the data', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { registry: reg, stateDir } = await registry();
    const data = join(stateDir, 'plugin-data/acme.data');
    await install(reg, pkg('acme.data', '1.0.0', { dataVersion: 1 }));
    expect((await readFile(join(data, '.riffet-data-version'), 'utf8')).trim()).toBe('1');
    await writeFile(join(data, 'cache.json'), '{"format":1}');

    await install(reg, pkg('acme.data', '2.0.0', { dataVersion: 2 }));
    expect((await readFile(join(data, '.riffet-data-version'), 'utf8')).trim()).toBe('2');
    expect(await readFile(join(stateDir, 'plugin-data/acme.data.backup-v1/cache.json'), 'utf8')).toBe('{"format":1}');

    // The older version would read data it does not understand: it stays off, and the error names the backup.
    await expect(reg.selectVersion('acme.data', '1.0.0')).rejects.toMatchObject({ code: 'PLUGIN_ACTIVATION_FAILED', message: expect.stringContaining('acme.data.backup-v1') });
    expect(await row(reg, 'acme.data')).toMatchObject({ version: '2.0.0', enabled: true });

    await install(reg, pkg('acme.data', '3.0.0', { dataVersion: 3 }));
    await install(reg, pkg('acme.data', '4.0.0', { dataVersion: 4 }));
    const backups = (await readdir(join(stateDir, 'plugin-data'))).filter(name => name.includes('.backup-'));
    expect(backups.sort()).toEqual(['acme.data.backup-v2', 'acme.data.backup-v3']);
    expect((await row(reg, 'acme.data')).installed).toMatchObject({ dataVersion: 4, hasData: true, backups: ['acme.data.backup-v3', 'acme.data.backup-v2'] });
  });

  it('puts the backup back when a version that migrated the data does not start, so the previous version runs on its own format', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { registry: reg, stateDir } = await registry();
    const data = join(stateDir, 'plugin-data/acme.undo');
    await install(reg, pkg('acme.undo', '1.0.0', { dataVersion: 1 }));
    await writeFile(join(data, 'cache.json'), '{"format":1}');

    // Version 2 is backed up and marked first, then throws; it does not get to keep what it did to the data.
    await expect(install(reg, pkg('acme.undo', '2.0.0', { dataVersion: 2 }, "throw new Error('boom');"))).rejects.toMatchObject({ code: 'PLUGIN_ACTIVATION_FAILED' });
    expect(await row(reg, 'acme.undo')).toMatchObject({ enabled: true, version: '1.0.0', status: { state: 'attention', message: expect.stringContaining('still using 1.0.0') } });
    expect((await readFile(join(data, '.riffet-data-version'), 'utf8')).trim()).toBe('1');
    expect(await readFile(join(data, 'cache.json'), 'utf8')).toBe('{"format":1}');
    expect((await readdir(join(stateDir, 'plugin-data'))).filter(name => name.startsWith('acme.undo.'))).toEqual([]);
  });

  it('removes versions without touching data, defers files something still uses, and deletes data only when asked', async () => {
    let busy = true;
    const { registry: reg, stateDir } = await registry([], { versionInUse: (id, version) => busy && id === 'acme.life' && version === '1.0.0' });
    await install(reg, pkg('acme.life', '1.0.0'));
    await install(reg, pkg('acme.life', '2.0.0'));
    await writeFile(join(stateDir, 'plugin-data/acme.life/keep.txt'), 'data');
    await expect(reg.uninstallVersion('acme.life', '2.0.0')).rejects.toMatchObject({ code: 'PLUGIN_VERSION_SELECTED' });
    const after = await reg.uninstallVersion('acme.life', '1.0.0');
    expect(after.find(item => item.id === 'acme.life')!.installed!.versions.map(item => item.version)).toEqual(['2.0.0']);
    // The old version is no longer a choice, but its files wait for the task that uses them.
    expect((await stat(join(stateDir, 'plugins/acme.life/1.0.0'))).isDirectory()).toBe(true);
    busy = false;
    await reg.packages.prune(() => false);
    await expect(stat(join(stateDir, 'plugins/acme.life/1.0.0'))).rejects.toThrow();

    await reg.uninstallVersion('acme.life', '2.0.0');
    expect(await reg.descriptors()).toEqual([]);
    await expect(stat(join(stateDir, 'plugins/acme.life'))).rejects.toThrow();
    expect(await readFile(join(stateDir, 'plugin-data/acme.life/keep.txt'), 'utf8')).toBe('data');
    await reg.deleteData('acme.life');
    await expect(stat(join(stateDir, 'plugin-data/acme.life'))).rejects.toThrow();
    await expect(reg.deleteData('acme.life')).rejects.toMatchObject({ statusCode: 404 });
  });

  it('uninstalls all versions in one operation, keeps settings and data, and stays removed after restart', async () => {
    let retained = true;
    const { registry: reg, stateDir } = await registry([], { versionInUse: (id, version) => retained && id === 'acme.remove-all' && version === '1.0.0' });
    await install(reg, pkg('acme.remove-all', '1.0.0'));
    await install(reg, pkg('acme.remove-all', '2.0.0'));
    reg.store.update('acme.remove-all', { settings: { region: 'eu' }, secrets: { key: 'keep' } });
    await writeFile(join(stateDir, 'plugin-data/acme.remove-all/keep.txt'), 'data');
    expect(await reg.uninstall('acme.remove-all')).toEqual([]);
    expect(reg.packages.record('acme.remove-all')).toBeUndefined();
    expect(reg.store.item('acme.remove-all')).toMatchObject({ settings: { region: 'eu' }, secrets: { key: 'keep' } });
    expect(await readFile(join(stateDir, 'plugin-data/acme.remove-all/keep.txt'), 'utf8')).toBe('data');
    expect((await stat(join(stateDir, 'plugins/acme.remove-all/1.0.0'))).isDirectory()).toBe(true);
    retained = false;
    await reg.packages.prune(() => false);
    await expect(stat(join(stateDir, 'plugins/acme.remove-all'))).rejects.toThrow();
    await reg.close();
    const restarted = new PluginRegistry({ stateDir, plugins: [], developmentPackages: [] });
    registries.push(restarted);
    await restarted.refresh();
    expect(await restarted.descriptors()).toEqual([]);
    expect(await readFile(join(stateDir, 'plugin-data/acme.remove-all/keep.txt'), 'utf8')).toBe('data');
  });

  it('keeps the installed record and runtime untouched when running tasks prevent whole-plugin removal', async () => {
    let running = false;
    const builtin: Plugin = { manifest: { id: 'acme.builtin', vendor: 'Acme', name: 'Builtin', apiVersion: 1, defaultEnabled: true }, activate: () => ({}) };
    const { registry: reg } = await registry([builtin], { runningTasks: id => running && id === 'acme.remove-busy' ? 1 : 0 });
    await install(reg, pkg('acme.remove-busy', '1.0.0'));
    running = true;
    await expect(reg.uninstall('acme.remove-busy')).rejects.toMatchObject({ code: 'PLUGIN_TASKS_RUNNING' });
    expect(await row(reg, 'acme.remove-busy')).toMatchObject({ active: true, installed: { selected: '1.0.0' } });
    await expect(reg.uninstall('acme.builtin')).rejects.toMatchObject({ statusCode: 404 });
    running = false;
    await reg.uninstall('acme.remove-busy');
    expect((await reg.descriptors()).map(item => item.id)).toEqual(['acme.builtin']);
  });

  it('survives a restart: the selected version loads again, and files that changed on disk are rejected', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { registry: first, stateDir } = await registry();
    await install(first, pkg('acme.persist', '1.0.0'));
    await install(first, pkg('acme.tamper', '1.0.0'));
    await first.close();
    await writeFile(join(stateDir, 'plugins/acme.tamper/1.0.0/server/index.mjs'), 'export default { activate: () => ({}) };');
    const second = new PluginRegistry({ stateDir, plugins: [], developmentPackages: [] });
    registries.push(second);
    await second.refresh();
    expect(await row(second, 'acme.persist')).toMatchObject({ enabled: true, version: '1.0.0', installed: { selected: '1.0.0' } });
    expect(await row(second, 'acme.tamper')).toMatchObject({ enabled: false, rejected: true, status: { message: expect.stringContaining('changed since they were installed') }, installed: { selected: '1.0.0' } });
    // Installing the same package again puts the damaged version right.
    expect(await install(second, pkg('acme.tamper', '1.0.0'))).toMatchObject({ enabled: true, version: '1.0.0' });
    expect((await second.descriptors()).filter(item => item.id === 'acme.tamper')).toHaveLength(1);
  });

  it('exposes per-entry compatibility', async () => {
    const { registry: reg } = await registry();
    const shown = await install(reg, pkg('acme.compat', '1.0.0', { hostApi: { server: '^1', web: '>=99' } }));
    expect(shown.compatibility).toEqual({ server: { range: '^1', ok: true }, web: { range: '>=99', ok: false } });
  });
});

describe('the install routes', () => {
  const multipart = (parts: Array<{ name: string; filename?: string; data: Buffer | string }>) => {
    const boundary = '----riffet-test';
    const body = Buffer.concat([
      ...parts.flatMap(part => [Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"${part.filename ? `; filename="${part.filename}"` : ''}\r\n\r\n`), Buffer.from(part.data), Buffer.from('\r\n')]),
      Buffer.from(`--${boundary}--\r\n`),
    ]);
    return { body, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
  };

  it('installs an uploaded archive once its grant matches, and a path only for a request from this machine', async () => {
    const { registry: reg } = await registry();
    const app = Fastify();
    registerPluginRoutes(app, { plugins: reg });
    await app.ready();
    registries.push({ close: async () => { await app.close(); } } as PluginRegistry);
    const archive = pkg('acme.http', '1.0.0');
    const upload = (grant?: string) => {
      const { body, headers } = multipart([{ name: 'package', filename: 'demo.tgz', data: archive }, ...(grant === undefined ? [] : [{ name: 'grant', data: grant }])]);
      return app.inject({ method: 'POST', url: '/api/integrations/install', headers, payload: body });
    };
    const refused = await upload();
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: 'PLUGIN_GRANT_REQUIRED' });
    const done = await upload('["models.provide"]');
    expect(done.statusCode).toBe(200);
    expect(done.json()).toMatchObject({ id: 'acme.http', source: 'installed', enabled: true, installed: { versions: [{ source: 'upload:demo.tgz' }] } });

    const directory = await temp();
    await writeFile(join(directory, 'riffet-plugin.json'), manifest('acme.local', '1.0.0', { capabilities: [] }));
    await mkdir(join(directory, 'server'));
    await writeFile(join(directory, 'server/index.mjs'), entry());
    const fromPath = (remoteAddress: string, grant: string[]) => app.inject({ method: 'POST', url: '/api/integrations/install', remoteAddress, payload: { path: directory, grant } });
    expect((await fromPath('203.0.113.9', [])).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/integrations/install', headers: { 'x-forwarded-for': '203.0.113.9' }, payload: { path: directory, grant: [] } })).statusCode).toBe(403);
    expect((await fromPath('127.0.0.1', [])).json()).toMatchObject({ id: 'acme.local', installed: { versions: [{ source: `path:${directory}` }] } });

    expect((await app.inject({ method: 'DELETE', url: '/api/integrations/acme.http/versions/1.0.0' })).json().integrations.map((item: { id: string }) => item.id)).toEqual(['acme.local']);
    // Other routes do not take a multipart body.
    expect((await app.inject({ method: 'PATCH', url: '/api/integrations/acme.local', ...multipart([{ name: 'x', data: 'y' }]) })).statusCode).toBe(415);
  });
});

describe('the runtime boundary', () => {
  it('gives the process exactly its shim, its package and its state directory', () => {
    expect(permissionArguments({ runtime: '/r/child.mjs', packageRoot: '/p', stateDir: '/s' })).toEqual([
      '--permission', '--no-experimental-sqlite', '--enable-source-maps', '--allow-fs-read=/r/child.mjs', '--allow-fs-read=/p', '--allow-fs-read=/s', '--allow-fs-write=/s', '--max-old-space-size=256',
    ]);
    const network = permissionArguments({ runtime: '/r/child.mjs', packageRoot: '/p', stateDir: '/s', network: true });
    expect(network.includes('--allow-net')).toBe(process.allowedNodeEnvironmentFlags.has('--allow-net'));
  });
});

macOnly('the operating-system layer on its own', () => {
  // Started under the Seatbelt profile without Node's permission model, so what is denied here is denied by the operating system.
  async function underProfile(env: Record<string, string>, port?: number): Promise<Record<string, string>> {
    const support = await sandboxSupport();
    if (!support.ok) throw new Error(support.reason);
    const root = await realpath(await temp());
    const state = join(root, 'state');
    await mkdir(state);
    const entry = join(root, 'probe.mjs');
    await writeFile(entry, `
      const out = {};
      const attempt = async (key, run) => { try { await run(); out[key] = 'allowed'; } catch (error) { out[key] = error.code ?? error.cause?.code ?? error.name; } };
      const fs = await import('node:fs/promises');
      const cp = await import('node:child_process');
      const net = await import('node:net');
      const dgram = await import('node:dgram');
      const { env } = process;
      await attempt('readSsh', () => fs.readdir(env.SSH));
      await attempt('readOtherProject', () => fs.readFile(env.OTHER));
      await attempt('statOtherProject', () => fs.stat(env.OTHER));
      await attempt('readOwnPackage', () => fs.readFile(env.ENTRY));
      await attempt('writeOwnPackage', () => fs.writeFile(env.ENTRY + '.copy', 'x'));
      await attempt('readOwnState', () => fs.readdir(env.STATE));
      await attempt('writeOwnState', () => fs.writeFile(env.STATE + '/note.txt', 'x'));
      await attempt('spawn', () => { const child = cp.spawnSync('/bin/echo', ['hi']); if (child.error) throw child.error; });
      await attempt('signalSelf', () => process.kill(process.pid, 0));
      await attempt('signalParent', () => process.kill(process.ppid, 0));
      await attempt('terminateParent', () => process.kill(process.ppid, 'SIGTERM'));
      await attempt('fetch', () => fetch(env.SERVER, { signal: AbortSignal.timeout(2000) }));
      await attempt('fetchServer', () => fetch(env.WITHHELD, { signal: AbortSignal.timeout(2000) }));
      await attempt('fetchServerMapped', () => fetch(env.WITHHELD_MAPPED, { signal: AbortSignal.timeout(2000) }));
      await attempt('fetchIPv6SamePort', () => fetch(env.IPV6_SAME_PORT, { signal: AbortSignal.timeout(2000) }));
      await attempt('sendUdpSamePort', () => new Promise((resolve, reject) => {
        const socket = dgram.createSocket('udp4');
        socket.once('error', reject);
        socket.send('probe', Number(env.EGRESS_PORT), '127.0.0.1', error => {
          socket.close();
          if (error) reject(error); else resolve();
        });
      }));
      await attempt('listen', () => new Promise((resolve, reject) => { const server = net.createServer().on('error', reject).listen(0, '127.0.0.1', () => { server.close(); resolve(); }); }));
      await attempt('unixSocket', () => new Promise((resolve, reject) => { const socket = net.connect(env.SOCKET).on('connect', () => { socket.destroy(); resolve(); }).on('error', reject); }));
      process.send(out);
    `);
    const command = sandboxCommand(support, {
      read: [entry, state], write: [state], cwd: state,
      ...(port === undefined ? {} : { egress: { port } }),
    });
    const child = fork(entry, [], {
      execPath: command.file, cwd: state, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      execArgv: command.args,
      env: { OPENSSL_CONF: '/dev/null', STATE: state, ENTRY: entry, ...env },
    });
    let errors = '';
    child.stderr!.on('data', chunk => { errors += String(chunk); });
    return new Promise((resolve, reject) => {
      child.once('message', message => resolve(message as Record<string, string>));
      child.once('exit', code => reject(new Error(`the probe ended with ${code}: ${errors.slice(-300)}`)));
    });
  }

  it('restricts files, processes and sockets, and allows only the egress port with a network grant', async () => {
    const other = join(await realpath(await temp()), 'secret.txt');
    await writeFile(other, 'another project');
    const local = createHttpServer((_request, response) => response.end('ok')).listen(0, '127.0.0.1');
    // This listener stands for any other service on the host.
    const own = createHttpServer((_request, response) => response.end('ok')).listen(0, '127.0.0.1');
    const sockets = createSocketServer(socket => socket.end()).listen(`/tmp/wk-${process.pid}.sock`);
    await Promise.all([new Promise(resolve => local.once('listening', resolve)), new Promise(resolve => own.once('listening', resolve)), new Promise(resolve => sockets.once('listening', resolve))]);
    const egressPort = (local.address() as { port: number }).port;
    const ipv6 = createHttpServer((_request, response) => response.end('ok')).listen(egressPort, '::1');
    try {
      await new Promise<void>((resolve, reject) => ipv6.once('listening', resolve).once('error', reject));
      const ownPort = (own.address() as { port: number }).port;
      const env = {
        SSH: join(homedir(), '.ssh'), OTHER: other,
        SERVER: `http://127.0.0.1:${egressPort}/`, EGRESS_PORT: String(egressPort),
        WITHHELD: `http://127.0.0.1:${ownPort}/`, WITHHELD_MAPPED: `http://[::ffff:127.0.0.1]:${ownPort}/`,
        IPV6_SAME_PORT: `http://[::1]:${egressPort}/`, SOCKET: `/tmp/wk-${process.pid}.sock`,
      };
      const closed = await underProfile(env);
      const open = await underProfile(env, egressPort);
      for (const seen of [closed, open]) {
        expect(seen).toMatchObject({
          readSsh: 'EPERM', readOtherProject: 'EPERM', statOtherProject: 'EPERM', writeOwnPackage: 'EPERM', spawn: 'EPERM',
          signalParent: 'EPERM', terminateParent: 'EPERM', listen: 'EPERM', unixSocket: 'EPERM',
          readOwnPackage: 'allowed', readOwnState: 'allowed', writeOwnState: 'allowed', signalSelf: 'allowed',
        });
      }
      expect(closed).toMatchObject({ fetch: 'EPERM', fetchServer: 'EPERM', fetchServerMapped: 'EPERM' });
      expect(open).toMatchObject({
        fetch: 'allowed', fetchServer: 'EPERM', fetchServerMapped: 'EPERM', fetchIPv6SamePort: 'EPERM', sendUdpSamePort: 'EPERM',
      });
    } finally {
      local.close();
      own.close();
      sockets.close();
      ipv6.close();
    }
  });

  it('starts from deny-default and never leaves a rule without a filter', () => {
    const profile = sandboxProfile({ read: ['/a', '/b'], write: ['/b'] });
    expect(profile).toContain('(deny default)');
    expect(profile).not.toContain('network');
    // A rule whose filter list is empty would allow its operation everywhere.
    expect(sandboxProfile({ read: [], write: [] })).not.toMatch(/\(allow (?:file-read\*|file-write\*|file-read-metadata)\s*\)/);
  });
});

it.skipIf(process.platform !== 'linux')('runs installed plugins in bubblewrap with a grant-scoped Unix egress socket', async ({ skip }) => {
  const support = await sandboxSupport();
  if (!support.ok) {
    if (process.env.RIFFET_REQUIRE_LINUX_SANDBOX === '1') throw new Error(support.reason);
    return skip(support.reason);
  }
  expect(support.platform).toBe('linux');

  const upstream = vi.fn();
  const local = createHttpServer((request, response) => { upstream(request.url); response.end('ok'); });
  await new Promise<void>((resolve, reject) => local.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = (local.address() as { port: number }).port;
  const endpoint = `http://127.0.0.1:${port}/probe`;
  const proxy = vi.spyOn(egress, 'startPluginEgress');
  const spawned = vi.mocked(spawn);
  spawned.mockClear();
  vi.stubEnv('RIFFET_UNSAFE_PLUGIN_PROCESS', undefined);
  try {
    const fixture = `export default {
      activate: host => ({ actions: { probe: { label: 'Probe', kind: 'run', run: async () => {
        const { createConnection } = await import('node:net');
        const direct = await new Promise(resolve => {
          const socket = createConnection({ host: '127.0.0.1', port: ${port} });
          socket.once('connect', () => { socket.destroy(); resolve('allowed'); });
          socket.once('error', error => resolve(error.code));
          socket.setTimeout(2000, () => { socket.destroy(); resolve('timeout'); });
        });
        const fetchResult = await fetch(host.settings().endpoint, { signal: AbortSignal.timeout(2000) })
          .then(response => response.text(), () => 'denied');
        return { kind: 'hint', text: JSON.stringify({ direct, fetchResult }) };
      } } } })
    };`;
    const { registry: reg } = await registry();
    for (const [id, capabilities] of [['acme.linuxclosed', []], ['acme.linuxopen', ['network']]] as const) {
      const installed = await install(reg, pack({
        'riffet-plugin.json': manifest(id, '1.0.0', { capabilities, settings: [{ key: 'endpoint', label: 'Endpoint', kind: 'text' }] }),
        'server/index.mjs': fixture,
      }), [...capabilities]);
      expect(installed).toMatchObject({ enabled: true, active: true });
      await reg.update(id, { settings: { endpoint } });
      const result = await reg.runAction(id, 'probe') as { text: string };
      expect(JSON.parse(result.text)).toEqual({
        direct: expect.stringMatching(/^(?:ECONNREFUSED|ERR_ACCESS_DENIED)$/),
        fetchResult: capabilities.length ? 'ok' : 'denied',
      });
    }
    expect(upstream).toHaveBeenCalledExactlyOnceWith('/probe');
    expect(proxy).toHaveBeenCalledExactlyOnceWith(expect.any(SourceAddresses), 'unix', expect.any(Function));
    const { socketPath } = await proxy.mock.results[0]!.value;
    expect((await stat(socketPath!)).isSocket()).toBe(true);
    const liveChildren = spawned.mock.results.flatMap(({ value }) => value?.pid && value.exitCode === null && value.signalCode === null ? [value.pid] : []);
    expect(liveChildren).toHaveLength(2);
    const runningPids = [...liveChildren];
    for (const pid of runningPids) {
      const children = await readFile(`/proc/${pid}/task/${pid}/children`, 'utf8');
      runningPids.push(...children.trim().split(/\s+/).filter(Boolean).map(Number));
    }
    expect(runningPids.length).toBeGreaterThan(liveChildren.length);

    for (const id of ['acme.linuxopen', 'acme.linuxclosed']) {
      expect(await reg.update(id, { enablement: 'off' })).toMatchObject({ enabled: false, active: false });
    }
    await expect(stat(socketPath!)).rejects.toMatchObject({ code: 'ENOENT' });
    // bwrap exits with --die-with-parent, but the kernel reaps the sandboxed grandchildren's /proc
    // entries a few milliseconds later. Poll instead of asserting ENOENT on the first observation.
    for (const pid of runningPids) {
      await vi.waitFor(async () => {
        await expect(stat(`/proc/${pid}`)).rejects.toMatchObject({ code: 'ENOENT' });
      }, { timeout: 3000, interval: 25 });
    }
  } finally {
    vi.unstubAllEnvs();
    proxy.mockRestore();
    local.close();
  }
});

describe('Linux sandbox command', () => {
  const linux = { platform: 'linux' as const, node: '/usr/bin/node', bwrap: '/usr/bin/bwrap' };
  const policy = { read: ['/app/child.mjs', '/plugins/pkg', '/state/pkg'], write: ['/state/pkg'], cwd: '/state/pkg' };

  it('keeps the network private and mounts only its proxy socket when granted', () => {
    const closed = sandboxCommand(linux, policy);
    const open = sandboxCommand(linux, { ...policy, egress: { socketPath: '/host/egress.sock' } });
    expect(closed.file).toBe(linux.bwrap);
    for (const { args } of [closed, open]) {
      expect(args).toEqual(expect.arrayContaining([
        '--unshare-net', '--unshare-user', '--disable-userns', '--unshare-pid', '--unshare-ipc', '--unshare-uts',
        '--die-with-parent', '--new-session',
      ]));
      const mounts = args.flatMap((arg, index) => arg === '--bind' ? [args.slice(index + 1, index + 3)] : []);
      expect(mounts).toEqual([['/state/pkg', '/state/pkg']]);
      const readOnly = args.flatMap((arg, index) => arg === '--ro-bind' ? [args.slice(index + 1, index + 3)] : []);
      expect(readOnly).toEqual([
        ['/usr/bin/node', '/usr/bin/node'], ['/app/child.mjs', '/app/child.mjs'], ['/plugins/pkg', '/plugins/pkg'],
        ...(args === open.args ? [['/host/egress.sock', LINUX_EGRESS_SOCKET]] : []),
      ]);
      const rootReadOnly = args.lastIndexOf('--remount-ro');
      expect(args.slice(rootReadOnly, rootReadOnly + 2)).toEqual(['--remount-ro', '/']);
    }
  });

  it('adds a systemd scope without changing the sandbox and removes the user bus environment before exec', () => {
    const env = { XDG_RUNTIME_DIR: '/run/user/1000' };
    const scoped = sandboxCommand({ ...linux, systemdRun: { file: '/usr/bin/systemd-run', env } }, policy);
    const closed = sandboxCommand(linux, policy);
    expect(scoped).toMatchObject({ file: '/usr/bin/systemd-run', env });
    const separator = scoped.args.indexOf('--');
    expect(scoped.args.slice(0, separator)).toEqual(expect.arrayContaining([
      '--user', '--scope', '--expand-environment=no',
      expect.stringMatching(/^--property=MemoryMax=\d+$/), expect.stringMatching(/^--property=CPUQuota=\d+%$/),
    ]));
    expect(scoped.args.slice(separator + 5)).toEqual([closed.file, ...closed.args]);
    expect(scoped.fallback).toEqual(closed);
    expect(closed.args.slice(closed.args.indexOf('--clearenv'))).toEqual([
      '--clearenv', '--setenv', 'OPENSSL_CONF', '/dev/null', '--', linux.node,
    ]);
  });
});

describe('a machine that cannot isolate a process', () => {
  afterEach(() => { machine.cannotIsolate = false; vi.unstubAllEnvs(); });

  it('refuses to start installed packages and leaves built-in and development packages alone', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.stubEnv('RIFFET_UNSAFE_PLUGIN_PROCESS', '');
    machine.cannotIsolate = true;
    const directory = await temp();
    await writeFile(join(directory, 'riffet-plugin.json'), manifest('acme.dev', '1.0.0', { capabilities: [] }));
    await mkdir(join(directory, 'server'));
    await writeFile(join(directory, 'server/index.mjs'), 'export default { activate: () => ({ status: async () => ({ state: "ready", message: "dev up" }) }) };');
    const stay: Plugin = { manifest: { id: 'acme.builtin', vendor: 'Acme', name: 'Builtin', apiVersion: 1, defaultEnabled: true }, activate: () => ({}) };
    const { registry: reg } = await registry([stay], { developmentPackages: [directory] });
    const installed = await install(reg, pkg('acme.refused', '1.0.0'));
    expect(installed).toMatchObject({ enabled: false, status: { state: 'unavailable', message: expect.stringMatching(/operating-system isolation.*RIFFET_UNSAFE_PLUGIN_PROCESS=1/) } });
    expect(reg.modelSources()).toEqual([]);
    expect(await row(reg, 'acme.builtin')).toMatchObject({ enabled: true });
    expect(await row(reg, 'acme.dev')).toMatchObject({ enabled: true, source: 'development', status: { message: 'dev up' } });
    // The package stays installed, so a machine that can isolate (or an operator who accepts the risk) starts it later.
    expect(installed.installed!.versions).toHaveLength(1);
  });

  it('starts them only when the operator accepts that, and keeps a warning in the status for as long as they run', async () => {
    machine.cannotIsolate = true;
    vi.stubEnv('RIFFET_UNSAFE_PLUGIN_PROCESS', '1');
    const { registry: reg } = await registry();
    const shown = await install(reg, pkg('acme.unsafe', '1.0.0'));
    expect(shown).toMatchObject({ enabled: true, status: { state: 'attention', message: expect.stringMatching(/^Running without operating-system isolation.*· up$/) } });
    expect(reg.modelSources().map(item => item.id)).toEqual(['acme.unsafe.remote']);
    expect((await reg.doctorChecks()).find(check => check.id === 'integration:acme.unsafe:isolation')).toMatchObject({ status: 'warn' });
  });

  it('decides from the environment only', async () => {
    const none = Promise.resolve({ ok: false as const, reason: 'nothing here' });
    await expect(requireIsolation({}, none)).rejects.toMatchObject({ code: 'PLUGIN_ISOLATION_UNAVAILABLE' });
    await expect(requireIsolation({ RIFFET_UNSAFE_PLUGIN_PROCESS: 'true' }, none)).rejects.toMatchObject({ code: 'PLUGIN_ISOLATION_UNAVAILABLE' });
    await expect(requireIsolation({ RIFFET_UNSAFE_PLUGIN_PROCESS: '1' }, none)).resolves.toMatchObject({ kind: 'none' });
    await expect(requireIsolation({}, Promise.resolve({ ok: true, platform: 'darwin', node: '/node', libraries: [] })))
      .resolves.toEqual({ kind: 'os', platform: 'darwin', node: '/node', libraries: [] });
  });
});
