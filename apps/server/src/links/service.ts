import { randomBytes } from 'node:crypto';
import type http from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import type WebSocket from 'ws';
import { createWebSocketStream } from 'ws';
import type { LinkAuditEntry, LinkInfo, LinkInviteResult, LinkJoinRequest, LinkSelfInfo, LinkState, LinkTransportId, LinkUpdateRequest, ProtocolInfo, ServerInfo, ServerPlatform } from '../../../../packages/contracts/src/index.js';
import { LINK_BUDGET } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import { emitSafe, guardCallback } from '../safe-boundary.js';
import { linkVerificationCode, loadLinkIdentity, sameFingerprint, type LinkIdentity } from './identity.js';
import { decodeInvite, encodeInvite, inviteProof, newInviteSecret, proofMatches, type LinkInvite } from './invite.js';
import { LINK_SOCKET, LINK_WEB_SOCKET } from './socket.js';
import { ALIAS_PATTERN, LinkStore, relaysWeb, slugifyAlias, type StoredLink } from './store.js';
import { PinMismatchError, boundedWrites, plain, secure } from './tunnel.js';
import { sshTransport } from './ssh.js';
import { LinkWebPorts, webHost } from './web-ports.js';
import { LOOPBACK_AUTHORITY_PREFIX, STALE, WEB_AUTHORITY, answerControl, control, loopbackAuthority, parseHello, parseLoopbackAuthority, readBody, requestJsonOver, requestStreamOver, respond, serveUnknown, websocketTransport, type Hello, type LinkStream } from './wire.js';

/**
 * Links between this server and others (docs/SERVER-LINKS.md). Each link is a pinned pair of certificates and two
 * tunnels, both dialed by whichever side can reach the other: on the `primary` tunnel the dialer is the HTTP/2 client,
 * on the `reverse` one the acceptor is. Each side sends its requests on the session where it is the client and serves
 * the other side's on the session where it is the server, so the roles at the HTTP/2 layer never depend on who dialed.
 *
 * A forwarded connection is one CONNECT stream carrying plain HTTP/1.1. The serving side hands it to its ordinary
 * HTTP server marked with `LINK_SOCKET`; `app.ts` then applies `policy.ts` and the inbound switch to it. A stream for
 * `WEB_AUTHORITY` is a browser's connection relayed from a loopback port on the other machine (`web-ports.ts`); it is
 * marked with `LINK_WEB_SOCKET` instead and signs in like any remote browser.
 */

export { slugifyAlias, type StoredLink };

interface PendingInvite { peerFingerprint?: string; inviteId: string; key: string; inbound: boolean; expiresAt: number }

interface Live {
  /** Where this side sends its requests. */
  client?: http2.ClientHttp2Session;
  /** Where this side serves the peer's requests. */
  served: Set<http2.ServerHttp2Session>;
  /** Forwarded connections the peer has open here; closed when inbound is switched off. */
  streams: Set<Duplex>;
  /** Transports this side opened, to tear down with the link. */
  transports: Set<Duplex>;
  connecting: boolean;
  retry?: NodeJS.Timeout;
  backoffMs: number;
  lastError?: string;
  pinger?: NodeJS.Timeout;
  missedPings: number;
  /** Bumped whenever the tunnels are torn down, so a dial that was awaiting something can tell it is stale. */
  epoch: number;
}

export interface LinkServiceOptions {
  stateDir: string;
  serverId: string;
  name: () => string;
  version: string;
  protocol: ProtocolInfo;
  /** The server forwarded connections are handed to. */
  httpServer: () => http.Server;
  /** The `riffet` command the SSH transport runs on the other machine when none was given. */
  remoteCommand?: string;
  onWebLoginRevoked?: (serverId: string) => void;
  log?: (message: string) => void;
  /** What a peer did, or what went wrong with one, that belongs in the security record (docs/TRANSPORT-SECURITY.md §7). */
  onSecurityEvent?: (event: { kind: 'link-added' | 'link-removed' | 'link-mismatch'; serverId: string; name: string; detail?: string }) => void;
}

type Listener = () => void;

export class LinkService {
  readonly identity: LinkIdentity;
  private readonly webPorts: LinkWebPorts;
  private readonly store: LinkStore;
  private readonly records: Map<string, StoredLink>;
  private readonly live = new Map<string, Live>();
  private readonly invites = new Map<string, PendingInvite>();
  private readonly webCodes = new Map<string, Map<string, number>>();
  private readonly listeners = new Set<Listener>();
  private readonly revokers = new Set<(serverId: string) => void>();
  private closed = false;
  /** Tunnels accepted but not yet tied to a link (`LINK_BUDGET.pendingTunnels`). */
  private pendingTunnels = 0;

  constructor(private readonly options: LinkServiceOptions) {
    this.store = new LinkStore(options.stateDir);
    this.records = this.store.records;
    this.identity = loadLinkIdentity(options.stateDir, this.selfName());
    this.webPorts = new LinkWebPorts({
      open: serverId => this.openWeb(serverId),
      onListening: (serverId, port) => {
        const record = this.records.get(serverId);
        if (record && record.webPort !== port) { record.webPort = port; this.save(); }
        this.changed();
      },
      ...(options.log ? { log: options.log } : {}),
    });
  }

  private defaultName(): string {
    return this.options.name().trim().slice(0, LINK_BUDGET.nameChars) || 'Riffet';
  }

  selfName(): string {
    return this.store.customSelfName() || this.defaultName();
  }

  private selfPlatform(): ServerPlatform {
    return { os: process.platform, arch: process.arch };
  }

  selfInfo(): LinkSelfInfo {
    return { serverId: this.options.serverId, name: this.selfName(), defaultName: this.defaultName(), platform: this.selfPlatform() };
  }

  setSelfName(raw: string): LinkSelfInfo {
    const trimmed = raw.trim().slice(0, LINK_BUDGET.nameChars);
    const next = trimmed || undefined;
    if (this.store.setCustomSelfName(next)) {
      const announced = this.selfName();
      for (const [serverId, live] of this.live) {
        const record = this.records.get(serverId);
        if (!record || record.removedByPeer) continue;
        if (live.client && !live.client.destroyed) void control(live.client, '/_link/state', { name: announced }).catch(() => undefined);
      }
      this.changed();
    }
    return this.selfInfo();
  }

  /** Dials every link this side dials. Called once the HTTP server is ready to take forwarded connections. */
  start() {
    for (const record of this.records.values()) if (record.dialer && !record.removedByPeer) void this.dial(record.serverId);
    this.syncWebPorts();
  }

  onChange(listener: Listener): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  /** Streams authenticated by a link (`auth.onRevoke`) close through this when the link ends or loses inbound. */
  onRevoke(listener: (serverId: string) => void): () => void { this.revokers.add(listener); return () => { this.revokers.delete(listener); }; }

  list(): LinkInfo[] {
    return [...this.records.values()].map(record => this.info(record)).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  servers(selfOnly = false): ServerInfo[] {
    const selfName = this.selfName();
    const self: ServerInfo = {
      id: this.options.serverId, name: selfName, alias: slugifyAlias(selfName), platform: this.selfPlatform(),
      self: true, online: true, version: this.options.version, protocol: this.options.protocol, compatible: true, inbound: true, outbound: true,
    };
    if (selfOnly) return [self];
    return [self, ...[...this.records.values()].filter(record => !record.removedByPeer).map(record => {
      const info = this.info(record);
      return {
        id: record.serverId, name: info.name, alias: info.alias,
        ...(info.note ? { note: info.note } : {}), ...(info.platform ? { platform: info.platform } : {}),
        online: info.state === 'online',
        ...(record.version ? { version: record.version } : {}), ...(record.protocol ? { protocol: record.protocol } : {}),
        compatible: this.compatible(record),
        inbound: record.inbound, outbound: record.outbound,
        ...(record.lastConnectedAt ? { lastConnectedAt: record.lastConnectedAt } : {}),
      } satisfies ServerInfo;
    })];
  }

  audit(serverId: string): LinkAuditEntry[] {
    if (!this.records.has(serverId)) throw new AppError('LINK_NOT_FOUND', 'No such linked server', 404);
    return [...(this.store.audits.get(serverId) ?? [])].reverse();
  }

  /** Records one thing the peer did here (a write, or a stream it opened). */
  record(serverId: string, entry: LinkAuditEntry) {
    if (this.records.has(serverId)) this.store.appendAudit(serverId, entry);
  }

  /** Whether a request that came through `serverId`'s link may be answered at all. */
  admits(serverId: string): boolean {
    const record = this.records.get(serverId);
    return !!record && !record.removedByPeer && record.inbound;
  }

  private compatible(record: StoredLink | undefined): boolean {
    return record?.protocol?.version === this.options.protocol.version;
  }

  webLoginGrant(serverId: string): string | undefined {
    return this.admits(serverId) ? this.records.get(serverId)?.webLoginGrant : undefined;
  }

  /** Only the entry's own authenticated local browser may request a code. Never use the direct address. */
  async webLoginCode(serverId: string): Promise<{ code?: string }> {
    const record = this.require(serverId);
    const client = this.live.get(serverId)?.client;
    if (!relaysWeb(record) || !this.webPorts.port(serverId) || !record.protocol?.features.includes('link-web-login-v1')
      || !client || client.closed || client.destroyed) return {};
    const reply = await control<{ code?: string }>(client, '/_link/web-login', {});
    return typeof reply.code === 'string' && reply.code.length === 43 ? { code: reply.code } : {};
  }

  private issueWebLogin(serverId: string) {
    if (!this.webLoginGrant(serverId)) return {};
    const pending = this.webCodes.get(serverId) ?? new Map<string, number>();
    const now = Date.now();
    for (const [code, until] of pending) if (until <= now) pending.delete(code);
    while (pending.size >= LINK_BUDGET.pendingWebLogins) pending.delete(pending.keys().next().value!);
    const code = randomBytes(32).toString('base64url');
    pending.set(code, now + LINK_BUDGET.webLoginTtlMs);
    this.webCodes.set(serverId, pending);
    return { code };
  }

  redeemWebLogin(serverId: string, code: unknown): boolean {
    if (typeof code !== 'string' || !this.webLoginGrant(serverId)) return false;
    const pending = this.webCodes.get(serverId);
    const until = pending?.get(code);
    if (!pending || until === undefined) return false;
    pending.delete(code);
    if (!pending.size) this.webCodes.delete(serverId);
    return until > Date.now();
  }

  createInvite(input: { url?: string; inbound: boolean; peerFingerprint?: string }): LinkInviteResult {
    const { inviteId, key } = newInviteSecret();
    const expiresAt = Date.now() + LINK_BUDGET.inviteTtlMs;
    this.pruneInvites();
    while (this.invites.size >= LINK_BUDGET.pendingInvites) this.invites.delete(this.invites.keys().next().value!);
    this.invites.set(inviteId, { inviteId, key, inbound: input.inbound, expiresAt, ...(input.peerFingerprint ? { peerFingerprint: input.peerFingerprint } : {}) });
    const url = input.url ? normalUrl(input.url) : '';
    const invite: LinkInvite = { url, serverId: this.options.serverId, name: this.selfName(), fingerprint: this.identity.fingerprint, inviteId, key, expiresAt };
    return { link: encodeInvite(invite), expiresAt };
  }

  /** Joins the server that made `request.link`, dials it, and keeps the link. */
  async join(request: LinkJoinRequest): Promise<LinkInfo> {
    const invite = decodeInvite(request.link);
    if (invite.serverId === this.options.serverId) throw new AppError('LINK_SELF', 'This link string was made on this server', 400);
    const existing = this.records.get(invite.serverId);
    if (existing && !existing.removedByPeer) throw new AppError('LINK_EXISTS', `Already linked with ${this.displayName(existing)}`, 409, undefined, { name: this.displayName(existing) });
    const transport: LinkTransportId = request.transport ?? 'direct';
    if (transport === 'direct' && !invite.url) throw new AppError('LINK_ADDRESS_REQUIRED', 'The link string has no address to dial; join over SSH instead', 400);
    if (transport === 'ssh' && !request.sshHost?.trim()) throw new AppError('LINK_ADDRESS_REQUIRED', 'Give the SSH destination of the other server', 400);
    const draft: StoredLink = {
      serverId: invite.serverId, name: invite.name.slice(0, LINK_BUDGET.nameChars),
      alias: this.uniqueAlias(invite.name, invite.serverId),
      transport,
      address: transport === 'ssh' ? request.sshHost!.trim() : invite.url,
      ...(transport === 'ssh' && request.remoteCommand?.trim() ? { remoteCommand: request.remoteCommand.trim() } : {}),
      dialer: true, peerFingerprint: invite.fingerprint, inbound: request.inbound, outbound: false, createdAt: new Date().toISOString(),
    };
    const { stream, socket } = await this.openTunnel(draft, 'primary', invite.inviteId);
    const session = this.clientSession(socket);
    let accepted = false;
    try {
      const reply = await control<Hello>(session, '/_link/join', {
        inviteId: invite.inviteId,
        proof: inviteProof(invite.key, invite.inviteId, invite.fingerprint, this.identity.fingerprint),
        ...this.hello(draft),
      });
      accepted = true;
      if (reply.serverId !== invite.serverId) throw new AppError('LINK_MISMATCH', 'The other server answered with a different identity', 502);
      const peerName = reply.name.slice(0, LINK_BUDGET.nameChars);
      Object.assign(draft, {
        name: peerName, alias: this.uniqueAlias(peerName, draft.serverId), outbound: reply.inbound, version: reply.version, protocol: reply.protocol,
        ...(reply.platform ? { platform: reply.platform } : {}), lastConnectedAt: new Date().toISOString(),
      });
      // Saved only once both tunnels are up, so a join that fails leaves no link behind on this side.
      this.records.set(draft.serverId, draft);
      const live = this.liveOf(draft.serverId);
      live.transports.add(stream);
      this.attachClient(draft.serverId, session);
      await this.openReverse(draft, live.epoch);
      this.save();
      this.changed();
      return this.info(draft);
    } catch (error) {
      // The other side kept the link once it accepted the join; ending it there as well lets the user simply retry.
      if (accepted && !session.destroyed) await control(session, '/_link/remove', {}).catch(() => undefined);
      if (this.records.get(draft.serverId) === draft) this.records.delete(draft.serverId);
      this.teardown(draft.serverId);
      session.destroy(); stream.destroy();
      this.changed();
      throw error;
    }
  }

  update(serverId: string, change: LinkUpdateRequest): LinkInfo {
    const record = this.require(serverId);
    let dirty = false;
    if (change.webLogin && (!(change.inbound ?? record.inbound) || record.removedByPeer)) {
      throw new AppError('LINK_INBOUND_DISABLED', 'Allow this server to operate here before granting web access', 403);
    }
    const alias = change.alias?.trim().toLowerCase();
    if (alias !== undefined) {
      if (!ALIAS_PATTERN.test(alias)) throw new AppError('INVALID_LINK_ALIAS', 'Alias may only contain lowercase letters, digits, and . _ -, starting with a letter or digit', 400);
      if (this.aliasTaken(alias, serverId)) throw new AppError('LINK_ALIAS_TAKEN', `Alias ${alias} is already used by another linked server`, 409, undefined, { alias });
      if (alias !== record.alias) { record.alias = alias; dirty = true; }
    }
    if (change.inbound !== undefined && change.inbound !== record.inbound) {
      record.inbound = change.inbound;
      dirty = true;
      if (!record.inbound) this.closeInbound(serverId);
      const client = this.live.get(serverId)?.client;
      if (client && !client.destroyed) void control(client, '/_link/state', { inbound: record.inbound }).catch(() => undefined);
    }
    if (change.name !== undefined) {
      const trimmed = change.name.trim().slice(0, LINK_BUDGET.nameChars);
      const next = trimmed && trimmed !== record.name ? trimmed : undefined;
      if (next !== record.customName) { record.customName = next; dirty = true; }
    }
    if (change.note !== undefined) {
      const next = change.note.trim().slice(0, LINK_BUDGET.noteChars) || undefined;
      if (next !== record.note) { record.note = next; dirty = true; }
    }
    if (change.webLogin && !record.webLoginGrant) {
      record.webLoginGrant = randomBytes(24).toString('base64url');
      dirty = true;
    } else if (record.webLoginGrant && (!record.inbound || change.webLogin === false)) {
      delete record.webLoginGrant;
      this.webCodes.delete(serverId);
      this.options.onWebLoginRevoked?.(serverId);
      dirty = true;
    }
    if (dirty) { this.save(); this.changed(); }
    return this.info(record);
  }

  /** Ends the link on both sides: the peer is told when it can be reached, and refuses this server's tunnels after. */
  async remove(serverId: string): Promise<void> {
    const record = this.require(serverId);
    const client = this.live.get(serverId)?.client;
    if (client && !client.destroyed && !record.removedByPeer) await control(client, '/_link/remove', {}).catch(() => undefined);
    this.records.delete(serverId);
    this.store.audits.delete(serverId);
    this.save(); this.store.saveAudit();
    this.teardown(serverId);
    this.changed();
  }

  /** A connection to the peer's HTTP server through the tunnel, for forwarding one request or WebSocket. */
  open(serverId: string): Duplex {
    const { stream } = this.openConnect(serverId);
    return plain(stream as unknown as Duplex);
  }

  /**
   * Like `open`, but waits for the peer's `CONNECT :status 200` before handing back the byte stream.
   * Any failure before `:status 200` proves zero HTTP request bytes reached the peer (`503 LINK_OFFLINE`),
   * whereas a drop afterwards is reported as an uncertain `502 LINK_FAILED`.
   */
  openReady(serverId: string, signal?: AbortSignal): Promise<Duplex> {
    let opened: { client: http2.ClientHttp2Session; label: string; stream: http2.ClientHttp2Stream };
    try { opened = this.openConnect(serverId); }
    catch (error) { return Promise.reject(error); }
    const { client, label, stream } = opened;
    // Keep a sink for late RST_STREAM / ERR_HTTP2_STREAM_CANCEL emissions after cleanup or destroy.
    stream.on('error', () => undefined);
    return new Promise<Duplex>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        stream.off('response', onResponse);
        stream.off('error', onError);
        stream.off('close', onClose);
      };
      const fail = (error: AppError) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (!stream.destroyed) stream.destroy();
        reject(error);
      };
      const onAbort = () => fail(new AppError('LINK_ABORTED', 'The request was cancelled before reaching the linked server', 499));
      const onError = () => fail(new AppError('LINK_OFFLINE', `${label} is offline`, 503, undefined, { name: label }));
      const onClose = () => fail(new AppError('LINK_OFFLINE', `${label} is offline`, 503, undefined, { name: label }));
      const onResponse = (headers: http2.IncomingHttpHeaders) => {
        if (settled) return;
        const status = Number(headers[':status'] ?? 0);
        if (status === 200) {
          settled = true;
          cleanup();
          resolve(plain(stream as unknown as Duplex));
          return;
        }
        if (status === 403) {
          fail(new AppError('LINK_NOT_ALLOWED', `${label} does not allow this server to operate it`, 403, undefined, { name: label }));
          return;
        }
        if (status === 409) {
          fail(incompatibleProtocol(label));
          return;
        }
        fail(new AppError('LINK_OFFLINE', `${label} is offline`, 503, undefined, { name: label }));
      };
      const timer = setTimeout(() => {
        if (settled) return;
        // A CONNECT that never answered within the handshake deadline means the HTTP/2 session is half-open;
        // tearing down the client session immediately accelerates reconnect instead of waiting for ping misses.
        if (!client.destroyed) client.destroy();
        fail(new AppError('LINK_OFFLINE', `${label} is offline`, 503, undefined, { name: label }));
      }, LINK_BUDGET.handshakeMs);
      timer.unref();
      if (signal?.aborted) { onAbort(); return; }
      signal?.addEventListener('abort', onAbort, { once: true });
      stream.once('response', onResponse);
      stream.once('error', onError);
      stream.once('close', onClose);
    });
  }

  private openConnect(serverId: string): { client: http2.ClientHttp2Session; label: string; stream: http2.ClientHttp2Stream } {
    const record = this.records.get(serverId);
    if (!record || record.removedByPeer) throw new AppError('LINK_NOT_FOUND', 'No such linked server', 404);
    const label = this.displayName(record);
    if (!record.outbound) throw new AppError('LINK_NOT_ALLOWED', `${label} does not allow this server to operate it`, 403, undefined, { name: label });
    const client = this.live.get(serverId)?.client;
    if (!client || client.destroyed || client.closed) throw new AppError('LINK_OFFLINE', `${label} is offline`, 503, undefined, { name: label });
    if (!this.compatible(record)) throw incompatibleProtocol(label);
    return { client, label, stream: client.request({ ':method': 'CONNECT', ':authority': 'riffet.link:80' }) };
  }

  /** A browser's connection to the peer's own web app through the tunnel (`web-ports.ts`). */
  private openWeb(serverId: string): Duplex {
    const record = this.records.get(serverId);
    if (!record || !relaysWeb(record)) throw new AppError('LINK_NOT_ALLOWED', 'This link does not relay the other server\'s web app', 403);
    const client = this.live.get(serverId)?.client;
    if (!client || client.destroyed || client.closed) throw new AppError('LINK_OFFLINE', `${this.displayName(record)} is offline`, 503);
    return plain(client.request({ ':method': 'CONNECT', ':authority': WEB_AUTHORITY }) as unknown as Duplex);
  }

  /** Sends one internal JSON HTTP request to a linked server over its tunnel (e.g. Riffet MCP `remote_*` tools). */
  async requestJson<T>(serverId: string, method: 'GET' | 'POST', path: string, body?: unknown, options?: { signal?: AbortSignal; timeoutMs?: number; origin?: string }): Promise<T> {
    return requestJsonOver<T>(this.open(serverId), method, path, body, options);
  }

  /** Opens one raw HTTP/1.1 stream to a linked server over its tunnel (SSE events, binary file/sync streams). */
  async requestStream(serverId: string, method: 'GET' | 'POST' | 'PUT', path: string, options?: { headers?: Record<string, string>; body?: import('node:stream').Readable | Buffer; signal?: AbortSignal; timeoutMs?: number; origin?: string }): Promise<LinkStream> {
    return requestStreamOver(this.open(serverId), method, path, options);
  }

  /** Opens a raw TCP tunnel to `127.0.0.1:<port>` on a linked server through its encrypted HTTP/2 session. */
  openLoopback(serverId: string, port: number): Duplex {
    const authority = loopbackAuthority(port);
    const record = this.records.get(serverId);
    if (!record || record.removedByPeer) throw new AppError('LINK_NOT_FOUND', 'No such linked server', 404);
    const label = this.displayName(record);
    if (!record.outbound) throw new AppError('LINK_NOT_ALLOWED', `${label} does not allow this server to operate it`, 403, undefined, { name: label });
    const client = this.live.get(serverId)?.client;
    if (!client || client.destroyed || client.closed) throw new AppError('LINK_OFFLINE', `${label} is offline`, 503, undefined, { name: label });
    const stream = client.request({ ':method': 'CONNECT', ':authority': authority });
    const wrapped = plain(stream as unknown as Duplex);
    stream.once('response', headers => {
      const status = Number(headers[':status'] ?? 0);
      if (status !== 200) {
        const error = status === 403
          ? new AppError('LINK_NOT_ALLOWED', `${label} refused loopback tunnel to port ${port}`, 403)
          : new AppError('LINK_LOOPBACK_FAILED', `${label} loopback port ${port} did not accept connection (${status})`, 502);
        wrapped.destroy(error);
      }
    });
    return wrapped;
  }

  /** `GET /api/links/tunnel`: a tunnel the other side dialed. The TLS certificate says which link it belongs to. */
  async accept(socket: WebSocket, query: { role?: string; join?: string }) {
    // The endpoint is public, so what an unpaired caller can hold open is capped and given a deadline.
    if (this.closed || this.pendingTunnels >= LINK_BUDGET.pendingTunnels) { socket.terminate(); return; }
    this.pendingTunnels++;
    let pending = true;
    const settle = () => { if (pending) { pending = false; this.pendingTunnels--; } };
    const stream = boundedWrites(createWebSocketStream(socket));
    stream.once('close', settle);
    let secured;
    try { secured = await secure(stream, this.identity, 'server'); }
    catch { stream.destroy(); settle(); return; }
    const record = this.byFingerprint(secured.fingerprint);
    if (query.role === 'reverse') {
      if (!record) { secured.socket.destroy(); return; }
      settle();
      this.liveOf(record.serverId).transports.add(stream);
      this.attachClient(record.serverId, this.clientSession(secured.socket));
      this.changed();
      return;
    }
    // The primary tunnel: this side serves. A certificate nobody here paired with may only complete a join, and only
    // with an invite this side still holds.
    this.pruneInvites();
    const pendingJoin = query.join && this.invites.has(query.join) ? query.join : undefined;
    if (!record && !pendingJoin) { serveUnknown(secured.socket); return; }
    if (record) {
      settle();
      // The dialer opens a primary tunnel only after dropping its old ones; whatever is left here is stale.
      this.teardownTunnels(record.serverId);
      this.liveOf(record.serverId).transports.add(stream);
    }
    this.serve(secured.socket, secured.fingerprint, record?.serverId, pendingJoin, settle);
  }

  close() {
    this.closed = true;
    this.webCodes.clear();
    this.webPorts.closeAll();
    this.store.flushAudit();
    for (const serverId of [...this.live.keys()]) this.teardown(serverId);
  }

  // Internals.

  private displayName(record: StoredLink): string {
    return record.customName || record.name;
  }

  private aliasTaken(alias: string, excludeServerId?: string): boolean { return this.store.aliasTaken(alias, excludeServerId); }
  private uniqueAlias(seed: string, excludeServerId?: string): string { return this.store.uniqueAlias(seed, excludeServerId); }

  private info(record: StoredLink): LinkInfo {
    const live = this.live.get(record.serverId);
    const up = !!live?.client && !live.client.destroyed && live.served.size > 0;
    const state: LinkState = record.removedByPeer ? 'removed' : up ? 'online' : live?.connecting || (live?.client || live?.served.size) ? 'connecting' : 'offline';
    const name = this.displayName(record);
    const alias = record.alias || this.uniqueAlias(name, record.serverId);
    const webPort = relaysWeb(record) ? this.webPorts.port(record.serverId) : undefined;
    return {
      serverId: record.serverId, name,
      ...(record.customName && record.customName !== record.name ? { peerName: record.name } : {}),
      alias,
      ...(record.note ? { note: record.note } : {}),
      ...(record.platform ? { platform: record.platform } : {}),
      transport: record.transport, address: record.address, dialer: record.dialer,
      inbound: record.inbound, outbound: record.outbound, webLogin: !!record.webLoginGrant, state,
      ...(record.version ? { version: record.version } : {}), ...(record.protocol ? { protocol: record.protocol } : {}),
      ...(record.transport === 'direct' && record.dialer && record.address ? { webUrl: record.address } : {}),
      ...(webPort ? { localWebUrl: `http://${webHost(alias, record.serverId)}:${webPort}/` } : {}),
      verificationCode: linkVerificationCode(this.identity.fingerprint, record.peerFingerprint),
      createdAt: record.createdAt, ...(record.lastConnectedAt ? { lastConnectedAt: record.lastConnectedAt } : {}),
      ...(live?.lastError && state !== 'online' ? { lastError: live.lastError } : {}),
    };
  }

  private hello(record: Pick<StoredLink, 'inbound'>): Hello {
    return { serverId: this.options.serverId, name: this.selfName(), inbound: record.inbound, version: this.options.version, protocol: this.options.protocol, platform: this.selfPlatform() };
  }

  private async dial(serverId: string) {
    const record = this.records.get(serverId);
    if (!record || record.removedByPeer || this.closed) return;
    const live = this.liveOf(serverId);
    if (live.connecting) return;
    if (live.client && !live.client.destroyed && live.served.size) return;
    live.connecting = true;
    clearTimeout(live.retry);
    this.changed();
    this.teardownTunnels(serverId);
    const epoch = live.epoch;
    // False once the link was removed, the service closed, or the tunnels dropped while this attempt awaited a step.
    const current = () => !this.closed && this.records.get(serverId) === record && this.live.get(serverId) === live && live.epoch === epoch;
    try {
      const { stream, socket } = await this.openTunnel(record, 'primary');
      if (!current()) { socket.destroy(); stream.destroy(); throw new Error(STALE); }
      live.transports.add(stream);
      const session = this.clientSession(socket);
      let reply: Hello;
      try { reply = await control<Hello>(session, '/_link/hello', this.hello(record)); }
      catch (error) {
        session.destroy();
        if (error instanceof AppError && error.code === 'LINK_REMOVED' && current()) {
          record.removedByPeer = true;
          this.save();
          this.options.onSecurityEvent?.({ kind: 'link-removed', serverId, name: this.displayName(record) });
          this.teardown(serverId);
          return;
        }
        throw error;
      }
      if (!current()) { session.destroy(); throw new Error(STALE); }
      if (reply.serverId !== record.serverId) { session.destroy(); throw new Error('The other server answered with a different identity'); }
      Object.assign(record, {
        name: reply.name.slice(0, LINK_BUDGET.nameChars), outbound: reply.inbound, version: reply.version, protocol: reply.protocol,
        ...(reply.platform ? { platform: reply.platform } : {}), lastConnectedAt: new Date().toISOString(),
      });
      this.save();
      this.attachClient(serverId, session);
      await this.openReverse(record, epoch);
      live.backoffMs = 0;
      delete live.lastError;
    } catch (error) {
      if (error instanceof PinMismatchError) this.options.onSecurityEvent?.({ kind: 'link-mismatch', serverId, name: this.displayName(record) });
      if (current()) {
        live.lastError = error instanceof Error ? error.message : String(error);
        this.options.log?.(`[riffet] link ${record.name}: ${live.lastError}`);
        this.teardownTunnels(serverId);
      }
      // A retry that came due while this attempt was still connecting returned at once, so this one always reschedules.
      if (this.records.get(serverId) === record) this.scheduleDial(serverId);
    } finally {
      live.connecting = false;
      this.changed();
    }
  }

  private scheduleDial(serverId: string) {
    const record = this.records.get(serverId);
    if (!record?.dialer || record.removedByPeer || this.closed) return;
    const live = this.liveOf(serverId);
    live.backoffMs = Math.min(LINK_BUDGET.reconnectMaxMs, Math.max(LINK_BUDGET.reconnectMinMs, live.backoffMs * 2));
    clearTimeout(live.retry);
    live.retry = setTimeout(() => { void this.dial(serverId); }, live.backoffMs);
    live.retry.unref();
  }

  /** The dialing side opens the tunnel on which it serves the other side's requests. */
  private async openReverse(record: StoredLink, epoch: number) {
    const { stream, socket } = await this.openTunnel(record, 'reverse');
    const live = this.live.get(record.serverId);
    if (this.closed || !live || live.epoch !== epoch || this.records.get(record.serverId) !== record) {
      socket.destroy(); stream.destroy();
      throw new Error(STALE);
    }
    live.transports.add(stream);
    this.serve(socket, record.peerFingerprint, record.serverId);
  }

  private async openTunnel(record: StoredLink, role: 'primary' | 'reverse', join?: string): Promise<{ stream: Duplex; socket: import('node:tls').TLSSocket }> {
    const stream = record.transport === 'ssh'
      ? sshTransport({ host: record.address, remoteCommand: record.remoteCommand ?? this.options.remoteCommand ?? 'riffet', role, ...(join ? { join } : {}) })
      : await websocketTransport(record.address, role, join);
    try {
      const { socket } = await secure(stream, this.identity, 'client', record.peerFingerprint);
      return { stream, socket };
    } catch (error) {
      stream.destroy();
      throw error;
    }
  }

  private clientSession(socket: import('node:tls').TLSSocket): http2.ClientHttp2Session {
    const session = http2.connect('http://riffet.link', { maxSessionMemory: LINK_BUDGET.sessionMemoryMb, createConnection: () => plain(socket) as never });
    // From the first moment: a peer's GOAWAY with an error code would otherwise be an uncaught exception.
    session.on('error', () => undefined);
    return session;
  }

  private attachClient(serverId: string, session: http2.ClientHttp2Session) {
    const live = this.liveOf(serverId);
    if (live.client && live.client !== session) live.client.destroy();
    live.client = session;
    live.missedPings = 0;
    const lost = () => {
      if (live.client !== session) return;
      delete live.client;
      clearInterval(live.pinger);
      this.dropTunnels(serverId);
    };
    session.once('close', lost);
    session.once('error', lost);
    session.once('goaway', lost);
    clearInterval(live.pinger);
    // Node calls back an unanswered ping only once ten are outstanding, so each interval checks for the answer itself.
    let awaiting = false;
    live.pinger = setInterval(() => {
      if (session.destroyed) return;
      if (awaiting) { if (++live.missedPings >= LINK_BUDGET.missedPings) session.destroy(); return; }
      awaiting = true;
      try { session.ping(error => { awaiting = false; if (!error) live.missedPings = 0; }); }
      catch { session.destroy(); }
    }, LINK_BUDGET.pingMs);
    live.pinger.unref();
  }

  /** Serves the peer's requests on a tunnel where this side is the HTTP/2 server. */
  private serve(socket: import('node:tls').TLSSocket, fingerprint: string, serverId: string | undefined, pendingJoin?: string, onLinked?: () => void) {
    let linkId = serverId;
    // Before a join completes, the caller has proved nothing: one stream at a time, and a deadline.
    const server = http2.createServer({ maxSessionMemory: LINK_BUDGET.sessionMemoryMb, settings: { maxConcurrentStreams: linkId ? LINK_BUDGET.maxStreams : 1 } });
    server.on('sessionError', () => undefined);
    if (!linkId) setTimeout(() => { if (!linkId) socket.destroy(); }, LINK_BUDGET.handshakeMs).unref();
    server.on('session', session => {
      session.on('error', () => undefined);
      if (linkId) this.addServed(linkId, session);
      session.once('close', () => {
        if (!linkId) return;
        // A link is up only with both tunnels, so losing this one drops the other too (`dropTunnels`).
        if (this.live.get(linkId)?.served.delete(session)) this.dropTunnels(linkId);
        else this.changed();
      });
    });
    server.on('stream', guardCallback('link-http2-stream', (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => {
      // A stream the peer resets would otherwise raise an uncaught `ERR_HTTP2_STREAM_ERROR`.
      stream.on('error', () => undefined);
      if (stream.destroyed || stream.closed) return;
      const method = headers[':method'];
      if (method === 'CONNECT') {
        if (!linkId || !this.admits(linkId)) { if (respond(stream, { ':status': 403 })) stream.end(); return; }
        const authority = String(headers[':authority'] ?? '');
        if (authority.startsWith(LOOPBACK_AUTHORITY_PREFIX)) {
          const loopbackPort = parseLoopbackAuthority(authority);
          if (loopbackPort === undefined) { if (respond(stream, { ':status': 400 })) stream.end(); return; }
          const peerId = linkId;
          const live = this.liveOf(peerId);
          const target = net.createConnection({ host: '127.0.0.1', port: loopbackPort });
          live.streams.add(target);
          let connected = false;
          let responded = false;
          let ended = false;
          let connection: Duplex | undefined;
          const cleanup = () => {
            if (ended) return;
            ended = true;
            if (connection) live.streams.delete(connection);
            live.streams.delete(target);
            target.destroy();
            if (connection) connection.destroy();
            else if (!responded && !stream.destroyed && !stream.closed) stream.close();
          };
          target.once('error', () => {
            if (!connected && !responded) {
              responded = true;
              this.record(peerId, { at: new Date().toISOString(), method: 'CONNECT', path: `loopback:${loopbackPort}`, status: 502 });
              if (respond(stream, { ':status': 502 })) stream.end();
            }
            cleanup();
          });
          target.once('connect', () => {
            if (ended || stream.destroyed || stream.closed || !this.admits(peerId)) {
              if (!responded && !stream.destroyed && !stream.closed) {
                responded = true;
                if (respond(stream, { ':status': 403 })) stream.end();
              }
              cleanup();
              return;
            }
            connected = true;
            responded = true;
            if (!respond(stream, { ':status': 200 })) { cleanup(); return; }
            this.record(peerId, { at: new Date().toISOString(), method: 'CONNECT', path: `loopback:${loopbackPort}`, status: 200 });
            connection = plain(stream as unknown as Duplex);
            live.streams.add(connection);
            connection.once('close', cleanup);
            connection.once('error', cleanup);
            target.once('close', cleanup);
            connection.pipe(target).pipe(connection);
          });
          stream.once('close', cleanup);
          return;
        }
        // Older senders can still request the API. Keep the peer's own web UI reachable for upgrades.
        if (authority !== WEB_AUTHORITY && !this.compatible(this.records.get(linkId))) {
          if (respond(stream, { ':status': 409 })) stream.end();
          return;
        }
        if (!respond(stream, { ':status': 200 })) return;
        const connection = plain(stream as unknown as Duplex) as Duplex & { [LINK_SOCKET]?: string; [LINK_WEB_SOCKET]?: string };
        // A browser on the peer's machine: no link identity, or it would skip this server's sign-in.
        if (authority === WEB_AUTHORITY) connection[LINK_WEB_SOCKET] = linkId;
        else connection[LINK_SOCKET] = linkId;
        const live = this.liveOf(linkId);
        live.streams.add(connection);
        connection.once('close', () => live.streams.delete(connection));
        this.options.httpServer().emit('connection', connection);
        return;
      }
      return answerControl(stream, readBody(stream).then(async body => {
        const path = String(headers[':path'] ?? '');
        if (path === '/_link/join') {
          const joined = this.completeJoin(fingerprint, pendingJoin, body);
          linkId = joined.serverId;
          onLinked?.();
          const session = stream.session as http2.ServerHttp2Session | undefined;
          if (session && !session.destroyed && !session.closed) { session.settings({ maxConcurrentStreams: LINK_BUDGET.maxStreams }); this.addServed(linkId, session); }
          this.liveOf(linkId).transports.add(socket);
          return joined.reply;
        }
        if (!linkId) throw new AppError('LINK_REMOVED', 'This server is no longer linked with yours', 410);
        return this.handleControl(linkId, path, body);
      }));
    }, (_error, stream) => { if (!stream.destroyed) stream.destroy(); }));
    server.emit('connection', plain(socket));
  }

  private addServed(serverId: string, session: http2.ServerHttp2Session) {
    const live = this.liveOf(serverId);
    if (live.served.has(session)) return;
    live.served.add(session);
    this.changed();
  }

  private completeJoin(fingerprint: string, inviteId: string | undefined, body: Record<string, unknown>): { serverId: string; reply: Hello } {
    this.pruneInvites();
    const invite = inviteId ? this.invites.get(inviteId) : undefined;
    if (!invite || body.inviteId !== inviteId) throw new AppError('LINK_EXPIRED', 'The link string has expired or was already used; make a new one', 410);
    if (invite.peerFingerprint && !sameFingerprint(invite.peerFingerprint, fingerprint)) {
      throw new AppError('LINK_MISMATCH', 'The joining server does not match the approved fingerprint', 403);
    }
    if (!proofMatches(inviteProof(invite.key, invite.inviteId, this.identity.fingerprint, fingerprint), body.proof)) {
      throw new AppError('LINK_PROOF_INVALID', 'The link string does not match', 403);
    }
    const hello = parseHello(body);
    if (hello.serverId === this.options.serverId) throw new AppError('LINK_SELF', 'A server cannot link with itself', 400);
    // The joiner names its own id, so it may not take over another link's id or reuse a certificate pinned to one.
    const previous = this.records.get(hello.serverId);
    if (previous && !previous.removedByPeer) throw new AppError('LINK_EXISTS', `Already linked with ${this.displayName(previous)}`, 409, undefined, { name: this.displayName(previous) });
    if (this.byFingerprint(fingerprint)) throw new AppError('LINK_MISMATCH', 'This certificate is already linked under another server', 403);
    this.invites.delete(invite.inviteId);
    const record: StoredLink = {
      serverId: hello.serverId, name: hello.name,
      alias: this.uniqueAlias(hello.name, hello.serverId),
      ...(hello.platform ? { platform: hello.platform } : {}),
      transport: 'direct', address: '', dialer: false, peerFingerprint: fingerprint,
      inbound: invite.inbound, outbound: hello.inbound, createdAt: new Date().toISOString(), lastConnectedAt: new Date().toISOString(),
      version: hello.version, protocol: hello.protocol,
    };
    if (previous) { this.teardown(hello.serverId); this.store.audits.delete(hello.serverId); }
    this.records.set(record.serverId, record);
    this.save();
    this.changed();
    this.options.onSecurityEvent?.({ kind: 'link-added', serverId: record.serverId, name: record.name, detail: record.inbound ? 'inbound' : 'no-inbound' });
    return { serverId: record.serverId, reply: this.hello(record) };
  }

  private handleControl(serverId: string, path: string, body: Record<string, unknown>): unknown {
    const record = this.records.get(serverId);
    if (!record || record.removedByPeer) throw new AppError('LINK_REMOVED', 'This server is no longer linked with yours', 410);
    if (path === '/_link/web-login') return this.issueWebLogin(serverId);
    if (path === '/_link/hello') {
      const hello = parseHello(body);
      if (hello.serverId !== serverId) throw new AppError('LINK_MISMATCH', 'Identity does not match the paired certificate', 403);
      Object.assign(record, {
        name: hello.name, outbound: hello.inbound, version: hello.version, protocol: hello.protocol,
        ...(hello.platform ? { platform: hello.platform } : {}), lastConnectedAt: new Date().toISOString(),
      });
      this.save();
      this.changed();
      return this.hello(record);
    }
    if (path === '/_link/state') {
      let dirty = false;
      if (typeof body.inbound === 'boolean' && body.inbound !== record.outbound) { record.outbound = body.inbound; dirty = true; }
      if (typeof body.name === 'string' && body.name.trim()) {
        const nextName = body.name.trim().slice(0, LINK_BUDGET.nameChars);
        if (nextName !== record.name) { record.name = nextName; dirty = true; }
      }
      if (dirty) { this.save(); this.changed(); }
      return {};
    }
    if (path === '/_link/remove') {
      record.removedByPeer = true;
      record.outbound = false;
      this.save();
      this.options.onSecurityEvent?.({ kind: 'link-removed', serverId, name: this.displayName(record) });
      setImmediate(() => { this.teardown(serverId); this.changed(); });
      return {};
    }
    throw new AppError('LINK_CONTROL_UNKNOWN', 'Unknown link control request', 404);
  }

  private closeInbound(serverId: string) {
    const live = this.live.get(serverId);
    for (const stream of live?.streams ?? []) stream.destroy();
    emitSafe(this.revokers, 'link-revoke', serverId);
  }

  /** A link is up only with both tunnels: losing either drops both, and the dialing side dials again. */
  private dropTunnels(serverId: string) {
    if (!this.live.has(serverId)) return;
    this.teardownTunnels(serverId);
    this.changed();
    this.scheduleDial(serverId);
  }

  private teardownTunnels(serverId: string) {
    const live = this.live.get(serverId);
    if (!live) return;
    live.epoch++;
    clearInterval(live.pinger);
    live.client?.destroy();
    delete live.client;
    for (const session of live.served) session.destroy();
    live.served.clear();
    for (const stream of live.streams) stream.destroy();
    live.streams.clear();
    for (const transport of live.transports) transport.destroy();
    live.transports.clear();
  }

  private teardown(serverId: string) {
    this.webCodes.delete(serverId);
    const live = this.live.get(serverId);
    if (live) clearTimeout(live.retry);
    this.teardownTunnels(serverId);
    this.live.delete(serverId);
    emitSafe(this.revokers, 'link-revoke', serverId);
  }

  private liveOf(serverId: string): Live {
    let live = this.live.get(serverId);
    if (!live) { live = { served: new Set(), streams: new Set(), transports: new Set(), connecting: false, backoffMs: 0, missedPings: 0, epoch: 0 }; this.live.set(serverId, live); }
    return live;
  }

  private byFingerprint(fingerprint: string): StoredLink | undefined { return this.store.byFingerprint(fingerprint); }
  private require(serverId: string): StoredLink { return this.store.require(serverId); }

  private pruneInvites() {
    const now = Date.now();
    for (const [id, invite] of this.invites) if (invite.expiresAt <= now) this.invites.delete(id);
  }

  private changed() {
    this.syncWebPorts();
    emitSafe(this.listeners, 'link-change');
  }

  /** A loopback port for each link that may operate a peer able to tell a relayed browser from the link itself. */
  private syncWebPorts() {
    if (this.closed) return;
    const wanted = new Map<string, number | undefined>();
    for (const record of this.records.values()) if (relaysWeb(record)) wanted.set(record.serverId, record.webPort);
    this.webPorts.sync(wanted);
  }

  private save() { this.store.save(); }
}

function incompatibleProtocol(label: string) {
  return new AppError('LINK_INCOMPATIBLE', `${label} runs an incompatible Riffet protocol version`, 409);
}

function normalUrl(value: string): string {
  let url: URL;
  try { url = new URL(/^https?:\/\//i.test(value) ? value : `http://${value}`); }
  catch { throw new AppError('INVALID_LINK_URL', `Not an address: ${value}`, 400); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new AppError('INVALID_LINK_URL', 'The address must start with http:// or https://', 400);
  return url.origin;
}
