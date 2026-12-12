import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Readable } from 'node:stream';
import type { LinkInviteRequest, LinkJoinRequest, LinkSelfUpdateRequest, LinkTransportId, LinkUpdateRequest, RemoteExecRequest } from '../../../../packages/contracts/src/index.js';
import type { Auth } from '../auth.js';
import { AppError } from '../errors.js';
import { forwardHttp, forwardWebSocket, peerPath } from '../links/forward.js';
import { attachRemoteShell, runRemoteExec } from '../links/remote-exec.js';
import type { LinkService } from '../links/service.js';
import { guardWebSocket } from '../safe-boundary.js';
import { muxExecutable } from '../terminal/mux-bin.js';
import type { RouteDeps } from './deps.js';

/**
 * Server links (docs/SERVER-LINKS.md): managing links, the tunnel endpoint other servers dial, and forwarding
 * `/api/servers/<serverId>/…` to a linked server. Every route here is denied to requests that themselves came through
 * a link (`links/policy.ts`), so a peer can neither manage this server's links nor relay onward.
 */
export const LINK_TUNNEL_ROUTE = '/api/links/tunnel';
/** Forwards to a linked server (docs/SERVER-LINKS.md §4); judged by the route it reaches there (`app.ts`). */
export const SERVER_FORWARD_ROUTE = '/api/servers/:serverId/*';

export function registerLinkRoutes(app: FastifyInstance, deps: { links: LinkService; auth: Auth; deviceName: (id: string) => string | undefined; secure: (request: FastifyRequest) => boolean; recordSecurity: RouteDeps['recordSecurity'] }) {
  const { links, auth } = deps;

  app.get('/api/servers', async () => ({ servers: links.servers() }));
  app.get('/api/links', async () => ({ links: links.list(), self: links.selfInfo() }));

  app.patch<{ Body: Partial<LinkSelfUpdateRequest> }>('/api/links/self', async request => {
    const name = request.body?.name;
    if (typeof name !== 'string') throw new AppError('INVALID_INPUT', 'name must be a string', 400);
    return { self: links.setSelfName(name) };
  });

  // A link string carries the secret that admits a server; on an unencrypted connection anyone on the path could use
  // it first (docs/TRANSPORT-SECURITY.md §5). The CLI and this machine's own page reach the server over loopback.
  const requireSecure = (request: FastifyRequest) => {
    if (!deps.secure(request)) throw new AppError('LINK_INSECURE_TRANSPORT', 'Link strings are only made and used over an encrypted connection', 403);
  };

  app.post<{ Body: Partial<LinkInviteRequest> }>('/api/links/invites', async request => {
    requireSecure(request);
    const body = request.body ?? {};
    if (typeof body.inbound !== 'boolean') throw new AppError('INVALID_INPUT', 'inbound must be true or false', 400);
    if (body.url !== undefined && typeof body.url !== 'string') throw new AppError('INVALID_INPUT', 'url must be a string', 400);
    return links.createInvite({ inbound: body.inbound, ...(body.url ? { url: body.url } : {}) });
  });

  app.post<{ Body: Partial<LinkJoinRequest> }>('/api/links/join', async request => {
    requireSecure(request);
    const body = request.body ?? {};
    if (typeof body.link !== 'string' || !body.link.trim()) throw new AppError('INVALID_INPUT', 'link must be a link string', 400);
    if (typeof body.inbound !== 'boolean') throw new AppError('INVALID_INPUT', 'inbound must be true or false', 400);
    const transport = body.transport ?? 'direct';
    if (!(['direct', 'ssh'] as LinkTransportId[]).includes(transport)) throw new AppError('INVALID_INPUT', 'transport must be direct or ssh', 400);
    const optional = (value: unknown, name: string) => {
      if (value === undefined) return undefined;
      if (typeof value !== 'string' || value.length > 500) throw new AppError('INVALID_INPUT', `${name} must be a string`, 400);
      return value;
    };
    const sshHost = optional(body.sshHost, 'sshHost'), remoteCommand = optional(body.remoteCommand, 'remoteCommand');
    if (sshHost !== undefined && (sshHost.startsWith('-') || /\s/.test(sshHost.trim()))) throw new AppError('INVALID_INPUT', 'sshHost must be one SSH destination', 400);
    const link = await links.join({ link: body.link, inbound: body.inbound, transport, ...(sshHost ? { sshHost } : {}), ...(remoteCommand ? { remoteCommand } : {}) });
    deps.recordSecurity(request, 'link-added', { subject: link.name, subjectId: link.serverId, detail: link.inbound ? 'inbound' : 'no-inbound' });
    return { link };
  });

  app.patch<{ Params: { serverId: string }; Body: Partial<LinkUpdateRequest> }>('/api/links/:serverId', async request => {
    const body = request.body ?? {};
    if (body.inbound !== undefined && typeof body.inbound !== 'boolean') throw new AppError('INVALID_INPUT', 'inbound must be true or false', 400);
    if (body.name !== undefined && typeof body.name !== 'string') throw new AppError('INVALID_INPUT', 'name must be a string', 400);
    if (body.alias !== undefined && typeof body.alias !== 'string') throw new AppError('INVALID_INPUT', 'alias must be a string', 400);
    if (body.note !== undefined && typeof body.note !== 'string') throw new AppError('INVALID_INPUT', 'note must be a string', 400);
    const change: LinkUpdateRequest = {
      ...(body.inbound !== undefined ? { inbound: body.inbound } : {}),
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.alias !== undefined ? { alias: body.alias } : {}),
      ...(body.note !== undefined ? { note: body.note } : {}),
    };
    const before = change.inbound === undefined ? undefined : links.list().find(link => link.serverId === request.params.serverId)?.inbound;
    const link = links.update(request.params.serverId, change);
    if (before !== undefined && before !== link.inbound) deps.recordSecurity(request, 'link-inbound-changed', { subject: link.name, subjectId: link.serverId, detail: link.inbound ? 'inbound' : 'no-inbound' });
    return { link };
  });

  app.delete<{ Params: { serverId: string } }>('/api/links/:serverId', async request => {
    const name = links.list().find(link => link.serverId === request.params.serverId)?.name;
    await links.remove(request.params.serverId);
    deps.recordSecurity(request, 'link-removed', { subjectId: request.params.serverId, ...(name ? { subject: name } : {}) });
    return { removed: true };
  });

  app.get<{ Params: { serverId: string } }>('/api/links/:serverId/audit', async request => ({ entries: links.audit(request.params.serverId) }));

  // Controlled remote execution & interactive PTY shell (reachable through `/api/servers/:serverId/remote/*`).
  app.post<{ Body: Partial<RemoteExecRequest> }>('/api/remote/exec', async request => {
    const controller = new AbortController();
    const abort = () => controller.abort();
    request.raw.once('close', abort);
    const unwatch = auth.onRevoke(request, abort);
    const command = (request.body as { command?: unknown } | undefined)?.command;
    deps.recordSecurity(request, 'remote-exec', { detail: typeof command === 'string' ? command : '' });
    try {
      return await runRemoteExec(request.body ?? {}, controller.signal);
    } finally {
      request.raw.off('close', abort);
      unwatch();
    }
  });

  app.get<{ Querystring: { cwd?: string; cols?: string; rows?: string } }>('/api/remote/shell', { websocket: true }, guardWebSocket('remote-shell-ws', (socket, request) => {
    const cols = request.query.cols ? Number(request.query.cols) : undefined;
    const rows = request.query.rows ? Number(request.query.rows) : undefined;
    deps.recordSecurity(request, 'remote-exec', { detail: 'shell' });
    attachRemoteShell(socket, {
      ...(typeof request.query.cwd === 'string' && request.query.cwd ? { cwd: request.query.cwd } : {}),
      ...(cols && Number.isFinite(cols) ? { cols } : {}),
      ...(rows && Number.isFinite(rows) ? { rows } : {}),
    }, (cb) => auth.onRevoke(request, cb), muxExecutable());
  }));

  // Public: the TLS certificate inside the tunnel is the credential (`app.ts` lists the route in PUBLIC_API).
  app.get<{ Querystring: { role?: string; join?: string } }>(LINK_TUNNEL_ROUTE, { websocket: true }, guardWebSocket('link-tunnel-ws', (socket, request) => {
    return links.accept(socket, { role: request.query.role, join: request.query.join });
  }));

  const origin = (request: FastifyRequest) => {
    try {
      const context = auth.authenticate(request);
      return context.deviceId ? deps.deviceName(context.deviceId) ?? context.deviceId : 'browser';
    } catch { return undefined; }
  };
  const target = (request: FastifyRequest<{ Params: { serverId: string } }>) => {
    const path = peerPath(request.raw.url ?? '', request.params.serverId);
    if (!path) throw new AppError('INVALID_PATH', 'Not a path on a linked server', 400);
    return path;
  };

  // The body is relayed as it arrives rather than parsed, so this scope takes every content type as a raw stream.
  void app.register(async scope => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', (_request, payload, done) => done(null, payload));
    const url = SERVER_FORWARD_ROUTE;
    scope.route<{ Params: { serverId: string } }>({
      method: ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'], url,
      handler: (request, reply) => {
        const path = target(request);
        reply.hijack();
        forwardHttp(links, request.params.serverId, path, request.raw, request.body as Readable | undefined, reply.raw, origin(request));
      },
    });
    scope.route<{ Params: { serverId: string } }>({
      method: 'GET', url,
      handler: (request, reply) => {
        const path = target(request);
        reply.hijack();
        forwardHttp(links, request.params.serverId, path, request.raw, undefined, reply.raw, origin(request));
      },
      wsHandler: guardWebSocket('server-forward-ws', (socket, request) => {
        const path = peerPath(request.raw.url ?? '', (request.params as { serverId: string }).serverId);
        if (!path) { socket.close(1008, 'Not a path on a linked server'); return; }
        forwardWebSocket(links, (request.params as { serverId: string }).serverId, path, socket, request.raw, origin(request));
      }),
    });
  });
}
