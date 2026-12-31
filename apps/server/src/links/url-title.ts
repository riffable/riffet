import { execFile } from 'node:child_process';
import type { LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import net from 'node:net';
import { promisify } from 'node:util';
import { getPinnedResponse } from '../safe-http.js';

const execFileAsync = promisify(execFile);

export interface UrlTitleResult {
  title?: string;
  kind?: string;
}

interface CacheEntry {
  value: UrlTitleResult;
  expiresAt: number;
}

const MAX_CACHE_ENTRIES = 500;
const POSITIVE_TTL_MS = 6 * 60 * 60 * 1000;
const NEGATIVE_TTL_MS = 10 * 60 * 1000;
const MAX_URL_LENGTH = 2048;
const MAX_HTML_BYTES = 64 * 1024;
const FETCH_TIMEOUT_MS = 3500;
const MAX_REDIRECTS = 3;
const LARK_TIMEOUT_MS = 6000;
const MAX_CONCURRENT_LARK = 3;

const LARK_HOST_RE = /(?:^|\.)(?:larkoffice\.com|feishu\.cn|larksuite\.com)$/i;
const LARK_INSPECTABLE_PREFIXES = new Set([
  'docx', 'docs', 'wiki', 'sheets', 'base', 'slides', 'file', 'drive', 'mindnote', 'folder',
]);

/** Generic SSO/challenge page titles that add no signal and should fall back to the default pill label. */
const GENERIC_TITLES = new Set([
  '飞书', 'feishu', 'lark', '登录', 'sign in', 'log in', 'login', 'sso',
  'just a moment...', 'attention required! | cloudflare', 'access denied', '403 forbidden', '404 not found',
]);

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<UrlTitleResult>>();
let activeLark = 0;
const larkWaiters: Array<() => void> = [];

function acquireLarkSlot(): Promise<void> {
  if (activeLark < MAX_CONCURRENT_LARK) {
    activeLark += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    larkWaiters.push(() => {
      activeLark += 1;
      resolve();
    });
  });
}

function releaseLarkSlot(): void {
  activeLark = Math.max(0, activeLark - 1);
  const next = larkWaiters.shift();
  if (next) next();
}

export function clearUrlTitleCache(): void {
  cache.clear();
  inFlight.clear();
}

function readCache(url: string, now: number): UrlTitleResult | undefined {
  const entry = cache.get(url);
  if (!entry) return undefined;
  if (entry.expiresAt <= now) {
    cache.delete(url);
    return undefined;
  }
  // Refresh LRU recency.
  cache.delete(url);
  cache.set(url, entry);
  return entry.value;
}

function writeCache(url: string, value: UrlTitleResult, now: number): void {
  const ttl = value.title ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS;
  cache.delete(url);
  cache.set(url, { value, expiresAt: now + ttl });
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

export function isLarkInspectableUrl(parsed: URL): boolean {
  if (!LARK_HOST_RE.test(parsed.hostname)) return false;
  const first = parsed.pathname.split('/').filter(Boolean)[0]?.toLowerCase() ?? '';
  return LARK_INSPECTABLE_PREFIXES.has(first);
}

/** Returns true if an IPv4 or IPv6 literal is loopback, link-local, or private (SSRF guard). */
export function isPrivateIp(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 4) {
    const parts = ip.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b !== undefined && b >= 64 && b <= 127) return true;
    return false;
  }
  if (family === 6) {
    const lower = ip.toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true;
    if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) return true;
    if (lower.startsWith('::ffff:')) return isPrivateIp(lower.slice(7));
    return false;
  }
  return true;
}

export interface UrlTitlePersistence {
  getUrlTitles(urls: readonly string[], nowMs?: number): Record<string, UrlTitleResult>;
  saveUrlTitle(url: string, value: UrlTitleResult, expiresAt: number, nowMs?: number): void;
}

const RESERVED_EXAMPLE_HOSTS = new Set([
  'example.com', 'www.example.com', 'example.org', 'www.example.org', 'example.net', 'www.example.net',
]);
const PLACEHOLDER_URL_RE = /[{}\[\]<>]|\.\.\.|…/;

function bareHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
}

function isBlockedHostname(hostname: string): boolean {
  const lower = bareHostname(hostname);
  if (!lower || lower === 'localhost' || lower.endsWith('.localhost') || lower.endsWith('.local')) return true;
  if (RESERVED_EXAMPLE_HOSTS.has(lower) || lower.endsWith('.example') || lower.endsWith('.test') || lower.endsWith('.invalid')) return true;
  if (net.isIP(lower)) return isPrivateIp(lower);
  return false;
}

export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&(amp|lt|gt|quot|apos|nbsp);/gi, (_m, name: string) => {
      switch (name.toLowerCase()) {
        case 'amp': return '&';
        case 'lt': return '<';
        case 'gt': return '>';
        case 'quot': return '"';
        case 'apos': return "'";
        case 'nbsp': return ' ';
        default: return '';
      }
    });
}

export function sanitizeTitle(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = decodeHtmlEntities(raw).replace(/\s+/g, ' ').trim();
  if (!cleaned) return undefined;
  if (GENERIC_TITLES.has(cleaned.toLowerCase())) return undefined;
  return cleaned.length > 120 ? `${cleaned.slice(0, 119)}…` : cleaned;
}

/** Extracts `og:title`, `twitter:title`, or `<title>` from a partial HTML head chunk. */
export function extractHtmlTitle(html: string): string | undefined {
  const ogMatch = /<meta[^>]+(?:property|name)\s*=\s*["'](?:og:title|twitter:title)["'][^>]+content\s*=\s*["']([^"']+)["'][^>]*>/i.exec(html)
    ?? /<meta[^>]+content\s*=\s*["']([^"']+)["'][^>]+(?:property|name)\s*=\s*["'](?:og:title|twitter:title)["'][^>]*>/i.exec(html);
  const ogTitle = sanitizeTitle(ogMatch?.[1]);
  if (ogTitle) return ogTitle;
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  return sanitizeTitle(titleMatch?.[1]);
}

async function resolveLarkTitle(url: string): Promise<UrlTitleResult> {
  await acquireLarkSlot();
  try {
    const { stdout } = await execFileAsync(
      'lark-cli',
      ['drive', '+inspect', '--url', url, '--json'],
      { timeout: LARK_TIMEOUT_MS, maxBuffer: 256 * 1024 },
    );
    const parsed = JSON.parse(stdout) as { ok?: boolean; data?: { title?: unknown; type?: unknown } };
    if (!parsed?.ok || !parsed.data) return {};
    const title = typeof parsed.data.title === 'string' ? sanitizeTitle(parsed.data.title) : undefined;
    const kind = typeof parsed.data.type === 'string' ? parsed.data.type : undefined;
    return title ? { title, ...(kind ? { kind } : {}) } : {};
  } catch {
    return {};
  } finally {
    releaseLarkSlot();
  }
}

const HTML_REQUEST_HEADERS = {
  accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1',
  'user-agent': 'RiffetLinkPreview/1.0',
};

type AddressLookup = (hostname: string) => Promise<LookupAddress[]>;
type TitleFetch = (input: string, init?: RequestInit) => Promise<Response>;

const defaultLookup: AddressLookup = hostname => lookup(hostname, { all: true });

/** Resolves every hop and refuses a mixture of public and private answers. */
async function checkedHosts(url: URL, lookupImpl: AddressLookup): Promise<string[] | undefined> {
  if (url.username || url.password) return undefined;
  const hostname = bareHostname(url.hostname);
  if (isBlockedHostname(hostname)) return undefined;
  if (net.isIP(hostname)) return [hostname];
  try {
    const records = await lookupImpl(hostname);
    if (!records.length || records.some(record => isPrivateIp(record.address))) return undefined;
    return records.map(record => record.address);
  } catch {
    return undefined;
  }
}

async function resolveWebHtmlTitle(
  parsed: URL,
  deps: Pick<ResolveUrlTitleDeps, 'fetchImpl' | 'lookupImpl'>,
): Promise<UrlTitleResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  const lookupImpl = deps.lookupImpl ?? defaultLookup;
  // Tests inject fetchImpl. Production uses the pinned dialer, which connects only to the addresses
  // checked for that hop while retaining the URL's Host header and TLS server name.
  const fetchPage = async (url: URL, hosts: readonly string[]): Promise<Response> => {
    if (deps.fetchImpl) {
      return deps.fetchImpl(url.toString(), {
        method: 'GET', redirect: 'manual', signal: controller.signal, headers: HTML_REQUEST_HEADERS,
      });
    }
    return getPinnedResponse(url, hosts, HTML_REQUEST_HEADERS, controller.signal, controller.signal);
  };

  try {
    let current = parsed;
    for (let hop = 0; ; hop++) {
      const hosts = await checkedHosts(current, lookupImpl);
      if (!hosts) return {};
      const response = await fetchPage(current, hosts);

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        void response.body?.cancel().catch(() => {});
        if (!location || hop >= MAX_REDIRECTS) return {};
        let next: URL;
        try { next = new URL(location, current); } catch { return {}; }
        if (next.protocol !== 'http:' && next.protocol !== 'https:') return {};
        // The next iteration validates the host and every resolved address before connecting.
        current = next;
        continue;
      }
      if (response.status < 200 || response.status > 299) {
        void response.body?.cancel().catch(() => {});
        return {};
      }
      const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
      if (contentType && !contentType.includes('text/html') && !contentType.includes('application/xhtml+xml')) {
        void response.body?.cancel().catch(() => {});
        return {};
      }
      const reader = response.body?.getReader();
      if (!reader) return {};
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (total < MAX_HTML_BYTES) {
          const { done, value } = await reader.read();
          if (done || !value) break;
          const remaining = MAX_HTML_BYTES - total;
          chunks.push(value.byteLength > remaining ? value.subarray(0, remaining) : value);
          total += Math.min(value.byteLength, remaining);
          const partial = Buffer.concat(chunks).toString('utf8');
          if (/<\/head>/i.test(partial) || /<\/title>/i.test(partial)) break;
        }
      } finally {
        void reader.cancel().catch(() => {});
      }
      const html = Buffer.concat(chunks).toString('utf8');
      const title = extractHtmlTitle(html);
      return title ? { title } : {};
    }
  } catch {
    return {};
  } finally {
    clearTimeout(timer);
  }
}

export interface ResolveUrlTitleDeps {
  fetchImpl?: TitleFetch;
  lookupImpl?: AddressLookup;
  resolveLark?: (url: string) => Promise<UrlTitleResult>;
  persistence?: UrlTitlePersistence;
  now?: () => number;
}

function normalizeCandidateUrl(rawUrl: string): URL | undefined {
  if (!rawUrl || rawUrl.length > MAX_URL_LENGTH || PLACEHOLDER_URL_RE.test(rawUrl)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
  return parsed;
}

/**
 * Resolves a human-readable document/page title for an `http(s)` URL with memory + SQLite LRU caching,
 * in-flight deduplication, Lark/Feishu CLI metadata inspection, and SSRF-safe HTML `<title>` fallback.
 */
export async function resolveUrlTitle(rawUrl: string, deps: ResolveUrlTitleDeps = {}): Promise<UrlTitleResult> {
  const parsed = normalizeCandidateUrl(rawUrl);
  if (!parsed) return {};
  const normalized = parsed.toString();
  const now = deps.now?.() ?? Date.now();
  const cached = readCache(normalized, now);
  if (cached !== undefined) return cached;

  if (deps.persistence) {
    const stored = deps.persistence.getUrlTitles([normalized], now)[normalized];
    if (stored !== undefined) {
      writeCache(normalized, stored, now);
      return stored;
    }
  }

  const existing = inFlight.get(normalized);
  if (existing) return existing;

  const promise = (async (): Promise<UrlTitleResult> => {
    let result: UrlTitleResult = {};
    if (isLarkInspectableUrl(parsed)) {
      result = await (deps.resolveLark ?? resolveLarkTitle)(normalized);
    } else if (!LARK_HOST_RE.test(parsed.hostname)) {
      result = await resolveWebHtmlTitle(parsed, deps);
    }
    const doneAt = deps.now?.() ?? Date.now();
    writeCache(normalized, result, doneAt);
    if (deps.persistence) {
      const ttl = result.title ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS;
      try { deps.persistence.saveUrlTitle(normalized, result, doneAt + ttl, doneAt); } catch { /* cache write is best-effort */ }
    }
    return result;
  })();

  inFlight.set(normalized, promise);
  try {
    return await promise;
  } finally {
    inFlight.delete(normalized);
  }
}

const MAX_BATCH_URLS = 30;

/**
 * Batch lookup for a session's visible links. With `cachedOnly: true`, returns only memory + SQLite
 * hits synchronously (single-digit ms) so clients can hydrate before paint with zero layout shift.
 */
export async function resolveUrlTitlesBatch(
  rawUrls: readonly string[],
  options: ResolveUrlTitleDeps & { cachedOnly?: boolean } = {},
): Promise<Record<string, UrlTitleResult>> {
  const now = options.now?.() ?? Date.now();
  const pairs: Array<{ raw: string; normalized: string }> = [];
  const seen = new Set<string>();
  for (const raw of rawUrls) {
    if (pairs.length >= MAX_BATCH_URLS) break;
    const parsed = normalizeCandidateUrl(raw);
    if (!parsed) continue;
    const normalized = parsed.toString();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    pairs.push({ raw, normalized });
  }
  if (!pairs.length) return {};

  const results: Record<string, UrlTitleResult> = {};
  const missing: Array<{ raw: string; normalized: string }> = [];

  for (const pair of pairs) {
    const hit = readCache(pair.normalized, now);
    if (hit !== undefined) {
      if (hit.title) results[pair.raw] = hit;
    } else {
      missing.push(pair);
    }
  }

  if (missing.length && options.persistence) {
    const stored = options.persistence.getUrlTitles(missing.map(item => item.normalized), now);
    const stillMissing: Array<{ raw: string; normalized: string }> = [];
    for (const pair of missing) {
      const hit = stored[pair.normalized];
      if (hit !== undefined) {
        writeCache(pair.normalized, hit, now);
        if (hit.title) results[pair.raw] = hit;
      } else {
        stillMissing.push(pair);
      }
    }
    missing.length = 0;
    missing.push(...stillMissing);
  }

  if (options.cachedOnly || !missing.length) return results;

  await Promise.all(missing.map(async (pair) => {
    const value = await resolveUrlTitle(pair.normalized, options);
    if (value.title) results[pair.raw] = value;
  }));
  return results;
}
