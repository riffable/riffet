import { describe, it, expect } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PLUGIN_API_VERSION, listSetting, type Plugin } from '@riffet/plugin-api';
import { PLUGIN_PAGE_BUDGET } from '../../../../packages/contracts/src/index.js';
import { createApp } from '../app.js';
import { checkedPage } from './page.js';

// A plugin's page (docs/PLUGIN_ARCHITECTURE.md「插件页」) is the plugin's own answer, but a secret never leaves the server and a
// change goes through the plugin's declared settings.
describe('plugin page', () => {
  it('keeps secrets on the server, saves changes as settings and is gone while the plugin is off', async () => {
    const pressed: string[] = [];
    const probe: Plugin = {
      manifest: {
        id: 'acme.probe', vendor: 'acme', name: 'probe', apiVersion: PLUGIN_API_VERSION, defaultEnabled: true,
        settings: [
          { key: 'sites', label: 'Sites', kind: 'text' }, { key: 'token', label: 'Token', kind: 'secret' },
          { key: 'agent', label: 'Agent', kind: 'text' },
          { key: 'prompt', label: 'Prompt', kind: 'text' }, { key: 'title', label: 'Title', kind: 'text' },
        ],
        contributes: { page: {} },
      },
      activate: host => ({ page: {
        read: () => ({ sections: [{ id: 'main', items: [
          { kind: 'list', key: 'sites', label: 'Sites', values: listSetting(host.settings().sites) },
          // A plugin that echoes a secret does not leak it.
          { kind: 'text', key: 'token', label: 'Token', value: 'leaked', multiline: true },
          { kind: 'agent', key: 'agent', label: 'Agent', value: host.settings().agent, includeMembers: true },
          { kind: 'text', key: 'prompt', label: 'Prompt', value: host.settings().prompt, multiline: true },
          { kind: 'text', key: 'title', label: 'Title', value: host.settings().title },
        ] }] }),
        run: async (_context, action, item) => { pressed.push(`${action}:${item}`); return { message: 'cleared' }; },
      } }),
    };
    const dir = await mkdtemp(join(tmpdir(), 'riffet-plugin-page-'));
    const booted = await createApp({ stateDir: dir, auth: false, cliPath: '/nonexistent/cursor-agent', plugins: [probe] });
    try {
      await booted.dispatch.close();
      await booted.plugins.refresh();
      const status = await booted.app.inject({ method: 'GET', url: '/api/auth/status', headers: { host: '127.0.0.1:4317' } });
      const headers = { host: '127.0.0.1:4317', cookie: String(status.headers['set-cookie']).split(';')[0]!, 'x-csrf-token': (status.json() as { csrfToken: string }).csrfToken };
      const page = (method: 'GET' | 'POST', payload?: object, query = '') => booted.app.inject({ method, url: `/api/integrations/acme.probe/page${query}`, headers, ...(payload ? { payload } : {}) });

      await page('POST', { set: { key: 'token', value: 'secret-value' } });
      const saved = await page('POST', { set: { key: 'sites', value: ['a.com', ' b.com', 'a.com'] } });
      expect(saved.body).not.toContain('secret-value');
      expect(saved.body).not.toContain('leaked');
      expect(saved.json().page.sections[0].items).toEqual([
        { kind: 'list', key: 'sites', label: 'Sites', values: ['a.com', 'b.com'] },
        { kind: 'text', key: 'token', label: 'Token', secret: true, set: true },
        { kind: 'row', id: 'agent:agent', label: 'Agent', value: 'Default Agent' },
        { kind: 'text', key: 'prompt', label: 'Prompt', multiline: true },
        { kind: 'text', key: 'title', label: 'Title' },
      ]);

      const member = JSON.stringify({ memberId: 'reviewer' });
      const selected = await page('POST', { set: { key: 'agent', value: member } }, '?kinds=agent');
      expect(selected.json().page.sections[0].items[2]).toEqual({ kind: 'agent', key: 'agent', label: 'Agent', value: member, includeMembers: true });
      const fallback = await page('GET', undefined, '?kinds=meter&locale=zh-Hans');
      expect(fallback.json().page.sections[0].items[2]).toEqual({ kind: 'row', id: 'agent:agent', label: 'Agent', value: '成员 · reviewer' });
      const englishFallback = await page('GET');
      expect(englishFallback.json().page.sections[0].items[2].value).toBe('Member · reviewer');

      const prompt = '  First line\n\n    Second line\n ';
      const savedPrompt = await page('POST', { set: { key: 'prompt', value: prompt } });
      expect(savedPrompt.statusCode).toBe(200);
      expect(savedPrompt.json().page.sections[0].items[3].value).toBe(prompt);
      expect((await page('POST', { set: { key: 'prompt', value: 'x'.repeat(PLUGIN_PAGE_BUDGET.textChars + 1) } })).statusCode).toBe(400);
      expect((await page('POST', { set: { key: 'prompt', value: 'a\0b' } })).statusCode).toBe(400);
      expect((await page('POST', { set: { key: 'title', value: prompt } })).statusCode).toBe(400);
      expect((await page('POST', { set: { key: 'token', value: prompt } })).statusCode).toBe(400);
      const patched = await booted.app.inject({ method: 'PATCH', url: '/api/integrations/acme.probe', headers, payload: { settings: { prompt: 'new\nvalue' } } });
      expect(patched.statusCode).toBe(400);
      expect((await page('GET')).json().page.sections[0].items[3].value).toBe(prompt);

      expect((await page('POST', { set: { key: 'undeclared', value: 'x' } })).statusCode).toBe(400);
      expect((await page('POST', { run: { action: 'clear', item: 'p1' } })).json().message).toBe('cleared');
      expect(pressed).toEqual(['clear:p1']);

      await booted.plugins.update('acme.probe', { enablement: 'off' });
      expect((await page('GET')).statusCode).toBe(409);
      expect((await page('POST', { run: { action: 'clear' } })).statusCode).toBe(409);
      expect(pressed).toHaveLength(1);
    } finally { await booted.app.close(); await rm(dir, { recursive: true, force: true }); }
  });

  it('reads a subpage by path and hands its own keys to the plugin, only for keys that subpage shows', async () => {
    const kept = new Map<string, string | null>();
    const seen: Array<string | undefined> = [];
    const probe: Plugin = {
      manifest: { id: 'acme.rooms', vendor: 'acme', name: 'rooms', apiVersion: PLUGIN_API_VERSION, defaultEnabled: true, settings: [{ key: 'mode', label: 'Mode', kind: 'text' }], contributes: { page: {} } },
      activate: () => ({ page: {
        read: ({ path }) => {
          seen.push(path);
          if (!path) return { sections: [{ id: 'rooms', items: [{ kind: 'link', id: 'a', label: 'Room A', page: 'room/a' }] }] };
          return { title: `Room ${path.slice(5)}`, sections: [{ id: 'room', items: [{ kind: 'text', key: 'room.name', label: 'Name', value: kept.get(`${path}:room.name`) ?? '' }] }] };
        },
        set: async ({ path }, key, value) => { kept.set(`${path}:${key}`, value); },
      } }),
    };
    const dir = await mkdtemp(join(tmpdir(), 'riffet-plugin-subpage-'));
    const booted = await createApp({ stateDir: dir, auth: false, cliPath: '/nonexistent/cursor-agent', plugins: [probe] });
    try {
      await booted.dispatch.close();
      await booted.plugins.refresh();
      const status = await booted.app.inject({ method: 'GET', url: '/api/auth/status', headers: { host: '127.0.0.1:4317' } });
      const headers = { host: '127.0.0.1:4317', cookie: String(status.headers['set-cookie']).split(';')[0]!, 'x-csrf-token': (status.json() as { csrfToken: string }).csrfToken };
      const page = (method: 'GET' | 'POST', payload?: object, query = '') => booted.app.inject({ method, url: `/api/integrations/acme.rooms/page${query}`, headers, ...(payload ? { payload } : {}) });

      // A client that does not draw links reads a row.
      expect((await page('GET')).json().page.sections[0].items[0]).toEqual({ kind: 'row', id: 'a', label: 'Room A' });
      expect((await page('GET', undefined, '?kinds=link')).json().page.sections[0].items[0]).toEqual({ kind: 'link', id: 'a', label: 'Room A', page: 'room/a' });
      const saved = await page('POST', { path: 'room/a', set: { key: 'room.name', value: 'North' } });
      expect(saved.json().page).toEqual({ title: 'Room a', sections: [{ id: 'room', items: [{ kind: 'text', key: 'room.name', label: 'Name', value: 'North' }] }] });
      expect(kept.get('room/a:room.name')).toBe('North');
      // The page itself does not show that key, and a path is a line of text.
      expect((await page('POST', { set: { key: 'room.name', value: 'x' } })).statusCode).toBe(400);
      expect((await page('GET', undefined, `?path=${encodeURIComponent('a\nb')}`)).statusCode).toBe(400);
      expect(seen).toContain('room/a');
    } finally { await booted.app.close(); await rm(dir, { recursive: true, force: true }); }
  });

  it('keeps multiline only for non-secret text settings', () => {
    const settings = new Map<string, 'text' | 'secret'>([['prompt', 'text'], ['token', 'secret']]);
    const page = checkedPage({ sections: [{ id: 'main', items: [
      { kind: 'text', key: 'prompt', label: 'Prompt', value: 'First line\nSecond line', multiline: true },
      { kind: 'text', key: 'token', label: 'Token', multiline: true },
    ] }] }, settings, () => true);
    expect(page.sections[0]?.items).toStrictEqual([
      { kind: 'text', key: 'prompt', label: 'Prompt', value: 'First line\nSecond line', multiline: true },
      { kind: 'text', key: 'token', label: 'Token', secret: true, set: true },
    ]);
  });

  it('validates either a backend or a member in an Agent value', () => {
    const read = (value: object) => checkedPage({ sections: [{ id: 'main', items: [
      { kind: 'agent', key: 'agent', label: 'Agent', value: JSON.stringify(value), includeMembers: false },
    ] }] }, new Map([['agent', 'text']]), () => false).sections[0]?.items[0];
    const backend = { backendId: 'codex', profileId: 'work', model: 'example' };
    expect(read(backend)).toEqual({ kind: 'agent', key: 'agent', label: 'Agent', value: JSON.stringify(backend) });
    const withMember = { memberId: 'reviewer', ...backend };
    expect(read(withMember)).toMatchObject({ value: JSON.stringify(withMember) });
    expect(() => read({ model: 'example' })).toThrow('malformed agent');
    expect(() => read({ memberId: 'a'.repeat(129) })).toThrow('malformed agent');
  });
});
