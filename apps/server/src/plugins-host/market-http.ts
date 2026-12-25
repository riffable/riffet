import { isIP } from 'node:net';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { connectEgress, lookupHost } from '../backends/shared/network-dial.js';

/**
 * Fetch a plugin index or archive through the addresses DNS returned. Node's global fetch chooses one
 * address; a dual-stack host can complete TCP over IPv6 and then stall in TLS, which the usual
 * connection race does not retry. `connectEgress` walks the resolved IPs and bounds each attempt.
 */
export async function fetchMarket(url: URL, signal: AbortSignal): Promise<Response> {
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const hosts = isIP(hostname)
    ? [hostname]
    : (await lookupHost(hostname, signal)).map(record => record.address);
  signal.throwIfAborted();

  const socket = await connectEgress(url, hosts, signal, { tls: url.protocol === 'https:' });
  try {
    return await new Promise<Response>((resolve, reject) => {
      const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, {
        method: 'GET',
        signal,
        headers: {
          accept: '*/*',
          // The caller verifies bytes and integrity; let the server send the body unchanged.
          'accept-encoding': 'identity',
        },
        createConnection: () => socket,
      }, response => {
        try {
          const status = response.statusCode ?? 502;
          const empty = status === 204 || status === 205 || status === 304;
          if (empty) response.destroy();
          const headers = new Headers();
          for (const name of ['content-length', 'location'] as const) {
            const value = response.headers[name];
            if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
          }
          const body = empty ? null : Readable.toWeb(response);
          resolve(new Response(body, { status, headers }));
        } catch (error) {
          response.destroy();
          socket.destroy();
          reject(error);
        }
      });
      request.on('error', error => {
        socket.destroy();
        reject(error);
      });
      request.end();
    });
  } catch (error) {
    socket.destroy();
    throw error;
  }
}
