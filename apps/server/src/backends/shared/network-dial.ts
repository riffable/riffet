import type { LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { addAbortListener, once } from 'node:events';
import { get as httpGet } from 'node:http';
import { get as httpsGet } from 'node:https';
import { createConnection, isIP, type Socket } from 'node:net';
import { Readable } from 'node:stream';
import { connect as connectTls } from 'node:tls';
import { PLUGIN_EGRESS_BUDGET as budget } from '@riffet/contracts';

export class AddressRefused extends Error {}
export class AddressLookupBusy extends Error {}

let runningLookups = 0;
const queuedLookups = new Set<() => Promise<void>>();

export async function lookupHost(name: string, signal: AbortSignal): Promise<LookupAddress[]> {
  signal.throwIfAborted();
  if (queuedLookups.size >= budget.dnsQueue) throw new AddressLookupBusy('Too many plugin DNS requests');
  return new Promise((resolve, reject) => {
    const abort = addAbortListener(signal, () => {
      queuedLookups.delete(start);
      abort[Symbol.dispose]();
      reject(signal.reason);
    });
    async function start() {
      queuedLookups.delete(start);
      runningLookups++;
      try {
        resolve(await lookup(name, { all: true }));
      } catch (error) {
        reject(error);
      } finally {
        // getaddrinfo can outlive an aborted caller. Keep its slot until it actually completes.
        abort[Symbol.dispose]();
        runningLookups--;
        void queuedLookups.values().next().value?.();
      }
    }
    if (runningLookups < budget.dnsLookups) void start();
    else queuedLookups.add(start);
  });
}

/** Dial only the checked IPs, in resolver order. The caller supplies the deadline shared with DNS. */
export async function connectEgress(
  url: URL, hosts: readonly string[], signal: AbortSignal, { tls = false } = {},
): Promise<Socket> {
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const servername = isIP(hostname) ? undefined : hostname;
  let lastError: unknown = new Error('No address to connect to');
  for (const [index, host] of hosts.entries()) {
    signal.throwIfAborted();
    const attempt = index === hosts.length - 1 ? signal
      : AbortSignal.any([signal, AbortSignal.timeout(budget.connectAttemptMs)]);
    let socket: Socket | undefined;
    try {
      socket = tls ? connectTls({ host, port, servername }) : createConnection({ host, port });
      await once(socket, tls ? 'secureConnect' : 'connect', { signal: attempt });
      signal.throwIfAborted();
      return socket;
    } catch (error) {
      socket?.destroy();
      lastError = error;
    }
  }
  signal.throwIfAborted();
  throw lastError;
}

/** The caller supplies the checked IPs. The URL supplies the HTTP Host and TLS server name. */
export async function getPinnedCatalog(
  url: URL, hosts: readonly string[], headers: Record<string, string>, signal: AbortSignal, connectSignal: AbortSignal,
): Promise<Response> {
  const tls = url.protocol === 'https:';
  const upstream = await connectEgress(url, hosts, connectSignal, { tls });
  const get = tls ? httpsGet : httpGet;
  return new Promise<Response>((resolve, reject) => {
    signal.throwIfAborted();
    const request = get(url, {
      headers: { ...headers, 'accept-encoding': 'identity' },
      signal,
      createConnection: () => upstream,
    }, message => {
      const status = message.statusCode ?? 502;
      if (status < 200 || status > 599) {
        message.destroy();
        reject(new Error('Invalid model catalog response status'));
        return;
      }
      try {
        const responseHeaders = message.headers.location ? { location: message.headers.location } : undefined;
        const empty = status === 204 || status === 205 || status === 304;
        const stream = empty ? null : Readable.toWeb(message) as unknown as ReadableStream<Uint8Array<ArrayBuffer>>;
        if (empty) message.destroy();
        resolve(new Response(stream, { status, headers: responseHeaders }));
      } catch (error) {
        message.destroy();
        reject(error);
      }
    });
    request.once('error', reject);
    request.once('upgrade', (_message, socket) => {
      socket.destroy();
      reject(new Error('The model catalog tried to upgrade the connection'));
    });
  }).catch(error => {
    upstream.destroy();
    throw error;
  });
}
