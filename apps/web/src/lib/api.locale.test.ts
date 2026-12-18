import { afterEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@lingui/core';
import { CLIENT_LOCALE_HEADER } from '@contracts';
import { requestResponse } from './api/transport';
import { createSettingsStore } from '@/app/state/settingsStore';
import { api } from './api';

describe('web transport locale header and assistant.locale sync', () => {
  const originalLocale = i18n.locale;

  afterEach(() => {
    i18n.load(originalLocale || 'zh-Hans', {});
    i18n.activate(originalLocale || 'zh-Hans');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('injects X-Riffet-Locale from i18n.locale and preserves caller overrides', async () => {
    const fetcher = vi.fn().mockImplementation(async () => new Response('{}', { headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetcher);

    i18n.load('zh-Hans', {});
    i18n.activate('zh-Hans');
    await requestResponse('/api/settings');
    expect(new Headers(fetcher.mock.calls[0]![1].headers).get(CLIENT_LOCALE_HEADER)).toBe('zh-Hans');

    i18n.load('en', {});
    i18n.activate('en');
    await requestResponse('/api/settings');
    expect(new Headers(fetcher.mock.calls[1]![1].headers).get(CLIENT_LOCALE_HEADER)).toBe('en');

    i18n.load('pseudo', {});
    i18n.activate('pseudo');
    await requestResponse('/api/settings');
    expect(new Headers(fetcher.mock.calls[2]![1].headers).get(CLIENT_LOCALE_HEADER)).toBe('en');

    await requestResponse('/api/settings', { headers: { [CLIENT_LOCALE_HEADER]: 'zh-Hans' } });
    expect(new Headers(fetcher.mock.calls[3]![1].headers).get(CLIENT_LOCALE_HEADER)).toBe('zh-Hans');
  });

  it('syncs assistant.locale only when it differs from saved assistant.locale', async () => {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const updateSpy = vi.spyOn(api, 'updateSettings').mockResolvedValue({});

    const store = createSettingsStore({ assistant: { timeZone: zone, locale: 'zh-Hans' } });
    store.syncAssistantTimeZone('zh-Hans');
    await Promise.resolve();
    expect(updateSpy).not.toHaveBeenCalled();

    store.syncAssistantTimeZone('en');
    await vi.waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(1));
    expect(updateSpy).toHaveBeenCalledWith({ assistant: { locale: 'en' } });
    expect(store.current().assistant).toEqual({ timeZone: zone, locale: 'en' });
  });
});
