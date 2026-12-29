import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo, NetConnectOpts } from 'node:net';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fetchMarket } from './market-http.js';

const network = vi.hoisted(() => ({ lookup: vi.fn(), dial: vi.fn() }));
vi.mock('node:dns/promises', () => ({ lookup: network.lookup }));
vi.mock('node:net', async importOriginal => {
  const net = await importOriginal<typeof import('node:net')>();
  return {
    ...net,
    createConnection: (options: NetConnectOpts) => {
      network.dial(options);
      if (!('host' in options) || options.host !== '192.0.2.1') {
        return net.createConnection(options as NetConnectOpts);
      }
      const socket = new net.Socket();
      queueMicrotask(() => socket.emit('error', new Error('first address unreachable')));
      return socket;
    },
  };
});

let server: ReturnType<typeof createServer> | undefined;
let port = 0;

afterEach(async () => {
  vi.restoreAllMocks();
  const current = server;
  await new Promise<void>(resolve => current?.close(() => resolve()));
  server = undefined;
});

beforeEach(async () => {
  network.lookup.mockReset();
  network.dial.mockClear();
  server = createServer((request, response) => {
    const empty = /^\/empty\/(204|205|304)$/.exec(request.url ?? '');
    if (empty) {
      response.statusCode = Number(empty[1]);
      response.end();
      return;
    }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ host: request.headers.host }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  port = (server.address() as AddressInfo).port;
});

it('tries the next resolved address after the first dial fails and keeps the Host header', async () => {
  network.lookup.mockResolvedValue([
    { address: '192.0.2.1', family: 4 },
    { address: '127.0.0.1', family: 4 },
  ]);

  const response = await fetchMarket(new URL(`http://market.example:${port}/index.json`), AbortSignal.timeout(5_000));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ host: `market.example:${port}` });
  expect(network.lookup).toHaveBeenCalledWith('market.example', { all: true });
  expect(network.dial.mock.calls.map(call => (call[0] as NetConnectOpts & { host?: string }).host))
    .toEqual(['192.0.2.1', '127.0.0.1']);
});

it.each([204, 205, 304])('returns an empty body for HTTP %s without constructing a stream', async status => {
  network.lookup.mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);

  const response = await fetchMarket(
    new URL(`http://market.example:${port}/empty/${status}`),
    AbortSignal.timeout(5_000),
  );
  expect(response.status).toBe(status);
  expect(response.body).toBeNull();
});
