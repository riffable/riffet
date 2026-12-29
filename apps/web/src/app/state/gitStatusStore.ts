import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { SYNC_BUDGET, type GitStatus } from '@contracts';
import { api, gitStatusStreamUrl, HttpError, openEventSource, openWebSocket, streamSocketUrl } from '@/lib/api';
import { registerCache } from '@/lib/cache-registry';
import { createStore, useStore } from '@/lib/store';
import { errorMessage, reconnectDelay } from '@/lib/utils';

/** A project's last answer: its status, or why there is none (`code` NOT_A_GIT_REPOSITORY, say). */
export interface GitStatusEntry { status?: GitStatus; error?: string; code?: string }

/**
 * `git status` per project, shared by the header's change count and the changes panel: both show
 * the same answer, and one read serves both.
 */
const store = createStore({ entries: new Map<string, GitStatusEntry>() });
const KEPT_STATUSES = 32;
/** One connection per watched project, shared by the header and panel. */
const streams = new Map<string, { watchers: number; close: () => void; idleTimer?: number }>();
// perf-rules: allow one ordinary and one fresh request per project, removed when they settle
const reads = new Map<string, { projectId: string; promise: Promise<void>; next?: Promise<void>; superseded: boolean }>();
registerCache('git-status-reads', { size: () => reads.size, clear: () => {} });

function supersedeReads(projectId: string): void {
  for (const kind of [false, true]) {
    const read = reads.get(`${projectId}:${kind}`);
    if (read) read.superseded = true;
  }
}

function trim(entries: Map<string, GitStatusEntry>, limit: number): void {
  for (const id of entries.keys()) {
    if (entries.size <= limit) break;
    if (!streams.has(id)) entries.delete(id);
  }
}

function put(projectId: string, entry: GitStatusEntry): void {
  const entries = new Map(store.get().entries);
  entries.delete(projectId);
  entries.set(projectId, entry);
  trim(entries, KEPT_STATUSES);
  store.set({ entries });
}

function trimUnused(limit: number): void {
  const current = store.get().entries;
  if (current.size <= limit) return;
  const entries = new Map(current);
  trim(entries, limit);
  if (entries.size !== current.size) store.set({ entries });
}

function clearUnused(): void {
  for (const read of reads.values()) if (!streams.has(read.projectId)) read.superseded = true;
  trimUnused(0);
}

registerCache('git-status', { size: () => store.get().entries.size, limit: KEPT_STATUSES, clear: clearUnused, trim: () => trimUnused(0) });

/**
 * Ordinary and forced server reads are shared separately. A second refresh after a write waits for a new read;
 * other callers asking during the same pending read share that follow-up too.
 */
export function refreshGitStatus(projectId: string, fresh = false): Promise<void> {
  const key = `${projectId}:${fresh}`;
  const existing = reads.get(key);
  if (existing) return fresh
    ? (existing.next ??= existing.promise.then(() => refreshGitStatus(projectId, true)))
    : existing.promise;

  const read = { projectId, superseded: false, promise: api.gitStatus(projectId, fresh).then(
    (status) => { if (!read.superseded) put(projectId, { status }); },
    (error) => {
      if (!read.superseded) put(projectId, { error: errorMessage(error, i18n._(msg`Couldn't read Git status`)), ...(error instanceof HttpError && error.code ? { code: error.code } : {}) });
    },
  ).finally(() => { reads.delete(key); }) };
  reads.set(key, read);
  return read.promise;
}

/**
 * Follows [projectId]'s status as the server pushes it: once now, then whenever the working tree or
 * the index changes. Where the stream cannot be held (an older server, a proxy that drops it) the
 * status is read on focus and when the page comes back into view instead.
 */
function openStream(projectId: string): () => void {
  let disconnect: (() => void) | undefined;
  let retryTimer: number | undefined;
  let retries = 0;
  let live = false;
  let closed = false;
  let useSse = false;

  const drop = () => {
    const stop = disconnect;
    disconnect = undefined;
    live = false;
    stop?.();
  };
  const receive = (status: GitStatus) => {
    live = true;
    retries = 0;
    supersedeReads(projectId);
    put(projectId, { status });
  };
  const unavailable = () => {
    drop();
    // The ordinary read carries the reason and the stream has nothing more to send.
    const pending = reads.get(`${projectId}:false`);
    supersedeReads(projectId);
    if (pending) void pending.promise.then(() => { if (!closed) void refreshGitStatus(projectId); });
    else void refreshGitStatus(projectId);
  };
  const retry = () => {
    drop();
    if (retryTimer !== undefined) return;
    void refreshGitStatus(projectId);
    retryTimer = window.setTimeout(connect, reconnectDelay(++retries));
  };
  const openSse = (url: string) => {
    const source = openEventSource(url);
    const stop = () => source.close();
    disconnect = stop;
    source.addEventListener('status', (event) => {
      if (disconnect !== stop) return;
      try { receive(JSON.parse((event as MessageEvent<string>).data) as GitStatus); }
      catch { /* A frame cut short; the next one replaces it. */ }
    });
    source.addEventListener('unavailable', () => { if (disconnect === stop) unavailable(); });
    source.onerror = () => {
      if (disconnect !== stop) return;
      live = false;
      if (source.readyState === EventSource.CLOSED) retry();
    };
  };
  const connect = () => {
    retryTimer = undefined;
    if (closed) return;
    const url = gitStatusStreamUrl(projectId);
    const socketUrl = useSse ? undefined : streamSocketUrl(url, 'git-status-ws');
    if (!socketUrl) { openSse(url); return; }

    let socket: WebSocket;
    try { socket = openWebSocket(socketUrl); }
    catch { useSse = true; openSse(url); return; }
    const onClose = () => {
      if (disconnect !== stop) return;
      // A relay can accept the upgrade before the peer does. Its first status confirms the subscription.
      if (live) { retry(); return; }
      useSse = true;
      drop();
      connect();
    };
    const handshake = window.setTimeout(onClose, SYNC_BUDGET.pingMs);
    const stop = () => { window.clearTimeout(handshake); socket.close(); };
    disconnect = stop;
    socket.onopen = () => window.clearTimeout(handshake);
    socket.onclose = onClose;
    socket.onmessage = ({ data }) => {
      if (disconnect !== stop || typeof data !== 'string') return;
      let frame: { event?: string; data?: GitStatus } | undefined;
      try { frame = JSON.parse(data); } catch { return; }
      if (frame?.event === 'status' && frame.data) receive(frame.data);
      if (frame?.event === 'unavailable') unavailable();
    };
  };
  connect();
  const refresh = () => { if (!live && document.visibilityState === 'visible') void refreshGitStatus(projectId); };
  window.addEventListener('focus', refresh);
  document.addEventListener('visibilitychange', refresh);
  return () => {
    closed = true;
    drop();
    if (retryTimer !== undefined) window.clearTimeout(retryTimer);
    window.removeEventListener('focus', refresh);
    document.removeEventListener('visibilitychange', refresh);
  };
}

/**
 * Keeps [projectId]'s status current for as long as something on the page shows it. Returns the
 * teardown. `fresh` also asks for a read now (a turn just ended).
 */
export function watchGitStatus(projectId: string, fresh = false): () => void {
  let stream = streams.get(projectId);
  if (!stream) { stream = { watchers: 0, close: openStream(projectId) }; streams.set(projectId, stream); }
  window.clearTimeout(stream.idleTimer);
  stream.watchers += 1;
  if (fresh) void refreshGitStatus(projectId, true);
  const held = stream;
  return () => {
    held.watchers -= 1;
    // Left open for a moment: a watcher that re-subscribes on every render-driven change would otherwise redial each time.
    if (!held.watchers) held.idleTimer = window.setTimeout(() => {
      streams.delete(projectId);
      held.close();
      trimUnused(KEPT_STATUSES);
    }, 2000);
  };
}

/** Whether the project can show changes. An unread status is pending, not "no repository": only a task workspace with a settled answer without one cannot. */
export function useHasGit(project: { id: string; system?: string } | undefined): boolean {
  return useStore(store, (state) => {
    const entry = project ? state.entries.get(project.id) : undefined;
    return !project || project.system !== 'task-workspace' || !entry || Boolean(entry.status);
  });
}

export function useGitStatus(projectId: string | undefined): GitStatusEntry | undefined {
  return useStore(store, (state) => (projectId ? state.entries.get(projectId) : undefined));
}

/** [projectId]'s last answer, outside React (the plugin host's `git` service). */
export function gitStatusEntry(projectId: string): GitStatusEntry | undefined {
  return store.get().entries.get(projectId);
}

export function subscribeGitStatus(listener: () => void): () => void {
  return store.subscribe(listener);
}
