import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { VirtualDisplayActionName, VirtualDisplayTarget } from '@riffet/plugin-api';
import type { PublicDevice } from '../auth.js';
import { AppError } from '../errors.js';
import { locateAdb, RIFFET_PACKAGES, type AdbResult } from './adb.js';
import { VIRTUAL_SCREEN_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import { attachTcpMediaSource, normalizeStreamStartArgs, normalizeVirtualScreenApps, streamStartResult, type MediaHub, type MediaAppInfo, type StreamStartParams } from './media-hub.js';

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
/** On-device plugin relay deadlines: frames/launch are heavy, input ops are quick. */
const T2_PLUGIN_SLOW_TIMEOUT_MS = 30_000;
const T2_PLUGIN_FAST_TIMEOUT_MS = 15_000;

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
  /** Which transport answered: server-side adb or the on-device plugin relay. */
  transport?: 'adb' | 'wireless-plugin';
  wireless?: { paired: boolean; phase?: string; detail?: string };
}

export interface T2LaunchInput { packageName: string; component?: string; target?: VirtualDisplayTarget }
export interface T2CaptureInput { maxEdge?: number; quality?: number; includeLuma?: boolean; /** Epoch ms of the last frame already received; the daemon may answer `unchanged`. */ sinceTimestampMs?: number; target?: VirtualDisplayTarget }
export interface T2TapInput { x: number; y: number; holdMs?: number; target?: VirtualDisplayTarget }
export interface T2DragInput { points: T2Point[]; durationMs?: number; target?: VirtualDisplayTarget }
export interface T2KeyInput { keyCode: number; target?: VirtualDisplayTarget }
export interface T2TextInput { text: string; target?: VirtualDisplayTarget }
export interface T2RotateInput { target?: VirtualDisplayTarget }
export interface T2ActionInput { name: VirtualDisplayActionName; target?: VirtualDisplayTarget }
export type T2StreamStartInput = StreamStartParams;
export type T2AppInfo = MediaAppInfo;
export type T2StreamStartResult = { transport: 'wireless-plugin' | 'adb'; target: VirtualDisplayTarget } & ReturnType<typeof streamStartResult>;

export interface T2CaptureResult {
  /** True when no frame newer than `sinceTimestampMs` exists; all image fields are then empty/zero. */
  unchanged?: boolean;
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

/** One installation-id-matched serial resolution, cached briefly to avoid `adb devices -l` per op. */
export type T2SerialResolution =
  | { state: 'ready'; serial: string; adb: string }
  | { state: 'no-adb'; adb?: string }
  | { state: 'absent' | 'unauthorized'; adb?: string };

/** Default lifetime of a cached `resolveSerial` result. */
export const T2_DEFAULT_SERIAL_CACHE_TTL_MS = 5_000;

/** A `sinceTimestampMs` the daemon/plugin can act on: a positive finite integer epoch millis. */
export function normalizeSinceTimestampMs(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) return undefined;
  return value;
}

/** Max characters accepted by the text op; mirrors the channel protocol's `MAX_TEXT_LENGTH`. */
export const T2_MAX_TEXT_LENGTH = 2_000;

/** The display every op targets; the daemon/plugin default is the background virtual display. */
export function normalizeTarget(value: unknown): VirtualDisplayTarget {
  if (value === undefined) return 'virtual';
  if (value === 'main' || value === 'virtual') return value;
  throw new AppError('INVALID_ARGUMENT', 'target must be "main" or "virtual"', 400);
}

const T2_ACTIONS: ReadonlySet<VirtualDisplayActionName> = new Set(['notifications', 'quick_settings']);

export function normalizeActionName(value: unknown): VirtualDisplayActionName {
  if (typeof value !== 'string' || !T2_ACTIONS.has(value as VirtualDisplayActionName)) {
    throw new AppError('INVALID_ARGUMENT', 'action name must be "notifications" or "quick_settings"', 400);
  }
  return value as VirtualDisplayActionName;
}

export function normalizeText(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new AppError('INVALID_ARGUMENT', 'text must be a non-empty string', 400);
  }
  if (value.length > T2_MAX_TEXT_LENGTH) {
    throw new AppError('INVALID_ARGUMENT', `text must be at most ${T2_MAX_TEXT_LENGTH} characters`, 400);
  }
  return value;
}

/** Spread `target` into a wire payload only when it is explicitly `main`; the daemon defaults to virtual. */
function targetArg(target: VirtualDisplayTarget): { target?: VirtualDisplayTarget } {
  return target === 'main' ? { target: 'main' } : {};
}

/** Server-side LAN wireless debugging inputs for `adb pair` / `adb connect`. */
export interface T2WirelessConnectInput {
  address: string;
  pairingAddress?: string;
  pairingCode?: string;
}

export interface T2WirelessConnectResult {
  paired: boolean;
  connected: boolean;
  output: string;
}

/**
 * The narrow `DeviceChannel.call` surface the bridge needs to relay ops to the on-device
 * `riffet.mobile.virtual-screen` plugin. Structurally matches `DeviceChannel.call` in devices.ts;
 * the call settles with a receipt (or an error) rather than rejecting for the device's sake.
 */
export interface T2DeviceChannel {
  online?(deviceId: string): boolean;
  call(req: {
    sessionId: string;
    deviceId: string;
    capability: string;
    args?: Record<string, unknown>;
    timeoutMs?: number;
  }): Promise<{
    receipt?: { outcome: { ok: true; result?: Record<string, unknown> } | { ok: false; code: string; message?: string } };
    error?: { code: string; message: string };
  }>;
}

/** Last-argument session id: a plain string or an options bag (`{ sessionId }`). */
export type T2SessionIdArg = string | { sessionId?: string } | undefined;

/** The mobile plugin that hosts T2 on the phone itself when no server-side adb link exists. */
export const T2_VIRTUAL_SCREEN_PLUGIN = 'riffet.mobile.virtual-screen';
export const T2_WIRELESS_SERIAL = 'wireless:on-device';

/** `host:port` (host may be an IPv6 literal in brackets); port is 1..65535, never a leading dash. */
const WIRELESS_ENDPOINT_RE = /^[A-Za-z0-9._:[\]-]+:\d{1,5}$/;
const PAIRING_CODE_RE = /^\d{6}$/;

/** Validate one `host:port` wireless-debugging endpoint. Pure; throws INVALID_ARGUMENT. */
export function parseWirelessEndpoint(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.startsWith('-') || !WIRELESS_ENDPOINT_RE.test(value)) {
    throw new AppError('INVALID_ARGUMENT', `${label} must be host:port (e.g. 192.168.1.10:5555)`, 400);
  }
  const port = Number(value.slice(value.lastIndexOf(':') + 1));
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new AppError('INVALID_ARGUMENT', `${label} port must be an integer from 1 to 65535`, 400);
  }
  return value;
}

/** Validate the wireless-connect arguments; the bridge re-checks these before spawning adb. */
export function parseWirelessConnectInput(raw: unknown): T2WirelessConnectInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new AppError('INVALID_ARGUMENT', 'connect input must be an object', 400);
  const input = raw as Record<string, unknown>;
  const address = parseWirelessEndpoint(input.address, 'address');
  let pairingAddress: string | undefined;
  if (input.pairingAddress !== undefined && input.pairingAddress !== null) {
    pairingAddress = parseWirelessEndpoint(input.pairingAddress, 'pairingAddress');
  }
  let pairingCode: string | undefined;
  if (input.pairingCode !== undefined && input.pairingCode !== null) {
    if (typeof input.pairingCode !== 'string' || !PAIRING_CODE_RE.test(input.pairingCode)) {
      throw new AppError('INVALID_ARGUMENT', 'pairingCode must be the 6-digit code shown on the phone', 400);
    }
    pairingCode = input.pairingCode;
  }
  return { address, ...(pairingAddress ? { pairingAddress } : {}), ...(pairingCode ? { pairingCode } : {}) };
}

function normalizeSessionId(arg: T2SessionIdArg): string | undefined {
  if (typeof arg === 'string') return arg || undefined;
  if (arg && typeof arg === 'object' && typeof arg.sessionId === 'string') return arg.sessionId || undefined;
  return undefined;
}

/** adb `pair` printed success: the explicit success phrase, or a bare `ok` with no failure wording. */
function pairOutputSucceeded(output: string): boolean {
  if (/failed|error/i.test(output)) return false;
  return /successfully paired/i.test(output) || /\bok\b/i.test(output);
}

/** adb `connect` printed one of the accepted connected phrases. */
function connectOutputSucceeded(output: string): boolean {
  return /connected to|already connected/i.test(output);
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
  /**
   * Routes T2 ops to the phone's on-device `riffet.mobile.virtual-screen` plugin when no
   * server-side adb transport can reach it. `app.ts` passes the live `DeviceChannel`.
   */
  deviceChannel?: T2DeviceChannel;
  /** Overrides `RIFFET_T2_DEX` and the source-checkout default. */
  dexPath?: string;
  locateAdb?: () => string | undefined;
  idleTimeoutMs?: number;
  requestTimeoutMs?: number;
  readyTimeoutMs?: number;
  /** Plugin-relay deadline for launch/capture; defaults to 30 s. */
  pluginSlowTimeoutMs?: number;
  /** Plugin-relay deadline for status/tap/drag/key/stop; defaults to 15 s. */
  pluginFastTimeoutMs?: number;
  /** How long a `resolveSerial` result is reused; defaults to 5 s. Set `0` to disable caching. */
  serialCacheTtlMs?: number;
  /** Injectable clock for cache expiry and capture timestamps; defaults to `Date.now`. */
  now?: () => number;
  /** Feeds a local adb Path B VS2 media socket into the hub when a stream starts. */
  mediaHub?: MediaHub;
}

interface T2Pending {
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface T2SerialCacheEntry {
  result: T2SerialResolution;
  /** Clock deadline (`now() + ttl`); a result is reused while `now() < expiresAt`. */
  expiresAt: number;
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

export function parseNormPoint(value: unknown, label: string): T2Point {
  if (!isPoint(value)) throw new AppError('INVALID_ARGUMENT', `${label} must be an object with integer x,y from 0 to 999`);
  return { x: value.x, y: value.y };
}

const appPackage = [...RIFFET_PACKAGES][0] ?? 'io.github.riffable.android';

export class T2Bridge {
  private readonly sessions = new Map<string, T2Session>();
  /** Single-flight startup per device so concurrent calls push/spawn once. */
  private readonly starting = new Map<string, Promise<T2SessionInfo>>();
  /** Short-TTL cache of installation-id-matched serial resolution; keyed by device id. */
  private readonly serialCache = new Map<string, T2SerialCacheEntry>();
  private readonly auth: T2Auth;
  private readonly adbExecutor: T2AdbExecutor;
  private readonly spawnProcess: T2SpawnProcess;
  private readonly deviceChannel: T2DeviceChannel | undefined;
  private readonly mediaHub: MediaHub | undefined;
  private readonly dexPath: string;
  private readonly locate: () => string | undefined;
  private readonly idleTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly readyTimeoutMs: number;
  private readonly pluginSlowTimeoutMs: number;
  private readonly pluginFastTimeoutMs: number;
  private readonly serialCacheTtlMs: number;
  private readonly now: () => number;
  private readonly offRevoked: () => void;

  constructor(deps: T2BridgeDeps) {
    this.auth = deps.auth;
    this.adbExecutor = deps.adbExecutor ?? defaultAdbExecutor;
    this.spawnProcess = deps.spawnProcess ?? defaultSpawnProcess;
    this.deviceChannel = deps.deviceChannel;
    this.mediaHub = deps.mediaHub;
    this.dexPath = deps.dexPath ?? defaultT2DexPath();
    this.locate = deps.locateAdb ?? (() => locateAdb());
    this.idleTimeoutMs = deps.idleTimeoutMs ?? T2_DEFAULT_IDLE_MS;
    this.requestTimeoutMs = deps.requestTimeoutMs ?? T2_REQUEST_TIMEOUT_MS;
    this.readyTimeoutMs = deps.readyTimeoutMs ?? T2_READY_TIMEOUT_MS;
    this.pluginSlowTimeoutMs = deps.pluginSlowTimeoutMs ?? T2_PLUGIN_SLOW_TIMEOUT_MS;
    this.pluginFastTimeoutMs = deps.pluginFastTimeoutMs ?? T2_PLUGIN_FAST_TIMEOUT_MS;
    this.serialCacheTtlMs = deps.serialCacheTtlMs ?? T2_DEFAULT_SERIAL_CACHE_TTL_MS;
    this.now = deps.now ?? (() => Date.now());
    this.offRevoked = this.auth.onDeviceRevoked(id => { void this.stop(id); });
  }

  /** Unsubscribe the revocation hook; sessions are left for `stopAll`/process exit. */
  dispose(): void { this.offRevoked(); }

  async stopAll(): Promise<void> {
    await Promise.all([...this.sessions.keys()].map(id => this.stop(id)));
  }

  /** Drop cached serial resolution for one device, or every device when no id is given. */
  invalidateSerialCache(deviceId?: string): void {
    if (deviceId === undefined) this.serialCache.clear();
    else this.serialCache.delete(deviceId);
  }

  /**
   * The adb entry + serial that carries this phone's installation id (same protocol as DeviceAdb).
   * Results are reused for `serialCacheTtlMs` so a steady `wireless-plugin` stream does not fork
   * `adb devices -l` (plus one `cat` per ready serial) on every frame/input op. The cache is evicted
   * on `stop`, `connectWireless`, or an adb listing failure.
   */
  async resolveSerial(deviceId: string): Promise<T2SerialResolution> {
    const ttl = this.serialCacheTtlMs;
    const cached = this.serialCache.get(deviceId);
    if (ttl > 0 && cached && this.now() < cached.expiresAt) {
      return cached.result;
    }
    const outcome = await this.resolveSerialUncached(deviceId);
    if (ttl > 0 && outcome.cacheable) {
      this.serialCache.set(deviceId, { result: outcome.result, expiresAt: this.now() + ttl });
    }
    return outcome.result;
  }

  private async resolveSerialUncached(deviceId: string): Promise<{ result: T2SerialResolution; cacheable: boolean }> {
    const adb = this.locate();
    if (!adb) return { result: { state: 'no-adb' }, cacheable: true };
    const installationId = this.auth.installationIdOf(deviceId);
    if (!installationId) return { result: { state: 'absent', adb }, cacheable: true };
    let listed: AdbResult;
    try {
      listed = await this.adbExecutor(adb, ['devices', '-l']);
    } catch (error) {
      // A throwing adb runner is an ADB failure: drop any stale entry and do not cache this attempt.
      this.invalidateSerialCache(deviceId);
      throw error;
    }
    if (!listed.ok) {
      // The adb invocation itself failed (vs. a clean listing with no match): evict and retry next call.
      this.invalidateSerialCache(deviceId);
      return { result: { state: 'absent', adb }, cacheable: false };
    }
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
    if (serial) return { result: { state: 'ready', serial, adb }, cacheable: true };
    return {
      result: { state: entries.some(entry => entry.state === 'unauthorized') ? 'unauthorized' : 'absent', adb },
      cacheable: true,
    };
  }

  dexReady(): boolean {
    try { return statSync(this.dexPath).isFile(); } catch { return false; }
  }

  /** Conversation allowlist + pairing + control gate. Public so the connect tool can gate before adb. */
  async authorize(deviceId: string, allowedDeviceIds: readonly string[]): Promise<PublicDevice> {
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

  /**
   * Pair and/or connect the server's adb to a phone over LAN wireless debugging. Every adb argument
   * is an execFile array element (never a shell string); the pairing code is never logged.
   * adb-level failures resolve with `paired:false`/`connected:false` and the raw output so the caller
   * can report it; only invalid input or a missing adb binary throws.
   */
  async connectWireless(input: T2WirelessConnectInput): Promise<T2WirelessConnectResult> {
    const parsed = parseWirelessConnectInput(input);
    // A wireless connect changes which serials are reachable; drop every cached resolution.
    this.invalidateSerialCache();
    const adb = this.locate();
    if (!adb) throw new AppError('T2_ADB_UNAVAILABLE', 'adb is not available on this server', 409);

    const outputParts: string[] = [];
    let paired = false;
    if (parsed.pairingAddress && parsed.pairingCode) {
      const pairingCode = parsed.pairingCode;
      const pair = await this.adbExecutor(adb, ['pair', parsed.pairingAddress, pairingCode]);
      outputParts.push(this.redactCode(pair.output, pairingCode));
      if (!pairOutputSucceeded(pair.output)) {
        return { paired: false, connected: false, output: outputParts.join('\n').trim() };
      }
      paired = true;
    }

    const connect = await this.adbExecutor(adb, ['connect', parsed.address]);
    outputParts.push(this.redactCode(connect.output, parsed.pairingCode));
    const output = outputParts.map(part => part.trim()).filter(Boolean).join('\n');
    if (!connectOutputSucceeded(connect.output)) {
      return { paired, connected: false, output };
    }
    return { paired, connected: true, output };
  }

  private redactCode(output: string, code: string | undefined): string {
    return code ? output.split(code).join('******') : output;
  }

  /** Whether the on-device plugin relay can carry T2 for this device right now. */
  canRelayViaPlugin(device: PublicDevice): boolean {
    if (!this.deviceChannel || this.deviceChannel.online?.(device.id) === false) return false;
    if (device.allowControl !== true || !(device.capabilities ?? []).includes('plugin.call')) return false;
    return (device.mobilePlugins ?? []).some(plugin => plugin.id === T2_VIRTUAL_SCREEN_PLUGIN && plugin.enabled === true && plugin.active !== false);
  }

  /** Probe adb / dex / running session without starting anything. */
  async getStatus(deviceId: string, allowedDeviceIds: readonly string[], sessionIdArg?: T2SessionIdArg): Promise<T2Status> {
    const sessionId = normalizeSessionId(sessionIdArg);
    const device = await this.authorize(deviceId, allowedDeviceIds);
    const found = await this.resolveSerial(deviceId);
    const dexReady = this.dexReady();
    const serial = found.state === 'ready' ? found.serial : undefined;
    const session = this.sessions.get(deviceId);
    if (!session || session.stopped) {
      if (found.state !== 'ready' && sessionId && this.canRelayViaPlugin(device)) {
        return this.pluginStatus(device, sessionId);
      }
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
      if (found.state !== 'ready' && sessionId && this.canRelayViaPlugin(device)) {
        return this.pluginStatus(device, sessionId);
      }
      return { adbState: found.state === 'ready' ? 'ready' : found.state, serial, dexPath: this.dexPath, dexReady, running: false };
    }
  }

  private async pluginStatus(device: PublicDevice, sessionId: string): Promise<T2Status> {
    const status = await this.relayPluginOp(device, sessionId, 'status', {}, Math.min(this.pluginFastTimeoutMs, VIRTUAL_SCREEN_BUDGET.statusTimeoutMs));
    const running = status.running === true;
    const paired = status.paired === true;
    const result: T2Status = {
      adbState: paired || running ? 'ready' : 'absent',
      dexPath: this.dexPath, dexReady: true, serial: T2_WIRELESS_SERIAL,
      running, transport: 'wireless-plugin',
      wireless: {
        paired,
        ...(typeof status.phase === 'string' ? { phase: status.phase } : {}),
        ...(!running && typeof status.detail === 'string' ? { detail: status.detail } : {}),
      },
    };
    if (running) {
      result.session = {
        deviceId: device.id, serial: T2_WIRELESS_SERIAL, localPort: 0,
        displayId: Number(status.displayId ?? 0),
        width: Number(status.width ?? T2_DEFAULT_WIDTH),
        height: Number(status.height ?? T2_DEFAULT_HEIGHT),
        dpi: Number(status.dpi ?? T2_DEFAULT_DPI),
        trusted: status.trusted === true,
        ownFocus: status.ownFocus === true,
        frameReady: status.frameReady === true,
        inputReady: status.inputReady === true,
      };
    }
    return result;
  }

  /**
   * Decide the transport for one op: a live adb session or a ready installation-id-matched serial
   * wins; otherwise the on-device plugin relay is used when the caller supplied a session and the
   * device advertises the virtual-screen plugin.
   */
  private async adbTransportReady(deviceId: string): Promise<boolean> {
    const session = this.sessions.get(deviceId);
    if (session && !session.stopped) return true;
    const found = await this.resolveSerial(deviceId);
    return found.state === 'ready';
  }

  /** Call one `riffet.mobile.virtual-screen` op through DeviceChannel and settle its receipt. */
  private async relayPluginOp(
    device: PublicDevice,
    sessionId: string,
    op: string,
    args: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    const channel = this.deviceChannel;
    if (!channel) throw new AppError('T2_PLUGIN_UNAVAILABLE', 'The on-device virtual-screen channel is not configured', 503);
    let call: Awaited<ReturnType<T2DeviceChannel['call']>>;
    try {
      call = await channel.call({
        sessionId,
        deviceId: device.id,
        capability: 'plugin.call',
        args: { pluginId: T2_VIRTUAL_SCREEN_PLUGIN, op, args },
        timeoutMs,
      });
    } catch (error) {
      throw new AppError('T2_PLUGIN_CALL_FAILED', error instanceof Error ? error.message : 'The device plugin call failed', 502);
    }
    if (call.error) {
      throw new AppError(call.error.code || 'T2_PLUGIN_FAILED', call.error.message || 'The device could not run the virtual-screen op', 502);
    }
    const outcome = call.receipt?.outcome;
    if (!outcome) throw new AppError('T2_PLUGIN_NO_RECEIPT', 'The on-device virtual-screen plugin did not answer', 502);
    if (!outcome.ok) {
      throw new AppError(outcome.code || 'T2_PLUGIN_FAILED', outcome.message || 'The on-device virtual-screen plugin rejected the op', 502);
    }
    return outcome.result ?? {};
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

  async launch(
    deviceId: string,
    allowedDeviceIds: readonly string[],
    input: T2LaunchInput,
    dims: { width?: number; height?: number; dpi?: number; sessionId?: string } = {},
    sessionIdArg?: T2SessionIdArg,
  ): Promise<{ displayId: number; packageName: string }> {
    const packageName = input.packageName.trim();
    if (!packageName || !/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/.test(packageName)) {
      throw new AppError('INVALID_ARGUMENT', 'packageName must be a valid Android package name');
    }
    if (isT2BlockedPackage(packageName)) {
      throw new AppError('DEVICE_NOT_ALLOWED', `Launching finance/payment package ${packageName} on the virtual display is blocked`, 403);
    }
    const target = normalizeTarget(input.target);
    const sessionId = normalizeSessionId(sessionIdArg) ?? dims.sessionId;
    const device = await this.authorize(deviceId, allowedDeviceIds);
    if (!(await this.adbTransportReady(deviceId)) && sessionId && this.canRelayViaPlugin(device)) {
      const result = await this.relayPluginOp(device, sessionId, 'launch', {
        packageName,
        ...(input.component ? { component: input.component } : {}),
        ...targetArg(target),
        ...(dims.width !== undefined ? { width: dims.width } : {}),
        ...(dims.height !== undefined ? { height: dims.height } : {}),
        ...(dims.dpi !== undefined ? { dpi: dims.dpi } : {}),
      }, this.pluginSlowTimeoutMs);
      return { displayId: Number(result.displayId ?? 0), packageName: String(result.packageName ?? packageName) };
    }
    await this.start(deviceId, allowedDeviceIds, { width: dims.width, height: dims.height, dpi: dims.dpi });
    return this.run(deviceId, allowedDeviceIds, session => this.sendRequest(session, 'launch', {
      packageName, ...(input.component ? { component: input.component } : {}), ...targetArg(target),
    }).then(response => ({
      displayId: typeof response.displayId === 'number' ? response.displayId : session.ready.displayId,
      packageName,
    })));
  }

  async capture(deviceId: string, allowedDeviceIds: readonly string[], input: T2CaptureInput = {}, sessionIdArg?: T2SessionIdArg): Promise<T2CaptureResult> {
    const sessionId = normalizeSessionId(sessionIdArg) ?? (typeof (input as { sessionId?: unknown }).sessionId === 'string'
      ? (input as { sessionId?: string }).sessionId : undefined);
    const maxEdge = input.maxEdge ?? 1024;
    const quality = input.quality ?? 80;
    if (!Number.isInteger(maxEdge) || maxEdge < 64 || maxEdge > 4096) throw new AppError('INVALID_ARGUMENT', 'maxEdge must be an integer from 64 to 4096');
    if (!Number.isInteger(quality) || quality < 10 || quality > 100) throw new AppError('INVALID_ARGUMENT', 'quality must be an integer from 10 to 100');
    const sinceTimestampMs = normalizeSinceTimestampMs(input.sinceTimestampMs);
    const sinceArgs = sinceTimestampMs !== undefined ? { sinceTimestampMs } : {};
    const target = normalizeTarget(input.target);
    const device = await this.authorize(deviceId, allowedDeviceIds);
    if (!(await this.adbTransportReady(deviceId)) && sessionId && this.canRelayViaPlugin(device)) {
      const response = await this.relayPluginOp(device, sessionId, 'capture', {
        maxEdge, quality, includeLuma: input.includeLuma === true, ...sinceArgs, ...targetArg(target),
      }, this.pluginSlowTimeoutMs);
      return this.normalizeCapture(response, 0);
    }
    await this.start(deviceId, allowedDeviceIds);
    const response = await this.run(deviceId, allowedDeviceIds, session => this.sendRequest(session, 'capture', {
      maxEdge, quality, includeLuma: input.includeLuma === true, ...sinceArgs, ...targetArg(target),
    }));
    const session = this.sessions.get(deviceId)!;
    return this.normalizeCapture(response, session.ready.displayId, session.ready.width, session.ready.height);
  }

  private normalizeCapture(
    response: Record<string, unknown>,
    fallbackDisplayId: number,
    fallbackWidth?: number,
    fallbackHeight?: number,
  ): T2CaptureResult {
    // "No newer frame" is a valid empty result rather than T2_CAPTURE_EMPTY so the streaming channel
    // can keep its last frame and back off adaptively.
    if (response.unchanged === true) {
      return {
        unchanged: true,
        displayId: Number(response.displayId ?? fallbackDisplayId),
        width: 0,
        height: 0,
        jpegBase64: '',
        timestampMs: Number(response.timestampMs ?? this.now()),
        secure: false,
      };
    }
    const jpegBase64 = typeof response.jpegBase64 === 'string' ? response.jpegBase64 : '';
    if (!jpegBase64) throw new AppError('T2_CAPTURE_EMPTY', 'The virtual display returned no JPEG frame');
    return {
      width: Number(response.width ?? fallbackWidth ?? 0),
      height: Number(response.height ?? fallbackHeight ?? 0),
      jpegBase64,
      ...(typeof response.lumaBase64 === 'string' ? {
        lumaBase64: response.lumaBase64,
        lumaWidth: Number(response.lumaWidth),
        lumaHeight: Number(response.lumaHeight),
      } : {}),
      timestampMs: Number(response.timestampMs ?? this.now()),
      secure: response.secure === true,
      displayId: Number(response.displayId ?? fallbackDisplayId),
    };
  }

  async tap(deviceId: string, allowedDeviceIds: readonly string[], input: T2TapInput, sessionIdArg?: T2SessionIdArg): Promise<void> {
    const sessionId = normalizeSessionId(sessionIdArg);
    const point = parseNormPoint(input, 'tap');
    const holdMs = input.holdMs ?? 50;
    if (!Number.isInteger(holdMs) || holdMs < 0 || holdMs > 5_000) throw new AppError('INVALID_ARGUMENT', 'holdMs must be an integer from 0 to 5000');
    const target = normalizeTarget(input.target);
    const device = await this.authorize(deviceId, allowedDeviceIds);
    if (!(await this.adbTransportReady(deviceId)) && sessionId && this.canRelayViaPlugin(device)) {
      await this.relayPluginOp(device, sessionId, 'tap', { x: point.x, y: point.y, holdMs, ...targetArg(target) }, this.pluginFastTimeoutMs);
      return;
    }
    await this.start(deviceId, allowedDeviceIds);
    await this.run(deviceId, allowedDeviceIds, session => this.sendRequest(session, 'tap', { x: point.x, y: point.y, holdMs, ...targetArg(target) }));
  }

  async drag(deviceId: string, allowedDeviceIds: readonly string[], input: T2DragInput, sessionIdArg?: T2SessionIdArg): Promise<void> {
    const sessionId = normalizeSessionId(sessionIdArg);
    if (!Array.isArray(input.points) || input.points.length < 2 || input.points.length > 64) {
      throw new AppError('INVALID_ARGUMENT', 'drag needs 2 to 64 points');
    }
    const points = input.points.map((point, index) => parseNormPoint(point, `points[${index}]`));
    const durationMs = input.durationMs ?? 300;
    if (!Number.isInteger(durationMs) || durationMs < 0 || durationMs > 10_000) throw new AppError('INVALID_ARGUMENT', 'durationMs must be an integer from 0 to 10000');
    const target = normalizeTarget(input.target);
    const device = await this.authorize(deviceId, allowedDeviceIds);
    if (!(await this.adbTransportReady(deviceId)) && sessionId && this.canRelayViaPlugin(device)) {
      await this.relayPluginOp(device, sessionId, 'drag', { points, durationMs, ...targetArg(target) }, this.pluginFastTimeoutMs);
      return;
    }
    await this.start(deviceId, allowedDeviceIds);
    await this.run(deviceId, allowedDeviceIds, session => this.sendRequest(session, 'drag', { points, durationMs, ...targetArg(target) }));
  }

  async key(deviceId: string, allowedDeviceIds: readonly string[], input: T2KeyInput, sessionIdArg?: T2SessionIdArg): Promise<void> {
    const sessionId = normalizeSessionId(sessionIdArg);
    if (!Number.isInteger(input.keyCode) || input.keyCode < 0 || input.keyCode > 1000) {
      throw new AppError('INVALID_ARGUMENT', 'keyCode must be a valid Android key code integer');
    }
    const target = normalizeTarget(input.target);
    const device = await this.authorize(deviceId, allowedDeviceIds);
    if (!(await this.adbTransportReady(deviceId)) && sessionId && this.canRelayViaPlugin(device)) {
      await this.relayPluginOp(device, sessionId, 'key', { keyCode: input.keyCode, ...targetArg(target) }, this.pluginFastTimeoutMs);
      return;
    }
    await this.start(deviceId, allowedDeviceIds);
    await this.run(deviceId, allowedDeviceIds, session => this.sendRequest(session, 'key', { keyCode: input.keyCode, ...targetArg(target) }));
  }

  /** Type text into the focused field on the target display. */
  async text(deviceId: string, allowedDeviceIds: readonly string[], input: T2TextInput, sessionIdArg?: T2SessionIdArg): Promise<void> {
    const sessionId = normalizeSessionId(sessionIdArg);
    const text = normalizeText(input.text);
    const target = normalizeTarget(input.target);
    const device = await this.authorize(deviceId, allowedDeviceIds);
    if (!(await this.adbTransportReady(deviceId)) && sessionId && this.canRelayViaPlugin(device)) {
      await this.relayPluginOp(device, sessionId, 'text', { text, ...targetArg(target) }, this.pluginFastTimeoutMs);
      return;
    }
    await this.start(deviceId, allowedDeviceIds);
    await this.run(deviceId, allowedDeviceIds, session => this.sendRequest(session, 'text', { text, ...targetArg(target) }));
  }

  /** Rotate the target display and return its new dimensions. */
  async rotate(deviceId: string, allowedDeviceIds: readonly string[], input: T2RotateInput = {}, sessionIdArg?: T2SessionIdArg): Promise<{ displayId: number; width: number; height: number }> {
    const sessionId = normalizeSessionId(sessionIdArg);
    const target = normalizeTarget(input.target);
    const device = await this.authorize(deviceId, allowedDeviceIds);
    if (!(await this.adbTransportReady(deviceId)) && sessionId && this.canRelayViaPlugin(device)) {
      const result = await this.relayPluginOp(device, sessionId, 'rotate', { ...targetArg(target) }, this.pluginFastTimeoutMs);
      return {
        displayId: Number(result.displayId ?? 0),
        width: Number(result.width ?? 0),
        height: Number(result.height ?? 0),
      };
    }
    await this.start(deviceId, allowedDeviceIds);
    const response = await this.run(deviceId, allowedDeviceIds, session => this.sendRequest(session, 'rotate', { ...targetArg(target) }));
    const session = this.sessions.get(deviceId);
    return {
      displayId: Number(response.displayId ?? session?.ready.displayId ?? 0),
      width: Number(response.width ?? session?.ready.width ?? 0),
      height: Number(response.height ?? session?.ready.height ?? 0),
    };
  }

  /** Open a system surface (notifications / quick settings) on the target display. */
  async action(deviceId: string, allowedDeviceIds: readonly string[], input: T2ActionInput, sessionIdArg?: T2SessionIdArg): Promise<void> {
    const sessionId = normalizeSessionId(sessionIdArg);
    const name = normalizeActionName(input.name);
    const target = normalizeTarget(input.target);
    const device = await this.authorize(deviceId, allowedDeviceIds);
    if (!(await this.adbTransportReady(deviceId)) && sessionId && this.canRelayViaPlugin(device)) {
      await this.relayPluginOp(device, sessionId, 'action', { name, ...targetArg(target) }, this.pluginFastTimeoutMs);
      return;
    }
    await this.start(deviceId, allowedDeviceIds);
    await this.run(deviceId, allowedDeviceIds, session => this.sendRequest(session, 'action', { name, ...targetArg(target) }));
  }

  /** List launchable apps through the on-device virtual-screen plugin (`list_apps`). */
  async listApps(deviceId: string, allowedDeviceIds: readonly string[], sessionIdArg?: T2SessionIdArg): Promise<T2AppInfo[]> {
    const sessionId = normalizeSessionId(sessionIdArg);
    const device = await this.authorize(deviceId, allowedDeviceIds);
    if (!(await this.adbTransportReady(deviceId)) && sessionId && this.canRelayViaPlugin(device))
      return normalizeVirtualScreenApps(await this.relayPluginOp(device, sessionId, 'list_apps', {}, this.pluginFastTimeoutMs));
    await this.start(deviceId, allowedDeviceIds);
    return normalizeVirtualScreenApps(await this.run(deviceId, allowedDeviceIds, s => this.sendRequest(s, 'list_apps', {})));
  }

  /**
   * Start the VS2 H.264 push for one target. Wireless devices relay `stream_start` to the
   * on-device plugin (which then dials `/api/devices/me/media`); a local adb session sends the
   * daemon `stream.start` op and attaches the Path B loopback VS2 socket.
   */
  async startStream(deviceId: string, input: T2StreamStartInput = {}, sessionIdArg?: T2SessionIdArg): Promise<T2StreamStartResult> {
    const sessionId = normalizeSessionId(sessionIdArg);
    const target = normalizeTarget(input.target);
    const args = normalizeStreamStartArgs(input, target);
    const device = await this.authorize(deviceId, [deviceId]); // binding already checked by the plugin host
    if (!(await this.adbTransportReady(deviceId)) && sessionId && this.canRelayViaPlugin(device))
      return { transport: 'wireless-plugin', target, ...streamStartResult(await this.relayPluginOp(device, sessionId, 'stream_start', args, this.pluginSlowTimeoutMs)) };
    await this.start(deviceId, [deviceId]);
    await this.openAdbMedia(deviceId, target, args);
    return { transport: 'adb', target, ...streamStartResult(args, this.sessions.get(deviceId)?.ready), codec: 'avc' };
  }

  /** Path B: open the daemon's second loopback VS2 connection over the existing adb forward. */
  private async openAdbMedia(deviceId: string, target: VirtualDisplayTarget, args: Record<string, unknown>): Promise<void> {
    const hub = this.mediaHub, s = hub && this.sessions.get(deviceId);
    if (!hub || !s || s.stopped) return;
    const { maxEdge, fps, bitrate } = args as { maxEdge?: number; fps?: number; bitrate?: number };
    attachTcpMediaSource(hub, await this.connect(s.localPort), {
      deviceId, target, token: s.token,
      meta: { width: s.ready.width, height: s.ready.height, fps: fps ?? 30, codec: 'avc' },
      ...(maxEdge !== undefined ? { maxEdge } : {}), ...(fps !== undefined ? { fps } : {}), ...(bitrate !== undefined ? { bitrate } : {}),
    });
  }

  /** Stop the VS2 push: relay `stream_stop` to the plugin or close the active Path B media source. */
  async stopStream(deviceId: string, sessionIdArg?: T2SessionIdArg): Promise<void> {
    const sessionId = normalizeSessionId(sessionIdArg), session = this.sessions.get(deviceId);
    if (session && !session.stopped) { this.mediaHub?.teardownDevice(deviceId); return; }
    const device = sessionId ? this.auth.device(deviceId) : undefined;
    if (sessionId && device && this.canRelayViaPlugin(device)) await this.relayPluginOp(device, sessionId, 'stream_stop', {}, this.pluginFastTimeoutMs);
  }

  /** Explicit teardown: best-effort shutdown, socket close, process kill, forward removal. Idempotent. */
  async stop(deviceId: string, sessionIdArg?: T2SessionIdArg): Promise<void> {
    // The phone/transport may be gone or reconnected; force a fresh serial resolution next time.
    this.invalidateSerialCache(deviceId);
    const sessionId = normalizeSessionId(sessionIdArg);
    const session = this.sessions.get(deviceId);
    if (session) {
      await this.closeSession(session, { sendShutdown: true });
      return;
    }
    // No server-side session: ask the on-device daemon through the plugin relay when available.
    if (sessionId && this.deviceChannel) {
      const device = this.auth.device(deviceId);
      if (device && this.canRelayViaPlugin(device)) {
        await this.relayPluginOp(device, sessionId, 'stop', {}, this.pluginFastTimeoutMs);
      }
    }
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
