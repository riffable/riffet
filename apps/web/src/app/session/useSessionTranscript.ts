import { useMemo, useRef } from 'react';
import type { Run, RunMetrics, SessionGoal } from '@contracts';
import type { TimelineItem } from './model';
import { todoPlanForDock } from './ComposerDock';
import { queuedRowKeys, resolveQueuedRuns } from './delivery';
import { isInFlight, isSteerRun, runInput, runStatusIn } from '../../../../../packages/timeline/src/standing';
import { showsRunningCompaction } from './Activities';
import { sameMap, sameSet, useStable } from './stable';
import type { SubagentBrief } from './SessionWorkActions';
import { toolView } from './toolView';
import { isRecord, str } from '@/lib/utils';
import { activeTurnEnd, activeTurnState, runIdFromTurnKey, type ActiveTurnState } from './timelineTurns';
import { analyzeTranscriptTimeline, openingNativeMetrics } from './transcriptRows';
import type { useSessionSync } from './useSessionSync';

// perf-rules: allow immutable empty key sentinel shared when no keys apply, never mutated
const noKeys: ReadonlySet<string> = new Set();
// perf-rules: allow immutable empty turn-start map shared when outline is empty, never mutated
const noTurnStarts: ReadonlyMap<string, string> = new Map();
const noItems: readonly TimelineItem[] = [];
const sameGoal = (a: SessionGoal | undefined, b: SessionGoal | undefined) => a === b || Boolean(a && b && a.objective === b.objective && a.status === b.status && a.reason === b.reason && a.tokensUsed === b.tokensUsed && a.tokenBudget === b.tokenBudget);
const sameBriefs = (a: ReadonlyMap<string, SubagentBrief>, b: ReadonlyMap<string, SubagentBrief>) => sameMap(a, b, (x, y) => x.title === y.title && x.detail === y.detail);

/** One tool call's parse, kept per event: a row's event is replaced whenever the row changes. */
interface ToolDigest { id: string | undefined; brief: readonly [string, SubagentBrief] | null }

/**
 * Everything the composer dock and the side column read off the timeline, in one walk: the
 * current todo list and what each Task call asked for. Each tool row is parsed
 * once (through [digestOf]'s cache), so a streamed frame re-walks pointers, not JSON.
 *
 * The todo list is the newest plan; once it is finished and a later turn has started it has done
 * its job — the DeepSeek Harness behaviour is to drop the list at turn start.
 */
function digestTimeline(timeline: readonly TimelineItem[], digestOf: (event: TimelineItem['event']) => ToolDigest) {
  let planIndex = -1;
  let lastUserIndex = -1;
  const briefs = new Map<string, SubagentBrief>();
  const calls = new Set<string>();
  for (let index = 0; index < timeline.length; index += 1) {
    const item = timeline[index]!;
    if (item.kind === 'user') lastUserIndex = index;
    else if (item.kind === 'plan') planIndex = index;
    if (item.kind !== 'tool') continue;
    const { id, brief } = digestOf(item.event);
    if (id) calls.add(id);
    if (brief) briefs.set(brief[0], brief[1]);
  }
  const plan = planIndex < 0 ? undefined : timeline[planIndex] as Extract<TimelineItem, { kind: 'plan' }>;
  return {
    todos: plan ? todoPlanForDock(plan.entries, lastUserIndex > planIndex) : undefined,
    briefs,
    calls,
  };
}

/**
 * The todo list, what each Task call asked for, and which calls the transcript made, read off a
 * timeline. A session and a subagent's transcript both go through here, so the side column follows
 * one set of rules for either.
 */
export function useTimelineDigest(timeline: readonly TimelineItem[], timelineVersion: number, root: string | undefined) {
  const toolDigests = useRef<{ root?: string; byEvent: WeakMap<object, ToolDigest> }>({ byEvent: new WeakMap() });
  const digest = useMemo(() => {
    if (toolDigests.current.root !== root) toolDigests.current = { root, byEvent: new WeakMap() };
    const cache = toolDigests.current.byEvent;
    return digestTimeline(timeline, (event) => {
      let entry = cache.get(event);
      if (!entry) {
        const view = toolView(event, root);
        const input = isRecord(view.rawInput) ? view.rawInput : undefined;
        const title = str(input?.description)?.trim();
        const detail = str(input?.prompt)?.trim();
        entry = { id: view.id, brief: title ? [view.id, { title, ...(detail ? { detail } : {}) }] : null };
        cache.set(event, entry);
      }
      return entry;
    });
  }, [timeline, timelineVersion, root]);
  return {
    todos: digest.todos,
    briefs: useStable(digest.briefs, sameBriefs),
    calls: useStable(digest.calls, sameSet),
  };
}

/**
 * What a session's transcript shows, and what lives beside it instead: queued messages and the todo
 * list go to the composer dock, and the working line waits where the running turn's footer will be.
 * The session page and the transcript replay (`replay/`) both read it here, so the replay measures
 * the same transcript the reader gets.
 */
export function useSessionTranscript(native: ReturnType<typeof useSessionSync>, { working, busy, compacting, root, goal: sessionGoal, activeSince }: { working: boolean; busy: boolean; compacting: boolean; root?: string; goal?: SessionGoal; activeSince?: string }) {
  const timeline = native.timeline;
  // `NativeTimelineModel` patches job rows in place, so the version counters below are what signal
  // a change to these derived snapshots. Each snapshot that has an identity of its own is held
  // stable while its contents are, so a streamed frame invalidates only what it actually changed.
  const { timelineVersion, turnsVersion } = native;
  /** Runs waiting their turn; they live in the composer dock, not the transcript (`control.inbox`; `messagePlace` only for a server without one). */
  // The first run of a created session is already in the transcript: it was sent directly, not
  // queued behind a previous turn, so it must not also appear in the dock.
  const inlineCommandId = native.inlineRun?.commandId;
  const queue = native.status.queue;
  const control = native.control;
  const queuedRuns = useMemo(() => resolveQueuedRuns(native.runs, control, {
    sessionId: native.sessionId,
    working,
    inlineCommandId,
    queue,
  }), [control, native.runs, native.sessionId, working, inlineCommandId, queue]);
  const queuedKeys = useStable(useMemo(
    () => (queuedRuns.length ? queuedRowKeys(timeline, queuedRuns) : noKeys),
    [timeline, timelineVersion, queuedRuns],
  ), sameSet);
  /**
   * The dock above the composer owns the todo list (and the goal), and the side column also lists
   * what each Task call asked for (the CLI documents `description` as the subagent's user-facing
   * title, so children are named by what they are doing instead of by their type name). The list and
   * the briefs come from one walk of the timeline; each is held stable while its contents are.
   */
  const digest = useTimelineDigest(timeline, timelineVersion, root);
  const todoEntries = digest.todos;
  /** The server keeps the goal on the session; held stable so a session frame that did not change it re-renders nothing. */
  const goal = useStable(sessionGoal, sameGoal);
  const subagentBriefs = useStable(useMemo<ReadonlyMap<string, SubagentBrief>>(() => {
    if (!native.summaryBriefs.size) return digest.briefs;
    if (!digest.briefs.size) return native.summaryBriefs;
    const merged = new Map(native.summaryBriefs);
    for (const [id, brief] of digest.briefs) merged.set(id, brief);
    return merged;
  }, [native.summaryBriefs, digest.briefs]), sameBriefs);
  const authoritativeTurnStarts = useMemo<ReadonlyMap<string, string>>(() => {
    if (!native.outlineTurns.length) return noTurnStarts;
    const map = new Map<string, string>();
    for (const turn of native.outlineTurns) {
      if (turn.runId) map.set(`run:${turn.runId}`, turn.at);
      map.set(turn.turnId, turn.at);
    }
    for (const turn of native.outlineTurns) map.set(turn.turn, turn.at);
    return map;
  }, [native.outlineTurns]);
  // A queued message is waiting for its turn, and a plan is a live checklist rather than a message,
  // so both are shown once — in the dock above the composer — exactly like the CLI's own inbox.
  // Keeping them out of the transcript also keeps the turn rail and the message timeline agreeing
  // on what has actually been sent.
  const visibleTimeline = useMemo(() => (queuedKeys.size || todoEntries
    ? timeline.filter((item) => (!todoEntries || item.kind !== 'plan') && !queuedKeys.has(item.key))
    : timeline), [timeline, timelineVersion, queuedKeys, todoEntries]);
  const visibleTurns = useMemo(() => (queuedKeys.size ? native.turns.filter((turn) => !queuedKeys.has(turn.key)) : native.turns), [native.turns, turnsVersion, queuedKeys]);
  // Shown for the whole of a running turn, thinking included: the turn header that also says so
  // scrolls away, and an opened thought row has no shimmer, so this line is the one sign that stays
  // in view. A compaction row in the transcript already counts its own time; the line stands down for it.
  const latestVisibleUser = visibleTimeline.findLast((item): item is Extract<TimelineItem, { kind: 'user' }> => item.kind === 'user');
  const latestVisibleUserRun = latestVisibleUser?.run;
  const sendingTurn = !working && (control
    ? control.inbox.some((entry) => entry.placement === 'sending' && entry.kind === 'message'
      && (entry.status === 'queued' || entry.status === 'preparing' || entry.status === 'sending'))
    : Boolean(latestVisibleUserRun && !isSteerRun(latestVisibleUserRun) && isInFlight(latestVisibleUserRun) && runInput(latestVisibleUserRun) !== 'received'));
  const resumingTurn = sendingTurn && runStatusIn(latestVisibleUserRun, 'resuming');
  const showWorking = (busy || sendingTurn) && !(compacting && showsRunningCompaction(visibleTimeline));
  /**
   * The active turn's presence in `visibleTimeline` and its start time, derived from the same
   * `analyzeTimelineTurns` analysis that owns `TurnProcess` and `heldFooter`. When every visible
   * turn is settled and a new autonomous turn is starting before its first row lands, we never
   * borrow the settled turn's start time or attribute the session's previous rolling speed to it.
   */
  const activeTurnId = native.status.activeTurnId;
  const active = useMemo<{ state: ActiveTurnState; key?: string; openings: readonly TimelineItem[] }>(() => {
    if (!showWorking || sendingTurn) return { state: { inTimeline: false, startedAt: undefined }, openings: noItems };
    const { items, analysis } = analyzeTranscriptTimeline(visibleTimeline, working, activeTurnId, native.linkedActivities);
    const { key } = activeTurnEnd(items, analysis);
    const openings = key ? items.filter((item, index) => analysis.turnKeys[index] === key && (item.kind === 'user' || item.kind === 'task_notification')) : noItems;
    return { state: activeTurnState(items, analysis, activeSince, authoritativeTurnStarts), ...(key ? { key } : {}), openings };
  }, [showWorking, sendingTurn, visibleTimeline, timelineVersion, working, activeTurnId, native.linkedActivities, activeSince, authoritativeTurnStarts]);
  // The running turn's output so far, found the way `transcriptTurns` finds a settled turn's.
  const { metricsByRun } = native;
  const workingMetrics = useMemo<RunMetrics | undefined>(() => {
    if (!active.key || !metricsByRun.size) return undefined;
    const runId = runIdFromTurnKey(active.key);
    const byRun = runId ? metricsByRun.get(runId) : undefined;
    if (byRun) return byRun;
    for (let index = active.openings.length - 1; index >= 0; index -= 1) {
      const metrics = openingNativeMetrics(active.openings[index]!, metricsByRun);
      if (metrics) return metrics;
    }
    const outlineTurn = native.outlineTurns.find((turn) =>
      turn.turn === active.key || turn.turnId === active.key || (turn.runId && `run:${turn.runId}` === active.key));
    if (outlineTurn) {
      return (outlineTurn.runId ? metricsByRun.get(outlineTurn.runId) : undefined)
        ?? metricsByRun.get(`native:${outlineTurn.turnId}`);
    }
    return undefined;
  }, [active, metricsByRun, native.outlineTurns]);
  return { queuedRuns, todoEntries, goal, subagentBriefs, visibleTimeline, visibleTurns, showWorking, sendingTurn, resumingTurn, workingSince: active.state.startedAt, workingInTimeline: active.state.inTimeline, workingMetrics };
}
