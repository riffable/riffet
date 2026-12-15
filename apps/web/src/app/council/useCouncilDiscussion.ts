import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { STREAM_QUEUE_BYTES, STREAM_QUEUE_FRAMES, SYNC_BUDGET, type CouncilDiscussion, type CouncilStreamEvent } from '@contracts';
import { api, councilStreamUrl, openEventSource } from '@/lib/api';
import { HttpError } from '@/lib/errors';
import { reconnectDelay } from '@/lib/utils';
import { applyCouncilEvent, applySpeechRows, type SpeechRows } from './model';

export type SpeechRowsLoadState = 'loading' | 'ready' | 'failed';
type RowLoads = Partial<Record<string, SpeechRowsLoadState>>;
type Change = Exclude<CouncilStreamEvent, { type: 'snapshot' }>;
type RowChange = Extract<Change, { type: 'rows' }>;
type Buffered<T extends Change> = { change: T; bytes: number };

interface DiscussionUpdates {
  setDiscussion: Dispatch<SetStateAction<CouncilDiscussion | undefined>>;
  setMissingId: (id: string) => void;
  setRows: Dispatch<SetStateAction<SpeechRows>>;
  setRowLoads: Dispatch<SetStateAction<RowLoads>>;
}

/** One stream and its row reads, all owned by the open discussion. */
export function followCouncilDiscussion(id: string, { setDiscussion, setMissingId, setRows, setRowLoads }: DiscussionUpdates) {
  const controller = new AbortController();
  const { signal } = controller;
  let rowController = new AbortController();
  const requested = new Set<string>();
  const streaming = new Set<string>();
  const dirtyRows = new Set<string>();
  const rowReads = new Map<string, Buffered<RowChange>[]>();
  let queue: Buffered<Change>[] = [];
  let frames = 0;
  let bytes = 0;
  let frame: number | undefined;
  let source: EventSource | undefined;
  let awaitingSnapshot = true;
  let connectedAt: number | undefined;
  let resumeOnVisible = false;
  let retryTimer: number | undefined;
  let retries = 0;

  const cancelFrame = () => {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
  };
  const release = (batch: Buffered<Change>[]) => {
    frames -= batch.length;
    for (const entry of batch) bytes -= entry.bytes;
  };
  const apply = () => {
    cancelFrame();
    const batch = queue;
    queue = [];
    release(batch);
    if (!batch.length) return;
    setDiscussion((current) => batch.reduce((held, { change }) => change.type === 'speech' ? applyCouncilEvent(held, change) : held, current));
    setRows((current) => batch.reduce((held, { change }) => change.type === 'rows' ? applySpeechRows(held, change.speechId, change.upserts, change.deletes) : held, current));
  };
  const clearPending = () => {
    cancelFrame();
    queue = [];
    rowController.abort();
    rowReads.clear();
    frames = 0;
    bytes = 0;
  };
  const rememberDroppedRows = (change: Change) => {
    if (change.type === 'rows') dirtyRows.add(change.speechId);
    else if (change.speech.runId) dirtyRows.add(change.speech.id);
  };
  const markGap = () => {
    if (connectedAt !== undefined && Date.now() - connectedAt >= SYNC_BUDGET.pingMs) retries = 0;
    connectedAt = undefined;
    awaitingSnapshot = true;
    for (const speechId of streaming) dirtyRows.add(speechId);
    for (const speechId of rowReads.keys()) dirtyRows.add(speechId);
    for (const { change } of queue) rememberDroppedRows(change);
    clearPending();
    rowController = new AbortController();
  };
  const closeStream = () => {
    const current = source;
    source = undefined;
    current?.close();
  };
  const scheduleRetry = () => {
    retryTimer = window.setTimeout(connect, reconnectDelay(++retries));
  };
  const restart = () => {
    markGap();
    closeStream();
    if (document.visibilityState === 'visible') scheduleRetry();
    else resumeOnVisible = true;
  };
  const setLoad = (speechId: string, state: SpeechRowsLoadState) => setRowLoads((current) => ({ ...current, [speechId]: state }));
  const readRows = (speechId: string, recover = false) => {
    if (rowReads.has(speechId)) return;
    const patches: Buffered<RowChange>[] = [];
    // Apply already-buffered deltas before replacing them with the row snapshot.
    apply();
    rowReads.set(speechId, patches);
    const scope = rowController.signal;
    const deadline = AbortSignal.any([scope, AbortSignal.timeout(SYNC_BUDGET.pingMs)]);
    const finish = () => {
      rowReads.delete(speechId);
      release(patches);
    };
    const replay = (base: SpeechRows) => patches.reduce((held, { change }) => applySpeechRows(held, speechId, change.upserts, change.deletes), base);
    void api.councilSpeechRows(id, speechId, deadline).then(
      ({ rows }) => {
        if (scope.aborted) return;
        finish();
        // The row endpoint has no stream cursor. Replay any deltas that arrived during the read.
        setRows((current) => replay(applySpeechRows(recover ? { ...current, [speechId]: [] } : current, speechId, rows, [])));
        if (requested.has(speechId)) setLoad(speechId, 'ready');
      },
      (error: unknown) => {
        if (scope.aborted) return;
        finish();
        if (patches.length) setRows(replay);
        if (recover && !(error instanceof HttpError && error.code === 'COUNCIL_SPEECH_NOT_FOUND')) {
          dirtyRows.add(speechId);
          restart();
        } else if (requested.delete(speechId)) {
          setLoad(speechId, 'failed');
        }
      },
    );
  };

  function connect() {
    retryTimer = undefined;
    resumeOnVisible = false;
    if (signal.aborted) return;
    const current = openEventSource(councilStreamUrl(id));
    source = current;
    current.onerror = () => {
      if (source !== current) return;
      if (!awaitingSnapshot) markGap();
      // EventSource reconnects on ordinary network errors. Probe only when it closes for good.
      if (current.readyState !== EventSource.CLOSED) return;
      closeStream();
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(SYNC_BUDGET.pingMs)]);
      void api.councilGet(id, deadline).then(
        (snapshot) => { if (!signal.aborted) { setDiscussion(snapshot); scheduleRetry(); } },
        (error: unknown) => {
          if (signal.aborted) return;
          if (error instanceof HttpError && error.code === 'COUNCIL_NOT_FOUND') setMissingId(id);
          else scheduleRetry();
        },
      );
    };
    current.onmessage = (message) => {
      if (source !== current) return;
      const raw = typeof message.data === 'string' ? message.data : '';
      let event: CouncilStreamEvent;
      try { event = JSON.parse(raw) as CouncilStreamEvent; } catch { return; }
      if (event?.type === 'snapshot') {
        if (event.discussion.id !== id) return;
        apply();
        setDiscussion(event.discussion);
        streaming.clear();
        for (const speech of event.discussion.speeches) if (speech.status === 'streaming') streaming.add(speech.id);
        if (awaitingSnapshot) {
          awaitingSnapshot = false;
          connectedAt = Date.now();
          const speeches = new Set(event.discussion.speeches.filter(({ runId }) => runId).map(({ id }) => id));
          for (const speechId of requested) {
            if (!speeches.has(speechId)) {
              requested.delete(speechId);
              setLoad(speechId, 'failed');
            }
          }
          for (const speech of event.discussion.speeches) {
            if (speech.runId && (streaming.has(speech.id) || dirtyRows.has(speech.id))) readRows(speech.id, true);
          }
          dirtyRows.clear();
        }
        return;
      }
      if (awaitingSnapshot || (event?.type !== 'speech' && event?.type !== 'rows') || event.discussionId !== id) return;
      const frameBytes = raw.length * 2;
      if (frames >= STREAM_QUEUE_FRAMES || bytes + frameBytes > STREAM_QUEUE_BYTES) {
        rememberDroppedRows(event);
        restart();
        return;
      }
      frames += 1;
      bytes += frameBytes;
      if (event.type === 'speech') {
        if (event.speech.status === 'streaming') streaming.add(event.speech.id);
        else streaming.delete(event.speech.id);
      } else {
        const patches = rowReads.get(event.speechId);
        if (patches) { patches.push({ change: event, bytes: frameBytes }); return; }
      }
      queue.push({ change: event, bytes: frameBytes });
      frame ??= requestAnimationFrame(apply);
    };
  }
  const onVisibility = () => {
    if (document.visibilityState === 'visible' && resumeOnVisible) connect();
  };
  document.addEventListener('visibilitychange', onVisibility);
  connect();
  return {
    loadRows(speechId: string) {
      if (requested.has(speechId)) return;
      requested.add(speechId);
      setLoad(speechId, 'loading');
      readRows(speechId);
    },
    stop() {
      controller.abort();
      closeStream();
      clearPending();
      window.clearTimeout(retryTimer);
      document.removeEventListener('visibilitychange', onVisibility);
    },
  };
}

/** The current discussion, its live speeches, and the rows of finished speeches the reader opens. */
export function useCouncilDiscussion(id: string | null) {
  const [discussion, setDiscussion] = useState<CouncilDiscussion>();
  const [missingId, setMissingId] = useState<string>();
  const [rows, setRows] = useState<SpeechRows>({});
  const [rowLoads, setRowLoads] = useState<RowLoads>({});
  const current = useRef<(ReturnType<typeof followCouncilDiscussion> & { id: string }) | undefined>(undefined);

  useEffect(() => {
    setDiscussion(undefined);
    setMissingId(undefined);
    setRows({});
    setRowLoads({});
    if (!id) return;
    const connection = followCouncilDiscussion(id, { setDiscussion, setMissingId, setRows, setRowLoads });
    current.current = { id, ...connection };
    return () => {
      current.current = undefined;
      connection.stop();
    };
  }, [id]);

  const loadRows = useCallback((speechId: string) => {
    const connection = current.current;
    if (connection?.id === id) connection.loadRows(speechId);
  }, [id]);

  return { discussion, missingId, rows, rowLoads, loadRows };
}
