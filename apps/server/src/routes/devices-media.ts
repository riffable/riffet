import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { VirtualDisplayTarget } from '@riffet/plugin-api';
import { AppError } from '../errors.js';
import { MEDIA_REVOKED_CLOSE_CODE, type MediaHub } from '../riffet-mcp/media-hub.js';
import type { RouteDeps } from './deps.js';

/*
 * Device-side media and input lanes for the unified phone screen
 * (docs/design/virtual-screen-streaming-v2.md §4.2). Both endpoints take only the paired device
 * bearer token — a browser cookie is not a device — and require `allowControl === true`.
 *
 *   GET /api/devices/me/media  binary WS frames = one VS2 frame each; text = `stats`/control JSON
 *   GET /api/devices/me/input  server -> device JSON pointer/key events (no replies)
 *
 * The server is the hub: the media socket registers a single source per device:target and the
 * input socket becomes the low-latency fast lane. Revocation closes both at once.
 */

const TARGETS: readonly VirtualDisplayTarget[] = ['main', 'virtual'];

function parseTarget(value: unknown): VirtualDisplayTarget {
  if (value === 'main' || value === 'virtual') return value;
  throw new AppError('INVALID_ARGUMENT', 'target must be "main" or "virtual"', 400);
}

function parsePositiveInt(value: unknown, label: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  const raw = Array.isArray(value) ? value[0] : value;
  const n = typeof raw === 'string' ? Number(raw) : typeof raw === 'number' ? raw : Number.NaN;
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new AppError('INVALID_ARGUMENT', `${label} must be an integer from ${min} to ${max}`, 400);
  }
  return n;
}

/** Same device-bearer + control gate as `routes/devices.ts`, plus the explicit allowControl check. */
function authenticateDevice(request: FastifyRequest, deps: RouteDeps): string {
  const context = deps.auth.authenticate(request, true);
  if (context.kind !== 'device' || !context.deviceId) {
    throw new AppError('DEVICE_TOKEN_REQUIRED', 'Only a paired device can use this route', 403);
  }
  const device = deps.auth.device(context.deviceId);
  if (!device || device.allowControl !== true) {
    throw new AppError('DEVICE_CONTROL_DISABLED', 'This device does not allow being controlled', 403);
  }
  return context.deviceId;
}

function toBuffer(raw: Buffer | ArrayBuffer | Buffer[]): Buffer {
  if (Buffer.isBuffer(raw)) return raw;
  if (Array.isArray(raw)) return Buffer.concat(raw.map(part => Buffer.isBuffer(part) ? part : Buffer.from(part)));
  return Buffer.from(raw);
}

export function registerDeviceMediaRoutes(app: FastifyInstance, deps: RouteDeps): void {
  const { auth } = deps;
  const hub: MediaHub = deps.mediaHub;

  app.get<{ Querystring: { target?: string; w?: string; h?: string; fps?: string; bitrate?: string } }>(
    '/api/devices/me/media',
    { websocket: true },
    (socket, request) => {
      let deviceId: string;
      let target: VirtualDisplayTarget;
      let width = 0;
      let height = 0;
      let fps: number | undefined;
      let bitrate: number | undefined;
      try {
        deviceId = authenticateDevice(request, deps);
        target = parseTarget(request.query.target);
        width = parsePositiveInt(request.query.w, 'w', 16, 7680) ?? 0;
        height = parsePositiveInt(request.query.h, 'h', 16, 7680) ?? 0;
        fps = parsePositiveInt(request.query.fps, 'fps', 1, 120);
        bitrate = parsePositiveInt(request.query.bitrate, 'bitrate', 10_000, 50_000_000);
      } catch (error) {
        const code = error instanceof AppError && error.statusCode < 500 ? 1008 : 1011;
        const reason = error instanceof Error ? error.message.slice(0, 120) : 'Media route rejected';
        try { socket.close(code, reason); } catch { socket.terminate?.(); }
        return;
      }

      const unwatch = auth.onRevoke(request, () => {
        try { socket.close(MEDIA_REVOKED_CLOSE_CODE, 'device revoked'); } catch { socket.terminate?.(); }
      });
      socket.once('close', () => { unwatch(); hub.unregisterMediaSource(deviceId, target, socket); });

      hub.registerMediaSource(deviceId, target, {
        width, height,
        ...(fps !== undefined ? { fps } : {}),
        ...(bitrate !== undefined ? { bitrate } : {}),
        codec: 'avc',
      }, socket);

      socket.on('message', (raw: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
        if (isBinary) {
          // Keep the source's own Buffer reference for zero-copy fan-out.
          const frame = Buffer.isBuffer(raw) ? raw : toBuffer(raw);
          hub.pushFrame(deviceId, target, frame);
          return;
        }
        let message: unknown;
        try {
          const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : typeof raw === 'string' ? raw : toBuffer(raw).toString('utf8');
          message = JSON.parse(text);
        } catch {
          return; // ignore malformed control text
        }
        if (!message || typeof message !== 'object') return;
        const control = message as Record<string, unknown>;
        if (control.t === 'stats') hub.recordSourceStats(deviceId, target, control);
      });
    },
  );

  app.get('/api/devices/me/input', { websocket: true }, (socket, request) => {
    let deviceId: string;
    try {
      deviceId = authenticateDevice(request, deps);
    } catch (error) {
      const code = error instanceof AppError && error.statusCode < 500 ? 1008 : 1011;
      const reason = error instanceof Error ? error.message.slice(0, 120) : 'Input route rejected';
      try { socket.close(code, reason); } catch { socket.terminate?.(); }
      return;
    }

    const unwatch = auth.onRevoke(request, () => {
      try { socket.close(MEDIA_REVOKED_CLOSE_CODE, 'device revoked'); } catch { socket.terminate?.(); }
    });
    socket.once('close', () => { unwatch(); });
    hub.registerInputSocket(deviceId, socket);
  });
}
