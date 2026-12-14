import type { Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { LINK_BUDGET } from '../../../../packages/contracts/src/index.js';
import type { LinkedServersSource } from './remote.js';

/**
 * Entry-side completion delivery for managed remote jobs (docs/REMOTE-EXEC.md §6.3). One watcher per
 * `(sessionId, serverId, jobId)` opens the target's SSE event stream and injects a compact summary when the job
 * exits. A foreground `remote_wait` holds a lease for the same key: the exit is then suppressed so the wait result
 * is the single delivery, unless the lease releases without `consume()` (the race where the wait saw running).
 *
 * The module is a `features` layer peer of `remote.ts`; it only names the minimal stream shape it needs so the
 * concrete `LinkService` type (a `base` module) is injected by `app.ts`.
 */

export interface RemoteJobDeliveryTrack {
  sessionId: string;
  serverId: string;
  serverLabel: string;
  jobId: string;
  command: string;
  label?: string;
}

/** Structural subset of `LinkStream` (`links/wire.ts`) this watcher reads. */
export interface RemoteJobEventStream {
  status: number;
  stream: Readable;
  destroy: () => void;
}

export interface RemoteJobDeliveryDeps {
  links: () => LinkedServersSource | undefined;
  isSessionAllowed: (sessionId: string, serverId: string) => boolean;
  deliver: (sessionId: string, text: string, commandId: string) => void;
  log?: (message: string, fields?: Record<string, unknown>) => void;
}

interface TrackedEntry extends RemoteJobDeliveryTrack {
  key: string;
  controller: AbortController;
  handle: RemoteJobEventStream | undefined;
  /** `consume()` ran: a foreground wait/stop already took the terminal state. */
  consumed: boolean;
  /** The async completion was delivered. */
  delivered: boolean;
  removed: boolean;
  leases: number;
  pendingExit: Record<string, unknown> | undefined;
  retries: number;
  reconnectTimer: NodeJS.Timeout | undefined;
}

/** Backoff for transient stream drops; exactly three retries (docs/REMOTE-EXEC.md §6.3). */
const RECONNECT_BACKOFF_MS = [1_000, 3_000, 8_000] as const;
/** A terminal job replays its exit immediately on a fresh subscription, so reconnects converge without polling. */
const STOP_STATUSES = new Set([403, 404, 410]);

export function remoteJobKey(sessionId: string, serverId: string, jobId: string): string {
  return `${sessionId}:${serverId}:${jobId}`;
}

/** Compact Chinese completion notice injected into the owning session as a new turn. */
export function formatRemoteJobSummary(entry: RemoteJobDeliveryTrack, data: Record<string, unknown>): string {
  const status = typeof data.status === 'string' ? data.status : 'exited';
  const statusLabel = status === 'exited' ? '已完成' : status === 'timed_out' ? '超时' : status === 'stopped' ? '已停止' : status;
  const exitCode = typeof data.exitCode === 'number' ? data.exitCode : null;
  const signal = typeof data.signal === 'string' ? data.signal : undefined;
  const durationMs = typeof data.durationMs === 'number' ? data.durationMs : undefined;
  const duration = durationMs !== undefined ? (durationMs >= 1000 ? `${(durationMs / 1000).toFixed(1)}s` : `${durationMs}ms`) : undefined;
  const title = entry.label?.trim() || entry.command;
  const outcome = exitCode !== null
    ? `exit ${exitCode}`
    : signal ? `signal ${signal}` : '未知结局';
  const head = `[远程作业完成] ${entry.serverLabel}：${title}`;
  const meta = [`状态 ${statusLabel}（${outcome}）`, ...(duration ? [`用时 ${duration}`] : []), `job ${entry.jobId.slice(0, 8)}`].join(' · ');
  const rawPreview = typeof data.preview === 'string' && data.preview.trim() ? data.preview.trimEnd() : '';
  const preview = rawPreview.length > 4_000 ? `…\n${rawPreview.slice(-4_000)}` : rawPreview;
  return preview ? `${head}\n${meta}\n\n${preview}` : `${head}\n${meta}`;
}

/** Parses one SSE byte stream into `event`/`data` dispatches without unbounded buffering across chunks. */
class SseParser {
  private readonly decoder = new StringDecoder('utf8');
  private buffer = '';
  private event = 'message';
  private dataLines: string[] = [];

  constructor(private readonly dispatch: (event: string, data: string) => void) {}

  push(chunk: Buffer | string): void {
    this.buffer += typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    let newline: number;
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      let line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      this.handleLine(line);
    }
  }

  private handleLine(line: string): void {
    if (line === '') {
      if (this.dataLines.length) {
        const data = this.dataLines.join('\n');
        this.dataLines = [];
        const event = this.event;
        this.event = 'message';
        this.dispatch(event, data);
      }
      return;
    }
    // SSE comments are heartbeats (`: ping`).
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon >= 0 ? line.slice(0, colon) : line;
    let value = colon >= 0 ? line.slice(colon + 1) : '';
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') this.event = value;
    else if (field === 'data') this.dataLines.push(value);
  }
}

export class RemoteJobDelivery {
  private readonly entries = new Map<string, TrackedEntry>();
  private closed = false;

  constructor(private readonly deps: RemoteJobDeliveryDeps) {}

  /** Starts the SSE watch for a job that returned `running` from `remote_exec`. */
  track(input: RemoteJobDeliveryTrack): void {
    if (this.closed) return;
    const key = remoteJobKey(input.sessionId, input.serverId, input.jobId);
    if (this.entries.has(key)) return; // One watcher per job; a duplicate exec cannot happen with a fresh jobId.
    const entry: TrackedEntry = {
      ...input,
      key,
      controller: new AbortController(),
      handle: undefined,
      consumed: false,
      delivered: false,
      removed: false,
      leases: 0,
      pendingExit: undefined,
      retries: 0,
      reconnectTimer: undefined,
    };
    this.entries.set(key, entry);
    void this.connect(entry);
  }

  /**
   * Holds the foreground lease for a `remote_wait`/`remote_stop` call. While held, an observed exit is parked as
   * pending; releasing flushes it only if the caller never `consume()`d the terminal state.
   */
  acquireForeground(sessionId: string, serverId: string, jobId: string): () => void {
    const entry = this.entries.get(remoteJobKey(sessionId, serverId, jobId));
    if (!entry) return () => undefined;
    entry.leases++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      entry.leases = Math.max(0, entry.leases - 1);
      if (entry.leases === 0 && entry.pendingExit && !entry.consumed && !entry.delivered && !entry.removed) {
        const data = entry.pendingExit;
        entry.pendingExit = undefined;
        this.deliverExit(entry, data);
      }
    };
  }

  /** Foreground caller took the terminal result: suppress the async notice and stop watching. */
  consume(sessionId: string, serverId: string, jobId: string): void {
    const entry = this.entries.get(remoteJobKey(sessionId, serverId, jobId));
    if (!entry) return;
    entry.consumed = true;
    this.removeEntry(entry);
  }

  cancelForServer(serverId: string): void {
    for (const entry of [...this.entries.values()]) {
      if (entry.serverId === serverId) this.removeEntry(entry);
    }
  }

  cancelForSession(sessionId: string): void {
    for (const entry of [...this.entries.values()]) {
      if (entry.sessionId === sessionId) this.removeEntry(entry);
    }
  }

  close(): void {
    this.closed = true;
    for (const entry of [...this.entries.values()]) this.removeEntry(entry);
    this.entries.clear();
  }

  // --------------------------------------------------------------------------- watcher

  private async connect(entry: TrackedEntry): Promise<void> {
    if (entry.removed || entry.consumed || entry.delivered || this.closed) return;
    // Re-check authorization on every (re)connect: a revoked tool group or removed session stops the watch.
    if (!this.deps.isSessionAllowed(entry.sessionId, entry.serverId)) {
      this.removeEntry(entry);
      return;
    }
    const links = this.deps.links();
    const requestStream = links?.requestStream;
    if (!requestStream) {
      this.deps.log?.('remote-job delivery: link source has no stream transport', { key: entry.key });
      this.removeEntry(entry);
      return;
    }

    let handle: RemoteJobEventStream;
    try {
      handle = await requestStream.call(links, entry.serverId, 'GET', `/api/remote/jobs/${encodeURIComponent(entry.jobId)}/events`, {
        origin: `session:${entry.sessionId.slice(0, 8)}`,
        signal: entry.controller.signal,
        timeoutMs: LINK_BUDGET.controlMs,
      });
    } catch (error) {
      if (entry.removed || entry.controller.signal.aborted) return;
      this.deps.log?.('remote-job events connect failed', { key: entry.key, error: error instanceof Error ? error.message : String(error) });
      this.scheduleReconnect(entry);
      return;
    }

    if (entry.removed || entry.consumed || entry.delivered) {
      try { handle.destroy(); } catch { /* gone */ }
      return;
    }
    entry.handle = handle;

    if (STOP_STATUSES.has(handle.status)) {
      // 404 job unknown/evicted, 403/410 link or permission gone: never retry these.
      this.removeEntry(entry);
      return;
    }
    if (handle.status !== 200) {
      try { handle.destroy(); } catch { /* gone */ }
      entry.handle = undefined;
      this.scheduleReconnect(entry);
      return;
    }

    const parser = new SseParser((event, rawData) => {
      if (event !== 'exit') return; // progress is only a watermark; completion needs the exit summary.
      let data: Record<string, unknown> = {};
      try { data = JSON.parse(rawData) as Record<string, unknown>; } catch { return; }
      this.onExit(entry, data);
    });

    const stream = handle.stream;
    stream.on('data', chunk => {
      try { parser.push(chunk as Buffer); } catch { this.scheduleReconnect(entry); }
    });
    const onEnd = () => this.onStreamEnd(entry, handle);
    stream.once('end', onEnd);
    stream.once('close', onEnd);
    stream.on('error', () => {
      try { handle.destroy(); } catch { /* already destroyed */ }
      this.onStreamEnd(entry, handle);
    });
  }

  private onStreamEnd(entry: TrackedEntry, handle: RemoteJobEventStream): void {
    // A stale handle from a replaced connection must not schedule another retry.
    if (entry.handle !== handle) return;
    if (entry.removed || entry.consumed || entry.delivered || entry.pendingExit) return;
    this.scheduleReconnect(entry);
  }

  private scheduleReconnect(entry: TrackedEntry): void {
    if (entry.removed || entry.consumed || entry.delivered || entry.controller.signal.aborted) return;
    if (entry.reconnectTimer) return;
    if (entry.retries >= RECONNECT_BACKOFF_MS.length) {
      this.deps.log?.('remote-job events gave up after reconnects', { key: entry.key, jobId: entry.jobId });
      this.removeEntry(entry);
      return;
    }
    const delay = RECONNECT_BACKOFF_MS[entry.retries]!;
    entry.retries++;
    entry.reconnectTimer = setTimeout(() => {
      entry.reconnectTimer = undefined;
      if (entry.removed || entry.consumed || entry.delivered || this.closed) return;
      void this.connect(entry);
    }, delay);
    entry.reconnectTimer.unref?.();
  }

  private onExit(entry: TrackedEntry, data: Record<string, unknown>): void {
    if (entry.consumed || entry.delivered || entry.removed) return;
    if (entry.leases > 0) {
      // The foreground wait owns delivery; park the exit for the release/consume race.
      entry.pendingExit = data;
      return;
    }
    this.deliverExit(entry, data);
  }

  private deliverExit(entry: TrackedEntry, data: Record<string, unknown>): void {
    if (entry.consumed || entry.delivered || entry.removed) return;
    // Late exit for a session that lost its grant or was removed is discarded (ownership rule 5).
    if (!this.deps.isSessionAllowed(entry.sessionId, entry.serverId)) {
      this.removeEntry(entry);
      return;
    }
    entry.delivered = true;
    const text = formatRemoteJobSummary(entry, data);
    try {
      this.deps.deliver(entry.sessionId, text, `remote-job:${entry.jobId}`);
    } catch (error) {
      this.deps.log?.('remote-job completion delivery failed', { key: entry.key, error: error instanceof Error ? error.message : String(error) });
    } finally {
      this.removeEntry(entry);
    }
  }

  private removeEntry(entry: TrackedEntry): void {
    if (entry.removed) return;
    entry.removed = true;
    if (entry.reconnectTimer) { clearTimeout(entry.reconnectTimer); entry.reconnectTimer = undefined; }
    try { entry.controller.abort(); } catch { /* noop */ }
    try { entry.handle?.destroy(); } catch { /* noop */ }
    this.entries.delete(entry.key);
  }
}
