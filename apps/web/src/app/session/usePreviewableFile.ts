import { useEffect, useState } from 'react';
import { api, HttpError } from '@/lib/api';
import { boundedCache } from '@/lib/bounded-cache';
import { registerBounded } from '@/lib/cache-registry';
import { useTranscriptResources } from './transcriptResources';

interface CacheEntry {
  resolved: string | null;
  at: number;
}

const CACHE_LIMIT = 1000;
const POSITIVE_TTL_MS = 30_000;
const NEGATIVE_TTL_MS = 5_000;
const BATCH_DELAY_MS = 16;
const BATCH_SIZE = 64;

// perf-rules: allow bounded negative-key index mirroring `cache` entries, bounded by CACHE_LIMIT via onEvict
const negativeKeys = new Set<string>();

const cache = boundedCache<string, CacheEntry>({
  limit: CACHE_LIMIT,
  onEvict: (key) => { negativeKeys.delete(key); },
});
registerBounded('previewable-files', cache, CACHE_LIMIT);

// perf-rules: allow active React hook subscribers, deleted on unmount
const listeners = new Map<string, Set<(value: string | null) => void>>();
// perf-rules: allow short-lived 16ms coalescing queue, cleared on flush
const pendingByProject = new Map<string, Set<string>>();
// perf-rules: allow 16ms batch timer per active project, cleared on fire
const timersByProject = new Map<string, ReturnType<typeof setTimeout>>();
// perf-rules: allow in-flight batch deduplication set, deleted in finally
const inFlight = new Set<string>();
// perf-rules: allow bounded set of legacy peer project ids lacking /file/resolve
const unsupportedProjects = new Set<string>();

const cacheKey = (projectId: string, path: string) => `${projectId}\0${path}`;

function isFresh(entry: CacheEntry, now: number): boolean {
  return now - entry.at < (entry.resolved !== null ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS);
}

function notify(key: string, value: string | null): void {
  const subs = listeners.get(key);
  if (!subs) return;
  for (const listener of subs) listener(value);
}

function subscribe(key: string, listener: (value: string | null) => void): () => void {
  let subs = listeners.get(key);
  if (!subs) {
    subs = new Set();
    listeners.set(key, subs);
  }
  subs.add(listener);
  return () => {
    subs?.delete(listener);
    if (subs?.size === 0) listeners.delete(key);
  };
}

function storeEntry(projectId: string, path: string, resolved: string | null): void {
  const key = cacheKey(projectId, path);
  cache.set(key, { resolved, at: Date.now() });
  if (resolved === null) negativeKeys.add(key);
  else negativeKeys.delete(key);
  notify(key, resolved);
}

function flushProject(projectId: string): void {
  timersByProject.delete(projectId);
  const queued = pendingByProject.get(projectId);
  if (!queued?.size) return;
  pendingByProject.delete(projectId);

  const paths = [...queued];
  for (let start = 0; start < paths.length; start += BATCH_SIZE) {
    const chunk = paths.slice(start, start + BATCH_SIZE);
    const keys = chunk.map((p) => cacheKey(projectId, p));
    for (const key of keys) inFlight.add(key);

    void api.resolveFiles(projectId, chunk)
      .then(({ resolved }) => {
        for (const candidate of chunk) {
          const hit = resolved[candidate];
          storeEntry(projectId, candidate, typeof hit === 'string' && hit.length > 0 ? hit : null);
        }
      })
      .catch((error: unknown) => {
        if (error instanceof HttpError && ((error.status === 404 && !error.code) || error.status === 405)) {
          // Older linked server without `/file/resolve`: fall back to direct path links instead of hiding them.
          unsupportedProjects.add(projectId);
          for (const candidate of chunk) storeEntry(projectId, candidate, candidate);
          return;
        }
        if (error instanceof HttpError && error.status === 404 && error.code === 'PROJECT_NOT_FOUND') {
          for (const candidate of chunk) storeEntry(projectId, candidate, null);
        }
      })
      .finally(() => {
        for (const key of keys) inFlight.delete(key);
      });
  }
}

function scheduleResolve(projectId: string, path: string): void {
  const key = cacheKey(projectId, path);
  if (inFlight.has(key)) return;
  let queued = pendingByProject.get(projectId);
  if (!queued) {
    queued = new Set();
    pendingByProject.set(projectId, queued);
  }
  queued.add(path);
  if (!timersByProject.has(projectId)) {
    timersByProject.set(projectId, setTimeout(() => flushProject(projectId), BATCH_DELAY_MS));
  }
}

/** Immediately drops clickable affordance across the transcript when a preview fails with FILE_NOT_FOUND. */
export function markFileNotPreviewable(projectId: string, path: string): void {
  if (!projectId || !path) return;
  storeEntry(projectId, path, null);
  const prefix = `${projectId}\0`;
  for (const key of [...listeners.keys()]) {
    if (!key.startsWith(prefix)) continue;
    const candidate = key.slice(prefix.length);
    if (candidate !== path && cache.get(key)?.resolved === path) {
      storeEntry(projectId, candidate, null);
    }
  }
}

/**
 * Re-checks previously missing file mentions for [projectId] (e.g. after an agent turn finishes
 * and may have created a file it mentioned earlier).
 */
export function invalidateMissingPreviewableFiles(projectId: string): void {
  if (!projectId || unsupportedProjects.has(projectId)) return;
  const prefix = `${projectId}\0`;
  const toRecheck: string[] = [];
  for (const key of [...negativeKeys]) {
    if (!key.startsWith(prefix)) continue;
    negativeKeys.delete(key);
    cache.delete(key);
    if (listeners.has(key)) toRecheck.push(key.slice(prefix.length));
  }
  for (const path of toRecheck) scheduleResolve(projectId, path);
}

/** Test-only helper to clear module state between test cases. */
export function resetPreviewableFileCache(): void {
  cache.clear();
  negativeKeys.clear();
  for (const timer of timersByProject.values()) clearTimeout(timer);
  timersByProject.clear();
  pendingByProject.clear();
  inFlight.clear();
  unsupportedProjects.clear();
  listeners.clear();
}

/**
 * Subscribes to previewability resolution for `(projectId, candidate)`.
 * Emits `undefined` while pending or missing, and the resolved canonical path once confirmed.
 */
export function observePreviewableFilePath(
  projectId: string,
  candidate: string,
  onChange: (resolved: string | undefined) => void,
): () => void {
  if (unsupportedProjects.has(projectId)) {
    onChange(candidate);
    return () => {};
  }
  const key = cacheKey(projectId, candidate);
  const now = Date.now();
  const entry = cache.get(key);
  if (entry && isFresh(entry, now)) {
    onChange(entry.resolved ?? undefined);
  } else {
    // Keep an existing positive hit visible during background revalidation; never show
    // clickable styling for an unverified or previously missing path.
    onChange(entry?.resolved ?? undefined);
    scheduleResolve(projectId, candidate);
  }
  return subscribe(key, (next) => {
    onChange(next ?? undefined);
  });
}

/**
 * Resolves [candidate] against the server's preview eligibility rules for [projectId].
 *
 * Returns `undefined` until the server confirms the path resolves to an existing readable regular
 * file, so non-existent or unresolvable mentions (like `audit-02-chat.jpg`) never render with
 * clickable link styling.
 */
export function usePreviewableFilePath(
  projectId: string | undefined,
  candidate: string | undefined,
): string | undefined {
  const resources = useTranscriptResources();
  const active = !resources && Boolean(candidate);
  const needsServerCheck = active && Boolean(projectId) && !unsupportedProjects.has(projectId!);
  const currentKey = needsServerCheck && projectId && candidate ? cacheKey(projectId, candidate) : undefined;

  const [state, setState] = useState<{ key: string; value: string | undefined } | null>(() => {
    if (!currentKey) return null;
    return { key: currentKey, value: cache.get(currentKey)?.resolved ?? undefined };
  });

  useEffect(() => {
    if (!currentKey || !projectId || !candidate) return;
    return observePreviewableFilePath(projectId, candidate, (next) => {
      setState({ key: currentKey, value: next });
    });
  }, [currentKey, projectId, candidate]);

  if (!active || !candidate) return undefined;
  if (!currentKey) return candidate;
  return state?.key === currentKey ? state.value : (cache.get(currentKey)?.resolved ?? undefined);
}
