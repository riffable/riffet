import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  fetchGkdSubscription,
  GkdUrlError,
  isBlockedIp,
  validateSubscriptionUrl,
  type Transport,
} from './url-fetch.js';

const textBody = (text: string): Transport => async () => ({
  statusCode: 200,
  headers: { 'content-type': 'application/json' },
  body: Readable.from([Buffer.from(text)]),
});

describe('SSRF IP classification', () => {
  it.each([
    '127.0.0.1', '127.1.2.3', '10.0.0.1', '10.255.255.255', '192.168.1.1', '172.16.0.1', '172.31.255.255',
    '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '240.0.0.1', '192.0.2.5', '198.51.100.7',
    '::1', '::', 'fe80::1', 'fc00::1', 'fd00::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1',
  ])('blocks %s', ip => expect(isBlockedIp(ip)).toBe(true));

  it.each(['8.8.8.8', '1.1.1.1', '172.32.0.1', '172.15.0.1', '192.169.0.1', '100.63.0.1', '192.0.1.1'])('allows %s', ip => expect(isBlockedIp(ip)).toBe(false));
});

describe('validateSubscriptionUrl', () => {
  it('requires http or https', async () => {
    await expect(validateSubscriptionUrl('file:///etc/passwd')).rejects.toMatchObject({ code: 'INVALID_URL' });
    await expect(validateSubscriptionUrl('ftp://example.com/x')).rejects.toMatchObject({ code: 'INVALID_URL' });
    await expect(validateSubscriptionUrl('not a url')).rejects.toMatchObject({ code: 'INVALID_URL' });
  });

  it('rejects loopback and localhost literals', async () => {
    await expect(validateSubscriptionUrl('http://127.0.0.1/sub')).rejects.toMatchObject({ code: 'UNSAFE_URL' });
    await expect(validateSubscriptionUrl('http://[::1]/sub')).rejects.toMatchObject({ code: 'UNSAFE_URL' });
    await expect(validateSubscriptionUrl('http://localhost/sub')).rejects.toMatchObject({ code: 'UNSAFE_URL' });
  });

  it('resolves hostnames and rejects private resolutions', async () => {
    const resolve = vi.fn(async (host: string) => host === 'safe.example'
      ? [{ address: '8.8.8.8', family: 4 as const }]
      : [{ address: '192.168.0.9', family: 4 as const }]);
    await expect(validateSubscriptionUrl('https://safe.example/sub', resolve)).resolves.toMatchObject({});
    await expect(validateSubscriptionUrl('https://internal.example/sub', resolve)).rejects.toMatchObject({ code: 'UNSAFE_URL' });
  });

  it('maps resolver failure to DNS_FAILED', async () => {
    const resolve = async () => { throw new Error('ENOTFOUND'); };
    await expect(validateSubscriptionUrl('https://missing.example/x', resolve)).rejects.toMatchObject({ code: 'DNS_FAILED' });
  });
});

describe('fetchGkdSubscription', () => {
  const publicResolve = async () => [{ address: '8.8.8.8', family: 4 as const }];

  it('returns the raw text and final url with an injected transport', async () => {
    const transport = textBody('{"apps":[]}');
    const result = await fetchGkdSubscription('https://gkd.example/sub.json', { resolve: publicResolve, transport });
    expect(result.text).toBe('{"apps":[]}');
    expect(result.bytes).toBe(11);
    expect(result.finalUrl).toBe('https://gkd.example/sub.json');
  });

  it('follows redirects and re-validates each hop', async () => {
    const transport = vi.fn(async (url: URL) => {
      if (url.pathname === '/start') {
        return { statusCode: 302 as const, headers: { location: 'https://gkd.example/next' }, body: Readable.from([]) };
      }
      return { statusCode: 200 as const, headers: {}, body: Readable.from([Buffer.from('ok')]) };
    });
    const result = await fetchGkdSubscription('https://gkd.example/start', { resolve: publicResolve, transport });
    expect(result.text).toBe('ok');
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('refuses a redirect to a loopback address', async () => {
    const transport: Transport = async () => ({
      statusCode: 302, headers: { location: 'http://127.0.0.1/admin' }, body: Readable.from([]),
    });
    await expect(fetchGkdSubscription('https://gkd.example/start', { resolve: publicResolve, transport }))
      .rejects.toBeInstanceOf(GkdUrlError);
    await expect(fetchGkdSubscription('https://gkd.example/start', { resolve: publicResolve, transport }))
      .rejects.toMatchObject({ code: 'UNSAFE_URL' });
  });

  it('enforces the response size cap', async () => {
    const transport = textBody('x'.repeat(2048));
    await expect(fetchGkdSubscription('https://gkd.example/big', {
      resolve: publicResolve, transport, maxBytes: 1024,
    })).rejects.toMatchObject({ code: 'FETCH_TOO_LARGE' });
  });

  it('rejects a declared content-length above the cap before reading', async () => {
    const transport: Transport = async () => ({
      statusCode: 200, headers: { 'content-length': '99999999' }, body: Readable.from([Buffer.from('x')]),
    });
    await expect(fetchGkdSubscription('https://gkd.example/big', { resolve: publicResolve, transport, maxBytes: 1024 }))
      .rejects.toMatchObject({ code: 'FETCH_TOO_LARGE' });
  });

  it('maps bad status codes', async () => {
    await expect(fetchGkdSubscription('https://gkd.example/missing', {
      resolve: publicResolve,
      transport: async () => ({ statusCode: 404, headers: {}, body: Readable.from([Buffer.from('nope')]) }),
    })).rejects.toMatchObject({ code: 'BAD_STATUS' });
  });

  it('times out when the transport never settles', async () => {
    const transport: Transport = (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')));
    });
    await expect(fetchGkdSubscription('https://gkd.example/hang', {
      resolve: publicResolve, transport, timeoutMs: 20,
    })).rejects.toMatchObject({ code: 'FETCH_TIMEOUT' });
  });

  it('stops after too many redirects', async () => {
    const transport: Transport = async url => ({
      statusCode: 302, headers: { location: `${url.pathname}?n=1` }, body: Readable.from([]),
    });
    await expect(fetchGkdSubscription('https://gkd.example/loop', {
      resolve: publicResolve, transport, maxRedirects: 2,
    })).rejects.toMatchObject({ code: 'FETCH_FAILED' });
  });
});
