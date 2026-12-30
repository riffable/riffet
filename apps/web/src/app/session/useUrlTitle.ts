import { useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { boundedCache } from '@/lib/bounded-cache';
import { registerBounded } from '@/lib/cache-registry';
import { splitBareUrls } from './bareUrls';
import { useTranscriptResources } from './transcriptResources';
import { classifyUserLink, isBareWebAutolink } from './userLinkPresentation';

export interface ResolvedUrlTitle {
  title?: string;
  kind?: string;
}

/**
 * Window after mount during which a fast local SQLite cache hydration (`cachedOnly: true`, ~2–5ms)
 * may still settle the link label within the session switch fade-in. Any cold network/CLI fetch
 * finishing afterwards is persisted silently without reflowing text the reader is already reading
 * (Strategy A: absolute zero layout shift).
 */
const HYDRATION_WINDOW_MS = 200;

const titleCache = boundedCache<string, ResolvedUrlTitle>({ limit: 500 });
registerBounded('url-titles', titleCache, 500);

const inFlight = new Map<string, Promise<ResolvedUrlTitle>>();
const listeners = new Map<string, Set<(value: ResolvedUrlTitle) => void>>();

function notify(url: string, value: ResolvedUrlTitle): void {
  const subs = listeners.get(url);
  if (!subs) return;
  for (const listener of subs) listener(value);
}

function subscribe(url: string, listener: (value: ResolvedUrlTitle) => void): () => void {
  let subs = listeners.get(url);
  if (!subs) {
    subs = new Set();
    listeners.set(url, subs);
  }
  subs.add(listener);
  return () => {
    subs?.delete(listener);
    if (subs?.size === 0) listeners.delete(url);
  };
}

function storeEntry(url: string, value: ResolvedUrlTitle, broadcast = true): void {
  const clean: ResolvedUrlTitle = value?.title
    ? { title: value.title, ...(value.kind ? { kind: value.kind } : {}) }
    : {};
  titleCache.set(url, clean);
  if (broadcast && clean.title) notify(url, clean);
}

export function peekUrlTitle(url: string): ResolvedUrlTitle | undefined {
  return titleCache.get(url);
}

/** Extracts bare URLs from text that qualify for L2 title resolution (skipping templates/local/short links). */
export function extractResolvableUrls(text: string): string[] {
  if (!text || (!text.includes('://') && !/www\./i.test(text))) return [];
  const out: string[] = [];
  for (const part of splitBareUrls(text)) {
    if (!part.href) continue;
    if (!isBareWebAutolink(part.href, part.text)) continue;
    if (classifyUserLink(part.href, part.text).mode === 'pill') out.push(part.href);
  }
  return out;
}

function fetchUrlTitle(url: string): Promise<ResolvedUrlTitle> {
  const cached = titleCache.get(url);
  if (cached !== undefined) return Promise.resolve(cached);
  const existing = inFlight.get(url);
  if (existing) return existing;
  const promise = api.urlTitle(url)
    .then((value) => {
      storeEntry(url, value);
      return titleCache.get(url) ?? {};
    })
    .catch(() => {
      storeEntry(url, {}, false);
      return {};
    })
    .finally(() => {
      inFlight.delete(url);
    });
  inFlight.set(url, promise);
  return promise;
}

/**
 * Prefetches URL titles into the server's derived SQLite store and the local session cache
 * (used while composing drafts so sent messages render with real titles on frame 0).
 */
export function prefetchUrlTitles(urls: readonly string[]): void {
  const missing = [...new Set(urls)].filter(url => url && titleCache.get(url) === undefined && !inFlight.has(url));
  if (!missing.length) return;
  for (const url of missing.slice(0, 8)) void fetchUrlTitle(url);
}

/**
 * Fast batch hydration from the server's SQLite `url_titles` table (`cachedOnly: true`, ~2–5ms),
 * followed by quiet background population for any cold URLs so future renders hit frame 0.
 */
export function hydrateCachedUrlTitles(urls: readonly string[], signal?: AbortSignal): void {
  const unique = [...new Set(urls)].filter(url => url && titleCache.get(url) === undefined).slice(0, 30);
  if (!unique.length) return;
  void api.urlTitleBatch(unique, true, signal)
    .then(({ titles }) => {
      for (const url of unique) {
        const hit = titles[url];
        if (hit?.title) storeEntry(url, hit, true);
      }
      // Cold URLs are warmed via inFlight-deduplicated `fetchUrlTitle` when rendered,
      // avoiding duplicate HTTP requests between batch warmup and component mounts.
    })
    .catch(() => {});
}

/**
 * Strategy A zero-layout-shift hook for resolving an inline link's human-readable title:
 * - Synchronous cache hit renders immediately on frame 0 with zero reflow.
 * - Within `HYDRATION_WINDOW_MS` (200ms) of mount, fast SQLite hydration hits may settle cleanly.
 * - Once past the hydration window, cold fetches warm SQLite + memory silently without mutating
 *   a settled message in front of the reader's eyes.
 */
export function useUrlTitle(href: string, enabled: boolean): ResolvedUrlTitle | undefined {
  const resources = useTranscriptResources();
  const active = enabled && !resources && Boolean(href);
  const [resolved, setResolved] = useState<ResolvedUrlTitle | undefined>(() => (active ? titleCache.get(href) : undefined));
  const mountedAtRef = useRef<number>(Date.now());

  useEffect(() => {
    mountedAtRef.current = Date.now();
    if (!active) {
      setResolved(undefined);
      return;
    }
    const cached = titleCache.get(href);
    if (cached !== undefined) {
      setResolved(cached);
      return;
    }
    setResolved(undefined);
    const unsubscribe = subscribe(href, (value) => {
      if (Date.now() - mountedAtRef.current <= HYDRATION_WINDOW_MS) {
        setResolved(value);
      }
    });
    // Trigger quiet background fetch so SQLite and future renders have the title ready.
    void fetchUrlTitle(href);
    return unsubscribe;
  }, [active, href]);

  return resolved;
}
