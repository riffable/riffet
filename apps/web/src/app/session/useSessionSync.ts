import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { t } from '@lingui/core/macro';
import type { NativeActivity, NativeBackendCapabilities, NativeInteraction, NativeInteractionResponse, NativeInteractionResult, NativeStatus, LaneFind, Run, RunMetrics, Session, SessionControlSnapshot, SessionOutputsSummary, SyncLane, TimelineRow, TurnOutlineV3 } from '@contracts';
import { api, listNativeSendRequests, removeNativeSendRequest } from '@/lib/api';
import { createStore, useStore } from '@/lib/store';
import { confirmSessionGone } from '@/lib/session-deletion';
import { browserCache, browserRuntimePool, documentVisibility } from '@/sync/browser';
import type { SyncCache } from '@/sync/cache';
import type { ControlFrame, LaneOutline, LaneSync } from '@/sync/lane';
import type { SyncTransport } from '@/sync/protocol';
import { timelineItems, withLocalOutbox } from '@/sync/rows';
import { SessionSync, type SessionSyncState } from '@/sync/session';
import type { TimelineItem } from './model';
import type { Turn } from './TurnRail';
import { isLocalCopy, keepsInlineReceipt, mergeRun, OutboxHandoff, settleLocalCopies, snapshotWithLocalOutbox } from './nativeOutbox';
import { startingStopRun, useNativeRunCommands } from './nativeRunCommands';
import { absorbRunMetrics, blankNativeSession, createNativeSessionStore, updateRuns, type NativeSessionLatest, type NativeSessionTracking } from './nativeSessionStore';
import { createWarmSessionView, dropWarmSessionView, getWarmSessionView, resetWarmSessionView, writeLaneToolSummaries, writeToolSummaries } from './sessionViewCache';
import { useStable } from './stable';
import type { SubagentBrief } from './subagents';
import { timelineTurnKeys } from './timelineTurns';
import { TurnCompletionNotifications } from './turnCompletionNotifications';
import type { EarlierLoad } from './useEarlierHistory';
import { holdsUnconfirmed, runAllows, runStatusIn } from '../../../../../packages/timeline/src/standing';

interface Options {
  onSessionChanged: (session: Session) => void;
  onError: (message: string) => void;
  notificationsEnabled: boolean;
  initialRun?: Run;
  capabilities?: NativeBackendCapabilities;
  /** Where the frames come from and where the window is kept; the transcript replay passes its own, the page the browser's. */
  source?: { transport: SyncTransport; cache?: SyncCache };
}

/** Paging, jumping and the server's own row texts: what a conversation view reads of the sync engine beyond its rows and runs. */
export interface SyncExtras {
  /** The rows were moved away from the conversation's end (paged up past the window, or jumped); more load on the way down. */
  hasMoreLater: boolean;
  loadingLater: boolean;
  loadLater: () => Promise<EarlierLoad>;
  /** Which end of the rows the reader is nearer to: the end a full window keeps. */
  readerAtEnd: (atEnd: boolean) => void;
  /** Back to the newest rows. */
  jumpToLatest: (signal?: AbortSignal) => Promise<boolean>;
  /** Replaces the rows around an outline turn, returning its loaded prompt row key. */
  loadTurn: (key: string, signal?: AbortSignal) => Promise<string | false>;
  /** Fetches the whole of a row the server sent cut to a preview. */
  expandRow: (key: string) => Promise<boolean>;
  /** 会话内查找 over the whole main lane; undefined when only the held rows can be counted. */
  findInLane: (query: string, signal?: AbortSignal) => Promise<LaneFind | undefined>;
  /** Replaces the rows with those around [pos], for a find hit the rows do not hold. */
  loadPlace: (pos: number, signal?: AbortSignal) => Promise<boolean>;
  /** Background tasks still running, as the server's control frames report them. */
  activities: NativeActivity[];
  /** Server-aggregated net file outputs for the whole conversation; undefined on older servers. */
  outputs?: SessionOutputsSummary;
}

/** What the transcript reads of the engine, published at most once per frame. */
interface SyncView { rows: readonly TimelineRow[]; resetVersion: number; hasBefore: boolean; hasAfter: boolean; loadingAfter: boolean; activities: NativeActivity[]; linkedActivities: readonly NativeActivity[]; summaryBriefs: ReadonlyMap<string, SubagentBrief>; outline: LaneOutline; outputs?: SessionOutputsSummary; generation?: string; resumable: boolean; control?: SessionControlSnapshot }
const EMPTY_ACTIVITIES: readonly NativeActivity[] = [];
// perf-rules: allow empty shared ReadonlyMap sentinel, never mutated
const EMPTY_BRIEFS: ReadonlyMap<string, SubagentBrief> = new Map();
const blankView = (): SyncView => ({ rows: [], resetVersion: 0, hasBefore: false, hasAfter: false, loadingAfter: false, activities: [], linkedActivities: EMPTY_ACTIVITIES, summaryBriefs: EMPTY_BRIEFS, outline: { turnCount: 0, turns: [] }, outputs: undefined, resumable: false, control: undefined });

/** Where an outline turn the rows do not hold stands in the turn list, until its rows are loaded. */
const OUTLINE_TURN = 'outline-turn:';
// perf-rules: allow empty shared ReadonlyMap sentinel, never mutated
const EMPTY_TURN_STATUS: ReadonlyMap<string, TurnOutlineV3['status']> = new Map();

/**
 * Outline status keyed so a timeline turn can find it whether the row carries the folded turn key,
 * the native turn id, or `run:<runId>` before those have been joined.
 */
function turnStatusMap(turns: readonly TurnOutlineV3[]): Map<string, TurnOutlineV3['status']> {
  const map = new Map<string, TurnOutlineV3['status']>();
  for (const turn of turns) {
    if (turn.runId) map.set(`run:${turn.runId}`, turn.status);
    map.set(turn.turnId, turn.status);
  }
  // The folded turn key is what timeline rows carry. It wins over an alias that collides with it.
  for (const turn of turns) map.set(turn.turn, turn.status);
  return map;
}

function sameTurnStatus(left: ReadonlyMap<string, TurnOutlineV3['status']>, right: ReadonlyMap<string, TurnOutlineV3['status']>): boolean {
  if (left.size !== right.size) return false;
  for (const [key, status] of right) if (left.get(key) !== status) return false;
  return true;
}

/**
 * The conversation's user prompts for the rail and outline, in order, under
 * its prompt row's key once that row is loaded, and the loaded turns the outline has not caught up with
 * (a send the server has not echoed yet) after them.
 */
function turnList(outline: readonly TurnOutlineV3[], rows: readonly TimelineRow[], loaded: Turn[]): Turn[] {
  if (!outline.length) return loaded;
  const promptOf = new Map<string, string>();
  for (const row of rows) if (row.kind === 'user' && !promptOf.has(row.turn)) promptOf.set(row.turn, row.key);
  const byKey = new Map(loaded.map((turn) => [turn.key, turn]));
  // Older servers have no explicit user marker; a loaded prompt or a nonempty preview still
  // identifies a user turn. Output-only / task-resume turns do not belong in prompt navigation.
  const listed = outline.filter((turn) => turn.hasUserMessage ?? (promptOf.has(turn.turn) || Boolean(turn.preview?.trim()) || turn.hasAttachments === true)).map((turn) => {
    const key = promptOf.get(turn.turn);
    const preview = turn.preview?.trim() || (turn.hasAttachments ? t`附件` : '');
    const refs = [...new Set([turn.turnId, ...(turn.runId ? [turn.runId] : []), ...(key ? byKey.get(key)?.refs ?? [] : [])])];
    return { turn: turn.turn, key: key ?? `${OUTLINE_TURN}${turn.turn}`, text: (key && byKey.get(key)?.text) || preview, at: (key && byKey.get(key)?.at) || turn.at, refs };
  });
  const seen = new Set(listed.map((turn) => turn.key));
  return [...listed, ...loaded.filter((turn) => !seen.has(turn.key))];
}
type HistoryLoad = NonNullable<NativeStatus['history']>;

/** A disconnected stream cannot vouch for live action targets or fresh rate samples. */
function withoutLive(status: NativeStatus): NativeStatus {
  const { outputRate: _outputRate, activeTurn: _activeTurn, runtimeControl: _runtimeControl, ...rest } = status;
  return rest;
}

/** v3 sends the interaction on its own; the views read it from the status, as before. */
function statusWith(status: NativeStatus, interaction: NativeInteraction | null): NativeStatus {
  const { interaction: _interaction, ...rest } = status;
  return interaction ? { ...rest, interaction } : rest;
}

const liveTasks = (activities: readonly NativeActivity[]) => activities.filter((activity) => activity.kind === 'background_task' && (activity.status === 'running' || activity.status === 'stopping'));
const sameItems = <T>(a: readonly T[], b: readonly T[]) => a.length === b.length && a.every((item, index) => item === b[index]);

function historyLoad(state: SessionSyncState): HistoryLoad {
  if (state.connection === 'outdated') return { state: 'error', message: t`服务器版本过旧` };
  // The server's own error: the stream ended for good, or it goes on while the transcript cannot be read.
  if (state.connection === 'failed' || state.error) return { state: 'error', ...(state.error?.message ? { message: state.error.message } : {}) };
  const history = state.status.history;
  if (history?.state === 'error' || history?.state === 'loading') return history;
  // Cached rows remain readable, but only this connection's confirmed, caught-up read can recover
  // an earlier failure. `loaded` alone also holds while reconnecting or loading fresh history.
  return state.connection === 'open' && state.synced && !state.catchingUp ? { state: 'ready' } : { state: 'loading' };
}

/** One call per animation frame, or per 250ms while hidden, however often it is asked for. */
function coalesced(run: () => void): { schedule: () => void; flush: () => void; cancel: () => void } {
  let frame: number | undefined;
  let timer: number | undefined;
  const cancel = () => {
    if (frame !== undefined) window.cancelAnimationFrame(frame);
    window.clearTimeout(timer);
    frame = timer = undefined;
  };
  const flush = () => { cancel(); run(); };
  const schedule = () => {
    if (frame !== undefined || timer !== undefined) return;
    if (document.visibilityState === 'visible') frame = window.requestAnimationFrame(flush);
    else timer = window.setTimeout(flush, 250);
  };
  return { schedule, flush, cancel };
}

function turnsOf(timeline: readonly TimelineItem[]): Turn[] {
  let missingTurn = false;
  for (const item of timeline) {
    if (item.kind === 'user' && !item.turn) { missingTurn = true; break; }
  }
  const keys = missingTurn ? timelineTurnKeys(timeline as TimelineItem[]) : undefined;
  const seen = new Set<string>();
  const turns: Turn[] = [];
  for (let index = 0; index < timeline.length; index += 1) {
    const item = timeline[index]!;
    if (item.kind !== 'user') continue;
    const turnKey = keys ? keys[index]! : item.turn!;
    if (seen.has(turnKey)) continue;
    seen.add(turnKey);
    const event = item.event as typeof item.event & { nativeTurnId?: string };
    const refs = [event.nativeTurnId, item.run?.id ?? event.runId].filter((ref): ref is string => Boolean(ref));
    turns.push({ key: item.key, text: item.text.trim() || (item.attachments.length ? t`附件` : ''), at: item.event.createdAt, refs });
  }
  return turns;
}

/** First runs of conversations created here whose stream has since synced: opening one again waits for its history like any other. */
const syncedSeeds = new WeakSet<Run>();

/**
 * One conversation over sync v3 (docs/SYNC-V3.md), filled by `SessionSync`. The rows are the server's, adapted to the transcript's
 * items; status, runs, context and metrics come only from control frames. Sending, steering and
 * interactions are the same requests as before (`nativeRunCommands.ts`).
 */
export function useSessionSync(session: Session, { onSessionChanged, onError, notificationsEnabled, initialRun, capabilities, source }: Options, chatActive = true) {
  const firstInitialRun = useRef(initialRun);
  const seedFor = (sessionId: string) => (firstInitialRun.current?.sessionId === sessionId ? firstInitialRun.current : undefined);
  const [store] = useState(() => createNativeSessionStore(snapshotWithLocalOutbox(session, [], seedFor(session.id))));
  const [view] = useState(() => createStore<SyncView>(blankView()));
  const [tracking] = useState<NativeSessionTracking>(() => ({ sessionId: session.id, runsRevision: 0, transcriptKnown: false, initialRun, sendInFlight: false }));
  const latest = useRef<NativeSessionLatest>({ onSessionChanged, onError, notificationsEnabled, title: session.title, chatActive });
  latest.current = { onSessionChanged, onError, notificationsEnabled, title: session.title, chatActive };
  const isolated = Boolean(source);
  const warmView = useMemo(() => (isolated ? createWarmSessionView(session.id) : getWarmSessionView(session.id)), [session.id, isolated]);
  const subagents = warmView.subagents;
  const jobs = warmView.jobs;
  const engine = useRef<SessionSync | undefined>(undefined);
  const state = useStore(store, (current) => current);
  const synced = useStore(view, (current) => current);
  // Which conversation identity the open subagent panels streamed for. The child lanes have their
  // own generations, so a panel is bound to this epoch rather than compared with them; a change
  // releases the old lanes and attaches fresh ones instead of leaving the panel dead.
  const identityEpoch = useRef(0);
  const watchedPanels = useRef(new Set<{ detach: () => void; attach: () => void }>());
  const nativeSessionId = session.nativeSessionId;
  // Control frames can name a new thread before React receives its session prop. An unchanged prop
  // must not undo that identity; a genuinely changed prop is seen by live callbacks before effects.
  const nativeThread = useRef({ prop: nativeSessionId, current: nativeSessionId });
  if (nativeThread.current.prop !== nativeSessionId) nativeThread.current = { prop: nativeSessionId, current: nativeSessionId };
  const syncToolSummaries = useRef<(() => void) | undefined>(undefined);
  const { runs } = state;

  // A layout effect: a copy held in memory is published before the first paint of this conversation.
  useLayoutEffect(() => {
    const seed = seedFor(session.id);
    const cache = source ? source.cache : browserCache();
    Object.assign(tracking, { sessionId: session.id, initialRun: seed, runsRevision: 0, transcriptKnown: false });
    const pooled = source ? undefined : browserRuntimePool().acquire(session.id);
    const sync = pooled
      ? pooled.sync
      : new SessionSync({ sessionId: session.id, transport: source!.transport, cache, visibility: documentVisibility });
    const warm = Boolean(pooled?.warm);
    engine.current = sync;
    let previousPhase: NativeStatus['phase'] | undefined;
    const completions = new TurnCompletionNotifications();
    // Keep only the last aggregate per run until the already scheduled row publish.
    const pendingMetrics = new Map<string, RunMetrics>();
    if (warm) {
      const current = sync.store.get();
      if (current.session) nativeThread.current.current = current.session.nativeSessionId;
      const connected = current.connection === 'open';
      const status = connected ? statusWith(current.status, current.interaction) : withoutLive(statusWith(current.status, current.interaction));
      const echoed = tracking.initialRun ? current.runs.find((run) => run.commandId === tracking.initialRun!.commandId) : undefined;
      if (echoed) tracking.initialRun = echoed;
      const seededRuns = snapshotWithLocalOutbox(session, current.runs, tracking.initialRun, tracking.inFlightCommandId);
      tracking.transcriptKnown = current.loaded;
      store.set((previous) => ({
        ...previous,
        context: current.context ?? cache?.peekContext(session.id),
        metricsByRun: new Map(current.metrics),
        status,
        statusKnown: current.statusKnown || ['retrying', 'failed', 'outdated'].includes(current.connection),
        loaded: current.loaded,
        catchingUp: current.catchingUp,
        connected,
        historyLoad: historyLoad(current),
        runs: seededRuns,
        interrupting: false,
        runActionIds: new Set(),
        history: current.generation ? { generation: current.generation, hasMore: current.hasBefore } : undefined,
        historyStale: false,
        loadingHistory: current.loadingBefore,
        timelineVersion: previous.timelineVersion + 1,
        resetVersion: previous.resetVersion + 1,
      }));
      absorbRunMetrics(store, seededRuns, pendingMetrics);
      previousPhase = status.phase;
      completions.hello(nativeThread.current.current, current.outline.turns, Date.now());
    } else {
      // The usage last reported stands until the hello answers, so the meter does not leave and come back on a switch.
      store.set((current) => ({ ...blankNativeSession(snapshotWithLocalOutbox(session, [], seed)), context: cache?.peekContext(session.id), timelineVersion: current.timelineVersion + 1, resetVersion: current.resetVersion + 1 }));
      view.set(blankView());
    }
    let blockedResetVersion: number | undefined;
    let blockedGeneration: string | undefined;
    let reattachPanels = false;
    let linkedSnapshot: readonly NativeActivity[] = warmView.linkedActivities.size ? [...warmView.linkedActivities.values()] : EMPTY_ACTIVITIES;
    let briefsSnapshot: ReadonlyMap<string, SubagentBrief> = warmView.summaryBriefs.size ? new Map(warmView.summaryBriefs) : EMPTY_BRIEFS;
    const refreshMetaSnapshots = () => {
      linkedSnapshot = warmView.linkedActivities.size ? [...warmView.linkedActivities.values()] : EMPTY_ACTIVITIES;
      briefsSnapshot = warmView.summaryBriefs.size ? new Map(warmView.summaryBriefs) : EMPTY_BRIEFS;
    };

    const syncSummaryIdentity = () => {
      const generation = sync.main.generation;
      const thread = nativeThread.current.current;
      const generationChanged = warmView.summaryGeneration !== generation;
      const threadChanged = Boolean(warmView.summaryThread && warmView.summaryThread !== thread);
      if (generationChanged || threadChanged) {
        // Live callbacks and window hydration cross the same boundary synchronously: detach first,
        // then forget both stores. A later React effect must not erase the new identity's upserts.
        identityEpoch.current += 1;
        for (const panel of watchedPanels.current) panel.detach();
        resetWarmSessionView(warmView);
        refreshMetaSnapshots();
        // Reset leaves the old window on screen. A thread change can also precede its reset; do not
        // seed that window again, even if unrelated live rows change it before its replacement.
        blockedResetVersion = !sync.main.resumable || threadChanged ? sync.store.get().resetVersion : undefined;
        // A page/jump can replace the old window too. Only a new generation vouches for the new
        // thread when its announcement arrived first; neither old live rows nor paging unlock it.
        // A snapshot hello publishes its generation before onControl names its thread. While that
        // snapshot is pending, the reset-version barrier suffices; its new generation is not old.
        blockedGeneration = threadChanged && !generationChanged && sync.main.resumable ? generation : undefined;
        reattachPanels = true;
      }
      warmView.summaryGeneration = generation;
      warmView.summaryThread = thread;
      // Raw upserts and window hydration must pass the same identity barrier, including when
      // another old-generation frame arrives without a second identity change.
      if (!sync.main.resumable || blockedResetVersion === sync.store.get().resetVersion || (blockedGeneration !== undefined && blockedGeneration === generation)) return false;
      blockedResetVersion = undefined;
      return true;
    };
    const attachPanels = () => {
      if (!reattachPanels) return;
      reattachPanels = false;
      for (const panel of watchedPanels.current) panel.attach();
    };
    const hydrateSummaries = () => {
      if (!syncSummaryIdentity()) return;
      let metaChanged = false;
      const summaries = sync.store.get().toolSummaries;
      if (warmView.summaryList !== summaries) {
        warmView.summaryList = summaries;
        if (summaries.length) metaChanged = writeLaneToolSummaries(summaries, warmView) || metaChanged;
      }
      const rows = sync.rows();
      if (warmView.summaryRows !== rows) {
        warmView.summaryRows = rows;
        metaChanged = writeToolSummaries(rows, warmView) || metaChanged;
      }
      if (metaChanged) refreshMetaSnapshots();
      attachPanels();
    };

    const notify = (body: string) => {
      if (!latest.current.notificationsEnabled || document.visibilityState !== 'hidden' || !('Notification' in window) || Notification.permission !== 'granted') return;
      try {
        // The conversation is already the one on screen, so the click only brings the window back; `tag` keeps one conversation from stacking.
        const notification = new Notification('Riffet', { body, tag: session.id });
        notification.onclick = () => { window.focus(); };
      } catch { /* ignore */ }
    };
    const notifyAttention = (status: NativeStatus) => {
      const phase = status.phase;
      const before = previousPhase;
      previousPhase = phase;
      if (!before || before === phase || phase !== 'attention' || sync.store.get().control?.blockage) return;
      const title = latest.current.title;
      notify(status.requiredAction ? t`「${title}」需要你处理`
        : status.interaction ? t`「${title}」需要你在网页中选择` : t`「${title}」需要你在终端里操作`);
    };
    const setRuns = (list: Run[]) => {
      tracking.runsRevision += 1;
      // A created session's first run is a server receipt, not a local copy. Keep it as the inline
      // stand-in until the server's own `user:` row replaces it; `keepsInlineReceipt` drops it once
      // it settles.
      const echoed = tracking.initialRun ? list.find((run) => run.commandId === tracking.initialRun!.commandId) : undefined;
      if (echoed) tracking.initialRun = echoed;
      const next = snapshotWithLocalOutbox(session, list, tracking.initialRun, tracking.inFlightCommandId);
      store.set({ runs: next });
      absorbRunMetrics(store, next, pendingMetrics);
    };
    const control = (frame: ControlFrame) => {
      if (tracking.sessionId !== session.id) return;
      if (frame.type === 'hello' || frame.type === 'session') {
        nativeThread.current.current = frame.session.nativeSessionId;
        hydrateSummaries();
      } else if (frame.type === 'toolSummaries') {
        hydrateSummaries();
      }
      completions.setThread(nativeThread.current.current);
      const completed = frame.type === 'hello'
        ? completions.hello(nativeThread.current.current, frame.outline?.turns ?? [], Date.now())
        // Identity announcements do not imply a new hello. Share the summary generation barrier
        // so a replacement's first confirmed outline baselines it without consuming old frames.
        : frame.type === 'outline' && syncSummaryIdentity()
          && completions.hello(nativeThread.current.current, frame.turns, Date.now());
      if (completed) {
        const title = latest.current.title;
        notify(t`「${title}」已完成`);
      }
      const priorPhase = store.get().status.phase;
      switch (frame.type) {
        case 'hello': {
          const status = statusWith(frame.status, frame.interaction ?? null);
          store.set({ status, statusKnown: true, context: frame.context });
          notifyAttention(status);
          setRuns(Array.isArray(frame.runs) ? frame.runs : []);
          break;
        }
        case 'status': {
          const status = statusWith(frame.status, sync.store.get().interaction);
          store.set({ status, statusKnown: true });
          notifyAttention(status);
          break;
        }
        case 'interaction': store.set((current) => ({ status: statusWith(current.status, frame.interaction ?? null) })); break;
        case 'runs': setRuns(frame.runs); break;
        case 'run': {
          const run = frame.run;
          if (!run || run.sessionId !== session.id) break;
          if (run.commandId && listNativeSendRequests(session.id).some((entry) => entry.body.commandId === run.commandId)) removeNativeSendRequest(session.id, run.commandId);
          if (run.commandId === tracking.initialRun?.commandId) tracking.initialRun = run;
          updateRuns(store, tracking, (current) => mergeRun(current, run));
          absorbRunMetrics(store, [run], pendingMetrics);
          break;
        }
        case 'context': store.set({ context: frame.context }); break;
        case 'metrics': {
          // A turn typed in the CLI has no Run; its receipt names it, as `transcriptTurns` looks it up.
          const runId = frame.runId ?? (frame.nativeMessageId ? `native:${frame.nativeMessageId}` : undefined);
          if (runId && frame.run) pendingMetrics.set(runId, frame.run);
          break;
        }
        case 'session': latest.current.onSessionChanged(frame.session); break;
      }
      // The engine has already dropped a control frame whose revision went backwards. Read that, not the frame.
      // The store subscription has scheduled the outline, outputs and rows for the
      // same paint. Publishing them separately makes the transcript render for each one.
      // When visible and a turn/handoff state change arrives alongside already-landed rows, flush
      // them in the same commit instead of tearing across frames; keep high-frequency frames coalesced.
      const phaseChanged = frame.type === 'status' && store.get().status.phase !== priorPhase;
      const syncFlush = document.visibilityState === 'visible'
        && (frame.type === 'hello' || frame.type === 'runs' || frame.type === 'run' || frame.type === 'control' || phaseChanged);
      if (syncFlush && sync.rows() !== view.get().rows) publish.flush();
      else if (frame.type === 'hello') view.set({ control: sync.store.get().control, outline: sync.store.get().outline, outputs: sync.store.get().outputs, linkedActivities: linkedSnapshot, summaryBriefs: briefsSnapshot });
      else if (frame.type === 'toolSummaries') view.set({ linkedActivities: linkedSnapshot, summaryBriefs: briefsSnapshot });
      else if (frame.type === 'control') view.set({ control: sync.store.get().control });
    };
    const stopControl = sync.subscribeControl(control);
    const stopUpserts = sync.subscribeUpserts((rows) => {
      if (!syncSummaryIdentity()) return;
      if (writeToolSummaries(rows, warmView)) refreshMetaSnapshots();
      attachPanels();
    });
    const stopClosed = sync.subscribeClosed(() => {
      void confirmSessionGone(session.id).then((gone) => {
        if (!gone) return;
        if (!source) browserRuntimePool().drop(session.id);
        dropWarmSessionView(session.id);
      });
    });

    const publish = coalesced(() => {
      if (pendingMetrics.size) absorbRunMetrics(store, [], pendingMetrics);
      const current = sync.store.get();
      const connected = current.connection === 'open';
      tracking.transcriptKnown = current.loaded;
      if (current.synced) { const seed = seedFor(session.id); if (seed) syncedSeeds.add(seed); }
      if (warmView.heightsResetVersion >= 0 && warmView.heightsResetVersion !== current.resetVersion) {
        warmView.heights.clear();
      }
      warmView.heightsResetVersion = current.resetVersion;
      const load = historyLoad(current);
      store.set((previous) => ({
        connected, loaded: current.loaded, catchingUp: current.catchingUp, loadingHistory: current.loadingBefore,
        historyLoad: previous.historyLoad.state === load.state && previous.historyLoad.message === load.message ? previous.historyLoad : load,
        // Until the hello the status is a placeholder; a stream that could not be opened is news too.
        statusKnown: previous.statusKnown || ['retrying', 'failed', 'outdated'].includes(current.connection),
        history: !current.generation ? undefined
          : previous.history?.generation === current.generation && previous.history.hasMore === current.hasBefore ? previous.history
          : { generation: current.generation, hasMore: current.hasBefore },
        ...(previous.connected && !connected ? { status: withoutLive(statusWith(current.status, current.interaction)) } : {}),
      }));
      view.set((previous) => {
        const activities = liveTasks(current.activities);
        return {
          rows: sync.rows(), resetVersion: current.resetVersion, hasBefore: current.hasBefore, hasAfter: current.hasAfter, loadingAfter: current.loadingAfter,
          activities: sameItems(activities, previous.activities) ? previous.activities : activities,
          linkedActivities: linkedSnapshot, summaryBriefs: briefsSnapshot,
          outline: current.outline, outputs: current.outputs, ...(current.generation ? { generation: current.generation } : {}),
          resumable: sync.main.resumable,
          control: current.control,
        };
      });
    });
    const stopPublishing = sync.store.subscribe(() => {
      hydrateSummaries();
      // A replaced stream can report HTTP open before the next paint. Publish the loss now so
      // the previous turn's progress and its retry warning cannot come back with that open.
      if (sync.store.get().connection !== 'open' && store.get().connected) publish.flush();
      else publish.schedule();
    });

    // Subagent lanes: streamed while a panel shows one, each published per frame like the main lane.
    const watched = new Map<{ toolCallId: string; attach: () => void; detach: () => void }, LaneSync>();
    const panels = watchedPanels.current;
    subagents.lanes = {
      watch: (toolCallId) => {
        // A panel streams the lane the server bound its child to, which is not always the call id
        // the child was announced under, and writes under the child's canonical id. A reset forgets
        // the aliases it resolved through, so the id found while the child was held is kept.
        let known = subagents.canonical(toolCallId);
        const canonicalId = () => {
          const current = subagents.canonical(toolCallId);
          if (subagents.get(current)) known = current;
          return known;
        };
        const laneFor = (): SyncLane => subagents.get(canonicalId())?.lane ?? `sub:${canonicalId()}`;
        let items: TimelineItem[] = [];
        let resets = 0;
        let replaced = false;
        let epoch = identityEpoch.current;
        let bound: { lane: LaneSync; name: SyncLane; agentId?: string; release: () => void; releaseBody: () => void } | undefined;
        const update = coalesced(() => {
          const held = bound;
          // The lane has not answered yet (or the conversation identity moved): keep what is shown.
          if (!held || !held.lane.synced || epoch !== identityEpoch.current) return;
          // The server may have bound the child to another lane since (a repaired spawn); follow
          // the store rather than let this lane's late frames overwrite what the new one streams.
          if (laneFor() !== held.name || (subagents.get(canonicalId())?.agentId || undefined) !== held.agentId) { attach(); return; }
          items = timelineItems(held.lane.window.rows(), session.id, store.get().runs, items);
          if (replaced) resets += 1;
          replaced = false;
          const id = canonicalId();
          const previous = subagents.get(id);
          // A panel on a retired call has no child to show; an empty lane must not make one.
          if (!items.length && !previous) return;
          subagents.set(id, {
            ...previous, agentId: previous?.agentId ?? '', events: items.map((item) => item.event), timeline: items,
            ...(held.lane.generation ? { history: { generation: held.lane.generation, hasMore: held.lane.window.hasBefore } } : {}),
            resetVersion: resets, synced: held.lane.synced, loadingEarlier: held.lane.loadingBefore,
          });
        });
        const detach = () => {
          update.cancel();
          items = [];
          replaced = false;
          const held = bound;
          bound = undefined;
          if (!held) return;
          watched.delete(viewer);
          held.release();
          held.releaseBody();
        };
        const attach = () => {
          const id = canonicalId();
          const name = laneFor();
          const agentId = subagents.get(id)?.agentId || undefined;
          if (bound?.name === name && bound.agentId === agentId) return;
          // The same lane name can be reclaimed by another agent; its old window is no more valid
          // than a retired alias. Release it and discard local row reuse before streaming the claim.
          // Pin the new claim first so a lane move for the same child keeps what is still on screen.
          const releaseBody = subagents.retainBody(id);
          const reclaimed = bound?.name === name ? bound.lane : undefined;
          // Releasing only this viewer would keep a reclaimed lane alive for another viewer.
          const followers = reclaimed ? [...watched].flatMap(([other, lane]) => other !== viewer && lane === reclaimed ? [other] : []) : [];
          for (const other of followers) other.detach();
          detach();
          epoch = identityEpoch.current;
          const opened = sync.openLane(name, (wasReplaced) => { replaced ||= wasReplaced; update.schedule(); });
          bound = { ...opened, name, agentId, releaseBody };
          watched.set(viewer, opened.lane);
          for (const other of followers) other.attach();
        };
        const viewer = { toolCallId, attach, detach };
        // A child the server re-binds to another lane is followed even before that lane sends a row.
        const unwatch = subagents.subscribe(toolCallId, () => { if (bound) attach(); });
        panels.add(viewer);
        attach();
        return () => {
          unwatch();
          panels.delete(viewer);
          detach();
        };
      },
      loadEarlier: (toolCallId) => {
        const id = subagents.canonical(toolCallId);
        for (const [viewer, lane] of watched) {
          if (subagents.canonical(viewer.toolCallId) === id) return lane.pageUp();
        }
        return Promise.resolve('none');
      },
    };

    syncToolSummaries.current = hydrateSummaries;
    if (!pooled) void sync.start();
    // A warm pooled session or memory-cached copy is already loaded: hydrate and publish before first paint.
    if (warm || sync.store.get().loaded) {
      hydrateSummaries();
      publish.flush();
    }
    return () => {
      if (syncToolSummaries.current === hydrateSummaries) syncToolSummaries.current = undefined;
      stopControl();
      stopUpserts();
      stopClosed();
      stopPublishing();
      publish.cancel();
      subagents.lanes = undefined;
      // The panels of this conversation are released with its streams; nothing of them may be
      // re-attached by the next conversation's effects.
      for (const panel of panels) panel.detach();
      panels.clear();
      if (pooled) pooled.release();
      else sync.close();
      if (engine.current === sync) engine.current = undefined;
      if (tracking.sessionId === session.id) tracking.sessionId = '';
    };
  }, [session.id, warmView, subagents, jobs]);

  // A prop-only thread replacement crosses the same synchronous boundary as server frames. Rows
  // and generation are not effect dependencies: a delayed render cannot clear freshly accepted data.
  useEffect(() => {
    syncToolSummaries.current?.();
  }, [nativeSessionId, subagents, jobs]);

  // A created session's first run arrives as a server receipt rather than a `client-pending` copy.
  // Keep exposing it as `inlineRun` so the composer dock does not pull the opening prompt out of
  // the transcript while it starts, and seed the handoff tracker with it on frame 0.
  const seed = seedFor(session.id);
  const handoff = useMemo(() => new OutboxHandoff(seed?.commandId), [session.id]);
  const inlineRun = useMemo(() => {
    const created = tracking.initialRun?.sessionId === session.id ? tracking.initialRun : seed;
    if (!created) return undefined;
    const current = runs.find((run) => run.commandId === created.commandId) ?? created;
    return keepsInlineReceipt(current) ? current : undefined;
  }, [runs, seed, session.id, tracking]);
  const outboxRuns = useMemo(() => handoff.reconcile(runs, synced.rows, {
    hasBefore: synced.hasBefore,
    hasAfter: synced.hasAfter,
    generation: synced.generation,
    windowReady: synced.resumable,
    seed: inlineRun,
  }), [handoff, inlineRun, runs, synced.rows, synced.hasBefore, synced.hasAfter, synced.generation, synced.resumable]);
  const httpPendingKey = useMemo(() => runs
    .filter((run) => runStatusIn(run, 'submitting') && isLocalCopy(run))
    .map((run) => run.commandId)
    .join(','), [runs]);
  const rows = useMemo(() => withLocalOutbox(synced.rows, outboxRuns), [synced.rows, outboxRuns]);
  /** The adapted rows and their turns, each with a version that moves only when it changed. */
  const derived = useRef({ timeline: [] as TimelineItem[], timelineVersion: 0, turns: [] as Turn[], turnsVersion: 0 });
  const timeline = useMemo(() => {
    const held = derived.current;
    const next = timelineItems(rows, session.id, runs, held.timeline);
    if (next !== held.timeline) {
      held.timeline = next;
      held.timelineVersion += 1;
    }
    return next;
  }, [rows, runs, session.id]);
  // An assistant delta leaves both prompt lists intact. Keep queued rows in the outline lookup
  // even when hidden in the transcript. Legacy items without turn keys need their full context.
  const promptRows = useStable(useMemo(() => rows.filter((row) => row.kind === 'user'), [rows]), sameItems);
  const prompts = useStable(useMemo(() => {
    const users = timeline.filter((item) => item.kind === 'user');
    return users.some((item) => !item.turn) ? timeline : users;
  }, [timeline]), sameItems);
  useMemo(() => {
    const held = derived.current;
    const turns = turnList(synced.outline.turns, promptRows, turnsOf(prompts));
    if (turns.length !== held.turns.length || turns.some((turn, index) => { const prior = held.turns[index]!; return turn.turn !== prior.turn || turn.key !== prior.key || turn.text !== prior.text || turn.at !== prior.at || turn.refs?.join() !== prior.refs?.join(); })) {
      held.turns = turns;
      held.turnsVersion += 1;
    }
  }, [synced.outline.turns, promptRows, prompts]);

  // The hello carries the newest turns; the rail and outline list them all.
  const { outline, generation } = synced;
  useEffect(() => {
    if (generation && outline.turnCount > outline.turns.length) void engine.current?.loadOutline();
  }, [outline, generation]);
  const { timelineVersion, turns, turnsVersion } = derived.current;
  const turnStatusHeld = useRef<ReadonlyMap<string, TurnOutlineV3['status']>>(EMPTY_TURN_STATUS);
  const turnStatusByTurn = useMemo(() => {
    const next = turnStatusMap(synced.outline.turns);
    const previous = turnStatusHeld.current;
    if (sameTurnStatus(previous, next)) return previous;
    turnStatusHeld.current = next;
    return next;
  }, [synced.outline]);

  useEffect(() => {
    if (!httpPendingKey) return;
    // The server's own row (`user:<commandId>`) or Run settles a local copy; this only reports one it never claimed.
    return settleLocalCopies(store, tracking);
  }, [httpPendingKey, store, tracking]);

  const hasUnknownSubmission = runs.some((run) => runAllows(run, 'retry'));
  // The server says whether an unconfirmed delivery still holds the conversation (a steer whose turn is over does not); an older server leaves it to the runs.
  const queue = state.status.queue;
  const controlHeld = synced.control?.held;
  const hasUncertainSubmission = hasUnknownSubmission || (synced.control
    ? controlHeld?.reason === 'unconfirmed'
    : queue ? queue.held?.reason === 'unconfirmed' : runs.some(holdsUnconfirmed));
  const retryConnection = useCallback(() => engine.current?.retry(), []);
  const loadOlder = useCallback((): Promise<EarlierLoad> => engine.current?.pageUp() ?? Promise.resolve('none'), []);
  const loadLater = useCallback((): Promise<EarlierLoad> => engine.current?.pageDown() ?? Promise.resolve('none'), []);
  const readerAtEnd = useCallback((atEnd: boolean) => engine.current?.readerAtEnd(atEnd), []);
  const jumpToLatest = useCallback(async (signal?: AbortSignal): Promise<boolean> => (await engine.current?.latest(signal)) === 'progress', []);
  const loadTurn = useCallback(async (key: string, signal?: AbortSignal): Promise<string | false> => {
    const sync = engine.current;
    const turn = key.startsWith(OUTLINE_TURN) ? key.slice(OUTLINE_TURN.length) : undefined;
    const target = turn !== undefined ? sync?.store.get().outline.turns.find((item) => item.turn === turn) : undefined;
    if (!sync || !target) return false;
    if ((await sync.jump(target.startPos, signal)) !== 'progress') return false;
    // The outline placeholder is replaced by the prompt's real key once the page arrives.
    return sync.rows().find(row => row.turn === target.turn && row.kind === 'user')?.key ?? false;
  }, []);
  const expandRow = useCallback((key: string) => engine.current?.expand(key) ?? Promise.resolve(false), []);
  const findInLane = useCallback((query: string, signal?: AbortSignal) => engine.current?.find(query, signal) ?? Promise.resolve(undefined), []);
  const loadPlace = useCallback(async (pos: number, signal?: AbortSignal) => (await engine.current?.jump(pos, signal)) === 'progress', []);
  const controlNow = useRef(synced.control);
  controlNow.current = synced.control;
  const commands = useNativeRunCommands({ session, store, tracking, latest, control: controlNow, connected: state.connected, capabilities });
  const mayStopStartingRun = useMemo(() => Boolean(startingStopRun(runs, state.status, synced.control, seed)),
    [runs, state.status, synced.control, seed]);

  const respondInteraction = useCallback(async (_interaction: NativeInteraction, response: NativeInteractionResponse): Promise<NativeInteractionResult> => {
    const sync = engine.current;
    if (!store.get().connected || sync?.sessionId !== session.id) throw new Error(t`连接已断开，请等待同步后再提交`);
    const observedVersion = sync.interactionVersion;
    const received = await api.nativeInteraction(session.id, response);
    if (tracking.sessionId !== session.id || engine.current !== sync) return { status: 'uncertain', message: t`会话已经切换，已忽略旧会话的交互结果。` };
    const result = received.status === 'advanced' && received.interaction?.id === response.interactionId && received.interaction.revision === response.revision
      ? { ...received, status: 'uncertain' as const, message: received.message ?? t`CLI 仍显示同一个待处理交互，请先同步当前状态。` }
      : received;
    // Never roll a live observation back to an older receipt, even under the same interaction id.
    // Completion clears only the revision actually submitted; it says nothing about the turn's phase.
    if (result.status === 'completed' || (result.status === 'advanced' && result.interaction)) {
      const applied = sync.updateInteraction(result.interaction ?? null, observedVersion, response);
      const current = sync.store.get().interaction;
      if (!applied && current?.id === response.interactionId && current.revision === response.revision) {
        // A reset/thread replacement can still leave this card visible. Do not freeze it as
        // success when its receipt was deliberately fenced out; preserve its recovery controls.
        return { status: 'uncertain', message: t`界面已更新，请检查状态或查看终端，勿重复提交` };
      }
    }
    return result;
  }, [session.id, store, tracking]);

  const syncInteraction = useCallback(async (): Promise<NativeInteraction | null> => {
    const sync = engine.current;
    if (sync?.sessionId !== session.id) return null;
    const observedVersion = sync.interactionVersion;
    const current = await api.nativeCurrentInteraction(session.id);
    if (tracking.sessionId !== session.id || engine.current !== sync) return null;
    sync.updateInteraction(current, observedVersion);
    // A superseded read must not tell the card to settle against the discarded snapshot either.
    return sync.store.get().interaction;
  }, [session.id, tracking]);

  const extras: SyncExtras = {
    hasMoreLater: synced.hasAfter, loadingLater: synced.loadingAfter, loadLater, readerAtEnd, jumpToLatest, loadTurn, expandRow, findInLane, loadPlace, activities: synced.activities, outputs: synced.outputs,
  };
  // A conversation just created here has nothing before its first prompt, which this tab already
  // holds: it is whole from the first frame rather than loading until the stream's hello, so the
  // prompt is not joined by a spinner and does not fade in again once the server confirms it.
  const loaded = state.loaded || Boolean(seed && keepsInlineReceipt(seed) && !syncedSeeds.has(seed));
  return {
    ...state, sessionId: session.id, control: synced.control, loaded, timelineVersion, resetVersion: synced.resetVersion, store, timeline, turns, turnsVersion, turnStatusByTurn,
    linkedActivities: synced.linkedActivities, summaryBriefs: synced.summaryBriefs, outlineTurns: synced.outline.turns, heights: warmView.heights, remembered: warmView.remembered,
    inlineRun, hasUnknownSubmission, hasUncertainSubmission, subagents, jobs, retryConnection,
    mayStopStartingRun, interrupting: state.interrupting || synced.control?.stops?.some(item => item.state === 'pending') === true,
    loadOlder, ...commands, respondInteraction, syncInteraction, ...extras,
  };
}
