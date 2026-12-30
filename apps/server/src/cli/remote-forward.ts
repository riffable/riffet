import type http from 'node:http';
import net from 'node:net';
import WebSocket from 'ws';
import { LINK_BUDGET } from '../../../../packages/contracts/src/index.js';
import type { Api } from './api.js';
import { CliError, UsageError } from './ui.js';

export interface LocalForwardSpec {
  bindHost: string;
  localPort: number;
  remoteHost: string;
  remotePort: number;
}

export interface SocksForwardSpec {
  bindHost: string;
  localPort: number;
}

export interface ForwardHandle {
  readonly label: string;
  readonly bindHost: string;
  readonly localPort: number;
  close(): Promise<void>;
}

const WS_HIGH_WATER = 1 * 1024 * 1024;
const WS_LOW_WATER = 256 * 1024;
const MAX_HANDSHAKE_BYTES = 512;

function splitColonTokens(raw: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let inBracket = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === '[') {
      if (inBracket) throw new UsageError(`Invalid forward specification: "${raw}"`);
      inBracket = true;
      continue;
    }
    if (ch === ']') {
      if (!inBracket) throw new UsageError(`Invalid forward specification: "${raw}"`);
      inBracket = false;
      continue;
    }
    if (ch === ':' && !inBracket) {
      tokens.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (inBracket) throw new UsageError(`Unclosed bracket in forward specification: "${raw}"`);
  tokens.push(current);
  return tokens;
}

function parsePort(raw: string, name: string, allowZero = false): number {
  const trimmed = raw.trim();
  if (!/^\d{1,5}$/.test(trimmed)) {
    throw new UsageError(`${name} must be a valid port number (got "${raw}")`);
  }
  const port = Number(trimmed);
  const min = allowZero ? 0 : 1;
  if (!Number.isInteger(port) || port < min || port > 65_535) {
    throw new UsageError(`${name} must be between ${min} and 65535 (got "${raw}")`);
  }
  return port;
}

function isPortString(raw: string): boolean {
  if (!/^\d{1,5}$/.test(raw.trim())) return false;
  const n = Number(raw.trim());
  return Number.isInteger(n) && n >= 0 && n <= 65_535;
}

function isLoopbackHost(host: string): boolean {
  const lower = host.trim().toLowerCase();
  if (lower === 'localhost' || lower === '::1') return true;
  if (/^127(?:\.\d{1,3}){3}$/.test(lower)) {
    return lower.split('.').every(part => Number(part) <= 255);
  }
  return false;
}

function assertRemoteLoopback(host: string, spec: string): string {
  const trimmed = host.trim();
  if (!isLoopbackHost(trimmed)) {
    throw new UsageError(
      `Unsupported remote host "${trimmed}" in -L ${spec}: Riffet port forwarding only connects to remote loopback (127.0.0.1 / localhost)`,
    );
  }
  return trimmed;
}

/**
 * Parses `-L` local port forward specs:
 * - `localPort:remotePort`
 * - `localPort:127.0.0.1:remotePort` (OpenSSH syntax)
 * - `bindHost:localPort:remotePort`
 * - `bindHost:localPort:127.0.0.1:remotePort` (OpenSSH syntax)
 */
export function parseLocalForward(spec: string): LocalForwardSpec {
  const trimmed = spec.trim();
  if (!trimmed) throw new UsageError('-L specification cannot be empty');
  const parts = splitColonTokens(trimmed);

  if (parts.length === 2) {
    return {
      bindHost: '127.0.0.1',
      localPort: parsePort(parts[0]!, 'localPort', true),
      remoteHost: '127.0.0.1',
      remotePort: parsePort(parts[1]!, 'remotePort', false),
    };
  }

  if (parts.length === 3) {
    // Disambiguate OpenSSH `localPort:remoteHost:remotePort` vs `bindHost:localPort:remotePort`.
    if (isPortString(parts[0]!) && !isPortString(parts[1]!)) {
      return {
        bindHost: '127.0.0.1',
        localPort: parsePort(parts[0]!, 'localPort', true),
        remoteHost: assertRemoteLoopback(parts[1]!, trimmed),
        remotePort: parsePort(parts[2]!, 'remotePort', false),
      };
    }
    const bindHost = parts[0]!.trim() || '127.0.0.1';
    return {
      bindHost,
      localPort: parsePort(parts[1]!, 'localPort', true),
      remoteHost: '127.0.0.1',
      remotePort: parsePort(parts[2]!, 'remotePort', false),
    };
  }

  if (parts.length === 4) {
    const bindHost = parts[0]!.trim() || '127.0.0.1';
    return {
      bindHost,
      localPort: parsePort(parts[1]!, 'localPort', true),
      remoteHost: assertRemoteLoopback(parts[2]!, trimmed),
      remotePort: parsePort(parts[3]!, 'remotePort', false),
    };
  }

  throw new UsageError(
    `Invalid -L specification "${spec}"`,
    ['Expected [bindHost:]localPort:remotePort or [bindHost:]localPort:127.0.0.1:remotePort'],
  );
}

/** Parses `-D` SOCKS5 dynamic forward specs (`[bindHost:]socksPort`). */
export function parseSocksForward(spec: string): SocksForwardSpec {
  const trimmed = spec.trim();
  if (!trimmed) throw new UsageError('-D specification cannot be empty');
  const parts = splitColonTokens(trimmed);
  if (parts.length === 1) {
    return { bindHost: '127.0.0.1', localPort: parsePort(parts[0]!, 'socksPort', true) };
  }
  if (parts.length === 2) {
    return {
      bindHost: parts[0]!.trim() || '127.0.0.1',
      localPort: parsePort(parts[1]!, 'socksPort', true),
    };
  }
  throw new UsageError(`Invalid -D specification "${spec}"`, ['Expected [bindHost:]socksPort']);
}

function loopbackWsUrl(client: Api, serverId: string, remotePort: number): URL {
  const url = new URL(`/api/links/${encodeURIComponent(serverId)}/loopback`, client.base);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('port', String(remotePort));
  return url;
}

function openLoopbackWebSocket(client: Api, serverId: string, remotePort: number): WebSocket {
  const ws = new WebSocket(loopbackWsUrl(client, serverId, remotePort), {
    headers: { ...client.authHeaders(), origin: client.base },
  });
  // Keep a persistent error sink so aborting a CONNECTING WebSocket never throws an uncaught 'error'.
  ws.on('error', () => undefined);
  return ws;
}

function rawDataToBuffer(data: WebSocket.RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

function bridgeTcpToWebSocket(tcp: net.Socket, ws: WebSocket, initialClientData?: Buffer): void {
  let closed = false;
  let tcpPaused = false;
  let wsPaused = false;
  const pendingToWs: Buffer[] = [];
  let pendingBytes = 0;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    pendingToWs.length = 0;
    tcp.off('data', onTcpData);
    tcp.off('drain', onTcpDrain);
    tcp.off('end', onTcpEnd);
    tcp.off('error', cleanup);
    tcp.off('close', cleanup);
    ws.off('open', onWsOpen);
    ws.off('message', onWsMessage);
    ws.off('close', cleanup);
    ws.off('error', cleanup);
    if (!tcp.destroyed) tcp.destroy();
    if (ws.readyState === WebSocket.OPEN) {
      try { ws.close(1000); } catch { /* already closed */ }
    } else if (ws.readyState === WebSocket.CONNECTING) {
      if (ws.listenerCount('error') === 0) ws.on('error', () => undefined);
      try { ws.close(1000); } catch { try { ws.terminate(); } catch { /* already closed */ } }
    }
  };

  const sendToWs = (buf: Buffer) => {
    if (closed || !buf.length) return;
    if (ws.readyState === WebSocket.CONNECTING) {
      pendingBytes += buf.length;
      if (pendingBytes > LINK_BUDGET.relayPendingBytes) {
        cleanup();
        return;
      }
      pendingToWs.push(buf);
      return;
    }
    if (ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount + buf.length > LINK_BUDGET.relayBufferBytes) {
      cleanup();
      return;
    }
    ws.send(buf, { binary: true }, () => {
      if (closed || !tcpPaused) return;
      if (ws.bufferedAmount <= WS_LOW_WATER) {
        tcpPaused = false;
        tcp.resume();
      }
    });
    if (!tcpPaused && ws.bufferedAmount >= WS_HIGH_WATER) {
      tcpPaused = true;
      tcp.pause();
    }
  };

  const onWsOpen = () => {
    if (closed) return;
    while (pendingToWs.length) {
      const next = pendingToWs.shift()!;
      pendingBytes = Math.max(0, pendingBytes - next.length);
      sendToWs(next);
    }
  };

  const onTcpData = (chunk: Buffer) => sendToWs(chunk);
  const onTcpDrain = () => {
    if (closed || !wsPaused) return;
    wsPaused = false;
    ws.resume?.();
  };
  const onTcpEnd = () => {
    if (closed) return;
    if (ws.readyState === WebSocket.OPEN) {
      try { ws.close(1000); } catch { /* already closed */ }
    }
    cleanup();
  };

  const onWsMessage = (raw: WebSocket.RawData) => {
    if (closed || tcp.destroyed) return;
    const buf = rawDataToBuffer(raw);
    if (!buf.length) return;
    if (!tcp.write(buf) && !wsPaused) {
      wsPaused = true;
      ws.pause?.();
    }
  };

  ws.once('open', onWsOpen);
  ws.on('message', onWsMessage);
  ws.once('close', cleanup);
  ws.once('error', cleanup);

  tcp.on('data', onTcpData);
  tcp.on('drain', onTcpDrain);
  tcp.once('end', onTcpEnd);
  tcp.once('error', cleanup);
  tcp.once('close', cleanup);

  if (initialClientData && initialClientData.length > 0) {
    sendToWs(initialClientData);
  }
}

function listenServer(server: net.Server, port: number, host: string): Promise<number> {
  return new Promise<number>((resolvePort, reject) => {
    const onError = (error: Error) => {
      server.off('listening', onListening);
      reject(new CliError(`Could not bind port forward on ${host}:${port}: ${error.message}`));
    };
    const onListening = () => {
      server.off('error', onError);
      const addr = server.address();
      resolvePort(typeof addr === 'object' && addr ? addr.port : port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

function closeServer(server: net.Server, sockets: Set<net.Socket>): Promise<void> {
  for (const socket of sockets) {
    if (!socket.destroyed) socket.destroy();
  }
  sockets.clear();
  return new Promise<void>(resolveClose => {
    server.close(() => resolveClose());
  });
}

/** Starts a local TCP listener forwarding every connection to remote `127.0.0.1:<remotePort>`. */
export async function startLocalForward(
  client: Api,
  serverId: string,
  spec: LocalForwardSpec,
): Promise<ForwardHandle> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer(tcp => {
    sockets.add(tcp);
    tcp.once('close', () => sockets.delete(tcp));
    const ws = openLoopbackWebSocket(client, serverId, spec.remotePort);
    bridgeTcpToWebSocket(tcp, ws);
  });

  const localPort = await listenServer(server, spec.localPort, spec.bindHost);
  return {
    label: `${spec.bindHost}:${localPort} -> ${spec.remoteHost}:${spec.remotePort}`,
    bindHost: spec.bindHost,
    localPort,
    close: () => closeServer(server, sockets),
  };
}

// --------------------------------------------------------------------------- RFC 1928 SOCKS5 proxy

function socks5Reply(rep: number, port = 0): Buffer {
  const buf = Buffer.alloc(10, 0);
  buf[0] = 0x05;
  buf[1] = rep;
  buf[2] = 0x00;
  buf[3] = 0x01; // IPv4 127.0.0.1
  if (rep === 0x00) {
    buf[4] = 127;
    buf[5] = 0;
    buf[6] = 0;
    buf[7] = 1;
    buf.writeUInt16BE(port & 0xffff, 8);
  }
  return buf;
}

function isIpv6Loopback(bytes: Buffer): boolean {
  // ::1
  let isColonColonOne = bytes[15] === 1;
  for (let i = 0; i < 15 && isColonColonOne; i++) {
    if (bytes[i] !== 0) isColonColonOne = false;
  }
  if (isColonColonOne) return true;
  // ::ffff:127.x.x.x
  for (let i = 0; i < 10; i++) if (bytes[i] !== 0) return false;
  return bytes[10] === 0xff && bytes[11] === 0xff && bytes[12] === 127;
}

interface ParsedSocksRequest {
  cmd: number;
  atyp: number;
  loopback: boolean;
  port: number;
  consumed: number;
}

/** Returns `undefined` when more bytes are needed, or the parsed SOCKS5 CONNECT request header. */
function tryParseSocksRequest(buf: Buffer): ParsedSocksRequest | undefined {
  if (buf.length < 4) return undefined;
  const cmd = buf[1]!;
  const atyp = buf[3]!;
  if (atyp === 0x01) {
    if (buf.length < 10) return undefined;
    const loopback = buf[4] === 127;
    const port = buf.readUInt16BE(8);
    return { cmd, atyp, loopback, port, consumed: 10 };
  }
  if (atyp === 0x03) {
    if (buf.length < 5) return undefined;
    const domainLen = buf[4]!;
    const total = 5 + domainLen + 2;
    if (buf.length < total) return undefined;
    const domain = buf.subarray(5, 5 + domainLen).toString('utf8');
    const port = buf.readUInt16BE(5 + domainLen);
    return { cmd, atyp, loopback: isLoopbackHost(domain), port, consumed: total };
  }
  if (atyp === 0x04) {
    if (buf.length < 22) return undefined;
    const loopback = isIpv6Loopback(buf.subarray(4, 20));
    const port = buf.readUInt16BE(20);
    return { cmd, atyp, loopback, port, consumed: 22 };
  }
  return { cmd, atyp, loopback: false, port: 0, consumed: 4 };
}

function handleSocksClient(client: Api, serverId: string, tcp: net.Socket): void {
  let stage: 'greeting' | 'request' | 'connecting' | 'done' = 'greeting';
  let buf: Buffer<ArrayBufferLike> = Buffer.alloc(0);

  const failAndEnd = (reply?: Buffer) => {
    if (stage === 'done') return;
    stage = 'done';
    tcp.off('data', onData);
    if (reply && !tcp.destroyed) {
      tcp.end(reply);
    } else if (!tcp.destroyed) {
      tcp.destroy();
    }
  };

  const onData = (chunk: Buffer) => {
    if (stage === 'done' || stage === 'connecting') return;
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    if (buf.length > MAX_HANDSHAKE_BYTES) {
      failAndEnd();
      return;
    }

    if (stage === 'greeting') {
      if (buf.length < 2) return;
      if (buf[0] !== 0x05) { failAndEnd(); return; }
      const nmethods = buf[1]!;
      if (buf.length < 2 + nmethods) return;
      const methods = buf.subarray(2, 2 + nmethods);
      buf = buf.subarray(2 + nmethods);
      if (!methods.includes(0x00)) {
        failAndEnd(Buffer.from([0x05, 0xff]));
        return;
      }
      tcp.write(Buffer.from([0x05, 0x00]));
      stage = 'request';
    }

    if (stage === 'request') {
      if (buf.length < 4) return;
      if (buf[0] !== 0x05) { failAndEnd(); return; }
      const req = tryParseSocksRequest(buf);
      if (!req) return;

      if (req.atyp !== 0x01 && req.atyp !== 0x03 && req.atyp !== 0x04) {
        failAndEnd(socks5Reply(0x08)); // Address type not supported
        return;
      }
      if (req.cmd !== 0x01) {
        failAndEnd(socks5Reply(0x07)); // Command not supported
        return;
      }
      if (!req.loopback) {
        failAndEnd(socks5Reply(0x02)); // Connection not allowed by ruleset
        return;
      }
      if (req.port < 1 || req.port > 65_535) {
        failAndEnd(socks5Reply(0x05)); // Connection refused
        return;
      }

      const trailing = buf.subarray(req.consumed);
      buf = Buffer.alloc(0);
      stage = 'connecting';
      tcp.off('data', onData);
      tcp.pause();

      const ws = openLoopbackWebSocket(client, serverId, req.port);
      let settled = false;

      const onOpen = () => {
        if (settled) return;
        settled = true;
        stage = 'done';
        ws.off('error', onPreOpenFail);
        ws.off('close', onPreOpenClose);
        ws.off('unexpected-response', onUnexpectedResponse);
        tcp.off('close', onTcpAbort);
        if (tcp.destroyed) {
          if (ws.listenerCount('error') === 0) ws.on('error', () => undefined);
          try { ws.close(1000); } catch { /* ignore */ }
          return;
        }
        tcp.write(socks5Reply(0x00, req.port));
        tcp.resume();
        bridgeTcpToWebSocket(tcp, ws, trailing.length ? trailing : undefined);
      };

      const onUnexpectedResponse = (_req: http.ClientRequest, res: http.IncomingMessage) => {
        if (settled) return;
        settled = true;
        ws.off('open', onOpen);
        ws.off('error', onPreOpenFail);
        ws.off('close', onPreOpenClose);
        tcp.off('close', onTcpAbort);
        const status = res.statusCode ?? 0;
        try { res.destroy(); } catch { /* ignore */ }
        if (ws.listenerCount('error') === 0) ws.on('error', () => undefined);
        try { ws.terminate(); } catch { /* ignore */ }
        const rep = status === 403 ? 0x02 : status === 502 || status === 503 ? 0x05 : 0x05;
        failAndEnd(socks5Reply(rep));
      };

      const onPreOpenFail = () => {
        if (settled) return;
        settled = true;
        ws.off('open', onOpen);
        ws.off('close', onPreOpenClose);
        ws.off('unexpected-response', onUnexpectedResponse);
        tcp.off('close', onTcpAbort);
        failAndEnd(socks5Reply(0x05));
      };

      const onPreOpenClose = (code: number) => {
        if (settled) return;
        settled = true;
        ws.off('open', onOpen);
        ws.off('error', onPreOpenFail);
        ws.off('unexpected-response', onUnexpectedResponse);
        tcp.off('close', onTcpAbort);
        failAndEnd(socks5Reply(code === 1008 || code === 4003 ? 0x02 : 0x05));
      };

      const onTcpAbort = () => {
        if (settled) return;
        settled = true;
        stage = 'done';
        ws.off('open', onOpen);
        ws.off('error', onPreOpenFail);
        ws.off('close', onPreOpenClose);
        ws.off('unexpected-response', onUnexpectedResponse);
        if (ws.listenerCount('error') === 0) ws.on('error', () => undefined);
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          try { ws.close(1000); } catch { try { ws.terminate(); } catch { /* ignore */ } }
        }
      };

      ws.once('open', onOpen);
      ws.once('unexpected-response', onUnexpectedResponse);
      ws.once('error', onPreOpenFail);
      ws.once('close', onPreOpenClose);
      tcp.once('close', onTcpAbort);
    }
  };

  tcp.on('data', onData);
  tcp.once('error', () => failAndEnd());
}

/** Starts a minimal RFC 1928 SOCKS5 proxy routing loopback targets over `/api/links/:serverId/loopback`. */
export async function startSocksForward(
  client: Api,
  serverId: string,
  spec: SocksForwardSpec,
): Promise<ForwardHandle> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer(tcp => {
    sockets.add(tcp);
    tcp.once('close', () => sockets.delete(tcp));
    handleSocksClient(client, serverId, tcp);
  });

  const localPort = await listenServer(server, spec.localPort, spec.bindHost);
  return {
    label: `SOCKS5 ${spec.bindHost}:${localPort} -> remote loopback`,
    bindHost: spec.bindHost,
    localPort,
    close: () => closeServer(server, sockets),
  };
}
