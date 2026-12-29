import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Plugin } from '@riffet/plugin-api';
import { PLUGIN_CAPABILITIES_HEADER, PLUGIN_CLIENT_CAPABILITIES, pluginCapabilitiesValue, pluginGroupOf, svgIconPaths, type PluginDescriptor, type PluginPage, type ViewDeclaration, viewDrawable } from '../../../../packages/contracts/src/index.js';
import { createApp } from '../app.js';
import { clientCapabilities, commandResultForClient, descriptorsForClient, pageKinds } from './client-capabilities.js';
import { pageForClient } from './page.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const title = { en: 'View' };
const view = (id: string, extra: Partial<ViewDeclaration>): ViewDeclaration => ({ id: `acme.cap/${id}`, title, locations: ['sidebar'], clients: ['web'], instances: 'single', ...extra });
const caps = (...names: string[]) => new Set(names);

describe('what a client says it draws', () => {
  it('reads the header, then the query, and treats a request that says nothing as not negotiated', () => {
    expect(clientCapabilities({ [PLUGIN_CAPABILITIES_HEADER]: 'renderer.list, location.main' })).toEqual(caps('renderer.list', 'location.main'));
    expect(clientCapabilities({}, { pluginCapabilities: 'client.ios' })).toEqual(caps('client.ios'));
    expect(clientCapabilities({}, {})).toBeUndefined();
    expect(clientCapabilities({ [PLUGIN_CAPABILITIES_HEADER]: '' })).toEqual(caps());
  });

  it('keeps a declarative view by its renderer and location, ignoring clients, and a code view by clients', () => {
    const list = view('list', { renderer: { kind: 'list', items: [] }, clients: ['web'] });
    const code = view('code', { clients: ['macos'] });
    const needy = view('needy', { renderer: { kind: 'list', items: [] }, requires: ['renderer.page'] });
    const phone = caps('renderer.list', 'location.sidebar', 'client.ios');
    expect(viewDrawable(list, phone)).toBe(true);
    expect(viewDrawable(code, phone)).toBe(false);
    expect(viewDrawable(code, caps('location.sidebar', 'client.macos'))).toBe(false);
    expect(viewDrawable(code, caps('location.sidebar', 'client.macos', 'bridge.host.info'))).toBe(true);
    expect(viewDrawable(code, caps('client.macos'))).toBe(false);
    expect(viewDrawable(needy, phone)).toBe(false);
    expect(viewDrawable(view('form', { renderer: { kind: 'form', command: 'acme.cap/x' } }), phone)).toBe(false);
  });

  it('allows responsive code views on compact phone hosts while keeping desktop-only code views filtered out', () => {
    const desktopDash = view('desktop', { locations: ['main'], clients: ['web'], requires: ['bridge.plugin.query'] });
    const mobileDash = view('responsive', { locations: ['main'], clients: ['web'], layout: 'responsive', requires: ['bridge.plugin.query', 'bridge.commands.execute', 'ui.controls', 'ui.modelPicker', 'ui.progress'] });
    const androidCaps = new Set(PLUGIN_CLIENT_CAPABILITIES.android);
    const plugin = { declared: { views: [desktopDash, mobileDash] } } as PluginDescriptor;
    const [phone] = descriptorsForClient([plugin], androidCaps);
    expect(phone?.declared?.views).toEqual([mobileDash]);
    expect(phone?.webMainViews).toEqual([{ id: desktopDash.id, title }]);
    expect(descriptorsForClient([plugin], new Set(PLUGIN_CLIENT_CAPABILITIES.web))[0]?.webMainViews).toBeUndefined();
    const iosCaps = new Set(PLUGIN_CLIENT_CAPABILITIES.ios);
    const webCaps = new Set(PLUGIN_CLIENT_CAPABILITIES.web);
    expect(viewDrawable(desktopDash, androidCaps)).toBe(false);
    expect(viewDrawable(mobileDash, androidCaps)).toBe(true);
    expect(viewDrawable(desktopDash, iosCaps)).toBe(false);
    expect(viewDrawable(mobileDash, iosCaps)).toBe(true);
    for (const phoneCaps of [androidCaps, iosCaps]) {
      expect(viewDrawable({ ...mobileDash, requires: [...mobileDash.requires!, 'bridge.files.read'] }, phoneCaps)).toBe(false);
    }
    expect(viewDrawable(desktopDash, webCaps)).toBe(true);
    expect(viewDrawable(mobileDash, webCaps)).toBe(true);
  });

  it('filters descriptors and menus only for a client that named its capabilities', () => {
    const item = { id: 'acme.cap', declared: {
      views: [view('list', { renderer: { kind: 'list', items: [] } }), view('code', { clients: ['macos'] })],
      commands: [{ id: 'acme.cap/a', title }, { id: 'acme.cap/m', title, menus: ['message'] }, { id: 'acme.cap/s', title, menus: ['message', 'selection'] }],
    } } as unknown as PluginDescriptor;
    expect(descriptorsForClient([item], undefined)[0]).toBe(item);
    const out = descriptorsForClient([item], caps('renderer.list', 'location.sidebar', 'command.menu.selection'))[0]!.declared!;
    expect(out.views!.map(entry => entry.id)).toEqual(['acme.cap/list']);
    // `m` would read as a palette command with no menu left, so it goes; `s` keeps the menu the client has.
    expect(out.commands!.map(entry => [entry.id, entry.menus])).toEqual([['acme.cap/a', undefined], ['acme.cap/s', ['selection']]]);
    // The group is read from what the plugin declared, before filtering: a phone still files a menu-only plugin under conversations.
    const menuOnly = { id: 'acme.menu', declared: { commands: [{ id: 'acme.menu/t', title, menus: ['message'] }] } } as unknown as PluginDescriptor;
    expect(descriptorsForClient([menuOnly], caps('client.ios'))[0]!.group).toBe(pluginGroupOf(menuOnly.declared));
    expect(descriptorsForClient([menuOnly], caps('client.ios'))[0]?.webMenuOnly).toBe(true);
    expect(descriptorsForClient([menuOnly], caps('client.ios'))[0]!.group).not.toBe('background');
  });

  it('unites the listed page kinds with page.* and turns subpage links into rows without page.subpage', () => {
    expect([...pageKinds(new Set(['meter']), caps('page.link'))].sort()).toEqual(['link', 'meter']);
    expect(pageKinds(new Set(), undefined).size).toBe(0);
    const page: PluginPage = { sections: [{ id: 's', items: [{ kind: 'link', id: 'a', label: 'A', page: 'sub' }, { kind: 'link', id: 'b', label: 'B', url: 'https://example.com' }] }] };
    const all = new Set(['meter', 'agent', 'link'] as const);
    expect(pageForClient(page, all, 'en').sections[0]!.items.map(item => item.kind)).toEqual(['link', 'link']);
    expect(pageForClient(page, all, 'en', false).sections[0]!.items.map(item => item.kind)).toEqual(['row', 'link']);
  });

  it('rewrites a view or task result the client cannot draw to the plugin page, and leaves the rest', () => {
    const views = [view('list', { renderer: { kind: 'list', items: [] } })];
    const find = (id: string) => views.find(entry => entry.id === id);
    const phone = caps('client.ios', 'location.sidebar');
    expect(commandResultForClient({ kind: 'open', view: 'acme.cap/list' }, undefined, find)).toEqual({ kind: 'open', view: 'acme.cap/list' });
    expect(commandResultForClient({ kind: 'open', view: 'acme.cap/list' }, phone, find)).toEqual({ kind: 'open', pluginPage: true });
    expect(commandResultForClient({ kind: 'open', view: 'acme.cap/list', sessionId: 's1' }, phone, find)).toEqual({ kind: 'open', sessionId: 's1' });
    expect(commandResultForClient({ kind: 'open', view: 'files' }, phone, find)).toEqual({ kind: 'open', view: 'files' });
    expect(commandResultForClient({ kind: 'open', view: 'acme.cap/list' }, caps('renderer.list', 'location.sidebar'), find)).toEqual({ kind: 'open', view: 'acme.cap/list' });
    expect(commandResultForClient({ kind: 'task', taskId: 't' }, phone, find)).toEqual({ kind: 'open', pluginPage: true });
    expect(commandResultForClient({ kind: 'task', taskId: 't' }, caps('command.result.task'), find)).toEqual({ kind: 'task', taskId: 't' });
    expect(commandResultForClient({ kind: 'done' }, phone, find)).toEqual({ kind: 'done' });
  });

  it('gives every client a set that names only what exists, and the web one every location it hosts', () => {
    expect(PLUGIN_CLIENT_CAPABILITIES.web).toContain('renderer.page');
    expect(PLUGIN_CLIENT_CAPABILITIES.macos).not.toContain('renderer.page');
    expect(pluginCapabilitiesValue('ios').split(',')).toEqual(PLUGIN_CLIENT_CAPABILITIES.ios);
  });
});

describe('icons as paths', () => {
  const lucide = (inner: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">${inner}</svg>`;

  it('reduces outline shapes to path data and keeps filled ones as fills', () => {
    const icon = svgIconPaths(lucide('<path d="M5 12h14"/><circle cx="12" cy="12" r="3"/><rect x="3" y="3" width="6" height="6" rx="1"/><polyline points="1 1 2 2 3 1"/><line x1="0" y1="0" x2="4" y2="4"/>'));
    expect(icon?.viewBox).toBe('0 0 24 24');
    expect(icon?.paths.map(path => path.paint)).toEqual(['stroke', 'stroke', 'stroke', 'stroke', 'stroke']);
    expect(icon?.paths[0]!.d).toBe('M5 12h14');
    expect(svgIconPaths('<svg viewBox="0 0 24 24"><path fill="currentColor" d="M0 0h24v24z"/></svg>')?.paths).toEqual([{ d: 'M0 0h24v24z', paint: 'fill' }]);
  });

  it('stays linear on input made of unterminated comments and tags', () => {
    const size = 64 * 1024;
    const inputs = ['<!--'.repeat(size / 4), '<a'.repeat(size / 2), '<svg ' + 'a="'.repeat(size / 3), '<svg><path d="' + 'M0 0'.repeat(size / 4), '<'.repeat(size), '<svg>' + '<g>'.repeat(size / 3)];
    for (const input of inputs) {
      const started = performance.now();
      expect(svgIconPaths(input)).toBeUndefined();
      expect(performance.now() - started).toBeLessThan(250);
    }
  });

  it('refuses other elements, fixed colours, transforms and styles', () => {
    expect(svgIconPaths(lucide('<ellipse cx="1" cy="1" rx="1" ry="2"/>'))).toBeUndefined();
    expect(svgIconPaths(lucide('<defs><path id="a" d="M0 0"/></defs>'))).toBeUndefined();
    expect(svgIconPaths(lucide('<path d="M0 0h4" stroke="#ff0000"/>'))).toBeUndefined();
    expect(svgIconPaths(lucide('<path d="M0 0h4" fill="url(#g)"/>'))).toBeUndefined();
    expect(svgIconPaths(lucide('<path d="M0 0h4" transform="scale(2)"/>'))).toBeUndefined();
    expect(svgIconPaths(lucide('<script>alert(1)</script>'))).toBeUndefined();
    expect(svgIconPaths('<svg viewBox="0 0 24 24"></svg>')).toBeUndefined();
  });
});

describe('the routes', () => {
  it('filters /api/integrations and rewrites a command result only for a client that sent its capabilities', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'riffet-capabilities-'));
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'riffet-capabilities-project-')));
    const plugin: Plugin = {
      manifest: {
        id: 'acme.cap', vendor: 'Acme', name: 'cap', apiVersion: 1, defaultEnabled: true,
        contributes: {
          views: [
            view('list', { renderer: { kind: 'list', items: [] } }),
            view('code', { clients: ['macos'] }),
            view('mobile', { locations: ['main'], clients: ['web'], layout: 'responsive', requires: ['bridge.plugin.query'] }),
          ],
          commands: [{ id: 'acme.cap/open', title, scope: 'project' }],
        },
      },
      activate: () => ({ commands: { 'acme.cap/open': { run: async () => ({ kind: 'open' as const, view: 'acme.cap/list' }) } } }),
    };
    const { app, store } = await createApp({ stateDir, auth: false, cliPath: '/nonexistent/cursor-agent', plugins: [plugin] });
    cleanups.push(async () => { await app.close(); await rm(stateDir, { recursive: true, force: true }); await rm(directory, { recursive: true, force: true }); });
    const status = await app.inject({ method: 'GET', url: '/api/auth/status', headers: { host: '127.0.0.1:4317' } });
    const cookie = String(status.headers['set-cookie']).split(';')[0]!;
    const csrf = (status.json() as { csrfToken: string }).csrfToken;
    const base = { host: '127.0.0.1:4317', cookie };
    const views = async (headers: Record<string, string> = {}) => {
      const res = await app.inject({ method: 'GET', url: '/api/integrations', headers: { ...base, ...headers } });
      return ((res.json() as { integrations: PluginDescriptor[] }).integrations.find(item => item.id === 'acme.cap')?.declared?.views ?? []).map(entry => entry.id);
    };
    expect(await views()).toEqual(['acme.cap/list', 'acme.cap/code', 'acme.cap/mobile']);
    expect(await views({ [PLUGIN_CAPABILITIES_HEADER]: 'renderer.list,location.sidebar,client.ios' })).toEqual(['acme.cap/list']);
    expect(await views({ [PLUGIN_CAPABILITIES_HEADER]: pluginCapabilitiesValue('android') })).toEqual(['acme.cap/mobile']);
    expect(await views({ [PLUGIN_CAPABILITIES_HEADER]: pluginCapabilitiesValue('ios') })).toEqual(['acme.cap/mobile']);
    expect(await views({ [PLUGIN_CAPABILITIES_HEADER]: 'client.ios' })).toEqual([]);

    const project = store.createProject(directory, 'caps');
    const run = async (requestId: string, headers: Record<string, string> = {}) => (await app.inject({
      method: 'POST', url: '/api/integrations/acme.cap/commands/open', headers: { ...base, 'x-csrf-token': csrf, ...headers }, payload: { requestId, projectId: project.id },
    })).json();
    expect(await run('r1')).toEqual({ kind: 'open', view: 'acme.cap/list' });
    expect(await run('r2', { [PLUGIN_CAPABILITIES_HEADER]: 'client.ios' })).toEqual({ kind: 'open', pluginPage: true });
  });
});
