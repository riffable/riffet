import { describe, expect, it, vi } from 'vitest';
import type { PluginDescriptor, ModelSourceDescriptor } from '@contracts';
import { api } from './api';
import { clearCachedPlugins, loadPlugins, modelSourcesFor, revalidatePlugins, setPluginUpdates } from './plugins';

const source = (id: string, patch: Partial<ModelSourceDescriptor>): ModelSourceDescriptor => ({ id, label: id, backends: [], overridable: [], ...patch });
const plugins = [{ id: 'acme.models', enabled: true, actions: [], contributes: { modelSources: [
  source('messages', { backends: ['claude'], protocols: ['anthropic-messages'] }),
  source('responses', { backends: ['codex'], protocols: ['openai-responses'] }),
  source('older', { backends: ['codex'] }),
] } }] as unknown as PluginDescriptor[];
const ids = (backendId: string, consumes?: string[]) => modelSourcesFor(plugins, backendId as never, consumes).map((entry) => entry.source.id);

describe('model sources offered to a backend', () => {
  it('match by gateway protocol, so a plugin Agent gets every source it can consume', () => {
    expect(ids('acme.agent', ['openai-responses'])).toEqual(['responses']);
    expect(ids('claude', ['anthropic-messages'])).toEqual(['messages']);
    expect(ids('acme.agent', [])).toEqual([]);
  });

  it('fall back to backends when the server does not report protocols', () => {
    expect(ids('codex')).toEqual(['responses', 'older']);
    expect(ids('acme.agent')).toEqual([]);
  });
});

it('checks the market once per signed-in workbench and drops superseded checks', async () => {
  const market = { ...plugins[0]!, source: 'installed', installed: {
    selected: '1.0.0', versions: [{ version: '1.0.0', selected: true, source: 'market:riffet/acme.models@1.0.0' }],
  } } as PluginDescriptor;
  const list = vi.spyOn(api, 'plugins').mockResolvedValue({ integrations: [market] });
  const check = vi.spyOn(api, 'pluginUpdates').mockImplementation(signal =>
    new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true })));
  try {
    revalidatePlugins();
    revalidatePlugins();
    await loadPlugins();
    expect(list).toHaveBeenCalledOnce();
    expect(check).toHaveBeenCalledOnce();
    setPluginUpdates([]);
    expect(check.mock.calls[0]?.[0]?.aborted).toBe(true);

    clearCachedPlugins();
    revalidatePlugins();
    await loadPlugins();
    expect(check).toHaveBeenCalledTimes(2);
    clearCachedPlugins();
    expect(check.mock.calls[1]?.[0]?.aborted).toBe(true);

    list.mockResolvedValue({ integrations: plugins });
    revalidatePlugins();
    await loadPlugins();
    expect(check).toHaveBeenCalledTimes(2);
  } finally {
    clearCachedPlugins();
    list.mockRestore();
    check.mockRestore();
  }
});
