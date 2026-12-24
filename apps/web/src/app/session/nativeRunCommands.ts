import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { msg } from '@lingui/core/macro';
import { i18n } from '@lingui/core';
import type { Attachment, NativeBackendCapabilities, NativeStatus, NativeTurnTarget, NativeStopRequest, NativeRunStopRequest, NativeRunRecovery, Run, Session, SessionControlSnapshot } from '@contracts';
import { api, HttpError, messageContext, restoreContext, listNativeSendRequests, nativeOutboxFailure, nativeSubmissionFailure, removeNativeSendRequest, saveNativeSendRequest, submitNativeSendRequest, type NativeMessageInput, type NativeSendOutboxEntry, type PromptContextReference } from '@/lib/api';
import { onSessionCommand } from '@/lib/session-commands';
import { errorMessage, newId } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { inQueue, steerFellBack } from './delivery';
import { holdsUnconfirmed, isSteerRun, runAllows, runFailed, runOccupying, runStatusIn } from '../../../../../packages/timeline/src/standing';
import { canRestoreUnsentRun } from './model';
import { isUncertainRequest, mergeRun, optimisticRun, settleQueuedSource } from './nativeOutbox';
import { setRunActionPending, updateRuns, type NativeSessionLatest, type NativeSessionStore, type NativeSessionTracking } from './nativeSessionStore';
import { readServerAvailability } from '../state/serverAvailability';
import { useOptionalStores } from '../state/stores';

interface NativeRunCommandOptions {
  session: Session;
  store: NativeSessionStore;
  tracking: NativeSessionTracking;
  latest: { readonly current: NativeSessionLatest };
  /** The server's control snapshot as of now; absent from an older server. */
  control: { readonly current: SessionControlSnapshot | undefined };
  connected: boolean;
  capabilities?: NativeBackendCapabilities;
}

type RequestWorkbenchConnection = () => Promise<string | undefined> | undefined;

/** The server could not hand the steer to its turn and queued it as the next message instead (`requeueSteer`). */
const steerQueuedInstead = steerFellBack;
const steerQueuedNotice = () => i18n._(msg`未能补充到当前任务，已排为下一条消息`);
const lostStopResponse = (error: unknown, streamed: boolean) =>
  isUncertainRequest(error) && !(streamed && error instanceof HttpError && error.code === 'NATIVE_STOP_UNCONFIRMED');

function isPersistedCommandRejection(error: unknown, commandId: string): boolean {
  if (!(error instanceof HttpError) || error.status < 400 || error.status >= 500 || error.status === 408) return false;
  const details = error.details as { rejectedCommandId?: unknown } | undefined;
  return details?.rejectedCommandId === commandId;
}

export function startingStopRun(runs: readonly Run[], status: NativeStatus, control?: SessionControlSnapshot, initialRun?: Run): Run | undefined {
  const active = status.activeTurn;
  return runs.find(run => {
    const detail = run.native;
    if (!detail || isSteerRun(run) || !runOccupying(run)) return false;
    if (active && detail.nativeMessageId && detail.nativeTurnId === active.turnId) return false;
    if (runStatusIn(run, 'queued', 'submitting')) {
      if (control?.inbox.some(item => item.commandId === run.commandId && item.placement === 'queued')) return false;
      return !active && status.phase !== 'busy' && status.phase !== 'attention'
        && (runStatusIn(run, 'submitting') || run.commandId === initialRun?.commandId
          || control?.inbox.some(item => item.commandId === run.commandId && item.placement === 'sending'));
    }
    // Occupying and not still queued: delivery crossed into writing, resuming, running, or an unconfirmed hold the server is yet to settle.
    return !holdsUnconfirmed(run);
  });
}

/**
 * What the reader can do to a conversation's runs: send, steer, interrupt, and settle a send whose
 * outcome is unknown. Every command reads the store when it runs rather than a rendered copy, and
 * drops its answer once the view has moved to another conversation.
 */
// Explicit Agent collaborations own their own submissions. Native stop/retry applies only to this session's original Run.
export function useNativeRunCommands({ session, store, tracking, latest, control, connected, capabilities }: NativeRunCommandOptions) {
  const stores = useOptionalStores();
  const [recoveries, setRecoveries] = useState<Record<string, NativeRunRecovery>>({});
  useEffect(() => {
    setRecoveries({});
    const prune = () => {
      const queuedKey = JSON.stringify(store.get().runs
        .filter(run => runStatusIn(run, 'queued', 'submitting') && !isSteerRun(run))
        .map(run => run.id));
      setRecoveries(current => {
        let changed = false;
        const next: Record<string, NativeRunRecovery> = {};
        for (const [id, recovery] of Object.entries(current)) {
          if (JSON.stringify(recovery.queuedRunIds) === queuedKey) next[id] = recovery;
          else changed = true;
        }
        return changed ? next : current;
      });
    };
    return store.subscribe(prune);
  }, [session.id, store]);
  const localStop = useRef<{ sessionId: string; requestId: string; key?: string; runId?: string; onWithdrawn?: (withdrawn: boolean) => void } | undefined>(undefined);
  const replayedStops = useRef(new Set<string>());
  /** Tracks whether `localStorage` may hold `riffet.stop.<sessionId>*` keys, avoiding repeated full-storage scans when clean. */
  const maybeHasLocalStops = useRef<{ sessionId: string; dirty: boolean }>({ sessionId: session.id, dirty: true });
  const markLocalStopsDirty = () => {
    maybeHasLocalStops.current = { sessionId: session.id, dirty: true };
  };
  const hasPotentialLocalStops = () => maybeHasLocalStops.current.sessionId !== session.id || maybeHasLocalStops.current.dirty;
  const stops = control.current?.stops;
  const stopReceiptKey = useMemo(() => {
    if (!stops) return undefined;
    if (!stops.length) return '';
    let key = '';
    for (const { requestId, state } of stops) key += `${requestId}:${state};`;
    return key;
  }, [stops]);
  const locallyStopping = store.get().interrupting;
  const clearLocalStop = (requestId: string, forget: boolean, withdrawn = false) => {
    const pending = localStop.current;
    if (!pending || pending.sessionId !== session.id || pending.requestId !== requestId) return;
    if (forget && pending.key) {
      try { localStorage.removeItem(pending.key); } catch { /* The original request can safely be replayed. */ }
    }
    localStop.current = undefined;
    pending.onWithdrawn?.(withdrawn);
    if (tracking.sessionId !== session.id) return;
    store.set({ interrupting: false });
    if (pending.runId) setRunActionPending(store, pending.runId, false);
  };
  const trackStop = (key: string, body: { requestId: string }, runId?: string, onWithdrawn?: (withdrawn: boolean) => void) => {
    const saved = JSON.stringify(body);
    // perf-rules: allow stop receipt is read back and a failed quota write must surface to the user
    localStorage.setItem(key, saved);
    if (localStorage.getItem(key) !== saved) throw new Error(i18n._(msg`无法保存待发送消息，请检查浏览器存储空间`));
    markLocalStopsDirty();
    localStop.current = { sessionId: session.id, requestId: body.requestId, key, runId, onWithdrawn };
    store.set({ interrupting: true });
    if (runId) setRunActionPending(store, runId, true);
    const recorded = control.current?.stops?.find(receipt => receipt.requestId === body.requestId);
    if (recorded && recorded.state !== 'pending') clearLocalStop(body.requestId, true, recorded.state === 'input_retracted');
  };
  useEffect(() => {
    const receipts = control.current?.stops;
    if (!receipts?.length) return;
    const canCleanStorage = hasPotentialLocalStops();
    const sessionKey = `riffet.stop.${session.id}`;
    for (const receipt of receipts) {
      if (receipt.state === 'pending') continue;
      clearLocalStop(receipt.requestId, true, receipt.state === 'input_retracted');
      if (!canCleanStorage) continue;
      const keys = [sessionKey, ...(receipt.runId ? [`${sessionKey}.cancel.${receipt.runId}`] : []),
        ...(receipt.replacementRunId ? [`${sessionKey}.${receipt.replacementRunId}`] : [])];
      for (const key of keys) {
        try {
          const saved = localStorage.getItem(key);
          if (saved && (JSON.parse(saved) as { requestId?: string }).requestId === receipt.requestId) localStorage.removeItem(key);
        } catch { /* Storage failures do not affect the published result. */ }
      }
    }
  }, [session.id, stopReceiptKey]);
  useEffect(() => () => {
    if (localStop.current?.sessionId !== session.id) return;
    localStop.current.onWithdrawn?.(false);
    localStop.current = undefined;
  }, [session.id]);
  useEffect(() => {
    replayedStops.current.clear();
  }, [session.id, connected]);
  useEffect(() => {
    const receipts = control.current?.stops;
    if (!connected || !receipts || !hasPotentialLocalStops() || store.get().interrupting || receipts.some(receipt => receipt.state === 'pending')) return;
    const prefix = `riffet.stop.${session.id}`;
    let found = false;
    try {
      for (let index = 0; index < localStorage.length; index++) {
        const key = localStorage.key(index);
        if (!key || key !== prefix && !key.startsWith(`${prefix}.`)) continue;
        found = true;
        const saved = localStorage.getItem(key);
        if (!saved) continue;
        const stop = JSON.parse(saved) as NativeStopRequest | NativeRunStopRequest;
        if (!stop.requestId || replayedStops.current.has(stop.requestId) || receipts.some(receipt => receipt.requestId === stop.requestId)) continue;
        const suffix = key.slice(prefix.length + 1);
        const withdrawal = suffix.startsWith('cancel.');
        const runId = withdrawal ? suffix.slice('cancel.'.length) : suffix;
        replayedStops.current.add(stop.requestId);
        trackStop(key, stop, runId || undefined);
        const replay = !runId ? api.cancelSession(session.id, stop, true)
          : withdrawal ? api.cancelNativeRun(session.id, runId, stop.requestId)
            : api.sendQueuedNativeRunNow(session.id, runId, stop as NativeStopRequest, true);
        void replay.catch(error => {
          if (!control.current?.stops?.some(receipt => receipt.requestId === stop.requestId)) {
            clearLocalStop(stop.requestId, !lostStopResponse(error, true));
          }
        });
        break;
      }
      if (!found) maybeHasLocalStops.current = { sessionId: session.id, dirty: false };
    } catch { /* The original saved request remains available to retry. */ }
  }, [session.id, connected, stopReceiptKey, locallyStopping]);
  const stopInProgress = () => store.get().interrupting || control.current?.stops?.some(item => item.state === 'pending');
  const stopTarget = (requireTargeted = true): NativeStopRequest => {
    const supported = requireTargeted ? capabilities?.supportsTargetedStop : capabilities?.supportsInterrupt;
    if (supported === false) throw new Error(i18n._(msg`服务器版本过旧，请更新后重试`));
    const active = store.get().status.activeTurn;
    const nativeSessionId = active?.nativeSessionId ?? session.nativeSessionId;
    const terminal = session.terminalId ? stores?.lists.get().terminals.find(item => item.id === session.terminalId) : undefined;
    const binding = control.current?.terminalBinding ?? (terminal && { terminalId: terminal.id, terminalEpoch: terminal.epoch });
    if (!nativeSessionId || session.terminalId && !binding) throw new Error(i18n._(msg`状态更新中，请稍后再试`));
    return { requestId: newId(), nativeSessionId, ...(active ? { turnId: active.turnId } : {}), ...binding };
  };
  const isOfflineNow = useCallback(() => {
    const serverState = stores ? readServerAvailability(stores.lists.get(), { objectId: session.id }) : undefined;
    if (serverState?.offline) return serverState;
    const { connected, statusKnown } = store.get();
    if (statusKnown && !connected) return { offline: true, entryOffline: false, peerOffline: false };
    return undefined;
  }, [stores, session.id, store]);
  const offlineSendMessage = (offline: { serverName?: string }) => offline.serverName
    ? i18n._(msg`${offline.serverName} 离线，重连后可发送`)
    : i18n._(msg`服务器离线，重连后可发送`);
  const offlineActionMessage = (offline: { serverName?: string }) => offline.serverName
    ? i18n._(msg`${offline.serverName} 离线，请稍后重试`)
    : i18n._(msg`服务器离线，请稍后重试`);
  const updateRun = useCallback((run: Run) => {
    if (tracking.sessionId !== session.id || run.sessionId !== session.id) return;
    updateRuns(store, tracking, (current) => mergeRun(current, run));
  }, [session.id, store, tracking]);

  const rejectSubmission = useCallback((entry: NativeSendOutboxEntry, error: unknown) => {
    const { uncertainReason: _uncertain, ...base } = entry;
    const rejected = { ...base, failure: nativeSubmissionFailure(error) };
    try { saveNativeSendRequest(rejected, true); } catch { /* The original submission stays recoverable if storage is blocked. */ }
    updateRun(optimisticRun(session, rejected.body, rejected.createdAt, false, rejected));
  }, [session, updateRun]);

  const markSubmissionUncertain = useCallback((entry: NativeSendOutboxEntry, error: unknown) => {
    const uncertainEntry = { ...entry, uncertainReason: nativeSubmissionFailure(error) };
    try { saveNativeSendRequest(uncertainEntry, true); } catch { /* Keep the original outbox entry intact. */ }
    if (tracking.sessionId === session.id) updateRuns(store, tracking, (current) => mergeRun(current, optimisticRun(session, uncertainEntry.body, uncertainEntry.createdAt, true, uncertainEntry)));
  }, [session, store, tracking]);

  const submitPrompt = useCallback(async (text: string, attachments: Attachment[], references: PromptContextReference[], steerTarget?: NativeTurnTarget & { ownerRunId?: string }, sourceRun?: Run, onStored?: (commandId: string) => boolean, requestWorkbenchConnection?: RequestWorkbenchConnection, expectedConfigRevision = session.configRevision ?? 0) => {
    const prompt = text.trim();
    if (!prompt || tracking.sendInFlight || stopInProgress() || store.get().runs.some((run) => runAllows(run, 'retry')) || tracking.sessionId !== session.id) return false;
    const offline = isOfflineNow();
    if (offline) {
      latest.current.onError(offlineSendMessage(offline));
      return false;
    }
    const { connected, status } = store.get();
    if (steerTarget && (!connected || status.connection?.state && status.connection.state !== 'connected' || status.phase !== 'busy' || status.interaction || store.get().runs.some(holdsUnconfirmed))) { latest.current.onError(i18n._(msg`暂时无法补充当前任务，输入已保留`)); return false; }
    if (sourceRun && (!inQueue(sourceRun, control.current) || listNativeSendRequests(session.id).some(entry => entry.sourceRunId === sourceRun.id && !nativeOutboxFailure(entry)))) return false;
    const body: NativeMessageInput = {
      commandId: newId(),
      text: prompt,
      ...(sourceRun?.native ? { attachments: sourceRun.native.input.attachmentIds.map(id => ({ id })), context: sourceRun.native.input.context, ...(sourceRun.native.input.references ? { references: sourceRun.native.input.references } : {}), ...(sourceRun.native.input.agents ? { agents: sourceRun.native.input.agents } : {}) } : { ...(attachments.length ? { attachments: attachments.map(({ id }) => ({ id })) } : {}),
      ...messageContext(references) }),
      ...(steerTarget ? {} : { expectedConfigRevision }),
    };
    const entry: NativeSendOutboxEntry = { sessionId: session.id, body, createdAt: new Date().toISOString(), ...(sourceRun ? { sourceRunId: sourceRun.id } : {}), ...(steerTarget ? { version: 2 as const, steerTarget: { nativeSessionId: steerTarget.nativeSessionId, turnId: steerTarget.turnId }, ownerRunId: steerTarget.ownerRunId } : {}) };
    try { saveNativeSendRequest(entry); }
    catch (error) { latest.current.onError(errorMessage(error, i18n._(msg`无法保存待发送消息，请检查浏览器存储空间`))); return false; }
    tracking.sendInFlight = true;
    tracking.inFlightCommandId = body.commandId;
    store.set({ sending: true });
    updateRuns(store, tracking, (current) => mergeRun(current, optimisticRun(session, body, entry.createdAt, false, entry)));
    try {
      if (onStored && !onStored(body.commandId)) throw new HttpError(409, i18n._(msg`草稿无法保存到浏览器，刷新后会丢失`), 'CLIENT_DRAFT_NOT_PERSISTED');
      // Keep the draft/outbox handoff synchronous even when the appearance
      // channel needs to open a new connection before the POST.
      const connection = requestWorkbenchConnection && await requestWorkbenchConnection();
      const accepted = await submitNativeSendRequest(entry, connection);
      removeNativeSendRequest(session.id, body.commandId);
      if (tracking.sessionId === session.id) updateRuns(store, tracking, (current) => mergeRun(settleQueuedSource(current, sourceRun?.id), accepted));
      if (steerTarget && runFailed(accepted)) return !canRestoreUnsentRun(accepted);
      if (steerTarget && steerQueuedInstead(accepted) && tracking.sessionId === session.id) latest.current.onError(steerQueuedNotice());
      return true;
    } catch (error) {
      const received = tracking.sessionId === session.id
        ? store.get().runs.find(run => run.commandId === body.commandId && run.native?.fingerprint !== 'client-pending')
        : undefined;
      if (received) {
        // The stream can acknowledge this exact command before its POST loses the response.
        // It is already accepted; keep that receipt and clear the submitted draft normally.
        removeNativeSendRequest(session.id, body.commandId);
        if (sourceRun) updateRuns(store, tracking, current => settleQueuedSource(current, sourceRun.id));
        if (steerTarget && runFailed(received)) return !canRestoreUnsentRun(received);
        if (steerTarget && steerQueuedInstead(received)) latest.current.onError(steerQueuedNotice());
        return true;
      }
      if (!isUncertainRequest(error)) {
        rejectSubmission(entry, error);
        return true;
      }
      markSubmissionUncertain(entry, error);
      // The saved submission owns this input even when the HTTP response is lost.
      return true;
    } finally {
      tracking.sendInFlight = false;
      tracking.inFlightCommandId = undefined;
      if (tracking.sessionId === session.id) store.set({ sending: false });
    }
  }, [session, store, tracking, latest, isOfflineNow, rejectSubmission, markSubmissionUncertain]);

  useEffect(() => {
    let active = true;
    // Look up saved identities exactly. A missing recent-list row never authorizes a resend.
    for (const entry of listNativeSendRequests(session.id)) {
      if (nativeOutboxFailure(entry)) continue;
      void api.runs(session.id, entry.body.commandId).then(matches => {
        const match = matches.find(item => item.sessionId === session.id && item.commandId === entry.body.commandId);
        if (!active || tracking.sessionId !== session.id || !match) return;
        removeNativeSendRequest(session.id, entry.body.commandId);
        updateRuns(store, tracking, current => mergeRun(settleQueuedSource(current, entry.sourceRunId), match));
      }).catch(error => {
        if (!active || tracking.sessionId !== session.id) return;
        if (isPersistedCommandRejection(error, entry.body.commandId)) rejectSubmission(entry, error);
      });
    }
    const changed = (event: StorageEvent) => {
      const stopPrefix = `riffet.stop.${session.id}`;
      if (event.key === null || event.key === stopPrefix || event.key.startsWith(`${stopPrefix}.`)) {
        markLocalStopsDirty();
      }
      if (!event.key?.startsWith('riffet.outbox.v1.')) return;
      const entries = listNativeSendRequests(session.id);
      const commands = new Set(entries.map(entry => entry.body.commandId));
      updateRuns(store, tracking, current => entries.reduce((runs, entry) => mergeRun(runs,
        optimisticRun(session, entry.body, entry.createdAt, entry.body.commandId !== tracking.inFlightCommandId, entry)),
      current.filter(run => run.native?.fingerprint !== 'client-pending' || !runStatusIn(run, 'send_failed') || commands.has(run.commandId))));
    };
    window.addEventListener('storage', changed);
    return () => { active = false; window.removeEventListener('storage', changed); };
  }, [session.id, store, tracking]);

  const send = useCallback((text: string, attachments: Attachment[], references: PromptContextReference[], onStored?: (commandId: string) => boolean, requestWorkbenchConnection?: RequestWorkbenchConnection, expectedConfigRevision?: number) => submitPrompt(text, attachments, references, undefined, undefined, onStored, requestWorkbenchConnection, expectedConfigRevision), [submitPrompt]);

  const steer = useCallback((text: string, attachments: Attachment[], references: PromptContextReference[], onStored?: () => boolean) => {
    const target = store.get().status.activeTurn;
    if (!target) { latest.current.onError(i18n._(msg`任务已结束或状态更新中，请稍后重试`)); return Promise.resolve(false); }
    return submitPrompt(text, attachments, references, target, undefined, onStored);
  }, [store, latest, submitPrompt]);

  const steerQueued = useCallback((run: Run) => {
    const current = store.get().runs.find(item => item.id === run.id);
    const target = store.get().status.activeTurn;
    if (!current || !target) return Promise.resolve(false);
    return submitPrompt(current.native?.input.text ?? current.prompt, [], [], target, current);
  }, [store, submitPrompt]);
  const hasPendingQueuedSteer = useCallback((runId: string) => listNativeSendRequests(session.id).some(entry => entry.sourceRunId === runId && !nativeOutboxFailure(entry)), [session.id]);

  const sendQueuedNow = useCallback(async (run: Run) => {
    const current = store.get().runs.find((item) => item.id === run.id);
    if (hasPendingQueuedSteer(run.id) || !current || !inQueue(current, control.current) || tracking.sendInFlight || stopInProgress() || store.get().runActionIds.has(run.id) || tracking.sessionId !== session.id
      || store.get().runs.some((item) => runAllows(item, 'retry'))) return;
    const key = `riffet.stop.${session.id}.${run.id}`;
    let stop: NativeStopRequest | undefined;
    const streamed = control.current?.stops !== undefined;
    try {
      // Promote the server's accepted run: its prompt, attachments and command ID stay intact.
      const saved = localStorage.getItem(key);
      stop = saved ? JSON.parse(saved) as NativeStopRequest : stopTarget();
      trackStop(key, stop, run.id);
      const updated = await api.sendQueuedNativeRunNow(session.id, run.id, stop, streamed);
      if (!streamed) {
        clearLocalStop(stop.requestId, true);
        updateRun(updated);
      }
    } catch (error) {
      const uncertain = lostStopResponse(error, streamed);
      if (stop && !control.current?.stops?.some(item => item.requestId === stop?.requestId)) clearLocalStop(stop.requestId, !uncertain);
      if ((!uncertain || !stop) && tracking.sessionId === session.id) latest.current.onError(errorMessage(error, i18n._(msg`无法停止并发送，排队消息已保留`)));
    }
  }, [session, store, tracking, latest, updateRun, hasPendingQueuedSteer, capabilities, stores]);

  const retryNativeRun = useCallback(async (run: Run, requestWorkbenchConnection?: RequestWorkbenchConnection) => {
    if (!runAllows(run, 'retry') || stopInProgress() || store.get().runActionIds.has(run.id) || tracking.sessionId !== session.id) return;
    const offline = isOfflineNow();
    if (offline) { latest.current.onError(offlineActionMessage(offline)); return; }
    const entry = listNativeSendRequests(session.id).find((item) => item.body.commandId === run.commandId);
    if (!entry) { latest.current.onError(i18n._(msg`原消息不可用，无法重试`)); return; }
    if (nativeOutboxFailure(entry)) {
      updateRun(optimisticRun(session, entry.body, entry.createdAt, false, entry));
      return;
    }
    setRunActionPending(store, run.id, true);
    const streamedStop = entry.mode === 'interrupt' && control.current?.stops !== undefined ? entry.body.stop : undefined;
    if (streamedStop) {
      localStop.current = { sessionId: session.id, requestId: streamedStop.requestId, runId: run.id };
      store.set({ interrupting: true });
    }
    try {
      // The explicit retry can be the first POST the server receives. A duplicate
      // command returns its original receipt without changing its workbench binding.
      const connection = requestWorkbenchConnection && !entry.steerTarget && entry.version === undefined && !entry.sourceRunId && !entry.mode
        ? await requestWorkbenchConnection() : undefined;
      if (tracking.sessionId !== session.id) return;
      const accepted = await submitNativeSendRequest(entry, connection, Boolean(streamedStop));
      removeNativeSendRequest(session.id, entry.body.commandId);
      if (streamedStop) return;
      if (tracking.sessionId === session.id) {
        updateRuns(store, tracking, current => mergeRun(settleQueuedSource(current, entry.sourceRunId), accepted));
        if (entry.steerTarget && steerQueuedInstead(accepted)) latest.current.onError(steerQueuedNotice());
      }
    } catch (error) {
      if (streamedStop && !control.current?.stops?.some(item => item.requestId === streamedStop.requestId)) clearLocalStop(streamedStop.requestId, false);
      const received = tracking.sessionId === session.id
        ? store.get().runs.find(item => item.commandId === entry.body.commandId && item.native?.fingerprint !== 'client-pending')
        : undefined;
      if (received) {
        removeNativeSendRequest(session.id, entry.body.commandId);
        if (entry.sourceRunId) updateRuns(store, tracking, current => settleQueuedSource(current, entry.sourceRunId));
        if (entry.steerTarget && steerQueuedInstead(received)) latest.current.onError(steerQueuedNotice());
        return;
      }
      if (!isUncertainRequest(error)) {
        rejectSubmission(entry, error);
      } else {
        markSubmissionUncertain(entry, error);
      }
    } finally {
      if (!streamedStop && tracking.sessionId === session.id) setRunActionPending(store, run.id, false);
    }
  }, [session, store, tracking, latest, isOfflineNow, rejectSubmission, markSubmissionUncertain, updateRun]);

  const cancelNativeRun = useCallback(async (run: Run, stream = true): Promise<boolean> => {
    if (hasPendingQueuedSteer(run.id) || stopInProgress() || store.get().runActionIds.has(run.id) || tracking.sessionId !== session.id) return false;
    const offline = isOfflineNow();
    if (offline) { latest.current.onError(offlineActionMessage(offline)); return false; }
    const streamed = stream && control.current?.stops !== undefined;
    const key = `riffet.stop.${session.id}.cancel.${run.id}`;
    let requestId: string | undefined;
    const fail = (error: unknown) => {
      const uncertain = lostStopResponse(error, streamed);
      if (requestId && !control.current?.stops?.some(item => item.requestId === requestId)) clearLocalStop(requestId, !uncertain);
      if ((!streamed || !uncertain || !requestId) && tracking.sessionId === session.id) latest.current.onError(errorMessage(error, i18n._(msg`无法取消排队消息`)));
      return false;
    };
    try {
      if (streamed) {
        const saved = localStorage.getItem(key);
        requestId = saved ? (JSON.parse(saved) as { requestId: string }).requestId : newId();
        let resolve!: (withdrawn: boolean) => void;
        const settled = new Promise<boolean>(done => { resolve = done; });
        trackStop(key, { requestId }, run.id, resolve);
        void api.cancelNativeRun(session.id, run.id, requestId).catch(fail);
        return settled;
      }
      setRunActionPending(store, run.id, true);
      const updated = await api.cancelNativeRun(session.id, run.id);
      removeNativeSendRequest(session.id, run.commandId);
      if (tracking.sessionId === session.id) updateRun(updated);
      return runStatusIn(updated, 'cancelled');
    } catch (error) {
      return fail(error);
    } finally {
      if (!streamed && tracking.sessionId === session.id) setRunActionPending(store, run.id, false);
    }
  }, [session.id, store, tracking, latest, updateRun, hasPendingQueuedSteer, isOfflineNow]);

  const recoverNativeRun = useCallback(async (run: Run) => {
    if (run.sessionId !== session.id || !run.native || !canRestoreUnsentRun(run) || store.get().runActionIds.has(run.id) || tracking.sessionId !== session.id) return;
    setRunActionPending(store, run.id, true);
    try {
      const entry = listNativeSendRequests(session.id).find(item => item.body.commandId === run.commandId);
      if (entry && !nativeOutboxFailure(entry)) throw new Error(i18n._(msg`暂时无法确认是否已发送，请先检查状态`));
      const sourceRunId = run.native.sourceRunId ?? entry?.sourceRunId;
      const offline = isOfflineNow();
      if (offline && (sourceRunId || run.native.input.attachmentIds.length)) { latest.current.onError(offlineActionMessage(offline)); return; }
      const attachments = await Promise.all(run.native.input.attachmentIds.map(id => api.attachmentMetadata(id)));
      if (tracking.sessionId !== session.id) return;
      if (sourceRunId) {
        // A refused conversion leaves its original queue entry intact. Re-read it before
        // restoring a second sendable copy; a stale local row is not proof of cancellation.
        const snapshot = await api.runs(session.id);
        if (tracking.sessionId !== session.id) return;
        const accepted = snapshot.find(item => item.commandId === run.commandId);
        if (accepted && !canRestoreUnsentRun(accepted)) throw new Error(i18n._(msg`消息可能已执行，无法恢复为新消息`));
        const source = snapshot.find(item => item.id === sourceRunId);
        if (source && !runStatusIn(source, 'cancelled', 'stopped')) {
          if (!runStatusIn(source, 'queued') || isSteerRun(source) || !await cancelNativeRun(source, false)) throw new Error(i18n._(msg`无法取回排队消息，请检查状态后重试`));
        } else if (!source) {
          // /runs is a recent window plus unfinished work. Absence alone does not prove deletion.
          if (hasPendingQueuedSteer(sourceRunId)) throw new Error(i18n._(msg`暂时无法确认是否已发送，请先检查状态`));
          try {
            const updated = await api.cancelNativeRun(session.id, sourceRunId);
            if (tracking.sessionId === session.id) updateRun(updated);
            if (updated.state !== 'cancelled') throw new Error(i18n._(msg`原排队消息可能已经执行，不能恢复为新消息`));
          } catch (error) {
            if (!(error instanceof HttpError && error.status === 404 && error.code === 'RUN_NOT_FOUND')) throw error;
          }
        }
      }
      if (tracking.sessionId !== session.id) return;
      const current = store.get().runs.find(item => item.commandId === run.commandId);
      if (current && !canRestoreUnsentRun(current)) return;
      return { text: run.native.input.text, attachments, context: restoreContext({ context: run.native.input.context, references: run.native.input.references, agents: run.native.input.agents }, run), onPersisted: () => {
        removeNativeSendRequest(session.id, run.commandId);
        if (tracking.sessionId === session.id && run.native?.fingerprint === 'client-pending') updateRuns(store, tracking, current => current.filter(item => item.id !== run.id));
      } };
    } catch (error) {
      if (tracking.sessionId === session.id) latest.current.onError(errorMessage(error, i18n._(msg`无法恢复内容，消息已保留`)));
    } finally {
      if (tracking.sessionId === session.id) setRunActionPending(store, run.id, false);
    }
  }, [session.id, store, tracking, latest, cancelNativeRun, hasPendingQueuedSteer, updateRun, isOfflineNow]);

  const checkNativeRun = useCallback(async (run: Run): Promise<NativeRunRecovery | undefined> => {
    if (store.get().runActionIds.has(run.id) || tracking.sessionId !== session.id) return undefined;
    const offline = isOfflineNow();
    if (offline) { latest.current.onError(offlineActionMessage(offline)); return undefined; }
    setRunActionPending(store, run.id, true);
    try {
      if (capabilities?.supportsRecovery === false) throw new Error(i18n._(msg`服务器版本过旧，请更新后重试`));
      let accepted = run;
      if (run.native?.fingerprint === 'client-pending') {
        let matches: Run[];
        try {
          matches = await api.runs(session.id, run.commandId);
        } catch (error) {
          if (tracking.sessionId !== session.id) return undefined;
          if (isPersistedCommandRejection(error, run.commandId)) {
            const entry = listNativeSendRequests(session.id).find(item => item.body.commandId === run.commandId);
            if (entry) {
              rejectSubmission(entry, error);
              return undefined;
            }
          }
          throw error;
        }
        if (tracking.sessionId !== session.id) return undefined;
        // A stream receipt can replace the local copy while the query is still returning an empty list.
        const match = matches.find(item => item.sessionId === session.id && item.commandId === run.commandId)
          ?? store.get().runs.find(item => item.sessionId === session.id && item.commandId === run.commandId && item.native && item.native.fingerprint !== 'client-pending');
        // Absence never permits a new identity or a second editable draft, but tell the user clearly
        // instead of failing silently.
        if (!match) {
          toast.info(i18n._(msg`服务端未收到该消息，可重试发送`));
          return undefined;
        }
        accepted = match;
        removeNativeSendRequest(session.id, run.commandId);
        updateRun(accepted);
      }
      const result = await api.checkNativeRun(session.id, accepted.id);
      if (tracking.sessionId !== session.id) return undefined;
      updateRun(result.run);
      setRecoveries(current => ({ ...current, [result.run.id]: result }));
      return result;
    } catch (error) {
      if (tracking.sessionId === session.id) latest.current.onError(errorMessage(error, i18n._(msg`无法检查状态，请稍后重试`)));
      return undefined;
    } finally {
      if (tracking.sessionId === session.id) setRunActionPending(store, run.id, false);
    }
  }, [session.id, store, tracking, latest, updateRun, isOfflineNow, capabilities]);

  const continueNativeRun = useCallback(async (run: Run) => {
    const recovery = recoveries[run.id];
    if (!recovery?.canContinue || store.get().runActionIds.has(run.id) || tracking.sessionId !== session.id) return;
    const offline = isOfflineNow();
    if (offline) { latest.current.onError(offlineActionMessage(offline)); return; }
    setRunActionPending(store, run.id, true);
    try {
      updateRun(await api.resolveNativeRun(session.id, run.id, recovery.queuedRunIds));
      setRecoveries(current => { const next = { ...current }; delete next[run.id]; return next; });
    } catch (error) {
      if (tracking.sessionId === session.id) {
        if (error instanceof HttpError && (error.code === 'NATIVE_QUEUE_CHANGED' || error.code === 'NATIVE_RECOVERY_UNSAFE')) {
          setRecoveries(current => { const next = { ...current }; delete next[run.id]; return next; });
          const fresh = await api.checkNativeRun(session.id, run.id).catch(() => undefined);
          if (fresh && tracking.sessionId === session.id) {
            updateRun(fresh.run);
            setRecoveries(current => ({ ...current, [fresh.run.id]: fresh }));
          }
        }
        latest.current.onError(errorMessage(error, i18n._(msg`无法继续对话，请重新检查状态`)));
      }
    } finally {
      if (tracking.sessionId === session.id) setRunActionPending(store, run.id, false);
    }
  }, [session.id, store, tracking, latest, updateRun, recoveries, isOfflineNow]);

  const keys = useCallback(async (list: string[]) => {
    try { await api.nativeKeys(session.id, list); }
    catch (error) { latest.current.onError(errorMessage(error, i18n._(msg`无法发送按键`))); }
  }, [session.id, store, tracking, latest]);

  const cancel = useCallback(async () => {
    if (stopInProgress() || tracking.sessionId !== session.id) return;
    const offline = isOfflineNow();
    if (offline) { latest.current.onError(offlineActionMessage(offline)); return; }
    const key = `riffet.stop.${session.id}`;
    let target: NativeStopRequest | NativeRunStopRequest | undefined;
    try {
      const saved = localStorage.getItem(key);
      const { runs, status } = store.get();
      const run = startingStopRun(runs, status, control.current, tracking.initialRun);
      target = saved ? JSON.parse(saved) as NativeStopRequest | NativeRunStopRequest
        : run ? { requestId: newId(), commandId: run.commandId } : stopTarget(false);
      trackStop(key, target);
      const result = await api.cancelSession(session.id, target, true);
      if (!result.accepted) {
        clearLocalStop(target.requestId, true);
        if (result.run) updateRun(result.run);
      }
    } catch (error) {
      const uncertain = lostStopResponse(error, control.current?.stops !== undefined);
      if (target && !control.current?.stops?.some(item => item.requestId === target?.requestId)) clearLocalStop(target.requestId, !uncertain);
      if ((!uncertain || !target) && tracking.sessionId === session.id) {
        const oldServer = target && 'commandId' in target && error instanceof HttpError && error.code === 'NATIVE_STOP_TARGET_REQUIRED';
        latest.current.onError(oldServer ? i18n._(msg`服务器版本过旧，请更新后重试`)
          : errorMessage(error, i18n._(msg({ message: '无法停止', context: 'session-stop-failed' }))));
      }
    }
  }, [session, store, tracking, latest, updateRun, isOfflineNow, capabilities, stores]);
  useEffect(() => onSessionCommand(session.id, (command) => { if (command === 'stop') void cancel(); }), [session.id, cancel]);

  return { send, steer, steerQueued, hasPendingQueuedSteer, sendQueuedNow, retryNativeRun, cancelNativeRun, recoverNativeRun, checkNativeRun, continueNativeRun, recoveries, keys, cancel };
}
