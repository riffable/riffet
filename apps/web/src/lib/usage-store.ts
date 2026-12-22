import { useCallback, useEffect } from 'react';
import { MODEL_PICKER_BUDGET, type NativeBackendId, type NativeBackendUsage } from '@contracts';
import { apiFor, HttpError } from './api';
import { registerCache } from './cache-registry';
import { storedReadings } from './catalog-cache';
import { createStore, useStore } from './store';

export interface UsageTarget {
  serverId?: string;
  backendId: NativeBackendId;
  profileId?: string;
  /** Legacy sessions without a known profile let the server resolve their bound identity. */
  sessionId?: string;
}

type UsageScope = Partial<Omit<UsageTarget, 'sessionId'>>;
type UsageKey = [serverId: string, backendId: NativeBackendId, profileId: string, sessionId?: string];
const keyOf = ({ serverId, backendId, profileId, sessionId }: UsageTarget): string =>
  JSON.stringify(profileId || !sessionId ? [serverId ?? '', backendId, profileId ?? ''] : [serverId ?? '', backendId, '', sessionId]);

const readings = storedReadings<NativeBackendUsage>('riffet.modelUsage',
  (entry) => typeof entry === 'object' && entry !== null && Boolean((entry as NativeBackendUsage).models),
  (key) => {
    // The old settings and plugin page used this global key for the entry server.
    if (key.startsWith('[')) return key;
    const [backendId, scope, profileId, ...rest] = key.split('|');
    return scope === 'global' && backendId && profileId !== undefined && !rest.length ? JSON.stringify(['', backendId, profileId]) : key;
  });

const changes = createStore({ revision: 0, errors: [] as { key: string; error: unknown }[] });
interface UsageRequest { controller: AbortController; refresh: boolean; promise: Promise<void> }
interface UsageRead { target: UsageTarget; observers: number; request?: UsageRequest }
// perf-rules: allow one entry per mounted target or pending request, released on unmount and settlement
const reads = new Map<string, UsageRead>();
const READ_TIMEOUT_MS = 30_000;

function activeRead(key: string, target: UsageTarget): UsageRead {
  const existing = reads.get(key);
  if (existing) return existing;
  const read: UsageRead = { target, observers: 0 };
  reads.set(key, read);
  return read;
}

function releaseRead(key: string, read: UsageRead): void {
  if (!read.observers && !read.request && reads.get(key) === read) reads.delete(key);
}

function load(target: UsageTarget, refresh = false): Promise<void> {
  const key = keyOf(target);
  const read = activeRead(key, target);
  if (read.request && (!refresh || read.request.refresh)) return read.request.promise;
  read.request?.controller.abort();
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(READ_TIMEOUT_MS)]);
  const { serverId, backendId, profileId, sessionId } = target;
  const request: UsageRequest = { controller, refresh, promise: Promise.resolve().then(async () => {
    let failure: { key: string; error: unknown } | undefined;
    try {
      signal.throwIfAborted();
      const usage = await apiFor(serverId).backendUsage(backendId, {
        ...(!profileId && sessionId ? { sessionId } : { scope: 'global', profileId }),
        wait: true,
        refresh,
      }, signal);
      if (read.request === request) readings.write(key, usage);
    } catch (error) {
      // A temporary outage may keep the last figure. A different account must not inherit it.
      if (read.request === request && error instanceof HttpError && error.code === 'NATIVE_PROFILE_CHANGED') {
        readings.remove((storedKey) => storedKey === key);
      }
      failure = { key, error };
    } finally {
      // A manual refresh or an invalidation may have taken ownership while this read was pending.
      if (read.request === request) {
        read.request = undefined;
        releaseRead(key, read);
        changes.set((state) => {
          const errors = state.errors.filter((entry) => entry.key !== key);
          if (failure) errors.unshift(failure);
          return { revision: state.revision + 1, errors: errors.slice(0, MODEL_PICKER_BUDGET.storedScopes) };
        });
      }
    }
  }) };
  read.request = request;
  changes.set((state) => ({ revision: state.revision + 1, errors: state.errors.filter((entry) => entry.key !== key) }));
  return request.promise;
}

/** Invalidates matching readings and replaces requests owned by mounted consumers. No scope matches everything. */
export function invalidateModelUsage(scope?: UsageScope, { revalidate = true, retainBase = false } = {}): void {
  const matches = (key: string) => {
    if (!scope) return true;
    if (!key.startsWith('[')) return false;
    try {
      const [serverId, backendId, profileId] = JSON.parse(key) as UsageKey;
      return (scope.serverId === undefined || scope.serverId === serverId)
        && (scope.backendId === undefined || scope.backendId === backendId)
        // The server resolves default profiles and legacy sessions without a saved profile id.
        && (scope.profileId === undefined || scope.profileId === profileId || profileId === '');
    } catch { return false; }
  };
  if (retainBase) {
    readings.update(matches, (usage) => {
      if (!usage.summary) return usage;
      const { summary: _summary, ...base } = usage;
      return base;
    });
  } else readings.remove(matches);
  const refresh: UsageTarget[] = [];
  for (const [key, read] of reads) {
    if (!matches(key)) continue;
    read.request?.controller.abort();
    read.request = undefined;
    releaseRead(key, read);
    if (revalidate && read.observers) refresh.push(read.target);
  }
  changes.set((state) => ({ revision: state.revision + 1, errors: state.errors.filter((entry) => !matches(entry.key)) }));
  for (const target of refresh) void load(target);
}

registerCache('model-usage', { size: () => readings.size, limit: MODEL_PICKER_BUDGET.storedScopes, clear: () => invalidateModelUsage(undefined, { revalidate: false }) });

function snapshot(key: string | undefined) {
  return {
    usage: key === undefined ? undefined : readings.read(key),
    loading: key !== undefined && Boolean(reads.get(key)?.request),
    error: key === undefined ? undefined : changes.get().errors.find((entry) => entry.key === key)?.error,
  };
}

export const usageStore = {
  load,
  subscribe: changes.subscribe,
  read: (target: UsageTarget) => snapshot(keyOf(target)),
  observe(target: UsageTarget): () => void {
    const key = keyOf(target);
    const read = activeRead(key, target);
    read.observers++;
    void load(target);
    return () => {
      read.observers--;
      releaseRead(key, read);
    };
  },
};

export function useUsage(target?: UsageTarget) {
  const { serverId, backendId, profileId, sessionId } = target ?? {};
  const key = target ? keyOf(target) : undefined;
  const state = useStore(changes, () => snapshot(key), (a, b) => a.usage === b.usage && a.loading === b.loading && a.error === b.error);
  const reload = useCallback((refresh = false) => {
    if (backendId) void usageStore.load({ serverId, backendId, profileId, sessionId }, refresh);
  }, [serverId, backendId, profileId, sessionId]);
  useEffect(() => {
    if (backendId) return usageStore.observe({ serverId, backendId, profileId, sessionId });
  }, [serverId, backendId, profileId, sessionId]);
  return { ...state, reload };
}
