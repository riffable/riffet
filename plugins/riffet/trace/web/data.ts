import { useCallback, useEffect, useRef, useState } from 'react';
import { TRACE_BUDGET, type Run, type SyncLane, type TracePage, type TraceRequests, type TraceRow, type TraceRowDetail, type TraceSummary } from '@contracts';
import { usePluginHost } from '@riffet/plugin-web';
import { appendTraceRowsWithinBudget, isTraceBudgetExhausted, TRACE_INDEX_BYTE_BUDGET, type TraceCapReason } from './model';

/*
 * Reads a lane's trace: the summary once (and again while the conversation runs), the index in bounded
 * batches of pages (then more on demand up to the row and byte budgets), then live tail updates once
 * caught up. Payloads are read one row at a time and kept in a small LRU (`TRACE_BUDGET.webDetail*`).
 */

const base = (sessionId: string) => `/api/sessions/${encodeURIComponent(sessionId)}/trace`;
const laneQuery = (lane: SyncLane, generation?: string) => {
  const query = new URLSearchParams({ lane });
  if (generation) query.set('generation', generation);
  return query;
};

const isAbort = (error: unknown) => error instanceof DOMException && error.name === 'AbortError';
const isGenerationChange = (error: unknown) => (error as { code?: unknown } | null)?.code === 'TRACE_GENERATION_CHANGED';

/** Index pages read automatically when opening a lane (4 × 2,000 = 8,000 rows). */
const INITIAL_AUTO_PAGES = 4;
/** Index pages read per on-demand `loadMore()` request. */
export const LOAD_MORE_PAGES = 4;
/** Index pages read concurrently within one batch. */
const PARALLEL_PAGES = 4;

export interface LaneState {
  lane: SyncLane;
  generation?: string;
  rows: TraceRow[];
  /** Estimated retained JS heap bytes of `rows`. */
  bytes: number;
  lastSeq: number;
  /** The initial batch has settled. */
  complete: boolean;
  /** More unread rows exist in the log and fit within the row/byte budgets for on-demand loading. */
  hasMore: boolean;
  /** An on-demand `loadMore()` request is currently in flight. */
  loadingMore: boolean;
  /** Reading stopped at `TRACE_BUDGET.webRows` or `TRACE_INDEX_BYTE_BUDGET`. */
  capped: boolean;
  capReason?: TraceCapReason;
  /** Rows read so far, ahead of `rows` while pages are still arriving (they are handed over in batches). */
  read: number;
  error?: string;
}

export interface TraceData {
  summary?: TraceSummary;
  runs: Run[];
  lane: LaneState;
  /** Reads the lane from the start again. */
  reload(): void;
  /** Reads the next batch of unread pages up to the row and byte budgets. */
  loadMore(): void;
}

const emptyLane = (lane: SyncLane): LaneState => ({
  lane,
  rows: [],
  bytes: 0,
  lastSeq: 0,
  complete: false,
  hasMore: false,
  loadingMore: false,
  capped: false,
  read: 0,
});

const capReasonOf = (explicit: TraceCapReason | undefined, rowCount: number): TraceCapReason =>
  explicit ?? (rowCount >= TRACE_BUDGET.webRows ? 'rows' : 'bytes');

interface BatchReadResult {
  rows: TraceRow[];
  bytes: number;
  lastSeqOfLog: number;
  reachedEnd: boolean;
  capped: boolean;
  capReason?: TraceCapReason;
}

/** Reads a bounded list of page starts concurrently and appends them strictly in seq order within budget. */
async function readTracePageBatch(
  starts: readonly number[],
  existingRows: TraceRow[],
  existingBytes: number,
  knownLastSeq: number,
  readPage: (after: number, abort: AbortSignal) => Promise<TracePage>,
  parentSignal: AbortSignal,
  onProgress?: (read: number) => void,
): Promise<BatchReadResult> {
  const controller = new AbortController();
  const signal = AbortSignal.any([parentSignal, controller.signal]);

  let rows = existingRows;
  let bytes = existingBytes;
  let lastSeqOfLog = knownLastSeq;
  let reachedEnd = false;
  let capped = false;
  let capReason: TraceCapReason | undefined;

  const pages = new Map<number, TracePage>();
  let appended = 0;
  let launched = 0;
  let read = existingRows.length;

  const drain = () => {
    while (pages.has(appended)) {
      const page = pages.get(appended)!;
      pages.delete(appended);
      appended += 1;
      if (capped || reachedEnd) continue;
      lastSeqOfLog = Math.max(lastSeqOfLog, page.lastSeq);
      const next = appendTraceRowsWithinBudget(rows, bytes, page.rows);
      rows = next.rows;
      bytes = next.bytes;
      if (next.capped) {
        capped = true;
        capReason = capReasonOf(next.capReason, rows.length);
        continue;
      }
      if (page.next === undefined) {
        reachedEnd = true;
        continue;
      }
      if (isTraceBudgetExhausted(rows.length, bytes)) {
        capped = true;
        capReason = capReasonOf(undefined, rows.length);
      }
    }
    onProgress?.(read);
  };

  const worker = async () => {
    while (launched < starts.length && !signal.aborted && !capped && !reachedEnd) {
      const index = launched++;
      // One failed page ends the batch: the pages after it could never be appended in order.
      const page = await readPage(starts[index]!, signal).catch((error: unknown) => {
        controller.abort(error);
        return undefined;
      });
      if (!page || signal.aborted) return;
      read += page.rows.length;
      pages.set(index, page);
      drain();
    }
  };

  const workers = Math.min(PARALLEL_PAGES, starts.length);
  await Promise.all(Array.from({ length: workers }, worker));
  signal.throwIfAborted();
  return {
    rows,
    bytes,
    lastSeqOfLog,
    reachedEnd,
    capped,
    ...(capReason ? { capReason } : {}),
  };
}

function buildBatchStarts(startAfter: number, knownLastSeq: number, maxPages: number): number[] {
  const starts: number[] = [];
  for (let i = 0; i < maxPages; i += 1) {
    const after = startAfter + i * TRACE_BUDGET.pageRows;
    if (i > 0 && after >= knownLastSeq) break;
    starts.push(after);
  }
  return starts;
}

export function useTraceData(sessionId: string, lane: SyncLane, live: boolean, visible: boolean, signal: AbortSignal): TraceData {
  const host = usePluginHost();
  const [summary, setSummary] = useState<TraceSummary>();
  const [runs, setRuns] = useState<Run[]>([]);
  const [state, setState] = useState<LaneState>(() => emptyLane(lane));
  const [metaError, setMetaError] = useState<string>();
  const [epoch, setEpoch] = useState(0);
  const reload = useCallback(() => setEpoch((value) => value + 1), []);

  // The summary and the runs, again on each reload and every few polls while live.
  const refreshMeta = useCallback(async (abort: AbortSignal) => {
    const [next, nextRuns] = await Promise.all([
      host.request.get<TraceSummary>(base(sessionId), { signal: abort }),
      host.sessions.runs(sessionId, { signal: abort }).catch(() => [] as Run[]),
    ]);
    if (abort.aborted) return;
    setSummary(next);
    setRuns(nextRuns);
    setMetaError(undefined);
    return next;
  }, [host, sessionId]);

  useEffect(() => {
    const controller = new AbortController();
    const requestSignal = AbortSignal.any([signal, controller.signal]);
    if (requestSignal.aborted) return;
    refreshMeta(requestSignal).catch((error: unknown) => {
      if (!requestSignal.aborted && !isAbort(error)) setMetaError(host.notify.errorText(error, '') || String(error));
    });
    return () => controller.abort();
  }, [refreshMeta, epoch, signal, host]);

  // Bounded initial load from the start of the log; further pages are read on demand via `loadMore()`.
  const generation = useRef<string | undefined>(undefined);
  const rowsRef = useRef<TraceRow[]>([]);
  const bytesRef = useRef(0);
  const lastSeqOfLogRef = useRef(0);
  const nextAfterRef = useRef<number | undefined>(undefined);
  const cappedRef = useRef(false);
  const loadingMoreRef = useRef(false);
  const laneSignal = useRef<AbortSignal | undefined>(undefined);
  // Each load has a token; the live poll and `loadMore` run only once the current load has settled,
  // and drop answers that arrive after another load began.
  const loadToken = useRef(0);
  const loadedToken = useRef(-1);

  const readPage = useCallback(async (after: number, abort: AbortSignal) => {
    const query = laneQuery(lane, generation.current);
    query.set('after', String(after));
    query.set('limit', String(TRACE_BUDGET.pageRows));
    return host.request.get<TracePage>(`${base(sessionId)}/rows?${query.toString()}`, { signal: abort });
  }, [host, sessionId, lane]);

  useEffect(() => {
    const controller = new AbortController();
    const requestSignal = AbortSignal.any([signal, controller.signal]);
    if (requestSignal.aborted) return;
    laneSignal.current = requestSignal;
    const token = ++loadToken.current;
    generation.current = undefined;
    rowsRef.current = [];
    bytesRef.current = 0;
    lastSeqOfLogRef.current = 0;
    nextAfterRef.current = undefined;
    cappedRef.current = false;
    loadingMoreRef.current = false;
    setState(emptyLane(lane));

    const commit = (
      rows: TraceRow[],
      bytes: number,
      lastSeqOfLog: number,
      complete: boolean,
      nextAfter: number | undefined,
      capped: boolean,
      capReason?: TraceCapReason,
    ) => {
      rowsRef.current = rows;
      bytesRef.current = bytes;
      lastSeqOfLogRef.current = lastSeqOfLog;
      nextAfterRef.current = nextAfter;
      cappedRef.current = capped;
      setState((current) => ({
        ...current,
        lane,
        ...(generation.current ? { generation: generation.current } : {}),
        rows,
        bytes,
        lastSeq: lastSeqOfLog,
        complete: complete || capped,
        hasMore: complete && nextAfter !== undefined,
        loadingMore: false,
        capped,
        ...(capReason ? { capReason } : {}),
        read: rows.length,
        error: undefined,
      }));
    };

    (async () => {
      const first = await readPage(0, requestSignal);
      if (requestSignal.aborted || token !== loadToken.current) return;
      generation.current = first.generation;
      const initial = appendTraceRowsWithinBudget([], 0, first.rows);
      const firstReachedEnd = first.next === undefined && !initial.capped;
      const firstCapped = initial.capped || (!firstReachedEnd && isTraceBudgetExhausted(initial.rows.length, initial.bytes));
      const firstCapReason = firstCapped ? capReasonOf(initial.capReason, initial.rows.length) : undefined;
      const firstNextAfter = !firstReachedEnd && !firstCapped ? (initial.rows.at(-1)?.seq ?? first.next) : undefined;
      const autoRemainingPages = Math.max(0, INITIAL_AUTO_PAGES - 1);
      const willAutoContinue = firstNextAfter !== undefined && autoRemainingPages > 0;
      commit(initial.rows, initial.bytes, first.lastSeq, !willAutoContinue, firstNextAfter, firstCapped, firstCapReason);
      if (!willAutoContinue || firstNextAfter === undefined) return;

      const starts = buildBatchStarts(firstNextAfter, first.lastSeq, autoRemainingPages);
      const batch = await readTracePageBatch(
        starts,
        initial.rows,
        initial.bytes,
        first.lastSeq,
        readPage,
        requestSignal,
        (readCount) => {
          if (token === loadToken.current && !requestSignal.aborted) {
            setState((current) => ({ ...current, read: Math.max(current.read, readCount) }));
          }
        },
      );
      if (requestSignal.aborted || token !== loadToken.current) return;
      const nextAfter = !batch.reachedEnd && !batch.capped ? (batch.rows.at(-1)?.seq ?? firstNextAfter) : undefined;
      commit(batch.rows, batch.bytes, batch.lastSeqOfLog, true, nextAfter, batch.capped, batch.capReason);
    })().then(() => {
      if (token === loadToken.current && !requestSignal.aborted) loadedToken.current = token;
    }, (error: unknown) => {
      if (token !== loadToken.current || requestSignal.aborted || isAbort(error)) return;
      if (isGenerationChange(error)) { reload(); return; }
      loadedToken.current = token;
      setState((current) => ({
        ...current,
        complete: true,
        hasMore: nextAfterRef.current !== undefined,
        read: current.rows.length,
        error: host.notify.errorText(error, '') || String(error),
      }));
    });
    return () => {
      controller.abort();
      laneSignal.current = undefined;
    };
  }, [host, sessionId, lane, epoch, signal, reload, readPage]);

  const loadMore = useCallback(() => {
    const token = loadToken.current;
    const startAfter = nextAfterRef.current;
    const requestSignal = laneSignal.current;
    if (
      loadingMoreRef.current
      || startAfter === undefined
      || loadedToken.current !== token
      || !generation.current
      || !requestSignal
      || requestSignal.aborted
    ) {
      return;
    }
    loadingMoreRef.current = true;
    setState((current) => ({ ...current, loadingMore: true, error: undefined }));

    const starts = buildBatchStarts(startAfter, lastSeqOfLogRef.current, LOAD_MORE_PAGES);
    readTracePageBatch(
      starts,
      rowsRef.current,
      bytesRef.current,
      lastSeqOfLogRef.current,
      readPage,
      requestSignal,
      (readCount) => {
        if (token === loadToken.current && !requestSignal.aborted) {
          setState((current) => ({ ...current, read: Math.max(current.read, readCount) }));
        }
      },
    ).then((batch) => {
      if (token !== loadToken.current || requestSignal.aborted) return;
      const nextAfter = !batch.reachedEnd && !batch.capped ? (batch.rows.at(-1)?.seq ?? startAfter) : undefined;
      rowsRef.current = batch.rows;
      bytesRef.current = batch.bytes;
      lastSeqOfLogRef.current = batch.lastSeqOfLog;
      nextAfterRef.current = nextAfter;
      cappedRef.current = batch.capped;
      setState((current) => ({
        ...current,
        rows: batch.rows,
        bytes: batch.bytes,
        lastSeq: batch.lastSeqOfLog,
        hasMore: nextAfter !== undefined,
        loadingMore: false,
        capped: batch.capped,
        ...(batch.capReason ? { capReason: batch.capReason } : {}),
        read: batch.rows.length,
        error: undefined,
      }));
    }, (error: unknown) => {
      if (token !== loadToken.current || requestSignal.aborted || isAbort(error)) return;
      if (isGenerationChange(error)) { reload(); return; }
      setState((current) => ({ ...current, loadingMore: false, read: current.rows.length, error: host.notify.errorText(error, '') || String(error) }));
    }).finally(() => {
      if (token === loadToken.current) loadingMoreRef.current = false;
    });
  }, [host, readPage, reload]);

  // Catch the last writes even if the session ends between ticks or while the view is hidden.
  const finalPollPending = useRef(false);
  useEffect(() => {
    if (live) finalPollPending.current = true;
    if (!visible || signal.aborted || (!live && !finalPollPending.current)) return;
    let ticks = 0;
    let controller: AbortController | undefined;
    let timer: number | undefined;
    const schedule = (delay: number = TRACE_BUDGET.livePollMs) => {
      if (!signal.aborted && document.visibilityState !== 'hidden') {
        timer = window.setTimeout(() => void poll(), delay);
      }
    };
    const stop = () => {
      window.clearTimeout(timer);
      controller?.abort();
    };

    async function poll() {
      const token = loadToken.current;
      if (loadedToken.current !== token) { schedule(); return; }
      controller = new AbortController();
      const abort = AbortSignal.any([signal, controller.signal]);
      try {
        if (!live || ++ticks % 5 === 0) {
          const meta = await refreshMeta(abort).catch(() => undefined);
          if (abort.aborted || token !== loadToken.current) return;
          const info = meta?.lanes.find((item) => item.lane === lane);
          if (info && info.generation !== generation.current) { reload(); return; }
        }
        if (!generation.current || cappedRef.current || nextAfterRef.current !== undefined || loadingMoreRef.current) return;
        const page = await readPage(rowsRef.current.at(-1)?.seq ?? 0, abort);
        if (abort.aborted || token !== loadToken.current) return;
        const appended = appendTraceRowsWithinBudget(rowsRef.current, bytesRef.current, page.rows);
        const reachedEnd = page.next === undefined && !appended.capped;
        const capped = appended.capped || (!reachedEnd && isTraceBudgetExhausted(appended.rows.length, appended.bytes));
        const capReason = capped ? capReasonOf(appended.capReason, appended.rows.length) : undefined;
        if (appended.added === 0 && !capped && page.lastSeq <= lastSeqOfLogRef.current) return;
        rowsRef.current = appended.rows;
        bytesRef.current = appended.bytes;
        lastSeqOfLogRef.current = Math.max(lastSeqOfLogRef.current, page.lastSeq);
        cappedRef.current = capped;
        // An inactive session stops tailing. Leave any pages still unread available to load on demand.
        if (!live && !capped && page.next !== undefined) {
          nextAfterRef.current = page.next;
        }
        setState((current) => ({
          ...current,
          rows: appended.rows,
          bytes: appended.bytes,
          lastSeq: Math.max(current.lastSeq, page.lastSeq),
          read: appended.rows.length,
          hasMore: nextAfterRef.current !== undefined,
          capped,
          ...(capReason ? { capReason } : {}),
        }));
      } catch (error) {
        if (abort.aborted || token !== loadToken.current || isAbort(error)) return;
        if (isGenerationChange(error)) reload();
        else if (!live) setState((current) => ({ ...current, error: host.notify.errorText(error, '') || String(error) }));
      } finally {
        if (!abort.aborted && token === loadToken.current) {
          if (live) schedule();
          else finalPollPending.current = false;
        }
      }
    }
    const onVisibilityChange = () => {
      stop();
      if (live || finalPollPending.current) schedule(0);
    };
    schedule(live ? TRACE_BUDGET.livePollMs : 0);
    signal.addEventListener('abort', stop);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      stop();
      signal.removeEventListener('abort', stop);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [live, visible, lane, epoch, signal, host, readPage, refreshMeta, reload]);

  const laneState = state.lane === lane ? state : emptyLane(lane);
  return {
    ...(summary ? { summary } : {}),
    runs,
    lane: metaError && !laneState.error ? { ...laneState, error: metaError } : laneState,
    reload,
    loadMore,
  };
}

/* ------------------------------------------------------------------ payloads */

/** Whole payloads by session, generation, lane and sequence, oldest dropped past either budget. */
export class DetailCache {
  private readonly entries = new Map<string, { detail: TraceRowDetail; bytes: number }>();
  private bytes = 0;

  get(key: string): TraceRowDetail | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.detail;
  }

  set(key: string, detail: TraceRowDetail): void {
    const bytes = detail.payloadText !== undefined ? detail.payloadText.length * 2 : detail.bytes;
    const old = this.entries.get(key);
    if (old) { this.bytes -= old.bytes; this.entries.delete(key); }
    if (bytes > TRACE_BUDGET.webDetailBytes) return;
    this.entries.set(key, { detail, bytes });
    this.bytes += bytes;
    for (const [oldest, entry] of this.entries) {
      if (this.entries.size <= TRACE_BUDGET.webDetailEntries && this.bytes <= TRACE_BUDGET.webDetailBytes) break;
      this.entries.delete(oldest);
      this.bytes -= entry.bytes;
    }
  }

  clear(): void { this.entries.clear(); this.bytes = 0; }
}

export type DetailState = { status: 'loading' } | { status: 'ready'; detail: TraceRowDetail } | { status: 'error'; message: string };

/** The whole payload of one row, read once and kept in `cache`. */
export function useRowDetail(sessionId: string, lane: SyncLane, generation: string | undefined, seq: number | undefined, cache: DetailCache): DetailState | undefined {
  const host = usePluginHost();
  const key = seq === undefined || !generation ? undefined : `${sessionId}\n${generation}\n${lane}\n${seq}`;
  const [state, setState] = useState<{ key: string; value: DetailState }>();
  useEffect(() => {
    if (!key || seq === undefined) { setState(undefined); return; }
    const cached = cache.get(key);
    if (cached) { setState({ key, value: { status: 'ready', detail: cached } }); return; }
    const controller = new AbortController();
    setState({ key, value: { status: 'loading' } });
    host.request.get<TraceRowDetail>(`${base(sessionId)}/rows/${seq}?${laneQuery(lane, generation).toString()}`, { signal: controller.signal })
      .then((detail) => {
        if (controller.signal.aborted) return;
        cache.set(key, detail);
        setState({ key, value: { status: 'ready', detail } });
      })
      .catch((error: unknown) => { if (!controller.signal.aborted && !isAbort(error)) setState({ key, value: { status: 'error', message: host.notify.errorText(error, '') || String(error) } }); });
    return () => controller.abort();
  }, [key, seq, host, sessionId, lane, generation, cache]);
  return key && state?.key === key ? state.value : key ? { status: 'loading' } : undefined;
}

/** The least time between two reads of the request context brought on by a newer step. */
const REQUESTS_REREAD_MS = 10_000;
/** A step this much later than the newest recorded request means the records have moved on since the read. */
const REQUESTS_STALE_MS = 5_000;

export interface RequestsState {
  data?: TraceRequests;
  loading: boolean;
  error?: string;
}

/**
 * The lane's request context (docs/TRACE.md §2.1): read the first time something needs it, not with the lane,
 * since it is a whole read of the agent's own transcript; again on `epoch` (Reload), and when something on screen
 * is newer than the newest request read (`wantedAt`, the selected step of a running conversation), at most every
 * `REQUESTS_REREAD_MS`. Nothing polls: an open view of a running conversation does not re-read a large transcript
 * on a timer. A read in flight is never dropped for a newer one; it is aborted only when the lane, the session or
 * the epoch changes, or the view goes away.
 */
export function useTraceRequests(sessionId: string, lane: SyncLane, need: boolean, wantedAt: number | undefined, epoch: number, signal: AbortSignal): RequestsState {
  const host = usePluginHost();
  const [state, setState] = useState<RequestsState & { key: string; read?: number; newest?: number }>({ key: '', loading: false });
  const key = `${sessionId}\n${lane}\n${epoch}`;
  const current = state.key === key ? state : undefined;
  const inflight = useRef<{ key: string; controller: AbortController } | undefined>(undefined);
  const [tick, setTick] = useState(0);

  // Abort what is in flight when the key changes or the view goes away.
  useEffect(() => () => { inflight.current?.controller.abort(); inflight.current = undefined; }, [key]);
  useEffect(() => {
    const stop = () => inflight.current?.controller.abort();
    signal.addEventListener('abort', stop);
    return () => signal.removeEventListener('abort', stop);
  }, [signal]);

  const stale = current?.read !== undefined && wantedAt !== undefined && wantedAt > (current.newest ?? 0) + REQUESTS_STALE_MS;
  const due = need && (current?.read === undefined || stale);
  useEffect(() => {
    if (!due || inflight.current?.key === key || signal.aborted) return;
    const wait = current?.read === undefined ? 0 : current.read + REQUESTS_REREAD_MS - Date.now();
    if (wait > 0) {
      // Throttled: check again once the interval has passed.
      const timer = window.setTimeout(() => setTick((value) => value + 1), wait);
      return () => window.clearTimeout(timer);
    }
    const controller = new AbortController();
    inflight.current = { key, controller };
    setState((previous) => ({ ...(previous.key === key ? previous : {}), key, loading: true }));
    const settle = () => { if (inflight.current?.controller === controller) inflight.current = undefined; };
    const query = new URLSearchParams({ lane });
    host.request.get<TraceRequests>(`${base(sessionId)}/requests?${query}`, { signal: controller.signal }).then(
      (data) => {
        settle();
        if (controller.signal.aborted) return;
        const newest = data.requests.reduce((max, request) => Math.max(max, Date.parse(request.at) || 0), 0);
        setState({ key, data, loading: false, read: Date.now(), newest });
      },
      (error: unknown) => {
        settle();
        if (controller.signal.aborted || isAbort(error)) return;
        setState((previous) => ({ ...(previous.key === key ? previous : {}), key, loading: false, read: Date.now(), error: host.notify.errorText(error, '') || String(error) }));
      },
    );
    return undefined;
    // `current` is read for its time only; `tick` re-checks a throttled read.
  }, [due, key, tick, host, sessionId, lane, signal]);

  return current ?? { loading: need };
}
