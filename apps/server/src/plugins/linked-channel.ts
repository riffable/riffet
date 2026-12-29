import WebSocket from 'ws';
import type { PluginChannelSocket } from '@riffet/plugin-api';
import { LINK_BUDGET, PLUGIN_CHANNEL_ROUTE } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import type { LinkService } from '../links/service.js';
import type { Store } from '../store.js';

/** One conversation's grant, checked on open and on each message. Never replay a write after disconnect. */
export async function openLinkedChannel(links: LinkService, store: Store, serverId: string, channel: string,
  sessionId: string, receiver: PluginChannelSocket, signal: AbortSignal): Promise<PluginChannelSocket> {
  const allowed = () => {
    try {
      const session = store.getSession(sessionId);
      return !session.archivedAt && session.toolGroups?.includes(`server:${serverId}`);
    } catch { return false; }
  };
  if (!allowed() || !/^[a-z0-9.-]+\/[a-z0-9-]+$/.test(channel)) throw new AppError('LINK_NOT_ALLOWED', 'Channel not granted to this session', 403);
  signal.throwIfAborted();
  const [id, name] = channel.split('/');
  const path = `${PLUGIN_CHANNEL_ROUTE(id!, name!)}?peerSession=${encodeURIComponent(sessionId)}`;
  const socket = new WebSocket(`ws://riffet.link${path}`, {
    createConnection: () => links.open(serverId) as never, handshakeTimeout: LINK_BUDGET.handshakeMs, maxPayload: LINK_BUDGET.relayMessageBytes,
  });
  const abort = () => socket.terminate();
  signal.addEventListener('abort', abort, { once: true });
  return new Promise((resolve, reject) => {
    socket.on('error', abort);
    socket.once('close', code => {
      signal.removeEventListener('abort', abort);
      reject(new AppError('LINK_FAILED', 'Linked channel unavailable', 409));
      receiver.close(code);
    });
    socket.on('message', (raw, binary) => {
      if (signal.aborted || !allowed() || receiver.bufferedAmount > LINK_BUDGET.relayBufferBytes) return abort();
      const buffer = Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw as ArrayBuffer);
      try { receiver.send(binary ? buffer : buffer.toString('utf8')); } catch { abort(); }
    });
    socket.once('open', () => resolve({
      get bufferedAmount() { return socket.bufferedAmount; },
      close: () => socket.close(),
      send(data) {
        if (signal.aborted || !allowed() || socket.bufferedAmount > LINK_BUDGET.relayBufferBytes) return abort();
        if (socket.readyState === WebSocket.OPEN) socket.send(data);
      },
    }));
  });
}
