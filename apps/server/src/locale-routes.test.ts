import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CLIENT_FEATURES_HEADER,
  CLIENT_LOCALE_HEADER,
  DEFAULT_QUICK_CHAT_PRESETS,
  defaultQuickChatPresets,
} from '../../../packages/contracts/src/index.js';
import { createAppHarness } from '../../../tests/helpers/app-harness.js';
import { instanceSettingsRead } from './settings/assistant.js';
import { SettingsService } from './settings/index.js';

const { boot, cleanup } = createAppHarness();
afterEach(cleanup);

describe('SettingsService assistant.locale and locale-aware presets', () => {
  it('normalizes assistant.locale, ignores invalid tags, clears with null, and serves localized default presets', () => {
    const dir = mkdtempSync(join(tmpdir(), 'riffet-locale-settings-'));
    try {
      const service = new SettingsService({ stateDir: dir });
      expect(service.getSettings().quickChat?.presets).toEqual(DEFAULT_QUICK_CHAT_PRESETS);
      expect(service.getSettingsForLocale('en').quickChat?.presets).toEqual(defaultQuickChatPresets('en'));

      // Normalizes valid BCP-47 tags and preserves them across fresh reads.
      service.setSettings({ assistant: { timeZone: 'Asia/Shanghai', locale: 'en-US' } });
      expect(new SettingsService({ stateDir: dir }).getSettings().assistant).toEqual({
        timeZone: 'Asia/Shanghai',
        locale: 'en',
      });

      service.setSettings({ assistant: { locale: 'zh-CN' } });
      expect(service.getSettings().assistant).toEqual({
        timeZone: 'Asia/Shanghai',
        locale: 'zh-Hans',
      });

      // Unknown locale tags are silently ignored (matching timeZone behavior).
      service.setSettings({ assistant: { locale: 'fr-FR' } });
      expect(service.getSettings().assistant).toEqual({ timeZone: 'Asia/Shanghai' });

      // Explicit null clears assistant.locale while leaving timeZone intact.
      service.setSettings({ assistant: { locale: 'en' } });
      expect(service.getSettings().assistant?.locale).toBe('en');
      service.setSettings({ assistant: { locale: null } });
      expect(service.getSettings().assistant).toEqual({ timeZone: 'Asia/Shanghai' });

      // Custom quickChat.presets take precedence over default localized presets.
      const custom = [{ id: 'custom', name: 'Custom', prompt: 'Custom prompt' }];
      service.setSettings({ quickChat: { presets: custom } });
      expect(service.getSettingsForLocale('en').quickChat?.presets).toEqual(custom);
      expect(service.getSettingsForLocale('zh-Hans').quickChat?.presets).toEqual(custom);

      // Restoring presets with null returns to per-locale defaults.
      service.setSettings({ quickChat: { presets: null } });
      expect(service.getSettingsForLocale('en').quickChat?.presets).toEqual(defaultQuickChatPresets('en'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('includes assistant.locale in settings.catalog summary', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'riffet-locale-catalog-'));
    try {
      const service = new SettingsService({ stateDir: dir });
      service.setSettings({ assistant: { locale: 'en' } });
      const read = instanceSettingsRead(service);
      const result = await read.read('sess-1', {}) as { settings: Array<{ id: string; locale?: string | null }> };
      expect(result.settings.find(item => item.id === 'assistant')).toMatchObject({ locale: 'en' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('HTTP locale-aware settings and chat capabilities', () => {
  it('returns Vary: x-riffet-locale and localized defaults on GET /api/settings and GET /api/backends/chat/catalog', async () => {
    const { app, cookie, csrf, call } = await boot();
    const ask = (url: string, extraHeaders: Record<string, string> = {}) => app.inject({
      method: 'GET',
      url,
      headers: {
        host: '127.0.0.1:4317',
        cookie,
        'x-csrf-token': csrf,
        [CLIENT_FEATURES_HEADER]: 'quick-chat',
        ...extraHeaders,
      },
    });

    const enSettings = await ask('/api/settings', { [CLIENT_LOCALE_HEADER]: 'en' });
    expect(enSettings.statusCode).toBe(200);
    expect(enSettings.headers.vary).toContain(CLIENT_LOCALE_HEADER);
    expect(enSettings.json().quickChat.presets).toEqual(defaultQuickChatPresets('en'));

    const zhSettings = await ask('/api/settings', { [CLIENT_LOCALE_HEADER]: 'zh-Hans' });
    expect(zhSettings.statusCode).toBe(200);
    expect(zhSettings.headers.vary).toContain(CLIENT_LOCALE_HEADER);
    expect(zhSettings.json().quickChat.presets).toEqual(DEFAULT_QUICK_CHAT_PRESETS);

    // Accept-Language fallback when x-riffet-locale is omitted.
    const acceptEn = await ask('/api/settings', { 'accept-language': 'en-US,en;q=0.9,zh-CN;q=0.8' });
    expect(acceptEn.json().quickChat.presets).toEqual(defaultQuickChatPresets('en'));

    // Chat backend capabilities localize plain mode label and default presets.
    const project = (await ask('/api/projects')).json().find((item: { system?: string }) => item.system === 'quick-chat');
    expect(project).toBeDefined();
    const enCatalog = await ask(`/api/backends/chat/catalog?projectId=${project.id}`, { [CLIENT_LOCALE_HEADER]: 'en' });
    expect(enCatalog.statusCode).toBe(200);
    expect(enCatalog.headers.vary).toContain(CLIENT_LOCALE_HEADER);
    expect(enCatalog.json().capabilities.modes[0]).toEqual({ id: 'agent', label: 'Chat' });
    expect(enCatalog.json().capabilities.modes.slice(1).map((m: { label: string }) => m.label)).toEqual(['Translate', 'Explain', 'Polish']);

    const zhCatalog = await ask(`/api/backends/chat/catalog?projectId=${project.id}`, { [CLIENT_LOCALE_HEADER]: 'zh-Hans' });
    expect(zhCatalog.json().capabilities.modes[0]).toEqual({ id: 'agent', label: '对话' });
    expect(zhCatalog.json().capabilities.modes.slice(1).map((m: { label: string }) => m.label)).toEqual(['翻译', '解释', '润色']);

    // Custom presets override locale-based defaults on both /api/settings and /api/backends/chat/catalog.
    const custom = [{ id: 'brief', name: 'Brief', prompt: 'Be concise.' }];
    expect((await call('PATCH', '/api/settings', { quickChat: { presets: custom }, assistant: { locale: 'en' } })).statusCode).toBe(200);
    const customSettings = await ask('/api/settings', { [CLIENT_LOCALE_HEADER]: 'zh-Hans' });
    expect(customSettings.json().quickChat.presets).toEqual(custom);
    expect(customSettings.json().assistant).toEqual({ locale: 'en' });
    const customCatalog = await ask(`/api/backends/chat/catalog?projectId=${project.id}`, { [CLIENT_LOCALE_HEADER]: 'zh-Hans' });
    expect(customCatalog.json().capabilities.modes).toEqual([
      { id: 'agent', label: '对话' },
      { id: 'preset:brief', label: 'Brief', description: 'Be concise.' },
    ]);
  });
});
