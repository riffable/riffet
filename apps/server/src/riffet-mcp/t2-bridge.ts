import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PublicDevice } from '../auth.js';
import { AppError } from '../errors.js';
import { locateAdb, RIFFET_PACKAGES, type AdbResult } from './adb.js';

/*
 * R4 / T2 server bridge for the background virtual display (`apps/mobile/t2-daemon`, a pure Java
 * `app_process` daemon). One hidden virtual display per paired Android phone; the daemon speaks
 * NDJSON over an `adb forward` loopback socket. All device identity is resolved through the
 * phone's `riffet-installation-id` file — never by model or serial guessing.
 *
 * The hard red lines are enforced here, independent of the MCP tool layer:
 *  - every call names device ids that belong to the calling conversation's `device:*` groups;
 *  - the device still exists and has `allowControl === true` (a revoked / control-off device is
 *    torn down at once and every further call is refused);
 *  - launch never names a finance / payment package.
 */

export const T2_REMOTE_DEX = '/data/local/tmp/riffet-t2.dex';
const DAEMON_CLASS = 'riffet.t2.T2Daemon';
const READY_PREFIX = 'RIFFET_T2_READY ';
const SERIAL_RE = /^[A-Za-z0-9._:\-]{1,200}$/;

export const T2_DEFAULT_WIDTH = 1080;
export const T2_DEFAULT_HEIGHT = 2400;
export const T2_DEFAULT_DPI = 420;
/** Sessions left untouched for this long are reclaimed. */
export const T2_DEFAULT_IDLE_MS = 5 * 60_000;
const T2_START_TIMEOUT_MS = 20_000;
const T2_READY_TIMEOUT_MS = 20_000;
const T2_AUTH_TIMEOUT_MS = 10_000;
const T2_REQUEST_TIMEOUT_MS = 30_000;
const T2_SHUTDOWN_TIMEOUT_MS = 2_500;

/**
 * Finance / payment packages the virtual display may never launch. Mirrors
 * `DeviceSafety.kt` `DEFAULT_BLOCKED`; `com.android.vending` is added on the server side because
 * the T2 surface can reach the Play Store's purchase flow too. Keep the two lists in sync.
 */
export const T2_BLOCKED_PACKAGES: ReadonlySet<string> = new Set([
  'com.eg.android.AlipayGphone', // 支付宝
  'com.unionpay', // 云闪付
  'com.icbc', // 工商银行
  'com.chinamworld.main', // 建设银行
  'com.android.bankabc', // 农业银行
  'com.chinamworld.bocmbci', // 中国银行
  'cmb.pb', // 招商银行
  'com.bankcomm.Bankcomm', // 交通银行
  'com.yitong.mbank.psbc', // 邮储银行
  'com.jd.jrapp', // 京东金融
  'com.paypal.android.p2pmobile',
  'com.android.vending', // Google Play
]);

export function isT2BlockedPackage(packageName: string): boolean {
  return T2_BLOCKED_PACKAGES.has(packageName.trim());
}

export interface T2Point { x: number; y: number }

/** The daemon's READY line payload. */
export interface T2ReadyInfo {
  port: number;
  displayId: number;
  width: number;
  height: number;
  dpi: number;
  trusted: boolean;
  ownFocus: boolean;
  frameReady: boolean;
  inputReady: boolean;
}

export interface T2SessionInfo {
  deviceId: string;
  serial: string;
  localPort: number;
  displayId: number;
  width: number;
  height: number;
  dpi: number;
  trusted: boolean;
  ownFocus: boolean;
  frameReady: boolean;
  inputReady: boolean;
}

export interface T2Status {
  adbState: 'ready' | 'no-adb' | 'absent' | 'unauthorized';
  serial?: string;
  dexPath: string;
  dexReady: boolean;
  running: boolean;
  session?: T2SessionInfo & { uptimeMs?: number };
}

export interface T2LaunchInput { packageName: string; component?: string }
export interface T2CaptureInput { maxEdge?: number; quality?: number; includeLuma?: boolean }
export interface T2TapInput { x: number; y: number; holdMs?: number }
export interface T2DragInput { points: T2Point[]; durationMs?: number }
export interface T2KeyInput { keyCode: number }

export interface T2CaptureResult {
  width: number;
  height: number;
  jpegBase64: string;
  lumaBase64?: string;
  lumaWidth?: number;
  lumaHeight?: number;
  timestampMs: number;
  secure: boolean;
  displayId: number;
}

/** The auth surface T2Bridge needs; `Auth` satisfies it. */
export interface T2Auth {
  device(id: string): PublicDevice | undefined;
  installationIdOf(id: string): string | undefined;
  onDeviceRevoked(listener: (id: string) => void): () => void;
}

/** Runs one adb invocation; never rejects (mirrors `DeviceAdb`'s runner). */
export type T2AdbExecutor = (adb: string, args: string[]) => Promise<AdbResult>;

/** Minimal child-process surface the bridge drives; `ChildProcess` satisfies it. */
export interface T2ChildProcess {
  stdout: NodeJS.ReadableStream | null;
  stderr: NodeJS.ReadableStream | null;
  kill(signal?: string): boolean;
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: string, listener: (...args: unknown[]) => void): this;
  removeListener(event: string, listener: (...args: unknown[]) => void): this;
}

export type T2SpawnProcess = (command: string, args: string[]) => T2ChildProcess;

export interface T2BridgeDeps {
  auth: T2Auth;
  adbExecutor?: T2AdbExecutor;
  spawnProcess?: T2SpawnProcess;
  /** Overrides `RIFFET_T2_DEX` and the source-checkout default. */
  dexPath?: string;
  locateAdb?: () => string | undefined;
  idleTimeoutMs?: number;
  requestTimeoutMs?: number;
  readyTimeoutMs?: number;
}

interface T2Pending {
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface T2Session {
  deviceId: string;
  serial: string;
  adb: string;
  token: string;
  proc: T2ChildProcess;
  socket: Socket | null;
  localPort: number;
  remotePort: number;
  ready: T2ReadyInfo;
  nextId: number;
  pending: Map<number, T2Pending>;
  /** Serializes NDJSON operations on one socket: one request in flight at a time. */
  queue: Promise<unknown>;
  /** Partial NDJSON line from the daemon socket. */
  buffer: string;
  /** Partial READY line from the spawned process stdout. */
  stdoutBuffer: string;
  idleTimer: NodeJS.Timeout | null;
  stopped: boolean;
}

const defaultAdbExecutor: T2AdbExecutor = (adb, args) => new Promise(resolve => {
  execFile(adb, args, { timeout: 30_000, maxBuffer: 256 * 1024, windowsHide: true }, (error, stdout, stderr) => {
    resolve({ ok: !error, output: `${stderr}\n${stdout}` });
  });
});

const defaultSpawnProcess: T2SpawnProcess = (command, args) =>
  spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }) as unknown as T2ChildProcess;

/** `<repoRoot>/bin/t2/riffet-t2.dex`, overridable with `RIFFET_T2_DEX`. */
export function defaultT2DexPath(): string {
  const env = process.env.RIFFET_T2_DEX;
  if (env) return env;
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, '../../../../bin/t2/riffet-t2.dex'), // source checkout: apps/server/src/riffet-mcp
    resolve(here, '../../../bin/t2/riffet-t2.dex'), // bundled layout one level shallower
  ];
  return candidates.find(path => existsSync(path)) ?? candidates[0]!;
}

/**
 * Quadratic Bézier arc from `from` to `to` with a perpendicular control-point offset of
 * `arcHeight` normalized units. Returns `segments + 1` points (endpoints included), rounded and
 * clamped to the 0..999 coordinate grid the daemon accepts. Pure and unit-testable.
 */
export function buildArcPoints(from: T2Point, to: T2Point, arcHeight: number, segments: number): T2Point[] {
  if (!isPoint(from) || !isPoint(to)) throw new AppError('INVALID_ARGUMENT', 'arc endpoints must be integers from 0 to 999');
  if (!Number.isFinite(arcHeight) || Math.abs(arcHeight) > 999) throw new AppError('INVALID_ARGUMENT', 'arcHeight must be a number from -999 to 999');
  if (!Number.isInteger(segments) || segments < 1 || segments > 64) throw new AppError('INVALID_ARGUMENT', 'segments must be an integer from 1 to 64');
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const length = Math.hypot(dx, dy);
  if (length === 0) throw new AppError('INVALID_ARGUMENT', 'arc endpoints must differ');
  // Unit perpendicular (-dy, dx); a positive arcHeight bends to the left of travel in screen coords.
  const controlX = (from.x + to.x) / 2 + (-dy / length) * arcHeight;
  const controlY = (from.y + to.y) / 2 + (dx / length) * arcHeight;
  const points: T2Point[] = [];
  for (let i = 0; i <= segments; i += 1) {
    const t = i / segments;
    const u = 1 - t;
    const x = u * u * from.x + 2 * u * t * controlX + t * t * to.x;
    const y = u * u * from.y + 2 * u * t * controlY + t * t * to.y;
    points.push({ x: clampNorm(Math.round(x)), y: clampNorm(Math.round(y)) });
  }
  points[0] = { ...from };
  points[points.length - 1] = { ...to };
  return points;
}

function isPoint(value: unknown): value is T2Point {
  if (!value || typeof value !== 'object') return false;
  const point = value as Record<string, unknown>;
  return Number.isInteger(point.x) && Number.isInteger(point.y)
    && (point.x as number) >= 0 && (point.x as number) <= 999
    && (point.y as number) >= 0 && (point.y as number) <= 999;
}

function clampNorm(value: number): number {
  return Math.min(999, Math.max(0, value));
}

function parseNormPoint(value: unknown, label: string): T2Point {
  if (!isPoint(value)) throw new AppError('INVALID_ARGUMENT', `${label} must be an object with integer x,y from 0 to 999`);
  return { x: value.x, y: value.y };
}

const appPackage = [...RIFFET_PACKAGES][0] ?? 'io.github.riffable.android';

export class T2Bridge {
  private readonly sessions = new Map<string, T2Session>();
  /** Single-flight startup per device so concurrent calls push/spawn once. */
  private readonly starting = new Map<string, Promise<T2SessionInfo>>();
  private readonly auth: T2Auth;
  private readonly adbExecutor: T2AdbExecutor;
  private readonly spawnProcess: T2SpawnProcess;
  private readonly dexPath: string;
  private readonly locate: () => string | undefined;
  private readonly idleTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly readyTimeoutMs: number;
  private readonly offRevoked: () => void;

  constructor(deps: T2BridgeDeps) {
    this.auth = deps.auth;
    this.adbExecutor = deps.adbExecutor ?? defaultAdbExecutor;
    this.spawnProcess = deps.spawnProcess ?? defaultSpawnProcess;
    this.dexPath = deps.dexPath ?? defaultT2DexPath();
    this.locate = deps.locateAdb ?? (() => locateAdb());
    this.idleTimeoutMs = deps.idleTimeoutMs ?? T2_DEFAULT_IDLE_MS;
    this.requestTimeoutMs = deps.requestTimeoutMs ?? T2_REQUEST_TIMEOUT_MS;
    this.readyTimeoutMs = deps.readyTimeoutMs ?? T2_READY_TIMEOUT_MS;
    this.offRevoked = this.auth.onDeviceRevoked(id => { void this.stop(id); });
  }

  /** Unsubscribe the revocation hook; sessions are left for `stopAll`/process exit. */
  dispose(): void { this.offRevoked(); }

  async stopAll(): Promise<void> {
    await Promise.all([...this.sessions.keys()].map(id => this.stop(id)));
  }

  /** The adb entry + serial that carries this phone's installation id (same protocol as DeviceAdb). */
  async resolveSerial(deviceId: string): Promise<{ state: 'ready'; serial: string; adb: string } | { state: 'no-adb' | 'absent' | 'unauthorized'; adb?: string }> {
    const adb = this.locate();
    if (!adb) return { state: 'no-adb' };
    const installationId = this.auth.installationIdOf(deviceId);
    if (!installationId) return { state: 'absent', adb };
    const listed = await this.adbExecutor(adb, ['devices', '-l']);
    const entries = listed.output.split('\n')
      .map(line => line.trim().split(/\s+/))
      .filter(([serial, state]) => serial && state && SERIAL_RE.test(serial) && !serial.startsWith('*'))
      .map(([serial, state]) => ({ serial: serial!, state: state! }));
    const ready = entries.filter(entry => entry.state === 'device');
    const marks = await Promise.all(ready.map(async ({ serial }) => {
      const read = await this.adbExecutor(adb, ['-s', serial, 'shell', 'cat', `/sdcard/Android/data/${appPackage}/files/riffet-installation-id`]);
      return read.ok && read.output.trim() === installationId ? serial : undefined;
    }));
    const serial = marks.find(Boolean);
    if (serial) return { state: 'ready', serial, adb };
    return { state: entries.some(entry => entry.state === 'unauthorized') ? 'unauthorized' : 'absent', adb };
  }

  dexReady(): boolean {
    try { return statSync(this.dexPath).isFile(); } catch { return false; }
  }

  private async authorize(deviceId: string, allowedDeviceIds: readonly string[]): Promise<PublicDevice> {
    if (!allowedDeviceIds.includes(deviceId)) {
      throw new AppError('DEVICE_NOT_ALLOWED', `${deviceId} is not one of this conversation's granted devices`, 403);
    }
    const device = this.auth.device(deviceId);
    if (!device) throw new AppError('DEVICE_NOT_ALLOWED', 'This device is no longer paired', 403);
    if (device.allowControl !== true) {
      // Control was switched off (or revoked): reclaim the display before refusing.
      await this.stop(deviceId);
      throw new AppError('DEVICE_NOT_ALLOWED', `${device.name} does not allow being controlled; enable control on the phone`, 403);
    }
    return device;
  }

  /** Probe adb / dex / running session without starting anything. */
  async getStatus(deviceId: string, allowedDeviceIds: readonly string[]): Promise<T2Status> {
    await this.authorize(deviceId, allowedDeviceIds);
    const found = await this.resolveSerial(deviceId);
    const dexReady = this.dexReady();
    const serial = found.state === 'ready' ? found.serial : undefined;
    const session = this.sessions.get(deviceId);
    if (!session || session.stopped) {
      return { adbState: found.state === 'ready' ? 'ready' : found.state, serial, dexPath: this.dexPath, dexReady, running: false };
    }
    try {
      const pong = await this.enqueue(session, () => this.sendRequest(session, 'ping'));
      this.touch(session);
      return {
        adbState: 'ready', serial: session.serial, dexPath: this.dexPath, dexReady, running: true,
        session: { ...this.sessionInfo(session), uptimeMs: typeof pong.uptimeMs === 'number' ? pong.uptimeMs : undefined },
      };
    } catch {
      await this.stop(deviceId);
      return { adbState: found.state === 'ready' ? 'ready' : found.state, serial, dexPath: this.dexPath, dexReady, running: false };
    }
  }

  /** Start (or reuse) the hidden virtual display and complete the NDJSON auth handshake. */
  start(deviceId: string, allowedDeviceIds: readonly string[], options: { width?: number; height?: number; dpi?: number } = {}): Promise<T2SessionInfo> {
    const existing = this.sessions.get(deviceId);
    if (existing && !existing.stopped) return Promise.resolve(this.sessionInfo(existing));
    const inFlight = this.starting.get(deviceId);
    if (inFlight) return inFlight;
    const promise = this.startLocked(deviceId, allowedDeviceIds, options).finally(() => { this.starting.delete(deviceId); });
    this.starting.set(deviceId, promise);
    return promise;
  }

  private async startLocked(deviceId: string, allowedDeviceIds: readonly string[], options: { width?: number; height?: number; dpi?: number }): Promise<T2SessionInfo> {
    await this.authorize(deviceId, allowedDeviceIds);
    const width = options.width ?? T2_DEFAULT_WIDTH;
    const height = options.height ?? T2_DEFAULT_HEIGHT;
    const dpi = options.dpi ?? T2_DEFAULT_DPI;
    this.validateDimensions(width, height, dpi);

    const found = await this.resolveSerial(deviceId);
    if (found.state !== 'ready') {
      throw new AppError('T2_ADB_UNAVAILABLE', `The phone is not reachable over adb (${found.state}); connect it and accept the debugging prompt`, 409);
    }
    if (!this.dexReady()) {
      throw new AppError('T2_DEX_MISSING', `T2 daemon dex is missing at ${this.dexPath}; build apps/mobile/t2-daemon`, 409);
    }
    const { adb, serial } = found;
    const pushed = await this.adbExecutor(adb, ['-s', serial, 'push', this.dexPath, T2_REMOTE_DEX]);
    if (!pushed.ok || /\b(error|failed|no such file)\b/i.test(pushed.output)) {
      throw new AppError('T2_PUSH_FAILED', `Could not push the T2 daemon: ${pushed.output.split('\n').find(Boolean) ?? 'adb failed'}`, 409);
    }

    const token = randomBytes(16).toString('hex');
    const proc = this.spawnProcess(adb, [
      '-s', serial, 'shell',
      `CLASSPATH=${T2_REMOTE_DEX}`, 'app_process', '/', DAEMON_CLASS,
      '--token', token, '--width', String(width), '--height', String(height), '--dpi', String(dpi),
    ]);
    const session: T2Session = {
      deviceId, serial, adb, token, proc, socket: null,
      localPort: 0, remotePort: 0,
      ready: { port: 0, displayId: -1, width, height, dpi, trusted: false, ownFocus: false, frameReady: false, inputReady: false },
      nextId: 1, pending: new Map(), queue: Promise.resolve(), buffer: '', stdoutBuffer: '', idleTimer: null, stopped: false,
    };
    this.sessions.set(deviceId, session);
    proc.on('exit', code => {
      if (session.stopped) return; // intentional teardown owns cleanup
      void this.handleUnexpectedExit(session, code);
    });
    proc.stderr?.on('data', () => { /* daemon diagnostics stay out of the NDJSON stdout stream */ });

    try {
      const ready = await this.readReady(session);
      session.ready = ready;
      const forwarded = await this.adbExecutor(adb, ['-s', serial, 'forward', 'tcp:0', `tcp:${ready.port}`]);
      const localPort = Number(forwarded.output.trim().split(/\s+/)[0]);
      if (!Number.isInteger(localPort) || localPort <= 0) {
        throw new AppError('T2_FORWARD_FAILED', `adb forward did not return a local port: ${forwarded.output.trim() || 'empty output'}`, 409);
      }
      session.remotePort = ready.port;
      session.localPort = localPort;
      const socket = await this.connect(localPort);
      session.socket = socket;
      this.attachSocket(session, socket);
      await this.handshake(session);
      this.touch(session);
      return this.sessionInfo(session);
    } catch (error) {
      await this.closeSession(session, { sendShutdown: false });
      throw error;
    }
  }

  async launch(deviceId: string, allowedDeviceIds: readonly string[], input: T2LaunchInput, dims: { width?: number; height?: number; dpi?: number } = {}): Promise<{ displayId: number; packageName: string }> {
    const packageName = input.packageName.trim();
    if (!packageName || !/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/.test(packageName)) {
      throw new AppError('INVALID_ARGUMENT', 'packageName must be a valid Android package name');
    }
    if (isT2BlockedPackage(packageName)) {
      throw new AppError('DEVICE_NOT_ALLOWED', `Launching finance/payment package ${packageName} on the virtual display is blocked`, 403);
    }
    await this.start(deviceId, allowedDeviceIds, dims);
    return this.run(deviceId, allowedDeviceIds, session => this.sendRequest(session, 'launch', {
      packageName, ...(input.component ? { component: input.component } : {}),
    }).then(response => ({
      displayId: typeof response.displayId === 'number' ? response.displayId : session.ready.displayId,
      packageName,
    })));
  }

  async capture(deviceId: string, allowedDeviceIds: readonly string[], input: T2CaptureInput = {}): Promise<T2CaptureResult> {
    await this.start(deviceId, allowedDeviceIds);
    const maxEdge = input.maxEdge ?? 1024;
    const quality = input.quality ?? 80;
    if (!Number.isInteger(maxEdge) || maxEdge < 64 || maxEdge > 4096) throw new AppError('INVALID_ARGUMENT', 'maxEdge must be an integer from 64 to 4096');
    if (!Number.isInteger(quality) || quality < 10 || quality > 100) throw new AppError('INVALID_ARGUMENT', 'quality must be an integer from 10 to 100');
    const response = await this.run(deviceId, allowedDeviceIds, session => this.sendRequest(session, 'capture', {
      maxEdge, quality, includeLuma: input.includeLuma === true,
    }));
    const jpegBase64 = typeof response.jpegBase64 === 'string' ? response.jpegBase64 : '';
    if (!jpegBase64) throw new AppError('T2_CAPTURE_EMPTY', 'The virtual display returned no JPEG frame');
    const session = this.sessions.get(deviceId)!;
    return {
      width: Number(response.width ?? session.ready.width),
      height: Number(response.height ?? session.ready.height),
      jpegBase64,
      ...(typeof response.lumaBase64 === 'string' ? {
        lumaBase64: response.lumaBase64,
        lumaWidth: Number(response.lumaWidth),
        lumaHeight: Number(response.lumaHeight),
      } : {}),
      timestampMs: Number(response.timestampMs ?? Date.now()),
      secure: response.secure === true,
      displayId: session.ready.displayId,
    };
  }

  async tap(deviceId: string, allowedDeviceIds: readonly string[], input: T2TapInput): Promise<void> {
    const point = parseNormPoint(input, 'tap');
    const holdMs = input.holdMs ?? 50;
    if (!Number.isInteger(holdMs) || holdMs < 0 || holdMs > 5_000) throw new AppError('INVALID_ARGUMENT', 'holdMs must be an integer from 0 to 5000');
    await this.start(deviceId, allowedDeviceIds);
    await this.run(deviceId, allowedDeviceIds, session => this.sendRequest(session, 'tap', { x: point.x, y: point.y, holdMs }));
  }

  async drag(deviceId: string, allowedDeviceIds: readonly string[], input: T2DragInput): Promise<void> {
    if (!Array.isArray(input.points) || input.points.length < 2 || input.points.length > 64) {
      throw new AppError('INVALID_ARGUMENT', 'drag needs 2 to 64 points');
    }
    const points = input.points.map((point, index) => parseNormPoint(point, `points[${index}]`));
    const durationMs = input.durationMs ?? 300;
    if (!Number.isInteger(durationMs) || durationMs < 0 || durationMs > 10_000) throw new AppError('INVALID_ARGUMENT', 'durationMs must be an integer from 0 to 10000');
    await this.start(deviceId, allowedDeviceIds);
    await this.run(deviceId, allowedDeviceIds, session => this.sendRequest(session, 'drag', { points, durationMs }));
  }

  async key(deviceId: string, allowedDeviceIds: readonly string[], input: T2KeyInput): Promise<void> {
    if (!Number.isInteger(input.keyCode) || input.keyCode < 0 || input.keyCode > 1000) {
      throw new AppError('INVALID_ARGUMENT', 'keyCode must be a valid Android key code integer');
    }
    await this.start(deviceId, allowedDeviceIds);
    await this.run(deviceId, allowedDeviceIds, session => this.sendRequest(session, 'key', { keyCode: input.keyCode }));
  }

  /** Explicit teardown: best-effort shutdown, socket close, process kill, forward removal. Idempotent. */
  async stop(deviceId: string): Promise<void> {
    const session = this.sessions.get(deviceId);
    if (!session) return;
    await this.closeSession(session, { sendShutdown: true });
  }

  private sessionInfo(session: T2Session): T2SessionInfo {
    return {
      deviceId: session.deviceId, serial: session.serial, localPort: session.localPort,
      displayId: session.ready.displayId, width: session.ready.width, height: session.ready.height, dpi: session.ready.dpi,
      trusted: session.ready.trusted, ownFocus: session.ready.ownFocus, frameReady: session.ready.frameReady, inputReady: session.ready.inputReady,
    };
  }

  private validateDimensions(width: number, height: number, dpi: number): void {
    if (!Number.isInteger(width) || width < 240 || width > 4320 || !Number.isInteger(height) || height < 240 || height > 4320) {
      throw new AppError('INVALID_ARGUMENT', 'width and height must be integers from 240 to 4320');
    }
    if (!Number.isInteger(dpi) || dpi < 72 || dpi > 1200) throw new AppError('INVALID_ARGUMENT', 'dpi must be an integer from 72 to 1200');
  }

  private touch(session: T2Session): void {
    if (session.idleTimer) clearTimeout(session.idleTimer);
    const timer = setTimeout(() => { void this.stop(session.deviceId); }, this.idleTimeoutMs);
    timer.unref?.();
    session.idleTimer = timer;
  }

  /** One serialized, authority-checked operation on an existing session. */
  private async run<T>(deviceId: string, allowedDeviceIds: readonly string[], task: (session: T2Session) => Promise<T>): Promise<T> {
    await this.authorize(deviceId, allowedDeviceIds);
    const session = this.sessions.get(deviceId);
    if (!session || session.stopped || !session.socket) throw new AppError('T2_NOT_RUNNING', 'The virtual display session is gone; start it again', 409);
    this.touch(session);
    return this.enqueue(session, task);
  }

  private enqueue<T>(session: T2Session, task: (session: T2Session) => Promise<T>): Promise<T> {
    const result = session.queue.then(() => task(session), () => task(session));
    session.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  private readReady(session: T2Session): Promise<T2ReadyInfo> {
    return new Promise((resolve, reject) => {
      const stream = session.proc.stdout;
      if (!stream) { reject(new AppError('T2_SPAWN_FAILED', 'The T2 daemon produced no stdout', 502)); return; }
      const timer = setTimeout(() => {
        cleanup();
        reject(new AppError('T2_READY_TIMEOUT', 'The T2 daemon did not report READY in time', 504));
      }, this.readyTimeoutMs);
      timer.unref?.();
      const onData = (chunk: Buffer | string) => {
        session.stdoutBuffer += chunk.toString('utf8');
        let newline: number;
        while ((newline = session.stdoutBuffer.indexOf('\n')) >= 0) {
          const line = session.stdoutBuffer.slice(0, newline).trim();
          session.stdoutBuffer = session.stdoutBuffer.slice(newline + 1);
          if (!line.startsWith(READY_PREFIX)) continue;
          const json = line.slice(READY_PREFIX.length).trim();
          try {
            const ready = JSON.parse(json) as Partial<T2ReadyInfo>;
            if (typeof ready.port !== 'number' || typeof ready.displayId !== 'number') throw new Error('missing port/displayId');
            cleanup();
            resolve({
              port: ready.port, displayId: ready.displayId,
              width: Number(ready.width ?? session.ready.width), height: Number(ready.height ?? session.ready.height),
              dpi: Number(ready.dpi ?? session.ready.dpi),
              trusted: ready.trusted === true, ownFocus: ready.ownFocus === true,
              frameReady: ready.frameReady === true, inputReady: ready.inputReady === true,
            });
          } catch (error) {
            cleanup();
            reject(new AppError('T2_READY_BAD', `The T2 daemon READY line is invalid: ${error instanceof Error ? error.message : 'bad JSON'}`, 502));
          }
          return;
        }
      };
      const onExit = () => { cleanup(); reject(new AppError('T2_DAEMON_EXITED', 'The T2 daemon exited before reporting READY', 502)); };
      const cleanup = () => { clearTimeout(timer); stream.removeListener('data', onData); session.proc.removeListener('exit', onExit); };
      stream.on('data', onData);
      session.proc.on('exit', onExit);
    });
  }

  private connect(localPort: number): Promise<Socket> {
    return new Promise((resolve, reject) => {
      const socket = createConnection({ host: '127.0.0.1', port: localPort });
      const timer = setTimeout(() => { socket.destroy(); reject(new AppError('T2_CONNECT_TIMEOUT', 'Could not connect to the T2 daemon forward', 504)); }, T2_START_TIMEOUT_MS);
      timer.unref?.();
      socket.once('connect', () => { clearTimeout(timer); resolve(socket); });
      socket.once('error', error => { clearTimeout(timer); reject(new AppError('T2_CONNECT_FAILED', `Could not reach the T2 daemon: ${error.message}`, 502)); });
    });
  }

  private attachSocket(session: T2Session, socket: Socket): void {
    socket.on('data', chunk => {
      session.buffer += chunk.toString('utf8');
      let newline: number;
      while ((newline = session.buffer.indexOf('\n')) >= 0) {
        const line = session.buffer.slice(0, newline).trim();
        session.buffer = session.buffer.slice(newline + 1);
        if (!line) continue;
        let message: Record<string, unknown>;
        try { message = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
        const pending = session.pending.get(Number(message.id));
        if (!pending) continue;
        clearTimeout(pending.timer);
        session.pending.delete(Number(message.id));
        if (message.ok === true) pending.resolve(message);
        else pending.reject(new AppError(String(message.code ?? 'T2_DAEMON_FAILED'), String(message.message ?? 'The T2 daemon rejected the request'), 502));
      }
    });
    socket.on('error', () => { /* close handler settles pending requests */ });
    socket.on('close', () => {
      for (const pending of session.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new AppError('T2_SOCKET_CLOSED', 'The T2 daemon socket closed', 502));
      }
      session.pending.clear();
    });
  }

  private handshake(session: T2Session): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        session.pending.delete(1);
        reject(new AppError('T2_AUTH_TIMEOUT', 'The T2 daemon did not complete auth', 504));
      }, T2_AUTH_TIMEOUT_MS);
      timer.unref?.();
      session.pending.set(1, {
        resolve: () => { clearTimeout(timer); session.nextId = 2; resolve(); },
        reject: error => { clearTimeout(timer); reject(error); },
        timer,
      });
      session.socket!.write(`${JSON.stringify({ id: 1, op: 'auth', token: session.token })}\n`);
    });
  }

  private sendRequest(session: T2Session, op: string, payload: Record<string, unknown> = {}, timeoutMs = this.requestTimeoutMs): Promise<Record<string, unknown>> {
    const id = session.nextId++;
    return new Promise((resolve, reject) => {
      if (!session.socket || session.socket.destroyed) {
        reject(new AppError('T2_SOCKET_CLOSED', 'The T2 daemon socket is closed', 502));
        return;
      }
      const timer = setTimeout(() => {
        session.pending.delete(id);
        reject(new AppError('T2_TIMEOUT', `The T2 daemon did not answer ${op} in time`, 504));
      }, timeoutMs);
      timer.unref?.();
      session.pending.set(id, { resolve, reject, timer });
      session.socket.write(`${JSON.stringify({ id, op, ...payload })}\n`, error => {
        if (error) {
          clearTimeout(timer);
          session.pending.delete(id);
          reject(new AppError('T2_WRITE_FAILED', error.message, 502));
        }
      });
    });
  }

  private async handleUnexpectedExit(session: T2Session, code: number | null): Promise<void> {
    if (this.sessions.get(session.deviceId) !== session) return;
    await this.closeSession(session, { sendShutdown: false, exitCode: code });
  }

  private async closeSession(session: T2Session, options: { sendShutdown: boolean; exitCode?: number | null }): Promise<void> {
    if (session.stopped) return;
    session.stopped = true;
    if (session.idleTimer) { clearTimeout(session.idleTimer); session.idleTimer = null; }
    if (this.sessions.get(session.deviceId) === session) this.sessions.delete(session.deviceId);

    if (options.sendShutdown && session.socket && !session.socket.destroyed) {
      try { await this.sendRequest(session, 'shutdown', {}, T2_SHUTDOWN_TIMEOUT_MS); } catch { /* best effort */ }
    }
    for (const pending of session.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new AppError('T2_SESSION_CLOSED', 'The virtual display session was stopped', 502));
    }
    session.pending.clear();
    try { session.socket?.destroy(); } catch { /* already gone */ }
    try { session.proc.kill('SIGTERM'); } catch { /* already exited */ }
    try {
      await this.adbExecutor(session.adb, ['-s', session.serial, 'forward', '--remove', `tcp:${session.localPort}`]);
    } catch { /* the forward may already be gone */ }
  }
}
