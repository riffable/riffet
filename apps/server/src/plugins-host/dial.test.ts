import type { LookupAddress } from 'node:dns';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo, NetConnectOpts } from 'node:net';
import { beforeEach, expect, it, vi } from 'vitest';
import { PLUGIN_EGRESS_BUDGET as budget } from '@riffet/contracts';
import type { PluginHost } from '@riffet/plugin-api';
import { SourceAddresses } from './addresses.js';
import { HostService } from './host-service.js';

const network = vi.hoisted(() => ({ lookup: vi.fn(), dial: vi.fn() }));
vi.mock('node:dns/promises', () => ({ lookup: network.lookup }));
vi.mock('node:net', async importOriginal => {
  const net = await importOriginal<typeof import('node:net')>();
  return {
    ...net,
    createConnection: (options: NetConnectOpts) => {
      network.dial(options);
      if (!('port' in options)) throw new Error('Expected a TCP connection');
      if (options.host === '2606:4700:4700::1111') {
        const socket = new net.Socket();
        queueMicrotask(() => socket.emit('error', new Error('IPv6 route unavailable')));
        return socket;
      }
      return net.createConnection({ host: '127.0.0.1', port: options.port });
    },
  };
});

const answers: LookupAddress[] = [
  { address: '2606:4700:4700::1111', family: 6 },
  { address: '93.184.216.34', family: 4 },
];
const source = () => new SourceAddresses({}, () => ({}));
const service = (addresses = source()) => new HostService({} as PluginHost, new Set(['network']), addresses);

beforeEach(() => {
  network.lookup.mockReset();
  network.dial.mockClear();
});

it('falls back to the next checked model gateway IP and preserves the HTTP Host', async () => {
  const origin = createServer((input, output) => {
    output.end(JSON.stringify({ data: [{ id: input.headers.host }] }));
  }).listen(0, '127.0.0.1');
  await once(origin, 'listening');
  const port = (origin.address() as AddressInfo).port;
  const host = service();
  try {
    network.lookup.mockResolvedValue(answers);
    await expect(host.serve('host.gateway.fetchModels', { request: { baseUrl: `http://gateway.example:${port}` } }))
      .resolves.toMatchObject([{ value: `gateway.example:${port}` }]);
    expect(network.lookup.mock.calls).toEqual([['gateway.example', { all: true }]]);
    expect(network.dial.mock.calls).toEqual(answers.map(({ address }) => [{ host: address, port }]));
  } finally {
    host.close();
    await new Promise<void>(resolve => origin.close(() => resolve()));
  }
});

it('aborts catalog DNS immediately and retains its host-wide lookup slot until getaddrinfo completes', async () => {
  const release: Array<(answers: LookupAddress[]) => void> = [];
  for (let index = 0; index < budget.dnsLookups; index++) {
    network.lookup.mockReturnValueOnce(new Promise<LookupAddress[]>(resolve => { release.push(resolve); }));
  }
  network.lookup.mockResolvedValue(answers);
  const host = service();
  const pending = [host.serve('host.gateway.fetchModels', { request: { baseUrl: 'http://catalog.example' } })];
  const signal = new AbortController().signal;
  for (let index = 1; index < release.length; index++) {
    pending.push(source().resolveEgress(new URL(`http://running-${index}.example`), signal));
  }
  const canceled = new AbortController();
  const skipped = source().resolveEgress(new URL('http://skipped.example'), canceled.signal);
  const queued = source().resolveEgress(new URL('http://queued.example'), signal);
  try {
    host.close();
    canceled.abort();
    await expect(pending[0]).rejects.toMatchObject({ name: 'AbortError' });
    await expect(skipped).rejects.toBe(canceled.signal.reason);
    expect(network.lookup).toHaveBeenCalledTimes(budget.dnsLookups);
    expect(network.dial).not.toHaveBeenCalled();

    release[0]!(answers);
    await expect(queued).resolves.toEqual(answers.map(({ address }) => address));
    expect(network.lookup).toHaveBeenLastCalledWith('queued.example', { all: true });
  } finally {
    for (const resolve of release) resolve(answers);
    await Promise.allSettled([...pending, skipped, queued]);
  }
});
