import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PluginHost, PluginManifest, SharePublisher } from '@riffet/plugin-api';
import { Store } from '../store.js';
import { WorkflowEngine } from '../workflows/engine.js';
import { AppError } from '../errors.js';
import { PluginRegistry } from './registry.js';
import { PluginStore } from './store.js';
import { apiVersionProblem, checkManifest } from '../plugins-host/declarations.js';
import { byId, custom, plugin, source } from '../../../../tests/helpers/plugin-registry-harness.js';

const directories: string[] = [];
afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });
async function stateDir(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'riffet-integrations-'));
  directories.push(directory);
  return directory;
}

describe('share publisher selection', () => {
  const publisher = (label: string): SharePublisher => ({ label, audience: 'Anyone', capability: async () => ({ available: true, username: 'owner' }), deploy: vi.fn(), find: vi.fn(), remove: vi.fn(), verify: vi.fn() });

  it('lists the enabled publishers in precedence order, finds one by owner, and uses the saved default only while it is enabled', async () => {
    const dir = await stateDir();
    const registry = new PluginRegistry({ stateDir: dir, plugins: [
      plugin({ id: 'acme.first', defaultEnabled: true }, { contributions: { sharePublisher: publisher('First') } }).value,
      plugin({ id: 'acme.second', defaultEnabled: true }, { contributions: { sharePublisher: publisher('Second') } }).value,
      plugin({ id: 'acme.plain', defaultEnabled: true }).value,
    ] });
    await registry.refresh();
    expect(registry.sharePublishers().map(item => item.owner)).toEqual(['acme.first', 'acme.second']);
    expect(registry.defaultSharePublisher()?.owner).toBe('acme.first');

    registry.setDefaultSharePublisher('acme.second');
    expect(registry.defaultSharePublisher()?.owner).toBe('acme.second');
    // An existing share keeps asking its own publisher, whatever new shares use.
    expect(registry.sharePublisher('acme.first')?.publisher.label).toBe('First');
    expect(new PluginStore(dir).defaultSharePublisher()).toBe('acme.second');

    await registry.update('acme.second', { enablement: 'off' });
    expect(registry.sharePublisher('acme.second')).toBeUndefined();
    expect(registry.defaultSharePublisher()?.owner).toBe('acme.first');
    await registry.update('acme.second', { enablement: 'on' });
    expect(registry.defaultSharePublisher()?.owner).toBe('acme.second');

    expect(() => registry.setDefaultSharePublisher('acme.unknown')).toThrow(expect.objectContaining({ statusCode: 404 }));
    registry.setDefaultSharePublisher(null);
    expect(new PluginStore(dir).defaultSharePublisher()).toBeUndefined();
    expect(registry.defaultSharePublisher()?.owner).toBe('acme.first');
  });
});

describe('plugin manifests', () => {
  const title = { en: 'View' };
  const view = (id: string, extra: Record<string, unknown> = {}) => ({ id, title, locations: ['sidebar'], clients: ['web'], instances: 'single', ...extra });

  it('lists declarations while the plugin is off and rejects invalid ones with a reason', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const bad: Array<[string, unknown]> = [
      ['acme.b1', { views: [view('other.plugin/x')] }],
      ['acme.b4', { views: [view('acme.b4/x'), view('acme.b4/x')] }],
      ['acme.b5', { views: [view('acme.b5/x', { settingsCategory: 'unknown' })] }],
    ];
    const registry = new PluginRegistry({ stateDir: await stateDir(), plugins: [
      custom('acme.good', () => ({}), { defaultEnabled: false, version: '1.2.3', title: { 'zh-Hans': '画布', en: 'Canvas' }, contributes: { views: [view('acme.good/flow', { locations: ['session-view', 'settings'], defaultLocation: 'session-view', settingsCategory: 'providers' }) as never] } }),
      ...bad.map(([id, contributes]) => custom(id as PluginManifest['id'], () => ({}), { contributes: contributes as never })),
    ] });
    await registry.refresh();
    expect(await byId(registry, 'acme.good')).toMatchObject({ enabled: false, source: 'builtin', version: '1.2.3', title: { en: 'Canvas' }, declared: { views: [{ id: 'acme.good/flow', settingsCategory: 'providers' }] } });
    expect(registry.modelSources()).toEqual([]);
    const reasons = (await registry.descriptors()).filter(item => item.id !== 'acme.good').map(item => item.status?.message ?? '');
    expect(reasons).toEqual([expect.stringContaining('acme.b1/<name>'), expect.stringContaining('declared twice'), expect.stringContaining('settingsCategory must be agent or providers')]);
  });

  it('loads a trusted development package without letting it take a built-in id, and serves only its allowed files from inside it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const outside = await stateDir();
    await writeFile(join(outside, 'secret.js'), 'secret');
    const base = { vendor: 'Acme', apiVersion: 1, defaultEnabled: true };
    const pkg = await stateDir();
    await mkdir(join(pkg, 'server')); await mkdir(join(pkg, 'web'));
    await writeFile(join(pkg, 'riffet-plugin.json'), JSON.stringify({ ...base, id: 'acme.dev', name: 'Dev', version: '0.1.0', capabilities: ['sessions.read'], entries: { server: 'server/index.mjs', web: 'web/index.js' } }));
    await writeFile(join(pkg, 'server/index.mjs'), `export default { activate: () => ({ modelSources: [{ id: 'dev-source', label: 'Dev', backends: ['codex'], resolve: () => ({}), catalog: async () => [] }] }) };`);
    await writeFile(join(pkg, 'web/index.js'), 'export {};');
    await writeFile(join(pkg, 'server/helper.js'), 'export const secret = 1;');
    await writeFile(join(pkg, 'notes.txt'), 'private');
    await symlink(join(outside, 'secret.js'), join(pkg, 'web/leak.js'));
    const clash = await stateDir();
    await writeFile(join(clash, 'riffet-plugin.json'), JSON.stringify({ ...base, id: 'acme.builtin', name: 'Impostor' }));
    const escaping = await stateDir();
    await writeFile(join(escaping, 'riffet-plugin.json'), JSON.stringify({ ...base, id: 'acme.escape', name: 'Escape', entries: { server: '../outside.mjs' } }));

    // A web entry that is a module file outside web/: served as that entry and nothing beside it; a server entry that is a .js file never.
    const alt = await stateDir();
    await mkdir(join(alt, 'ui'));
    await writeFile(join(alt, 'riffet-plugin.json'), JSON.stringify({ ...base, id: 'acme.alt', name: 'Alt', entries: { server: 'index.js', web: 'ui/app.mjs' }, contributes: { views: [{ id: 'acme.alt/v', title: { en: 'V' }, icon: { svg: 'ui/icon.svg' }, locations: ['sidebar'], clients: ['web'], instances: 'single' }] } }));
    await writeFile(join(alt, 'index.js'), 'export default { activate: () => ({}) };');
    await writeFile(join(alt, 'ui/app.mjs'), 'export {};');
    await writeFile(join(alt, 'ui/other.mjs'), 'export {};');
    await writeFile(join(alt, 'ui/icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');

    const registry = new PluginRegistry({ stateDir: await stateDir(), plugins: [plugin({ id: 'acme.builtin', defaultEnabled: true }).value], developmentPackages: [pkg, clash, escaping, alt] });
    await registry.refresh();
    expect(registry.modelSources().map(item => item.id)).toContain('dev-source');
    expect(await byId(registry, 'acme.dev')).toMatchObject({ source: 'development', enabled: true, version: '0.1.0', webEntry: { path: 'web/index.js' }, capabilities: ['sessions.read'] });
    expect(await byId(registry, 'acme.builtin')).toMatchObject({ source: 'builtin', name: 'acme.builtin' });
    expect((await registry.descriptors()).filter(item => item.source === 'development' && !item.enabled).map(item => item.status?.message)).toEqual([
      'a built-in plugin has this id', expect.stringContaining('entries.server'),
    ]);

    expect(await registry.developmentFile('acme.dev', 'web/index.js')).toMatchObject({ type: 'text/javascript; charset=utf-8' });
    for (const [id, path] of [['acme.dev', 'web/leak.js'], ['acme.dev', 'notes.txt'], ['acme.dev', 'server/index.mjs'], ['acme.dev', 'server/helper.js'], ['acme.dev', './server/index.mjs'], ['acme.dev', '../web/index.js'], ['acme.dev', 'web/missing.js'], ['acme.builtin', 'web/index.js']]) {
      await expect(registry.developmentFile(id!, path!)).rejects.toMatchObject({ statusCode: 404 });
    }
    expect(await registry.developmentFile('acme.alt', 'ui/app.mjs')).toMatchObject({ type: 'text/javascript; charset=utf-8' });
    expect(await registry.developmentFile('acme.alt', 'ui/icon.svg')).toMatchObject({ type: 'image/svg+xml' });
    for (const path of ['index.js', 'ui/other.mjs']) await expect(registry.developmentFile('acme.alt', path)).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe('plugin dependencies and services', () => {
  it('limits isolated speech to the configured external provider and revokes its streams on replacement', async () => {
    const id = 'riffet.speech-output';
    const owner = 'acme.isolated-audio';
    const pkg = await stateDir();
    await writeFile(join(pkg, 'riffet-plugin.json'), JSON.stringify({
      id: owner, name: 'Audio', vendor: 'Acme', version: '1.0.0', apiVersion: 1, defaultEnabled: true,
      requires: [{ id }], entries: { server: 'server.mjs' },
      settings: [{ key: 'voice', kind: 'text', label: 'Voice' }, { key: 'token', kind: 'secret', label: 'Token' }],
    }));
    await writeFile(join(pkg, 'server.mjs'), `
      export default { async activate(host) {
        const voice = host.settings().voice;
        if (!voice || !host.secrets.get('token')) return {};
        const speech = host.services.get('riffet.speech-output', 'providers', '^1');
        if (host.services.get('riffet.speech-output', 'other', '^1')) throw Error('unexpected service');
        let cancelled = 0;
        const provider = {
          id: 'remote', title: 'Remote', voices: [{ id: voice, title: voice, languages: ['en'] }],
          capabilities: { input: 'segment', output: 'stream', maxSegmentChars: 60,
            concurrency: 1, processing: 'external', cancellation: 'cooperative' },
          async ready() { return true; },
          createSession({ signal }) {
            let text = '';
            return {
              write(part) { text += part; }, flush() {},
              audio: { async *[Symbol.asyncIterator]() {
                if (text === 'odd') { yield Uint8Array.of(1); return; }
                yield Uint8Array.of(cancelled, text.length);
                if (text !== 'end') await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
              } },
              cancel() { cancelled++; }, close() {},
            };
          }
        };
        await speech.register({ ...provider, id: 'local', capabilities: { ...provider.capabilities, processing: 'local' } }).then(
          () => { throw Error('claimed local'); }, () => {});
        await speech.register(provider);
        return {};
      } };`);
    const registry = new PluginRegistry({ stateDir: await stateDir() });
    try {
      await registry.refresh();
      await registry.update(id, { enablement: 'on' });
      const signal = new AbortController().signal;
      const query = <T = { id: string; pcm: string }>(params: Record<string, string>) =>
        registry.query(id, id + '/synthesize').handler.run({ params, signal }) as Promise<T>;
      const list = async () => (await query<Array<{ id: string }>>({ op: 'list' })).filter(v => v.id.startsWith(owner + '/')).map(v => v.id);
      const installed = await registry.install({ input: { path: pkg }, source: 'test', grant: [] });
      expect(installed.enabled).toBe(true);
      await registry.update(owner, { settings: { voice: 'one' } });
      expect(await list()).toEqual([]);
      await registry.update(owner, { settings: { token: 'example' } });
      expect(await list()).toEqual([owner + '/remote/one']);
      await registry.changePage(id, { run: { action: 'select', item: '|' + owner + '/remote/one|external' } }, undefined, true, signal);
      const first = await query({ op: 'open' });
      expect((await query({ op: 'read', id: first.id, text: 'first' })).pcm).toBe('AAU=');
      const pending = expect(query({ op: 'read', id: first.id })).rejects.toThrow();
      await query({ op: 'stop', id: first.id });
      await pending;
      const second = await query({ op: 'open' });
      expect((await query({ op: 'read', id: second.id, text: 'end' })).pcm).toBe('AQM=');
      await registry.update(owner, { settings: { voice: 'one' } });
      expect(await query({ op: 'read', id: second.id })).toMatchObject({ done: true });
      const malformed = await query({ op: 'open' });
      await expect(query({ op: 'read', id: malformed.id, text: 'odd' })).rejects.toThrow();
      await registry.update(owner, { settings: { voice: 'two' } });
      expect(await list()).toEqual([owner + '/remote/two']);
      await expect(query({ op: 'read', id: second.id })).rejects.toThrow();
      await registry.update(owner, { enablement: 'off' });
      expect(await list()).toEqual([]);
    } finally { await registry.close(); }
  });

  it('binds a third-party incremental speech provider to its activation and revokes active reads on unload', async () => {
    const id = 'riffet.speech-output';
    const pkg = await stateDir();
    await writeFile(join(pkg, 'riffet-plugin.json'), JSON.stringify({
      vendor: 'Acme', apiVersion: 1, defaultEnabled: true, id: 'acme.audio', name: 'Audio',
      requires: [{ id }], entries: { server: 'server.mjs' },
    }));
    // The package owns no model or subprocess. Its first frame must arrive before flush.
    await writeFile(join(pkg, 'server.mjs'), `
      import { PassThrough } from 'node:stream';
      export default { async activate(host) {
        const registry = host.services.get('riffet.speech-output', 'providers', '^1');
        await registry.register({
          id: 'custom', title: 'Independent',
          voices: [{ id: 'Yuewen', title: 'Sample', languages: ['zh'] }],
          capabilities: { input: 'incremental', output: 'stream', maxSegmentChars: 30,
            concurrency: 1, processing: 'local', cancellation: 'cooperative' },
          async ready() { return true; },
          createSession() {
            const audio = new PassThrough({ objectMode: true });
            return {
              audio, write(text) { audio.write(Uint8Array.of(0, text.length)); },
              flush() { audio.end(); }, cancel() { audio.destroy(); }, close() { audio.destroy(); },
            };
          }
        });
        return {};
      } };`);
    const registry = new PluginRegistry({ stateDir: await stateDir(), developmentPackages: [pkg] });
    try {
      await registry.refresh();
      await registry.update(id, { enablement: 'on' });
      expect(await byId(registry, 'acme.audio')).toMatchObject({ enabled: true });
      const signal = new AbortController().signal;
      const query = async (params: Record<string, unknown>) =>
        await registry.query(id, id + '/synthesize').handler.run({ params, signal }) as { id: string; pcm: string };
      const key = 'acme.audio/custom/Yuewen';
      expect(await query({ op: 'list' })).toContainEqual(expect.objectContaining({ id: key }));
      await registry.changePage(id, { run: { action: 'select', item: '|' + key + '|local' } }, undefined, true, signal);
      const open = await query({ op: 'open' });
      expect(open).toMatchObject({ capabilities: { input: 'incremental', maxSegmentChars: 30 } });
      const call = (op: string, text?: string) => query({ op, id: open.id, text });
      await call('write', 'one');
      expect(await call('read')).toMatchObject({ pcm: 'AAM=', done: false });
      const pending = call('read');
      await call('write', 'two!');
      expect(await pending).toMatchObject({ pcm: 'AAQ=' });
      await call('flush');
      expect(await call('read')).toMatchObject({ done: true });
      await call('write', 'again');
      await call('read');
      await registry.update('acme.audio', { enablement: 'off' });
      await expect(call('read')).rejects.toThrow();
      await expect(query({ op: 'open' })).rejects.toThrow();
    } finally { await registry.close(); }
  });

  it('turns a dependent off and on again when an optional dependency comes or goes', async () => {
    const used: boolean[] = [];
    const disposed = vi.fn();
    const registry = new PluginRegistry({ stateDir: await stateDir(), plugins: [
      custom('acme.base', () => ({ services: { scan: { version: '1.2.0' } } }), { defaultEnabled: false }),
      custom('acme.app', (host, scope) => { scope.onDispose(disposed); used.push(Boolean(host.services!.get('acme.base', 'scan', '^1'))); return {}; }, { requires: [{ id: 'acme.base', optional: true }] }),
    ] });
    await registry.refresh();
    expect(used).toEqual([false]);
    await registry.update('acme.base', { enablement: 'on' });
    expect(used).toEqual([false, true]);
    expect(disposed).toHaveBeenCalledTimes(1);
    await registry.update('acme.base', { enablement: 'off' });
    expect(used).toEqual([false, true, false]);
    expect((await byId(registry, 'acme.app')).enabled).toBe(true);
  });

  it('hands a service only to a plugin that requires its provider, for a matching version, while the provider is on', async () => {
    const scan = { version: '1.2.0', run: (value: string) => `scanned ${value}` };
    const hosts: Record<string, PluginHost> = {};
    const registry = new PluginRegistry({ stateDir: await stateDir(), plugins: [
      custom('acme.base', () => ({ services: { scan } })),
      custom('acme.app', host => { hosts.app = host; return {}; }, { requires: [{ id: 'acme.base' }] }),
      custom('acme.other', host => { hosts.other = host; return {}; }),
    ] });
    await registry.refresh();
    const get = (range: string, name = 'scan') => hosts.app!.services!.get('acme.base', name, range);
    expect(get('^1')).toBe(scan);
    expect([get('^2'), get('>=1.3'), get('^1', 'missing')]).toEqual([undefined, undefined, undefined]);
    expect(() => hosts.other!.services!.get('acme.base', 'scan', '^1')).toThrow(expect.objectContaining({ code: 'PLUGIN_SERVICE_NOT_REQUIRED' }));
    await registry.update('acme.base', { enablement: 'off' });
    expect(get('^1')).toBeUndefined();
  });

  it('refuses an activation whose services have no valid version', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const registry = new PluginRegistry({ stateDir: await stateDir(), plugins: [custom('acme.bad', () => ({ services: { scan: { version: 'latest' } } }))] });
    await registry.refresh();
    expect(await byId(registry, 'acme.bad')).toMatchObject({ enabled: false, status: { message: expect.stringContaining('service "scan"') } });
  });
});

describe('what a list read waits for', () => {
  it('answers from the last known status when a plugin\'s status() is slow, without piling up calls', async () => {
    let slow = false;
    const status = vi.fn((): Promise<{ state: 'ready'; message: string }> => (slow ? new Promise(() => undefined) : Promise.resolve({ state: 'ready', message: 'fine' })));
    const registry = new PluginRegistry({ stateDir: await stateDir(), statusTimeoutMs: 30, plugins: [
      custom('acme.flaky', () => ({ status })),
      custom('acme.mute', () => ({ status: () => new Promise(() => undefined) })),
    ] });
    await registry.refresh();
    expect(await byId(registry, 'acme.flaky')).toMatchObject({ status: { state: 'ready', message: 'fine' } });
    slow = true;
    expect(await byId(registry, 'acme.flaky')).toMatchObject({ status: { state: 'ready', message: 'fine' } });
    await byId(registry, 'acme.flaky');
    expect(status).toHaveBeenCalledTimes(2);
    expect(await byId(registry, 'acme.mute')).toMatchObject({ enabled: true, status: { state: 'attention', message: 'status timed out' } });
  });

  it('does not run a development package while it is off', async () => {
    const dir = await stateDir();
    const pkg = await stateDir();
    const marker = join(pkg, 'ran');
    await writeFile(join(pkg, 'riffet-plugin.json'), JSON.stringify({ vendor: 'Acme', apiVersion: 1, defaultEnabled: true, id: 'acme.lazy', name: 'Lazy', entries: { server: 'server.mjs' } }));
    await writeFile(join(pkg, 'server.mjs'), `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'ran'); export default { activate: () => ({}) };`);
    new PluginStore(dir).update('acme.lazy', { enablement: 'off' });
    const registry = new PluginRegistry({ stateDir: dir, plugins: [], developmentPackages: [pkg] });
    await registry.refresh();
    expect(await byId(registry, 'acme.lazy')).toMatchObject({ source: 'development', enabled: false, enablement: 'off' });
    expect(await stat(marker).catch(() => undefined)).toBeUndefined();
    expect(await registry.update('acme.lazy', { enablement: 'on' })).toMatchObject({ enabled: true });
    expect(await readFile(marker, 'utf8')).toBe('ran');
  });
});

describe('turning off or switching with running tasks', () => {
  const task = { id: 'acme.build/run', detect: async () => true, actions: async () => [], plan: async () => ({ file: 'sh', args: [] }) };
  const build = () => custom('acme.build', () => ({ taskProviders: [task], commands: { 'acme.build/go': { run: async () => ({ kind: 'done' as const }) } } }), {
    version: '1.0.0', contributes: { tasks: [{ id: 'acme.build/run', title: { en: 'Run' } }], commands: [{ id: 'acme.build/go', title: { en: 'Go' } }] },
  });

  it('waits for them, refuses new tasks and commands meanwhile, and goes ahead when the last one ends or the update is forced', async () => {
    let running = 1;
    const registry = new PluginRegistry({ stateDir: await stateDir(), runningTasks: () => running, plugins: [build()] });
    await registry.refresh();
    expect(registry.command('acme.build', 'acme.build/go').declaration.id).toBe('acme.build/go');

    expect(await registry.update('acme.build', { enablement: 'off' })).toMatchObject({
      enabled: true, enablement: 'off', stopping: { running: 1 }, status: { state: 'attention', message: expect.stringContaining('1 running task') },
    });
    expect(registry.isStopping('acme.build')).toBe(true);
    expect(registry.taskProviders()).toEqual([]);
    expect(() => registry.command('acme.build', 'acme.build/go')).toThrow(expect.objectContaining({ code: 'COMMAND_UNAVAILABLE', statusCode: 409 }));
    // What the running task is read with is the version that started it, which is still up.
    expect(registry.taskProviderFor('acme.build', 'acme.build/run', '1.0.0')?.provider).toBe(task);
    expect(registry.taskProviderFor('acme.build', 'acme.build/run', '0.9.0')).toBeUndefined();

    running = 0;
    registry.tasksChanged();
    await vi.waitFor(async () => expect((await byId(registry, 'acme.build')).enabled).toBe(false));
    expect(registry.taskProviderFor('acme.build', 'acme.build/run', '1.0.0')).toBeUndefined();

    // Chosen on again while it waits: nothing stops.
    running = 2;
    await registry.update('acme.build', { enablement: 'on' });
    await registry.update('acme.build', { enablement: 'off' });
    expect((await byId(registry, 'acme.build')).stopping).toBeDefined();
    expect(await registry.update('acme.build', { enablement: 'on' })).toMatchObject({ enabled: true });
    expect((await byId(registry, 'acme.build')).stopping).toBeUndefined();
    expect(registry.taskProviders()).toHaveLength(1);

    // Forced: now, with the tasks still running.
    expect(await registry.update('acme.build', { enablement: 'off', force: true })).toMatchObject({ enabled: false });
    expect((await byId(registry, 'acme.build')).stopping).toBeUndefined();
    await registry.update('acme.build', { enablement: 'on' });
    await registry.update('acme.build', { enablement: 'off' });
    expect(await registry.update('acme.build', { force: true })).toMatchObject({ enabled: false });
  });

  it('switches an installed package to another version once its tasks end, or at once when forced', async () => {
    let running = 1;
    const packageDirectory = async (version: string) => {
      const directory = await stateDir();
      await mkdir(join(directory, 'server'));
      await writeFile(join(directory, 'riffet-plugin.json'), JSON.stringify({ id: 'acme.swap', vendor: 'Acme', name: 'Swap', apiVersion: 1, version, defaultEnabled: true, entries: { server: 'server/index.mjs' } }));
      await writeFile(join(directory, 'server/index.mjs'), 'export default { activate: () => ({}) };');
      return directory;
    };
    const registry = new PluginRegistry({ stateDir: await stateDir(), runningTasks: () => running, plugins: [], developmentPackages: [] });
    const install = async (version: string) => registry.install({ input: { path: await packageDirectory(version) }, source: 'test', grant: [] });
    expect(await install('1.0.0')).toMatchObject({ enabled: true, version: '1.0.0' });
    try {
      expect(await install('2.0.0')).toMatchObject({ enabled: true, version: '1.0.0', stopping: { running: 1, version: '2.0.0' }, installed: { selected: '1.0.0' } });
      running = 0;
      registry.tasksChanged();
      await vi.waitFor(async () => expect(await byId(registry, 'acme.swap')).toMatchObject({ version: '2.0.0', installed: { selected: '2.0.0' } }));
      expect((await byId(registry, 'acme.swap')).stopping).toBeUndefined();

      running = 1;
      expect(await registry.selectVersion('acme.swap', '1.0.0')).toMatchObject({ version: '2.0.0', stopping: { version: '1.0.0' } });
      expect(await registry.update('acme.swap', { force: true })).toMatchObject({ version: '1.0.0', installed: { selected: '1.0.0' } });
    } finally { await registry.close(); }
  });
});

describe('calls into plugin code and process restarts', () => {
  const live = (registry: PluginRegistry, id: string) => registry.modelSources().find(item => item.id === id)!;
  const failProcess = (registry: PluginRegistry, id: string, reason = 'process exited') => {
    const entry = (registry as unknown as { entries: Map<string, { active?: { generation: number } }> }).entries.get(id)!;
    (registry as unknown as { processFailed(id: string, generation: number, reason: string): void }).processFailed(id, entry.active!.generation, reason);
  };

  it('stops waiting for a hung call, journals it, refuses calls after three timeouts in a row and tries again after the cool-down', async () => {
    let hang = true;
    const catalog = vi.fn(async () => { if (hang) await new Promise(() => undefined); return []; });
    const registry = new PluginRegistry({ stateDir: await stateDir(), callTimeoutMs: 20, failFastMs: 120, plugins: [custom('acme.hung', () => ({ modelSources: [{ ...source('hung-source'), catalog }] }))] });
    try {
      await registry.refresh();
      const provider = live(registry, 'hung-source');
      await expect(provider.catalog('codex', {}, 'openai-responses')).rejects.toMatchObject({ message: expect.stringMatching(/acme\.hung: modelSource\.catalog did not finish within 0\.02s/) });
      expect((await registry.logs('acme.hung')).some(item => item.level === 'error' && item.message.includes('modelSource.catalog failed'))).toBe(true);
      await expect(provider.catalog('codex', {}, 'openai-responses')).rejects.toThrow('did not finish');
      await expect(provider.catalog('codex', {}, 'openai-responses')).rejects.toThrow('did not finish');
      expect(catalog).toHaveBeenCalledTimes(3);
      expect((await byId(registry, 'acme.hung')).status).toMatchObject({ state: 'attention', message: expect.stringContaining('not responding') });
      await expect(provider.catalog('codex', {}, 'openai-responses')).rejects.toMatchObject({ code: 'PLUGIN_NOT_RESPONDING' });
      expect(catalog).toHaveBeenCalledTimes(3);
      await new Promise(resolve => setTimeout(resolve, 140));
      hang = false;
      await expect(provider.catalog('codex', {}, 'openai-responses')).resolves.toEqual([]);
      expect(catalog).toHaveBeenCalledTimes(4);
      expect((await byId(registry, 'acme.hung')).status?.state).not.toBe('attention');
    } finally { await registry.close(); }
  });

  it('does not count an ordinary error toward fail-fast and passes it on unchanged', async () => {
    const catalog = vi.fn(async () => { throw new AppError('GATEWAY_DOWN', 'gateway is down', 502); });
    const registry = new PluginRegistry({ stateDir: await stateDir(), callTimeoutMs: 20, plugins: [custom('acme.down', () => ({ modelSources: [{ ...source('down-source'), catalog }] }))] });
    try {
      await registry.refresh();
      for (let index = 0; index < 5; index++) await expect(live(registry, 'down-source').catalog('codex', {}, 'openai-responses')).rejects.toMatchObject({ code: 'GATEWAY_DOWN', message: 'gateway is down', statusCode: 502 });
      expect(catalog).toHaveBeenCalledTimes(5);
      expect((await registry.logs('acme.down')).filter(item => item.message.includes('modelSource.catalog failed'))).toHaveLength(5);
    } finally { await registry.close(); }
  });

  it('restarts a process that died while live with backoff, and stops after the third failed attempt', async () => {
    let starts = 0;
    const registry = new PluginRegistry({ stateDir: await stateDir(), restartDelaysMs: [5, 5, 5], plugins: [custom('acme.proc', () => { if (++starts > 1) throw new Error('still broken'); return {}; })] });
    try {
      await registry.refresh();
      failProcess(registry, 'acme.proc');
      await vi.waitFor(async () => expect((await byId(registry, 'acme.proc')).status?.message).toContain('automatic restarts stopped'));
      expect(starts).toBe(4);
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(starts).toBe(4);
      expect((await registry.logs('acme.proc')).filter(item => item.message.startsWith('Restarting in'))).toHaveLength(3);
    } finally { await registry.close(); }
  });

  it('brings a restarted process back, and does not restart one the user turned off', async () => {
    let starts = 0;
    const registry = new PluginRegistry({ stateDir: await stateDir(), restartDelaysMs: [20, 20, 20], plugins: [custom('acme.back', () => { starts++; return {}; }), custom('acme.off', () => { starts += 100; return {}; })] });
    try {
      await registry.refresh();
      failProcess(registry, 'acme.back');
      failProcess(registry, 'acme.off');
      await registry.update('acme.off', { enablement: 'off' });
      await vi.waitFor(() => expect(starts).toBe(102));
      await new Promise(resolve => setTimeout(resolve, 60));
      expect(starts).toBe(102);
      expect((await byId(registry, 'acme.off')).active).toBe(false);
      expect((await byId(registry, 'acme.back')).active).toBe(true);
    } finally { await registry.close(); }
  });
});

describe('a manifest written for another host version', () => {
  const title = { en: 'Item' };
  const view = (name: string, locations: string[], extra: Record<string, unknown> = {}) => ({ id: `acme.newer/${name}`, title, locations, clients: ['web'], instances: 'single', ...extra });
  const manifest = (extra: Record<string, unknown>) => ({
    vendor: 'Acme', name: 'newer', apiVersion: 1, defaultEnabled: true,
    contributes: { views: [view('known', ['sidebar']), view('docked', ['dock', 'sidebar'], { id: 'acme.newer/docked' }), view('only-dock', ['dock']), view('shiny', ['sidebar'], { renderer: { kind: 'carousel' } })], commands: [{ id: 'acme.newer/ok', title }, { id: 'acme.newer/gated', title, when: { hasBranch: true } }] },
    ...extra,
  }) as unknown as PluginManifest;

  it('skips only the items it does not know, tells why, and never runs a skipped command', async () => {
    const run = vi.fn(async () => ({ kind: 'done' as const, message: { en: 'ok' } }));
    const value = custom('acme.newer', () => ({ commands: { 'acme.newer/ok': { run }, 'acme.newer/gated': { run } } }), manifest({ id: 'acme.newer' }));
    const idle = custom('acme.idle', () => ({}), { activation: ['file-open' as never], contributes: { commands: [{ id: 'acme.idle/go', title }] } });
    const registry = new PluginRegistry({ stateDir: await stateDir(), plugins: [value, idle], developmentPackages: [] });
    try {
      await registry.refresh();
      const described = await byId(registry, 'acme.newer');
      expect(described.declared?.views?.map(item => [item.id, item.locations])).toEqual([['acme.newer/known', ['sidebar']], ['acme.newer/docked', ['sidebar']]]);
      expect(described.declared?.commands?.map(item => item.id)).toEqual(['acme.newer/ok']);
      expect(registry.command('acme.newer', 'acme.newer/ok').declaration.id).toBe('acme.newer/ok');
      expect(() => registry.command('acme.newer', 'acme.newer/gated')).toThrow(expect.objectContaining({ code: 'COMMAND_NOT_FOUND' }));
      const notes = (await registry.diagnostics('acme.newer')).map(check => check.detail);
      expect(notes).toEqual(expect.arrayContaining(['view "acme.newer/only-dock" skipped: unknown location "dock"', 'view "acme.newer/shiny" skipped: unknown renderer "carousel"', 'command "acme.newer/gated" skipped: unknown condition "hasBranch"']));
      expect((await registry.doctorChecks()).map(check => check.detail)).toContain('command "acme.newer/gated" skipped: unknown condition "hasBranch"');
      // Unknown activation events are dropped, not read as startup.
      expect(await byId(registry, 'acme.idle')).toMatchObject({ active: false, activation: { events: [], state: 'idle' } });
      expect((await registry.diagnostics('acme.idle')).map(check => check.detail)).toContain('activation event "file-open" is not known to this Riffet');
    } finally { await registry.close(); }
  });

  it('still refuses an unknown capability, and author-time validation refuses what loading skips', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const registry = new PluginRegistry({ stateDir: await stateDir(), plugins: [custom('acme.cap', () => ({}), { capabilities: ['teleport'] as never })], developmentPackages: [] });
    try {
      await registry.refresh();
      expect(await registry.doctorChecks()).toEqual([expect.objectContaining({ detail: expect.stringContaining('unknown capability "teleport"') })]);
    } finally { await registry.close(); }
    const written = manifest({ id: 'acme.newer' });
    expect(checkManifest(written)).toMatch(/unknown location "dock"/);
    expect(checkManifest(written, 'load')).toBeUndefined();
  });

  it('accepts the api versions between the minimum and the current one', () => {
    expect([1, 2, 3].map(version => apiVersionProblem(version, 2, 3))).toEqual([expect.stringContaining('no longer loads v1'), undefined, undefined]);
    expect(apiVersionProblem(4, 2, 3)).toBe('written for plugin API v4; this Riffet provides up to v3');
    expect(apiVersionProblem(1.5)).toBe('apiVersion must be an integer');
    expect(apiVersionProblem(1)).toBeUndefined();
  });

  it('offers host.links to in-process plugins and withholds it from isolated installed packages', async () => {
    const linksMock = {
      list: () => [],
      servers: () => [],
      onChange: () => () => undefined,
      join: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(),
      requestJson: vi.fn(),
      requestStream: vi.fn(),
      openLoopback: vi.fn(),
    };
    let seenLinks: unknown;
    const builtin = custom('acme.link-builtin', host => { seenLinks = host.links; return {}; });
    const registry = new PluginRegistry({ stateDir: await stateDir(), plugins: [builtin], links: linksMock, developmentPackages: [] });
    try {
      await registry.refresh();
      expect(seenLinks).toBe(linksMock);
      const isolatedHost = (registry as unknown as { createHost(m: PluginManifest, source: 'installed', trusted?: boolean): PluginHost })
        .createHost({ id: 'acme.isolated', vendor: 'Acme', name: 'isolated', apiVersion: 1, defaultEnabled: true }, 'installed', false);
      const trustedHost = (registry as unknown as { createHost(m: PluginManifest, source: 'installed', trusted?: boolean): PluginHost })
        .createHost({ id: 'acme.trusted', vendor: 'Acme', name: 'trusted', apiVersion: 1, defaultEnabled: true }, 'installed', true);
      expect(isolatedHost.links).toBeUndefined();
      expect(trustedHost.links).toBe(linksMock);
    } finally { await registry.close(); }
  });
});

it('limits plugin workflows to current grants and the starting plugin, including after revocation', async () => {
  const store = new Store(':memory:');
  const engine = new WorkflowEngine(store);
  const projectId = store.createProject('/tmp', 'Plugin').id;
  const plan = { name: 'Check', steps: [{ id: 'check', title: 'Check', prompt: 'Report', agent: 'codex' }], allowedPlugins: ['acme.first', 'acme.second'] };
  const def = engine.save({ projectId, plan });
  const handles = new Map<string, NonNullable<PluginHost['workflows']>>();
  const registry = new PluginRegistry({ stateDir: await stateDir(), workflows: () => engine,
    plugins: (['acme.first', 'acme.second', 'acme.denied'] as const).map(id =>
      custom(id, host => { handles.set(id, host.workflows!); return {}; })) });
  try {
    await registry.refresh();
    const first = handles.get('acme.first')!;
    const input = { projectId, definitionId: def.id, version: def.version, requestId: 'one', input: 'Review' };
    expect(handles.get('acme.denied')!.list(projectId)).toEqual([]);
    expect(() => handles.get('acme.denied')!.start(input)).toThrow();
    const launch = first.start(input);
    expect(first.start(input)).toEqual(launch);
    expect(() => handles.get('acme.second')!.get(launch.id)).toThrow();
    const [attempt] = engine.claim(launch.id);
    engine.settle(launch.id, attempt!.id, { status: 'completed', output: 'ok' });
    expect(first.get(launch.id)).toEqual({ id: launch.id, status: 'completed', outputs: [{ stepId: 'check', text: 'ok' }] });
    engine.act(launch.id, { kind: 'retry', agent: 'claude', stepId: 'check', attemptId: attempt!.id });
    const [retry] = engine.claim(launch.id);
    engine.settle(launch.id, retry!.id, { status: 'completed', output: 'private' });
    expect(first.get(launch.id).outputs).toEqual([]);
    expect(first.start(input).outputs).toEqual([]);
    engine.save({ projectId, id: def.id, plan: { ...plan, allowedPlugins: [] } });
    expect(() => first.get(launch.id)).toThrow();
    expect(() => first.start(input)).toThrow();
  } finally {
    await registry.close();
    store.close();
  }
  expect(() => handles.get('acme.first')!.list(projectId)).toThrow();
});
