import http from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import http2 from 'node:http2';
import type { Socket } from 'node:net';
import type { Duplex, Readable } from 'node:stream';
import type { TLSSocket } from 'node:tls';
import WebSocket, { createWebSocketStream } from 'ws';
import type { LinkInboundLevel, ProtocolInfo, ServerPlatform } from '../../../../packages/contracts/src/index.js';
import { LINK_BUDGET } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import { guardCallback } from '../safe-boundary.js';
import { isLinkInboundLevel } from './store.js';
import { boundedWrites, plain } from './tunnel.js';

/**
 * What goes over a link's tunnel besides forwarded connections: the `/_link/*` control requests and their replies,
 * the `direct` transport, and one JSON request to the peer's HTTP server (`LinkService#requestJson`).
 */

export interface Hello { serverId: string; name: string; inbound: boolean; inboundLevel?: LinkInboundLevel; version: string; protocol: ProtocolInfo; platform?: ServerPlatform }

/** The CONNECT authority of a browser's relayed connection. A peer without `link-web-v1` would treat it as the link's own. */
export const WEB_AUTHORITY = 'riffet.web:80';

/** The CONNECT authority prefix for a peer loopback TCP tunnel (`riffet.loopback:<port>`). */
export const LOOPBACK_AUTHORITY_PREFIX = 'riffet.loopback:';

export function loopbackAuthority(port: number): string {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new AppError('INVALID_INPUT', 'port must be an integer between 1 and 65535', 400);
  }
  return `${LOOPBACK_AUTHORITY_PREFIX}${port}`;
}

export function parseLoopbackAuthority(authority: string | undefined): number | undefined {
  if (!authority || !authority.startsWith(LOOPBACK_AUTHORITY_PREFIX)) return undefined;
  const raw = authority.slice(LOOPBACK_AUTHORITY_PREFIX.length);
  if (!/^\d{1,5}$/.test(raw)) return undefined;
  const port = Number(raw);
  return Number.isInteger(port) && port >= 1 && port <= 65_535 ? port : undefined;
}

/** Thrown by a dial that found the link changed under it; it is not the link's error. */
export const STALE = 'The link changed while its tunnel was opening';

/** `direct`: a WebSocket to the other server's `/api/links/tunnel`. */
export async function websocketTransport(address: string, role: 'primary' | 'reverse', join?: string): Promise<Duplex> {
  const url = new URL('/api/links/tunnel', address);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('role', role);
  if (join) url.searchParams.set('join', join);
  const socket = new WebSocket(url, { handshakeTimeout: LINK_BUDGET.handshakeMs, maxPayload: LINK_BUDGET.tunnelMessageBytes });
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
    socket.once('unexpected-response', (_request, response) => reject(new Error(`The other server refused the tunnel (HTTP ${response.statusCode})`)));
  });
  return boundedWrites(createWebSocketStream(socket));
}

/** A JSON request on the link's own control path, inside the tunnel. */
export function control<T>(session: http2.ClientHttp2Session, path: string, body: unknown): Promise<T> {
  return new Promise((resolve, reject) => {
    const stream = session.request({ ':method': 'POST', ':path': path, 'content-type': 'application/json' });
    const timer = setTimeout(() => { stream.close(); reject(new Error('The other server did not answer in time')); }, LINK_BUDGET.controlMs);
    let status = 0;
    const chunks: Buffer[] = [];
    stream.on('response', headers => { status = Number(headers[':status'] ?? 0); });
    stream.on('data', chunk => chunks.push(chunk));
    stream.on('end', () => {
      clearTimeout(timer);
      let parsed: { error?: { code?: string; message?: string } } & Record<string, unknown> = {};
      try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* reported below */ }
      if (status >= 200 && status < 300) resolve(parsed as T);
      else reject(new AppError(parsed.error?.code ?? 'LINK_CONTROL_FAILED', parsed.error?.message ?? `The other server answered ${status}`, status || 502));
    });
    stream.on('error', error => { clearTimeout(timer); reject(error); });
    stream.end(JSON.stringify(body));
  });
}

/** Answers an HTTP/2 stream unless the peer already closed it (`RST_STREAM(NO_ERROR)` sets `closed` before `destroyed`). */
export function respond(stream: http2.ServerHttp2Stream, headers: http2.OutgoingHttpHeaders): boolean {
  if (stream.destroyed || stream.closed || stream.headersSent) return false;
  try { stream.respond(headers); return true; } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ERR_HTTP2_INVALID_STREAM' || code === 'ERR_HTTP2_STREAM_CANCEL' || code === 'ERR_HTTP2_INVALID_SESSION') return false;
    throw error;
  }
}

/** Answers a control request with its reply, or with the error it threw. */
export function answerControl(stream: http2.ServerHttp2Stream, reply: Promise<unknown>): Promise<void> {
  return reply.then(value => {
    if (!respond(stream, { ':status': 200, 'content-type': 'application/json' })) return;
    stream.end(JSON.stringify(value ?? {}));
  }, error => {
    const status = error instanceof AppError ? error.statusCode : 500;
    const code = error instanceof AppError ? error.code : 'LINK_CONTROL_FAILED';
    if (respond(stream, { ':status': status, 'content-type': 'application/json' })) stream.end(JSON.stringify({ error: { code, message: error instanceof Error ? error.message : String(error) } }));
  });
}

export function readBody(stream: http2.ServerHttp2Stream): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    stream.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > LINK_BUDGET.controlBytes) { stream.close(); reject(new AppError('LINK_CONTROL_TOO_LARGE', 'Control request too large', 413)); return; }
      chunks.push(chunk);
    });
    stream.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { reject(new AppError('LINK_CONTROL_INVALID', 'Control request is not JSON', 400)); }
    });
    stream.on('error', reject);
  });
}

export function parseHello(body: Record<string, unknown>): Hello {
  const { serverId, name, inbound, inboundLevel, version, protocol, platform } = body as Partial<Hello>;
  if (typeof serverId !== 'string' || !/^[0-9a-f-]{36}$/.test(serverId) || typeof name !== 'string' || typeof inbound !== 'boolean'
    || typeof version !== 'string' || typeof protocol?.version !== 'number' || !Array.isArray(protocol.features)) {
    throw new AppError('LINK_CONTROL_INVALID', 'The other server sent an invalid hello', 400);
  }
  const parsedInboundLevel = isLinkInboundLevel(inboundLevel) ? inboundLevel : undefined;
  const parsedPlatform = platform && typeof platform === 'object' && typeof platform.os === 'string' && typeof platform.arch === 'string'
    ? { os: platform.os.slice(0, 32), arch: platform.arch.slice(0, 32) }
    : undefined;
  return {
    serverId, name: name.slice(0, LINK_BUDGET.nameChars), inbound,
    ...(parsedInboundLevel ? { inboundLevel: parsedInboundLevel } : {}),
    version: version.slice(0, 64),
    protocol: { version: protocol.version, features: protocol.features.filter(item => typeof item === 'string').slice(0, 64) },
    ...(parsedPlatform ? { platform: parsedPlatform } : {}),
  };
}

/** A certificate nobody here paired with: answer only that the link is gone, so its dialer stops retrying. */
export function serveUnknown(socket: TLSSocket) {
  const server = http2.createServer({ settings: { maxConcurrentStreams: 1 } });
  server.on('sessionError', () => undefined);
  server.on('session', session => { session.on('error', () => undefined); });
  server.on('stream', guardCallback('link-http2-unknown', (stream: http2.ServerHttp2Stream) => {
    stream.on('error', () => undefined);
    if (!respond(stream, { ':status': 410, 'content-type': 'application/json' })) return;
    stream.end(JSON.stringify({ error: { code: 'LINK_REMOVED', message: 'This server is no longer linked with yours' } }));
    setTimeout(() => stream.session?.destroy(), 100).unref();
  }, (_error, stream) => { if (!stream.destroyed) stream.destroy(); }));
  server.emit('connection', plain(socket));
  setTimeout(() => socket.destroy(), LINK_BUDGET.handshakeMs).unref();
}

/** One JSON HTTP/1.1 request on a forwarded connection (`LinkService#open`) to the peer's HTTP server. */
export function requestJsonOver<T>(tunnel: Duplex, method: 'GET' | 'POST', path: string, body?: unknown, options?: { signal?: AbortSignal; timeoutMs?: number; origin?: string }): Promise<T> {
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8');
  const timeoutMs = options?.timeoutMs ?? LINK_BUDGET.controlMs;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const done = (error?: Error, value?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options?.signal?.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve(value as T);
    };
    const req = http.request({
      host: 'riffet.link',
      port: 80,
      method,
      path,
      createConnection: () => tunnel as unknown as Socket,
      headers: {
        host: 'riffet.link',
        accept: 'application/json',
        ...(payload ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {}),
        ...(options?.origin ? { 'x-riffet-link-origin': options.origin } : {}),
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      const cap = LINK_BUDGET.controlResponseBytes;
      res.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > cap) {
          // Never silently truncate: JSON escaping can inflate a body several-fold, so a cut buffer
          // would only surface as an invalid-JSON error. Tear the tunnel down and name the real cause.
          req.destroy();
          tunnel.destroy();
          done(new AppError('LINK_RESPONSE_TOO_LARGE', `Linked server response exceeded ${cap} bytes`, 502));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed: unknown;
        try { parsed = text ? JSON.parse(text) : {}; }
        catch { done(new AppError('LINK_FAILED', `Linked server returned invalid JSON (HTTP ${res.statusCode ?? 502})`, 502)); return; }
        const status = res.statusCode ?? 502;
        if (status < 200 || status >= 300) {
          const errBody = (parsed as { error?: { code?: string; message?: string } })?.error;
          done(new AppError(errBody?.code || 'LINK_FAILED', errBody?.message || `Linked server answered HTTP ${status}`, status));
          return;
        }
        done(undefined, parsed as T);
      });
      res.on('error', (error) => done(new AppError('LINK_FAILED', error.message, 502)));
    });
    const onAbort = () => { req.destroy(); tunnel.destroy(); done(new AppError('ABORTED', 'Remote request cancelled', 499)); };
    if (options?.signal?.aborted) { onAbort(); return; }
    options?.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => { req.destroy(); tunnel.destroy(); done(new AppError('LINK_FAILED', 'Remote request timed out', 504)); }, timeoutMs);
    timer.unref();
    req.on('error', (error) => done(new AppError('LINK_FAILED', error.message, 502)));
    if (payload) req.write(payload);
    req.end();
  });
}

/** The resolved handle of `requestStreamOver`: the raw response stream plus a one-shot teardown. */
export interface LinkStream {
  status: number;
  headers: IncomingHttpHeaders;
  stream: IncomingMessage;
  destroy: () => void;
}

/**
 * One raw HTTP/1.1 request/response over a CONNECT tunnel without buffering the reply: SSE event
 * streams and future binary file/sync streams read `stream` directly. `timeoutMs` bounds only the
 * wait for response headers; an established stream may stay open indefinitely.
 */
export function requestStreamOver(
  tunnel: Duplex,
  method: 'GET' | 'POST' | 'PUT',
  path: string,
  options?: { headers?: Record<string, string>; body?: Readable | Buffer; signal?: AbortSignal; timeoutMs?: number; origin?: string },
): Promise<LinkStream> {
  const timeoutMs = options?.timeoutMs ?? LINK_BUDGET.controlMs;
  return new Promise<LinkStream>((resolve, reject) => {
    let phase: 'headers' | 'open' | 'done' = 'headers';
    let timer: NodeJS.Timeout | undefined;
    let req: http.ClientRequest | undefined;
    let response: IncomingMessage | undefined;

    const clearHeaderTimer = () => { if (timer) { clearTimeout(timer); timer = undefined; } };
    const detachSignal = () => options?.signal?.removeEventListener('abort', onAbort);

    const body = options?.body;
    const isReadableBody = Boolean(body && !Buffer.isBuffer(body));
    const destroyBody = () => {
      if (isReadableBody) {
        try { (body as Readable).destroy(); } catch { /* already closed */ }
      }
    };

    const destroy = () => {
      if (phase === 'done') return;
      phase = 'done';
      clearHeaderTimer();
      detachSignal();
      destroyBody();
      try { response?.destroy(); } catch { /* already closed */ }
      try { req?.destroy(); } catch { /* already closed */ }
      try { tunnel.destroy(); } catch { /* already closed */ }
    };

    const failHeaders = (error: Error) => {
      if (phase !== 'headers') return;
      phase = 'done';
      clearHeaderTimer();
      detachSignal();
      destroyBody();
      try { req?.destroy(); } catch { /* already closed */ }
      try { tunnel.destroy(); } catch { /* already closed */ }
      reject(error);
    };

    const onAbort = () => {
      // Before headers the caller is still awaiting the promise; afterwards abort tears the live stream down.
      if (phase === 'headers') failHeaders(new AppError('ABORTED', 'Remote request cancelled', 499));
      else destroy();
    };

    if (options?.signal?.aborted) {
      destroyBody();
      try { tunnel.destroy(); } catch { /* already closed */ }
      reject(new AppError('ABORTED', 'Remote request cancelled', 499));
      return;
    }
    options?.signal?.addEventListener('abort', onAbort, { once: true });

    const startHeaderTimer = () => {
      if (phase !== 'headers' || timer || timeoutMs <= 0) return;
      timer = setTimeout(() => failHeaders(new AppError('LINK_FAILED', 'Remote stream did not answer in time', 504)), timeoutMs);
      timer.unref();
    };
    if (!isReadableBody) startHeaderTimer();

    const headers: Record<string, string> = {
      host: 'riffet.link',
      ...(options?.headers ?? {}),
      ...(options?.origin ? { 'x-riffet-link-origin': options.origin } : {}),
    };
    if (Buffer.isBuffer(body) && headers['content-length'] === undefined) headers['content-length'] = String(body.length);

    req = http.request({
      host: 'riffet.link',
      port: 80,
      method,
      path,
      createConnection: () => tunnel as unknown as Socket,
      headers,
    }, (res) => {
      clearHeaderTimer();
      if (phase !== 'headers') { res.destroy(); return; }
      phase = 'open';
      response = res;
      const cleanup = () => {
        if (phase === 'done') return;
        phase = 'done';
        clearHeaderTimer();
        detachSignal();
      };
      res.once('end', cleanup);
      res.once('close', cleanup);
      // Errors after headers belong to the consumer reading `stream`; a fatal one drops the tunnel too.
      res.on('error', () => { cleanup(); try { tunnel.destroy(); } catch { /* gone */ } });
      resolve({ status: res.statusCode ?? 502, headers: res.headers, stream: res, destroy });
    });
    req.on('error', (error) => {
      if (phase === 'headers') failHeaders(new AppError('LINK_FAILED', error.message, 502));
      else destroy();
    });

    if (body) {
      if (Buffer.isBuffer(body)) req.end(body);
      else {
        req.once('finish', startHeaderTimer);
        body.on('error', (error) => {
          if (phase === 'headers') failHeaders(new AppError('LINK_FAILED', error.message, 502));
          else destroy();
        });
        body.pipe(req);
      }
    } else {
      req.end();
    }
  });
}
