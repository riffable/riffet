import type { Duplex } from 'node:stream';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type WebSocket from 'ws';
import {
  LINK_BUDGET,
  type RemoteShellCreateRequest,
  type RemoteShellListResult,
} from '../../../../packages/contracts/src/index.js';
import type { Auth } from '../auth.js';
import { AppError } from '../errors.js';
import type { RemoteShellOwner, RemoteShellSessionManager } from '../links/remote-shell-sessions.js';
import type { LinkService } from '../links/service.js';
import { linkOfRequest } from '../links/socket.js';
import { guardWebSocket } from '../safe-boundary.js';
import type { RouteDeps } from './deps.js';

const WS_BACKPRESSURE_HIGH_WATER = 1 * 1024 * 1024;
const WS_BACKPRESSURE_LOW_WATER = 256 * 1024;

type LinkServiceWithLoopbackReady = LinkService & {
  openLoopbackReady?: (serverId: string, port: number, signal?: AbortSignal) => Promise<Duplex>;
};

interface PreOpenedTunnel {
  tunnel: Duplex;
  detachAbort: () => void;
}

function safeWsCloseReason(error: unknown): string {
  const candidate = error instanceof AppError ? error.code : 'LINK_LOOPBACK_FAILED';
  return /^[\x20-\x7e]{1,120}$/.test(candidate) ? candidate : 'LINK_LOOPBACK_FAILED';
}

function closeSocketSafely(socket: WebSocket, code = 1000, reason?: string): void {
  if (socket.readyState !== 1) return;
  try {
    if (reason !== undefined) socket.close(code, reason);
    else socket.close(code);
  } catch {
    try { socket.terminate(); } catch { /* already closed */ }
  }
}

function parsePositiveInt(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) return undefined;
  const n = Number(raw.trim());
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

function rawDataToBuffer(data: WebSocket.RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

/**
 * Registers `riffet ssh 2.0` routes:
 * - Target-side persistent `riffet-mux` shell lifecycle & WebSocket attach (`/api/remote/shells*`,
 *   reachable across links via `/api/servers/:serverId/remote/shells*`).
 * - Entry-side authenticated WebSocket-to-loopback TCP bridge (`GET /api/links/:serverId/loopback`),
 *   placed under `/api/links/*` so it never conflicts with `/api/servers/:serverId/*` and is
 *   automatically denied over links by `links/policy.ts` (preventing relay chaining).
 */
export function registerRemoteSshRoutes(
  app: FastifyInstance,
  deps: {
    links: LinkService;
    auth: Auth;
    remoteShells: RemoteShellSessionManager;
    recordSecurity: RouteDeps['recordSecurity'];
  },
): void {
  const { links, auth, remoteShells } = deps;

  const shellOwnerOf = (request: FastifyRequest): RemoteShellOwner => {
    const rawOrigin = request.headers['x-riffet-link-origin'];
    const origin = typeof rawOrigin === 'string' ? rawOrigin.trim() : '';
    return { linkId: linkOfRequest(request.raw) ?? 'local', ...(origin ? { origin } : {}) };
  };

  app.post<{ Body: Partial<RemoteShellCreateRequest> }>('/api/remote/shells', async request => {
    const body = (request.body ?? {}) as Partial<RemoteShellCreateRequest>;
    if (body.cwd !== undefined && typeof body.cwd !== 'string') {
      throw new AppError('INVALID_INPUT', 'cwd must be a string', 400);
    }
    if (body.shell !== undefined && typeof body.shell !== 'string') {
      throw new AppError('INVALID_INPUT', 'shell must be a string', 400);
    }
    if (body.label !== undefined && typeof body.label !== 'string') {
      throw new AppError('INVALID_INPUT', 'label must be a string', 400);
    }
    if (body.cols !== undefined && (typeof body.cols !== 'number' || !Number.isFinite(body.cols))) {
      throw new AppError('INVALID_INPUT', 'cols must be a number', 400);
    }
    if (body.rows !== undefined && (typeof body.rows !== 'number' || !Number.isFinite(body.rows))) {
      throw new AppError('INVALID_INPUT', 'rows must be a number', 400);
    }
    deps.recordSecurity(request, 'remote-exec', { detail: 'shell-create' });
    return remoteShells.create(shellOwnerOf(request), body);
  });

  app.get('/api/remote/shells', async (request): Promise<RemoteShellListResult> => ({
    shells: remoteShells.list(shellOwnerOf(request)),
  }));

  app.delete<{ Params: { id: string } }>('/api/remote/shells/:id', async request => {
    const id = request.params.id;
    deps.recordSecurity(request, 'remote-exec', { detail: `shell-kill ${id}` });
    return remoteShells.kill(shellOwnerOf(request), id);
  });

  app.get<{ Params: { id: string }; Querystring: { cols?: string; rows?: string } }>(
    '/api/remote/shells/:id/ws',
    { websocket: true },
    guardWebSocket('remote-shell-mux-ws', (socket, request) => {
      const id = request.params.id;
      const cols = parsePositiveInt(request.query.cols);
      const rows = parsePositiveInt(request.query.rows);
      deps.recordSecurity(request, 'remote-exec', { detail: `shell-attach ${id}` });
      return remoteShells.attachSocket(
        shellOwnerOf(request),
        id,
        socket,
        cb => auth.onRevoke(request, cb),
        cols !== undefined && rows !== undefined ? { cols, rows } : undefined,
      );
    }),
  );

  const pendingLoopbackTunnels = new WeakMap<FastifyRequest['raw'], PreOpenedTunnel>();

  app.get<{ Params: { serverId: string }; Querystring: { port?: string } }>(
    '/api/links/:serverId/loopback',
    {
      websocket: true,
      preValidation: async request => {
        if (!request.ws) return;
        // Defense-in-depth alongside `/api/links` deny policy: never chain loopback tunnels over a link.
        if (linkOfRequest(request.raw)) {
          throw new AppError('LINK_FORBIDDEN', 'Loopback tunnels cannot be chained over a link', 403);
        }
        const port = parsePositiveInt(request.query.port);
        if (port === undefined || port < 1 || port > 65_535) return;

        const openReady = (links as LinkServiceWithLoopbackReady).openLoopbackReady;
        if (typeof openReady !== 'function') return;

        const rawSocket = request.raw.socket;
        const ac = new AbortController();
        const onSocketClose = () => ac.abort();
        rawSocket?.once('close', onSocketClose);
        let tunnel: Duplex;
        try {
          tunnel = await openReady.call(links, request.params.serverId, port, ac.signal);
        } finally {
          rawSocket?.off('close', onSocketClose);
        }
        // Keep a persistent sink so late stream resets never become uncaught exceptions.
        tunnel.on('error', () => undefined);
        if (ac.signal.aborted || rawSocket?.destroyed) {
          if (!tunnel.destroyed) tunnel.destroy();
          return;
        }
        const onEarlyDisconnect = () => {
          pendingLoopbackTunnels.delete(request.raw);
          if (!tunnel.destroyed) tunnel.destroy();
        };
        rawSocket?.once('close', onEarlyDisconnect);
        pendingLoopbackTunnels.set(request.raw, {
          tunnel,
          detachAbort: () => { rawSocket?.off('close', onEarlyDisconnect); },
        });
      },
    },
    guardWebSocket('link-loopback-ws', (socket, request) => {
      const preOpened = pendingLoopbackTunnels.get(request.raw);
      if (preOpened) {
        pendingLoopbackTunnels.delete(request.raw);
        preOpened.detachAbort();
      }

      // Defense-in-depth alongside `/api/links` deny policy: never chain loopback tunnels over a link.
      if (linkOfRequest(request.raw)) {
        if (preOpened && !preOpened.tunnel.destroyed) preOpened.tunnel.destroy();
        socket.close(1008, 'LINK_FORBIDDEN');
        return;
      }

      const port = parsePositiveInt(request.query.port);
      if (port === undefined || port < 1 || port > 65_535) {
        if (preOpened && !preOpened.tunnel.destroyed) preOpened.tunnel.destroy();
        socket.close(1008, 'port must be an integer between 1 and 65535');
        return;
      }

      const serverId = request.params.serverId;
      deps.recordSecurity(request, 'remote-exec', { subjectId: serverId, detail: `loopback:${port}` });

      const tunnel = preOpened?.tunnel ?? links.openLoopback(serverId, port);
      if (!preOpened) tunnel.on('error', () => undefined);
      if (tunnel.destroyed) {
        closeSocketSafely(socket, 1011, 'LINK_LOOPBACK_FAILED');
        return;
      }

      let closed = false;
      let tunnelPaused = false;
      let wsPaused = false;

      const cleanup = () => {
        if (closed) return;
        closed = true;
        unwatch();
        tunnel.off('data', onTunnelData);
        tunnel.off('end', onTunnelEnd);
        tunnel.off('error', onTunnelError);
        tunnel.off('close', cleanup);
        tunnel.off('drain', onTunnelDrain);
        socket.off('message', onWsMessage);
        socket.off('close', cleanup);
        socket.off('error', cleanup);
        if (!tunnel.destroyed) tunnel.destroy();
        closeSocketSafely(socket, 1000);
      };

      const unwatch = auth.onRevoke(request, () => {
        closeSocketSafely(socket, 4003, 'Session revoked');
        cleanup();
      });

      const onTunnelDrain = () => {
        if (closed || !wsPaused) return;
        wsPaused = false;
        socket.resume?.();
      };

      const onTunnelData = (chunk: Buffer) => {
        if (closed || socket.readyState !== 1) return;
        if (socket.bufferedAmount + chunk.length > LINK_BUDGET.relayBufferBytes) {
          closeSocketSafely(socket, 1013, 'Loopback buffer exceeded');
          cleanup();
          return;
        }
        socket.send(chunk, { binary: true }, () => {
          if (closed || !tunnelPaused) return;
          if (socket.bufferedAmount <= WS_BACKPRESSURE_LOW_WATER) {
            tunnelPaused = false;
            tunnel.resume();
          }
        });
        if (!tunnelPaused && socket.bufferedAmount >= WS_BACKPRESSURE_HIGH_WATER) {
          tunnelPaused = true;
          tunnel.pause();
        }
      };

      const onTunnelEnd = () => {
        if (closed) return;
        closeSocketSafely(socket, 1000);
        cleanup();
      };

      const onTunnelError = (error: Error) => {
        if (closed) return;
        const code = error instanceof AppError && error.statusCode < 500 ? 1008 : 1011;
        closeSocketSafely(socket, code, safeWsCloseReason(error));
        cleanup();
      };

      const onWsMessage = (raw: WebSocket.RawData) => {
        if (closed || tunnel.destroyed) return;
        const buf = rawDataToBuffer(raw);
        if (!buf.length) return;
        if (tunnel.writableLength + buf.length > LINK_BUDGET.relayBufferBytes) {
          closeSocketSafely(socket, 1013, 'Loopback write buffer exceeded');
          cleanup();
          return;
        }
        if (!tunnel.write(buf) && !wsPaused) {
          wsPaused = true;
          socket.pause?.();
        }
      };

      tunnel.on('data', onTunnelData);
      tunnel.on('drain', onTunnelDrain);
      tunnel.once('end', onTunnelEnd);
      tunnel.once('error', onTunnelError);
      tunnel.once('close', cleanup);

      socket.on('message', onWsMessage);
      socket.once('close', cleanup);
      socket.once('error', cleanup);
    }),
  );
}
