import { spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';

const PSK_DOMAIN = Buffer.from('riffet-gate-psk-v1\0', 'utf8');
const KNOCK_DOMAIN = Buffer.from('riffet-gate-knock-v1\0', 'utf8');
const RELAY_ROOM_DOMAIN = Buffer.from('riffet-relay-room', 'utf8');

export const STEALTH_KNOCK_WINDOW_SECS = 30;
export const STEALTH_KNOCK_NONCE_BYTES = 8;
export const STEALTH_KNOCK_TAG_BYTES = 16;
export const STEALTH_KNOCK_BYTES = STEALTH_KNOCK_NONCE_BYTES + STEALTH_KNOCK_TAG_BYTES;
export const DEFAULT_GATE_FALLBACK_MS = 1_500;
const READY_MARKER = 'riffet-gate:ready';

function isExecutableFile(candidate: string | undefined): candidate is string {
  if (!candidate || !existsSync(candidate)) return false;
  try {
    if (!statSync(candidate).isFile()) return false;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function repoRoots(): string[] {
  const roots: string[] = [];
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    for (const rel of ['..', '../..', '../../../..']) {
      const candidate = resolve(here, rel);
      if (!roots.includes(candidate)) roots.push(candidate);
    }
  } catch {
    /* ignore */
  }
  return roots;
}

/**
 * Resolves the staged `riffet-gate` native binary (`bin/gate/riffet-gate-<platform>-<arch>`),
 * honoring an explicit `RIFFET_GATE_BIN` override when present.
 */
export function gateExecutable(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const override = env.RIFFET_GATE_BIN?.trim();
  if (override) return isExecutableFile(override) ? override : undefined;

  const ext = process.platform === 'win32' ? '.exe' : '';
  const platformName = `riffet-gate-${process.platform}-${process.arch}${ext}`;
  const genericName = `riffet-gate${ext}`;
  for (const root of repoRoots()) {
    for (const candidate of [
      join(root, 'bin', 'gate', platformName),
      join(root, 'bin', platformName),
      join(root, 'bin', genericName),
    ]) {
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  for (const root of repoRoots()) {
    const local = join(root, 'crates', 'riffet-gate', 'target', 'release', genericName);
    if (isExecutableFile(local)) return local;
  }
  return undefined;
}

/**
 * Derives the raw 32-byte post-quantum-resistant PSK from a raw invite secret buffer,
 * matching Rust `riffet_gate::noise::derive_psk` byte-for-byte.
 */
export function deriveLinkPskBytes(inviteKey: Buffer | Uint8Array): Buffer {
  return createHash('blake2s256').update(PSK_DOMAIN).update(inviteKey).digest();
}

/**
 * Domain-separated BLAKE2s-256 KDF deriving a base64url-encoded 32-byte PSK
 * from a Riffet pairing invite key (`LinkInvite.key`).
 */
export function deriveLinkPsk(inviteKeyBase64Url: string): string {
  const rawKey = Buffer.from(inviteKeyBase64Url.trim(), 'base64url');
  return deriveLinkPskBytes(rawKey).toString('base64url');
}

/**
 * Derives the opaque 32-byte blind relay rendezvous token matching
 * Rust `riffet_gate::relay::derive_rendezvous_token`: `BLAKE2s("riffet-relay-room" || psk || slot_be)`.
 */
export function deriveRelayToken(psk: Buffer | Uint8Array, slot: bigint | number): Buffer {
  const slotBuf = Buffer.alloc(8);
  slotBuf.writeBigUInt64BE(BigInt(slot));
  return createHash('blake2s256').update(RELAY_ROOM_DOMAIN).update(psk).update(slotBuf).digest();
}

function knockTag(psk: Buffer | Uint8Array, windowNum: bigint, nonce: Buffer): Buffer {
  const winBuf = Buffer.alloc(8);
  winBuf.writeBigUInt64BE(windowNum);
  return createHmac('sha256', psk)
    .update(KNOCK_DOMAIN)
    .update(winBuf)
    .update(nonce)
    .digest()
    .subarray(0, STEALTH_KNOCK_TAG_BYTES);
}

/**
 * Computes the 24-byte prefix-free time-windowed HMAC stealth knock header
 * (`nonce(8) || HMAC-SHA256[:16]`) matching Rust `riffet_gate::stealth::compute_knock`.
 */
export function computeStealthKnock(
  psk: Buffer,
  nowMs: number = Date.now(),
  nonce: Buffer = randomBytes(STEALTH_KNOCK_NONCE_BYTES),
): Buffer {
  if (nonce.length !== STEALTH_KNOCK_NONCE_BYTES) {
    throw new Error(`stealth knock nonce must be ${STEALTH_KNOCK_NONCE_BYTES} bytes`);
  }
  const windowNum = BigInt(Math.floor(nowMs / 1000 / STEALTH_KNOCK_WINDOW_SECS));
  const tag = knockTag(psk, windowNum, nonce);
  return Buffer.concat([nonce, tag]);
}

/**
 * Verifies a 24-byte stealth knock header with ±1 time-window (30s) tolerance and optional replay cache.
 */
export function verifyStealthKnock(
  candidate: Buffer,
  psk: Buffer,
  nowMs: number = Date.now(),
  replayCache?: Set<string>,
): boolean {
  if (candidate.length !== STEALTH_KNOCK_BYTES) return false;
  const nonce = candidate.subarray(0, STEALTH_KNOCK_NONCE_BYTES);
  const givenTag = candidate.subarray(STEALTH_KNOCK_NONCE_BYTES);
  const currentWindow = BigInt(Math.floor(nowMs / 1000 / STEALTH_KNOCK_WINDOW_SECS));
  const windows = [
    currentWindow > 0n ? currentWindow - 1n : 0n,
    currentWindow,
    currentWindow + 1n,
  ];

  for (const w of windows) {
    const expected = knockTag(psk, w, nonce);
    if (timingSafeEqual(expected, givenTag)) {
      if (replayCache) {
        const key = `${w.toString()}:${nonce.toString('hex')}`;
        if (replayCache.has(key)) return false;
        replayCache.add(key);
      }
      return true;
    }
  }
  return false;
}

export interface GateUdpTransportOptions {
  /** UDP endpoint (`host:port`, e.g. `127.0.0.1:4433`). */
  remote: string;
  /** Path to JSON client config (`privateKey`, `serverPublicKey`, `psk`). */
  configPath: string;
  /** Handshake timeout in ms (default 1500ms). */
  timeoutMs?: number;
  /** Optional explicit binary path; defaults to `gateExecutable()`. */
  bin?: string;
}

/**
 * Spawns `riffet-gate udp-client` and returns a `Duplex` byte stream once the
 * Noise_IKpsk2 UDP handshake completes.
 */
export function gateUdpTransport(options: GateUdpTransportOptions): Promise<Duplex> {
  const bin = options.bin ?? gateExecutable();
  if (!bin) {
    return Promise.reject(new Error('riffet-gate binary not found'));
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_GATE_FALLBACK_MS;
  const child = spawn(
    bin,
    ['udp-client', '--remote', options.remote, '--config', options.configPath, '--timeout-ms', String(timeoutMs)],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );
  child.stdin.on('error', () => undefined);
  child.stdout.on('error', () => undefined);

  return new Promise<Duplex>((resolvePromise, rejectPromise) => {
    let settled = false;
    let stderr = '';
    let stream: Duplex | undefined;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      child.stdin.destroy();
      child.stdout.destroy();
      rejectPromise(err);
    };

    const timer = setTimeout(() => {
      fail(new Error(`riffet-gate UDP handshake timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref();

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-2000);
      if (!settled && stderr.includes(READY_MARKER)) {
        settled = true;
        clearTimeout(timer);
        stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
        stream.once('close', () => {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
        });
        resolvePromise(stream);
      }
    });

    child.once('error', error => {
      if (!settled) fail(error);
      else if (stream && !stream.destroyed) stream.destroy(error);
    });

    child.once('exit', code => {
      const detail = stderr.trim().split('\n').pop();
      const err = new Error(`riffet-gate exited with ${code ?? 'signal'}${detail ? `: ${detail}` : ''}`);
      if (!settled) fail(err);
      else if (stream && !stream.destroyed) stream.destroy(code ? err : undefined);
    });
  });
}

export interface DualTrackTransportOptions {
  /** Primary UDP stealth gateway options (used if `tryGate` is not supplied). */
  gate?: GateUdpTransportOptions;
  /** Optional custom primary gate dialer (for testing or custom transports). */
  tryGate?: () => Promise<Duplex>;
  /** Fallback transport (typically `websocketTransport`) invoked when UDP fails or times out. */
  fallback: () => Promise<Duplex>;
  /** Maximum time to wait for the UDP stealth gateway before transparently falling back (default 1500ms). */
  fallbackAfterMs?: number;
  /** Optional diagnostic callback invoked whenever fallback triggers. */
  onFallback?: (reason: Error) => void;
}

export interface DualTrackTransportResult {
  stream: Duplex;
  track: 'gate-udp' | 'websocket';
  fallbackReason?: string;
}

/**
 * Dual-track transport: attempts `riffet-gate` UDP stealth transport with a tight deadline
 * (`fallbackAfterMs`, default 1500ms), and transparently falls back to WebSocket transport on
 * failure or firewall UDP drop — guaranteeing zero UX regression.
 */
export async function dualTrackTransport(
  options: DualTrackTransportOptions,
): Promise<DualTrackTransportResult> {
  const fallbackAfterMs = options.fallbackAfterMs ?? DEFAULT_GATE_FALLBACK_MS;

  const dialGate = options.tryGate
    ?? (options.gate
      ? () => gateUdpTransport({ ...options.gate!, timeoutMs: options.gate!.timeoutMs ?? fallbackAfterMs })
      : undefined);

  if (!dialGate) {
    const reason = new Error('riffet-gate UDP transport is not configured');
    options.onFallback?.(reason);
    const stream = await options.fallback();
    return { stream, track: 'websocket', fallbackReason: reason.message };
  }

  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lateStream: Duplex | undefined;

  try {
    const gateStream = await new Promise<Duplex>((resolvePromise, rejectPromise) => {
      timer = setTimeout(() => {
        timedOut = true;
        rejectPromise(new Error(`riffet-gate UDP timed out after ${fallbackAfterMs}ms`));
      }, fallbackAfterMs);

      dialGate().then(
        stream => {
          if (timedOut) {
            lateStream = stream;
            stream.destroy();
            return;
          }
          clearTimeout(timer);
          resolvePromise(stream);
        },
        err => {
          if (timedOut) return;
          clearTimeout(timer);
          rejectPromise(err instanceof Error ? err : new Error(String(err)));
        },
      );
    });
    return { stream: gateStream, track: 'gate-udp' };
  } catch (error) {
    clearTimeout(timer);
    if (lateStream && !lateStream.destroyed) lateStream.destroy();
    const reason = error instanceof Error ? error : new Error(String(error));
    options.onFallback?.(reason);
    const stream = await options.fallback();
    return { stream, track: 'websocket', fallbackReason: reason.message };
  }
}
