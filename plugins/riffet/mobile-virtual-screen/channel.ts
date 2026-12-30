import { VIRTUAL_SCREEN_BUDGET } from '@riffet/contracts';
import type { PluginChannelHandler, PluginHost, PluginVirtualDisplayHost, PluginVirtualDisplayStatus, PluginVstreamHandle } from '@riffet/plugin-api';
import {
  BACKPRESSURE_BYTES,
  CAPTURE_MAX_EDGE,
  CAPTURE_QUALITY,
  FRAME_INTERVAL_MS,
  IDLE_INTERVAL_MS,
  MAX_MESSAGE_BYTES,
  POST_ACTION_KICK_MS,
  STATIC_INTERVAL_MS,
  STATIC_UNCHANGED_FRAMES,
  VS2_FLAG_KEY,
  decodeVs2Frame,
  encodeBinaryFrame,
  parseClientMessage,
  type ClientMessage,
  type MainTransport,
  type ScreenTarget,
} from './protocol.js';

export interface VirtualScreenChannelOptions {
  frameIntervalMs?: number;
  staticIntervalMs?: number;
  idleIntervalMs?: number;
  backpressureBytes?: number;
  captureMaxEdge?: number;
  captureQuality?: number;
  staticUnchangedFrames?: number;
  kickDelayMs?: number;
  /** Gentler cadence for the accessibility screenshot fallback; it cannot reuse a watermark. */
  accessibilityIntervalMs?: number;
  /** Clock for capture-RTT subtraction; defaults to `Date.now`. */
  now?: () => number;
}

/** The on-device accessibility plugin that backs `main` mode without server adb/wireless pairing. */
const SCREEN_AGENT_PLUGIN_ID = 'riffet.mobile.screen-agent';
const ACCESSIBILITY_FRAME_INTERVAL_MS = 350;
/** Android key codes the accessibility `act` surface maps to global navigation actions. */
const KEY_TO_GLOBAL_ACTION: Record<number, 'back' | 'home' | 'recents'> = {
  4: 'back',
  3: 'home',
  187: 'recents',
};

/** H.264 push parameters for the side-panel stream. */
const VSTREAM_FPS = 30;
const VSTREAM_BITRATE = 1_500_000;
/** WebSocket close code used when the phone revokes control. */
const CLOSE_REVOKED_CODE = 4403;

type AcquiredFrame =
  | { unchanged: true; timestampMs: number }
  | {
      unchanged: false;
      jpegBytes: Uint8Array;
      width: number;
      height: number;
      timestampMs: number;
      displayId: number;
      secure: boolean;
    };

const errorCodeOf = (error: unknown): string =>
  typeof error === 'object' && error !== null && 'code' in error && typeof (error as { code: unknown }).code === 'string'
    ? (error as { code: string }).code
    : 'VIRTUAL_SCREEN_FAILED';

const errorTextOf = (error: unknown): string =>
  String(error instanceof Error ? error.message : error).split('\n')[0]?.slice(0, 300) || 'virtual display operation failed';

export function virtualScreenChannel(host: PluginHost, options: VirtualScreenChannelOptions = {}): PluginChannelHandler {
  const frameIntervalMs = options.frameIntervalMs ?? FRAME_INTERVAL_MS;
  const staticIntervalMs = options.staticIntervalMs ?? STATIC_INTERVAL_MS;
  const idleIntervalMs = options.idleIntervalMs ?? IDLE_INTERVAL_MS;
  const backpressureBytes = options.backpressureBytes ?? BACKPRESSURE_BYTES;
  const initialCaptureMaxEdge = options.captureMaxEdge ?? CAPTURE_MAX_EDGE;
  const captureQuality = options.captureQuality ?? CAPTURE_QUALITY;
  const staticUnchangedFrames = options.staticUnchangedFrames ?? STATIC_UNCHANGED_FRAMES;
  const kickDelayMs = options.kickDelayMs ?? POST_ACTION_KICK_MS;
  const accessibilityIntervalMs = options.accessibilityIntervalMs ?? ACCESSIBILITY_FRAME_INTERVAL_MS;
  const now = options.now ?? (() => Date.now());

  return {
    open(context, socket) {
      const virtualDisplay = host.devices?.virtualDisplay;

      let stopped = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let status: PluginVirtualDisplayStatus | undefined;
      /** Last status wire JSON, so unchanged probes are not re-sent. */
      let statusKey = '';
      /** A pump iteration is in flight; kicks during it set `kickPending`. */
      let pumping = false;
      /** A kick arrived while a pump was in flight; the pump schedules its next tick promptly. */
      let kickPending = false;
      /** Epoch ms of the last delivered frame; sent as `sinceTimestampMs`. */
      let lastTimestampMs: number | undefined;
      /** Consecutive captures that reported no newer frame. */
      let unchangedStreak = 0;
      /** Dynamic capture edge, updated by the panel's `viewport` messages. */
      let captureMaxEdge = initialCaptureMaxEdge;
      /** Smoothed server→phone→server capture RTT (ms) and recent delivered-frame timestamps for FPS. */
      let smoothedCaptureMs: number | undefined;
      const recentFrameTimes: number[] = [];
      /** Tracks an active pointer gesture when `/input` WS is absent so clicks/drags fall back to RPC. */
      let fallbackPointer: {
        target: ScreenTarget;
        startedAt: number;
        points: Array<{ x: number; y: number }>;
      } | null = null;
      /** Inbound actions run in arrival order so a tap cannot overtake a preceding drag. */
      let chain: Promise<void> = Promise.resolve();

      // -- H.264 push (VS2) state -------------------------------------------------
      /** Negotiated codec; the panel opens with `watch` once WebCodecs support is known. */
      let preferredCodec: 'avc' | 'jpeg' = 'jpeg';
      let streamHandle: PluginVstreamHandle | undefined;
      /** The existing pump wakes at this deadline until the viewer receives its first keyframe. */
      let firstKeyDeadline: number | undefined;
      /** Target whose VS2 source failed; do not re-attach until a mode switch or launch. */
      let vstreamFailedForTarget: ScreenTarget | undefined;
      /** Monotonic generation invalidating stale async `stream()` attachments and callbacks. */
      let streamGeneration = 0;

      // -- dual-mode state -------------------------------------------------------
      let target: ScreenTarget = 'virtual';
      let mainTransport: MainTransport = 'none';
      /** The first probe picks a default target; a client `mode` message always wins. */
      let initialTargetApplied = false;
      let modeChosen = false;

      const sendJson = (message: Record<string, unknown>): void => {
        if (stopped) return;
        try {
          socket.send(JSON.stringify(message));
        } catch {
          // The socket may be gone between the pump's check and the write; the abort cleanup follows.
        }
      };

      const sendError = (code: string, error: unknown): void => {
        sendJson({ type: 'error', code, message: errorTextOf(error) });
      };

      const unavailableStatus = (): PluginVirtualDisplayStatus => ({
        deviceId: '', adbState: 'no-adb', dexReady: false, running: false,
      });

      /** Online Android phone hosting an enabled screen-agent plugin, if any is bound to the session. */
      const findAccessibilityDevice = () =>
        host.devices?.listForSession?.(context.sessionId).find(device =>
          device.platform === 'android'
          && device.online === true
          && (device.mobilePlugins ?? []).some(plugin =>
            plugin.id === SCREEN_AGENT_PLUGIN_ID && plugin.enabled === true && plugin.active !== false),
        );

      /** Decide how `main` mode is backed from the latest ADB status and the screen-agent presence. */
      const computeMainTransport = (next: PluginVirtualDisplayStatus | undefined): MainTransport => {
        if (next?.adbState === 'ready') return 'daemon';
        return findAccessibilityDevice() ? 'accessibility' : 'none';
      };

      /** Push the current status wire (with mode/transport echoes) when its JSON changed. */
      const pushStatus = (base: PluginVirtualDisplayStatus | undefined): void => {
        const wire = { type: 'status' as const, ...(base ?? unavailableStatus()), target, mainTransport };
        const key = JSON.stringify(wire);
        if (key === statusKey) return;
        statusKey = key;
        sendJson(wire);
      };

      /** Reads status and pushes it when it changed; returns the snapshot (undefined when unavailable/failed). */
      const refreshStatus = async (): Promise<PluginVirtualDisplayStatus | undefined> => {
        if (!virtualDisplay) {
          mainTransport = computeMainTransport(undefined);
          if (!initialTargetApplied) {
            initialTargetApplied = true;
            if (!modeChosen) target = defaultTargetFor(undefined, mainTransport);
          }
          pushStatus(undefined);
          return undefined;
        }
        try {
          const next = await virtualDisplay.status(context.sessionId);
          mainTransport = computeMainTransport(next);
          // Resolve the default before the first push so the panel never flashes the wrong mode.
          if (!initialTargetApplied) {
            initialTargetApplied = true;
            if (!modeChosen) target = defaultTargetFor(next, mainTransport);
          }
          pushStatus(next);
          return next;
        } catch (error) {
          sendError('STATUS_FAILED', error);
          return undefined;
        }
      };

      /** Forget the frame watermark/backoff: a new display/mode epoch starts after launch/stop/switch. */
      const resetFrameTracking = (): void => {
        lastTimestampMs = undefined;
        unchangedStreak = 0;
      };

      /** Default mode from the initial probe: a running virtual display wins; otherwise main when available. */
      const defaultTargetFor = (next: PluginVirtualDisplayStatus | undefined, transport: MainTransport): ScreenTarget => {
        if (next?.running === true) return 'virtual';
        return transport === 'none' ? 'virtual' : 'main';
      };

      const cancelTimer = (): void => {
        if (timer) clearTimeout(timer);
        timer = undefined;
      };

      const schedule = (delayMs: number): void => {
        if (stopped || context.signal.aborted) return;
        cancelTimer();
        timer = setTimeout(() => { void pump(); }, Math.max(0, delayMs));
        // The socket/abort lifecycle owns this connection; a stray timer must not hold the process open.
        timer.unref?.();
      };

      /**
       * An inbound action means the screen is about to change: leave static backoff and ask for the next frame
       * promptly. If a capture is already in flight, the pump's `finally` honors `kickPending`.
       */
      const kick = (): void => {
        unchangedStreak = 0;
        if (stopped || context.signal.aborted) return;
        if (pumping) {
          kickPending = true;
        } else {
          kickPending = false;
          schedule(kickDelayMs);
        }
      };

      /** Like {@link kick} but runs the pump on the next microtask instead of the action-delay timer. */
      const kickNow = (): void => {
        unchangedStreak = 0;
        if (stopped || context.signal.aborted) return;
        if (pumping) {
          kickPending = true;
          return;
        }
        kickPending = false;
        cancelTimer();
        void pump();
      };

      /** Which capture path serves the current mode; `unavailable` parks the pump on idle polling. */
      const resolveCaptureRoute = ():
        | { kind: 'daemon'; target: ScreenTarget }
        | { kind: 'accessibility' }
        | { kind: 'unavailable' } => {
        if (target === 'main') {
          if (mainTransport === 'daemon' && virtualDisplay) return { kind: 'daemon', target: 'main' };
          if (mainTransport === 'accessibility') return { kind: 'accessibility' };
          return { kind: 'unavailable' };
        }
        if (status?.running === true && virtualDisplay) return { kind: 'daemon', target: 'virtual' };
        return { kind: 'unavailable' };
      };

      // -- H.264 push (VS2) -------------------------------------------------------

      /** Detach the current push stream and invalidate any in-flight attachment. */
      const detachVstream = (): void => {
        streamGeneration += 1;
        if (firstKeyDeadline !== undefined) cancelTimer();
        firstKeyDeadline = undefined;
        if (streamHandle) {
          try { streamHandle.detach(); } catch { /* hub already gone */ }
          streamHandle = undefined;
        }
      };

      const fallBackToJpeg = (): void => {
        vstreamFailedForTarget = target;
        detachVstream();
        sendJson({ type: 'media-info', codec: 'jpeg' });
        resetFrameTracking();
      };

      /**
       * Attach the zero-copy VS2 fan-out for a daemon route. Resolves `true` when a handle is owned
       * (live or still attaching) so the JPEG pump parks; `false` means the pull path must capture.
       */
      const ensureVstream = async (route: { kind: 'daemon'; target: ScreenTarget }): Promise<boolean> => {
        if (preferredCodec !== 'avc') return false;
        if (!virtualDisplay?.stream) return false;
        if (vstreamFailedForTarget === route.target) return false;
        if (streamHandle) {
          if (firstKeyDeadline === undefined || now() < firstKeyDeadline) return true;
          fallBackToJpeg();
          return false;
        }

        const generation = streamGeneration + 1;
        streamGeneration = generation;
        firstKeyDeadline = now() + VIRTUAL_SCREEN_BUDGET.firstFrameTimeoutMs;
        let handle: PluginVstreamHandle;
        try {
          handle = await virtualDisplay.stream(context.sessionId, {
            target: route.target,
            maxEdge: captureMaxEdge,
            fps: VSTREAM_FPS,
            bitrate: VSTREAM_BITRATE,
          }, {
            onFrame: (vs2Bytes) => {
              if (stopped || generation !== streamGeneration) return;
              try {
                // Forward the exact VS2 bytes with no copy/re-encode.
                socket.send(vs2Bytes);
                if (firstKeyDeadline !== undefined && (decodeVs2Frame(vs2Bytes).flags & VS2_FLAG_KEY) !== 0) {
                  firstKeyDeadline = undefined;
                  cancelTimer();
                }
              } catch {
                return;
              }
              const deliveredAt = now();
              recentFrameTimes.push(deliveredAt);
              const cutoff = deliveredAt - 2_000;
              while (recentFrameTimes.length > 0 && recentFrameTimes[0]! < cutoff) recentFrameTimes.shift();
            },
            onState: (state, meta) => {
              if (stopped || generation !== streamGeneration) return;
              if (state === 'live') {
                // Pull-RTT smoothing does not apply to the push path; pong omits captureMs.
                smoothedCaptureMs = undefined;
                sendJson({
                  type: 'media-info',
                  codec: 'avc',
                  ...(meta?.width ? { width: meta.width } : {}),
                  ...(meta?.height ? { height: meta.height } : {}),
                  ...(typeof meta?.fps === 'number' ? { fps: meta.fps } : {}),
                });
                return;
              }
              if (state === 'revoked') {
                detachVstream();
                try { socket.close(CLOSE_REVOKED_CODE, 'Device control revoked'); } catch { /* socket gone */ }
                return;
              }
              // `unavailable`/`lost`: this APK/OEM cannot push for the target. Remember it until a mode
              // switch or launch so the pump does not retry forever, then re-enter JPEG immediately.
              fallBackToJpeg();
              kickNow();
            },
            bufferedAmount: () => socket.bufferedAmount,
          });
        } catch {
          if (generation === streamGeneration && !stopped) fallBackToJpeg();
          return false;
        }

        if (stopped || context.signal.aborted || generation !== streamGeneration) {
          try { handle.detach(); } catch { /* stale attachment */ }
          return false;
        }
        streamHandle = handle;
        return true;
      };

      // -- accessibility (screen-agent) transport ---------------------------------

      const requireAccessibilityDevice = () => {
        const device = findAccessibilityDevice();
        if (!device) throw new Error('Accessibility control is unavailable on the paired phone');
        return device;
      };

      const invokeScreenAgent = async (op: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
        const devices = host.devices;
        if (!devices?.invokePlugin) throw new Error('Device plugin calls are not available on this host');
        const device = requireAccessibilityDevice();
        const result = await devices.invokePlugin({
          sessionId: context.sessionId,
          deviceId: device.id,
          pluginId: SCREEN_AGENT_PLUGIN_ID,
          op,
          args,
          ...(op === 'capture_frame' && { signal: context.signal }),
        });
        if (!result.ok) throw new Error(result.message || result.code || `screen-agent ${op} failed`);
        return result.result ?? {};
      };

      const accessibilityAct = (steps: Array<Record<string, unknown>>): Promise<Record<string, unknown>> =>
        invokeScreenAgent('act', { steps, observe: false });

      const accessibilityGestures = (gestures: Array<Record<string, unknown>>): Promise<Record<string, unknown>> =>
        invokeScreenAgent('act_gestures', { gestures, observeAfter: false, settleMode: 'none' });

      const captureViaAccessibility = async (): Promise<AcquiredFrame> => {
        const payload = await invokeScreenAgent('capture_frame', { preview: true, maxEdge: captureMaxEdge });
        if (typeof payload.jpegBase64 !== 'string' || !payload.jpegBase64) throw new Error('No screen preview received');
        const jpegBytes = Buffer.from(payload.jpegBase64, 'base64');
        return {
          unchanged: false,
          jpegBytes,
          width: Number(payload.width) || 0,
          height: Number(payload.height) || 0,
          timestampMs: Number(payload.timestampMs) || now(),
          displayId: Number(payload.displayId) || 0,
          secure: false,
        };
      };

      const acquireFrame = async (route: Extract<ReturnType<typeof resolveCaptureRoute>, { kind: 'daemon' } | { kind: 'accessibility' }>): Promise<AcquiredFrame> => {
        if (route.kind === 'accessibility') return captureViaAccessibility();
        if (!virtualDisplay) throw new Error('Virtual display is not available on this host');
        const frame = await virtualDisplay.capture(context.sessionId, {
          maxEdge: captureMaxEdge,
          quality: captureQuality,
          target: route.target,
          ...(lastTimestampMs !== undefined ? { sinceTimestampMs: lastTimestampMs } : {}),
        });
        if (frame.unchanged === true) return { unchanged: true, timestampMs: frame.timestampMs };
        return {
          unchanged: false,
          jpegBytes: Buffer.from(frame.jpegBase64, 'base64'),
          width: frame.width,
          height: frame.height,
          timestampMs: frame.timestampMs,
          displayId: frame.displayId,
          secure: frame.secure,
        };
      };

      const pump = async (): Promise<void> => {
        if (stopped || context.signal.aborted || pumping) return;
        pumping = true;
        let delayMs = idleIntervalMs;
        /** Set when the VS2 push owns frames: skip rescheduling the pull timer until an event kicks. */
        let parkPump = false;
        try {
          // Probe status initially, when virtual mode is parked on a stopped display, or when main has no
          // transport yet. Healthy streaming (either transport) never re-probes on a timer.
          const needsProbe = !status
            || (target === 'virtual' && status.running !== true)
            || (target === 'main' && mainTransport === 'none');
          if (needsProbe) {
            status = await refreshStatus();
            if (target === 'virtual' && status?.running !== true) resetFrameTracking();
          }

          const route = resolveCaptureRoute();
          if (route.kind === 'unavailable') {
            delayMs = idleIntervalMs;
          } else {
            const vstreamOwns = route.kind === 'daemon' && await ensureVstream(route);
            if (stopped || (route.kind === 'daemon' && route.target !== target)) return;
            if (vstreamOwns) {
              // A stream handle or a CONFIG packet alone doesn't guarantee a picture.
              if (firstKeyDeadline === undefined) parkPump = true;
              else delayMs = firstKeyDeadline - now();
            } else if (socket.bufferedAmount > backpressureBytes) {
              // Slow client: drop this capture rather than grow the queue; keep the active cadence.
              delayMs = route.kind === 'accessibility' ? accessibilityIntervalMs : frameIntervalMs;
            } else {
              const startedAt = now();
              const generation = streamGeneration;
              try {
                let acquired = await acquireFrame(route);
                if (generation !== streamGeneration) return;
                const elapsedMs = Math.max(0, now() - startedAt);
                smoothedCaptureMs = smoothedCaptureMs === undefined
                  ? elapsedMs
                  : Math.round(smoothedCaptureMs * 0.65 + elapsedMs * 0.35);

                // Old-APK main fallback: an APK that ignored `target: 'main'` answers with its virtual
                // display (displayId !== 0). Re-capture via accessibility or report the missing transport.
                let deliveredRoute: 'daemon' | 'accessibility' = route.kind;
                if (
                  acquired.unchanged === false
                  && route.kind === 'daemon'
                  && route.target === 'main'
                  && acquired.displayId !== 0
                ) {
                  acquired = await captureViaAccessibility();
                  if (generation !== streamGeneration) return;
                  mainTransport = 'accessibility';
                  resetFrameTracking();
                  pushStatus(status);
                  deliveredRoute = 'accessibility';
                }

                if (acquired.unchanged === true) {
                  unchangedStreak += 1;
                } else {
                  unchangedStreak = 0;
                  lastTimestampMs = acquired.timestampMs;
                  const deliveredAt = now();
                  recentFrameTimes.push(deliveredAt);
                  const cutoff = deliveredAt - 2_000;
                  while (recentFrameTimes.length > 0 && recentFrameTimes[0]! < cutoff) recentFrameTimes.shift();
                  // Raw JPEG over a binary frame cuts the base64 payload overhead by a third.
                  if (!stopped) {
                    socket.send(encodeBinaryFrame(
                      {
                        displayId: acquired.displayId,
                        width: acquired.width,
                        height: acquired.height,
                        timestampMs: acquired.timestampMs,
                        secure: acquired.secure,
                      },
                      acquired.jpegBytes,
                    ));
                  }
                }
                const activeInterval = deliveredRoute === 'accessibility' ? accessibilityIntervalMs : frameIntervalMs;
                const targetInterval = unchangedStreak >= staticUnchangedFrames ? staticIntervalMs : activeInterval;
                // Subtract capture RTT so the sleep is the remainder, not an addition on top of latency.
                delayMs = Math.max(0, targetInterval - elapsedMs);
              } catch (error) {
                if (generation !== streamGeneration) return;
                sendError('CAPTURE_FAILED', error);
                // A failing capture often means the display/transport changed; re-probe once.
                status = await refreshStatus();
                if (generation !== streamGeneration) return;
                delayMs = lastTimestampMs === undefined ? idleIntervalMs : frameIntervalMs;
                resetFrameTracking();
              }
            }
          }
        } finally {
          pumping = false;
          if (stopped || context.signal.aborted) return;
          if (parkPump) return; // Wait for a kick from a stream/control event.
          if (kickPending) {
            kickPending = false;
            schedule(kickDelayMs);
          } else {
            schedule(delayMs);
          }
        }
      };

      const requireVirtualDisplay = (): PluginVirtualDisplayHost => {
        if (!virtualDisplay) throw new Error('Virtual display is not available on this host');
        return virtualDisplay;
      };

      const dispatch = async (message: ClientMessage): Promise<void> => {
        const accessibilityMain = target === 'main' && mainTransport === 'accessibility';
        switch (message.type) {
          case 'mode':
            // Modes are applied synchronously in handleMessage; this is only an exhaustiveness guard.
            return;
          case 'tap':
            if (accessibilityMain) {
              await accessibilityGestures([{ type: 'tap', point: { x: message.x, y: message.y } }]);
            } else {
              await requireVirtualDisplay().tap(context.sessionId, { x: message.x, y: message.y, target });
            }
            kick();
            return;
          case 'drag': {
            if (accessibilityMain) {
              const first = message.points[0]!;
              const last = message.points[message.points.length - 1]!;
              await accessibilityGestures([{
                type: 'arc_drag',
                from: { x: first.x, y: first.y },
                to: { x: last.x, y: last.y },
                arcHeight: 0,
                durationMs: message.durationMs,
              }]);
            } else {
              await requireVirtualDisplay().drag(context.sessionId, { points: message.points, durationMs: message.durationMs, target });
            }
            kick();
            return;
          }
          case 'key': {
            const globalAction = KEY_TO_GLOBAL_ACTION[message.keyCode];
            if (accessibilityMain && globalAction) {
              await accessibilityAct([{ action: globalAction }]);
            } else {
              await requireVirtualDisplay().key(context.sessionId, { keyCode: message.keyCode, target });
            }
            kick();
            return;
          }
          case 'action': {
            if (accessibilityMain) {
              await accessibilityAct([{ action: message.name }]);
            } else {
              const vd = requireVirtualDisplay();
              if (!vd.action) throw new Error('Action is not supported by this host');
              await vd.action(context.sessionId, { name: message.name, target });
            }
            kick();
            return;
          }
          case 'text': {
            if (accessibilityMain) {
              await accessibilityAct([{ action: 'type', text: message.text }]);
            } else {
              const vd = requireVirtualDisplay();
              if (!vd.text) throw new Error('Text input is not supported by this host');
              await vd.text(context.sessionId, { text: message.text, target });
            }
            kick();
            return;
          }
          case 'rotate': {
            detachVstream();
            const vd = requireVirtualDisplay();
            if (!vd.rotate) throw new Error('Rotate is not supported by this host');
            await vd.rotate(context.sessionId, { target });
            resetFrameTracking();
            status = await refreshStatus();
            kick();
            return;
          }
          case 'viewport':
            if (captureMaxEdge !== message.maxEdge) {
              captureMaxEdge = message.maxEdge;
              // Force one fresh capture at the new edge even if the phone screen is static.
              resetFrameTracking();
              kick();
            }
            return;
          case 'ping':
            // Ping is answered synchronously in handleMessage; exhaustiveness guard only.
            return;
          case 'launch':
            // A launch is a new display epoch: allow VS2 negotiation again for this target.
            vstreamFailedForTarget = undefined;
            if (accessibilityMain) {
              await invokeScreenAgent('launch', { packageName: message.packageName });
            } else {
              await requireVirtualDisplay().launch(context.sessionId, { packageName: message.packageName, target });
            }
            // The display may take a moment to come up; force a fresh probe so the panel flips to frames.
            resetFrameTracking();
            status = undefined;
            status = await refreshStatus();
            kick();
            return;
          case 'stop':
            detachVstream();
            await requireVirtualDisplay().stop(context.sessionId);
            resetFrameTracking();
            status = undefined;
            status = await refreshStatus();
            // The push pump was parked; restart the pull/idle loop after the stop.
            kick();
            return;
        }
      };

      /** Mode switches apply synchronously so a message landing mid-probe still wins immediately. */
      const applyMode = (next: ScreenTarget): void => {
        modeChosen = true;
        target = next;
        // A different target needs its own VS2 source; the failure latch resets with the mode epoch.
        detachVstream();
        vstreamFailedForTarget = undefined;
        resetFrameTracking();
        // A reconnect can restore its screen before the first probe finishes. Avoid
        // reporting an empty, unavailable device while that real status is in flight.
        if (initialTargetApplied) pushStatus(status);
        kickNow();
      };

      const handleMessage = (data: string | Uint8Array): void => {
        if (typeof data !== 'string') return; // inbound binary frames are not part of this control protocol
        if (data.length > MAX_MESSAGE_BYTES) {
          sendJson({ type: 'error', code: 'MESSAGE_TOO_LARGE', message: `message exceeds ${MAX_MESSAGE_BYTES} bytes` });
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(data);
        } catch {
          sendJson({ type: 'error', code: 'INVALID_JSON', message: 'message is not valid JSON' });
          return;
        }
        const result = parseClientMessage(parsed);
        if (!result.ok) {
          sendJson({ type: 'error', code: result.code, message: result.message });
          return;
        }
        if (result.message.type === 'mode') {
          applyMode(result.message.target);
          return;
        }
        if (result.message.type === 'ping') {
          const cutoff = now() - 2_000;
          while (recentFrameTimes.length > 0 && recentFrameTimes[0]! < cutoff) recentFrameTimes.shift();
          const fps = recentFrameTimes.length > 0 ? Math.round((recentFrameTimes.length / 2) * 10) / 10 : 0;
          sendJson({
            type: 'pong',
            sentAt: result.message.sentAt,
            ...(smoothedCaptureMs !== undefined ? { captureMs: Math.round(smoothedCaptureMs) } : {}),
            fps,
          });
          return;
        }
        if (result.message.type === 'watch') {
          preferredCodec = result.message.codec;
          // A codec change always re-evaluates the route; jpeg detaches the push and resumes the pump.
          detachVstream();
          resetFrameTracking();
          kickNow();
          return;
        }
        if (result.message.type === 'idr') {
          try { streamHandle?.requestIdr(); } catch { /* handle gone */ }
          return;
        }
        if (result.message.type === 'pointer') {
          // Real-time pointer events bypass the ordered action chain so a slow launch/rotate cannot lag them.
          // If the device `/input` WS is not open (e.g. ADB Path B or momentary reconnect), synthesize a
          // tap/drag RPC on `up` so clicks and drags are never silently dropped.
          const message = result.message;
          const activeTarget = target;
          const accessibilityMain = activeTarget === 'main' && mainTransport === 'accessibility';
          const fallbackRecord = (): void => {
            if (message.phase === 'down') {
              fallbackPointer = { target: activeTarget, startedAt: now(), points: [{ x: message.x, y: message.y }] };
              return;
            }
            if (message.phase === 'move') {
              if (fallbackPointer && fallbackPointer.points.length < 48) {
                fallbackPointer.points.push({ x: message.x, y: message.y });
              }
              return;
            }
            if (message.phase === 'cancel') {
              fallbackPointer = null;
              return;
            }
            const gesture = fallbackPointer;
            fallbackPointer = null;
            if (!gesture || !virtualDisplay) return;
            const last = gesture.points[gesture.points.length - 1];
            if (!last || last.x !== message.x || last.y !== message.y) gesture.points.push({ x: message.x, y: message.y });
            const start = gesture.points[0]!;
            const end = gesture.points[gesture.points.length - 1]!;
            const moved = Math.hypot(end.x - start.x, end.y - start.y) > 8;
            const durationMs = Math.max(40, Math.min(10_000, Math.round(now() - gesture.startedAt)));
            const rpc = moved && gesture.points.length >= 2
              ? () => virtualDisplay.drag(context.sessionId, { points: gesture.points, durationMs, target: gesture.target })
              : () => virtualDisplay.tap(context.sessionId, { x: start.x, y: start.y, target: gesture.target });
            chain = chain.then(rpc).catch((error) => { sendError(errorCodeOf(error), error); });
          };

          if (virtualDisplay?.pointer && !accessibilityMain) {
            void virtualDisplay.pointer(context.sessionId, {
              target: activeTarget,
              phase: message.phase,
              x: message.x,
              y: message.y,
            }).then((accepted) => {
              if (accepted) {
                if (message.phase === 'up' || message.phase === 'cancel') fallbackPointer = null;
              } else {
                fallbackRecord();
              }
            }).catch((error) => { sendError('POINTER_FAILED', error); });
          } else if (!accessibilityMain) {
            fallbackRecord();
          }
          return;
        }
        if (result.message.type === 'list_apps') {
          void (async () => {
            try {
              const apps = virtualDisplay?.listApps ? await virtualDisplay.listApps(context.sessionId) : [];
              sendJson({ type: 'apps', apps: Array.isArray(apps) ? apps : [] });
            } catch {
              // Older APKs without the app-list op answer with an empty launcher rather than an error.
              sendJson({ type: 'apps', apps: [] });
            }
          })();
          return;
        }
        const job = chain.then(() => dispatch(result.message));
        // Keep the chain alive and isolated: one failed action must not block the next one.
        chain = job.catch((error) => { sendError(errorCodeOf(error), error); });
      };

      const onAbort = (): void => {
        stopped = true;
        cancelTimer();
        detachVstream();
      };
      context.signal.addEventListener('abort', onAbort, { once: true });

      // First status goes out immediately; the pump then captures the first frame or settles into idle polling.
      void pump();

      return { message: handleMessage };
    }
  };
}
