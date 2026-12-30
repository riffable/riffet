import { spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, randomBytes } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import WebSocket, { WebSocketServer } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GateRuntime,
  createGateTunnelBridge,
  dialRelayStream,
  dialStealthNoiseStream,
  generateX25519Keypair,
  isValidBase64UrlKey32,
  isValidHostPort,
  loadOrCreateGateIdentity,
  openGateLinkTransport,
  resolveGateJoin,
  validateGateConfig,
  wrapTcpWithNoiseIKpsk2,
  wsOverDuplex,
  type GateIdentity,
} from './gate-runtime.js';
import { decodeInvite, encodeInvite } from './invite.js';
import { deriveLinkPsk, gateExecutable } from './transport-gate.js';

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function makeTempDir(prefix = 'riffet-gate-rt-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function listenTcp(onConn: (socket: net.Socket) => void): Promise<{ server: net.Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer(onConn);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') { reject(new Error('unexpected address')); return; }
      cleanups.push(() => new Promise<void>(done => server.close(() => done())));
      resolve({ server, port: addr.port });
    });
  });
}

async function freeTcpPort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((res, rej) => { srv.once('error', rej); srv.listen(0, '127.0.0.1', () => res()); });
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise<void>(res => srv.close(() => res()));
  return port;
}

function freeUdpPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const sock = createSocket('udp4');
    sock.once('error', reject);
    sock.bind(0, '127.0.0.1', () => {
      const port = sock.address().port;
      sock.close(() => resolve(port));
    });
  });
}

describe('gate-runtime identity, validation & invites', () => {
  it('generates and persists a 0600 X25519 keypair in gate-key.json across reloads', () => {
    const dir = makeTempDir();
    const first = loadOrCreateGateIdentity(dir, { preferNative: false });
    expect(isValidBase64UrlKey32(first.privateKey)).toBe(true);
    expect(isValidBase64UrlKey32(first.publicKey)).toBe(true);

    const mode = statSync(join(dir, 'gate-key.json')).mode & 0o777;
    expect(mode).toBe(0o600);

    const second = loadOrCreateGateIdentity(dir, { preferNative: false });
    expect(second).toEqual(first);
  });

  it('validates host:port endpoints and LinkGateConfig strictly', () => {
    expect(isValidHostPort('127.0.0.1:4433')).toBe(true);
    expect(isValidHostPort('[::1]:4433')).toBe(true);
    expect(isValidHostPort('gate.example.com:443')).toBe(true);
    expect(isValidHostPort('127.0.0.1:0')).toBe(false);
    expect(isValidHostPort('127.0.0.1:70000')).toBe(false);
    expect(isValidHostPort('127.0.0.1')).toBe(false);
    expect(isValidHostPort('bad host:4433')).toBe(false);

    const kp = generateX25519Keypair();
    const valid = validateGateConfig({
      mode: 'udp',
      endpoint: '127.0.0.1:4433',
      peerStaticPub: kp.publicKey,
      fallbackUrl: 'https://example.com:4337/ignored',
    });
    expect(valid).toEqual({
      mode: 'udp',
      endpoint: '127.0.0.1:4433',
      peerStaticPub: kp.publicKey,
      fallbackUrl: 'https://example.com:4337',
    });

    expect(() => validateGateConfig({ mode: 'quic', endpoint: '127.0.0.1:4433', peerStaticPub: kp.publicKey })).toThrow(/mode/);
    expect(() => validateGateConfig({ mode: 'udp', endpoint: 'nope', peerStaticPub: kp.publicKey })).toThrow(/endpoint/);
    expect(() => validateGateConfig({ mode: 'udp', endpoint: '127.0.0.1:4433', peerStaticPub: 'short' })).toThrow(/peerStaticPub/);
  });

  it('preserves 100% backward compatibility on riffet-link:v1 invites with and without gate', () => {
    const base = {
      url: 'http://127.0.0.1:4337',
      serverId: '00000000-0000-4000-8000-000000000001',
      name: 'peer-a',
      fingerprint: 'AA:BB',
      inviteId: 'inv-1',
      key: randomBytes(32).toString('base64url'),
      expiresAt: Date.now() + 60_000,
    };
    const legacy = decodeInvite(encodeInvite(base));
    expect(legacy).toEqual(base);
    expect(legacy.gate).toBeUndefined();

    const kp = generateX25519Keypair();
    const withGate = decodeInvite(encodeInvite({
      ...base,
      gate: { mode: 'udp', endpoint: '127.0.0.1:4433', staticPub: kp.publicKey },
    }));
    expect(withGate.gate).toEqual({ mode: 'udp', endpoint: '127.0.0.1:4433', staticPub: kp.publicKey });

    const resolved = resolveGateJoin(withGate, {});
    expect(resolved.gate).toEqual({
      mode: 'udp',
      endpoint: '127.0.0.1:4433',
      peerStaticPub: kp.publicKey,
      fallbackUrl: 'http://127.0.0.1:4337',
    });
    expect(resolved.gatePsk).toBe(deriveLinkPsk(base.key));
  });

  it('writes 0600 gate-server.json allowlist and tracks active peer count', () => {
    const dir = makeTempDir();
    const peerA = generateX25519Keypair();
    const peerB = generateX25519Keypair();
    const pskA = deriveLinkPsk(randomBytes(32).toString('base64url'));
    const pskB = deriveLinkPsk(randomBytes(32).toString('base64url'));

    const runtime = new GateRuntime({ stateDir: dir, backendPort: () => 4337 });
    cleanups.push(() => runtime.close());
    runtime.syncPeers([
      {
        serverId: 's1', name: 'a', transport: 'gate', address: '', dialer: false, peerFingerprint: 'AA',
        inbound: true, outbound: true, createdAt: new Date().toISOString(),
        gate: { mode: 'udp', endpoint: '', peerStaticPub: peerA.publicKey }, gatePsk: pskA,
      },
      {
        serverId: 's2', name: 'b', transport: 'gate', address: '', dialer: false, peerFingerprint: 'BB',
        inbound: true, outbound: true, createdAt: new Date().toISOString(), removedByPeer: true,
        gate: { mode: 'udp', endpoint: '', peerStaticPub: peerB.publicKey }, gatePsk: pskB,
      },
    ]);

    expect(runtime.status().peers).toBe(1);
    const cfgPath = join(dir, 'gate-server.json');
    expect(statSync(cfgPath).mode & 0o777).toBe(0o600);
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as { privateKey: string; peers: Array<{ publicKey: string; psk: string }> };
    expect(cfg.privateKey).toBe(runtime.getIdentity().privateKey);
    expect(cfg.peers).toEqual([{ publicKey: peerA.publicKey, psk: pskA }]);
  });

  it('falls back transparently to WebSocket when gate UDP fails and fallbackUrl is configured', async () => {
    const dir = makeTempDir();
    const selfId = generateX25519Keypair();
    const peerId = generateX25519Keypair();
    const psk = deriveLinkPsk(randomBytes(32).toString('base64url'));
    const [wsA, wsB] = duplexPair();
    cleanups.push(() => { wsA.destroy(); wsB.destroy(); });

    const fallbackFactory = vi.fn(async () => wsA);
    const onFallback = vi.fn();

    const stream = await openGateLinkTransport(
      {
        serverId: 'peer-fallback',
        address: '127.0.0.1:1',
        gate: { mode: 'udp', endpoint: '127.0.0.1:1', peerStaticPub: peerId.publicKey, fallbackUrl: 'http://127.0.0.1:4337' },
        gatePsk: psk,
      },
      'primary',
      undefined,
      selfId,
      fallbackFactory,
      { stateDir: dir, bin: '/nonexistent/riffet-gate', fallbackAfterMs: 150, onFallback },
    );

    expect(stream).toBe(wsA);
    expect(fallbackFactory).toHaveBeenCalledWith('http://127.0.0.1:4337');
    expect(onFallback).toHaveBeenCalledTimes(1);
  });

  it('reports actionable errors when gate is misconfigured or binary is absent without fallback', async () => {
    const dir = makeTempDir();
    const selfId = generateX25519Keypair();
    const peerId = generateX25519Keypair();
    const psk = deriveLinkPsk(randomBytes(32).toString('base64url'));

    await expect(openGateLinkTransport(
      { serverId: 'bad', address: '', gate: { mode: 'udp', endpoint: '127.0.0.1:4433', peerStaticPub: peerId.publicKey } },
      'primary', undefined, selfId, async () => duplexPair()[0],
      { stateDir: dir },
    )).rejects.toThrow(/PSK/i);

    const runtime = new GateRuntime({ stateDir: dir, backendPort: () => 4337, bin: '/nonexistent/riffet-gate' });
    cleanups.push(() => runtime.close());
    await expect(runtime.startListener({ mode: 'stealth', listenAddr: '127.0.0.1:9999' })).rejects.toThrow(/fallbackAddr/i);
  });

  it('bridge rejects non-tunnel HTTP requests with 403 and forwards /api/links/tunnel WS with x-forwarded-for', async () => {
    let httpHits = 0;
    let seenHeaders: http.IncomingHttpHeaders | undefined;
    let seenUrl: string | undefined;
    const backend = http.createServer((_req, res) => {
      httpHits += 1;
      res.writeHead(200);
      res.end('should-never-reach');
    });
    const wss = new WebSocketServer({ server: backend, path: '/api/links/tunnel' });
    wss.on('connection', (ws, req) => {
      seenHeaders = req.headers;
      seenUrl = req.url;
      ws.on('message', data => ws.send(`OK:${data.toString()}`));
    });
    await new Promise<void>(res => backend.listen(0, '127.0.0.1', () => res()));
    const backendPort = (backend.address() as net.AddressInfo).port;
    cleanups.push(() => new Promise<void>(res => { wss.close(); backend.close(() => res()); }));

    const bridge = await createGateTunnelBridge(() => backendPort);
    cleanups.push(() => bridge.close());

    const rawHttp = (rawReq: string) => new Promise<string>((resolve, reject) => {
      const sock = net.connect(bridge.port, '127.0.0.1', () => sock.write(rawReq));
      let out = '';
      sock.on('data', c => { out += c.toString('utf8'); });
      sock.once('end', () => resolve(out));
      sock.once('close', () => resolve(out));
      sock.once('error', reject);
    });

    for (const req of [
      'GET /api/auth/status HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n',
      'GET /api/links HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n',
      'POST /api/remote/exec HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 2\r\n\r\n{}',
      'GET /api/links/tunnel HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n',
      'GET /api/links/tunnel?role=primary&evil=1 HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
      'GET /api/links/tunnel/../auth/status HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
    ]) {
      const resp = await rawHttp(req);
      expect(resp).toContain('HTTP/1.1 403 Forbidden');
    }
    expect(httpHits).toBe(0);

    // Allowed WebSocket upgrade succeeds, injects x-forwarded-for, and strips spoofed auth/link headers.
    const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}/api/links/tunnel?role=primary`, {
      headers: { cookie: 'cw_session=forged', 'x-riffet-link': 'forged', authorization: 'Bearer forged' },
    });
    cleanups.push(() => ws.terminate());
    const reply = await new Promise<string>((resolve, reject) => {
      ws.once('open', () => ws.send('bridge-ok'));
      ws.once('message', d => resolve(String(d)));
      ws.once('error', reject);
    });
    expect(reply).toBe('OK:bridge-ok');
    expect(seenUrl).toBe('/api/links/tunnel?role=primary');
    expect(seenHeaders?.['x-forwarded-for']).toBe('gate-tunnel');
    expect(seenHeaders?.cookie).toBeUndefined();
    expect(seenHeaders?.authorization).toBeUndefined();
    expect(seenHeaders?.['x-riffet-link']).toBeUndefined();
  });

  // Minimal pure-Node Noise_IKpsk2 responder for deterministic unit tests (backpressure, EOF, relay).
  async function runNoiseResponder(socket: net.Socket, serverId: GateIdentity, pskB64: string) {
    const PKCS8 = Buffer.from('302e020100300506032b656e04220420', 'hex');
    const SPKI = Buffer.from('302a300506032b656e032100', 'hex');
    const b2s = (...parts: Uint8Array[]) => { const h = createHash('blake2s256'); for (const p of parts) h.update(p); return h.digest(); };
    const hmac = (k: Buffer, ...parts: Uint8Array[]) => { const m = createHmac('blake2s256', k); for (const p of parts) m.update(p); return m.digest(); };
    const hkdf2 = (ck: Buffer, ikm: Buffer): [Buffer, Buffer] => { const t = hmac(ck, ikm); const o1 = hmac(t, Buffer.from([1])); return [o1, hmac(t, o1, Buffer.from([2]))]; };
    const hkdf3 = (ck: Buffer, ikm: Buffer): [Buffer, Buffer, Buffer] => { const t = hmac(ck, ikm); const o1 = hmac(t, Buffer.from([1])); const o2 = hmac(t, o1, Buffer.from([2])); return [o1, o2, hmac(t, o2, Buffer.from([3]))]; };
    const dh = (priv: Buffer, pub: Buffer) => diffieHellman({
      privateKey: createPrivateKey({ key: Buffer.concat([PKCS8, priv]), format: 'der', type: 'pkcs8' }),
      publicKey: createPublicKey({ key: Buffer.concat([SPKI, pub]), format: 'der', type: 'spki' }),
    });
    const nonce = (n: bigint) => { const b = Buffer.alloc(12); b.writeBigUInt64LE(n, 4); return b; };
    const enc = (k: Buffer, n: bigint, ad: Buffer, pt: Buffer) => {
      const c = createCipheriv('chacha20-poly1305', k, nonce(n), { authTagLength: 16 });
      if (ad.length) c.setAAD(ad, { plaintextLength: pt.length });
      return Buffer.concat([c.update(pt), c.final(), c.getAuthTag()]);
    };
    const dec = (k: Buffer, n: bigint, ad: Buffer, ct: Buffer) => {
      const d = createDecipheriv('chacha20-poly1305', k, nonce(n), { authTagLength: 16 });
      if (ad.length) d.setAAD(ad, { plaintextLength: ct.length - 16 });
      d.setAuthTag(ct.subarray(ct.length - 16));
      return Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
    };
    const frameMsg = (payload: Buffer) => { const b = Buffer.allocUnsafe(2 + payload.length); b.writeUInt16BE(payload.length, 0); payload.copy(b, 2); return b; };
    const padData = (data: Buffer) => { const b = Buffer.alloc(Math.max(64, Math.ceil((3 + data.length) / 256) * 256)); b[0] = 0x01; b.writeUInt16BE(data.length, 1); data.copy(b, 3); return b; };

    let buf = Buffer.alloc(0);
    const readFrame = () => new Promise<Buffer>((resolve, reject) => {
      const tryPop = () => {
        if (buf.length < 2) return false;
        const len = buf.readUInt16BE(0);
        if (buf.length < 2 + len) return false;
        const out = buf.subarray(2, 2 + len);
        buf = buf.subarray(2 + len);
        cleanup();
        resolve(out);
        return true;
      };
      const onData = (c: Buffer) => { buf = buf.length ? Buffer.concat([buf, c]) : c; tryPop(); };
      const onErr = (e: Error) => { cleanup(); reject(e); };
      const onEnd = () => { cleanup(); reject(new Error('EOF')); };
      const cleanup = () => { socket.off('data', onData); socket.off('error', onErr); socket.off('end', onEnd); };
      if (!tryPop()) { socket.on('data', onData); socket.once('error', onErr); socket.once('end', onEnd); }
    });

    const msg1 = await readFrame();
    const sPriv = Buffer.from(serverId.privateKey, 'base64url');
    const sPub = Buffer.from(serverId.publicKey, 'base64url');
    const psk = Buffer.from(pskB64, 'base64url');
    let h = b2s(Buffer.from('Noise_IKpsk2_25519_ChaChaPoly_BLAKE2s', 'utf8')), ck = h, cKey: Buffer | undefined, cNonce = 0n;
    const mixHash = (d: Buffer) => { h = b2s(h, d); };
    const mixKey = (ikm: Buffer) => { [ck, cKey] = hkdf2(ck, ikm); cNonce = 0n; };
    const mixKeyAndHash = (ikm: Buffer) => { const [nck, th, tk] = hkdf3(ck, ikm); ck = nck; mixHash(th); cKey = tk; cNonce = 0n; };
    const decHash = (ct: Buffer) => { const pt = cKey ? dec(cKey, cNonce++, h, ct) : ct; mixHash(ct); return pt; };
    const encHash = (pt: Buffer) => { const ct = cKey ? enc(cKey, cNonce++, h, pt) : pt; mixHash(ct); return ct; };

    mixHash(Buffer.from('riffet-gate-v1', 'utf8')); mixHash(sPub);
    const re = msg1.subarray(0, 32);
    mixHash(re); mixKey(dh(sPriv, re));
    const rs = decHash(msg1.subarray(32, 80));
    mixKey(dh(sPriv, rs));
    decHash(msg1.subarray(80));

    const eph = generateX25519Keypair();
    const ePriv = Buffer.from(eph.privateKey, 'base64url'), ePub = Buffer.from(eph.publicKey, 'base64url');
    mixHash(ePub); mixKey(dh(ePriv, re)); mixKey(dh(ePriv, rs)); mixKeyAndHash(psk);
    socket.write(frameMsg(Buffer.concat([ePub, encHash(Buffer.from('ok'))])));

    const [recvKey, sendKey] = hkdf2(ck, Buffer.alloc(0));
    let sendNonce = 0n, recvNonce = 0n;
    return {
      peerPub: rs.toString('base64url'),
      encodeDataFrame: (payload: Buffer) => frameMsg(enc(sendKey, sendNonce++, Buffer.alloc(0), padData(payload))),
      readData: async () => {
        const ct = await readFrame();
        const pt = dec(recvKey, recvNonce++, Buffer.alloc(0), ct);
        return pt.subarray(3, 3 + pt.readUInt16BE(1));
      },
    };
  }

  it('wrapTcpWithNoiseIKpsk2 drains backpressured multi-frame bursts without deadlock or EOF truncation', async () => {
    const serverId = generateX25519Keypair();
    const clientId = generateX25519Keypair();
    const psk = deriveLinkPsk(randomBytes(32).toString('base64url'));

    const expectedChunks = Array.from({ length: 16 }, (_, i) => Buffer.alloc(10 * 1024, (i + 1) & 0xff));
    const expectedTotal = Buffer.concat(expectedChunks);

    const srv = await listenTcp(sock => {
      void runNoiseResponder(sock, serverId, psk).then(async resp => {
        expect(resp.peerPub).toBe(clientId.publicKey);
        // Send all 16 encrypted frames (160 KiB > Duplex 16 KiB highWaterMark) in one burst and close immediately.
        const burst = Buffer.concat(expectedChunks.map(c => resp.encodeDataFrame(c)));
        sock.end(burst);
      }).catch(() => sock.destroy());
    });

    const clientSock = await new Promise<net.Socket>((res, rej) => {
      const s = net.connect(srv.port, '127.0.0.1', () => res(s));
      s.once('error', rej);
    });
    const stream = await wrapTcpWithNoiseIKpsk2(clientSock, clientId.privateKey, serverId.publicKey, psk, 3_000);
    cleanups.push(() => { if (!stream.destroyed) stream.destroy(); });

    // Consume slowly to trigger repeated push() === false backpressure pauses while socket already hit FIN.
    const received: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      stream.on('error', reject);
      stream.on('end', () => resolve());
      const pull = () => {
        const chunk = stream.read(4096) as Buffer | null;
        if (chunk) {
          received.push(chunk);
          setTimeout(pull, 2);
        } else if (!stream.readableEnded) {
          stream.once('readable', pull);
        }
      };
      setTimeout(pull, 30);
    });

    expect(Buffer.concat(received).equals(expectedTotal)).toBe(true);
  });

  it('wraps relay mode in Noise_IKpsk2 so zero plaintext crosses the blind relay and authenticates peerStaticPub', async () => {
    const dir = makeTempDir('riffet-relay-noise-');
    const serverId = generateX25519Keypair();
    const clientId = generateX25519Keypair();
    const wrongId = generateX25519Keypair();
    const psk = deriveLinkPsk(randomBytes(32).toString('base64url'));

    // Minimal in-process blind relay with wiretap capturing every byte after the 32-byte rendezvous token.
    const pending = new Map<string, net.Socket>();
    const wireBytes: Buffer[] = [];
    const relaySrv = await listenTcp(sock => {
      let buf = Buffer.alloc(0);
      const onData = (c: Buffer) => {
        buf = Buffer.concat([buf, c]);
        if (buf.length < 32) return;
        sock.off('data', onData);
        const token = buf.subarray(0, 32).toString('hex');
        const rest = buf.subarray(32);
        const other = pending.get(token);
        if (!other) {
          pending.set(token, sock);
          if (rest.length) sock.unshift(rest);
          return;
        }
        pending.delete(token);
        const tap = (src: net.Socket, dst: net.Socket) => {
          src.on('data', chunk => { wireBytes.push(Buffer.from(chunk)); dst.write(chunk); });
          src.once('end', () => dst.end());
        };
        if (rest.length) { wireBytes.push(Buffer.from(rest)); other.write(rest); }
        tap(sock, other);
        tap(other, sock);
      };
      sock.on('data', onData);
    });

    // Responder peer dials the blind relay on slot 7 and runs Noise_IKpsk2 responder.
    const responderTask = dialRelayStream(`127.0.0.1:${relaySrv.port}`, psk, 7, 2_000).then(async sock => {
      cleanups.push(() => { sock.destroy(); });
      const resp = await runNoiseResponder(sock, serverId, psk);
      const msg = await resp.readData();
      sock.write(resp.encodeDataFrame(Buffer.concat([Buffer.from('NOISE-RELAY:'), msg])));
    });

    const secretMarker = 'TOP-SECRET-RELAY-PLAINTEXT-CHECK';
    const stream = await openGateLinkTransport(
      {
        serverId: 'relay-peer',
        address: `127.0.0.1:${relaySrv.port}`,
        gate: { mode: 'relay', endpoint: `127.0.0.1:${relaySrv.port}`, peerStaticPub: serverId.publicKey, relaySlot: 7 },
        gatePsk: psk,
      },
      'primary',
      undefined,
      clientId,
      async () => duplexPair()[0],
      { stateDir: dir, upgradeWs: false, fallbackAfterMs: 3_000 },
    );
    cleanups.push(() => { if (!stream.destroyed) stream.destroy(); });

    const reply = await new Promise<string>((resolve, reject) => {
      stream.once('data', c => resolve(Buffer.from(c).toString('utf8')));
      stream.once('error', reject);
      stream.write(secretMarker);
    });
    await responderTask;
    expect(reply).toBe(`NOISE-RELAY:${secretMarker}`);
    const tapped = Buffer.concat(wireBytes);
    expect(tapped.length).toBeGreaterThan(secretMarker.length);
    expect(tapped.includes(Buffer.from(secretMarker))).toBe(false);
    expect(tapped.includes(Buffer.from('NOISE-RELAY:'))).toBe(false);

    // Wrong peerStaticPub fails Noise authentication over relay.
    const badResponder = dialRelayStream(`127.0.0.1:${relaySrv.port}`, psk, 9, 2_000).then(async sock => {
      cleanups.push(() => { sock.destroy(); });
      await runNoiseResponder(sock, serverId, psk).catch(() => { sock.destroy(); });
    });
    await expect(openGateLinkTransport(
      {
        serverId: 'relay-wrong-pub',
        address: `127.0.0.1:${relaySrv.port}`,
        gate: { mode: 'relay', endpoint: `127.0.0.1:${relaySrv.port}`, peerStaticPub: wrongId.publicKey, relaySlot: 9 },
        gatePsk: psk,
      },
      'primary',
      undefined,
      clientId,
      async () => duplexPair()[0],
      { stateDir: dir, upgradeWs: false, fallbackAfterMs: 500 },
    )).rejects.toThrow();
    await badResponder;
  });
});

describe('gate-runtime live native riffet-gate integration', () => {
  const bin = gateExecutable();

  it.skipIf(!bin)('interoperates pure-Node X25519 keypair with live riffet-gate udp-server and WebSocket upgrade', async () => {
    const serverDir = makeTempDir('riffet-gate-srv-');
    const clientDir = makeTempDir('riffet-gate-cli-');

    // Pure-Node X25519 client identity proves 100% compatibility with Rust x25519-dalek.
    const clientIdentity = loadOrCreateGateIdentity(clientDir, { preferNative: false });
    const psk = deriveLinkPsk(randomBytes(32).toString('base64url'));

    // Minimal HTTP + WebSocket /api/links/tunnel backend on loopback
    const httpSrv = http.createServer();
    const wss = new WebSocketServer({ server: httpSrv, path: '/api/links/tunnel' });
    wss.on('connection', (ws, req) => {
      ws.on('message', data => ws.send(`TUNNEL(${req.url}):${data.toString()}`));
    });
    await new Promise<void>(res => httpSrv.listen(0, '127.0.0.1', () => res()));
    const httpPort = (httpSrv.address() as net.AddressInfo).port;
    cleanups.push(() => new Promise<void>(res => { wss.close(); httpSrv.close(() => res()); }));

    const udpPort = await freeUdpPort();
    const runtime = new GateRuntime({ stateDir: serverDir, backendPort: () => httpPort, bin: bin! });
    cleanups.push(() => runtime.close());

    runtime.syncPeers([{
      serverId: 'client-1', name: 'cli', transport: 'gate', address: '', dialer: false, peerFingerprint: 'AA',
      inbound: true, outbound: true, createdAt: new Date().toISOString(),
      gate: { mode: 'udp', endpoint: '', peerStaticPub: clientIdentity.publicKey }, gatePsk: psk,
    }]);

    const status = await runtime.startListener({ mode: 'udp', listenAddr: `127.0.0.1:${udpPort}` });
    expect(status.runningMode).toBe('udp');
    expect(status.listenAddr).toBe(`127.0.0.1:${udpPort}`);
    expect(status.peers).toBe(1);
    expect(runtime.gateListenPort()).toBe(udpPort);
    expect(runtime.gateListenPorts()).toContain(udpPort);
    expect(runtime.gateListenPorts().length).toBeGreaterThanOrEqual(2);

    const fallback = vi.fn(async () => duplexPair()[0]);
    const fallbackReasons: string[] = [];
    const stream = await openGateLinkTransport(
      {
        serverId: 'server-1',
        address: `127.0.0.1:${udpPort}`,
        gate: { mode: 'udp', endpoint: `127.0.0.1:${udpPort}`, peerStaticPub: runtime.staticPub(), fallbackUrl: `http://127.0.0.1:${httpPort}` },
        gatePsk: psk,
      },
      'primary',
      'join-xyz',
      clientIdentity,
      fallback,
      { stateDir: clientDir, bin: bin!, fallbackAfterMs: 2_500, onFallback: err => fallbackReasons.push(err.message) },
    );
    cleanups.push(() => { if (!stream.destroyed) stream.destroy(); });

    // Ephemeral client config file must be unlinked immediately once udp-client is ready.
    const clientsDir = join(clientDir, 'gate-clients');
    expect(existsSync(clientsDir) ? readdirSync(clientsDir) : []).toEqual([]);

    expect(fallbackReasons).toEqual([]);
    expect(fallback).not.toHaveBeenCalled();

    const reply = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WS over UDP gate timed out')), 3_000);
      stream.once('data', chunk => { clearTimeout(timer); resolve(Buffer.from(chunk).toString('utf8')); });
      stream.once('error', err => { clearTimeout(timer); reject(err); });
      stream.write('hello-udp-ws');
    });
    expect(reply).toBe('TUNNEL(/api/links/tunnel?role=primary&join=join-xyz):hello-udp-ws');

    stream.destroy();
    const stopped = await runtime.stopListener();
    expect(stopped.runningMode).toBeUndefined();
    expect(runtime.gateListenPort()).toBeUndefined();
    expect(runtime.gateListenPorts()).toEqual([]);
  });

  it.skipIf(!bin)('falls back cleanly to WebSocket when real riffet-gate udp-client times out on silent-drop port', async () => {
    const clientDir = makeTempDir('riffet-gate-timeout-');
    const clientIdentity = generateX25519Keypair();
    const serverIdentity = generateX25519Keypair();
    const psk = deriveLinkPsk(randomBytes(32).toString('base64url'));
    const silentPort = await freeUdpPort();
    const [wsA, wsB] = duplexPair();
    cleanups.push(() => { wsA.destroy(); wsB.destroy(); });

    const fallback = vi.fn(async () => wsA);
    const reasons: string[] = [];
    const stream = await openGateLinkTransport(
      {
        serverId: 'silent-peer',
        address: `127.0.0.1:${silentPort}`,
        gate: { mode: 'udp', endpoint: `127.0.0.1:${silentPort}`, peerStaticPub: serverIdentity.publicKey, fallbackUrl: 'http://127.0.0.1:4337' },
        gatePsk: psk,
      },
      'primary',
      undefined,
      clientIdentity,
      fallback,
      { stateDir: clientDir, bin: bin!, fallbackAfterMs: 250, onFallback: err => reasons.push(err.message) },
    );

    expect(stream).toBe(wsA);
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(reasons[0]).toMatch(/timed out|exited/i);
  });

  it.skipIf(!bin)('connects Node dialStealthNoiseStream live to Rust stealth-server with bridge 403 guard while plain HTTP hits fallback', async () => {
    const serverDir = makeTempDir('riffet-gate-stealth-srv-');
    const clientIdentity = generateX25519Keypair();
    const psk = deriveLinkPsk(randomBytes(32).toString('base64url'));

    const fallbackSrv = await listenTcp(sock => {
      sock.once('data', () => sock.end('HTTP/1.1 200 OK\r\nContent-Length: 7\r\nConnection: close\r\n\r\ndecoyok'));
    });
    let nonTunnelHits = 0;
    let seenForwardedFor: string | undefined;
    const backendSrv = http.createServer((_req, res) => {
      nonTunnelHits += 1;
      res.writeHead(200);
      res.end('leaked');
    });
    const wss = new WebSocketServer({ server: backendSrv, path: '/api/links/tunnel' });
    wss.on('connection', (ws, req) => {
      seenForwardedFor = String(req.headers['x-forwarded-for'] ?? '');
      ws.on('message', chunk => ws.send(`STEALTH(${req.url}):${chunk.toString()}`));
    });
    await new Promise<void>(res => backendSrv.listen(0, '127.0.0.1', () => res()));
    const backendPort = (backendSrv.address() as net.AddressInfo).port;
    cleanups.push(() => new Promise<void>(res => { wss.close(); backendSrv.close(() => res()); }));
    const listenPort = await freeTcpPort();

    const runtime = new GateRuntime({ stateDir: serverDir, backendPort: () => backendPort, bin: bin! });
    cleanups.push(() => runtime.close());
    runtime.syncPeers([{
      serverId: 'c1', name: 'cli', transport: 'gate', address: '', dialer: false, peerFingerprint: 'AA',
      inbound: true, outbound: true, createdAt: new Date().toISOString(),
      gate: { mode: 'stealth', endpoint: '', peerStaticPub: clientIdentity.publicKey }, gatePsk: psk,
    }]);
    await runtime.startListener({
      mode: 'stealth',
      listenAddr: `127.0.0.1:${listenPort}`,
      fallbackAddr: `127.0.0.1:${fallbackSrv.port}`,
    });

    // 1. Plain HTTP hits decoy fallback
    const decoy = await new Promise<string>((resolve, reject) => {
      const sock = net.connect(listenPort, '127.0.0.1', () => sock.write('GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
      let out = '';
      sock.on('data', c => { out += c.toString('utf8'); });
      sock.once('end', () => resolve(out));
      sock.once('error', reject);
    });
    expect(decoy).toContain('decoyok');

    // 2. Authenticated Noise stream sending non-tunnel HTTP request is blocked by the bridge with 403
    const probeStream = await dialStealthNoiseStream(`127.0.0.1:${listenPort}`, clientIdentity, runtime.staticPub(), psk, 3_000);
    cleanups.push(() => { if (!probeStream.destroyed) probeStream.destroy(); });
    const blockedResp = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('bridge 403 probe timed out')), 3_000);
      let out = '';
      probeStream.on('data', c => { out += Buffer.from(c).toString('utf8'); });
      probeStream.once('end', () => { clearTimeout(timer); resolve(out); });
      probeStream.once('close', () => { clearTimeout(timer); resolve(out); });
      probeStream.once('error', err => { clearTimeout(timer); reject(err); });
      probeStream.write('GET /api/auth/status HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
    });
    expect(blockedResp).toContain('HTTP/1.1 403 Forbidden');
    expect(nonTunnelHits).toBe(0);

    // 3. Authenticated Noise stream upgraded to /api/links/tunnel WebSocket reaches private backend with x-forwarded-for
    const rawStream = await dialStealthNoiseStream(`127.0.0.1:${listenPort}`, clientIdentity, runtime.staticPub(), psk, 3_000);
    const wsStream = await wsOverDuplex(rawStream, 'primary', undefined, 3_000);
    cleanups.push(() => { if (!wsStream.destroyed) wsStream.destroy(); });

    const reply = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('stealth WS echo timed out')), 3_000);
      wsStream.once('data', chunk => { clearTimeout(timer); resolve(Buffer.from(chunk).toString('utf8')); });
      wsStream.once('error', err => { clearTimeout(timer); reject(err); });
      wsStream.write('knock-noise-ok');
    });
    expect(reply).toBe('STEALTH(/api/links/tunnel?role=primary):knock-noise-ok');
    expect(seenForwardedFor).toBe('gate-tunnel');
    wsStream.destroy();
  });

  it.skipIf(!bin)('GateRuntime.close() during in-flight startListener does not leak a running listener', async () => {
    const serverDir = makeTempDir('riffet-gate-close-race-');
    const udpPort = await freeUdpPort();
    const runtime = new GateRuntime({ stateDir: serverDir, backendPort: () => 4337, bin: bin! });
    const startPromise = runtime.startListener({ mode: 'udp', listenAddr: `127.0.0.1:${udpPort}` });
    runtime.close();
    await startPromise.catch(() => undefined);
    expect(runtime.status().runningMode).toBeUndefined();
    expect(runtime.gateListenPort()).toBeUndefined();
    expect(runtime.gateListenPorts()).toEqual([]);
  });

  it.skipIf(!bin)('pairs two outbound dialRelayStream peers through live riffet-gate relay', async () => {
    const relayPort = await freeTcpPort();
    const relayProc = spawn(bin!, ['relay', '--listen', `127.0.0.1:${relayPort}`], { stdio: 'ignore' });
    cleanups.push(() => { if (relayProc.exitCode === null) relayProc.kill('SIGTERM'); });
    await new Promise(r => setTimeout(r, 100));

    const psk = deriveLinkPsk(randomBytes(32).toString('base64url'));
    const [peerA, peerB] = await Promise.all([
      dialRelayStream(`127.0.0.1:${relayPort}`, psk, 7, 2_000),
      dialRelayStream(`127.0.0.1:${relayPort}`, psk, 7, 2_000),
    ]);
    cleanups.push(() => { peerA.destroy(); peerB.destroy(); });

    const received = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('relay timed out')), 2_000);
      peerB.once('data', chunk => { clearTimeout(timer); resolve(chunk.toString('utf8')); });
      peerB.once('error', err => { clearTimeout(timer); reject(err); });
      peerA.write('blind-relay-ciphertext');
    });
    expect(received).toBe('blind-relay-ciphertext');
  });
});
