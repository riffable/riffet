import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { LINK_BUDGET } from '../../../../packages/contracts/src/index.js';
import type { LinkedServersSource } from './remote.js';

/**
 * Entry-side completion delivery for managed remote jobs (docs/REMOTE-EXEC.md §6.3). One watcher per
 * `(sessionId, serverId, jobId)` opens the target's SSE event stream and delivers a compact summary when the job
 * exits:
 * - While a foreground `remote_wait` / `remote_stop` / `remote_read` holds a lease for the same key, an observed
 *   exit is parked so the foreground result is the single delivery unless the lease releases without `consume()`.
 * - While the owning session is running and supports mid-turn guidance (`steerable`), the summary is injected via
 *   `deliverSteer` instead of piling up in the user's composer queue.
 * - While the owning session is busy and cannot steer (`busy`), exits stay parked in memory until the session
 *   becomes steerable or idle (and are dropped if consumed in the foreground or if the user stops the session).
 * - When the owning session is idle, any remaining unconsumed exits are coalesced into one completion message.
 *
 * The module is a `features` layer peer of `remote.ts`; it only names the minimal stream/orchestration shapes it
 * needs so concrete services are injected by `app.ts`.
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

export type RemoteJobSessionDeliveryState = 'idle' | 'steerable' | 'busy' | 'unavailable';

export type RemoteJobSteerResult =
  | { status: 'steered' }
  | { status: 'queued' }
  | { status: 'unavailable'; reason?: 'unsupported' | 'waiting' | 'no_active_turn' }
  | { status: 'failed' };

export interface RemoteJobDeliveryDeps {
  links: () => LinkedServersSource | undefined;
  isSessionAllowed: (sessionId: string, serverId: string) => boolean;
  /** Current delivery eligibility of the owning session; omitted defaults to `'idle'`. */
  sessionState?: (sessionId: string) => RemoteJobSessionDeliveryState;
  /** Inject a compact completion summary into the currently running turn. */
  deliverSteer?: (sessionId: string, text: string, commandId: string) => Promise<RemoteJobSteerResult>;
  /** Wake an idle session with a single or coalesced completion message. */
  deliver: (sessionId: string, text: string, commandId: string) => void;
  /** Retract any still-undispatched queued Run for these commandIds when consumed in the foreground or dropped on stop. */
  cancelQueued?: (sessionId: string, commandIds: readonly string[]) => void;
  log?: (message: string, fields?: Record<string, unknown>) => void;
}

interface TrackedEntry extends RemoteJobDeliveryTrack {
  key: string;
  controller: AbortController;
  handle: RemoteJobEventStream | undefined;
  /** `consume()` ran: a foreground wait/stop/read already took the terminal state. */
  consumed: boolean;
  /** Discarded because the user explicitly stopped the owning session. */
  discardedByStop: boolean;
  /** The async completion was delivered. */
  delivered: boolean;
  removed: boolean;
  leases: number;
  /** Terminal exit payload received over SSE, waiting for lease release or session delivery. */
  exitData: Record<string, unknown> | undefined;
  exitedAt: number | undefined;
  /** True while `deliverSteer` is awaiting a response for this entry. */
  inFlight: boolean;
  /** Steer was rejected as unsupported/failed for this entry; wait for idle instead of retrying steer. */
  steerBlocked: boolean;
  retries: number;
  reconnectTimer: NodeJS.Timeout | undefined;
}

/** Backoff for transient stream drops; exactly three retries (docs/REMOTE-EXEC.md §6.3). */
const RECONNECT_BACKOFF_MS = [1_000, 3_000, 8_000] as const;
/** A terminal job replays its exit immediately on a fresh subscription, so reconnects converge without polling. */
const STOP_STATUSES = new Set([403, 404, 410]);
/** Minimum tail preview characters per item when multiple finished jobs coalesce into one idle wakeup message. */
const MIN_BATCH_ITEM_PREVIEW_CHARS = 200;
/** Maximum characters for the single-line job title in completion headers (guards against long multi-line commands exceeding steer caps). */
const MAX_TITLE_CHARS = 160;

export function remoteJobKey(sessionId: string, serverId: string, jobId: string): string {
  return `${sessionId}:${serverId}:${jobId}`;
}

export function remoteJobCommandId(jobId: string): string {
  return `remote-job:${jobId}`;
}

export function remoteJobSteerCommandId(jobId: string): string {
  return `remote-job:${jobId}-steer`;
}

export function remoteJobBatchCommandId(jobIds: readonly string[]): string {
  const digest = createHash('sha256').update([...jobIds].sort().join(',')).digest('hex').slice(0, 16);
  return `remote-job-batch:${digest}`;
}

function formatPreview(rawPreview: string, maxPreviewChars: number, jobId: string): string {
  if (!rawPreview) return '';
  if (rawPreview.length <= maxPreviewChars) return rawPreview;
  return `…\n${rawPreview.slice(-maxPreviewChars)}\n(Log truncated; read full output with remote_read, jobId: ${jobId})`;
}

function formatJobTitle(entry: RemoteJobDeliveryTrack): string {
  const raw = entry.label?.trim() || entry.command;
  const firstLine = raw.split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? raw.trim();
  const compact = firstLine.replace(/\s+/g, ' ');
  return compact.length > MAX_TITLE_CHARS ? `${compact.slice(0, MAX_TITLE_CHARS - 1)}…` : compact;
}

function formatEntryLines(entry: RemoteJobDeliveryTrack, data: Record<string, unknown>, maxPreviewChars: number): { head: string; meta: string; preview: string; title: string } {
  const status = typeof data.status === 'string' ? data.status : 'exited';
  const statusLabel = status === 'exited' ? 'completed' : status === 'timed_out' ? 'timed out' : status === 'stopped' ? 'stopped' : status;
  const exitCode = typeof data.exitCode === 'number' ? data.exitCode : null;
  const signal = typeof data.signal === 'string' ? data.signal : undefined;
  const durationMs = typeof data.durationMs === 'number' ? data.durationMs : undefined;
  const duration = durationMs !== undefined ? (durationMs >= 1000 ? `${(durationMs / 1000).toFixed(1)}s` : `${durationMs}ms`) : undefined;
  const title = formatJobTitle(entry);
  const outcome = exitCode !== null
    ? `exit ${exitCode}`
    : signal ? `signal ${signal}` : 'unknown outcome';
  const head = `[Remote Job Finished] ${entry.serverLabel}: ${title}`;
  const meta = [`status ${statusLabel} (${outcome})`, ...(duration ? [`duration ${duration}`] : []), `job ${entry.jobId.slice(0, 8)}`].join(' · ');
  const rawPreview = typeof data.preview === 'string' && data.preview.trim() ? data.preview.trimEnd() : '';
  const preview = formatPreview(rawPreview, maxPreviewChars, entry.jobId);
  return { head, meta, preview, title };
}

/** Compact completion notice injected into the owning session (mid-turn steer or idle wakeup). */
export function formatRemoteJobSummary(
  entry: RemoteJobDeliveryTrack,
  data: Record<string, unknown>,
  options?: { maxPreviewChars?: number },
): string {
  const maxPreviewChars = options?.maxPreviewChars ?? LINK_BUDGET.execDeliveryPreviewChars;
  const { head, meta, preview } = formatEntryLines(entry, data, maxPreviewChars);
  return preview ? `${head}\n${meta}\n\n${preview}` : `${head}\n${meta}`;
}

/** Coalesced completion summary when multiple remote jobs finished while the owning session was unsteerable. */
export function formatRemoteJobBatchSummary(
  items: ReadonlyArray<{ entry: RemoteJobDeliveryTrack; data: Record<string, unknown> }>,
  options?: { maxPreviewChars?: number },
): string {
  if (items.length === 1) {
    return formatRemoteJobSummary(items[0]!.entry, items[0]!.data, options);
  }
  const totalBudget = options?.maxPreviewChars ?? LINK_BUDGET.execDeliveryPreviewChars;
  const perItemPreview = Math.max(MIN_BATCH_ITEM_PREVIEW_CHARS, Math.floor(totalBudget / Math.max(1, items.length)));
  const sections = items.map(({ entry, data }, index) => {
    const { meta, preview, title } = formatEntryLines(entry, data, perItemPreview);
    const itemHead = `${index + 1}. ${entry.serverLabel}: ${title}\n${meta}`;
    return preview ? `${itemHead}\n${preview}` : itemHead;
  });
  return `[Remote Job Finished] ${items.length} background jobs finished\n\n${sections.join('\n\n')}`;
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
  private readonly scheduled = new Set<string>();
  private readonly flushing = new Set<string>();
  private readonly recheck = new Set<string>();
  /** Per-session user-stopped run ids already handled so late annotations on old stopped runs never discard newer exits. */
  private readonly handledStopRuns = new Map<string, Set<string>>();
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
      discardedByStop: false,
      delivered: false,
      removed: false,
      leases: 0,
      exitData: undefined,
      exitedAt: undefined,
      inFlight: false,
      steerBlocked: false,
      retries: 0,
      reconnectTimer: undefined,
    };
    this.entries.set(key, entry);
    void this.connect(entry);
  }

  /**
   * Holds the foreground lease for a `remote_wait` / `remote_stop` / `remote_read` call. While held, an observed exit
   * is parked; releasing flushes it only if the caller never `consume()`d the terminal state.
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
      if (entry.leases === 0 && entry.exitData && !entry.consumed && !entry.discardedByStop && !entry.delivered && !entry.removed && !entry.inFlight) {
        this.scheduleFlush(entry.sessionId);
      }
    };
  }

  /** Foreground caller took the terminal result: suppress async delivery, stop watching, and retract any undispatched queued Run. */
  consume(sessionId: string, serverId: string, jobId: string): void {
    const entry = this.entries.get(remoteJobKey(sessionId, serverId, jobId));
    if (entry) {
      entry.consumed = true;
      this.removeEntry(entry);
    }
    try {
      this.deps.cancelQueued?.(sessionId, [remoteJobCommandId(jobId), remoteJobSteerCommandId(jobId)]);
    } catch (error) {
      this.deps.log?.('remote-job queued run retract failed', { sessionId, jobId, error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** Notify delivery that the owning session's run/state changed so parked exits can steer or wake an idle session. */
  onSessionChanged(sessionId: string): void {
    if (this.closed) return;
    if (!this.hasEntriesForSession(sessionId)) return;
    this.scheduleFlush(sessionId);
  }

  /**
   * Discard exits parked from a turn the user explicitly stopped so stopping the session does not immediately
   * bounce it back into a new turn. Still-running remote jobs remain tracked.
   */
  onUserStop(sessionId: string, runId?: string, stoppedAt?: number): void {
    if (this.closed || !this.hasEntriesForSession(sessionId)) return;
    if (runId) {
      let seen = this.handledStopRuns.get(sessionId);
      if (seen?.has(runId)) return;
      if (!seen) {
        seen = new Set<string>();
        this.handledStopRuns.set(sessionId, seen);
      }
      seen.add(runId);
      // Keep the deduplication set bounded per session.
      if (seen.size > LINK_BUDGET.execMaxJobsTracked) {
        const oldest = seen.values().next().value;
        if (oldest !== undefined) seen.delete(oldest);
      }
    }
    for (const entry of [...this.entries.values()]) {
      if (entry.sessionId !== sessionId) continue;
      if (entry.exitData === undefined) continue;
      // Ignore late metadata annotations on an older stopped run whose stop predates this exit.
      if (stoppedAt !== undefined && entry.exitedAt !== undefined && entry.exitedAt > stoppedAt + 1_000) continue;
      entry.discardedByStop = true;
      this.removeEntry(entry);
    }
  }

  cancelForServer(serverId: string): void {
    for (const entry of [...this.entries.values()]) {
      if (entry.serverId === serverId) this.removeEntry(entry);
    }
  }

  cancelForSession(sessionId: string): void {
    this.handledStopRuns.delete(sessionId);
    this.recheck.delete(sessionId);
    for (const entry of [...this.entries.values()]) {
      if (entry.sessionId === sessionId) this.removeEntry(entry);
    }
  }

  close(): void {
    this.closed = true;
    for (const entry of [...this.entries.values()]) this.removeEntry(entry);
    this.entries.clear();
    this.scheduled.clear();
    this.recheck.clear();
    this.handledStopRuns.clear();
  }

  // --------------------------------------------------------------------------- watcher

  private hasEntriesForSession(sessionId: string): boolean {
    for (const entry of this.entries.values()) {
      if (entry.sessionId === sessionId) return true;
    }
    return false;
  }

  private getSessionState(sessionId: string): RemoteJobSessionDeliveryState {
    return this.deps.sessionState ? this.deps.sessionState(sessionId) : 'idle';
  }

  private async connect(entry: TrackedEntry): Promise<void> {
    if (entry.removed || entry.consumed || entry.discardedByStop || entry.delivered || entry.exitData || this.closed) return;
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

    if (entry.removed || entry.consumed || entry.discardedByStop || entry.delivered || entry.exitData) {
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
    if (entry.removed || entry.consumed || entry.discardedByStop || entry.delivered || entry.exitData) return;
    this.scheduleReconnect(entry);
  }

  private scheduleReconnect(entry: TrackedEntry): void {
    if (entry.removed || entry.consumed || entry.discardedByStop || entry.delivered || entry.exitData || entry.controller.signal.aborted) return;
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
      if (entry.removed || entry.consumed || entry.discardedByStop || entry.delivered || entry.exitData || this.closed) return;
      void this.connect(entry);
    }, delay);
    entry.reconnectTimer.unref?.();
  }

  private onExit(entry: TrackedEntry, data: Record<string, unknown>): void {
    if (entry.consumed || entry.discardedByStop || entry.delivered || entry.removed || entry.exitData) return;
    entry.exitData = data;
    entry.exitedAt = Date.now();
    // Terminal state is in hand; close the SSE stream immediately without removing the entry yet.
    this.stopStream(entry);
    this.trimParkedExits(entry.sessionId);
    if (entry.leases === 0) {
      this.scheduleFlush(entry.sessionId);
    }
  }

  /** Keeps parked exits per session bounded by `LINK_BUDGET.execMaxJobsTracked` (oldest evicted first). */
  private trimParkedExits(sessionId: string): void {
    const parked: TrackedEntry[] = [];
    for (const entry of this.entries.values()) {
      if (entry.sessionId === sessionId && entry.exitData && !entry.inFlight && entry.leases === 0) {
        parked.push(entry);
      }
    }
    if (parked.length <= LINK_BUDGET.execMaxJobsTracked) return;
    parked.sort((a, b) => (a.exitedAt ?? 0) - (b.exitedAt ?? 0));
    const excess = parked.length - LINK_BUDGET.execMaxJobsTracked;
    for (let i = 0; i < excess; i++) this.removeEntry(parked[i]!);
  }

  // --------------------------------------------------------------------------- serialized delivery

  private scheduleFlush(sessionId: string): void {
    if (this.closed) return;
    if (this.flushing.has(sessionId)) {
      this.recheck.add(sessionId);
      return;
    }
    if (this.scheduled.has(sessionId)) return;
    this.scheduled.add(sessionId);
    queueMicrotask(() => {
      this.scheduled.delete(sessionId);
      if (this.closed) return;
      void this.flushSession(sessionId);
    });
  }

  private readyEntriesFor(sessionId: string, includeSteerBlocked: boolean): TrackedEntry[] {
    const ready: TrackedEntry[] = [];
    for (const entry of [...this.entries.values()]) {
      if (entry.sessionId !== sessionId) continue;
      if (!entry.exitData || entry.leases > 0 || entry.consumed || entry.discardedByStop || entry.delivered || entry.removed || entry.inFlight) continue;
      if (!this.deps.isSessionAllowed(entry.sessionId, entry.serverId)) {
        this.removeEntry(entry);
        continue;
      }
      if (!includeSteerBlocked && entry.steerBlocked) continue;
      ready.push(entry);
    }
    ready.sort((a, b) => (a.exitedAt ?? 0) - (b.exitedAt ?? 0));
    return ready;
  }

  private async flushSession(sessionId: string): Promise<void> {
    if (this.closed || this.flushing.has(sessionId)) return;
    this.flushing.add(sessionId);
    try {
      // At most two passes per invocation: e.g. a steer that discovered `no_active_turn` immediately falls through to `idle`.
      for (let pass = 0; pass < 2; pass++) {
        if (this.closed) return;
        const state = this.getSessionState(sessionId);
        if (state === 'unavailable') {
          this.cancelForSession(sessionId);
          return;
        }
        if (state === 'busy') return;

        if (state === 'steerable') {
          if (!this.deps.deliverSteer) return; // Cannot steer without a steer channel; park until idle.
          const ready = this.readyEntriesFor(sessionId, false);
          if (!ready.length) return;
          let transitionToIdle = false;
          for (const entry of ready) {
            if (this.closed || entry.removed || entry.consumed || entry.discardedByStop || entry.delivered || entry.leases > 0 || !entry.exitData) continue;
            if (!this.deps.isSessionAllowed(entry.sessionId, entry.serverId)) {
              this.removeEntry(entry);
              continue;
            }
            const currentState = this.getSessionState(sessionId);
            if (currentState === 'unavailable') { this.cancelForSession(sessionId); return; }
            if (currentState === 'idle') { transitionToIdle = true; break; }
            if (currentState !== 'steerable') return;

            const steerCommandId = remoteJobSteerCommandId(entry.jobId);
            const text = formatRemoteJobSummary(entry, entry.exitData, { maxPreviewChars: LINK_BUDGET.execSteerPreviewChars });
            entry.inFlight = true;
            let result: RemoteJobSteerResult;
            try {
              result = await this.deps.deliverSteer(sessionId, text, steerCommandId);
            } catch (error) {
              this.deps.log?.('remote-job steer delivery failed', { key: entry.key, error: error instanceof Error ? error.message : String(error) });
              result = { status: 'failed' };
            } finally {
              entry.inFlight = false;
            }

            if (result.status === 'steered') {
              entry.delivered = true;
              this.removeEntry(entry);
              continue;
            }
            if (result.status === 'queued') {
              entry.delivered = true;
              this.removeEntry(entry);
              // If the caller consumed the job or the user stopped the session while steer was in flight, retract the fallback Run.
              if (entry.consumed || entry.discardedByStop) {
                try { this.deps.cancelQueued?.(sessionId, [steerCommandId]); } catch { /* best-effort retract */ }
              }
              continue;
            }
            if (entry.consumed || entry.discardedByStop || entry.removed) continue;
            if (result.status === 'unavailable') {
              if (result.reason === 'unsupported') {
                entry.steerBlocked = true;
                continue;
              }
              if (result.reason === 'waiting') return;
              // `no_active_turn` (or unspecified): if the session is now idle, fall through to idle delivery; else wait for state change.
              if (this.getSessionState(sessionId) === 'idle') {
                transitionToIdle = true;
                break;
              }
              return;
            }
            // `failed`: do not spin retrying steer on every run update; allow idle fallback or foreground consume.
            entry.steerBlocked = true;
          }
          if (transitionToIdle) continue;
          return;
        }

        // `idle`: coalesce all ready unconsumed exits into one completion message and wake the session once.
        const ready = this.readyEntriesFor(sessionId, true);
        if (!ready.length) return;
        const items = ready.map(entry => ({ entry, data: entry.exitData! }));
        const commandId = items.length === 1
          ? remoteJobCommandId(items[0]!.entry.jobId)
          : remoteJobBatchCommandId(items.map(item => item.entry.jobId));
        const text = formatRemoteJobBatchSummary(items, { maxPreviewChars: LINK_BUDGET.execDeliveryPreviewChars });
        // Mark delivered and remove BEFORE calling `deliver` so synchronous run listeners cannot re-deliver the same exits.
        for (const { entry } of items) {
          entry.delivered = true;
          this.removeEntry(entry);
        }
        try {
          this.deps.deliver(sessionId, text, commandId);
        } catch (error) {
          this.deps.log?.('remote-job completion delivery failed', { sessionId, commandId, error: error instanceof Error ? error.message : String(error) });
        }
        return;
      }
    } finally {
      this.flushing.delete(sessionId);
      if (!this.hasEntriesForSession(sessionId)) {
        this.handledStopRuns.delete(sessionId);
      }
      if (!this.closed && this.recheck.delete(sessionId) && this.hasEntriesForSession(sessionId)) {
        this.scheduleFlush(sessionId);
      }
    }
  }

  private stopStream(entry: TrackedEntry): void {
    if (entry.reconnectTimer) { clearTimeout(entry.reconnectTimer); entry.reconnectTimer = undefined; }
    try { entry.controller.abort(); } catch { /* noop */ }
    try { entry.handle?.destroy(); } catch { /* noop */ }
    entry.handle = undefined;
  }

  private removeEntry(entry: TrackedEntry): void {
    if (entry.removed) return;
    entry.removed = true;
    this.stopStream(entry);
    this.entries.delete(entry.key);
    if (!this.hasEntriesForSession(entry.sessionId)) {
      this.handledStopRuns.delete(entry.sessionId);
    }
  }
}
