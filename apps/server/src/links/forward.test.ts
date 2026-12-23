import http from 'node:http';
import http2 from 'node:http2';
import net, { type AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { AppError } from '../errors.js';
import { forwardHttp } from './forward.js';
import type { LinkService } from './service.js';
import { plain } from './tunnel.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function startProxy(links: Pick<LinkService, 'open' | 'openReady'>) {
  const server = http.createServer((req, res) => {
    const body = req.method === 'POST' ? req : undefined;
    forwardHttp(links as LinkService, 'peer-1', '/api/sessions/s1/native/send', req, body, res, 'Chrome · macOS');
  });
  await new Promise<void>(resolve => server.listen({ host: '127.0.0.1', port: 0 }, () => resolve()));
  cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('forwardHttp CONNECT readiness', () => {
  it('returns 503 LINK_OFFLINE without draining the body when CONNECT fails before :status 200', async () => {
    let bodyRead = false;
    const body = new Readable({ read() { bodyRead = true; this.push(null); } });
    const links: Pick<LinkService, 'open' | 'openReady'> = {
      open: () => { throw new Error('open should not be used when openReady is present'); },
      openReady: async () => {
        throw new AppError('LINK_OFFLINE', 'Devbox is offline', 503, undefined, { name: 'Devbox' });
      },
    };
    const server = http.createServer((req, res) => {
      forwardHttp(links as LinkService, 'peer-1', '/api/sessions/s1/native/send', req, body, res, 'Chrome · macOS');
    });
    await new Promise<void>(resolve => server.listen({ host: '127.0.0.1', port: 0 }, () => resolve()));
    cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())));
    const port = (server.address() as AddressInfo).port;

    const response = await fetch(`http://127.0.0.1:${port}/proxy`, { method: 'POST', body: '{"commandId":"c1"}' });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: { code: 'LINK_OFFLINE', message: 'Devbox is offline', params: { name: 'Devbox' } },
    });
    expect(bodyRead).toBe(false);
  });

  it('returns 502 LINK_FAILED when the tunnel drops after CONNECT :status 200', async () => {
    const h2Server = http2.createServer();
    h2Server.on('stream', stream => {
      stream.respond({ ':status': 200 });
      // Drop the tunnel once request bytes begin arriving after CONNECT 200.
      stream.once('data', () => { stream.destroy(); });
    });
    await new Promise<void>(resolve => h2Server.listen({ host: '127.0.0.1', port: 0 }, () => resolve()));
    cleanups.push(() => new Promise<void>(resolve => h2Server.close(() => resolve())));
    const h2Port = (h2Server.address() as AddressInfo).port;

    const client = http2.connect(`http://127.0.0.1:${h2Port}`);
    client.on('error', () => undefined);
    cleanups.push(() => { client.destroy(); });

    const links: Pick<LinkService, 'open' | 'openReady'> = {
      open: () => plain(client.request({ ':method': 'CONNECT', ':authority': 'riffet.link:80' }) as unknown as net.Socket),
      openReady: () => new Promise((resolve, reject) => {
        const stream = client.request({ ':method': 'CONNECT', ':authority': 'riffet.link:80' });
        stream.once('response', headers => {
          if (Number(headers[':status']) === 200) resolve(plain(stream as unknown as net.Socket));
          else reject(new AppError('LINK_OFFLINE', 'Devbox is offline', 503));
        });
        stream.once('error', () => reject(new AppError('LINK_OFFLINE', 'Devbox is offline', 503)));
      }),
    };

    const base = await startProxy(links);
    const response = await fetch(`${base}/proxy`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ commandId: 'c2', text: 'hello' }),
    });
    expect(response.status).toBe(502);
    const json = await response.json() as { error?: { code?: string } };
    expect(json.error?.code).toBe('LINK_FAILED');
  });
});
