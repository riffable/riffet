// Server-side fetch for GKD subscription links (reflex_import_gkd_url). The link is untrusted input:
// only http/https are allowed, every resolved address must be public (no loopback/private/link-local),
// the whole fetch is bounded by a 10s deadline and a 1 MiB response cap, and every redirect hop is
// re-validated. The fetched text is only ever forwarded to the phone as an unapproved draft.

import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { LookupFunction } from 'node:net';
import type { Readable } from 'node:stream';
import http from 'node:http';
import https from 'node:https';

export const GKD_URL_TIMEOUT_MS = 10_000;
export const GKD_URL_MAX_BYTES = 1024 * 1024;
export const GKD_URL_MAX_REDIRECTS = 5;

export type GkdUrlErrorCode =
  | 'INVALID_URL'
  | 'UNSAFE_URL'
  | 'DNS_FAILED'
  | 'FETCH_TIMEOUT'
  | 'FETCH_TOO_LARGE'
  | 'FETCH_FAILED'
  | 'BAD_STATUS';

export class GkdUrlError extends Error {
  constructor(readonly code: GkdUrlErrorCode, message: string, readonly statusCode = 400) {
    super(message);
    this.name = 'GkdUrlError';
  }
}

export interface ResolvedAddress { address: string; family: 4 | 6 }

export interface SubscriptionFetch {
  text: string;
  bytes: number;
  /** Final URL after redirects (or the original when none). */
  finalUrl: string;
}

/** Classify an IP literal as loopback/private/link-local/reserved. Public addresses return false. */
export function isBlockedIp(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return isBlockedIPv4(ip);
  if (family === 6) return isBlockedIPv6(ip.toLowerCase());
  return true; // not an IP literal: never treat as safe
}

function isBlockedIPv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8 "this network"
  if (a === 10) return true; // 10/8
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local (incl. cloud metadata 169.254.169.254)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12
  if (a === 192 && b === 168) return true; // 192.168/16
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
  if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return true; // 192.0.0/24, 192.0.2/24
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking 198.18/15
  if (a === 198 && b === 51 && parts[2] === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && parts[2] === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast 224/4 and reserved 240/4 + broadcast
  return false;
}

function isBlockedIPv6(raw: string): boolean {
  // Unwrap IPv4-mapped / IPv4-compatible forms (::ffff:a.b.c.d, ::a.b.c.d).
  const v4Tail = raw.match(/(?:[:.])(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (v4Tail) return isBlockedIPv4(v4Tail[1]!);
  if (raw === '::1' || raw === '::') return true; // loopback / unspecified
  if (raw.startsWith('fe80') || raw.startsWith('fe9') || raw.startsWith('fea') || raw.startsWith('feb')) return true; // link-local fe80::/10
  if (raw.startsWith('fc') || raw.startsWith('fd')) return true; // unique local fc00::/7
  if (raw.startsWith('ff')) return true; // multicast ff00::/8
  // IPv4-translated suffixes ::ffff:0:a.b.c.d are caught by the v4 tail above.
  return false;
}

export type DnsResolver = (hostname: string) => Promise<ResolvedAddress[]>;

const defaultResolve: DnsResolver = async hostname => {
  const records = await dnsLookup(hostname, { all: true });
  return records.map(record => ({ address: record.address, family: record.family === 6 ? 6 : 4 }));
};

/**
 * Validate an absolute http(s) URL and resolve its host. Returns the addresses the connection may
 * pin to. Throws [GkdUrlError] with a stable machine code.
 */
export async function validateSubscriptionUrl(rawUrl: string, resolve: DnsResolver = defaultResolve): Promise<{ url: URL; addresses: ResolvedAddress[] }> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new GkdUrlError('INVALID_URL', 'url must be an absolute http(s) link', 400);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new GkdUrlError('INVALID_URL', 'only http and https subscription links are allowed', 400);
  }
  // URL.hostname keeps the brackets around IPv6 literals; strip them for classification.
  const hostname = url.hostname.startsWith('[') && url.hostname.endsWith(']')
    ? url.hostname.slice(1, -1)
    : url.hostname;
  if (!hostname) throw new GkdUrlError('INVALID_URL', 'url is missing a host', 400);
  // Strip IPv6 brackets for the literal check; URL.hostname already unbrackets most forms.
  if (isIP(hostname)) {
    if (isBlockedIp(hostname)) throw new GkdUrlError('UNSAFE_URL', 'subscription host must be a public address', 400);
    return { url, addresses: [{ address: hostname, family: isIP(hostname) === 6 ? 6 : 4 }] };
  }
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    throw new GkdUrlError('UNSAFE_URL', 'localhost subscription links are not allowed', 400);
  }
  let addresses: ResolvedAddress[];
  try {
    addresses = await resolve(hostname);
  } catch (error) {
    throw new GkdUrlError('DNS_FAILED', `could not resolve subscription host: ${error instanceof Error ? error.message : 'dns error'}`, 502);
  }
  if (!addresses.length) throw new GkdUrlError('DNS_FAILED', 'subscription host resolved to no addresses', 502);
  if (addresses.some(a => isBlockedIp(a.address))) {
    throw new GkdUrlError('UNSAFE_URL', 'subscription host resolves to a private or loopback address', 400);
  }
  return { url, addresses };
}

interface TransportResponse {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: Readable;
}

/** Minimal transport seam so the fetch orchestration is testable without sockets. */
export type Transport = (url: URL, options: { lookup: LookupFunction; signal: AbortSignal; timeoutMs: number }) => Promise<TransportResponse>;

const defaultTransport: Transport = (url, { lookup, signal, timeoutMs }) => new Promise((resolvePromise, rejectPromise) => {
  const lib = url.protocol === 'https:' ? https : http;
  const request = lib.request(url, { method: 'GET', lookup, signal, headers: { Accept: 'application/json, text/plain, */*', 'Accept-Encoding': 'identity', 'User-Agent': 'Riffet-Reflex/1.0' } }, response => {
    resolvePromise({ statusCode: response.statusCode ?? 0, headers: response.headers, body: response });
  });
  request.on('error', rejectPromise);
  request.setTimeout(timeoutMs, () => request.destroy(new GkdUrlError('FETCH_TIMEOUT', 'subscription fetch timed out', 504)));
  request.end();
});

export interface FetchSubscriptionOptions {
  resolve?: DnsResolver;
  transport?: Transport;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  /** Caller cancellation (e.g. the agent turn ending); the 10s deadline still applies. */
  signal?: AbortSignal;
}

/**
 * Fetch and bound a GKD subscription document. Redirects are followed manually so every hop is
 * validated against the same SSRF policy.
 */
export async function fetchGkdSubscription(rawUrl: string, options: FetchSubscriptionOptions = {}): Promise<SubscriptionFetch> {
  const resolve = options.resolve ?? defaultResolve;
  const transport = options.transport ?? defaultTransport;
  const timeoutMs = options.timeoutMs ?? GKD_URL_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? GKD_URL_MAX_BYTES;
  const maxRedirects = options.maxRedirects ?? GKD_URL_MAX_REDIRECTS;

  let current = rawUrl;
  let redirects = 0;
  const controller = new AbortController();
  const abortFromCaller = () => controller.abort();
  if (options.signal?.aborted) controller.abort();
  else options.signal?.addEventListener('abort', abortFromCaller, { once: true });
  const deadline = setTimeout(() => controller.abort(), timeoutMs);
  try {
    for (;;) {
      const { url, addresses } = await validateSubscriptionUrl(current, resolve);
      // Pin the connection to one validated address so DNS rebinding between check and connect cannot
      // move the request to an internal host.
      const pinned = addresses[0]!;
      const lookup: LookupFunction = (_hostname, options, callback) => {
        if (options.all) callback(null, addresses.map(a => ({ address: a.address, family: a.family })));
        else callback(null, pinned.address, pinned.family);
      };

      let response: TransportResponse;
      try {
        response = await transport(url, { lookup, signal: controller.signal, timeoutMs });
      } catch (error) {
        if (error instanceof GkdUrlError) throw error;
        if (controller.signal.aborted) throw new GkdUrlError('FETCH_TIMEOUT', 'subscription fetch timed out', 504);
        throw new GkdUrlError('FETCH_FAILED', error instanceof Error ? error.message : 'subscription fetch failed', 502);
      }

      if (response.statusCode >= 300 && response.statusCode < 400) {
        response.body.destroy();
        const location = response.headers.location;
        if (!location) throw new GkdUrlError('BAD_STATUS', `redirect response without location (${response.statusCode})`, 502);
        if (redirects >= maxRedirects) throw new GkdUrlError('FETCH_FAILED', 'too many subscription redirects', 502);
        redirects++;
        current = new URL(location, url).href;
        continue;
      }
      if (response.statusCode < 200 || response.statusCode >= 300) {
        response.body.destroy();
        throw new GkdUrlError('BAD_STATUS', `subscription host returned HTTP ${response.statusCode}`, 502);
      }
      const declared = Number(response.headers['content-length']);
      if (Number.isFinite(declared) && declared > maxBytes) {
        response.body.destroy();
        throw new GkdUrlError('FETCH_TOO_LARGE', `subscription is larger than ${maxBytes} bytes`, 413);
      }

      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of response.body) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        bytes += buffer.length;
        if (bytes > maxBytes) {
          response.body.destroy();
          throw new GkdUrlError('FETCH_TOO_LARGE', `subscription exceeds the ${maxBytes}-byte limit`, 413);
        }
        chunks.push(buffer);
      }
      return { text: Buffer.concat(chunks).toString('utf8'), bytes, finalUrl: url.href };
    }
  } finally {
    clearTimeout(deadline);
    options.signal?.removeEventListener('abort', abortFromCaller);
  }
}
