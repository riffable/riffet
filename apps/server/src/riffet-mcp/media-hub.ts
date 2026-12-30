/*
 * MediaHub — server-side VS2 H.264 fan-out for the unified phone screen
 * (docs/design/virtual-screen-streaming-v2.md §4.4–4.5).
 *
 * One encoder source per `deviceId:target`; the same VS2 `Buffer` is handed to every viewer
 * without copying, decoding, transcoding or persisting. Slow viewers drop DELTA frames and ask
 * for a coalesced IDR; CONFIG is always delivered. Viewer-count zero arms a 2 s idle teardown
 * that tells the source to stop and closes it. Revocation / control-off tears the device down
 * immediately and closes every viewer with 4403.
 *
 * The hub is transport-agnostic: sources and viewers are structural sockets so the same logic
 * serves the device WebSocket route, an adb-forward TCP socket (Path B) and the plugin channel.
 */

import type { Socket } from 'node:net';
import type { VirtualDisplayTarget } from '@riffet/plugin-api';
import { AppError } from '../errors.js';
import { VIRTUAL_SCREEN_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import {
  parseVs2Header,
  VS2_FLAG_CONFIG,
  VS2_FLAG_KEY,
  VS2_HEADER_SIZE,
} from './vstream-wire.js';

/** WS close code: device control was revoked or switched off (design §4.2). */
export const MEDIA_REVOKED_CLOSE_CODE = 4403;
/** Viewers above this `bufferedAmount` start dropping P frames (~250 ms of 1.5 Mbps). */
export const VIEWER_BACKPRESSURE_BYTES = 48 * 1024;
/** No viewers for this long before the encoder is stopped. */
export const IDLE_TEARDOWN_MS = 2_000;
/** IDR requests from multiple viewers are merged into one per source in this window. */
export const IDR_COALESCE_MS = 200;

export type MediaStreamKey = `${string}:${VirtualDisplayTarget}`;

export function mediaStreamKey(deviceId: string, target: VirtualDisplayTarget): MediaStreamKey {
  return `${deviceId}:${target}`;
}

/** State a viewer learns about its source. `revoked` is followed by a 4403 close. */
export type MediaSourceState = 'live' | 'lost' | 'unavailable' | 'revoked';

export interface MediaSourceMeta {
  width: number;
  height: number;
  fps?: number;
  codec?: string;
}

/** Extra parameters the viewer attach carries so the start request can configure the encoder. */
export interface MediaStartHint {
  sessionId?: string;
  maxEdge?: number;
  fps?: number;
  bitrate?: number;
  width?: number;
  height?: number;
}

/** The device-side media connection (`/api/devices/me/media` WS or an adb media socket). */
export interface MediaSourceSocket {
  send(data: string | Buffer): void;
  close?(code?: number, reason?: string): void;
  /** Optional Node-style event subscription; the hub uses `close` when available. */
  on?(event: 'close', listener: () => void): unknown;
}

/** A viewer of one stream key; the plugin channel or a test fake implements this. */
export interface MediaViewer {
  /** Deliver one complete VS2 frame. The `Buffer` is the source's own, shared reference. */
  send(frame: Buffer): void;
  /** Bytes the viewer's own send queue still holds (ws `bufferedAmount`). */
  bufferedAmount(): number;
  /** Hub-maintained latch: DELTA frames are dropped until the next KEY clears it. */
  awaitingKey?: boolean;
  onSourceState?(state: MediaSourceState, meta?: MediaSourceMeta): void;
  /** Called on revocation before the socket is closed with 4403. */
  onRevoked?(): void;
  close?(code?: number, reason?: string): void;
}

/** A low-latency device input connection (`/api/devices/me/input` WS). */
export interface MediaInputSocket {
  send(data: string): void;
  close?(code?: number, reason?: string): void;
  on?(event: 'close', listener: () => void): unknown;
  /** ws readyState: 1 = OPEN. Absent means "always writable" for test fakes. */
  readyState?: number;
}

export type MediaInputMessage =
  | { op: 'pointer'; target: VirtualDisplayTarget; phase: 'down' | 'move' | 'up' | 'cancel'; x: number; y: number }
  | { op: 'key'; target: VirtualDisplayTarget; keyCode: number };

export interface MediaSourceStats {
  frames: number;
  fps: number;
  lastFrameAt: number;
  dropped: number;
}

export interface MediaHubAuth {
  onDeviceRevoked(listener: (deviceId: string) => void): () => void;
}

export interface MediaHubOptions {
  now?: () => number;
  idleTeardownMs?: number;
  idrCoalesceMs?: number;
  backpressureBytes?: number;
  /** Subscribes the hub to device revocation; app.ts may instead call teardownDevice itself. */
  auth?: MediaHubAuth;
  /** A viewer appeared with no live source: ask the server to start the device stream. */
  onStartRequested?: (deviceId: string, target: VirtualDisplayTarget, hint: MediaStartHint) => void | Promise<void>;
}

interface SourceEntry {
  deviceId: string;
  target: VirtualDisplayTarget;
  key: MediaStreamKey;
  socket: MediaSourceSocket;
  meta: MediaSourceMeta;
  config: Buffer | null;
  stats: { frames: number; dropped: number; lastFrameAt: number; frameTimes: number[] };
  /** Latest device-reported `{ t: 'stats' }` control payload (fps/kbps/encMs/...). */
  deviceStats: Record<string, unknown> | null;
  lastIdrAt: number;
  closed: boolean;
}

export class MediaHub {
  private readonly sources = new Map<MediaStreamKey, SourceEntry>();
  /** The single active source key per device (one target at a time). */
  private readonly deviceSource = new Map<string, MediaStreamKey>();
  private readonly viewers = new Map<MediaStreamKey, Set<MediaViewer>>();
  private readonly idleTimers = new Map<MediaStreamKey, NodeJS.Timeout>();
  private readonly startFlights = new Map<MediaStreamKey, Promise<void>>();
  private readonly inputSockets = new Map<string, MediaInputSocket>();
  private readonly now: () => number;
  private readonly idleTeardownMs: number;
  private readonly idrCoalesceMs: number;
  private readonly backpressureBytes: number;
  private readonly onStartRequested: MediaHubOptions['onStartRequested'];
  private readonly offRevoked: (() => void) | undefined;

  constructor(options: MediaHubOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.idleTeardownMs = options.idleTeardownMs ?? IDLE_TEARDOWN_MS;
    this.idrCoalesceMs = options.idrCoalesceMs ?? IDR_COALESCE_MS;
    this.backpressureBytes = options.backpressureBytes ?? VIEWER_BACKPRESSURE_BYTES;
    this.onStartRequested = options.onStartRequested;
    if (options.auth) this.offRevoked = options.auth.onDeviceRevoked(id => this.teardownDevice(id));
  }

  /** Unsubscribe the revocation hook. Timers are left for process exit. */
  dispose(): void {
    this.offRevoked?.();
    for (const timer of this.idleTimers.values()) clearTimeout(timer);
    this.idleTimers.clear();
  }

  // ── Device media sources ──────────────────────────────────────────────────

  /**
   * Register (or replace) the active source for a device/target. A device has at most one active
   * source: registering another target cleanly closes the previous one and tells its viewers it lost.
   */
  registerMediaSource(deviceId: string, target: VirtualDisplayTarget, meta: MediaSourceMeta, socket: MediaSourceSocket): void {
    const key = mediaStreamKey(deviceId, target);
    const currentKey = this.deviceSource.get(deviceId);
    if (currentKey && currentKey !== key) {
      const previous = this.sources.get(currentKey);
      if (previous) this.closeSource(previous, { notifyLost: true, code: 1000, reason: 'target switched' });
    }
    const existing = this.sources.get(key);
    if (existing && existing.socket !== socket) {
      this.closeSource(existing, { notifyLost: true, code: 1000, reason: 'source replaced' });
    }

    const source: SourceEntry = {
      deviceId, target, key, socket,
      meta: { ...meta },
      config: null,
      stats: { frames: 0, dropped: 0, lastFrameAt: 0, frameTimes: [] },
      deviceStats: null,
      lastIdrAt: 0,
      closed: false,
    };
    this.sources.set(key, source);
    // Registration can race the RPC reply. A late failure no longer belongs to these viewers.
    this.startFlights.delete(key);
    this.deviceSource.set(deviceId, key);
    // A slow device can finish opening after every viewer has already fallen back to JPEG.
    if (!this.viewers.get(key)?.size) this.armIdleTeardown(key);
    if (typeof socket.on === 'function') {
      // Identity-guard: a replaced source's late close must not tear down the new owner.
      socket.on('close', () => this.unregisterMediaSource(deviceId, target, socket));
    }

    // Viewers attached while the start RPC was in flight now get the live state; the CONFIG frame
    // follows immediately from the encoder and is cached/fanned out by pushFrame.
    for (const viewer of this.viewers.get(key) ?? []) {
      this.safe(() => viewer.onSourceState?.('live', source.meta));
    }
    this.requestIdr(deviceId, target);
  }

  /** Remove a source after its socket closed. Idempotent; notifies viewers once. An `owner`
   *  mismatch (a newer socket already replaced this one) is ignored. */
  unregisterMediaSource(deviceId: string, target: VirtualDisplayTarget, owner?: MediaSourceSocket): void {
    const key = mediaStreamKey(deviceId, target);
    const source = this.sources.get(key);
    if (!source) return;
    if (owner && source.socket !== owner) return;
    this.closeSource(source, { notifyLost: true });
  }

  /**
   * Feed one complete binary VS2 frame from the source. Malformed frames are ignored. The exact
   * `frame` Buffer is shared with every viewer (zero-copy fan-out). Accepts the explicit
   * `(deviceId, target, frame)` form or the shorter `(deviceId, frame)` (target defaults to virtual).
   */
  pushFrame(deviceId: string, target: VirtualDisplayTarget | Buffer, frame?: Buffer): void {
    const resolvedTarget: VirtualDisplayTarget = typeof target === 'string' ? target : 'virtual';
    const buffer = typeof target === 'string' ? frame : target;
    if (!buffer) return;
    const key = mediaStreamKey(deviceId, resolvedTarget);
    const source = this.sources.get(key);
    if (!source || source.closed) return;
    let header;
    try {
      header = parseVs2Header(buffer);
    } catch {
      return; // a corrupt frame never tears down the stream
    }

    const at = this.now();
    const stats = source.stats;
    stats.frames += 1;
    stats.lastFrameAt = at;
    stats.frameTimes.push(at);
    while (stats.frameTimes.length > 0 && at - stats.frameTimes[0]! >= 1000) stats.frameTimes.shift();

    const isConfig = (header.flags & VS2_FLAG_CONFIG) !== 0;
    const isKey = (header.flags & VS2_FLAG_KEY) !== 0;
    if (isConfig) source.config = buffer;

    const viewers = this.viewers.get(key);
    if (!viewers || viewers.size === 0) return;

    for (const viewer of [...viewers]) {
      if (isConfig) {
        // CONFIG (SPS/PPS) must always get through, even to a congested viewer.
        this.deliver(viewer, buffer);
        continue;
      }
      if (isKey) {
        viewer.awaitingKey = false;
        this.deliver(viewer, buffer);
        continue;
      }
      // DELTA / non-key frame: drop while this viewer is waiting for an IDR or its queue is high.
      const congested = viewer.awaitingKey === true || this.bufferedAmount(viewer) > this.backpressureBytes;
      if (congested) {
        viewer.awaitingKey = true;
        stats.dropped += 1;
        this.requestIdr(deviceId, resolvedTarget);
        continue;
      }
      this.deliver(viewer, buffer);
    }
  }

  /** Latest stats for a source, or undefined when no source is registered. */
  getStats(deviceId: string, target: VirtualDisplayTarget): MediaSourceStats | undefined {
    const source = this.sources.get(mediaStreamKey(deviceId, target));
    if (!source) return undefined;
    const at = this.now();
    const recent = source.stats.frameTimes.filter(t => at - t < 1000).length;
    return {
      frames: source.stats.frames,
      fps: recent,
      lastFrameAt: source.stats.lastFrameAt,
      dropped: source.stats.dropped,
    };
  }

  /** Cached CONFIG frame for a key (used by tests / diagnostics). */
  cachedConfig(deviceId: string, target: VirtualDisplayTarget): Buffer | null {
    return this.sources.get(mediaStreamKey(deviceId, target))?.config ?? null;
  }

  /** Record a device-reported `stats` control message (fps/kbps/encMs/queueMs/...). */
  recordSourceStats(deviceId: string, target: VirtualDisplayTarget, stats: Record<string, unknown>): void {
    const source = this.sources.get(mediaStreamKey(deviceId, target));
    if (source) source.deviceStats = stats;
  }

  /** Latest device-reported stats payload, if any. */
  deviceStats(deviceId: string, target: VirtualDisplayTarget): Record<string, unknown> | null {
    return this.sources.get(mediaStreamKey(deviceId, target))?.deviceStats ?? null;
  }

  /** Ask the source for an IDR, coalescing requests within {@link IDR_COALESCE_MS} per key. */
  requestIdr(deviceId: string, target: VirtualDisplayTarget): void {
    const key = mediaStreamKey(deviceId, target);
    const source = this.sources.get(key);
    if (!source || source.closed) return;
    const at = this.now();
    if (at - source.lastIdrAt < this.idrCoalesceMs) return;
    source.lastIdrAt = at;
    this.sendSourceControl(source, { t: 'idr' });
  }

  // ── Viewers ───────────────────────────────────────────────────────────────

  /**
   * Attach a viewer to a stream key. A live source immediately replays its cached CONFIG, reports
   * `live` and requests a coalesced IDR. Without a source it single-flights `onStartRequested`.
   * Returns an idempotent `detach()` that arms the 2 s idle teardown when the last viewer leaves.
   */
  attachViewer(
    deviceId: string,
    target: VirtualDisplayTarget,
    viewer: MediaViewer,
    startHint: MediaStartHint = {},
  ): () => void {
    const key = mediaStreamKey(deviceId, target);
    this.clearIdleTimer(key);

    let set = this.viewers.get(key);
    if (!set) {
      set = new Set();
      this.viewers.set(key, set);
    }
    set.add(viewer);

    const source = this.sources.get(key);
    if (source && !source.closed) {
      if (source.config) this.safe(() => viewer.send(source.config!));
      this.safe(() => viewer.onSourceState?.('live', source.meta));
      this.requestIdr(deviceId, target);
    } else {
      this.requestStart(deviceId, target, startHint, key);
    }

    let detached = false;
    return () => {
      if (detached) return;
      detached = true;
      const current = this.viewers.get(key);
      if (!current) return;
      current.delete(viewer);
      if (current.size === 0) this.armIdleTeardown(key);
    };
  }

  /** Number of viewers currently attached to a key (tests / diagnostics). */
  viewerCount(deviceId: string, target: VirtualDisplayTarget): number {
    return this.viewers.get(mediaStreamKey(deviceId, target))?.size ?? 0;
  }

  private requestStart(deviceId: string, target: VirtualDisplayTarget, hint: MediaStartHint, key: MediaStreamKey): void {
    const inFlight = this.startFlights.get(key);
    if (inFlight) return; // single-flight per deviceId:target
    if (!this.onStartRequested) return;
    // Invoke synchronously so concurrent attaches in the same tick coalesce; track the result for the flight window.
    let result: unknown;
    try {
      result = this.onStartRequested(deviceId, target, hint);
    } catch (error) {
      result = Promise.reject(error);
    }
    const flight: Promise<void> = Promise.resolve(result)
      .then(() => undefined)
      .catch(() => {
        // The start could not be triggered; tell waiting viewers they are unavailable (the channel
        // layer can fall back to JPEG). A later source registration still reports `live`.
        if (this.startFlights.get(key) !== flight) return;
        for (const viewer of this.viewers.get(key) ?? []) this.safe(() => viewer.onSourceState?.('unavailable'));
      })
      .finally(() => { if (this.startFlights.get(key) === flight) this.startFlights.delete(key); });
    this.startFlights.set(key, flight);
  }

  private armIdleTeardown(key: MediaStreamKey): void {
    this.clearIdleTimer(key);
    const timer = setTimeout(() => {
      this.idleTimers.delete(key);
      const viewers = this.viewers.get(key);
      if (viewers && viewers.size > 0) return; // a quick rejoin cancelled/replaced this race
      const source = this.sources.get(key);
      if (source && !source.closed) {
        // Tell the device to stop encoding, then close the source connection cleanly.
        this.sendSourceControl(source, { t: 'stop' });
        this.closeSource(source, { notifyLost: false, code: 1000, reason: 'idle' });
      }
      if (viewers && viewers.size === 0) this.viewers.delete(key);
    }, this.idleTeardownMs);
    timer.unref?.();
    this.idleTimers.set(key, timer);
  }

  private clearIdleTimer(key: MediaStreamKey): void {
    const timer = this.idleTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.idleTimers.delete(key);
    }
  }

  private cancelDeviceIdleTimers(deviceId: string): void {
    const prefix = `${deviceId}:`;
    for (const key of [...this.idleTimers.keys()]) {
      if (key.startsWith(prefix)) this.clearIdleTimer(key);
    }
  }

  // ── Device input fast lane ─────────────────────────────────────────────────

  /** Register the device's open input WebSocket; a newer connection replaces the previous one. */
  registerInputSocket(deviceId: string, socket: MediaInputSocket): () => void {
    const previous = this.inputSockets.get(deviceId);
    if (previous && previous !== socket) {
      try { previous.close?.(1000, 'input replaced'); } catch { /* already gone */ }
    }
    this.inputSockets.set(deviceId, socket);
    if (typeof socket.on === 'function') {
      socket.on('close', () => {
        if (this.inputSockets.get(deviceId) === socket) this.inputSockets.delete(deviceId);
      });
    }
    return () => {
      if (this.inputSockets.get(deviceId) === socket) this.inputSockets.delete(deviceId);
    };
  }

  /**
   * Send a pointer/key event straight down the device input socket. Returns false when no input
   * socket is connected or the write failed, so the caller can fall back to the RPC path.
   */
  sendInput(deviceId: string, payload: MediaInputMessage): boolean {
    const socket = this.inputSockets.get(deviceId);
    if (!socket) return false;
    if (typeof socket.readyState === 'number' && socket.readyState !== 1) return false;
    try {
      socket.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  isInputConnected(deviceId: string): boolean {
    return this.inputSockets.has(deviceId);
  }

  // ── Revocation / control-off teardown ──────────────────────────────────────

  /** Immediately close every media/input socket and viewer of one device; no idle grace. */
  teardownDevice(deviceId: string): void {
    this.cancelDeviceIdleTimers(deviceId);
    this.startFlights.delete(mediaStreamKey(deviceId, 'main'));
    this.startFlights.delete(mediaStreamKey(deviceId, 'virtual'));

    for (const key of [...this.sources.keys()]) {
      if (!key.startsWith(`${deviceId}:`)) continue;
      const source = this.sources.get(key);
      if (source) this.closeSource(source, { notifyLost: false, code: MEDIA_REVOKED_CLOSE_CODE, reason: 'device revoked' });
    }
    this.deviceSource.delete(deviceId);

    const input = this.inputSockets.get(deviceId);
    if (input) {
      try { input.close?.(MEDIA_REVOKED_CLOSE_CODE, 'device revoked'); } catch { /* already closed */ }
      this.inputSockets.delete(deviceId);
    }

    for (const key of [...this.viewers.keys()]) {
      if (!key.startsWith(`${deviceId}:`)) continue;
      const set = this.viewers.get(key);
      if (!set) continue;
      for (const viewer of [...set]) {
        this.safe(() => viewer.onRevoked?.());
        this.safe(() => viewer.close?.(MEDIA_REVOKED_CLOSE_CODE, 'device control revoked'));
      }
      set.clear();
      this.viewers.delete(key);
    }
  }

  // ── Internals ──────────────────────────────────────────────────────────────

  private bufferedAmount(viewer: MediaViewer): number {
    try {
      const value = viewer.bufferedAmount();
      return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
    } catch {
      return 0;
    }
  }

  private deliver(viewer: MediaViewer, frame: Buffer): void {
    try {
      viewer.send(frame);
    } catch {
      // A dead viewer must not break fan-out to the others; its socket close/detach removes it.
    }
  }

  private sendSourceControl(source: SourceEntry, message: Record<string, unknown>): void {
    if (source.closed) return;
    try {
      source.socket.send(JSON.stringify(message));
    } catch {
      // The close handler / next frame will reap the source.
    }
  }

  private closeSource(
    source: SourceEntry,
    options: { notifyLost: boolean; code?: number; reason?: string },
  ): void {
    if (source.closed) return;
    source.closed = true;
    this.clearIdleTimer(source.key);
    if (this.sources.get(source.key) === source) this.sources.delete(source.key);
    if (this.deviceSource.get(source.deviceId) === source.key) this.deviceSource.delete(source.deviceId);

    try { source.socket.close?.(options.code ?? 1000, options.reason); } catch { /* already closed */ }

    if (options.notifyLost) {
      const viewers = this.viewers.get(source.key);
      if (viewers) {
        for (const viewer of [...viewers]) this.safe(() => viewer.onSourceState?.('lost'));
      }
    }
  }

  private safe(fn: () => void): void {
    try { fn(); } catch { /* one viewer/listener failure never breaks the hub */ }
  }
}

/** One launchable app from a `list_apps` result. */
export interface MediaAppInfo { packageName: string; label: string }

/** Validated encoder parameters for `stream_start` / daemon `stream.start`. */
export interface StreamStartParams {
  target?: VirtualDisplayTarget;
  width?: number;
  height?: number;
  fps?: number;
  bitrate?: number;
  maxEdge?: number;
}

function boundedInt(value: unknown, min: number, max: number, label = 'value'): number | undefined {
  if (value === undefined) return undefined;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new AppError('INVALID_ARGUMENT', `${label} must be an integer from ${min} to ${max}`, 400);
  }
  return n;
}

/** Validate and flatten stream-start parameters into the plugin/daemon argument object. */
export function normalizeStreamStartArgs(input: Partial<StreamStartParams>, target: VirtualDisplayTarget): Record<string, unknown> {
  const args: Record<string, unknown> = { target };
  const width = boundedInt(input.width, 16, 7680, 'width');
  const height = boundedInt(input.height, 16, 7680, 'height');
  const fps = boundedInt(input.fps, 1, 120, 'fps');
  const bitrate = boundedInt(input.bitrate, 10_000, 50_000_000, 'bitrate');
  const maxEdge = boundedInt(input.maxEdge, 160, 2560, 'maxEdge');
  if (width !== undefined) args.width = width;
  if (height !== undefined) args.height = height;
  if (fps !== undefined) args.fps = fps;
  if (bitrate !== undefined) args.bitrate = bitrate;
  if (maxEdge !== undefined) args.maxEdge = maxEdge;
  return args;
}

/** Normalize a plugin/daemon `list_apps` payload (`apps`/`list`/`items`/array) into rows. */
export function normalizeVirtualScreenApps(result: Record<string, unknown> | unknown[]): MediaAppInfo[] {
  const rawList = Array.isArray(result) ? result
    : Array.isArray(result.apps) ? result.apps
    : Array.isArray(result.list) ? result.list
    : Array.isArray(result.items) ? result.items
    : [];
  const apps: MediaAppInfo[] = [];
  const seen = new Set<string>();
  for (const entry of rawList as unknown[]) {
    if (!entry || typeof entry !== 'object') continue;
    const row = entry as Record<string, unknown>;
    const packageName = typeof row.packageName === 'string' ? row.packageName
      : typeof row.package === 'string' ? row.package : '';
    if (!packageName || seen.has(packageName)) continue;
    seen.add(packageName);
    const label = typeof row.label === 'string' && row.label.trim() ? row.label
      : typeof row.name === 'string' && row.name.trim() ? row.name : packageName;
    apps.push({ packageName, label });
  }
  return apps;
}

/** Map a plugin/daemon `stream_start` result onto public result fields. */
export function streamStartResult(r: Record<string, unknown>, fallback?: { width?: number; height?: number }): {
  codec?: string; width?: number; height?: number; fps?: number;
} {
  const num = (key: string, fb?: number) => { const n = Number(r[key]); return Number.isInteger(n) && n > 0 ? n : fb; };
  const fps = num('fps');
  return {
    ...(typeof r.codec === 'string' ? { codec: r.codec } : {}),
    width: num('width', fallback?.width),
    height: num('height', fallback?.height),
    ...(fps !== undefined ? { fps } : {}),
  };
}

/**
 * Incremental length framer for the T2Daemon loopback VS2 TCP stream: feed arbitrary chunks and
 * receive every complete frame as a Buffer view. A declared length above `maxFrameBytes` resets the
 * buffer rather than growing without bound on a desynced stream.
 */
export class Vs2Framer {
  private buffer: Buffer = Buffer.alloc(0);
  constructor(private readonly maxFrameBytes = VIRTUAL_SCREEN_BUDGET.maxFrameBytes) {}

  push(chunk: Buffer): Buffer[] {
    this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
    const frames: Buffer[] = [];
    while (this.buffer.length >= VS2_HEADER_SIZE) {
      const payloadLen = this.buffer.readUInt32BE(20);
      const total = VS2_HEADER_SIZE + payloadLen;
      if (payloadLen > this.maxFrameBytes) { this.buffer = Buffer.alloc(0); break; }
      if (this.buffer.length < total) break;
      frames.push(this.buffer.subarray(0, total));
      this.buffer = this.buffer.subarray(total);
    }
    if (this.buffer.length > this.maxFrameBytes) this.buffer = Buffer.alloc(0);
    return frames;
  }
}

export interface TcpMediaAttachment {
  /** Stop framing and destroy the TCP socket. */
  close(): void;
}

/**
 * Attach a connected loopback TCP socket speaking the T2Daemon JSON media handshake
 * (`{"op":"media","token":"...","target":...}\n` -> `{"ok":true,...}\n` -> VS2 frames)
 * to the hub as a Path B source. The same frame Buffers are pushed to the hub for zero-copy
 * fan-out; outbound control JSON gets a trailing newline for `BufferedReader.readLine()`.
 */
export function attachTcpMediaSource(
  hub: MediaHub,
  socket: Socket,
  options: {
    deviceId: string;
    target: VirtualDisplayTarget;
    token: string;
    meta: MediaSourceMeta;
    maxEdge?: number;
    fps?: number;
    bitrate?: number;
  },
): TcpMediaAttachment {
  const { deviceId, target, token, meta } = options;
  const handshakeReq: Record<string, unknown> = { op: 'media', token, target };
  if (options.maxEdge !== undefined) handshakeReq.maxEdge = options.maxEdge;
  if (options.fps !== undefined) handshakeReq.fps = options.fps;
  if (options.bitrate !== undefined) handshakeReq.bitrate = options.bitrate;
  socket.write(`${JSON.stringify(handshakeReq)}\n`);

  const framer = new Vs2Framer();
  const sourceSocket: MediaSourceSocket = {
    send: data => {
      if (socket.destroyed) return;
      if (typeof data === 'string') socket.write(data.endsWith('\n') ? data : `${data}\n`);
      else socket.write(data);
    },
    close: () => { try { socket.end(); } catch { /* already closed */ } },
    on: (event, listener) => { if (event === 'close') socket.on('close', listener); return socket; },
  };

  let handshakeDone = false;
  let pendingHandshake: Buffer = Buffer.alloc(0);

  const feedFrames = (chunk: Buffer) => {
    for (const frame of framer.push(chunk)) {
      try { parseVs2Header(frame); hub.pushFrame(deviceId, target, frame); } catch { /* skip bad frame */ }
    }
  };

  const onData = (chunk: Buffer) => {
    if (handshakeDone) {
      feedFrames(chunk);
      return;
    }
    pendingHandshake = pendingHandshake.length === 0 ? Buffer.from(chunk) : Buffer.concat([pendingHandshake, chunk]);
    const nl = pendingHandshake.indexOf(0x0a);
    if (nl < 0) {
      if (pendingHandshake.length > 8192) try { socket.destroy(); } catch { /* gone */ }
      return;
    }
    const line = pendingHandshake.subarray(0, nl).toString('utf8').trim();
    const rest = pendingHandshake.subarray(nl + 1);
    pendingHandshake = Buffer.alloc(0);
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      try { socket.destroy(); } catch { /* gone */ }
      return;
    }
    if (parsed.ok !== true) {
      try { socket.destroy(); } catch { /* gone */ }
      return;
    }
    handshakeDone = true;
    const liveMeta: MediaSourceMeta = {
      width: Number(parsed.width) || meta.width,
      height: Number(parsed.height) || meta.height,
      fps: Number(parsed.fps) || meta.fps,
      codec: typeof parsed.codec === 'string' ? parsed.codec : meta.codec,
    };
    hub.registerMediaSource(deviceId, target, liveMeta, sourceSocket);
    if (rest.length > 0) feedFrames(rest);
  };
  socket.on('data', onData);
  socket.on('error', () => { /* close handler reaps the source */ });
  return { close: () => { socket.removeListener('data', onData); try { socket.destroy(); } catch { /* gone */ } } };
}
