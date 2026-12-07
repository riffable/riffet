import { rm } from 'node:fs/promises';
import { createServer, request, STATUS_CODES, type IncomingHttpHeaders } from 'node:http';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import { PLUGIN_EGRESS_BUDGET as budget } from '@riffet/contracts';
import { connectEgress } from '../backends/shared/network-dial.js';
import { AddressLookupBusy, AddressRefused, type SourceAddresses } from './addresses.js';
import { createEgressDirectory } from './egress-directory.js';

export type PluginEgress = ({ socketPath: string; port?: never } | { port: number; socketPath?: never }) & {
  stopForwarding(): void;
  close(): Promise<void>;
};

const hopHeaders = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

function forwarded(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const nominated = new Set(headers.connection?.toLowerCase().split(',').map(name => name.trim()));
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !hopHeaders.has(name) && !nominated.has(name)));
}

function proxyUrl(target: string | undefined, tunnel: boolean): URL | undefined {
  if (!target || (tunnel ? !/^(?:\[[a-f0-9:.]+\]|[^:/?#@\\]+):\d{1,5}$/i.test(target) : !/^http:\/\//i.test(target))) return undefined;
  const url = URL.parse(tunnel ? `https://${target}` : target);
  if (url && !url.username && !url.password && !url.hash) return url;
  return undefined;
}

function failureStatus(error: unknown): number {
  return error instanceof AddressRefused ? 403 : error instanceof AddressLookupBusy ? 503 : 502;
}

function endTunnel(client: Socket, status: number): void {
  client.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => client.destroy());
}

/** A plugin gets one listener. TCP matches its Seatbelt rule; a Linux network namespace sees only the bound socket. */
export async function startPluginEgress(addresses: SourceAddresses, transport: 'unix' | 'tcp', onFatalError: (error: Error) => void): Promise<PluginEgress> {
  const clients = new Map<Socket, () => void>();
  const served = new WeakSet<Socket>();
  const tunnels = new Set<Socket>();
  let stopped = false;

  function stopForwarding(): void {
    if (stopped) return;
    stopped = true;
    for (const disconnect of clients.values()) disconnect();
  }

  async function dial(url: URL, client: Socket): Promise<Socket | undefined> {
    if (stopped || client.destroyed) return;
    const closed = new AbortController();
    const grant = addresses.temporaryGrant(url);
    let upstream: Socket | undefined;
    const disconnect = () => {
      closed.abort();
      client.destroy();
      upstream?.destroy();
    };
    clients.set(client, disconnect);
    grant?.addEventListener('abort', disconnect, { once: true });
    client.once('close', () => {
      grant?.removeEventListener('abort', disconnect);
      disconnect();
    });
    const deadline = AbortSignal.any([closed.signal, AbortSignal.timeout(budget.connectMs)]);
    const hosts = await addresses.resolveProxyTarget(url, deadline);
    upstream = await connectEgress(url, hosts, deadline);
    // HTTP requests and CONNECT tunnels each handle an upstream error once they own the socket.
    upstream.on('error', () => undefined);
    if (closed.signal.aborted || client.destroyed) {
      upstream.destroy();
      return;
    }
    upstream.unref();
    upstream.setTimeout(budget.idleMs, () => upstream?.destroy(new Error('Proxy idle timeout')));
    return upstream;
  }

  const server = createServer({
    maxHeaderSize: budget.headerBytes,
    headersTimeout: budget.headerMs,
    connectionsCheckingInterval: budget.headerMs,
  });
  server.maxConnections = budget.connections;
  server.maxRequestsPerSocket = 1;
  server.on('connection', client => {
    if (stopped) { client.destroy(); return; }
    clients.set(client, () => client.destroy());
    client.unref();
    client.on('error', () => client.destroy());
    client.once('close', () => { clients.delete(client); tunnels.delete(client); });
    client.setTimeout(budget.idleMs, () => client.destroy());
  });
  server.on('request', (input, output) => {
    const client = input.socket;
    const reply = (status: number) => {
      if (output.headersSent) output.destroy();
      else if (!output.destroyed) output.writeHead(status, { connection: 'close', 'content-length': 0 }).end();
    };
    input.on('error', () => client.destroy());
    output.on('error', () => client.destroy());
    if (served.has(client)) return client.destroy();
    served.add(client);
    const url = proxyUrl(input.url, false);
    const encoding = input.headers['transfer-encoding'];
    if (!url || (encoding && encoding.toLowerCase() !== 'chunked')) return reply(400);

    void dial(url, client).then(upstream => {
      if (!upstream || client.destroyed) return;
      const headers = forwarded(input.headers);
      headers.host = url.host;
      headers.connection = 'close';
      delete headers.expect;
      if (encoding || (input.headers['content-length'] && !headers['content-length'])) headers['transfer-encoding'] = 'chunked';
      const outgoing = request({
        method: input.method,
        path: url.pathname + url.search,
        headers,
        createConnection: () => upstream,
        maxHeaderSize: budget.headerBytes,
      }, response => {
        response.on('error', () => reply(502));
        try {
          output.writeHead(response.statusCode ?? 502, { ...forwarded(response.headers), connection: 'close' });
          response.pipe(output);
        } catch {
          response.destroy();
          reply(502);
        }
      });
      outgoing.on('error', () => reply(502));
      outgoing.on('upgrade', (_response, socket) => { socket.destroy(); reply(502); });
      input.pipe(outgoing);
    }).catch(error => reply(failureStatus(error)));
  });
  server.on('connect', (input, _stream, head) => {
    const client = input.socket;
    if (served.has(client)) return client.destroy();
    served.add(client);
    const url = proxyUrl(input.url, true);
    if (!url || input.headers['transfer-encoding'] || Number(input.headers['content-length'] ?? 0) !== 0) return endTunnel(client, 400);
    if (tunnels.size >= budget.tunnels) return endTunnel(client, 503);
    tunnels.add(client);
    client.pause();
    void dial(url, client).then(upstream => {
      if (!upstream || client.destroyed) return;
      upstream.on('error', () => client.destroy());
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      client.pipe(upstream).pipe(client);
    }).catch(error => { if (!client.destroyed) endTunnel(client, failureStatus(error)); });
  });
  server.on('upgrade', (_request, client) => client.destroy());

  const dir = transport === 'unix' ? await createEgressDirectory() : undefined;
  const socketPath = dir ? join(dir, 'proxy.sock') : undefined;
  let closing: Promise<void> | undefined;
  function close(): Promise<void> {
    return closing ??= (async () => {
      stopForwarding();
      await new Promise<void>(resolve => server.close(() => resolve()));
      if (dir) await rm(dir, { force: true, recursive: true });
    })();
  }
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath ? { path: socketPath, backlog: budget.connections } : { port: 0, host: '127.0.0.1', backlog: budget.connections }, () => {
        server.off('error', reject);
        resolve();
      });
    });
  } catch (error) {
    await close();
    throw error;
  }
  server.on('error', error => {
    if (stopped) return;
    stopForwarding();
    onFatalError(error);
  });
  server.unref();
  const bound = server.address();
  if (socketPath) return { socketPath, stopForwarding, close };
  if (bound && typeof bound !== 'string') return { port: bound.port, stopForwarding, close };
  await close();
  throw new Error('Plugin egress proxy did not bind a TCP port');
}
