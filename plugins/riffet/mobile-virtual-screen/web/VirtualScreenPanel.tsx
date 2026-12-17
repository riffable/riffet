import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { PLUGIN_CHANNEL_ROUTE } from '@riffet/contracts';
import { useMessages, usePluginHost, type ViewProps } from '@riffet/plugin-web';
import {
  CHANNEL_NAME,
  PLUGIN_ID,
  VIEWPORT_QUANTUM,
  decodeBinaryFrame,
  type ClientMessage,
  type ScreenTarget,
  type ServerMessage,
  type StatusMessage,
} from '../protocol.js';
import { catalogs } from './messages';

/*
 * The unified Phone Screen panel: binary JPEG frames from the `live` channel are drawn onto a canvas and
 * pointer gestures map straight onto the daemon's normalized 0..999 grid. The top segmented control switches
 * between the phone's main screen and the background virtual display; the right icon rail and bottom Android
 * nav (inside the same column as the screen so they stay center-aligned) send keys / actions / text.
 */

const TAP_SLOP = 8; // normalized units below which a press counts as a tap
const MIN_POINT_DISTANCE = 4;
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

// -- Refined 24×24 thin-stroke icons (matches Riffet workbench icon weight) --

type IconProps = { className?: string };

function Svg({ className, children }: IconProps & { children: ReactNode }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="15"
      height="15"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

const IconPower = (p: IconProps) => (
  <Svg {...p}><path d="M12 3v8" /><path d="M6.8 6.4a7.5 7.5 0 1 0 10.4 0" /></Svg>
);
const IconVolumeUp = (p: IconProps) => (
  <Svg {...p}>
    <path d="M11 5.5 6.5 9H3.5v6h3L11 18.5v-13Z" />
    <path d="M15.2 9.2a4.2 4.2 0 0 1 0 5.6" />
    <path d="M18 6.5a8 8 0 0 1 0 11" />
  </Svg>
);
const IconVolumeDown = (p: IconProps) => (
  <Svg {...p}>
    <path d="M11 5.5 6.5 9H3.5v6h3L11 18.5v-13Z" />
    <path d="M15.2 9.4a3.8 3.8 0 0 1 0 5.2" />
  </Svg>
);
const IconRotate = (p: IconProps) => (
  <Svg {...p}><path d="M20 12a8 8 0 1 1-2.34-5.66" /><path d="M20 4v4.5h-4.5" /></Svg>
);
const IconBell = (p: IconProps) => (
  <Svg {...p}>
    <path d="M6.5 9.5a5.5 5.5 0 0 1 11 0c0 4.5 1.8 6 1.8 6H4.7s1.8-1.5 1.8-6Z" />
    <path d="M10 18.5a2 2 0 0 0 4 0" />
  </Svg>
);
const IconSave = (p: IconProps) => (
  <Svg {...p}>
    <path d="M12 4v10" />
    <path d="M8.2 10.2 12 14l3.8-3.8" />
    <path d="M4.5 16.5v2a1.5 1.5 0 0 0 1.5 1.5h12a1.5 1.5 0 0 0 1.5-1.5v-2" />
  </Svg>
);
const IconText = (p: IconProps) => (
  <Svg {...p}><path d="M5 6h14" /><path d="M12 6v12.5" /><path d="M8.5 18.5h7" /></Svg>
);
const IconApps = (p: IconProps) => (
  <Svg {...p}>
    <rect x="4" y="4" width="6.5" height="6.5" rx="1.5" />
    <rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5" />
    <rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5" />
    <rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5" />
  </Svg>
);
const IconStop = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="12" cy="12" r="8.5" />
    <rect x="9" y="9" width="6" height="6" rx="1" />
  </Svg>
);
const IconBack = (p: IconProps) => (
  <Svg {...p}><path d="M15 5.5 8.5 12 15 18.5" /></Svg>
);
const IconHome = (p: IconProps) => (
  <Svg {...p}><circle cx="12" cy="12" r="6.8" /></Svg>
);
const IconRecents = (p: IconProps) => (
  <Svg {...p}><rect x="5.5" y="5.5" width="13" height="13" rx="2.4" /></Svg>
);
const IconSend = (p: IconProps) => (
  <Svg {...p}><path d="M4.5 12h15" /><path d="M13.5 6.5 19.5 12l-6 5.5" /></Svg>
);
const IconLaunch = (p: IconProps) => (
  <Svg {...p}><path d="M6.5 17.5 17.5 6.5" /><path d="M9 6.5h8.5V15" /></Svg>
);

function IconButton({ label, onClick, disabled, active, danger, type = 'button', children, className = '' }: {
  label: string;
  onClick?: () => void;
  disabled?: boolean;
  active?: boolean;
  danger?: boolean;
  type?: 'button' | 'submit';
  children: ReactNode;
  className?: string;
}) {
  const tone = danger
    ? 'text-danger/85 hover:bg-danger-soft hover:text-danger'
    : active
      ? 'bg-hover text-fg'
      : 'text-fg-3 hover:bg-hover hover:text-fg';
  return (
    <button
      type={type}
      title={label}
      aria-label={label}
      aria-pressed={active || undefined}
      onClick={onClick}
      disabled={disabled}
      className={`grid size-7 shrink-0 place-items-center rounded-md outline-none transition-colors focus-visible:ring-2 focus-visible:ring-focus disabled:pointer-events-none disabled:opacity-35 ${tone} ${className}`}
    >
      {children}
    </button>
  );
}

export default function VirtualScreenPanel({ context }: ViewProps) {
  if (!context.sessionId) return null;
  return <LiveScreen key={context.sessionId} sessionId={context.sessionId} visible={context.visible} signal={context.signal} />;
}

function LiveScreen({ sessionId, visible, signal }: { sessionId: string; visible: boolean; signal: AbortSignal }) {
  const m = useMessages(catalogs);
  const { ui } = usePluginHost();
  const [status, setStatus] = useState<StatusMessage | null>(null);
  const [frameReady, setFrameReady] = useState(false);
  const [frameSecure, setFrameSecure] = useState(false);
  const [aspectRatio, setAspectRatio] = useState<string | null>(null);
  const [latency, setLatency] = useState<LatencySample | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [linkDown, setLinkDown] = useState(false);
  const [target, setTarget] = useState<ScreenTarget>('virtual');
  const [mainTransport, setMainTransport] = useState<'daemon' | 'accessibility' | 'none'>('none');
  const [popover, setPopover] = useState<'text' | 'app' | null>(null);
  const [textValue, setTextValue] = useState('');
  const [packageName, setPackageName] = useState('');
  const socket = useRef<WebSocket | undefined>(undefined);
  const gesture = useRef<Gesture | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const targetRef = useRef<ScreenTarget>('virtual');
  /** False on the first socket open so the server's smart default wins; true on reconnects. */
  const everOpenedRef = useRef(false);
  /** Latest decoded frame waiting for the bitmap decoder; single slot = coalescing. */
  const latestFrame = useRef<FrameJob | null>(null);
  const draining = useRef(false);
  const viewportEdge = useRef<number | undefined>(undefined);

  const applyTarget = useCallback((next: ScreenTarget) => {
    targetRef.current = next;
    setTarget(next);
  }, []);

  const send = useCallback((message: ClientMessage) => {
    const ws = socket.current;
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
  }, []);

  const reportViewport = useCallback(() => {
    const element = stageRef.current;
    if (!element || !element.clientWidth || !element.clientHeight) return;
    const edge = quantizeViewportEdge(element.clientWidth, element.clientHeight);
    if (viewportEdge.current === edge) return;
    viewportEdge.current = edge;
    send({ type: 'viewport', maxEdge: edge });
  }, [send]);

  useEffect(() => {
    if (!visible) return;
    let closed = false;
    let retry: number | undefined;
    let delay = 1000;

    /** Draw the newest job, dropping any stale bitmap whose decode was overtaken. */
    const drainFrames = async (): Promise<void> => {
      if (draining.current) return;
      draining.current = true;
      try {
        while (latestFrame.current) {
          const job = latestFrame.current;
          latestFrame.current = null;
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
          if (latestFrame.current) {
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
          setFrameSecure(job.secure);
          setFrameReady(true);
        }
      } finally {
        draining.current = false;
      }
    };

    const enqueueFrame = (job: FrameJob): void => {
      latestFrame.current = job;
      void drainFrames();
    };

    const clearCanvas = () => {
      latestFrame.current = null;
      setFrameReady(false);
      setFrameSecure(false);
      const canvas = canvasRef.current;
      canvas?.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
    };

    const connect = () => {
      const ws = new WebSocket(socketUrl(sessionId));
      socket.current = ws;
      ws.binaryType = 'arraybuffer';
      ws.onopen = () => {
        delay = 1000;
        setLinkDown(false);
        if (viewportEdge.current !== undefined) send({ type: 'viewport', maxEdge: viewportEdge.current });
        // A reconnect is a fresh channel whose default would otherwise forget the user's mode; restore it.
        if (everOpenedRef.current) send({ type: 'mode', target: targetRef.current });
        everOpenedRef.current = true;
        send({ type: 'ping', sentAt: performance.now() });
      };
      ws.onmessage = (event) => {
        if (event.data instanceof ArrayBuffer) {
          try {
            const frame = decodeBinaryFrame(event.data);
            setError(null);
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
          setStatus(message);
          if (message.target === 'main' || message.target === 'virtual') applyTarget(message.target);
          if (message.mainTransport) setMainTransport(message.mainTransport);
          // A stopped virtual display clears its canvas; main mode keeps the last frame until the next one.
          if ((message.target ?? targetRef.current) === 'virtual' && !message.running) {
            clearCanvas();
            setLatency(null);
          }
        } else if (message.type === 'frame') {
          setError(null);
          enqueueFrame({
            bytes: base64ToBytes(message.jpegBase64),
            width: message.width,
            height: message.height,
            timestampMs: message.timestampMs,
            secure: message.secure,
          });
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
        setLinkDown(true);
        setLatency(null);
        // 4404 (no such conversation) and 4503 (plugin off) do not improve with a quick retry.
        if (closed || event.code === 4404) return;
        retry = window.setTimeout(connect, event.code === 4503 ? 10_000 : delay);
        delay = Math.min(delay * 2, 10_000);
      };
    };
    connect();
    const stop = () => {
      closed = true;
      window.clearTimeout(retry);
      socket.current?.close();
      socket.current = undefined;
    };
    signal.addEventListener('abort', stop, { once: true });
    return () => { signal.removeEventListener('abort', stop); stop(); };
  }, [sessionId, visible, signal, send, applyTarget]);

  // Match the capture edge to the actual stage long edge, debounced and quantized.
  useEffect(() => {
    if (!visible) return;
    const element = stageRef.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    let debounce: number | undefined;
    const observer = new ResizeObserver(() => {
      window.clearTimeout(debounce);
      debounce = window.setTimeout(reportViewport, VIEWPORT_DEBOUNCE_MS);
    });
    observer.observe(element);
    reportViewport();
    return () => {
      observer.disconnect();
      window.clearTimeout(debounce);
    };
  }, [visible, reportViewport]);

  const virtualRunning = status?.running === true;
  const mainReady = mainTransport !== 'none';
  const live = target === 'virtual' ? virtualRunning : mainReady;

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
    if (event.button !== 0) return;
    const point = toNorm(event.currentTarget, event.clientX, event.clientY);
    if (!point) return;
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    gesture.current = { pointerId: event.pointerId, start: point, last: point, points: [point], startedAt: performance.now(), moved: false };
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
  };

  const finishGesture = (event: ReactPointerEvent<HTMLCanvasElement>, cancelled: boolean) => {
    const current = gesture.current;
    if (!current || current.pointerId !== event.pointerId) return;
    gesture.current = null;
    if (cancelled) return;
    const end = toNorm(event.currentTarget, event.clientX, event.clientY) ?? current.last;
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
    latestFrame.current = null;
    setFrameReady(false);
    setFrameSecure(false);
    setLatency(null);
    const canvas = canvasRef.current;
    canvas?.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
    send({ type: 'mode', target: next });
  };

  const launchPackage = (raw: string) => {
    const value = raw.trim();
    if (!value) return;
    setError(null);
    send({ type: 'launch', packageName: value });
  };

  const submitText = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const value = textValue;
    if (!value) return;
    send({ type: 'text', text: value });
    setTextValue('');
    setPopover(null);
  };

  const submitApp = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    launchPackage(packageName);
    setPackageName('');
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
        <ui.StatusDot tone={linkDown ? 'warning' : live ? 'success' : 'idle'} pulse={live && !linkDown} />
        {target === 'main' && mainTransport === 'accessibility' ? (
          <span className="rounded bg-hover px-1.5 py-px text-[10px] leading-4 text-fg-3">{m.badgeAccessibility}</span>
        ) : target === 'virtual' && status?.displayId != null ? (
          <span className="rounded bg-hover px-1.5 py-px font-mono text-[10px] leading-4 text-fg-3">#{status.displayId}</span>
        ) : null}
        {live && !linkDown && latency && (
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
              <ui.Spinner className="size-5 text-fg-4" />
            ) : showCanvas ? (
              <>
                <canvas
                  ref={canvasRef}
                  tabIndex={0}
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
                {!frameReady && <ui.Spinner className="absolute size-5 text-fg-4" />}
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
                <form className="flex w-full items-center gap-1" onSubmit={(event) => { event.preventDefault(); launchPackage(packageName); setPackageName(''); }}>
                  <ui.Input
                    value={packageName}
                    onChange={(event) => setPackageName(event.target.value)}
                    placeholder={m.appPlaceholder}
                    spellCheck={false}
                    autoComplete="off"
                    autoCapitalize="off"
                    className="h-8 min-w-0 flex-1 text-xs"
                    aria-label={m.appPlaceholder}
                  />
                  <IconButton label={m.launch} type="submit">
                    <IconLaunch />
                  </IconButton>
                </form>
                <button
                  type="button"
                  onClick={() => launchPackage('com.android.settings')}
                  className="rounded-md border border-line px-2 py-0.5 text-[11px] text-fg-2 transition-colors hover:bg-hover hover:text-fg"
                >
                  {m.settingsChip}
                </button>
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
            <form className="flex shrink-0 flex-wrap items-center gap-1.5 border-t border-line bg-bg px-2.5 py-1.5" onSubmit={submitApp}>
              <ui.Input
                autoFocus
                value={packageName}
                onChange={(event) => setPackageName(event.target.value)}
                placeholder={m.appPlaceholder}
                spellCheck={false}
                autoComplete="off"
                autoCapitalize="off"
                className="h-8 min-w-0 flex-1 text-xs"
                aria-label={m.appPlaceholder}
                onKeyDown={(event) => { if (event.key === 'Escape') setPopover(null); }}
              />
              <IconButton type="submit" label={m.launch}><IconLaunch /></IconButton>
              <button
                type="button"
                onClick={() => { launchPackage('com.android.settings'); setPopover(null); }}
                className="rounded-md border border-line px-2 py-1 text-[11px] text-fg-2 transition-colors hover:bg-hover hover:text-fg"
              >
                {m.settingsChip}
              </button>
            </form>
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
