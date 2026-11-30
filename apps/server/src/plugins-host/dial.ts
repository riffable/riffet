import { once } from 'node:events';
import { createConnection, isIP, type Socket } from 'node:net';
import { connect as connectTls } from 'node:tls';
import { PLUGIN_EGRESS_BUDGET as budget } from '@riffet/contracts';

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
