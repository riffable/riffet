import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearUrlTitleCache,
  decodeHtmlEntities,
  extractHtmlTitle,
  isLarkInspectableUrl,
  isPrivateIp,
  resolveUrlTitle,
  resolveUrlTitlesBatch,
  sanitizeTitle,
  type UrlTitlePersistence,
} from './url-title.js';

describe('url-title helpers', () => {
  afterEach(() => {
    clearUrlTitleCache();
  });

  it('extracts og:title before falling back to <title> and decodes HTML entities', () => {
    const html = `
      <html><head>
        <title>Fallback &amp; Title</title>
        <meta property="og:title" content="Riffet &mdash; Design &amp; Architecture &#39;26">
      </head></html>
    `;
    expect(extractHtmlTitle(html)).toBe("Riffet &mdash; Design & Architecture '26");
    expect(extractHtmlTitle('<html><head><title>  Hello\n  World  </title></head></html>')).toBe('Hello World');
    expect(decodeHtmlEntities('A &lt; B &amp; &quot;C&quot; &#x2026;')).toBe('A < B & "C" …');
  });

  it('filters out generic login/challenge titles', () => {
    expect(sanitizeTitle('飞书')).toBeUndefined();
    expect(sanitizeTitle('Sign in')).toBeUndefined();
    expect(sanitizeTitle('Just a moment...')).toBeUndefined();
    expect(sanitizeTitle('技术文档配色交互图样展示')).toBe('技术文档配色交互图样展示');
  });

  it('identifies Lark inspectable URLs and blocks private IPs for SSRF safety', () => {
    expect(isLarkInspectableUrl(new URL('https://bytedance.my.larkoffice.com/docx/YovdddyD5oaUM9xkg7imUaFzyEe'))).toBe(true);
    expect(isLarkInspectableUrl(new URL('https://acme.feishu.cn/wiki/Abc123'))).toBe(true);
    expect(isLarkInspectableUrl(new URL('https://github.com/acme/riffet'))).toBe(false);

    expect(isPrivateIp('127.0.0.1')).toBe(true);
    expect(isPrivateIp('10.0.0.5')).toBe(true);
    expect(isPrivateIp('192.168.1.1')).toBe(true);
    expect(isPrivateIp('169.254.169.254')).toBe(true);
    expect(isPrivateIp('::1')).toBe(true);
    expect(isPrivateIp('fe80::1')).toBe(true);
    expect(isPrivateIp('93.184.216.34')).toBe(false);
  });

  it('resolves Lark URLs via inspect callback, caches results, and deduplicates concurrent calls', async () => {
    const resolveLark = vi.fn(async () => ({ title: '技术文档配色交互图样展示', kind: 'docx' }));
    const url = 'https://bytedance.my.larkoffice.com/docx/YovdddyD5oaUM9xkg7imUaFzyEe';

    const [a, b] = await Promise.all([
      resolveUrlTitle(url, { resolveLark }),
      resolveUrlTitle(url, { resolveLark }),
    ]);
    expect(a).toEqual({ title: '技术文档配色交互图样展示', kind: 'docx' });
    expect(b).toEqual(a);
    expect(resolveLark).toHaveBeenCalledTimes(1);

    const c = await resolveUrlTitle(url, { resolveLark });
    expect(c).toEqual(a);
    expect(resolveLark).toHaveBeenCalledTimes(1);
  });

  it('rejects non-http protocols, loopback, and reserved RFC 2606 example URLs safely', async () => {
    const fetchImpl = vi.fn();
    expect(await resolveUrlTitle('file:///etc/passwd', { fetchImpl })).toEqual({});
    expect(await resolveUrlTitle('http://127.0.0.1:4337/secret', { fetchImpl })).toEqual({});
    expect(await resolveUrlTitle('http://[::1]/admin', { fetchImpl })).toEqual({});
    expect(await resolveUrlTitle('http://localhost/admin', { fetchImpl })).toEqual({});
    expect(await resolveUrlTitle('https://example.com/docs/intro', { fetchImpl })).toEqual({});
    expect(await resolveUrlTitle('https://api.service.io/items/{id}', { fetchImpl })).toEqual({});
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('checks every redirect hop before requesting it', async () => {
    const lookupImpl = vi.fn(async (hostname: string) => [{
      address: hostname === 'public.io' ? '93.184.216.34' : '127.0.0.1',
      family: 4,
    }]);
    const fetchImpl = vi.fn(async () => new Response(null, {
      status: 302,
      headers: { location: 'https://internal.io/admin' },
    }));

    expect(await resolveUrlTitle('https://public.io/start', { fetchImpl, lookupImpl })).toEqual({});
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(lookupImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ redirect: 'manual' }),
    );
  });

  it('follows a checked same-host redirect and reads the final HTML title', async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith('/start')) {
        return new Response(null, { status: 302, headers: { location: '/final' } });
      }
      return new Response('<html><head><title>Final page</title></head></html>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    });

    expect(await resolveUrlTitle('https://93.184.216.34/start', { fetchImpl })).toEqual({ title: 'Final page' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('persists resolved titles to SQLite-backed store and serves cachedOnly batch reads without external calls', async () => {
    const backing = new Map<string, { title?: string; kind?: string; expiresAt: number }>();
    const persistence: UrlTitlePersistence = {
      getUrlTitles(urls, nowMs = Date.now()) {
        const out: Record<string, { title?: string; kind?: string }> = {};
        for (const url of urls) {
          const entry = backing.get(url);
          if (entry && entry.expiresAt > nowMs) out[url] = { ...(entry.title ? { title: entry.title } : {}), ...(entry.kind ? { kind: entry.kind } : {}) };
        }
        return out;
      },
      saveUrlTitle(url, value, expiresAt) {
        backing.set(url, { ...value, expiresAt });
      },
    };
    const url = 'https://bytedance.larkoffice.com/docx/K7phdW8VBoNBzIxmjL1cCG2sn2e';
    const resolveLark = vi.fn(async () => ({ title: '能力架构分层方案', kind: 'docx' }));

    await resolveUrlTitle(url, { resolveLark, persistence });
    expect(resolveLark).toHaveBeenCalledTimes(1);

    // Simulate process restart by clearing the in-memory cache; cachedOnly batch still hits persistence.
    clearUrlTitleCache();
    const batch = await resolveUrlTitlesBatch([url, 'https://bytedance.larkoffice.com/docx/MissingToken123456'], {
      cachedOnly: true,
      persistence,
      resolveLark,
    });
    expect(batch).toEqual({ [url]: { title: '能力架构分层方案', kind: 'docx' } });
    expect(resolveLark).toHaveBeenCalledTimes(1);
  });
});
