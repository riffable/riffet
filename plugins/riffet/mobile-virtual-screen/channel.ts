// The `riffet.mobile-virtual-screen/live` channel: one adaptive JPEG frame pump out, the panel's tap / drag /
// key / launch / stop messages in. All device work goes through `host.devices.virtualDisplay`; this file never
// touches adb or the phone directly, and every failure becomes an `error` frame instead of killing the socket.

import type { PluginChannelHandler, PluginHost, PluginVirtualDisplayStatus } from '@riffet/plugin-api';
import {
  BACKPRESSURE_BYTES,
  CAPTURE_MAX_EDGE,
  CAPTURE_QUALITY,
  FRAME_INTERVAL_MS,
  IDLE_INTERVAL_MS,
  MAX_MESSAGE_BYTES,
  parseClientMessage,
  type ClientMessage,
  type ServerMessage,
} from './protocol.js';

/** While running, re-probe status at most every N frame ticks (≈2 s at 3 FPS) to notice an external stop. */
const STATUS_PROBE_FRAMES = 6;

export interface VirtualScreenChannelOptions {
  frameIntervalMs?: number;
  idleIntervalMs?: number;
  backpressureBytes?: number;
  captureMaxEdge?: number;
  captureQuality?: number;
}

const errorCodeOf = (error: unknown): string =>
  typeof error === 'object' && error !== null && 'code' in error && typeof (error as { code: unknown }).code === 'string'
    ? (error as { code: string }).code
    : 'VIRTUAL_SCREEN_FAILED';

const errorTextOf = (error: unknown): string =>
  String(error instanceof Error ? error.message : error).split('\n')[0]?.slice(0, 300) || 'virtual display operation failed';

export function virtualScreenChannel(host: PluginHost, options: VirtualScreenChannelOptions = {}): PluginChannelHandler {
  const frameIntervalMs = options.frameIntervalMs ?? FRAME_INTERVAL_MS;
  const idleIntervalMs = options.idleIntervalMs ?? IDLE_INTERVAL_MS;
  const backpressureBytes = options.backpressureBytes ?? BACKPRESSURE_BYTES;
  const captureMaxEdge = options.captureMaxEdge ?? CAPTURE_MAX_EDGE;
  const captureQuality = options.captureQuality ?? CAPTURE_QUALITY;

  return {
    open(context, socket) {
      const virtualDisplay = host.devices?.virtualDisplay;

      let stopped = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let status: PluginVirtualDisplayStatus | undefined;
      /** Last status wire JSON, so unchanged probes are not re-sent. */
      let statusKey = '';
      let framesSinceProbe = 0;
      /** Inbound actions run in arrival order so a tap cannot overtake a preceding drag. */
      let chain: Promise<void> = Promise.resolve();

      const send = (message: ServerMessage): void => {
        if (stopped) return;
        try {
          socket.send(JSON.stringify(message));
        } catch {
          // The socket may be gone between the pump's check and the write; the abort cleanup follows.
        }
      };

      const sendError = (code: string, error: unknown): void => {
        send({ type: 'error', code, message: errorTextOf(error) });
      };

      /** Reads status and pushes it when it changed; returns the snapshot (undefined when unavailable/failed). */
      const refreshStatus = async (): Promise<PluginVirtualDisplayStatus | undefined> => {
        if (!virtualDisplay) {
          const unavailable: PluginVirtualDisplayStatus = {
            deviceId: '', adbState: 'no-adb', dexReady: false, running: false,
          };
          if (statusKey !== 'unavailable') {
            statusKey = 'unavailable';
            send({ type: 'status', ...unavailable });
          }
          return undefined;
        }
        try {
          const next = await virtualDisplay.status(context.sessionId);
          const key = JSON.stringify(next);
          if (key !== statusKey) {
            statusKey = key;
            send({ type: 'status', ...next });
          }
          return next;
        } catch (error) {
          sendError('STATUS_FAILED', error);
          return undefined;
        }
      };

      const schedule = (delayMs: number): void => {
        if (stopped || context.signal.aborted) return;
        timer = setTimeout(() => { void pump(); }, delayMs);
        // The socket/abort lifecycle owns this connection; a stray timer must not hold the process open.
        timer.unref?.();
      };

      const pump = async (): Promise<void> => {
        if (stopped || context.signal.aborted) return;
        let delayMs = idleIntervalMs;
        try {
          const needProbe = !status || !status.running || framesSinceProbe >= STATUS_PROBE_FRAMES;
          if (needProbe) {
            status = await refreshStatus();
            framesSinceProbe = 0;
          } else {
            framesSinceProbe += 1;
          }

          if (status?.running && virtualDisplay) {
            if (socket.bufferedAmount > backpressureBytes) {
              // Slow client: drop this frame rather than grow the queue; keep the fast cadence.
            } else {
              try {
                const frame = await virtualDisplay.capture(context.sessionId, {
                  maxEdge: captureMaxEdge, quality: captureQuality,
                });
                if (!stopped) {
                  send({
                    type: 'frame',
                    displayId: frame.displayId,
                    width: frame.width,
                    height: frame.height,
                    jpegBase64: frame.jpegBase64,
                    secure: frame.secure,
                    timestampMs: frame.timestampMs,
                  });
                }
              } catch (error) {
                sendError('CAPTURE_FAILED', error);
              }
            }
            delayMs = frameIntervalMs;
          }
        } finally {
          if (!stopped && !context.signal.aborted) schedule(delayMs);
        }
      };

      const dispatch = async (message: ClientMessage): Promise<void> => {
        if (!virtualDisplay) throw new Error('Virtual display is not available on this host');
        switch (message.type) {
          case 'tap':
            await virtualDisplay.tap(context.sessionId, { x: message.x, y: message.y });
            return;
          case 'drag':
            await virtualDisplay.drag(context.sessionId, { points: message.points, durationMs: message.durationMs });
            return;
          case 'key':
            await virtualDisplay.key(context.sessionId, { keyCode: message.keyCode });
            return;
          case 'launch':
            await virtualDisplay.launch(context.sessionId, { packageName: message.packageName });
            // The display may take a moment to come up; force a fresh probe so the panel flips to frames.
            status = undefined;
            status = await refreshStatus();
            return;
          case 'stop':
            await virtualDisplay.stop(context.sessionId);
            status = undefined;
            status = await refreshStatus();
            return;
        }
      };

      const handleMessage = (data: string | Uint8Array): void => {
        if (typeof data !== 'string') return; // binary frames are not part of this protocol
        if (data.length > MAX_MESSAGE_BYTES) {
          send({ type: 'error', code: 'MESSAGE_TOO_LARGE', message: `message exceeds ${MAX_MESSAGE_BYTES} bytes` });
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(data);
        } catch {
          send({ type: 'error', code: 'INVALID_JSON', message: 'message is not valid JSON' });
          return;
        }
        const result = parseClientMessage(parsed);
        if (!result.ok) {
          send({ type: 'error', code: result.code, message: result.message });
          return;
        }
        const job = chain.then(() => dispatch(result.message));
        // Keep the chain alive and isolated: one failed action must not block the next one.
        chain = job.catch((error) => { sendError(errorCodeOf(error), error); });
      };

      const onAbort = (): void => {
        stopped = true;
        if (timer) clearTimeout(timer);
        timer = undefined;
      };
      context.signal.addEventListener('abort', onAbort, { once: true });

      // First status goes out immediately; the pump then captures the first frame or settles into idle polling.
      void pump();

      return { message: handleMessage };
    },
  };
}
