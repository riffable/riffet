import { SESSION_RUNTIME_POOL } from '@contracts';
import { openEventSource, openWebSocket, withClientFeatures, request, streamSocketUrl } from '@/lib/api';
import { registerCache } from '@/lib/cache-registry';
import { onTranscriptsCleared } from '@/lib/transcript-store';
import { CACHE_SESSIONS, idbBackend, SyncCache } from './cache';
import { SessionRuntimePool } from './pool';
import { FRAME_TYPES, type StreamListener, type SyncTransport } from './protocol';
import type { Visibility } from './session';

function eventStream(url: string, listener: StreamListener): { close(): void } {
  const source = openEventSource(url);
  source.onopen = () => listener.open();
  for (const type of FRAME_TYPES) {
    source.addEventListener(type, (event) => {
      // The server's `error` frame shares its name with the stream's own error event; only the frame has data.
      if (event instanceof MessageEvent && typeof event.data === 'string') listener.frame(type, event.data, event.lastEventId || undefined);
      else if (type === 'error') listener.error(source.readyState === EventSource.CLOSED);
    });
  }
  return { close: () => source.close() };
}

/** WebSocket keeps timeline traffic out of the browser's HTTP connection pool. */
export const browserTransport: SyncTransport = {
  stream(path, listener) {
    const url = withClientFeatures(path);
    const wsUrl = streamSocketUrl(url, 'sync-v3-ws');
    if (!wsUrl) return eventStream(url, listener);
    let socket: WebSocket;
    try { socket = openWebSocket(wsUrl); }
    catch { return eventStream(url, listener); }
    let opened = false;
    let fallback: ReturnType<typeof eventStream> | undefined;
    socket.onmessage = (event) => {
      if (typeof event.data !== 'string') return;
      let message: { frame?: { type?: unknown }; id?: unknown } | null;
      try { message = JSON.parse(event.data); } catch { return; }
      const frame = message?.frame;
      if (!frame || typeof frame.type !== 'string') return;
      if (!opened) {
        // The entry server can upgrade a relayed connection before the peer has answered.
        if (frame.type !== 'hello' && frame.type !== 'ping') return;
        opened = true;
        listener.open();
      }
      listener.frame(frame.type, frame, typeof message?.id === 'string' ? message.id : undefined);
    };
    socket.onclose = ({ code }) => {
      if (!opened && code !== 1008) fallback = eventStream(url, listener);
      else listener.error(true);
    };
    return { close() { socket.onmessage = socket.onclose = null; socket.close(); fallback?.close(); } };
  },
  get: (path, signal) => request(path, signal ? { signal } : {}),
};

export const documentVisibility: Visibility = {
  hidden: () => document.visibilityState === 'hidden',
  subscribe(listener) {
    // A phone that froze the page may restore it without a visibility change, and a network that
    // came back says nothing to a stream that died with it; `pageshow` and `online` cover those.
    document.addEventListener('visibilitychange', listener);
    window.addEventListener('pageshow', listener);
    window.addEventListener('online', listener);
    return () => {
      document.removeEventListener('visibilitychange', listener);
      window.removeEventListener('pageshow', listener);
      window.removeEventListener('online', listener);
    };
  },
};

let cache: SyncCache | undefined;
let pool: SessionRuntimePool | undefined;

/** The page's one cache, emptied with the stored transcripts when the browser signs out. */
export function browserCache(): SyncCache {
  if (!cache) {
    const created = new SyncCache(typeof indexedDB === 'undefined' ? undefined : idbBackend());
    onTranscriptsCleared(() => { void created.clear(); });
    registerCache('sync-lanes', { size: () => created.memorySize, limit: CACHE_SESSIONS, clear: () => created.trimMemory() });
    cache = created;
  }
  return cache;
}

/** The page's one hot session runtime pool, kept warm across switches and cleared on sign-out or deletion. */
export function browserRuntimePool(): SessionRuntimePool {
  if (!pool) {
    const syncCache = browserCache();
    const created = new SessionRuntimePool({
      transport: browserTransport,
      cache: syncCache,
      visibility: documentVisibility,
    });
    syncCache.onForget((sessionId) => created.drop(sessionId));
    syncCache.onClear(() => created.clear());
    onTranscriptsCleared(() => { created.clear(); });
    registerCache('session-runtimes', {
      size: () => created.size,
      weight: () => created.totalBytes,
      limit: SESSION_RUNTIME_POOL.maxEntries,
      maxWeight: SESSION_RUNTIME_POOL.maxBytes,
      clear: () => created.trimInactive(),
      trim: () => created.trimInactive(),
    });
    pool = created;
  }
  return pool;
}
