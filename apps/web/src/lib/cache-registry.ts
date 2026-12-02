import { WEB_STORAGE_BUDGET } from '@contracts';
import { readStored, writeStored } from './utils';

/**
 * Every in-memory cache the page keeps, by name (docs/guide/performance.md §3.1). `cacheSnapshot`
 * feeds the metrics report; `clearCaches` answers memory pressure and signing out. A cache stays
 * correct after `clear`: it only costs a read the next time.
 */
export interface CacheInfo { name: string; size: number; limit?: number; weight?: number; maxWeight?: number }
interface Registered { size: () => number; weight?: () => number; limit?: number; maxWeight?: number; clear: () => void; trim?: () => void }

// perf-rules: allow one entry per cache, registered at module load
const registry = new Map<string, Registered>();

/** Registers a cache once, at module load; a second registration under the same name replaces the first. */
export function registerCache(name: string, cache: Registered): void { registry.set(name, cache); }

/** Registers a `boundedCache` (or anything shaped like one). */
export function registerBounded(name: string, cache: { size: number; weight: number; clear: () => void }, limit: number, maxWeight?: number): void {
  const clear = () => cache.clear();
  // Byte-budgeted value caches release their heavy payloads when hidden. Other registrations
  // may hold navigation state, pending requests or have sign-out side effects in clear().
  registerCache(name, { size: () => cache.size, weight: maxWeight ? () => cache.weight : undefined, limit, maxWeight, clear, trim: maxWeight ? clear : undefined });
}

/** UTF-16 key and value bytes. Exclude the replaced key when admitting a rebuildable cache write. */
export function localStorageUsage(excludeKey?: string): { size: number; weight: number } {
  let size = 0, weight = 0;
  try {
    const storage = window.localStorage;
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key === null || key === excludeKey) continue;
      size++;
      weight += 2 * (key.length + (storage.getItem(key)?.length ?? 0));
    }
  } catch { /* Storage may be disabled. */ }
  return { size, weight };
}

/** Rebuildable data yields to drafts and preferences. Its producer may trim the copy to fit. */
export function writeLocalCache(
  key: string,
  byteLimit: number,
  serialize: (availableChars: number) => string,
  equivalent: (previous: string, next: string) => boolean = (previous, next) => previous === next,
): void {
  const available = Math.min(byteLimit, WEB_STORAGE_BUDGET.originBytes - localStorageUsage(key).weight);
  const chars = Math.floor(available / 2) - key.length;
  if (chars <= 0) { writeStored(key, undefined); return; }
  const next = serialize(chars);
  if (next.length > chars) writeStored(key, undefined);
  else if (!equivalent(readStored(key), next)) writeStored(key, next);
}

/** The namespace retired in the rename predates the current workbench and its draft keys. */
export function clearLegacyLocalStorage(): void {
  try {
    const storage = window.localStorage;
    const keys = Array.from({ length: storage.length }, (_, i) => storage.key(i));
    for (const key of keys) if (key?.startsWith('workan.')) storage.removeItem(key);
  } catch { /* Storage may be disabled. */ }
}

export function cacheSnapshot(): CacheInfo[] {
  const caches = [...registry].map(([name, cache]) => ({ name, size: cache.size(), ...(cache.limit ? { limit: cache.limit } : {}), ...(cache.weight ? { weight: cache.weight() } : {}), ...(cache.maxWeight ? { maxWeight: cache.maxWeight } : {}) }));
  return [...caches, { name: 'localStorage', ...localStorageUsage(), maxWeight: WEB_STORAGE_BUDGET.originBytes }];
}

export function clearCaches(): void { for (const cache of registry.values()) cache.clear(); }

const IDLE_TRIM_MS = 5 * 60_000;
let stopIdleTrim: (() => void) | undefined;

/**
 * Empties rebuildable in-memory caches after the tab stays hidden for [idleMs], and cancels the
 * pending trim when the tab returns to view (docs/guide/performance.md §3.1).
 */
export function startCacheIdleTrim(idleMs = IDLE_TRIM_MS): () => void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return () => {};
  stopIdleTrim?.();
  let timer: number | undefined;
  const cancel = () => {
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timer = undefined;
    }
  };
  const schedule = () => {
    if (document.visibilityState === 'hidden') {
      if (timer === undefined) {
        timer = window.setTimeout(() => {
          timer = undefined;
          if (document.visibilityState === 'hidden') {
            for (const cache of registry.values()) cache.trim?.();
          }
        }, idleMs);
      }
    } else {
      cancel();
    }
  };
  document.addEventListener('visibilitychange', schedule);
  schedule();
  const stop = () => {
    cancel();
    document.removeEventListener('visibilitychange', schedule);
    if (stopIdleTrim === stop) stopIdleTrim = undefined;
  };
  stopIdleTrim = stop;
  return stop;
}
