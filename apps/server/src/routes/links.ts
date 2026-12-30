import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Readable } from 'node:stream';
import {
  LINK_BUDGET,
  type LinkGateControlRequest,
  type LinkGateMode,
  type LinkInboundLevel,
  type LinkInviteRequest,
  type LinkJoinRequest,
  type LinkSelfUpdateRequest,
  type LinkTransportId,
  type LinkUpdateRequest,
  type RemoteExecRequest,
  type RemoteJobInputRequest,
  type RemoteJobStartRequest,
  type RemoteJobWaitRequest,
  type RemoteLogReadMode,
  type RemoteLogStream,
  type RemoteStopSignal,
  type RemoteSyncPlanRequest,
} from '../../../../packages/contracts/src/index.js';
import { localRequest, type Auth } from '../auth.js';
import { registerBrowserLinkRoutes } from './link-browser-pair.js';
import { AppError } from '../errors.js';
import { forwardHttp, forwardWebSocket, peerPath } from '../links/forward.js';
import { isValidGateMode, validateGateConfig } from '../links/gate-runtime.js';
import { attachRemoteShell, runRemoteExec } from '../links/remote-exec.js';
import { openRemoteFileDownload, receiveRemoteFileUpload, type TransferEncoding } from '../links/remote-files.js';
import type { RemoteInfoService } from '../links/remote-info.js';
import type { RemoteJobLogQuery, RemoteJobManager, RemoteJobOwner } from '../links/remote-jobs.js';
import { applySyncArchive, computeManifestHashes, deleteSyncPaths, packSyncArchive, planRemoteSync, scanSyncManifest } from '../links/remote-sync.js';
import type { LinkService } from '../links/service.js';
import { linkOfRequest } from '../links/socket.js';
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

export function registerLinkRoutes(app: FastifyInstance, deps: { links: LinkService; auth: Auth; deviceName: (id: string) => string | undefined; secure: (request: FastifyRequest) => boolean; recordSecurity: RouteDeps['recordSecurity']; remoteJobs: RemoteJobManager; remoteInfo: RemoteInfoService }) {
  const { links, auth, remoteJobs, remoteInfo } = deps;

  /**
   * Ownership identity for a remote-job call: the link the request arrived on (`local` for the
   * server's own clients) plus the entry-side origin tag the MCP layer sends (`session:<id8>`).
   */
  const jobOwnerOf = (request: FastifyRequest): RemoteJobOwner => {
    const rawOrigin = request.headers['x-riffet-link-origin'];
    const origin = typeof rawOrigin === 'string' ? rawOrigin.trim() : '';
    return { linkId: linkOfRequest(request.raw) ?? 'local', ...(origin ? { origin } : {}) };
  };

  /**
   * One abort controller for a bounded wait or stream; fires only on premature client disconnect
   * (never on normal request-body EOF in Node 18+) or link revocation.
   */
  const waitControllerFor = (request: FastifyRequest, reply: FastifyReply): { controller: AbortController; close: () => void } => {
    const controller = new AbortController();
    const abort = () => controller.abort();
    const onReplyClose = () => { if (!reply.raw.writableEnded) abort(); };
    request.raw.once('aborted', abort);
    reply.raw.once('close', onReplyClose);
    const unwatch = auth.onRevoke(request, abort);
    return {
      controller,
      close: () => {
        request.raw.off('aborted', abort);
        reply.raw.off('close', onReplyClose);
        unwatch();
      },
    };
  };

  /** Audit detail names only the command/argv, never env values or stdin. */
  const commandAuditDetail = (body: unknown): string => {
    const input = (body ?? {}) as Partial<RemoteJobStartRequest>;
    const command = typeof input.command === 'string' ? input.command : Array.isArray(input.argv)
      ? input.argv.filter((arg): arg is string => typeof arg === 'string').join(' ')
      : '';
    return command.slice(0, 200);
  };

  const LOG_STREAMS = ['merged', 'stdout', 'stderr'] as const satisfies readonly RemoteLogStream[];
  const LOG_MODES = ['offset', 'tail', 'grep'] as const satisfies readonly RemoteLogReadMode[];
  const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGKILL'] as const satisfies readonly RemoteStopSignal[];

  const enumQuery = <T extends string>(value: unknown, allowed: readonly T[], name: string): T | undefined => {
    if (value === undefined || value === '') return undefined;
    if (typeof value !== 'string' || !allowed.includes(value as T)) {
      throw new AppError('INVALID_INPUT', `${name} must be one of ${allowed.join(', ')}`, 400);
    }
    return value as T;
  };
  const intQuery = (value: unknown, name: string): number | undefined => {
    if (value === undefined || value === '') return undefined;
    if (typeof value !== 'string' || !/^-?\d+$/.test(value.trim())) throw new AppError('INVALID_INPUT', `${name} must be an integer`, 400);
    return Number(value);
  };
  const boolQuery = (value: unknown): boolean | undefined => {
    if (value === undefined || value === '') return undefined;
    if (value === 'true' || value === '1') return true;
    if (value === 'false' || value === '0') return false;
    throw new AppError('INVALID_INPUT', 'stripAnsi must be true or false', 400);
  };

  registerBrowserLinkRoutes(app, { links, auth, secure: deps.secure, recordSecurity: deps.recordSecurity });

  app.post<{ Params: { serverId: string } }>('/api/links/:serverId/web-login', async request => {
    if (!localRequest(request) || auth.authenticate(request, true).kind !== 'cookie') {
      throw new AppError('LOCAL_ACCESS_ONLY', 'Open the link from a browser on this machine', 403);
    }
    return links.webLoginCode(request.params.serverId);
  });

  app.get('/api/servers', async request => ({ servers: links.servers(!!auth.authenticate(request).webPeer) }));
  app.get('/api/links', async () => ({ links: links.list(), self: links.selfInfo() }));
  app.get('/api/links/gate', async () => links.gateStatus());
  app.post<{ Body: Partial<LinkGateControlRequest> }>('/api/links/gate', async request => {
    const body = request.body ?? {};
    if (body.action === 'stop') return links.stopGate();
    if (body.action !== 'start') throw new AppError('INVALID_INPUT', 'action must be start or stop', 400);
    const mode = body.mode ?? 'udp';
    if (mode !== 'udp' && mode !== 'stealth') throw new AppError('INVALID_INPUT', 'mode must be udp or stealth', 400);
    if (typeof body.listenAddr !== 'string' || !body.listenAddr.trim()) throw new AppError('INVALID_INPUT', 'listenAddr must be host:port', 400);
    if (body.fallbackAddr !== undefined && typeof body.fallbackAddr !== 'string') throw new AppError('INVALID_INPUT', 'fallbackAddr must be host:port', 400);
    return links.startGate({
      mode,
      listenAddr: body.listenAddr.trim(),
      ...(body.fallbackAddr?.trim() ? { fallbackAddr: body.fallbackAddr.trim() } : {}),
    });
  });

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

  const INBOUND_LEVELS = ['off', 'read', 'chat', 'full'] as const satisfies readonly LinkInboundLevel[];
  const parseInboundLevel = (value: unknown): LinkInboundLevel | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || !(INBOUND_LEVELS as readonly string[]).includes(value)) {
      throw new AppError('INVALID_INPUT', 'inboundLevel must be one of off, read, chat, full', 400);
    }
    return value as LinkInboundLevel;
  };

  app.post<{ Body: Partial<LinkInviteRequest> }>('/api/links/invites', async request => {
    requireSecure(request);
    const body = request.body ?? {};
    const inboundLevel = parseInboundLevel(body.inboundLevel);
    if (typeof body.inbound !== 'boolean' && inboundLevel === undefined) throw new AppError('INVALID_INPUT', 'inbound must be true or false', 400);
    if (body.url !== undefined && typeof body.url !== 'string') throw new AppError('INVALID_INPUT', 'url must be a string', 400);
    if (body.gateEndpoint !== undefined && typeof body.gateEndpoint !== 'string') throw new AppError('INVALID_INPUT', 'gateEndpoint must be a string', 400);
    if (body.gateMode !== undefined && !isValidGateMode(body.gateMode)) throw new AppError('INVALID_INPUT', 'gateMode must be udp, stealth, or relay', 400);
    const inbound = inboundLevel !== undefined ? inboundLevel !== 'off' : Boolean(body.inbound);
    return links.createInvite({
      inbound,
      ...(inboundLevel ? { inboundLevel } : {}),
      ...(body.url ? { url: body.url } : {}),
      ...(body.gateEndpoint ? { gateEndpoint: body.gateEndpoint } : {}),
      ...(body.gateMode ? { gateMode: body.gateMode as LinkGateMode } : {}),
    });
  });

  app.post<{ Body: Partial<LinkJoinRequest> }>('/api/links/join', async request => {
    requireSecure(request);
    const body = request.body ?? {};
    if (typeof body.link !== 'string' || !body.link.trim()) throw new AppError('INVALID_INPUT', 'link must be a link string', 400);
    const inboundLevel = parseInboundLevel(body.inboundLevel);
    if (typeof body.inbound !== 'boolean' && inboundLevel === undefined) throw new AppError('INVALID_INPUT', 'inbound must be true or false', 400);
    const transport = body.transport;
    if (transport !== undefined && !(['direct', 'ssh', 'gate'] as LinkTransportId[]).includes(transport)) {
      throw new AppError('INVALID_INPUT', 'transport must be direct, ssh, or gate', 400);
    }
    const gate = body.gate !== undefined ? validateGateConfig(body.gate) : undefined;
    const optional = (value: unknown, name: string) => {
      if (value === undefined) return undefined;
      if (typeof value !== 'string' || value.length > 500) throw new AppError('INVALID_INPUT', `${name} must be a string`, 400);
      return value;
    };
    const sshHost = optional(body.sshHost, 'sshHost'), remoteCommand = optional(body.remoteCommand, 'remoteCommand');
    if (sshHost !== undefined && (sshHost.startsWith('-') || /\s/.test(sshHost.trim()))) throw new AppError('INVALID_INPUT', 'sshHost must be one SSH destination', 400);
    const inbound = inboundLevel !== undefined ? inboundLevel !== 'off' : Boolean(body.inbound);
    const link = await links.join({
      link: body.link, inbound, ...(inboundLevel ? { inboundLevel } : {}),
      ...(transport !== undefined ? { transport } : {}),
      ...(gate ? { gate } : {}),
      ...(sshHost ? { sshHost } : {}), ...(remoteCommand ? { remoteCommand } : {}),
    });
    deps.recordSecurity(request, 'link-added', { subject: link.name, subjectId: link.serverId, detail: link.inboundLevel ?? (link.inbound ? 'inbound' : 'no-inbound') });
    return { link };
  });

  app.patch<{ Params: { serverId: string }; Body: Partial<LinkUpdateRequest> }>('/api/links/:serverId', async request => {
    const body = request.body ?? {};
    if (body.webLogin !== undefined && typeof body.webLogin !== 'boolean') throw new AppError('INVALID_INPUT', 'webLogin must be true or false', 400);
    if (body.inbound !== undefined && typeof body.inbound !== 'boolean') throw new AppError('INVALID_INPUT', 'inbound must be true or false', 400);
    const inboundLevel = parseInboundLevel(body.inboundLevel);
    if (body.name !== undefined && typeof body.name !== 'string') throw new AppError('INVALID_INPUT', 'name must be a string', 400);
    if (body.alias !== undefined && typeof body.alias !== 'string') throw new AppError('INVALID_INPUT', 'alias must be a string', 400);
    if (body.note !== undefined && typeof body.note !== 'string') throw new AppError('INVALID_INPUT', 'note must be a string', 400);
    const change: LinkUpdateRequest = {
      ...(body.webLogin !== undefined ? { webLogin: body.webLogin } : {}),
      ...(body.inbound !== undefined ? { inbound: body.inbound } : {}),
      ...(inboundLevel !== undefined ? { inboundLevel } : {}),
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.alias !== undefined ? { alias: body.alias } : {}),
      ...(body.note !== undefined ? { note: body.note } : {}),
    };
    const before = links.list().find(link => link.serverId === request.params.serverId);
    const link = links.update(request.params.serverId, change);
    if (before && before.webLogin !== link.webLogin) deps.recordSecurity(request, 'link-web-login-changed', { subject: link.name, subjectId: link.serverId, detail: link.webLogin ? 'enabled' : 'disabled' });
    if (before && (before.inbound !== link.inbound || before.inboundLevel !== link.inboundLevel)) {
      deps.recordSecurity(request, 'link-inbound-changed', { subject: link.name, subjectId: link.serverId, detail: link.inboundLevel ?? (link.inbound ? 'inbound' : 'no-inbound') });
    }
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

  // Remote Execution 2.0: managed jobs, log reads and the SSE completion stream (docs/REMOTE-EXEC.md §4).
  app.get<{ Querystring: { refresh?: string } }>('/api/remote/info', async request => {
    const refresh = request.query.refresh === '1' || request.query.refresh === 'true';
    return remoteInfo.getInfo({ refresh, activeJobs: remoteJobs.activeCount() });
  });

  app.post('/api/remote/jobs', async (request, reply) => {
    const owner = jobOwnerOf(request);
    deps.recordSecurity(request, 'remote-exec', { detail: commandAuditDetail(request.body) });
    const wait = waitControllerFor(request, reply);
    try {
      return await remoteJobs.start(owner, (request.body ?? {}) as Partial<RemoteJobStartRequest>, wait.controller.signal);
    } finally {
      wait.close();
    }
  });

  app.get('/api/remote/jobs', async request => remoteJobs.list(jobOwnerOf(request)));

  app.post<{ Params: { jobId: string } }>('/api/remote/jobs/:jobId/wait', async (request, reply) => {
    const owner = jobOwnerOf(request);
    const wait = waitControllerFor(request, reply);
    try {
      return await remoteJobs.wait(owner, request.params.jobId, (request.body ?? {}) as Partial<RemoteJobWaitRequest>, wait.controller.signal);
    } finally {
      wait.close();
    }
  });

  app.get<{ Params: { jobId: string }; Querystring: Record<string, string | undefined> }>('/api/remote/jobs/:jobId/log', async request => {
    const query = request.query;
    const stream = enumQuery(query.stream, LOG_STREAMS, 'stream');
    const mode = enumQuery(query.mode, LOG_MODES, 'mode');
    const offset = intQuery(query.offset, 'offset');
    const limit = intQuery(query.limit, 'limit');
    const tailLines = intQuery(query.tailLines, 'tailLines');
    const contextLines = intQuery(query.contextLines, 'contextLines');
    const maxMatches = intQuery(query.maxMatches, 'maxMatches');
    const stripAnsi = boolQuery(query.stripAnsi);
    const logQuery: RemoteJobLogQuery = {
      ...(stream ? { stream } : {}),
      ...(mode ? { mode } : {}),
      ...(offset !== undefined ? { offset } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(tailLines !== undefined ? { tailLines } : {}),
      ...(typeof query.pattern === 'string' && query.pattern ? { pattern: query.pattern } : {}),
      ...(contextLines !== undefined ? { contextLines } : {}),
      ...(maxMatches !== undefined ? { maxMatches } : {}),
      ...(stripAnsi !== undefined ? { stripAnsi } : {}),
    };
    return remoteJobs.readLog(jobOwnerOf(request), request.params.jobId, logQuery);
  });

  app.post<{ Params: { jobId: string } }>('/api/remote/jobs/:jobId/stop', async request => {
    const owner = jobOwnerOf(request);
    const jobId = request.params.jobId;
    deps.recordSecurity(request, 'remote-exec', { detail: `stop ${jobId}` });
    const body = (request.body ?? {}) as { signal?: unknown };
    const signal = enumQuery(body.signal, STOP_SIGNALS, 'signal');
    return remoteJobs.stop(owner, jobId, signal ? { signal } : {});
  });

  // Interactive PTY keystrokes / resize / EOF. `data` may contain secrets, so the audit detail is the
  // job id only and never the payload.
  app.post<{ Params: { jobId: string }; Body: Partial<RemoteJobInputRequest> }>('/api/remote/jobs/:jobId/input', async request => {
    const owner = jobOwnerOf(request);
    const jobId = request.params.jobId;
    deps.recordSecurity(request, 'remote-exec', { detail: `input ${jobId}` });
    return remoteJobs.sendInput(owner, jobId, (request.body ?? {}) as Partial<RemoteJobInputRequest>);
  });

  app.get<{ Params: { jobId: string } }>('/api/remote/jobs/:jobId/events', async (request, reply) => {
    const owner = jobOwnerOf(request);
    const jobId = request.params.jobId;
    const res = reply.raw;
    let cleaned = false;
    let heartbeat: NodeJS.Timeout | undefined;
    let unwatch: (() => void) | undefined;
    let unsubscribe: (() => void) | undefined;

    function cleanup(endResponse = false) {
      if (cleaned) return;
      cleaned = true;
      if (heartbeat) { clearInterval(heartbeat); heartbeat = undefined; }
      unsubscribe?.();
      res.off('close', onDisconnect);
      unwatch?.();
      if (endResponse && !res.writableEnded) {
        try { res.end(); } catch { /* already closed */ }
      }
    }

    const onDisconnect = () => cleanup(false);
    const onRevoke = () => cleanup(true);

    function writeSse(event: string, data: Record<string, unknown>) {
      if (res.writableEnded || res.destroyed) return;
      try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch { cleanup(false); }
    }

    // Subscribe before hijacking: a missing/foreign job throws REMOTE_JOB_NOT_FOUND here, so Fastify
    // answers the normal JSON error status instead of an SSE response that already claimed 200.
    unsubscribe = remoteJobs.subscribeEvents(owner, jobId, event => {
      if (event.type === 'progress') writeSse('progress', event.data);
      else {
        writeSse('exit', event.data);
        cleanup(true);
      }
    });

    reply.hijack();
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write(': connected\n\n');

    heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(': ping\n\n');
    }, LINK_BUDGET.pingMs);
    heartbeat.unref();

    res.once('close', onDisconnect);
    unwatch = auth.onRevoke(request, onRevoke);
  });

  // Remote Execution 2.0 (M2): streaming file transfer & 2-RTT directory delta sync over the link tunnel.
  const ENCODINGS = ['zstd', 'gzip', 'identity'] as const satisfies readonly TransferEncoding[];

  app.get<{ Querystring: { path?: string; encoding?: string } }>('/api/remote/files', async (request, reply) => {
    const filePath = request.query.path ?? '';
    const encoding = enumQuery(request.query.encoding, ENCODINGS, 'encoding');
    deps.recordSecurity(request, 'remote-exec', { detail: `file-pull ${filePath.slice(0, 180)}` });
    const dl = await openRemoteFileDownload(filePath, { ...(encoding ? { encoding } : {}) });
    const abort = () => { try { dl.stream.destroy(); } catch { /* noop */ } };
    const onReplyClose = () => { if (!reply.raw.writableEnded) abort(); };
    reply.raw.once('close', onReplyClose);
    const unwatch = auth.onRevoke(request, abort);
    dl.stream.once('close', () => { reply.raw.off('close', onReplyClose); unwatch(); });
    reply.header('content-type', 'application/octet-stream');
    reply.header('x-riffet-sha256', dl.sha256);
    reply.header('x-riffet-size', String(dl.size));
    reply.header('x-riffet-mode', String(dl.mode));
    reply.header('x-riffet-encoding', dl.encoding);
    return reply.send(dl.stream);
  });

  app.post<{ Body: { remoteDir?: string; exclude?: string[]; useGitignore?: boolean } }>('/api/remote/sync/manifest', async (request, reply) => {
    const body = request.body ?? {};
    const remoteDir = typeof body.remoteDir === 'string' ? body.remoteDir : '';
    const exclude = Array.isArray(body.exclude) ? body.exclude.filter((v): v is string => typeof v === 'string') : undefined;
    const wait = waitControllerFor(request, reply);
    try {
      const scan = await scanSyncManifest(remoteDir, {
        ...(exclude ? { exclude } : {}),
        useGitignore: body.useGitignore === true,
        signal: wait.controller.signal,
      });
      return { entries: scan.entries, ...(scan.skippedSymlinks.length ? { skippedSymlinks: scan.skippedSymlinks } : {}) };
    } finally {
      wait.close();
    }
  });

  app.post<{ Body: Partial<RemoteSyncPlanRequest> }>('/api/remote/sync/plan', async request => {
    const body = request.body ?? {};
    if (typeof body.remoteDir !== 'string' || !Array.isArray(body.entries)) {
      throw new AppError('INVALID_INPUT', 'remoteDir and entries are required', 400);
    }
    return planRemoteSync(body as RemoteSyncPlanRequest);
  });

  app.post<{ Body: { remoteDir?: string; paths?: string[] } }>('/api/remote/sync/hashes', async request => {
    const body = request.body ?? {};
    if (typeof body.remoteDir !== 'string' || !Array.isArray(body.paths)) {
      throw new AppError('INVALID_INPUT', 'remoteDir and paths are required', 400);
    }
    const hashes = await computeManifestHashes(body.remoteDir, body.paths.filter((v): v is string => typeof v === 'string'));
    return { hashes };
  });

  app.post<{ Body: { remoteDir?: string; paths?: string[]; encoding?: string } }>('/api/remote/sync/pack', async (request, reply) => {
    const body = request.body ?? {};
    if (typeof body.remoteDir !== 'string' || !Array.isArray(body.paths)) {
      throw new AppError('INVALID_INPUT', 'remoteDir and paths are required', 400);
    }
    const encoding = enumQuery(body.encoding, ENCODINGS, 'encoding');
    deps.recordSecurity(request, 'remote-exec', { detail: `sync-pack ${body.remoteDir.slice(0, 180)}` });
    const wait = waitControllerFor(request, reply);
    const packed = packSyncArchive(body.remoteDir, body.paths.filter((v): v is string => typeof v === 'string'), {
      ...(encoding ? { encoding } : {}),
      signal: wait.controller.signal,
    });
    packed.stream.once('close', () => wait.close());
    packed.stats.catch(() => undefined);
    reply.header('content-type', 'application/x-tar');
    reply.header('x-riffet-encoding', packed.encoding);
    return reply.send(packed.stream);
  });

  app.post<{ Body: { remoteDir?: string; paths?: string[] } }>('/api/remote/sync/delete', async request => {
    const body = request.body ?? {};
    if (typeof body.remoteDir !== 'string' || !Array.isArray(body.paths)) {
      throw new AppError('INVALID_INPUT', 'remoteDir and paths are required', 400);
    }
    deps.recordSecurity(request, 'remote-exec', { detail: `sync-delete ${body.remoteDir.slice(0, 180)}` });
    return deleteSyncPaths(body.remoteDir, body.paths.filter((v): v is string => typeof v === 'string'));
  });

  // Raw binary stream upload scope for `/api/remote/files` (PUT) and `/api/remote/sync/apply` (POST).
  void app.register(async scope => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', (_request, payload, done) => done(null, payload));

    scope.put<{ Querystring: { path?: string; overwrite?: string; mode?: string; encoding?: string; sha256?: string } }>('/api/remote/files', async (request, reply) => {
      const filePath = request.query.path ?? '';
      const encoding = enumQuery(request.query.encoding, ENCODINGS, 'encoding');
      const overwrite = request.query.overwrite === 'false' || request.query.overwrite === '0' ? false : true;
      const mode = intQuery(request.query.mode, 'mode');
      const expectedSha256 = typeof request.query.sha256 === 'string' && request.query.sha256 ? request.query.sha256 : undefined;
      deps.recordSecurity(request, 'remote-exec', { detail: `file-push ${filePath.slice(0, 180)}` });
      const wait = waitControllerFor(request, reply);
      try {
        return await receiveRemoteFileUpload(filePath, request.body as Readable, {
          overwrite,
          ...(mode !== undefined ? { mode } : {}),
          ...(expectedSha256 ? { expectedSha256 } : {}),
          ...(encoding ? { encoding } : {}),
          signal: wait.controller.signal,
        });
      } finally {
        wait.close();
      }
    });

    scope.post<{ Querystring: { remoteDir?: string; encoding?: string } }>('/api/remote/sync/apply', async (request, reply) => {
      const remoteDir = request.query.remoteDir ?? '';
      const encoding = enumQuery(request.query.encoding, ENCODINGS, 'encoding');
      deps.recordSecurity(request, 'remote-exec', { detail: `sync-apply ${remoteDir.slice(0, 180)}` });
      const wait = waitControllerFor(request, reply);
      try {
        return await applySyncArchive(remoteDir, request.body as Readable, {
          ...(encoding ? { encoding } : {}),
          signal: wait.controller.signal,
        });
      } finally {
        wait.close();
      }
    });
  });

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
