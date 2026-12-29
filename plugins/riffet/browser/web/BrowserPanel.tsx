import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { PLUGIN_CHANNEL_ROUTE } from '@contracts';
import { Icon, useMessages, usePluginHost, type ViewProps } from '@riffet/plugin-web';
import { BROWSER_LIVE_CHANNEL, BROWSER_PLUGIN_ID, type BrowserLibrary, type BrowserLiveClientMessage, type BrowserLiveServerMessage, type BrowserLiveState, type BrowserModifiers, type BrowserSite, type BrowserTargets } from '../protocol';
import { BrowserTabsMenu, type BrowserToolbarSize } from './BrowserTabBar';
import { BrowserAddress } from './BrowserAddress';
import { BrowserStart } from './BrowserStart';
import { catalogs } from './messages';

/*
 * The conversation's browser, live (docs/BROWSER.md §5): JPEG frames of the active tab drawn on a canvas, and the
 * user's pointer, wheel, keys and text sent back over the plugin's channel. The user and the agent share the page:
 * input goes through whatever the agent is doing.
 */

const MOVE_INTERVAL_MS = 16;
/** Keys the page gets as key events; printable text goes as `text`, so IME and keyboard layouts are the OS's. */
const NAMED_KEYS = new Set(['Enter', 'Backspace', 'Tab', 'Escape', 'Delete', 'Home', 'End', 'PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Insert', ...Array.from({ length: 12 }, (_, index) => `F${index + 1}`)]);

function socketUrl(sessionId: string): string {
  const url = new URL(PLUGIN_CHANNEL_ROUTE(BROWSER_PLUGIN_ID, BROWSER_LIVE_CHANNEL), window.location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('sessionId', sessionId);
  return url.toString();
}

const modifiersOf = (event: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): BrowserModifiers | undefined => {
  const value: BrowserModifiers = { ...(event.altKey ? { alt: true } : {}), ...(event.ctrlKey ? { ctrl: true } : {}), ...(event.metaKey ? { meta: true } : {}), ...(event.shiftKey ? { shift: true } : {}) };
  return Object.keys(value).length ? value : undefined;
};

export default function BrowserPanel({ context }: ViewProps) {
  if (!context.sessionId) return null;
  return <LiveBrowser key={context.sessionId} sessionId={context.sessionId} visible={context.visible} signal={context.signal} />;
}

function LiveBrowser({ sessionId, visible, signal }: { sessionId: string; visible: boolean; signal: AbortSignal }) {
  const m = useMessages(catalogs);
  const { ui, navigation, request } = usePluginHost();
  const channelUrl = request.channelUrl?.(BROWSER_LIVE_CHANNEL, sessionId) ?? socketUrl(sessionId);
  const [targets, setTargets] = useState<BrowserTargets>();
  const [state, setState] = useState<BrowserLiveState>();
  const [failure, setFailure] = useState<Extract<BrowserLiveServerMessage, { type: 'error' }>>();
  const error = failure?.code === 'LINK_FAILED' ? m.unavailable : failure?.code === 'BROWSER_BUSY' ? m.busy
    : failure?.code === 'BROWSER_INVALID_BOOKMARK' ? m.invalidBookmark
    : failure?.code === 'BROWSER_BOOKMARK_LIMIT' ? m.bookmarkLimit : failure?.message;
  const [library, setLibrary] = useState<BrowserLibrary>();
  const [mode, setMode] = useState<'start' | 'history' | 'closed'>('start');
  const socket = useRef<WebSocket | undefined>(undefined);
  const canvas = useRef<HTMLCanvasElement>(null);
  const keys = useRef<HTMLTextAreaElement>(null);
  const lastMove = useRef(0);
  const decoding = useRef(false);
  const queued = useRef<ArrayBuffer | undefined>(undefined);

  // The tab popover is portalled outside the panel. Give it only the actions that don't fit beside the address.
  const root = useRef<HTMLDivElement>(null);
  const [toolbar, setToolbar] = useState<BrowserToolbarSize>('full');
  useEffect(() => {
    const element = root.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      const width = entry?.contentRect.width;
      if (width) setToolbar(width < 355 ? 'minimal' : width < 501 ? 'compact' : 'full');
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const send = useCallback((message: BrowserLiveClientMessage) => {
    if (message.type === 'select' || message.type === 'newTab' || message.type === 'navigate' || message.type === 'restore') setMode('start');
    if (socket.current?.readyState === WebSocket.OPEN) socket.current.send(JSON.stringify(message));
  }, []);

  /** Draws the newest frame; frames that arrive while one decodes replace each other. */
  const draw = useCallback((data: ArrayBuffer) => {
    if (decoding.current) { queued.current = data; return; }
    decoding.current = true;
    void createImageBitmap(new Blob([data], { type: 'image/jpeg' })).then((bitmap) => {
      const element = canvas.current;
      if (element) {
        if (element.width !== bitmap.width || element.height !== bitmap.height) { element.width = bitmap.width; element.height = bitmap.height; }
        element.getContext('2d')?.drawImage(bitmap, 0, 0);
      }
      bitmap.close();
    }).catch(() => undefined).finally(() => {
      decoding.current = false;
      const next = queued.current;
      queued.current = undefined;
      if (next) draw(next);
    });
  }, []);

  useEffect(() => {
    if (!visible) return;
    let closed = false;
    let retry: number | undefined;
    let delay = 1000;
    const connect = () => {
      const ws = new WebSocket(channelUrl);
      ws.binaryType = 'arraybuffer';
      socket.current = ws;
      ws.onopen = () => { delay = 1000; };
      ws.onmessage = (event) => {
        if (closed || ws !== socket.current) return;
        if (typeof event.data !== 'string') { draw(event.data as ArrayBuffer); return; }
        let message: BrowserLiveServerMessage;
        try { message = JSON.parse(event.data) as BrowserLiveServerMessage; } catch { return; }
        if (message.type === 'targets') setTargets(message);
        else if (message.type === 'state') { setState(message); setFailure(undefined); }
        else if (message.type === 'library') { setLibrary(message); setFailure(undefined); }
        else if (message.type === 'visit') {
          const { visit, limit } = message;
          setLibrary(previous => previous && {
            ...previous, history: [visit, ...previous.history.filter(item => item.url !== visit.url)].slice(0, limit),
          });
        } else if (message.type === 'icons') {
          const updates = new Map(message.icons.map(({ url, icon }) => [url, icon]));
          const apply = <T extends BrowserSite>(items: T[]): T[] => {
            if (!items.some(site => updates.has(site.url))) return items;
            return items.map(site => {
              const icon = updates.get(site.url);
              return icon && icon !== site.icon ? { ...site, icon } : site;
            });
          };
          setLibrary(previous => previous && {
            ...previous,
            bookmarks: apply(previous.bookmarks),
            history: apply(previous.history),
            closed: apply(previous.closed),
          });
        } else if (message.type === 'error') setFailure(message);
      };
      ws.onclose = (event) => {
        if (socket.current === ws) { socket.current = undefined; setLibrary(undefined); }
        if (event.code === 4000 && !closed) {
          queued.current = undefined;
          setState(undefined);
          setMode('start');
          connect();
          return;
        }
        // 4404 (no such conversation) and 4503 (plugin off) do not get better by retrying soon.
        if (closed || event.code === 4404) return;
        retry = window.setTimeout(connect, event.code === 4503 ? 10_000 : delay);
        delay = Math.min(delay * 2, 10_000);
      };
    };
    connect();
    const stop = () => { closed = true; window.clearTimeout(retry); socket.current?.close(); socket.current = undefined; setLibrary(undefined); };
    signal.addEventListener('abort', stop, { once: true });
    return () => { signal.removeEventListener('abort', stop); stop(); };
  }, [channelUrl, visible, signal, draw]);

  const active = state?.tabs.find((tab) => tab.active);
  // Keep the canvas under the start page and history. The first frame can arrive before
  // the active tab's URL when switching tabs, and a static page may not send another.
  const shared = !active?.isolated && !state?.pending ? library : undefined;
  const icons = useMemo(() => {
    const index = new Map<string, BrowserSite>();
    if (shared) {
      for (const site of shared.bookmarks) if (site.icon) index.set(site.url, site);
      for (const visit of shared.history) if (visit.icon) index.set(visit.url, visit);
    }
    return index;
  }, [shared]);
  const overlay = Boolean(shared && mode !== 'start');
  useEffect(() => { setMode('start'); }, [active?.id, active?.url, state?.pending?.id, visible]);
  const start = !active || (!active.isolated && active.url === 'about:blank');

  /** Viewport CSS pixels of a pointer on the canvas. */
  const point = (event: { clientX: number; clientY: number }) => {
    const element = canvas.current;
    const viewport = state?.viewport;
    if (!element || !viewport) return undefined;
    const rect = element.getBoundingClientRect();
    if (!rect.width || !rect.height) return undefined;
    return { x: Math.round(((event.clientX - rect.left) / rect.width) * viewport.width), y: Math.round(((event.clientY - rect.top) / rect.height) * viewport.height) };
  };
  const buttonOf = (button: number) => (button === 2 ? 'right' : button === 1 ? 'middle' : 'left');

  const onPointerDown = (event: PointerEvent<HTMLCanvasElement>) => {
    const at = point(event);
    if (!at) return;
    event.preventDefault();
    keys.current?.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    send({ type: 'mouse', action: 'down', ...at, button: buttonOf(event.button), clickCount: Math.min(Math.max(event.detail, 1), 3), ...(modifiersOf(event) ? { modifiers: modifiersOf(event)! } : {}) });
  };
  const onPointerUp = (event: PointerEvent<HTMLCanvasElement>) => {
    const at = point(event);
    if (at) send({ type: 'mouse', action: 'up', ...at, button: buttonOf(event.button), clickCount: Math.min(Math.max(event.detail, 1), 3) });
  };
  const onPointerMove = (event: PointerEvent<HTMLCanvasElement>) => {
    const now = performance.now();
    if (now - lastMove.current < MOVE_INTERVAL_MS) return;
    lastMove.current = now;
    const at = point(event);
    if (at) send({ type: 'mouse', action: 'move', ...at });
  };

  // React's wheel listener is passive; the panel must not scroll while the page does.
  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      const at = point(event);
      if (!at) return;
      event.preventDefault();
      const scale = event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? 800 : 1;
      send({ type: 'wheel', ...at, deltaX: event.deltaX * scale, deltaY: event.deltaY * scale });
    };
    element.addEventListener('wheel', onWheel, { passive: false });
    return () => element.removeEventListener('wheel', onWheel);
  });

  const onKey = (action: 'down' | 'up') => (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.key === 'Process' || event.key === 'Dead') return;
    const shortcut = event.ctrlKey || event.metaKey;
    // A paste is read from the clipboard event, so the system shortcut is left alone.
    if (shortcut && event.key.toLowerCase() === 'v') return;
    if (!NAMED_KEYS.has(event.key) && !(shortcut && event.key.length === 1)) return;
    event.preventDefault();
    send({ type: 'key', action, key: event.key, code: event.code, ...(modifiersOf(event) ? { modifiers: modifiersOf(event)! } : {}) });
  };
  const flushText = (target: HTMLTextAreaElement) => {
    if (target.value) send({ type: 'text', text: target.value });
    target.value = '';
  };

  const pending = state?.pending;
  const tabs = state?.tabs ?? [];
  const Icon = ui.icon;
  const BackIcon = Icon('chevron-right');
  const ReloadIcon = Icon('refresh-cw');
  const GlobeIcon = Icon('globe');
  const CloseIcon = Icon('x');
  const HistoryIcon = Icon('history');
  const AlertIcon = Icon('circle-alert');
  const running = tabs.length > 0;

  return (
    <div ref={root} className="@container/browser flex h-full min-h-0 flex-col">
      {error && (
        <div role="alert" className="flex shrink-0 items-center gap-2 border-b border-line bg-danger-soft px-3 py-1.5 text-xs">
          <AlertIcon className="size-3.5 shrink-0 text-danger" />
          <span className="min-w-0 flex-1 break-words text-fg">{error}</span>
          <button type="button" aria-label={m.close} onClick={() => setFailure(undefined)}
            className="grid size-4 shrink-0 place-items-center rounded-piece text-fg-3 hover:bg-active hover:text-fg">
            <CloseIcon className="size-3" />
          </button>
        </div>
      )}
      <div className="relative flex h-11 shrink-0 items-center gap-0.5 edge-b px-2 no-hover:h-12">
        <ui.Tip label={m.back}>
          <ui.Button variant="ghost" size="icon-sm" aria-label={m.back} disabled={!running && !overlay}
            onClick={() => overlay ? setMode('start') : send({ type: 'back' })}>
            <BackIcon className="size-4 rotate-180" />
          </ui.Button>
        </ui.Tip>
        {toolbar !== 'minimal' && (
          <ui.Tip label={m.forward}>
            <ui.Button variant="ghost" size="icon-sm" aria-label={m.forward}
              disabled={!running || overlay} onClick={() => send({ type: 'forward' })}>
              <BackIcon className="size-4" />
            </ui.Button>
          </ui.Tip>
        )}
        {toolbar === 'full' && (
          <ui.Tip label={m.reload}>
            <ui.Button variant="ghost" size="icon-sm" aria-label={m.reload}
              disabled={start || overlay} onClick={() => send({ type: 'reload' })}>
              <ReloadIcon className="size-4" />
            </ui.Button>
          </ui.Tip>
        )}
        <BrowserAddress key={active?.id} active={active} tabs={tabs} icons={icons} installed={!!state?.installed} library={shared} send={send} />
        {shared && (
          <ui.Tip label={m.history}>
            <ui.Button variant="quiet" size="icon-sm" aria-label={m.history} aria-pressed={overlay}
              className="aria-pressed:bg-active aria-pressed:text-fg" onClick={() => setMode(overlay ? 'start' : 'history')}>
              <HistoryIcon className="size-4" />
            </ui.Button>
          </ui.Tip>
        )}
        {targets && (targets.options.length > 0 || targets.selected) && <BrowserMachine targets={targets} disabled={!!pending} send={send} />}
        {state?.installed && (
          <BrowserTabsMenu canTakeOver={!pending} toolbar={toolbar} tabs={tabs} icons={icons} send={send} overlay={overlay} onClosed={shared ? () => setMode('closed') : undefined} />
        )}
      </div>
      {pending && (
        <div className="flex shrink-0 items-start gap-2 border-b border-line bg-warning-soft px-3 py-2 text-xs">
          <span className="max-h-24 min-w-0 flex-1 overflow-y-auto break-words leading-5 text-fg">
            {pending.kind === 'confirm' ? `${m.category[pending.category]} · ${pending.target}` : pending.reason || m.paused}
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            {pending.kind === 'confirm' ? (
              <>
                <ui.Button variant="ghost" size="xs" onClick={() => send({ type: 'answer', id: pending.id, allow: false })}>{m.deny}</ui.Button>
                <ui.Button variant="primary" size="xs" onClick={() => send({ type: 'answer', id: pending.id, allow: true })}>{m.allow}</ui.Button>
              </>
            ) : <ui.Button variant="primary" size="xs" onClick={() => send({ type: 'done', id: pending.id })}>{m.done}</ui.Button>}
          </div>
        </div>
      )}
      <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-subtle">
        {state && !state.installed ? <div className="flex flex-col items-center gap-3 px-6 text-center text-sm text-fg-3">
            {failure?.code !== 'LINK_FAILED' && m.notInstalled}
            {!targets?.selected && navigation.openPluginPage && <ui.Button variant="secondary" size="xs" onClick={() => navigation.openPluginPage?.()}>{m.openSettings}</ui.Button>}
          </div>
          : !running ? <GlobeIcon className="size-8 text-fg-4" />
            : (
              <canvas
                ref={canvas}
                tabIndex={-1}
                className={`block max-h-full max-w-full touch-none select-none cursor-default`}
                style={state ? { aspectRatio: `${state.viewport.width} / ${state.viewport.height}` } : undefined}
                onPointerDown={onPointerDown}
                onPointerUp={onPointerUp}
                onPointerMove={onPointerMove}
                onContextMenu={(event) => event.preventDefault()}
              />
            )}
        {state?.installed && shared && (start || overlay) && (
          <div className="absolute inset-0 flex bg-bg">
            <BrowserStart key={active?.id} library={shared} send={send} mode={mode} setMode={setMode} />
          </div>
        )}
        <textarea
          ref={keys}
          aria-hidden
          tabIndex={-1}
          className="pointer-events-none absolute left-0 top-0 size-px opacity-0"
          onKeyDown={onKey('down')}
          onKeyUp={onKey('up')}
          onInput={(event) => { if (!(event.nativeEvent as InputEvent).isComposing) flushText(event.currentTarget); }}
          onCompositionEnd={(event) => flushText(event.currentTarget)}
          onPaste={(event) => { event.preventDefault(); const text = event.clipboardData.getData('text/plain'); if (text) send({ type: 'text', text }); }}
        />
      </div>
    </div>
  );
}

function BrowserMachine({ targets, disabled, send }: {
  targets: BrowserTargets; disabled: boolean; send: (message: BrowserLiveClientMessage) => void;
}) {
  const { ui } = usePluginHost();
  const m = useMessages(catalogs);
  const [open, setOpen] = useState(false);
  if (!ui.Popover) return null;
  const options = [{ id: '', name: m.owner }, ...targets.options];
  const selected = options.find(option => option.id === targets.selected);
  return (
    <ui.Popover open={open} onOpenChange={setOpen} align="end" side="bottom" tip={selected?.name ?? m.machine} className="w-60 p-1"
      trigger={<ui.Button variant="quiet" size="icon-sm" disabled={disabled} aria-label={m.machine} aria-description={selected?.name}
        aria-pressed={!!targets.selected} className="aria-pressed:bg-active"><Icon name="server" /></ui.Button>}>
      {options.map(({ id, name }) => (
        <ui.Button key={id} variant="ghost" aria-pressed={targets.selected === id}
          className="h-8 w-full justify-start gap-2 rounded-menu-item px-2 text-sm font-normal touch-target:min-h-11"
          onClick={() => { setOpen(false); send({ type: 'target', id }); }}>
          <span className="truncate">{name}</span>{id === targets.selected && <Icon name="check" />}
        </ui.Button>
      ))}
    </ui.Popover>
  );
}
