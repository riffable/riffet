import { useMemo } from 'react';
import { AGENT_ICON_ROUTE, PLUGIN_MARKET_BUDGET, PLUGIN_SOURCE_BUILTIN, type PluginMarketList, type PluginUpdatesResponse, isPluginAgentId, resolveLocalizedText, type CommandRunRequest, type PluginAction, type PluginDescriptor, type LocalizedText, type ModelSourceDescriptor, type NativeBackendId, type PluginCommandResult } from '@contracts';
import { i18n } from '@lingui/core';
import { api, HttpError, pluginCommandUrl, readSseStream, request, requestResponse } from './api';
import { registerCache } from './cache-registry';
import { createStore, useStore } from './store';
import { invalidateModelUsage } from './usage-store';
import { readStored, writeStored } from './utils';

/**
 * The server's built-in plugins (docs/PLUGIN_ARCHITECTURE.md), shared by the settings pages that read
 * them. The last list is kept for the page's lifetime, so reopening settings draws it at once while
 * a fresh one loads; `undefined` means none has loaded yet, which is not the same as an empty list.
 *
 * The last list this browser read from this server is also kept in localStorage, so the first frame
 * already knows which plugin views are on instead of adding them once the request returns. Like the
 * other caches, the network only ever corrects it and a failed read keeps it.
 */
// Retained across the Plugin source rename, as are the HTTP and SSE names.
const CACHE_KEY = 'riffet.integrations.v1:';
const MARKET_CACHE_KEY = 'riffet.plugin-market.v1:';
const cacheKey = () => CACHE_KEY + (globalThis.location?.origin ?? '');
const marketCacheKey = () => MARKET_CACHE_KEY + (globalThis.location?.origin ?? '');

function isDescriptor(value: unknown): value is PluginDescriptor {
  const item = value as Partial<PluginDescriptor> | null;
  return Boolean(item && typeof item.id === 'string' && typeof item.name === 'string' && typeof item.enabled === 'boolean'
    && Array.isArray(item.settings) && Array.isArray(item.actions) && item.contributes && typeof item.contributes === 'object');
}

function readCache(): PluginDescriptor[] | undefined {
  try {
    const raw = readStored(cacheKey());
    const parsed: unknown = raw ? JSON.parse(raw) : undefined;
    return Array.isArray(parsed) && parsed.every(isDescriptor) ? parsed : undefined;
  } catch { return undefined; }
}

function isMarketList(value: unknown): value is PluginMarketList {
  const item = value as Partial<PluginMarketList> | null;
  return Boolean(item && Array.isArray(item.sources) && Array.isArray(item.plugins)
    && item.sources.every(source => Boolean(source && typeof source.id === 'string' && typeof source.url === 'string' && typeof source.enabled === 'boolean')));
}

function readMarketCache(): PluginMarketList | undefined {
  try {
    const raw = readStored(marketCacheKey());
    const parsed: unknown = raw ? JSON.parse(raw) : undefined;
    return isMarketList(parsed) ? parsed : undefined;
  } catch { return undefined; }
}

function compactMarket(value: PluginMarketList): PluginMarketList {
  // Keep sources and lightweight entries for instant first-frame nav/counts; omit large inline READMEs and SVGs.
  return {
    sources: value.sources,
    plugins: value.plugins.map(({ readme: _readme, iconSvg: _iconSvg, ...entry }) => entry),
    trustedAllowed: value.trustedAllowed,
  };
}

/** The list is a server-wide fact, but a sign-out takes it with the rest of what this browser kept. */
export function clearCachedPlugins(): void {
  generation += 1;
  loading = undefined;
  initialRead?.abort();
  initialRead = undefined;
  preloadedAgentIcons.clear();
  store.set({ list: undefined, recovery: false, updates: undefined, market: undefined });
  writeStored(cacheKey(), undefined);
  writeStored(marketCacheKey(), undefined);
}

const store = createStore<{ list?: PluginDescriptor[]; recovery: boolean; updates?: PluginUpdatesResponse['updates']; market?: PluginMarketList }>({
  list: readCache(),
  recovery: false,
  market: readMarketCache(),
});
export const usePluginRecovery = () => useStore(store, value => value.recovery);
export const usePluginMarket = () => useStore(store, value => value.market);
export function setCachedPluginMarket(value: PluginMarketList): void {
  store.set({ market: value });
  try {
    const serialized = JSON.stringify(compactMarket(value));
    if (serialized.length <= PLUGIN_MARKET_BUDGET.updateCheckBytes) writeStored(marketCacheKey(), serialized);
  } catch { /* storage quota or private mode */ }
}
let loading: Promise<PluginDescriptor[]> | undefined;
let reread = false;
let generation = 0;
let initialRead: AbortController | undefined;

/** The old market:<id>@<version> format denotes the built-in source. A local upload has no source. */
export function pluginMarketSource(plugin: PluginDescriptor): string | undefined {
  if (plugin.source !== 'installed') return;
  const record = plugin.installed?.versions.find(version => version.selected)?.source;
  const match = record?.match(/^market:(?:([^/@]+)\/)?[^/]+@/);
  return match ? match[1] ?? PLUGIN_SOURCE_BUILTIN : undefined;
}

/** Revalidate once per sign-in. Neither the first frame nor the list of active views waits for a market read. */
export function revalidatePlugins(): void {
  if (initialRead) return;
  const request = initialRead = new AbortController();
  void loadPlugins().then(list => {
    if (request.signal.aborted || store.get().updates || !list.some(pluginMarketSource)) return;
    void api.pluginUpdates(request.signal).then(({ updates }) => {
      if (!request.signal.aborted) store.set({ updates });
    }).catch(() => undefined);
  }, () => { if (request === initialRead) initialRead = undefined; });
}

/** A page read or a source change supersedes the automatic check, even if the latter finishes last. */
export function setPluginUpdates(updates: PluginUpdatesResponse['updates']): void {
  initialRead?.abort();
  store.set({ updates });
}

/** A summary describes one installed version at one source. It never supplies an install grant. */
export function usePluginUpdateIds(): ReadonlySet<string> {
  const list = usePlugins();
  const updates = useStore(store, value => value.updates);
  return useMemo(() => {
    const byId = new Map(updates?.map(update => [update.id, update]));
    const ids = new Set<string>();
    for (const plugin of list ?? []) {
      const update = byId.get(plugin.id);
      if (update && plugin.installed?.selected === update.installedVersion && pluginMarketSource(plugin) === update.sourceId) ids.add(plugin.id);
    }
    return ids;
  }, [list, updates]);
}

// perf-rules: allow bounded at 64 entries and cleared on sign-out in clearCachedPlugins
const preloadedAgentIcons = new Map<string, string>();
registerCache('preloaded-agent-icons', { size: () => preloadedAgentIcons.size, limit: 64, clear: () => preloadedAgentIcons.clear() });

function preloadAgentIcons(list: readonly PluginDescriptor[]): void {
  if (typeof Image === 'undefined') return;
  const origin = globalThis.location?.origin ?? '';
  for (const plugin of list) {
    for (const agent of plugin.declared?.agentBackends ?? []) {
      const svg = agent.icon?.svg;
      if (!svg || !isPluginAgentId(agent.id)) continue;
      const key = `${origin}\0${agent.id}`;
      if (preloadedAgentIcons.get(key) === svg) continue;
      preloadedAgentIcons.delete(key);
      if (preloadedAgentIcons.size >= 64) preloadedAgentIcons.delete(preloadedAgentIcons.keys().next().value!);
      preloadedAgentIcons.set(key, svg);
      const img = new Image();
      img.src = AGENT_ICON_ROUTE(agent.id);
    }
  }
}

function setList(list: PluginDescriptor[]): void {
  const previous = store.get().list;
  store.set({ list });
  writeStored(cacheKey(), JSON.stringify(list));
  preloadAgentIcons(list);
  if (previous) {
    // Pages can contribute account summaries. Recheck after a local enablement change, including one
    // announced by another client, while keeping recent core quota figures visible.
    const activePages = (plugins: PluginDescriptor[]) => new Set(plugins.filter((plugin) =>
      plugin.enabled && !plugin.stopping && !plugin.rejected && plugin.declared?.page).map((plugin) => plugin.id));
    const before = activePages(previous);
    const after = activePages(list);
    if (before.size !== after.size || [...before].some((id) => !after.has(id))) {
      invalidateModelUsage({ serverId: '' }, { retainBase: true });
    }
  }
}

/** The server's last evaluation. Concurrent callers share one request. */
export function loadPlugins(): Promise<PluginDescriptor[]> {
  const current = generation;
  loading ??= (async () => {
    try {
      let list: PluginDescriptor[];
      do {
        reread = false;
        const response = await api.plugins();
        list = response.integrations;
        if (current !== generation) return [];
        store.set({ recovery: response.recovery === true });
        setList(list);
      } while (reread);
      return list;
    } finally { if (current === generation) loading = undefined; }
  })();
  return loading;
}

/** Reads again after a change was made. A read already running may have been answered before it, so another follows it. */
export function reloadPlugins(): Promise<PluginDescriptor[]> {
  if (loading) reread = true;
  return loadPlugins();
}

/** Makes the server detect again; for the page that shows what is detected. */
export async function refreshPlugins(): Promise<PluginDescriptor[]> {
  const current = generation;
  const { integrations: plugins } = await api.refreshPlugins();
  if (current !== generation) return [];
  setList(plugins);
  return plugins;
}

export function localizedText(text: LocalizedText | undefined, locales: readonly string[] = [i18n.locale]): string | undefined {
  return resolveLocalizedText(text, locales);
}

/** A plugin's name for the user: its title, else its name, else the id. */
export function pluginTitle(list: readonly PluginDescriptor[] | undefined, id: string, locales?: readonly string[]): string {
  const descriptor = list?.find((item) => item.id === id);
  return (descriptor && (localizedText(descriptor.title, locales) ?? descriptor.name)) ?? id;
}

/** Applies a descriptor the server returned for one plugin, such as after a change. */
export function replacePlugin(next: PluginDescriptor): void {
  const list = store.get().list?.map((item) => item.id === next.id && item.source === next.source ? next : item);
  if (list) setList(list);
}

/** Applies the whole list the server returned, such as after a version was uninstalled. */
export const replacePlugins = setList;

export function usePlugins(): PluginDescriptor[] | undefined {
  return useStore(store, (state) => state.list);
}

/** The list now, for code that is not a component. */
export const currentPlugins = (): PluginDescriptor[] | undefined => store.get().list;

/** A model source with the plugin that provides it, and the action that signs in to it. */
export interface ModelSourceEntry { pluginId: string; source: ModelSourceDescriptor; login?: PluginAction }

/**
 * The sources a CLI can name, in plugin order and then each plugin's own order. A source is offered when it serves
 * a gateway protocol the backend consumes (`consumes`, from its catalog entry); a server that predates `protocols` is matched by `backends`.
 */
export function modelSourcesFor(list: PluginDescriptor[] | undefined, backendId: NativeBackendId, consumes?: readonly string[]): ModelSourceEntry[] {
  return (list ?? []).filter((plugin) => plugin.enabled).flatMap((plugin) => (plugin.contributes.modelSources ?? [])
    .filter((source) => consumes && source.protocols ? source.protocols.some((protocol) => consumes.includes(protocol)) : (source.backends as string[]).includes(backendId))
    .map((source) => ({
      pluginId: plugin.id,
      source,
      login: source.loginAction ? plugin.actions.find((action) => action.id === source.loginAction) : undefined,
    })));
}

/** Runs the command `<pluginId>/<name>`. A failure keeps the server's error: 409 `TASK_CONFIRM_REQUIRED` carries the plan a task of the command needs approved, and `confirm` sends it back. */
export function runPluginCommand(commandId: string, body: CommandRunRequest & { confirm?: string }, signal?: AbortSignal): Promise<PluginCommandResult> {
  const slash = commandId.indexOf('/');
  const path = pluginCommandUrl(commandId.slice(0, slash), commandId.slice(slash + 1));
  return request<PluginCommandResult>(path, { method: 'POST', body: JSON.stringify(body), ...(signal ? { signal } : {}) });
}

/** Runs a plugin command accepting SSE text deltas when the command streams, falling back to plain JSON. */
export async function runPluginCommandStream(
  commandId: string,
  body: CommandRunRequest & { confirm?: string },
  options: { onDelta?: (delta: string, title?: LocalizedText) => void; signal?: AbortSignal },
): Promise<PluginCommandResult> {
  const slash = commandId.indexOf('/');
  const path = pluginCommandUrl(commandId.slice(0, slash), commandId.slice(slash + 1));
  const response = await requestResponse(path, {
    method: 'POST',
    headers: { Accept: 'text/event-stream, application/json' },
    body: JSON.stringify(body),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (!response.headers.get('content-type')?.includes('text/event-stream')) {
    return await response.json() as PluginCommandResult;
  }
  let finalResult: PluginCommandResult | undefined;
  let streamError: HttpError | undefined;
  await readSseStream(response, (event, data) => {
    let parsed: Record<string, unknown>;
    try { parsed = JSON.parse(data) as Record<string, unknown>; } catch { return; }
    if (event === 'delta' && typeof parsed.delta === 'string') {
      options.onDelta?.(parsed.delta, parsed.title as LocalizedText | undefined);
    } else if (event === 'result') {
      finalResult = parsed as unknown as PluginCommandResult;
    } else if (event === 'error') {
      const err = parsed.error as { code?: string; message?: string; details?: unknown; params?: Record<string, string | number> } | undefined;
      const status = typeof parsed.status === 'number' ? parsed.status : 502;
      streamError = new HttpError(status, err?.message ?? 'Plugin command failed', err?.code, err?.details, err?.params);
    }
  });
  if (streamError) throw streamError;
  if (!finalResult) throw new HttpError(502, 'Command stream ended without a result');
  return finalResult;
}
