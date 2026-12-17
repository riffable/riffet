// Wire protocol for the `riffet.mobile-virtual-screen/live` channel. The server (`channel.ts`) and the web
// panel (`web/VirtualScreenPanel.tsx`) share these types, the inbound whitelist and the binary frame codec;
// this file is pure TypeScript (no Node or DOM), so either side may import it.

export const PLUGIN_ID = 'riffet.mobile-virtual-screen';
export const CHANNEL_NAME = 'live';
export const CHANNEL_ID = `${PLUGIN_ID}/${CHANNEL_NAME}`;

/** Active streaming cadence while the picture changes (~11 FPS). */
export const FRAME_INTERVAL_MS = 90;
/** Backed-off cadence once the display has been static for {@link STATIC_UNCHANGED_FRAMES} frames. */
export const STATIC_INTERVAL_MS = 450;
/** Consecutive `unchanged` captures that trigger the static backoff. */
export const STATIC_UNCHANGED_FRAMES = 5;
/** Post-action kick delay: a tap/drag/key asks for the next frame promptly. */
export const POST_ACTION_KICK_MS = 40;
/** When the display is stopped, probe its status at most every 2 s. */
export const IDLE_INTERVAL_MS = 2_000;
/** Skip a frame while the socket already has more than 512 KiB queued. */
export const BACKPRESSURE_BYTES = 512 * 1024;
/** Default capture edge/quality tuned for a 350–420 px sidebar (~65% smaller JPEG than 960/72). */
export const CAPTURE_MAX_EDGE = 640;
export const CAPTURE_QUALITY = 58;
/** The web panel requests an edge matching its container, quantized to multiples of 64. */
export const VIEWPORT_MIN_EDGE = 256;
export const VIEWPORT_MAX_EDGE = 1_024;
export const VIEWPORT_QUANTUM = 64;
/** Inbound JSON is bounded; drag payloads are the largest messages. */
export const MAX_MESSAGE_BYTES = 64 * 1024;
export const MAX_DRAG_POINTS = 512;
export const MAX_DRAG_DURATION_MS = 10_000;
/** Mirrors `t2-bridge.ts`'s key-code range. */
export const MAX_KEY_CODE = 1_000;
export const DEFAULT_DRAG_DURATION_MS = 300;
/** Maximum characters accepted by the `text` client message; mirrors `T2_MAX_TEXT_LENGTH`. */
export const MAX_TEXT_LENGTH = 2_000;

/** Which physical screen the panel is controlling: the phone's main screen or the background virtual display. */
export type ScreenTarget = 'main' | 'virtual';
/** System surfaces the rail can open on the main screen. */
export type QuickActionName = 'notifications' | 'quick_settings';
/** How `main` mode is backed: the T2 daemon/adb or the accessibility screen-agent fallback. */
export type MainTransport = 'daemon' | 'accessibility' | 'none';

/*
 * Binary frame layout (20-byte big-endian header, then raw JPEG bytes):
 *   offset  size  field
 *   0       2     magic 'R' (0x52) 'F' (0x46)
 *   2       1     version (1)
 *   3       1     flags (bit 0 = secure)
 *   4       4     displayId (uint32)
 *   8       2     width (uint16)
 *   10      2     height (uint16)
 *   12      8     timestampMs (float64, epoch ms)
 *   20      …     JPEG bytes
 *
 * A fixed header keeps encoding/decoding allocation-free on the hot path and lets the web panel hand the
 * payload straight to `createImageBitmap` without a base64 round-trip.
 */
export const BINARY_FRAME_MAGIC = 0x5246; // 'R' << 8 | 'F'
export const BINARY_FRAME_VERSION = 1;
export const BINARY_HEADER_BYTES = 20;
export const BINARY_FLAG_SECURE = 0x01;

export interface BinaryFrameMeta {
  displayId: number;
  width: number;
  height: number;
  timestampMs: number;
  secure: boolean;
}

export interface DecodedBinaryFrame extends BinaryFrameMeta {
  /** The raw JPEG bytes (a view into the decoded buffer). */
  jpegBytes: Uint8Array;
}

/** Encode one frame's metadata plus raw JPEG bytes into the shared binary wire format. */
export function encodeBinaryFrame(meta: BinaryFrameMeta, jpegBytes: Uint8Array): Uint8Array {
  if (!Number.isInteger(meta.displayId) || meta.displayId < 0 || meta.displayId > 0xffff_ffff) {
    throw new Error('binary frame displayId must be a uint32');
  }
  if (!Number.isInteger(meta.width) || meta.width < 0 || meta.width > 0xffff) {
    throw new Error('binary frame width must be a uint16');
  }
  if (!Number.isInteger(meta.height) || meta.height < 0 || meta.height > 0xffff) {
    throw new Error('binary frame height must be a uint16');
  }
  if (!Number.isFinite(meta.timestampMs)) throw new Error('binary frame timestampMs must be finite');
  const out = new Uint8Array(BINARY_HEADER_BYTES + jpegBytes.byteLength);
  const view = new DataView(out.buffer);
  view.setUint16(0, BINARY_FRAME_MAGIC, false);
  view.setUint8(2, BINARY_FRAME_VERSION);
  view.setUint8(3, meta.secure ? BINARY_FLAG_SECURE : 0);
  view.setUint32(4, meta.displayId >>> 0, false);
  view.setUint16(8, meta.width, false);
  view.setUint16(10, meta.height, false);
  view.setFloat64(12, meta.timestampMs, false);
  out.set(jpegBytes, BINARY_HEADER_BYTES);
  return out;
}

/** Decode a binary frame produced by {@link encodeBinaryFrame}; throws on a truncated/foreign buffer. */
export function decodeBinaryFrame(buffer: ArrayBuffer | Uint8Array): DecodedBinaryFrame {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.byteLength < BINARY_HEADER_BYTES) throw new Error('binary frame is shorter than its header');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint16(0, false) !== BINARY_FRAME_MAGIC) throw new Error('binary frame magic mismatch');
  if (view.getUint8(2) !== BINARY_FRAME_VERSION) throw new Error('binary frame version unsupported');
  const flags = view.getUint8(3);
  const displayId = view.getUint32(4, false);
  const width = view.getUint16(8, false);
  const height = view.getUint16(10, false);
  const timestampMs = view.getFloat64(12, false);
  const jpegBytes = bytes.subarray(BINARY_HEADER_BYTES);
  return { displayId, width, height, timestampMs, secure: (flags & BINARY_FLAG_SECURE) !== 0, jpegBytes };
}

/** Coordinates are the daemon's normalized 0..999 grid, not device pixels. */
export interface NormPoint {
  x: number;
  y: number;
}

export type ClientMessage =
  | { type: 'tap'; x: number; y: number }
  | { type: 'drag'; points: NormPoint[]; durationMs: number }
  | { type: 'key'; keyCode: number }
  | { type: 'launch'; packageName: string }
  | { type: 'viewport'; maxEdge: number }
  | { type: 'mode'; target: ScreenTarget }
  | { type: 'text'; text: string }
  | { type: 'rotate' }
  | { type: 'action'; name: QuickActionName }
  | { type: 'ping'; sentAt: number }
  | { type: 'stop' };

export type AdbState = 'ready' | 'no-adb' | 'absent' | 'unauthorized';

export interface StatusMessage {
  type: 'status';
  deviceId: string;
  adbState: AdbState;
  dexReady: boolean;
  running: boolean;
  displayId?: number;
  width?: number;
  height?: number;
  dpi?: number;
  trusted?: boolean;
  ownFocus?: boolean;
  /** The panel's current mode; echoed so the UI stays in sync after a reconnect. */
  target?: ScreenTarget;
  /** Which transport backs `main` mode for this connection. */
  mainTransport?: MainTransport;
}

export interface FrameMessage {
  type: 'frame';
  displayId: number;
  width: number;
  height: number;
  jpegBase64: string;
  secure: boolean;
  timestampMs: number;
}

export interface ErrorMessage {
  type: 'error';
  code: string;
  message: string;
}

export interface PongMessage {
  type: 'pong';
  sentAt: number;
  /** Smoothed server→phone→server capture time in ms, when at least one capture completed. */
  captureMs?: number;
  /** Delivered frames per second over the recent sliding window. */
  fps?: number;
}

export type ServerMessage = StatusMessage | FrameMessage | ErrorMessage | PongMessage;

export type ParseResult =
  | { ok: true; message: ClientMessage }
  | { ok: false; code: string; message: string };

const isCoord = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 999;

// Java-style package: dot-separated identifier segments, at least two, each starting with a letter/underscore.
const PACKAGE_NAME = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*){1,7}$/;

const invalid = (code: string, message: string): ParseResult => ({ ok: false, code, message });

/**
 * Validates one inbound client message against the strict whitelist. Anything that is not exactly a known
 * shape with in-range fields is rejected; the channel answers an `error` and never touches the host.
 */
export function parseClientMessage(data: unknown): ParseResult {
  if (!data || typeof data !== 'object') return invalid('INVALID_MESSAGE', 'message must be a JSON object');
  const message = data as Record<string, unknown>;
  switch (message.type) {
    case 'tap': {
      if (!isCoord(message.x) || !isCoord(message.y)) return invalid('INVALID_COORDINATES', 'tap x and y must be integers from 0 to 999');
      return { ok: true, message: { type: 'tap', x: message.x, y: message.y } };
    }
    case 'drag': {
      const { points } = message;
      if (!Array.isArray(points) || points.length === 0 || points.length > MAX_DRAG_POINTS) {
        return invalid('INVALID_DRAG', `drag needs 1..${MAX_DRAG_POINTS} points`);
      }
      const normalized: NormPoint[] = [];
      for (const point of points) {
        if (!point || typeof point !== 'object') return invalid('INVALID_COORDINATES', 'each drag point must be an object');
        const candidate = point as Record<string, unknown>;
        if (!isCoord(candidate.x) || !isCoord(candidate.y)) {
          return invalid('INVALID_COORDINATES', 'drag coordinates must be integers from 0 to 999');
        }
        normalized.push({ x: candidate.x, y: candidate.y });
      }
      const durationMs = message.durationMs === undefined ? DEFAULT_DRAG_DURATION_MS : message.durationMs;
      if (typeof durationMs !== 'number' || !Number.isInteger(durationMs) || durationMs < 0 || durationMs > MAX_DRAG_DURATION_MS) {
        return invalid('INVALID_DURATION', `durationMs must be an integer from 0 to ${MAX_DRAG_DURATION_MS}`);
      }
      return { ok: true, message: { type: 'drag', points: normalized, durationMs } };
    }
    case 'key': {
      if (typeof message.keyCode !== 'number' || !Number.isInteger(message.keyCode) || message.keyCode < 0 || message.keyCode > MAX_KEY_CODE) {
        return invalid('INVALID_KEY_CODE', `keyCode must be an integer from 0 to ${MAX_KEY_CODE}`);
      }
      return { ok: true, message: { type: 'key', keyCode: message.keyCode } };
    }
    case 'launch': {
      if (typeof message.packageName !== 'string' || message.packageName.length > 255 || !PACKAGE_NAME.test(message.packageName)) {
        return invalid('INVALID_PACKAGE', 'packageName must be a valid Android package name');
      }
      return { ok: true, message: { type: 'launch', packageName: message.packageName } };
    }
    case 'viewport': {
      const { maxEdge } = message;
      if (typeof maxEdge !== 'number' || !Number.isInteger(maxEdge) || maxEdge < VIEWPORT_MIN_EDGE || maxEdge > VIEWPORT_MAX_EDGE) {
        return invalid('INVALID_VIEWPORT', `maxEdge must be an integer from ${VIEWPORT_MIN_EDGE} to ${VIEWPORT_MAX_EDGE}`);
      }
      return { ok: true, message: { type: 'viewport', maxEdge } };
    }
    case 'mode': {
      if (message.target !== 'main' && message.target !== 'virtual') {
        return invalid('INVALID_MODE', 'target must be "main" or "virtual"');
      }
      return { ok: true, message: { type: 'mode', target: message.target } };
    }
    case 'text': {
      if (typeof message.text !== 'string' || message.text.length === 0) {
        return invalid('INVALID_TEXT', 'text must be a non-empty string');
      }
      if (message.text.length > MAX_TEXT_LENGTH) {
        return invalid('INVALID_TEXT', `text must be at most ${MAX_TEXT_LENGTH} characters`);
      }
      return { ok: true, message: { type: 'text', text: message.text } };
    }
    case 'rotate':
      return { ok: true, message: { type: 'rotate' } };
    case 'action': {
      if (message.name !== 'notifications' && message.name !== 'quick_settings') {
        return invalid('INVALID_ACTION', 'name must be "notifications" or "quick_settings"');
      }
      return { ok: true, message: { type: 'action', name: message.name } };
    }
    case 'ping': {
      const { sentAt } = message;
      if (typeof sentAt !== 'number' || !Number.isFinite(sentAt) || sentAt < 0) {
        return invalid('INVALID_PING', 'ping sentAt must be a non-negative finite number');
      }
      return { ok: true, message: { type: 'ping', sentAt } };
    }
    case 'stop':
      return { ok: true, message: { type: 'stop' } };
    default:
      return invalid('UNKNOWN_MESSAGE', `unknown message type: ${String(message.type).slice(0, 40)}`);
  }
}
