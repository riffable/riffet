import type http2 from 'node:http2';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import type { LinkAuditEntry, LinkInboundLevel } from '../../../../packages/contracts/src/index.js';
import { plain } from './tunnel.js';
import { parseLoopbackAuthority, respond } from './wire.js';

export type LoopbackTargetCheck =
  | { allowed: true }
  | { allowed: false; status: number; reason: string };

export interface LoopbackTargetOptions {
  selfPorts?: ReadonlySet<number>;
  blockedPorts?: ReadonlySet<number>;
  inboundLevel: LinkInboundLevel;
  compatible: boolean;
}

/** Parses a comma-separated port deny-list (defaults to `RIFFET_LINK_LOOPBACK_DENY_PORTS`, empty when unset). */
export function parseLoopbackDenyPorts(raw = process.env.RIFFET_LINK_LOOPBACK_DENY_PORTS): ReadonlySet<number> {
  const ports = new Set<number>();
  if (!raw) return ports;
  for (const token of raw.split(',')) {
    const trimmed = token.trim();
    if (!/^\d{1,5}$/.test(trimmed)) continue;
    const port = Number(trimmed);
    if (Number.isInteger(port) && port >= 1 && port <= 65_535) ports.add(port);
  }
  return ports;
}

/**
 * Decides whether a linked peer may open a loopback TCP CONNECT tunnel to `127.0.0.1:<port>`.
 *
 * Normal developer ports (3000, 5173, 8080, ...) pass with zero prompts when `inboundLevel === 'full'`,
 * while protocol mismatches, sub-`full` tiers, this Riffet server's own listening port(s), and any
 * operator-configured `RIFFET_LINK_LOOPBACK_DENY_PORTS` entries are blocked.
 */
export function checkLoopbackTarget(port: number, options: LoopbackTargetOptions): LoopbackTargetCheck {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    return { allowed: false, status: 400, reason: 'Invalid loopback port' };
  }
  if (!options.compatible) {
    return { allowed: false, status: 409, reason: 'Incompatible protocol version' };
  }
  if (options.inboundLevel !== 'full') {
    return { allowed: false, status: 403, reason: 'Loopback tunneling requires full inbound access' };
  }
  if (options.selfPorts?.has(port)) {
    return { allowed: false, status: 403, reason: 'Loopback tunneling to this server\'s own listening port is forbidden' };
  }
  const blocked = options.blockedPorts ?? parseLoopbackDenyPorts();
  if (blocked.has(port)) {
    return { allowed: false, status: 403, reason: `Loopback port ${port} is blocked by policy` };
  }
  return { allowed: true };
}

export interface ServeLoopbackOptions {
  stream: http2.ServerHttp2Stream;
  authority: string;
  peerId: string;
  streams: Set<Duplex>;
  inboundLevel: () => LinkInboundLevel;
  compatible: boolean;
  selfPorts?: () => ReadonlySet<number>;
  blockedPorts?: ReadonlySet<number>;
  record: (peerId: string, entry: LinkAuditEntry) => void;
}

/** Handles one `CONNECT riffet.loopback:<port>` stream on the serving side of a server link. */
export function serveLoopbackConnect(options: ServeLoopbackOptions): void {
  const { stream, authority, peerId, streams, record } = options;
  const loopbackPort = parseLoopbackAuthority(authority);
  if (loopbackPort === undefined) {
    if (respond(stream, { ':status': 400 })) stream.end();
    return;
  }
  const check = checkLoopbackTarget(loopbackPort, {
    ...(options.selfPorts ? { selfPorts: options.selfPorts() } : {}),
    ...(options.blockedPorts !== undefined ? { blockedPorts: options.blockedPorts } : {}),
    inboundLevel: options.inboundLevel(),
    compatible: options.compatible,
  });
  if (!check.allowed) {
    record(peerId, { at: new Date().toISOString(), method: 'CONNECT', path: `loopback:${loopbackPort}`, status: check.status });
    if (respond(stream, { ':status': check.status })) stream.end();
    return;
  }

  const target = net.createConnection({ host: '127.0.0.1', port: loopbackPort });
  streams.add(target);
  let connected = false;
  let responded = false;
  let ended = false;
  let connection: Duplex | undefined;

  const cleanup = () => {
    if (ended) return;
    ended = true;
    if (connection) streams.delete(connection);
    streams.delete(target);
    target.destroy();
    if (connection) connection.destroy();
    else if (!responded && !stream.destroyed && !stream.closed) stream.close();
  };

  target.once('error', () => {
    if (!connected && !responded) {
      responded = true;
      record(peerId, { at: new Date().toISOString(), method: 'CONNECT', path: `loopback:${loopbackPort}`, status: 502 });
      if (respond(stream, { ':status': 502 })) stream.end();
    }
    cleanup();
  });

  target.once('connect', () => {
    if (ended || stream.destroyed || stream.closed || options.inboundLevel() !== 'full') {
      if (!responded && !stream.destroyed && !stream.closed) {
        responded = true;
        record(peerId, { at: new Date().toISOString(), method: 'CONNECT', path: `loopback:${loopbackPort}`, status: 403 });
        if (respond(stream, { ':status': 403 })) stream.end();
      }
      cleanup();
      return;
    }
    connected = true;
    responded = true;
    if (!respond(stream, { ':status': 200 })) { cleanup(); return; }
    record(peerId, { at: new Date().toISOString(), method: 'CONNECT', path: `loopback:${loopbackPort}`, status: 200 });
    connection = plain(stream as unknown as Duplex);
    streams.add(connection);
    connection.once('close', cleanup);
    connection.once('error', cleanup);
    target.once('close', cleanup);
    connection.pipe(target).pipe(connection);
  });

  stream.once('close', cleanup);
}

/** Returns a ±20% uniformly jittered interval around `baseMs`, clamped to at least 1000ms. */
export function jitteredPingIntervalMs(baseMs: number, random: () => number = Math.random): number {
  const sample = Math.min(1, Math.max(0, random()));
  const jittered = Math.round(baseMs * (0.8 + 0.4 * sample));
  return Math.max(1000, jittered);
}
