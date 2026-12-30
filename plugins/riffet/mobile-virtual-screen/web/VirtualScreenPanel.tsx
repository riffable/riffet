import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { PLUGIN_CHANNEL_ROUTE } from '@riffet/contracts';
import { useMessages, usePluginHost, type ViewProps } from '@riffet/plugin-web';
import {
  CHANNEL_NAME,
  PLUGIN_ID,
  VIEWPORT_QUANTUM,
  decodeBinaryFrame,
  isVs2Frame,
  type AppInfo,
  type ClientMessage,
  type ScreenTarget,
  type ServerMessage,
  type StatusMessage,
  type VideoCodec,
} from '../protocol.js';
import { catalogs } from './messages';
import { AppLauncher } from './vstream/AppLauncher.js';
import {
  IconApps,
  IconBack,
  IconBell,
  IconButton,
  IconHome,
  IconPower,
  IconRecents,
  IconRotate,
  IconSave,
  IconSend,
  IconStop,
  IconText,
  IconVolumeDown,
  IconVolumeUp,
} from './vstream/Icons.js';
import { VideoStage, isWebCodecsSupported } from './vstream/VideoStage.js';

/*
 * The unified Phone Screen panel: binary JPEG frames and VS2 H.264 push frames from the `live` channel are
 * drawn onto a canvas. In H.264 mode pointer gestures stream as discrete down/move/up events on the fast
 * lane; JPEG/accessibility mode keeps the sampled tap/drag messages. The top segmented control switches
 * between the phone's main screen and the background virtual display; the right icon rail and bottom Android
 * nav (inside the same column as the screen so they stay center-aligned) send keys / actions / text.
 */

const TAP_SLOP = 8; // normalized units below which a press counts as a tap
const MIN_POINT_DISTANCE = 4;
const POINTER_MOVE_THROTTLE_MS = 16;
/** The sidebar asks for a long edge in this range, quantized to {@link VIEWPORT_QUANTUM}. */
const VIEWPORT_MIN_EDGE = 448;
const VIEWPORT_MAX_EDGE = 960;
const VIEWPORT_DEBOUNCE_MS = 120;
const LATENCY_PING_INTERVAL_MS = 2_000;

const KEY_POWER = 26;
const KEY_VOLUME_UP = 24;
const KEY_VOLUME_DOWN = 25;
const KEY_BACK = 4;
const KEY_HOME = 3;
const KEY_RECENTS = 187;

interface NormPoint {
  x: number;
  y: number;
}

interface Gesture {
  pointerId: number;
  start: NormPoint;
  last: NormPoint;
  points: NormPoint[];
  startedAt: number;
  moved: boolean;
}

interface FrameJob {
  bytes: Uint8Array;
  width: number;
  height: number;
  timestampMs: number;
  secure: boolean;
}

interface LatencySample {
  totalMs: number;
  captureMs?: number;
  linkMs: number;
  fps?: number;
}

function socketUrl(sessionId: string): string {
  const url = new URL(PLUGIN_CHANNEL_ROUTE(PLUGIN_ID, CHANNEL_NAME), window.location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('sessionId', sessionId);
  return url.toString();
}

const clampCoord = (value: number): number => Math.min(999, Math.max(0, Math.round(value)));

/** Quantize the stage's rendered long edge (accounting for DPR up to 1.5x) to a 64-multiple capture edge. */
function quantizeViewportEdge(width: number, height: number): number {
  const dpr = Math.min(1.5, Math.max(1, typeof window !== 'undefined' ? (window.devicePixelRatio || 1) : 1));
  const longEdge = Math.max(width, height) * dpr;
  const quantized = Math.round(longEdge / VIEWPORT_QUANTUM) * VIEWPORT_QUANTUM;
  return Math.min(VIEWPORT_MAX_EDGE, Math.max(VIEWPORT_MIN_EDGE, quantized));
}

/** Decode a legacy base64 JSON frame into raw JPEG bytes. */
function base64ToBytes(base64: string): Uint8Array {
  const binary = window.atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export default function VirtualScreenPanel({ context }: ViewProps) {
  if (!context.sessionId) return null;
  return <LiveScreen key={context.sessionId} sessionId={context.sessionId} visible={context.visible} signal={context.signal} />;
}

function LiveScreen({ sessionId, visible, signal }: { sessionId: string; visible: boolean; signal: AbortSignal }) {
  const m = useMessages(catalogs);
  const { ui, request } = usePluginHost();
  const channelUrl = request.channelUrl?.(CHANNEL_NAME, sessionId) ?? socketUrl(sessionId);
  const [status, setStatus] = useState<StatusMessage | null>(null);
  const [frameReady, setFrameReady] = useState(false);
  const [frameSecure, setFrameSecure] = useState(false);
  const [aspectRatio, setAspectRatio] = useState<string | null>(null);
  const [latency, setLatency] = useState<LatencySample | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [linkDown, setLinkDown] = useState(false);
  // A floating panel can be remounted when the workbench changes focus. Keep only
  // the screen choice in this browser tab, scoped to this origin and conversation.
  const targetKey = `${PLUGIN_ID}:target:${sessionId}`;
  const [target, setTarget] = useState<ScreenTarget | undefined>(() => {
    try {
      const saved = window.sessionStorage.getItem(targetKey);
      if (saved === 'main' || saved === 'virtual') return saved;
    } catch { /* Storage disabled: keep the choice for the lifetime of this view. */ }
    return undefined;
  });
  const [mainTransport, setMainTransport] = useState<'daemon' | 'accessibility' | 'none'>('none');
  const [popover, setPopover] = useState<'text' | 'app' | null>(null);
  const [textValue, setTextValue] = useState('');
  const [apps, setApps] = useState<AppInfo[]>([]);
  const [mediaCodec, setMediaCodec] = useState<VideoCodec>('jpeg');
  const socket = useRef<WebSocket | undefined>(undefined);
  const gesture = useRef<Gesture | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const targetRef = useRef(target);
  /** Latest decoded frame waiting for the bitmap decoder; single slot = coalescing. */
  const latestFrame = useRef<FrameJob | null>(null);
  const frameEpoch = useRef(0);
  const viewportEdge = useRef<number | undefined>(undefined);
  const videoStageRef = useRef<VideoStage | null>(null);
  /** Codec mirror for pointer handlers that are not recreated with every render. */
  const mediaCodecRef = useRef<VideoCodec>('jpeg');
  const pointerMoveAtRef = useRef(0);
  const appsRequestedRef = useRef(false);

  const updateMediaCodec = useCallback((codec: VideoCodec) => {
    mediaCodecRef.current = codec;
    setMediaCodec(codec);
  }, []);

  const applyTarget = useCallback((next: ScreenTarget) => {
    targetRef.current = next;
    setTarget(next);
    try { window.sessionStorage.setItem(targetKey, next); } catch { /* In-memory selection still works. */ }
  }, [targetKey]);

  const clearCanvas = useCallback(() => {
    frameEpoch.current++;
    latestFrame.current = null;
    gesture.current = null;
    videoStageRef.current?.reset();
    updateMediaCodec('jpeg');
    setFrameReady(false);
    setFrameSecure(false);
    setLatency(null);
    const canvas = canvasRef.current;
    canvas?.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
  }, [updateMediaCodec]);

  const send = useCallback((message: ClientMessage) => {
    const ws = socket.current;
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
  }, []);

  const requestApps = useCallback(() => {
    if (appsRequestedRef.current) return;
    appsRequestedRef.current = true;
    send({ type: 'list_apps' });
  }, [send]);

  const reportViewportSize = useCallback((width: number, height: number) => {
    if (!width || !height) return;
    const edge = quantizeViewportEdge(width, height);
    if (viewportEdge.current === edge) return;
    viewportEdge.current = edge;
    send({ type: 'viewport', maxEdge: edge });
  }, [send]);

  useEffect(() => {
    if (!visible) return;
    let closed = false;
    let retry: number | undefined;
    let openRaf: number | undefined;
    let delay = 1000;
    let draining = false;

    const videoStage = new VideoStage(() => canvasRef.current, {
      onFrameReady: (width, height) => {
        if (closed) return;
        setAspectRatio(`${width} / ${height}`);
        setError(null);
        setFrameReady(true);
      },
      onSecureChange: black => setFrameSecure(black),
      onFallbackToJpeg: () => {
        updateMediaCodec('jpeg');
        send({ type: 'watch', codec: 'jpeg' });
      },
      onRequestIdr: () => send({ type: 'idr' }),
    });
    videoStageRef.current = videoStage;

    /** Draw the newest job, dropping any stale bitmap whose decode was overtaken. */
    const drainFrames = async (): Promise<void> => {
      if (draining) return;
      draining = true;
      try {
        while (latestFrame.current) {
          const job = latestFrame.current;
          latestFrame.current = null;
          const epoch = frameEpoch.current;
          let bitmap: ImageBitmap | null = null;
          try {
            bitmap = await createImageBitmap(new Blob([job.bytes], { type: 'image/jpeg' }));
          } catch {
            // A corrupt/partial JPEG is skipped; the next frame replaces it.
            continue;
          }
          if (closed) {
            bitmap.close();
            break;
          }
          // A newer frame arrived while decoding: this bitmap is stale, drop it without drawing.
          if (latestFrame.current || epoch !== frameEpoch.current) {
            bitmap.close();
            continue;
          }
          const canvas = canvasRef.current;
          if (!canvas) {
            bitmap.close();
            continue;
          }
          if (canvas.width !== job.width) canvas.width = job.width;
          if (canvas.height !== job.height) canvas.height = job.height;
          const context2d = canvas.getContext('2d');
          context2d?.drawImage(bitmap, 0, 0, job.width, job.height);
          bitmap.close();
          setAspectRatio(`${job.width} / ${job.height}`);
          setError(null);
          setFrameSecure(job.secure);
          setFrameReady(true);
        }
      } finally {
        draining = false;
      }
    };

    const enqueueFrame = (job: FrameJob): void => {
      latestFrame.current = job;
      void drainFrames();
    };

    const connect = () => {
      clearCanvas();
      let source: ScreenTarget | undefined;
      const ws = new WebSocket(channelUrl);
      socket.current = ws;
      ws.binaryType = 'arraybuffer';
      ws.onopen = () => {
        if (closed || socket.current !== ws) return;
        delay = 1000;
        setLinkDown(false);
        if (targetRef.current) send({ type: 'mode', target: targetRef.current });
        if (viewportEdge.current !== undefined) send({ type: 'viewport', maxEdge: viewportEdge.current });
        // Ask for H.264 when the browser can decode it; the server confirms via media-info and the
        // panel only switches its pointer lane/badge once that confirmation arrives (older hosts stay JPEG).
        send({ type: 'watch', codec: isWebCodecsSupported() ? 'avc' : 'jpeg' });
        if (appsRequestedRef.current) send({ type: 'list_apps' });
        send({ type: 'ping', sentAt: performance.now() });
      };
      ws.onmessage = (event) => {
        if (closed || socket.current !== ws) return;
        if (event.data instanceof ArrayBuffer) {
          if (source !== targetRef.current) return;
          if (isVs2Frame(event.data)) {
            videoStage.pushVs2(event.data);
            return;
          }
          try {
            const frame = decodeBinaryFrame(event.data);
            enqueueFrame({
              bytes: frame.jpegBytes,
              width: frame.width,
              height: frame.height,
              timestampMs: frame.timestampMs,
              secure: frame.secure,
            });
          } catch {
            // Ignore a malformed binary frame; the next one is unaffected.
          }
          return;
        }
        if (typeof event.data !== 'string') return;
        let message: ServerMessage;
        try { message = JSON.parse(event.data) as ServerMessage; } catch { return; }
        if (message.type === 'status') {
          // The server may have pushed its default before receiving our mode message.
          // Until it echoes our choice, ignore that source and its queued frames.
          source = message.target ?? targetRef.current ?? 'virtual';
          if (targetRef.current && source !== targetRef.current) return;
          if (!targetRef.current) applyTarget(source);
          setStatus(message);
          if (message.mainTransport) setMainTransport(message.mainTransport);
          // A stopped virtual display clears its canvas; main mode keeps the last frame until the next one.
          if ((message.target ?? targetRef.current) === 'virtual' && !message.running) {
            clearCanvas();
          }
        } else if (message.type === 'frame') {
          if (source !== targetRef.current) return;
          enqueueFrame({
            bytes: base64ToBytes(message.jpegBase64),
            width: message.width,
            height: message.height,
            timestampMs: message.timestampMs,
            secure: message.secure,
          });
        } else if (message.type === 'media-info') {
          if (source === targetRef.current) updateMediaCodec(message.codec);
        } else if (message.type === 'apps') {
          setApps(message.apps);
          // Only cache non-empty results so a transient empty response retries on next open.
          appsRequestedRef.current = message.apps.length > 0;
        } else if (message.type === 'pong') {
          const linkMs = Math.max(0, Math.round(performance.now() - message.sentAt));
          const captureMs = typeof message.captureMs === 'number' ? Math.max(0, Math.round(message.captureMs)) : undefined;
          const totalMs = (captureMs ?? 0) + Math.round(linkMs / 2);
          setLatency({ totalMs, captureMs, linkMs, fps: message.fps });
        } else if (message.type === 'error') {
          setError(message.message || message.code);
        }
      };
      ws.onclose = (event) => {
        if (socket.current === ws) socket.current = undefined;
        if (closed) return;
        setLinkDown(true);
        setLatency(null);
        // Require a fresh media-info confirmation before using the pointer fast lane again.
        updateMediaCodec('jpeg');
        // 4404 (no such conversation) and 4503 (plugin off) do not improve with a quick retry.
        if (event.code === 4404) return;
        retry = window.setTimeout(connect, event.code === 4503 ? 10_000 : delay);
        delay = Math.min(delay * 2, 10_000);
      };
    };
    // Defer opening the socket past the tab-switch paint frame so clicking the tab never hitches.
    openRaf = window.requestAnimationFrame(() => {
      openRaf = undefined;
      if (!closed) connect();
    });
    const stop = () => {
      closed = true;
      if (openRaf !== undefined) window.cancelAnimationFrame(openRaf);
      window.clearTimeout(retry);
      const ws = socket.current;
      socket.current = undefined;
      videoStageRef.current = null;
      // Release WebSocket + hardware VideoDecoder off the synchronous tab-switch commit frame.
      window.setTimeout(() => {
        ws?.close();
        videoStage.dispose();
      }, 0);
    };
    signal.addEventListener('abort', stop, { once: true });
    return () => { signal.removeEventListener('abort', stop); stop(); };
  }, [channelUrl, visible, signal, send, applyTarget, clearCanvas, updateMediaCodec]);

  // Match the capture edge to the actual stage long edge using ResizeObserver's contentRect (zero forced reflow).
  useEffect(() => {
    if (!visible) return;
    const element = stageRef.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    let debounce: number | undefined;
    let lastWidth = 0;
    let lastHeight = 0;
    const observer = new ResizeObserver((entries) => {
      const rect = entries[entries.length - 1]?.contentRect;
      if (!rect) return;
      lastWidth = rect.width;
      lastHeight = rect.height;
      window.clearTimeout(debounce);
      debounce = window.setTimeout(() => reportViewportSize(lastWidth, lastHeight), VIEWPORT_DEBOUNCE_MS);
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      window.clearTimeout(debounce);
    };
  }, [visible, reportViewportSize]);

  // Fetch the app list when the launcher popover opens or the empty virtual stage is shown.
  useEffect(() => {
    if (popover === 'app') requestApps();
  }, [popover, requestApps]);

  const virtualRunning = status?.running === true;
  const mainReady = mainTransport !== 'none';
  const live = target === 'virtual' ? virtualRunning : target === 'main' && mainReady;

  useEffect(() => {
    if (status && target === 'virtual' && !live) requestApps();
  }, [status, target, live, requestApps]);

  // Periodic lightweight ping while live to measure capture + link latency without clock skew.
  useEffect(() => {
    if (!visible || !live || linkDown) return;
    const id = window.setInterval(() => {
      send({ type: 'ping', sentAt: performance.now() });
    }, LATENCY_PING_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, [visible, live, linkDown, send]);

  const toNorm = (element: HTMLElement, clientX: number, clientY: number): NormPoint | null => {
    const rect = element.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    return {
      x: clampCoord(((clientX - rect.left) / rect.width) * 999),
      y: clampCoord(((clientY - rect.top) / rect.height) * 999),
    };
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (event.button !== 0 || !frameReady || linkDown) return;
    const point = toNorm(event.currentTarget, event.clientX, event.clientY);
    if (!point) return;
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    gesture.current = { pointerId: event.pointerId, start: point, last: point, points: [point], startedAt: performance.now(), moved: false };
    if (mediaCodecRef.current === 'avc') {
      pointerMoveAtRef.current = performance.now();
      send({ type: 'pointer', phase: 'down', ...point });
    }
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const current = gesture.current;
    if (!current || current.pointerId !== event.pointerId) return;
    const point = toNorm(event.currentTarget, event.clientX, event.clientY);
    if (!point) return;
    if (Math.hypot(point.x - current.start.x, point.y - current.start.y) > TAP_SLOP) current.moved = true;
    if (Math.hypot(point.x - current.last.x, point.y - current.last.y) >= MIN_POINT_DISTANCE) {
      current.points.push(point);
      current.last = point;
    }
    if (mediaCodecRef.current === 'avc') {
      const now = performance.now();
      if (now - pointerMoveAtRef.current >= POINTER_MOVE_THROTTLE_MS) {
        pointerMoveAtRef.current = now;
        send({ type: 'pointer', phase: 'move', ...point });
      }
    }
  };

  const finishGesture = (event: ReactPointerEvent<HTMLCanvasElement>, cancelled: boolean) => {
    const current = gesture.current;
    if (!current || current.pointerId !== event.pointerId) return;
    gesture.current = null;
    const end = toNorm(event.currentTarget, event.clientX, event.clientY) ?? current.last;
    // H.264 fast lane: the device injects down/move/up directly; no discrete tap/drag is needed.
    if (mediaCodecRef.current === 'avc') {
      send({ type: 'pointer', phase: cancelled ? 'cancel' : 'up', ...end });
      return;
    }
    if (cancelled) return;
    if (!current.moved) {
      send({ type: 'tap', ...current.start });
      return;
    }
    const rawPoints = [...current.points];
    const last = rawPoints[rawPoints.length - 1];
    if (!last || last.x !== end.x || last.y !== end.y) rawPoints.push(end);
    // Daemon & protocol cap drag paths; downsample evenly while preserving endpoints.
    const maxPts = 48;
    const points = rawPoints.length <= maxPts ? rawPoints : Array.from({ length: maxPts }, (_, i) =>
      rawPoints[Math.round((i * (rawPoints.length - 1)) / (maxPts - 1))]!);
    const durationMs = Math.max(1, Math.min(10_000, Math.round(performance.now() - current.startedAt)));
    send({ type: 'drag', points, durationMs });
  };

  const onCanvasKeyDown = (event: ReactKeyboardEvent<HTMLCanvasElement>) => {
    if (!frameReady || linkDown) return;
    const keyCode = {
      Escape: KEY_BACK,
      Enter: 66,
      Backspace: 67,
      ArrowUp: 19,
      ArrowDown: 20,
      ArrowLeft: 21,
      ArrowRight: 22,
    }[event.key];
    if (keyCode === undefined) return;
    event.preventDefault();
    send({ type: 'key', keyCode });
  };

  const switchMode = (next: ScreenTarget) => {
    if (next === targetRef.current) return;
    setPopover(null);
    applyTarget(next);
    setError(null);
    clearCanvas();
    send({ type: 'mode', target: next });
  };

  const launchPackage = (raw: string) => {
    const value = raw.trim();
    if (!value) return;
    setError(null);
    send({ type: 'launch', packageName: value });
  };

  const launchFromList = (packageName: string) => {
    launchPackage(packageName);
    setPopover(null);
  };

  const openSettings = () => {
    launchPackage('com.android.settings');
    setPopover(null);
  };

  const submitText = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const value = textValue;
    if (!value) return;
    send({ type: 'text', text: value });
    setTextValue('');
    setPopover(null);
  };

  const saveFrame = () => {
    const canvas = canvasRef.current;
    if (!canvas || !frameReady) return;
    canvas.toBlob(blob => {
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `riffet-phone-${Date.now()}.png`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
    }, 'image/png');
  };

  const showCanvas = live;
  const displaying = live && frameReady && !linkDown;
  const notice = error ?? (linkDown ? m.connectError : null);
  const adbTone = status?.adbState === 'ready' ? 'success' : status?.adbState === 'unauthorized' ? 'warning' : 'danger';
  const adbLabel = status ? m.adb[status.adbState] : '';
  const adbDetail = status?.adbState === 'ready' && !status.dexReady ? ` · ${m.dexMissing}` : '';

  const latencyTone = !latency
    ? 'text-fg-4'
    : latency.totalMs < 150
      ? 'text-success'
      : latency.totalMs < 350
        ? 'text-fg-3'
        : 'text-warning';
  const latencyTooltip = latency
    ? [
        latency.captureMs !== undefined ? `${m.latencyCapture} ${latency.captureMs} ms` : null,
        `${m.latencyLink} ${latency.linkMs} ms`,
        latency.fps ? `${latency.fps} fps` : null,
      ].filter(Boolean).join(' · ')
    : undefined;

  const sendKey = (keyCode: number) => send({ type: 'key', keyCode });

  return (
    <div className="flex h-full min-h-0 flex-col bg-bg">
      {/* Compact top bar: mode segmented control + status badge + live latency on the right */}
      <div className="flex shrink-0 items-center gap-2 border-b border-line px-2.5 py-1.5">
        <div className="flex items-center rounded-md bg-subtle p-0.5" role="tablist" aria-label={m.modeGroup}>
          {(['main', 'virtual'] as const).map(mode => {
            const active = target === mode;
            return (
              <button
                key={mode}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => switchMode(mode)}
                className={`rounded px-2.5 py-0.5 text-[11px] leading-4 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-focus ${
                  active ? 'bg-elevated font-medium text-fg shadow-sm' : 'text-fg-3 hover:text-fg-2'
                }`}
              >
                {mode === 'main' ? m.modeMain : m.modeVirtual}
              </button>
            );
          })}
        </div>
        <ui.StatusDot tone={notice ? 'warning' : displaying ? 'success' : 'idle'} pulse={displaying && !notice} />
        {target === 'main' && mainTransport === 'accessibility' ? (
          <span className="rounded bg-hover px-1.5 py-px text-[10px] leading-4 text-fg-3">{m.badgeAccessibility}</span>
        ) : target === 'virtual' && status?.displayId != null ? (
          <span className="rounded bg-hover px-1.5 py-px font-mono text-[10px] leading-4 text-fg-3">#{status.displayId}</span>
        ) : null}
        {mediaCodec === 'avc' && (
          <span className="rounded bg-hover px-1.5 py-px font-mono text-[10px] leading-4 text-fg-3">H.264</span>
        )}
        {displaying && latency && (
          <span
            title={latencyTooltip}
            className={`ml-auto font-mono text-[11px] tabular-nums leading-4 ${latencyTone}`}
          >
            {latency.totalMs} ms
          </span>
        )}
      </div>

      {/* Main area: left column owns BOTH stage & bottom nav so nav icons align strictly to the phone screen */}
      <div className="flex min-h-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">
          <div ref={stageRef} className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-subtle p-3">
            {!status ? (
              !notice && <ui.Spinner className="size-5 text-fg-4" />
            ) : showCanvas ? (
              <>
                <canvas
                  ref={canvasRef}
                  tabIndex={displaying ? 0 : -1}
                  draggable={false}
                  className={`block max-h-full max-w-full touch-none select-none rounded-xl bg-black/95 shadow-sm ring-1 ring-line/80 outline-none ${frameReady ? '' : 'opacity-0'}`}
                  style={aspectRatio ? { aspectRatio } : undefined}
                  onPointerDown={onPointerDown}
                  onPointerMove={onPointerMove}
                  onPointerUp={(event) => finishGesture(event, false)}
                  onPointerCancel={(event) => finishGesture(event, true)}
                  onKeyDown={onCanvasKeyDown}
                  onContextMenu={(event) => event.preventDefault()}
                />
                {!frameReady && !notice && <ui.Spinner className="absolute size-5 text-fg-4" />}
                {frameReady && frameSecure && (
                  <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 px-6 text-center">
                    <span className="rounded-md bg-black/65 px-2.5 py-1 text-xs text-white/80 backdrop-blur-sm">
                      {m.blankScreen}
                    </span>
                    {target === 'virtual' && (
                      <button
                        type="button"
                        onClick={() => setPopover('app')}
                        className="pointer-events-auto rounded-md border border-white/20 bg-black/60 px-2.5 py-1 text-[11px] text-white/90 transition-colors hover:bg-black/80"
                      >
                        {m.openApp}
                      </button>
                    )}
                  </div>
                )}
              </>
            ) : target === 'virtual' ? (
              <div className="flex w-full max-w-[248px] flex-col items-center gap-2.5 px-1">
                <AppLauncher apps={apps} onLaunch={launchFromList} onSettings={openSettings} embedded />
                <div className="flex items-center gap-1.5 text-[11px] text-fg-3">
                  <ui.StatusDot tone={adbTone} />
                  <span>{adbLabel}{adbDetail}</span>
                </div>
              </div>
            ) : (
              <div className="flex flex-col items-center gap-2 px-4 text-center">
                <IconApps className="size-6 text-fg-4" />
                <span className="text-xs text-fg-3">{m.mainUnavailable}</span>
              </div>
            )}
          </div>

          {/* Compact inline popover bars aligned to the phone column */}
          {popover === 'text' && (
            <form className="flex shrink-0 items-center gap-1.5 border-t border-line bg-bg px-2.5 py-1.5" onSubmit={submitText}>
              <ui.Input
                autoFocus
                value={textValue}
                onChange={(event) => setTextValue(event.target.value)}
                placeholder={m.textPlaceholder}
                maxLength={2000}
                spellCheck={false}
                autoComplete="off"
                className="h-8 min-w-0 flex-1 text-xs"
                aria-label={m.textPlaceholder}
                onKeyDown={(event) => { if (event.key === 'Escape') setPopover(null); }}
              />
              <IconButton type="submit" label={m.sendText}><IconSend /></IconButton>
            </form>
          )}
          {popover === 'app' && (
            <div className="shrink-0 border-t border-line bg-bg px-2.5 py-2">
              <AppLauncher apps={apps} onLaunch={launchFromList} onSettings={openSettings} onClose={() => setPopover(null)} />
            </div>
          )}

          {/* Bottom classic Android navigation — centered directly under the phone stage */}
          <div className="flex shrink-0 items-center justify-center gap-12 border-t border-line bg-bg py-1.5">
            <IconButton label={m.back} className="size-8" disabled={!live} onClick={() => sendKey(KEY_BACK)}><IconBack /></IconButton>
            <IconButton label={m.home} className="size-8" disabled={!live} onClick={() => sendKey(KEY_HOME)}><IconHome /></IconButton>
            <IconButton label={m.recents} className="size-8" disabled={!live} onClick={() => sendKey(KEY_RECENTS)}><IconRecents /></IconButton>
          </div>
        </div>

        {/* Right vertical emulator icon rail — centered alongside the phone */}
        <div className="flex w-10 shrink-0 flex-col items-center overflow-y-auto border-l border-line bg-bg py-2">
          <div className="my-auto flex flex-col items-center gap-1">
            <IconButton label={m.power} disabled={!live} onClick={() => sendKey(KEY_POWER)}><IconPower /></IconButton>
            <IconButton label={m.volumeUp} disabled={!live} onClick={() => sendKey(KEY_VOLUME_UP)}><IconVolumeUp /></IconButton>
            <IconButton label={m.volumeDown} disabled={!live} onClick={() => sendKey(KEY_VOLUME_DOWN)}><IconVolumeDown /></IconButton>
            <IconButton label={m.rotate} disabled={!live} onClick={() => send({ type: 'rotate' })}><IconRotate /></IconButton>
            <IconButton label={m.notifications} disabled={!live} onClick={() => send({ type: 'action', name: 'notifications' })}><IconBell /></IconButton>
            <IconButton label={m.save} disabled={!frameReady} onClick={saveFrame}><IconSave /></IconButton>
            <IconButton
              label={m.sendText}
              active={popover === 'text'}
              onClick={() => setPopover(current => (current === 'text' ? null : 'text'))}
            ><IconText /></IconButton>
            <IconButton
              label={m.openApp}
              active={popover === 'app'}
              onClick={() => setPopover(current => (current === 'app' ? null : 'app'))}
            ><IconApps /></IconButton>
            {target === 'virtual' && virtualRunning && (
              <>
                <div className="my-1 h-px w-4 bg-line" />
                <IconButton label={m.stopDisplay} danger onClick={() => send({ type: 'stop' })}><IconStop /></IconButton>
              </>
            )}
          </div>
        </div>
      </div>

      {notice && (
        <div className={`shrink-0 truncate border-t border-line px-3 py-1 text-[11px] ${error ? 'text-danger' : 'text-fg-3'}`} title={notice}>
          {notice}
        </div>
      )}
    </div>
  );
}
