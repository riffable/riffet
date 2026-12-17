// Wire protocol for the `riffet.mobile-virtual-screen/live` channel. The server (`channel.ts`) and the web
// panel (`web/VirtualScreenPanel.tsx`) share these types and the inbound whitelist; this file is pure
// TypeScript (no Node or DOM), so either side may import it.

export const PLUGIN_ID = 'riffet.mobile-virtual-screen';
export const CHANNEL_NAME = 'live';
export const CHANNEL_ID = `${PLUGIN_ID}/${CHANNEL_NAME}`;

/** Live frames run at ~3 FPS while the display runs. */
export const FRAME_INTERVAL_MS = 330;
/** When the display is stopped, probe its status at most every 2 s. */
export const IDLE_INTERVAL_MS = 2_000;
/** Skip a frame while the socket already has more than 512 KiB queued. */
export const BACKPRESSURE_BYTES = 512 * 1024;
export const CAPTURE_MAX_EDGE = 960;
export const CAPTURE_QUALITY = 72;
/** Inbound JSON is bounded; drag payloads are the largest messages. */
export const MAX_MESSAGE_BYTES = 64 * 1024;
export const MAX_DRAG_POINTS = 512;
export const MAX_DRAG_DURATION_MS = 10_000;
/** Mirrors `t2-bridge.ts`'s key-code range. */
export const MAX_KEY_CODE = 1_000;
export const DEFAULT_DRAG_DURATION_MS = 300;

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

export type ServerMessage = StatusMessage | FrameMessage | ErrorMessage;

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
    case 'stop':
      return { ok: true, message: { type: 'stop' } };
    default:
      return invalid('UNKNOWN_MESSAGE', `unknown message type: ${String(message.type).slice(0, 40)}`);
  }
}
