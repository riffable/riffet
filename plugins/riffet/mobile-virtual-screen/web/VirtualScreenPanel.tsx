import { useCallback, useEffect, useRef, useState, type FormEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { PLUGIN_CHANNEL_ROUTE } from '@riffet/contracts';
import { useMessages, usePluginHost, type ViewProps } from '@riffet/plugin-web';
import { CHANNEL_NAME, PLUGIN_ID, type ClientMessage, type FrameMessage, type ServerMessage, type StatusMessage } from '../protocol.js';
import { catalogs } from './messages';

/*
 * The session's background virtual display, live: JPEG frames from the `live` channel fill a portrait frame,
 * and pointer gestures map straight onto the daemon's normalized 0..999 grid — a press is a tap, a press-drag
 * is one drag with the sampled path. The top bar sends Back / Home / Stop key and lifecycle messages.
 */

const TAP_SLOP = 8; // normalized units below which a press counts as a tap
const MIN_POINT_DISTANCE = 4;
const MAX_GESTURE_MS = 10_000;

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

function socketUrl(sessionId: string): string {
  const url = new URL(PLUGIN_CHANNEL_ROUTE(PLUGIN_ID, CHANNEL_NAME), window.location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('sessionId', sessionId);
  return url.toString();
}

const clampCoord = (value: number): number => Math.min(999, Math.max(0, Math.round(value)));

export default function VirtualScreenPanel({ context }: ViewProps) {
  if (!context.sessionId) return null;
  return <LiveScreen key={context.sessionId} sessionId={context.sessionId} visible={context.visible} signal={context.signal} />;
}

function LiveScreen({ sessionId, visible, signal }: { sessionId: string; visible: boolean; signal: AbortSignal }) {
  const m = useMessages(catalogs);
  const { ui } = usePluginHost();
  const [status, setStatus] = useState<StatusMessage | null>(null);
  const [frame, setFrame] = useState<FrameMessage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [linkDown, setLinkDown] = useState(false);
  const [packageName, setPackageName] = useState('');
  const socket = useRef<WebSocket | undefined>(undefined);
  const gesture = useRef<Gesture | null>(null);

  const send = useCallback((message: ClientMessage) => {
    const ws = socket.current;
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
  }, []);

  useEffect(() => {
    if (!visible) return;
    let closed = false;
    let retry: number | undefined;
    let delay = 1000;
    const connect = () => {
      const ws = new WebSocket(socketUrl(sessionId));
      socket.current = ws;
      ws.onopen = () => { delay = 1000; setLinkDown(false); };
      ws.onmessage = (event) => {
        if (typeof event.data !== 'string') return;
        let message: ServerMessage;
        try { message = JSON.parse(event.data) as ServerMessage; } catch { return; }
        if (message.type === 'status') {
          setStatus(message);
          if (!message.running) setFrame(null);
        } else if (message.type === 'frame') {
          setFrame(message);
          setError(null);
        } else if (message.type === 'error') {
          setError(message.message || message.code);
        }
      };
      ws.onclose = (event) => {
        if (socket.current === ws) socket.current = undefined;
        setLinkDown(true);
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
  }, [sessionId, visible, signal]);

  const toNorm = (element: HTMLElement, clientX: number, clientY: number): NormPoint | null => {
    const rect = element.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    return {
      x: clampCoord(((clientX - rect.left) / rect.width) * 999),
      y: clampCoord(((clientY - rect.top) / rect.height) * 999),
    };
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLImageElement>) => {
    if (event.button !== 0) return;
    const point = toNorm(event.currentTarget, event.clientX, event.clientY);
    if (!point) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    gesture.current = { pointerId: event.pointerId, start: point, last: point, points: [point], startedAt: performance.now(), moved: false };
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLImageElement>) => {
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

  const finishGesture = (event: ReactPointerEvent<HTMLImageElement>, cancelled: boolean) => {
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
    // Daemon & protocol cap drag paths at 64 points; downsample evenly while preserving endpoints.
    const maxPts = 48;
    const points = rawPoints.length <= maxPts ? rawPoints : Array.from({ length: maxPts }, (_, i) =>
      rawPoints[Math.round((i * (rawPoints.length - 1)) / (maxPts - 1))]!,
    );
    const durationMs = Math.max(1, Math.min(MAX_GESTURE_MS, Math.round(performance.now() - current.startedAt)));
    send({ type: 'drag', points, durationMs });
  };

  const launch = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const value = packageName.trim();
    if (!value) return;
    setError(null);
    send({ type: 'launch', packageName: value });
  };

  const running = status?.running === true;
  const adbLabel = status ? m.adb[status.adbState] : '';
  const adbTone = status?.adbState === 'ready' ? 'success' : status?.adbState === 'unauthorized' ? 'warning' : 'danger';
  const adbDetail = status?.adbState === 'ready' && !status.dexReady ? ` · ${m.dexMissing}` : '';
  const notice = error ?? (linkDown ? m.connectError : null);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-1 border-b border-line px-2 py-1.5">
        <ui.StatusDot tone={running ? 'success' : 'idle'} pulse={running} />
        <span className="min-w-0 flex-1 truncate text-xs text-fg-3">
          {running ? (status?.displayId != null ? `${m.display} ${status.displayId}` : m.running) : m.stopped}
        </span>
        <ui.Button variant="ghost" size="xs" disabled={!running} onClick={() => send({ type: 'key', keyCode: 4 })}>{m.back}</ui.Button>
        <ui.Button variant="ghost" size="xs" disabled={!running} onClick={() => send({ type: 'key', keyCode: 3 })}>{m.home}</ui.Button>
        <ui.Button variant="ghost" size="xs" disabled={!running} onClick={() => send({ type: 'stop' })}>{m.stop}</ui.Button>
      </div>

      <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-subtle p-2">
        {!status ? (
          <ui.Spinner className="size-5 text-fg-4" />
        ) : running && frame ? (
          <img
            src={`data:image/jpeg;base64,${frame.jpegBase64}`}
            alt=""
            draggable={false}
            className="block max-h-full max-w-full touch-none select-none rounded-md"
            style={{ aspectRatio: `${frame.width} / ${frame.height}` }}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={(event) => finishGesture(event, false)}
            onPointerCancel={(event) => finishGesture(event, true)}
            onContextMenu={(event) => event.preventDefault()}
            onDragStart={(event) => event.preventDefault()}
          />
        ) : running ? (
          <ui.Spinner className="size-5 text-fg-4" />
        ) : (
          <div className="flex w-full max-w-[240px] flex-col items-center gap-3 px-1">
            <form className="w-full" onSubmit={launch}>
              <ui.Input
                value={packageName}
                onChange={(event) => setPackageName(event.target.value)}
                placeholder={m.launchPlaceholder}
                spellCheck={false}
                autoComplete="off"
                autoCapitalize="off"
                className="h-8 w-full text-xs"
                aria-label={m.launchPlaceholder}
              />
            </form>
            <div className="flex items-center gap-1.5 text-[11px] text-fg-3">
              <ui.StatusDot tone={adbTone} />
              <span>{adbLabel}{adbDetail}</span>
            </div>
          </div>
        )}
      </div>

      {notice && (
        <div className={`shrink-0 truncate border-t border-line px-3 py-1 text-[11px] ${error ? 'text-danger' : 'text-fg-3'}`} title={notice}>
          {notice}
        </div>
      )}
    </div>
  );
}
