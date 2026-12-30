import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, randomBytes } from 'node:crypto';
import { accessSync, constants, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { join as joinPath } from 'node:path';
import { Duplex } from 'node:stream';
import WebSocket, { createWebSocketStream } from 'ws';
import { LINK_BUDGET, type LinkGateConfig, type LinkGateMode, type LinkGateStatus, type LinkJoinRequest } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import type { LinkGateInviteInfo, LinkInvite } from './invite.js';
import type { StoredLink } from './store.js';
import { DEFAULT_GATE_FALLBACK_MS, computeStealthKnock, deriveLinkPsk, deriveRelayToken, dualTrackTransport, gateExecutable, gateUdpTransport } from './transport-gate.js';
import { boundedWrites } from './tunnel.js';

export interface GateIdentity {
  /** Base64url-encoded 32-byte X25519 static private key (no padding). */
  privateKey: string;
  /** Base64url-encoded 32-byte X25519 static public key (no padding). */
  publicKey: string;
}

export interface GateStartOptions {
  mode: 'udp' | 'stealth';
  listenAddr: string;
  fallbackAddr?: string;
}

export interface GateRuntimeOptions {
  stateDir: string;
  backendPort: () => number | undefined;
  log?: (message: string) => void;
  /** Optional explicit `riffet-gate` binary path override (primarily for tests). */
  bin?: string;
}

export interface OpenGateTransportOptions {
  stateDir: string;
  bin?: string;
  fallbackAfterMs?: number;
  onFallback?: (reason: Error) => void;
  /** Upgrades raw gate stream via `/api/links/tunnel` WebSocket (default `true`). Set `false` for raw backend tests. */
  upgradeWs?: boolean;
}

const GATE_MODES: readonly LinkGateMode[] = ['udp', 'stealth', 'relay'];
const PKCS8_X25519_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const SPKI_X25519_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const NOISE_PROTOCOL_NAME = Buffer.from('Noise_IKpsk2_25519_ChaChaPoly_BLAKE2s', 'utf8');
const NOISE_PROLOGUE = Buffer.from('riffet-gate-v1', 'utf8');
const TAI64_EPOCH_OFFSET = 0x4000_0000_0000_0000n;
const FRAME_HEADER_LEN = 3;
const MAX_FRAME_PAYLOAD = 32_768;
const SMALL_BUCKETS = [64, 128, 256, 512, 1024] as const;

let lastTaiSecs = 0n;
let lastTaiNanos = 0;

export function isValidGateMode(value: unknown): value is LinkGateMode {
  return typeof value === 'string' && (GATE_MODES as readonly string[]).includes(value);
}

export function isValidBase64UrlKey32(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return /^[A-Za-z0-9_-]{43}$/.test(trimmed) && Buffer.from(trimmed, 'base64url').length === 32;
}

/** Parses `host:port` or `[ipv6]:port`, rejecting whitespace, control chars, or invalid port numbers. */
export function parseHostPort(value: unknown): { host: string; port: number } | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 260 || /[\s\x00-\x1f]/.test(trimmed)) return undefined;
  let host: string, portStr: string;
  if (trimmed.startsWith('[')) {
    const close = trimmed.indexOf(']:');
    if (close <= 1) return undefined;
    host = trimmed.slice(1, close); portStr = trimmed.slice(close + 2);
  } else {
    const sep = trimmed.lastIndexOf(':');
    if (sep <= 0) return undefined;
    host = trimmed.slice(0, sep); portStr = trimmed.slice(sep + 1);
    if (host.includes(':')) return undefined;
  }
  if (!host || !/^\d{1,5}$/.test(portStr)) return undefined;
  const port = Number(portStr);
  return Number.isInteger(port) && port >= 1 && port <= 65_535 ? { host, port } : undefined;
}

export function isValidHostPort(value: unknown): value is string { return parseHostPort(value) !== undefined; }

export function validateGateConfig(value: unknown): LinkGateConfig {
  if (!value || typeof value !== 'object') throw new AppError('INVALID_INPUT', 'gate must be an object', 400);
  const raw = value as Partial<LinkGateConfig>;
  if (!isValidGateMode(raw.mode)) throw new AppError('INVALID_INPUT', 'gate.mode must be udp, stealth, or relay', 400);
  if (!isValidHostPort(raw.endpoint)) throw new AppError('INVALID_INPUT', 'gate.endpoint must be host:port', 400);
  if (!isValidBase64UrlKey32(raw.peerStaticPub)) throw new AppError('INVALID_INPUT', 'gate.peerStaticPub must be a 32-byte base64url X25519 key', 400);
  let fallbackUrl: string | undefined;
  if (raw.fallbackUrl !== undefined && raw.fallbackUrl !== '') {
    if (typeof raw.fallbackUrl !== 'string' || raw.fallbackUrl.length > 500) throw new AppError('INVALID_INPUT', 'gate.fallbackUrl must be an http(s) URL', 400);
    try {
      const parsed = new URL(/^https?:\/\//i.test(raw.fallbackUrl) ? raw.fallbackUrl : `http://${raw.fallbackUrl}`);
      if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('protocol');
      fallbackUrl = parsed.origin;
    } catch { throw new AppError('INVALID_INPUT', 'gate.fallbackUrl must be an http(s) URL', 400); }
  }
  let relaySlot: number | undefined;
  if (raw.relaySlot !== undefined) {
    if (typeof raw.relaySlot !== 'number' || !Number.isSafeInteger(raw.relaySlot) || raw.relaySlot < 0) {
      throw new AppError('INVALID_INPUT', 'gate.relaySlot must be a non-negative integer', 400);
    }
    relaySlot = raw.relaySlot;
  }
  return {
    mode: raw.mode, endpoint: raw.endpoint.trim(), peerStaticPub: raw.peerStaticPub.trim(),
    ...(fallbackUrl ? { fallbackUrl } : {}), ...(relaySlot !== undefined ? { relaySlot } : {}),
  };
}

/** Merges invite gate metadata with any request overrides and derives the 32-byte Noise PSK from `invite.key`. */
export function resolveGateJoin(invite: LinkInvite, request: Pick<LinkJoinRequest, 'gate'>): { gate: LinkGateConfig; gatePsk: string } {
  const mode = request.gate?.mode ?? invite.gate?.mode ?? 'udp';
  const endpoint = request.gate?.endpoint ?? invite.gate?.endpoint;
  const peerStaticPub = request.gate?.peerStaticPub ?? invite.gate?.staticPub;
  const fallbackUrl = request.gate?.fallbackUrl ?? (invite.url || undefined);
  const relaySlot = request.gate?.relaySlot ?? invite.gate?.relaySlot;
  if (!endpoint || !peerStaticPub) {
    throw new AppError('LINK_ADDRESS_REQUIRED', 'The link string has no gate endpoint or public key; supply gate config or join directly', 400);
  }
  const gate = validateGateConfig({ mode, endpoint, peerStaticPub, ...(fallbackUrl ? { fallbackUrl } : {}), ...(relaySlot !== undefined ? { relaySlot } : {}) });
  return { gate, gatePsk: deriveLinkPsk(invite.key) };
}

/** Pure-Node X25519 keypair matching `crates/riffet-gate/src/noise.rs` base64url 32-byte format byte-for-byte. */
export function generateX25519Keypair(): GateIdentity {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  const pubJwk = publicKey.export({ format: 'jwk' }) as { x?: string };
  const privJwk = privateKey.export({ format: 'jwk' }) as { d?: string };
  if (!isValidBase64UrlKey32(pubJwk.x) || !isValidBase64UrlKey32(privJwk.d)) throw new Error('Failed to export raw 32-byte X25519 keypair');
  return { privateKey: privJwk.d, publicKey: pubJwk.x };
}

function writeSecretJson(path: string, value: unknown) {
  const tmpPath = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmpPath, path);
  } catch (error) {
    try { rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    throw error;
  }
}

function resolveExecutable(explicit?: string): string | undefined {
  if (!explicit) return gateExecutable();
  try {
    if (!existsSync(explicit) || !statSync(explicit).isFile()) return undefined;
    accessSync(explicit, constants.X_OK);
    return explicit;
  } catch { return undefined; }
}

/**
 * Loads or generates this server's persistent X25519 Noise static keypair in `<stateDir>/gate-key.json` (`0600`).
 * Uses `riffet-gate keygen --json` when available, falling back to pure-Node X25519 generation.
 */
export function loadOrCreateGateIdentity(stateDir: string, options?: { bin?: string; preferNative?: boolean }): GateIdentity {
  const keyPath = joinPath(stateDir, 'gate-key.json');
  try {
    const raw = JSON.parse(readFileSync(keyPath, 'utf8')) as Partial<GateIdentity>;
    if (isValidBase64UrlKey32(raw.privateKey) && isValidBase64UrlKey32(raw.publicKey)) {
      return { privateKey: raw.privateKey, publicKey: raw.publicKey };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  let generated: GateIdentity | undefined;
  const bin = options?.preferNative === false ? undefined : resolveExecutable(options?.bin);
  if (bin) {
    try {
      const parsed = JSON.parse(execFileSync(bin, ['keygen', '--json'], { encoding: 'utf8', timeout: 5_000 })) as Partial<GateIdentity>;
      if (isValidBase64UrlKey32(parsed.privateKey) && isValidBase64UrlKey32(parsed.publicKey)) {
        generated = { privateKey: parsed.privateKey, publicKey: parsed.publicKey };
      }
    } catch { /* fall back to pure-Node X25519 below */ }
  }
  const identity = generated ?? generateX25519Keypair();
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  writeSecretJson(keyPath, identity);
  return identity;
}

/**
 * Upgrades an already-connected raw byte stream (pointing at the remote Riffet server's loopback HTTP port)
 * to `/api/links/tunnel?role=...&join=...` over WebSocket, matching `websocketTransport`'s stream contract.
 */
export async function wsOverDuplex(raw: Duplex, role: 'primary' | 'reverse', joinId?: string, timeoutMs: number = LINK_BUDGET.handshakeMs): Promise<Duplex> {
  const url = new URL('/api/links/tunnel', 'ws://127.0.0.1');
  url.searchParams.set('role', role);
  if (joinId) url.searchParams.set('join', joinId);

  const socketLike = Object.assign(raw, {
    setTimeout: () => socketLike, setNoDelay: () => socketLike, setKeepAlive: () => socketLike,
    ref: () => socketLike, unref: () => socketLike,
  });
  const ws = new WebSocket(url, { createConnection: () => socketLike as unknown as net.Socket, handshakeTimeout: timeoutMs, maxPayload: LINK_BUDGET.tunnelMessageBytes });
  try {
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
      ws.once('unexpected-response', (_req, res) => reject(new Error(`The other server refused the gate tunnel (HTTP ${res.statusCode})`)));
    });
  } catch (error) {
    ws.terminate();
    if (!raw.destroyed) raw.destroy();
    throw error;
  }
  const wsStream = boundedWrites(createWebSocketStream(ws));
  wsStream.once('close', () => { if (!raw.destroyed) raw.destroy(); });
  raw.once('close', () => { if (!wsStream.destroyed) wsStream.destroy(); });
  return wsStream;
}

// ---- Pure-Node Noise_IKpsk2 TCP client matching `crates/riffet-gate/src/{noise,frame,stealth}.rs`

function blake2sHash(...parts: Uint8Array[]): Buffer {
  const h = createHash('blake2s256');
  for (const part of parts) h.update(part);
  return h.digest();
}

function hmacBlake2s(key: Buffer, ...parts: Uint8Array[]): Buffer {
  const mac = createHmac('blake2s256', key);
  for (const part of parts) mac.update(part);
  return mac.digest();
}

function hkdf2(ck: Buffer, ikm: Buffer): [Buffer, Buffer] {
  const temp = hmacBlake2s(ck, ikm);
  const out1 = hmacBlake2s(temp, Buffer.from([0x01]));
  return [out1, hmacBlake2s(temp, out1, Buffer.from([0x02]))];
}

function hkdf3(ck: Buffer, ikm: Buffer): [Buffer, Buffer, Buffer] {
  const temp = hmacBlake2s(ck, ikm);
  const out1 = hmacBlake2s(temp, Buffer.from([0x01]));
  const out2 = hmacBlake2s(temp, out1, Buffer.from([0x02]));
  return [out1, out2, hmacBlake2s(temp, out2, Buffer.from([0x03]))];
}

function x25519Dh(privRaw: Buffer, pubRaw: Buffer): Buffer {
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_X25519_PREFIX, privRaw]), format: 'der', type: 'pkcs8' });
  const publicKey = createPublicKey({ key: Buffer.concat([SPKI_X25519_PREFIX, pubRaw]), format: 'der', type: 'spki' });
  const shared = diffieHellman({ privateKey, publicKey });
  if (shared.every(byte => byte === 0)) throw new Error('weak X25519 Diffie-Hellman output');
  return shared;
}

function noiseNonce(n: bigint): Buffer {
  const buf = Buffer.alloc(12);
  buf.writeBigUInt64LE(n, 4);
  return buf;
}

function aeadEncrypt(key: Buffer, n: bigint, ad: Buffer, plaintext: Buffer): Buffer {
  const cipher = createCipheriv('chacha20-poly1305', key, noiseNonce(n), { authTagLength: 16 });
  if (ad.length) cipher.setAAD(ad, { plaintextLength: plaintext.length });
  return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
}

function aeadDecrypt(key: Buffer, n: bigint, ad: Buffer, ciphertext: Buffer): Buffer {
  if (ciphertext.length < 16) throw new Error('Noise AEAD ciphertext too short');
  const decipher = createDecipheriv('chacha20-poly1305', key, noiseNonce(n), { authTagLength: 16 });
  if (ad.length) decipher.setAAD(ad, { plaintextLength: ciphertext.length - 16 });
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  return Buffer.concat([decipher.update(ciphertext.subarray(0, ciphertext.length - 16)), decipher.final()]);
}

function tai64nNow(): Buffer {
  const nowMs = Date.now();
  let secs = TAI64_EPOCH_OFFSET + BigInt(Math.floor(nowMs / 1000));
  let nanos = (nowMs % 1000) * 1_000_000;
  if (secs < lastTaiSecs || (secs === lastTaiSecs && nanos <= lastTaiNanos)) {
    secs = lastTaiSecs; nanos = lastTaiNanos + 1;
    if (nanos >= 1_000_000_000) { secs += 1n; nanos = 0; }
  }
  lastTaiSecs = secs; lastTaiNanos = nanos;
  const buf = Buffer.alloc(12);
  buf.writeBigUInt64BE(secs, 0);
  buf.writeUInt32BE(nanos, 8);
  return buf;
}

function padFrameLen(rawLen: number): number {
  for (const bucket of SMALL_BUCKETS) if (rawLen <= bucket) return bucket;
  const rem = rawLen % 256;
  return rem === 0 ? rawLen : rawLen + (256 - rem);
}

function encodePaddedFrame(type: 0x00 | 0x01 | 0x02, payload: Buffer): Buffer {
  const buf = Buffer.alloc(padFrameLen(FRAME_HEADER_LEN + payload.length));
  buf[0] = type; buf.writeUInt16BE(payload.length, 1); payload.copy(buf, FRAME_HEADER_LEN);
  return buf;
}

function decodePaddedFrame(buf: Buffer): { type: number; payload: Buffer } {
  if (buf.length < FRAME_HEADER_LEN) throw new Error('Malformed padded gate frame');
  const type = buf[0]!, len = buf.readUInt16BE(1);
  if (FRAME_HEADER_LEN + len > buf.length) throw new Error('Truncated padded gate frame');
  return { type, payload: buf.subarray(FRAME_HEADER_LEN, FRAME_HEADER_LEN + len) };
}

function writeTcpFramed(socket: net.Socket, payload: Buffer): boolean {
  const out = Buffer.allocUnsafe(2 + payload.length);
  out.writeUInt16BE(payload.length, 0); payload.copy(out, 2);
  return socket.write(out);
}

function connectTcp(endpoint: string, timeoutMs: number): Promise<net.Socket> {
  const parsed = parseHostPort(endpoint);
  if (!parsed) return Promise.reject(new AppError('INVALID_INPUT', `Invalid gate endpoint: ${endpoint}`, 400));
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: parsed.host, port: parsed.port });
    let settled = false;
    const done = (err?: Error) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      socket.off('connect', onConnect); socket.off('error', onError);
      if (err) { socket.destroy(); reject(err); } else { socket.setNoDelay(true); resolve(socket); }
    };
    const onConnect = () => done();
    const onError = (err: Error) => done(err);
    const timer = setTimeout(() => done(new Error(`Gate TCP connect to ${endpoint} timed out after ${timeoutMs}ms`)), timeoutMs);
    socket.once('connect', onConnect); socket.once('error', onError);
  });
}

function readExactTcpMsg(socket: net.Socket, timeoutMs: number): Promise<{ msg: Buffer; rest: Buffer }> {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0), settled = false;
    const finish = (err?: Error, value?: { msg: Buffer; rest: Buffer }) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      socket.off('data', onData); socket.off('error', onError); socket.off('close', onClose);
      if (err) reject(err); else resolve(value!);
    };
    const onData = (chunk: Buffer) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      if (buf.length < 2) return;
      const len = buf.readUInt16BE(0);
      if (buf.length >= 2 + len) finish(undefined, { msg: buf.subarray(2, 2 + len), rest: buf.subarray(2 + len) });
    };
    const onError = (err: Error) => finish(err);
    const onClose = () => finish(new Error('Stealth gate closed before completing Noise handshake'));
    const timer = setTimeout(() => finish(new Error(`Stealth gate handshake timed out after ${timeoutMs}ms`)), timeoutMs);
    socket.on('data', onData); socket.once('error', onError); socket.once('close', onClose);
  });
}

function resolveLocalX25519(localKey: GateIdentity | string): { localPriv: Buffer; localPub: Buffer } {
  const privB64 = typeof localKey === 'string' ? localKey : localKey.privateKey;
  const localPriv = Buffer.from(privB64, 'base64url');
  if (localPriv.length !== 32) throw new AppError('INVALID_INPUT', 'local X25519 private key must be 32 bytes', 400);
  if (typeof localKey !== 'string') {
    const localPub = Buffer.from(localKey.publicKey, 'base64url');
    if (localPub.length !== 32) throw new AppError('INVALID_INPUT', 'local X25519 public key must be 32 bytes', 400);
    return { localPriv, localPub };
  }
  const privKeyObj = createPrivateKey({ key: Buffer.concat([PKCS8_X25519_PREFIX, localPriv]), format: 'der', type: 'pkcs8' });
  const pubJwk = createPublicKey(privKeyObj).export({ format: 'jwk' }) as { x?: string };
  if (!isValidBase64UrlKey32(pubJwk.x)) throw new Error('Failed to derive X25519 public key');
  return { localPriv, localPub: Buffer.from(pubJwk.x, 'base64url') };
}

/**
 * Runs a `Noise_IKpsk2` initiator handshake over an already-connected TCP `socket` (used by both
 * `stealth` after the 24-byte knock and `relay` after the 32-byte rendezvous token) and returns
 * a backpressure-safe decrypted `Duplex` byte stream.
 */
export async function wrapTcpWithNoiseIKpsk2(
  socket: net.Socket,
  localKey: GateIdentity | string,
  peerStaticPubB64: string,
  pskB64: string,
  timeoutMs: number = DEFAULT_GATE_FALLBACK_MS,
): Promise<Duplex> {
  try {
    const { localPriv, localPub } = resolveLocalX25519(localKey);
    const remotePub = Buffer.from(peerStaticPubB64, 'base64url');
    const psk = Buffer.from(pskB64, 'base64url');
    if (remotePub.length !== 32 || psk.length !== 32) {
      throw new AppError('INVALID_INPUT', 'peer public key and PSK must be 32 bytes', 400);
    }

    let h = blake2sHash(NOISE_PROTOCOL_NAME), ck = h, cipherKey: Buffer | undefined, cipherNonce = 0n;
    const mixHash = (data: Buffer) => { h = blake2sHash(h, data); };
    const mixKey = (ikm: Buffer) => { [ck, cipherKey] = hkdf2(ck, ikm); cipherNonce = 0n; };
    const mixKeyAndHash = (ikm: Buffer) => { const [nextCk, th, tk] = hkdf3(ck, ikm); ck = nextCk; mixHash(th); cipherKey = tk; cipherNonce = 0n; };
    const encryptAndHash = (pt: Buffer) => { const ct = cipherKey ? aeadEncrypt(cipherKey, cipherNonce++, h, pt) : pt; mixHash(ct); return ct; };
    const decryptAndHash = (ct: Buffer) => { const pt = cipherKey ? aeadDecrypt(cipherKey, cipherNonce++, h, ct) : ct; mixHash(ct); return pt; };

    mixHash(NOISE_PROLOGUE); mixHash(remotePub);
    const eph = generateX25519Keypair();
    const ePriv = Buffer.from(eph.privateKey, 'base64url'), ePub = Buffer.from(eph.publicKey, 'base64url');
    mixHash(ePub); mixKey(x25519Dh(ePriv, remotePub));
    const encS = encryptAndHash(localPub);
    mixKey(x25519Dh(localPriv, remotePub));
    writeTcpFramed(socket, Buffer.concat([ePub, encS, encryptAndHash(tai64nNow())]));

    const { msg: msg2, rest } = await readExactTcpMsg(socket, timeoutMs);
    if (msg2.length < 48) throw new Error('Gate peer returned truncated Noise message 2');
    const re = msg2.subarray(0, 32);
    mixHash(re); mixKey(x25519Dh(ePriv, re)); mixKey(x25519Dh(localPriv, re)); mixKeyAndHash(psk);
    decryptAndHash(msg2.subarray(32));

    const [sendKey, recvKey] = hkdf2(ck, Buffer.alloc(0));
    let sendNonce = 0n, recvNonce = 0n;
    let rxBuf = rest;
    let socketEnded = socket.readableEnded;
    let eofPushed = false;
    let pumping = false;
    let pausedForBackpressure = false;

    const pushEof = () => {
      if (!eofPushed && !noiseStream.readableEnded && !noiseStream.destroyed) {
        eofPushed = true;
        noiseStream.push(null);
      }
    };

    const pumpRx = () => {
      if (pumping || pausedForBackpressure || noiseStream.destroyed || eofPushed) return;
      pumping = true;
      try {
        while (rxBuf.length >= 2) {
          const frameLen = rxBuf.readUInt16BE(0);
          if (rxBuf.length < 2 + frameLen) break;
          const ct = rxBuf.subarray(2, 2 + frameLen);
          rxBuf = rxBuf.subarray(2 + frameLen);
          const frame = decodePaddedFrame(aeadDecrypt(recvKey, recvNonce++, Buffer.alloc(0), ct));
          if (frame.type === 0x00) continue;
          if (frame.type === 0x01) {
            if (!noiseStream.push(frame.payload)) {
              pausedForBackpressure = true;
              socket.pause();
              break;
            }
          } else if (frame.type === 0x02 && frame.payload[0] === 0x02) {
            pushEof();
            socket.end();
            return;
          }
        }
        if (pausedForBackpressure) return;
        if (socketEnded) {
          if (rxBuf.length === 0) pushEof();
          else noiseStream.destroy(new Error('Truncated Noise frame at EOF'));
          return;
        }
        socket.resume();
      } catch (err) {
        noiseStream.destroy(err instanceof Error ? err : new Error(String(err)));
      } finally {
        pumping = false;
      }
    };

    const noiseStream = new Duplex({
      read() {
        pausedForBackpressure = false;
        pumpRx();
      },
      write(chunk: Buffer, _enc, callback) {
        let offset = 0;
        const writeNext = () => {
          try {
            while (offset < chunk.length) {
              if (socket.destroyed || !socket.writable) {
                callback(new Error('Gate TCP socket closed'));
                return;
              }
              const padded = encodePaddedFrame(0x01, chunk.subarray(offset, offset + MAX_FRAME_PAYLOAD));
              offset += MAX_FRAME_PAYLOAD;
              const ok = writeTcpFramed(socket, aeadEncrypt(sendKey, sendNonce++, Buffer.alloc(0), padded));
              if (!ok) {
                const onDone = (err?: Error) => {
                  socket.off('drain', onDrain);
                  socket.off('error', onErr);
                  socket.off('close', onClose);
                  if (err) callback(err);
                  else writeNext();
                };
                const onDrain = () => onDone();
                const onErr = (err: Error) => onDone(err);
                const onClose = () => onDone(new Error('Gate TCP socket closed before drain'));
                socket.once('drain', onDrain);
                socket.once('error', onErr);
                socket.once('close', onClose);
                return;
              }
            }
            callback();
          } catch (err) {
            callback(err instanceof Error ? err : new Error(String(err)));
          }
        };
        writeNext();
      },
      final(callback) {
        try {
          if (!socket.destroyed && socket.writable) {
            writeTcpFramed(socket, aeadEncrypt(sendKey, sendNonce++, Buffer.alloc(0), encodePaddedFrame(0x02, Buffer.from([0x02]))));
            socket.end();
          }
        } catch { /* ignore */ }
        callback();
      },
      destroy(err, callback) { socket.destroy(err ?? undefined); callback(err); },
    });

    socket.on('data', (chunk: Buffer) => {
      rxBuf = rxBuf.length ? Buffer.concat([rxBuf, chunk]) : chunk;
      pumpRx();
    });
    socket.once('end', () => {
      socketEnded = true;
      pumpRx();
    });
    socket.once('error', err => noiseStream.destroy(err));
    socket.once('close', hadError => {
      if (hadError) {
        if (!noiseStream.destroyed) noiseStream.destroy();
        return;
      }
      socketEnded = true;
      pumpRx();
    });
    if (rxBuf.length || socketEnded) setImmediate(pumpRx);
    return noiseStream;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

/**
 * Connects to a `riffet-gate stealth-server` over TCP: sends the 24-byte time-windowed HMAC knock,
 * performs `Noise_IKpsk2` handshake, and returns a decrypted `Duplex` byte stream.
 */
export async function dialStealthNoiseStream(
  endpoint: string, selfIdentity: GateIdentity, peerStaticPubB64: string, pskB64: string, timeoutMs: number = DEFAULT_GATE_FALLBACK_MS,
): Promise<Duplex> {
  const psk = Buffer.from(pskB64, 'base64url');
  if (psk.length !== 32) throw new AppError('INVALID_INPUT', 'gate PSK must be 32 bytes', 400);
  const socket = await connectTcp(endpoint, timeoutMs);
  try {
    socket.write(computeStealthKnock(psk));
    return await wrapTcpWithNoiseIKpsk2(socket, selfIdentity, peerStaticPubB64, pskB64, timeoutMs);
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

/** Connects outbound to a `riffet-gate relay` and registers the 32-byte opaque rendezvous token. */
export async function dialRelayStream(endpoint: string, pskB64: string, slot: number, timeoutMs: number = DEFAULT_GATE_FALLBACK_MS): Promise<net.Socket> {
  const pskBuf = Buffer.from(pskB64, 'base64url');
  if (pskBuf.length !== 32) throw new AppError('INVALID_INPUT', 'gate PSK must be 32 bytes', 400);
  const socket = await connectTcp(endpoint, timeoutMs);
  socket.write(deriveRelayToken(pskBuf, slot));
  return socket;
}

/**
 * Opens a `gate` transport for a linked server (`udp` / `stealth` / `relay`), transparently falling back
 * to `fallbackWsFactory(fallbackUrl)` via `dualTrackTransport` when `fallbackUrl` is set.
 */
export async function openGateLinkTransport(
  record: Pick<StoredLink, 'serverId' | 'address' | 'gate' | 'gatePsk'>,
  role: 'primary' | 'reverse',
  joinId: string | undefined,
  selfIdentity: GateIdentity,
  fallbackWsFactory: (url: string) => Promise<Duplex>,
  options: OpenGateTransportOptions,
): Promise<Duplex> {
  const gate = record.gate;
  if (!gate || !isValidHostPort(gate.endpoint) || !isValidBase64UrlKey32(gate.peerStaticPub)) {
    throw new AppError('LINK_GATE_MISCONFIGURED', 'Gate link is missing a valid endpoint or peer public key', 400);
  }
  if (!isValidBase64UrlKey32(record.gatePsk)) {
    throw new AppError('LINK_GATE_MISCONFIGURED', 'Gate link is missing its derived Noise PSK', 400);
  }
  const psk = record.gatePsk;
  const fallbackAfterMs = options.fallbackAfterMs ?? DEFAULT_GATE_FALLBACK_MS;
  const upgrade = options.upgradeWs !== false;
  const fallbackUrl = gate.fallbackUrl || (/^https?:\/\//i.test(record.address) ? record.address : undefined);

  const dialPrimary = async (): Promise<Duplex> => {
    let raw: Duplex;
    if (gate.mode === 'udp') {
      const bin = resolveExecutable(options.bin);
      if (!bin) throw new AppError('GATE_UNAVAILABLE', 'riffet-gate binary not found', 503);
      const clientsDir = joinPath(options.stateDir, 'gate-clients');
      mkdirSync(clientsDir, { recursive: true, mode: 0o700 });
      const configPath = joinPath(clientsDir, `${record.serverId.replace(/[^a-zA-Z0-9._-]/g, '_')}-${randomBytes(6).toString('hex')}.json`);
      writeSecretJson(configPath, { privateKey: selfIdentity.privateKey, serverPublicKey: gate.peerStaticPub, psk });
      try { raw = await gateUdpTransport({ bin, remote: gate.endpoint, configPath, timeoutMs: fallbackAfterMs }); }
      finally { try { rmSync(configPath, { force: true }); } catch { /* ignore */ } }
    } else if (gate.mode === 'stealth') {
      raw = await dialStealthNoiseStream(gate.endpoint, selfIdentity, gate.peerStaticPub, psk, fallbackAfterMs);
    } else if (gate.mode === 'relay') {
      const slot = (gate.relaySlot ?? 0) + (role === 'reverse' ? 1 : 0);
      const relaySocket = await dialRelayStream(gate.endpoint, psk, slot, fallbackAfterMs);
      raw = await wrapTcpWithNoiseIKpsk2(relaySocket, selfIdentity, gate.peerStaticPub, psk, fallbackAfterMs);
    } else {
      throw new AppError('LINK_GATE_MISCONFIGURED', `Unsupported gate mode: ${String(gate.mode)}`, 400);
    }
    if (!upgrade) return raw;
    try { return await wsOverDuplex(raw, role, joinId, fallbackAfterMs); }
    catch (error) { if (!raw.destroyed) raw.destroy(); throw error; }
  };

  if (fallbackUrl) {
    const result = await dualTrackTransport({
      tryGate: dialPrimary, fallback: () => fallbackWsFactory(fallbackUrl), fallbackAfterMs,
      ...(options.onFallback ? { onFallback: options.onFallback } : {}),
    });
    return result.stream;
  }
  return dialPrimary();
}

const BRIDGE_FORBIDDEN = 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n';
interface GateTunnelBridge { port: number; close: () => Promise<void> }

function parseBridgeUpgradeTarget(req: http.IncomingMessage): string | undefined {
  const upgradeHeader = typeof req.headers.upgrade === 'string' ? req.headers.upgrade.trim().toLowerCase() : '';
  const rawUrl = req.url ?? '';
  if (req.method !== 'GET' || upgradeHeader !== 'websocket' || !rawUrl.startsWith('/api/links/tunnel') || /[\s\x00-\x1f\\]/.test(rawUrl)) return undefined;
  const qIdx = rawUrl.indexOf('?');
  if ((qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx)) !== '/api/links/tunnel') return undefined;
  let parsedUrl: URL;
  try { parsedUrl = new URL(rawUrl, 'http://127.0.0.1'); } catch { return undefined; }
  if (parsedUrl.pathname !== '/api/links/tunnel') return undefined;
  const outUrl = new URL('/api/links/tunnel', 'http://127.0.0.1');
  for (const [k, v] of parsedUrl.searchParams) {
    if (k !== 'role' && k !== 'join') return undefined;
    outUrl.searchParams.set(k, v);
  }
  return `${outUrl.pathname}${outUrl.search}`;
}

/**
 * Internal loopback HTTP bridge placed between `riffet-gate` and Riffet's HTTP server.
 * Only `GET /api/links/tunnel` (with optional `role`/`join` query params) + `Upgrade: websocket`
 * is forwarded; all other HTTP requests receive `403 Forbidden`, and forwarded upgrades inject
 * `X-Forwarded-For: gate-tunnel` (with spoofed headers stripped) so Fastify never treats them as `localRequest()`.
 */
export function createGateTunnelBridge(backendPort: () => number | undefined): Promise<GateTunnelBridge> {
  const sockets = new Set<net.Socket>();
  const rejectSocket = (socket: Duplex) => {
    if (socket.writable) socket.end(BRIDGE_FORBIDDEN, () => { if (!socket.destroyed) socket.destroy(); });
    else if (!socket.destroyed) socket.destroy();
  };
  const server = http.createServer((_req, res) => { if (res.socket) rejectSocket(res.socket); else res.end(); });
  server.on('connection', socket => { sockets.add(socket); socket.on('error', () => undefined); socket.once('close', () => sockets.delete(socket)); });
  server.on('clientError', (_err, socket) => rejectSocket(socket));
  server.on('upgrade', (req, clientSocket, head) => {
    const targetPath = parseBridgeUpgradeTarget(req);
    const wsKey = typeof req.headers['sec-websocket-key'] === 'string' ? req.headers['sec-websocket-key'].trim() : '';
    const wsVer = typeof req.headers['sec-websocket-version'] === 'string' ? req.headers['sec-websocket-version'].trim() : '';
    const port = backendPort();
    if (!targetPath || !wsKey || !wsVer || /[\r\n]/.test(wsKey) || /[\r\n]/.test(wsVer) || !port) { rejectSocket(clientSocket); return; }

    const lines = [
      `GET ${targetPath} HTTP/1.1`, `Host: 127.0.0.1:${port}`, 'Upgrade: websocket', 'Connection: Upgrade',
      `Sec-WebSocket-Key: ${wsKey}`, `Sec-WebSocket-Version: ${wsVer}`, 'X-Forwarded-For: gate-tunnel',
    ];
    for (const h of ['sec-websocket-protocol', 'sec-websocket-extensions'] as const) {
      const val = req.headers[h];
      if (typeof val === 'string' && val.trim() && !/[\r\n]/.test(val)) lines.push(`${h}: ${val.trim()}`);
    }

    clientSocket.pause();
    const upstream = net.connect({ host: '127.0.0.1', port });
    sockets.add(upstream);
    upstream.setNoDelay(true);
    if ('setNoDelay' in clientSocket && typeof clientSocket.setNoDelay === 'function') clientSocket.setNoDelay(true);
    const teardown = () => { if (!upstream.destroyed) upstream.destroy(); if (!clientSocket.destroyed) clientSocket.destroy(); };
    upstream.once('error', teardown);
    clientSocket.once('error', teardown);
    clientSocket.once('close', () => { if (!upstream.destroyed) upstream.destroy(); });
    upstream.once('close', () => { sockets.delete(upstream); if (!clientSocket.destroyed) clientSocket.end(); });
    upstream.once('connect', () => {
      if (clientSocket.destroyed) { upstream.destroy(); return; }
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head.length > 0) upstream.write(head);
      clientSocket.pipe(upstream).pipe(clientSocket);
      clientSocket.resume();
    });
  });

  let closed = false;
  const close = () => {
    if (closed) return Promise.resolve();
    closed = true;
    for (const s of sockets) s.destroy();
    sockets.clear();
    return new Promise<void>(resolve => { try { server.close(() => resolve()); } catch { resolve(); } });
  };
  return new Promise<GateTunnelBridge>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      const addr = server.address();
      if (!addr || typeof addr === 'string') { void close(); reject(new Error('Failed to bind internal gate bridge')); return; }
      resolve({ port: addr.port, close });
    });
  });
}

interface GatePeerEntry { publicKey: string; psk: string }
interface RunningListener {
  mode: 'udp' | 'stealth';
  listenAddr: string;
  fallbackAddr?: string;
  child: ChildProcess;
  bridgePort: number;
  closeBridge: () => Promise<void>;
}

/**
 * Manages this server's persistent X25519 gate identity, synced peer allowlist (`0600`),
 * optional local `riffet-gate` listener (`udp-server` / `stealth-server`), and outbound gate dialing.
 */
export class GateRuntime {
  private readonly identity: GateIdentity;
  private readonly serverConfigPath: string;
  private peers: GatePeerEntry[] = [];
  private configHash = '';
  private running?: RunningListener;
  private starting?: { child?: ChildProcess; closeBridge?: () => Promise<void> };
  private closed = false;
  private opChain: Promise<void> = Promise.resolve();

  constructor(private readonly options: GateRuntimeOptions) {
    this.identity = loadOrCreateGateIdentity(options.stateDir, { ...(options.bin ? { bin: options.bin } : {}) });
    this.serverConfigPath = joinPath(options.stateDir, 'gate-server.json');
  }

  private resolveBin(): string | undefined { return resolveExecutable(this.options.bin); }
  staticPub(): string { return this.identity.publicKey; }
  getIdentity(): GateIdentity { return this.identity; }

  /** Listening port of the active `riffet-gate` process, if running. */
  gateListenPort(): number | undefined {
    return this.running ? parseHostPort(this.running.listenAddr)?.port : undefined;
  }

  /** All local ports owned by the active gate listener (external gate port + internal loopback bridge). */
  gateListenPorts(): number[] {
    if (!this.running) return [];
    const ports = new Set<number>([this.running.bridgePort]);
    const listenPort = parseHostPort(this.running.listenAddr)?.port;
    if (listenPort !== undefined) ports.add(listenPort);
    return [...ports];
  }

  status(): LinkGateStatus {
    const bin = this.resolveBin();
    return {
      available: Boolean(bin), ...(bin ? { binaryPath: bin } : {}), staticPub: this.identity.publicKey,
      ...(this.running ? { runningMode: this.running.mode, listenAddr: this.running.listenAddr, ...(this.running.fallbackAddr ? { fallbackAddr: this.running.fallbackAddr } : {}) } : {}),
      peers: this.peers.length,
    };
  }

  /** Builds optional `gate` invite metadata when the caller passed `gateEndpoint`. */
  buildInvite(gateEndpoint?: string, gateMode?: LinkGateMode): LinkGateInviteInfo | undefined {
    if (!gateEndpoint?.trim()) {
      if (gateMode !== undefined && !isValidGateMode(gateMode)) throw new AppError('INVALID_INPUT', 'gateMode must be udp, stealth, or relay', 400);
      return undefined;
    }
    const mode: LinkGateMode = gateMode ?? 'udp';
    if (!isValidGateMode(mode)) throw new AppError('INVALID_INPUT', 'gateMode must be udp, stealth, or relay', 400);
    if (!isValidHostPort(gateEndpoint)) throw new AppError('INVALID_INPUT', 'gateEndpoint must be host:port', 400);
    return { mode, endpoint: gateEndpoint.trim(), staticPub: this.identity.publicKey };
  }

  /** Rewrites `<stateDir>/gate-server.json` (`0600`) and reloads a running listener when peers change. */
  syncPeers(records: Iterable<StoredLink>): void {
    const seen = new Set<string>();
    const nextPeers: GatePeerEntry[] = [];
    for (const record of records) {
      if (record.removedByPeer) continue;
      const pub = record.gate?.peerStaticPub, psk = record.gatePsk;
      if (!isValidBase64UrlKey32(pub) || !isValidBase64UrlKey32(psk) || seen.has(pub)) continue;
      seen.add(pub); nextPeers.push({ publicKey: pub, psk });
    }
    nextPeers.sort((a, b) => a.publicKey.localeCompare(b.publicKey));
    this.peers = nextPeers;

    const payload = { privateKey: this.identity.privateKey, peers: nextPeers };
    const hash = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    if (hash === this.configHash) return;
    this.configHash = hash;
    writeSecretJson(this.serverConfigPath, payload);

    if (this.running && !this.closed) {
      const target: GateStartOptions = { mode: this.running.mode, listenAddr: this.running.listenAddr, ...(this.running.fallbackAddr ? { fallbackAddr: this.running.fallbackAddr } : {}) };
      this.enqueue(() => this.restartListenerInternal(target).catch(err => {
        this.options.log?.(`[riffet] gate reload failed: ${err instanceof Error ? err.message : String(err)}`);
      }));
    }
  }

  async startListener(opts: GateStartOptions): Promise<LinkGateStatus> {
    if (opts.mode !== 'udp' && opts.mode !== 'stealth') throw new AppError('INVALID_INPUT', 'gate listener mode must be udp or stealth', 400);
    if (!isValidHostPort(opts.listenAddr)) throw new AppError('INVALID_INPUT', 'listenAddr must be host:port', 400);
    if (opts.mode === 'stealth' && !isValidHostPort(opts.fallbackAddr)) throw new AppError('INVALID_INPUT', 'fallbackAddr (host:port) is required for stealth mode', 400);
    if (opts.fallbackAddr !== undefined && opts.fallbackAddr !== '' && !isValidHostPort(opts.fallbackAddr)) throw new AppError('INVALID_INPUT', 'fallbackAddr must be host:port', 400);
    let result: LinkGateStatus | undefined;
    await this.enqueue(async () => { await this.restartListenerInternal(opts); result = this.status(); });
    return result ?? this.status();
  }

  async stopListener(): Promise<LinkGateStatus> {
    await this.enqueue(() => this.stopListenerInternal());
    return this.status();
  }

  openTransport(record: Pick<StoredLink, 'serverId' | 'address' | 'gate' | 'gatePsk'>, role: 'primary' | 'reverse', joinId: string | undefined, fallbackWsFactory: (url: string) => Promise<Duplex>): Promise<Duplex> {
    return openGateLinkTransport(record, role, joinId, this.identity, fallbackWsFactory, {
      stateDir: this.options.stateDir, ...(this.options.bin ? { bin: this.options.bin } : {}),
      onFallback: reason => this.options.log?.(`[riffet] gate ${record.gate?.mode ?? 'udp'} fallback to WebSocket: ${reason.message}`),
    });
  }

  close(): void {
    this.closed = true;
    const active = this.running; this.running = undefined;
    if (active) {
      if (active.child.exitCode === null && active.child.signalCode === null) active.child.kill('SIGTERM');
      void active.closeBridge();
    }
    const starting = this.starting; this.starting = undefined;
    if (starting) {
      if (starting.child && starting.child.exitCode === null && starting.child.signalCode === null) starting.child.kill('SIGTERM');
      if (starting.closeBridge) void starting.closeBridge();
    }
    try { rmSync(joinPath(this.options.stateDir, 'gate-clients'), { recursive: true, force: true }); } catch { /* ignore */ }
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const next = this.opChain.then(task, task);
    this.opChain = next.catch(() => undefined);
    return next;
  }

  private async stopListenerInternal(): Promise<void> {
    const active = this.running; this.running = undefined;
    if (!active) return;
    const { child, closeBridge } = active;
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise<void>(resolve => {
        const killTimer = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); resolve(); }, 2_000);
        killTimer.unref();
        child.once('exit', () => { clearTimeout(killTimer); resolve(); });
        child.kill('SIGTERM');
      });
    }
    await closeBridge();
  }

  private async restartListenerInternal(opts: GateStartOptions): Promise<void> {
    if (this.closed) return;
    const bin = this.resolveBin();
    if (!bin) throw new AppError('GATE_UNAVAILABLE', 'riffet-gate binary is not installed on this machine', 503);
    const backendPort = this.options.backendPort();
    if (!backendPort) throw new AppError('GATE_BACKEND_UNAVAILABLE', 'Riffet HTTP server port is not listening yet', 503);
    if (!this.configHash) {
      const payload = { privateKey: this.identity.privateKey, peers: this.peers };
      this.configHash = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
      writeSecretJson(this.serverConfigPath, payload);
    }
    await this.stopListenerInternal();
    if (this.closed) return;

    const bridge = await createGateTunnelBridge(this.options.backendPort);
    if (this.closed) {
      await bridge.close();
      return;
    }

    const args = opts.mode === 'udp'
      ? ['udp-server', '--listen', opts.listenAddr.trim(), '--backend', `127.0.0.1:${bridge.port}`, '--config', this.serverConfigPath]
      : ['stealth-server', '--listen', opts.listenAddr.trim(), '--fallback', opts.fallbackAddr!.trim(), '--backend', `127.0.0.1:${bridge.port}`, '--config', this.serverConfigPath];

    const child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    const startingHandle = { child, closeBridge: bridge.close };
    this.starting = startingHandle;
    let stderr = '';
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-1000); });

    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => { if (!settled) { settled = true; resolve(); } }, 150);
        child.once('error', err => { if (!settled) { settled = true; clearTimeout(timer); reject(new AppError('GATE_START_FAILED', `Failed to start riffet-gate: ${err.message}`, 500)); } });
        child.once('exit', code => {
          if (settled) return;
          settled = true; clearTimeout(timer);
          const detail = stderr.trim().split('\n').pop();
          reject(new AppError('GATE_START_FAILED', `riffet-gate exited (${code ?? 'signal'})${detail ? `: ${detail}` : ''}`, 500));
        });
      });
    } catch (error) {
      if (this.starting === startingHandle) this.starting = undefined;
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await bridge.close();
      throw error;
    }

    if (this.starting === startingHandle) this.starting = undefined;
    if (this.closed) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await bridge.close();
      return;
    }

    const entry: RunningListener = {
      mode: opts.mode,
      listenAddr: opts.listenAddr.trim(),
      ...(opts.fallbackAddr?.trim() ? { fallbackAddr: opts.fallbackAddr.trim() } : {}),
      child,
      bridgePort: bridge.port,
      closeBridge: bridge.close,
    };
    this.running = entry;
    child.once('exit', () => {
      if (this.running === entry) this.running = undefined;
      void entry.closeBridge();
    });
  }
}
