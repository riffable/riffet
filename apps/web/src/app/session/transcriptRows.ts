import type { NativeActivity, NativeJob, Run, RunMetrics, TurnOutlineV3 } from '@contracts';
import { str } from '@/lib/utils';
import { nativeEventIds, type TimelineItem } from './model';
import { isUnreceivedSteer, withoutLinkedActivities } from '../../../../../packages/timeline/src/model';
import { isSteerRun, runOpen, runOutcomeUnknown, runStopped } from '../../../../../packages/timeline/src/standing';
import { isArtifactToolData, isInteractionToolData, toolDataKind } from '../../../../../packages/timeline/src/toolTitle';
import { analyzeTimelineTurns, runIdFromTurnKey, type TimelineTurnAnalysis } from './timelineTurns';
import { laneTurnOf } from '@/sync/rows';
import { activeToolStates, currentToolActivity } from './toolView';

type TaskNotice = Extract<TimelineItem, { kind: 'task_notification' }>;
type ToolItem = Extract<TimelineItem, { kind: 'tool' }>;
/** Key prefix of a lane turn's first process block. */
const TURN_BLOCK = 'turn-process:';

/**
 * Whether one tool call is still unfinished: `unknown`, or a status that is still active
 * (`pending` / `in_progress` / `running` / `queued` / `stopping`) once this call is no longer the
 * one running. A missing status is not unfinished — the tool view treats that as completed — and
 * `failed` is a finished call.
 */
export function toolItemLiveness(item: ToolItem, options: { stale: boolean; resources?: boolean; job?: NativeJob }): { active: boolean; incomplete: boolean } {
  const job = options.job ?? item.job;
  const activity = currentToolActivity(item);
  const status = job?.status ?? activity?.status ?? str(item.event.data.status) ?? str(item.event.data.state);
  const reportedActive = status !== undefined && (status === 'stopping' || activeToolStates.has(status));
  const active = !options.resources && (job ? job.status === 'running' : reportedActive && (Boolean(activity) || !options.stale));
  return { active, incomplete: status === 'unknown' || (reportedActive && !active) };
}

const processKinds = new Set<TimelineItem['kind']>(['thought', 'tool', 'plan', 'image']);

function isQuestionTool(item: TimelineItem | undefined): item is ToolItem {
  return item?.kind === 'tool' && toolDataKind(item.event.data) === 'question';
}

function isInteractionTool(item: TimelineItem | undefined): item is ToolItem {
  return item?.kind === 'tool' && isInteractionToolData(item.event.data);
}

function isArtifactTool(item: TimelineItem | undefined): item is ToolItem {
  return item?.kind === 'tool' && isArtifactToolData(item.event.data);
}

function isStandaloneTool(item: TimelineItem | undefined): item is ToolItem {
  return isInteractionTool(item) || isArtifactTool(item);
}

function backgroundTask(item: TimelineItem): boolean {
  return item.kind === 'activity' && item.activity.kind === 'background_task';
}

/**
 * Rows that stay inside the process around them. A notice that reaches a turn already running (a
 * background agent reporting back mid-turn) belongs here too: as a row of its own it would split
 * the turn's work into two processes, both running.
 */
function processActivity(item: TimelineItem): boolean {
  return (item.kind === 'activity' && (item.activity.kind === 'background_task' || item.activity.kind === 'compaction')) || item.kind === 'task_notification';
}

type RowContent = 'line' | 'prose' | 'block';

function itemContent(item: TimelineItem): RowContent {
  switch (item.kind) {
    case 'assistant': return 'prose';
    case 'thought': return item.channel === 'narration' ? 'prose' : 'line';
    case 'tool': return isStandaloneTool(item) ? 'block' : 'line';
    case 'activity':
    case 'task_notification': return 'line';
    default: return 'block';
  }
}

/**
 * The row gap, as semantic classes rather than Tailwind margins, so that 会话间距 (the density
 * preference) can scale all of them from one place. `timeline-gap-tight` is zero on touch, which is
 * why that rule lives in CSS rather than in the hover variant it used to carry.
 */
function contentGap(previous: RowContent, next: RowContent): string {
  if (previous === 'line' && next === 'line') return 'timeline-gap-tight';
  if ((previous === 'line' && next === 'prose') || (previous === 'prose' && next === 'line')) return 'timeline-gap-prose-line';
  return 'timeline-gap-block';
}

function hasRowFooter(row: TranscriptRow | undefined): boolean {
  return Boolean(row && row.type !== 'trigger' && row.footer !== 'none');
}

/**
 * Top-level row gap, single source of truth aligned with Mac's `RowGap.between`: a turn ending in
 * a footer already places that 28px line between turns, so the next turn adds only a block gap
 * rather than relying on negative bottom margin on the previous row.
 */
function rowGap(previous: TranscriptRow | undefined, item: TimelineItem | undefined, sameTurn: boolean, turnStart = item?.kind === 'user'): string {
  if (!previous) return '';
  if (turnStart) return hasRowFooter(previous) ? 'timeline-gap-block' : 'timeline-gap-turn';
  if (previous.type === 'item' && previous.item.kind === 'user') return item ? 'timeline-gap-answer' : 'timeline-gap-block';
  if (!sameTurn) return 'timeline-gap-block';
  if (previous.type === 'process' && item?.kind === 'assistant') return 'timeline-gap-after-process';
  const before = previous.type === 'process' ? 'line' : previous.type === 'item' ? itemContent(previous.item) : 'block';
  return contentGap(before, item ? itemContent(item) : 'line');
}

/**
 * One rendered row of the transcript, as data: everything it shows is decided here, so a row whose
 * fields compare equal renders the same and keeps its object from one frame to the next.
 */
export type TranscriptRow =
  /**
   * A message or terminal result. A result without a final answer carries the turn's footer and
   * latest prose as `answerText`; `runId` identifies the turn that can fork or rewind.
   */
  | { type: 'item'; key: string; item: TimelineItem; gap: string; settled: boolean; footer: TurnFooter; metrics: RunMetrics | undefined; runId: string | undefined; answerText?: string;
    /**
     * The turn was stopped and this row ends it, so it says so: an answer in its footer, a prompt
     * that drew no output under itself. The stop is told once, by whatever ends the turn.
     */
    stopped: boolean }
  /** Reasoning and structured work folded into one disclosure; `interrupted` also preserves output before steering. */
  | { type: 'process'; key: string; items: TimelineItem[]; gaps: string[]; gap: string; running: boolean; settled: boolean; footer: TurnFooter; endsTurn: boolean; followedByAnswer: boolean; interrupted: boolean;
    /** The turn was stopped while this block was its end: the header reads 已停止 rather than 已处理. */
    stopped: boolean;
    /** A tool call in this block has not reached a terminal status. */
    hasIncompleteTools: boolean;
    /** Authoritative outline status for this turn, when the sync outline has one. */
    turnStatus: TurnOutlineV3['status'] | undefined;
    /** Normal completion only. A stopped, failed, or unknown turn, an unfinished tool, or a missing answer stays open. */
    canAutoFold: boolean;
    issueCount: number; answerText: string | undefined; runId: string | undefined }
  /** The notices that woke a turn. */
  | { type: 'trigger'; key: string; notices: TaskNotice[]; gap: string };

/**
 * A turn's footer (its time and actions) and the row that carries it, as the turn goes from running
 * to settled. The row that would carry it holds its place while the turn runs (`held`) and fills it
 * when the turn settles (`shown`), so settling never changes the transcript's height; every other
 * row has none. A row stops holding only because a later row took over the turn's end, which is
 * the transcript growing anyway.
 */
export type TurnFooter = 'none' | 'held' | 'shown';

/**
 * The row holding the running turn's footer, where the working line goes. An inline activity after
 * it (such as compaction) leaves the working line at the end until more output takes over. Background
 * tasks are independent of foreground progress and leave its footer in place.
 */
export function heldFooterRow(rows: readonly TranscriptRow[]): string | undefined {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]!;
    if (row.type !== 'trigger' && row.footer === 'held') return row.key;
    if (row.type === 'item' && row.item.kind === 'activity' && !backgroundTask(row.item)) return undefined;
  }
  return undefined;
}

/** The rows from one prompt (or one batch of notices) up to the next, keyed by the first row. */
export interface TranscriptTurn { key: string; rows: TranscriptRow[] }

/**
 * What a planned result remembers about how it was built, so the next plan can resume instead of
 * starting over. Kept beside the result, not in it, because the turn objects stay plain data.
 */
interface Plan {
  timeline: readonly TimelineItem[];
  turnKeys: readonly string[];
  /** Per turn: the timeline index of its first item, and the `lastTurnKey` the scan held just before it. */
  starts: number[];
  keyBefore: string[];
  /** Per turn: the distinct session turn keys its items belong to, and the derived state they were built with. */
  keys: string[][];
  contexts: unknown[][];
}
const plans = new WeakMap<readonly TranscriptTurn[], Plan>();

interface CachedTurnAnalysis {
  running: boolean;
  activeTurnId: string | undefined;
  extraLinked: readonly NativeActivity[] | undefined;
  length: number;
  first: TimelineItem | undefined;
  last: TimelineItem | undefined;
  items: TimelineItem[];
  analysis: TimelineTurnAnalysis;
}
const turnAnalysisCache = new WeakMap<readonly TimelineItem[], CachedTurnAnalysis>();

/**
 * Strips linked activities and runs `analyzeTimelineTurns`, cached weakly per `timeline` array
 * reference so `useSessionTranscript` and `transcriptTurns` share one pass within the same render.
 */
export function analyzeTranscriptTimeline(
  timeline: TimelineItem[],
  running: boolean,
  activeTurnId?: string,
  extraLinked?: readonly NativeActivity[],
): { items: TimelineItem[]; analysis: TimelineTurnAnalysis } {
  const cached = turnAnalysisCache.get(timeline);
  if (
    cached
    && cached.running === running
    && cached.activeTurnId === activeTurnId
    && cached.extraLinked === extraLinked
    && cached.length === timeline.length
    && cached.first === timeline[0]
    && cached.last === timeline[timeline.length - 1]
  ) {
    return { items: cached.items, analysis: cached.analysis };
  }
  const items = withoutLinkedActivities(timeline, extraLinked);
  const analysis = analyzeTimelineTurns(items, running, activeTurnId);
  turnAnalysisCache.set(timeline, {
    running,
    activeTurnId,
    extraLinked,
    length: timeline.length,
    first: timeline[0],
    last: timeline[timeline.length - 1],
    items,
    analysis,
  });
  return { items, analysis };
}

/** Fieldwise equality. `turnStatus`, `hasIncompleteTools` and `canAutoFold` are fields, so a change replans the row. */
function sameRow(left: TranscriptRow | undefined, right: TranscriptRow): left is TranscriptRow {
  if (!left || left.type !== right.type || left.key !== right.key) return false;
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  for (const name in b) {
    const x = a[name];
    const y = b[name];
    if (x === y) continue;
    if (!Array.isArray(x) || !Array.isArray(y) || x.length !== y.length || x.some((value, index) => value !== y[index])) return false;
  }
  return true;
}

/** A turn typed in the CLI has no Run: its metrics are filed under the opening message's native id. */
export function openingNativeMetrics(item: TimelineItem, metricsByRun: ReadonlyMap<string, RunMetrics>): RunMetrics | undefined {
  if (item.kind !== 'user' && item.kind !== 'task_notification') return undefined;
  return [item.event, ...item.event.sourceEvents].flatMap(nativeEventIds).map(id => metricsByRun.get(`native:${id}`)).find(Boolean);
}

/**
 * Plans the transcript's rows and groups them into turns, handing back the previous call's row and
 * turn objects wherever nothing changed. A streamed frame therefore changes only the open turn's
 * object, which is what lets the memoized turn components skip every other one.
 *
 * It also rebuilds only from where the timeline changed. Timeline items are reused by identity from
 * one frame to the next, so the first index whose item or turn key differs marks where the work
 * starts; turns before the turn that holds it are kept as they were, provided the state derived for
 * them (running, settled, metrics…) is unchanged. The cheap whole-timeline scans stay, since those
 * derivations can reach back from later items; it is the per-row planning that no longer repeats.
 *
 * Fold reasoning, intermediate progress prose and structured work into one disclosure per turn.
 * An explicit final answer stays outside the disclosure even if later work follows it. Older
 * transports without a phase retain the positional rule within each user-input segment.
 */
export function transcriptTurns(timeline: TimelineItem[], running: boolean, metricsByRun: Map<string, RunMetrics> | undefined, previous?: readonly TranscriptTurn[], activeTurnId?: string, turnStatusByTurn?: ReadonlyMap<string, TurnOutlineV3['status']>, extraLinked?: readonly NativeActivity[]): TranscriptTurn[] {
  const { items: filteredTimeline, analysis } = analyzeTranscriptTimeline(timeline, running, activeTurnId, extraLinked);
  timeline = filteredTimeline;
  const { turnKeys, activeTurns, lastIndexByTurn } = analysis;
  const finalAnswerIndexByTurn = new Map<string, number>();
  const failureIndexesByTurn = new Map<string, number[]>();
  const interruptedTurns = new Set<string>();
  const outcomeUnknownTurns = new Set<string>();
  const lastSteerIndexByTurn = new Map<string, number>();
  const nativeMetricsByTurn = new Map<string, RunMetrics>();
  // A steer joins its owner's turn, so only the prompt that opened the turn names it.
  const sentRunByTurn = new Map<string, string>();
  /** The opening prompt's run state. `running` / `queued` means the server has not settled the turn. */
  const openingRunOpenByTurn = new Map<string, boolean>();
  for (let index = 0; index < timeline.length; index += 1) {
    const item = timeline[index]!;
    if (item.kind === 'assistant' && item.phase === 'final_answer') finalAnswerIndexByTurn.set(turnKeys[index]!, index);
    else if (item.kind !== 'activity' && item.kind !== 'task_notification' && !isUnreceivedSteer(item)) finalAnswerIndexByTurn.delete(turnKeys[index]!);
    if (item.kind === 'status' && item.tone === 'danger') {
      const turn = turnKeys[index]!;
      const indexes = failureIndexesByTurn.get(turn) ?? [];
      indexes.push(index);
      failureIndexesByTurn.set(turn, indexes);
    }
    const metrics = metricsByRun?.size ? openingNativeMetrics(item, metricsByRun) : undefined;
    if (metrics) nativeMetricsByTurn.set(turnKeys[index]!, metrics);
    if (item.kind === 'user' && item.run?.native && !isSteerRun(item.run)) sentRunByTurn.set(turnKeys[index]!, item.run.id);
    if (item.kind === 'user' && item.run && !isSteerRun(item.run) && !openingRunOpenByTurn.has(turnKeys[index]!)) openingRunOpenByTurn.set(turnKeys[index]!, runOpen(item.run));
    if (item.kind === 'user' && isSteerRun(item.run) && !isUnreceivedSteer(item)) lastSteerIndexByTurn.set(turnKeys[index]!, index);
    if (item.kind === 'user' && !isSteerRun(item.run)) {
      if (item.run && runOutcomeUnknown(item.run)) outcomeUnknownTurns.add(turnKeys[index]!);
      else if (item.run && runStopped(item.run)) interruptedTurns.add(turnKeys[index]!);
    }
  }
  // Steering and user-facing decision tools (`question` / `plan` review) share a turn with the
  // work around them. Later work must not collect prose already delivered before them into a
  // newly folded process.
  const assistantBeforeProcess = new Array<boolean>(timeline.length).fill(false);
  const laterProcessTurns = new Set<string>();
  for (let index = timeline.length - 1; index >= 0; index -= 1) {
    const item = timeline[index]!;
    if (item.kind === 'user') laterProcessTurns.clear();
    else if (isInteractionTool(item)) laterProcessTurns.delete(turnKeys[index]!);
    // A terminal result also keeps unfinished prose in the process, without itself being folded.
    else if (processKinds.has(item.kind) || item.kind === 'status' || (item.kind === 'assistant' && item.phase === 'commentary')) laterProcessTurns.add(turnKeys[index]!);
    else if (item.kind === 'assistant') assistantBeforeProcess[index] = laterProcessTurns.has(turnKeys[index]!);
  }
  const isProcessItem = (item: TimelineItem, index: number): boolean => {
    if (isStandaloneTool(item)) return false;
    if (processKinds.has(item.kind)) return true;
    if (item.kind !== 'assistant') return false;
    if (item.phase) return item.phase === 'commentary';
    return assistantBeforeProcess[index]!;
  };
  // Compaction and background tasks stay with the work around them without creating a second
  // process block. Neither is evidence of more model output: an activity after an answer must
  // leave that answer outside the disclosure.
  const processItems = timeline.map((item, index) => isProcessItem(item, index));
  for (let index = timeline.length - 2; index >= 0; index -= 1) {
    if (processActivity(timeline[index]!) && turnKeys[index] === turnKeys[index + 1] && processItems[index + 1]) processItems[index] = true;
  }
  const metricsForTurn = (turnKey: string | undefined) => {
    if (!turnKey || !metricsByRun?.size) return undefined;
    const runId = runIdFromTurnKey(turnKey);
    return (runId ? metricsByRun.get(runId) : undefined) ?? nativeMetricsByTurn.get(turnKey);
  };
  // Only the attributed active turn is streaming; unrelated session activity must not
  // reopen an answer whose last output predates its persisted completion.
  const latestOutputIndex = timeline.findLastIndex((item) => item.kind !== 'user' && item.kind !== 'activity');
  const latestOutputTurn = turnKeys[latestOutputIndex];
  const processingTurn = running && latestOutputTurn && activeTurns.has(latestOutputTurn) ? latestOutputTurn : undefined;
  const turnStatusOf = (key: string | undefined) => key ? turnStatusByTurn?.get(key) : undefined;
  const openingUnsettled = (key: string) => {
    return openingRunOpenByTurn.get(key) === true;
  };
  // Idle can arrive before the run is settled. Keep that turn "running" until the outline names a terminal status.
  const displayedRunning = (key: string) => {
    const status = turnStatusOf(key);
    return activeTurns.has(key) || (openingUnsettled(key) && (status === undefined || status === 'running'));
  };
  const incompleteToolsByTurn = new Map<string, boolean>();
  for (let index = 0; index < timeline.length; index += 1) {
    const item = timeline[index]!;
    if (item.kind !== 'tool') continue;
    const key = turnKeys[index]!;
    if (incompleteToolsByTurn.get(key)) continue;
    if (toolItemLiveness(item, { stale: !displayedRunning(key) }).incomplete) incompleteToolsByTurn.set(key, true);
  }
  const lastTurnEnd = (index: number) => lastIndexByTurn.get(turnKeys[index]!) === index;
  const answerBefore = (index: number): string | undefined => {
    const turnKey = turnKeys[index];
    for (let before = index; before >= 0 && turnKeys[before] === turnKey; before -= 1) {
      const item = timeline[before]!;
      if (item.kind === 'assistant') return item.text;
    }
    return undefined;
  };
  /** Everything a turn key's rows are derived from beyond the items themselves. */
  const contextOf = (key: string): unknown[] => [
    activeTurns.has(key), key === processingTurn, lastIndexByTurn.get(key),
    finalAnswerIndexByTurn.get(key), failureIndexesByTurn.get(key)?.join(','), interruptedTurns.has(key), outcomeUnknownTurns.has(key), lastSteerIndexByTurn.get(key), sentRunByTurn.get(key), metricsForTurn(key),
    turnStatusOf(key), incompleteToolsByTurn.get(key) ?? false, openingRunOpenByTurn.get(key),
  ];

  // Where to resume: the turn holding the item before the first one that differs. The item before,
  // not the item itself, because a changed first item may now join the turn ahead of it.
  const prior = previous ? plans.get(previous) : undefined;
  let resume = 0;
  if (previous && prior) {
    let dirty = 0;
    const limit = Math.min(timeline.length, prior.timeline.length);
    while (dirty < limit && timeline[dirty] === prior.timeline[dirty] && turnKeys[dirty] === prior.turnKeys[dirty]) dirty += 1;
    const at = Math.max(dirty - 1, 0);
    let low = 0;
    let high = prior.starts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (prior.starts[middle]! <= at) low = middle;
      else high = middle - 1;
    }
    resume = Math.min(low, previous.length - 1);
    for (let turn = 0; turn < resume; turn += 1) {
      const held = prior.contexts[turn]!;
      const now = prior.keys[turn]!.flatMap(contextOf);
      if (now.length !== held.length || now.some((value, index) => value !== held[index])) { resume = turn; break; }
    }
    if (resume < 0) resume = 0;
  }
  const startIndex = resume > 0 ? prior!.starts[resume]! : 0;

  const grouped: TranscriptRow[][] = [];
  // Lane turns whose first block is already placed, the kept turns' included, so no key repeats.
  const turnBlocks = new Set<string>();
  if (previous && resume > 0) {
    for (const turn of previous.slice(0, resume)) for (const row of turn.rows) if (row.type === 'process' && row.key.startsWith(TURN_BLOCK)) turnBlocks.add(row.key.slice(TURN_BLOCK.length));
  }
  const starts: number[] = [];
  const keyBefore: string[] = [];
  let rows: TranscriptRow[] = [];
  let previousRow = resume > 0 ? previous![resume - 1]!.rows.at(-1) : undefined;
  // A turn starts at a prompt, or at the first of a batch of notices the CLI woke a turn with.
  // Callers pass the first item's turn key along with it, rather than this looking it up in a map
  // of the whole timeline rebuilt on every streamed frame.
  let rowTurnKey = startIndex > 0 ? turnKeys[startIndex - 1] : undefined;
  const add = (row: TranscriptRow, firstTurn: string | undefined, at: number, before: string) => {
    // Native continuation can start a turn without a prompt; the server's identity is the boundary.
    if (rows.length && firstTurn !== rowTurnKey) {
      grouped.push(rows);
      rows = [];
    }
    if (!rows.length) { starts.push(at); keyBefore.push(before); }
    rows.push(row);
    rowTurnKey = firstTurn;
    previousRow = row;
  };

  let group: TimelineItem[] = [];
  let groupTurnKey: string | undefined;
  let groupLastIndex = -1;
  let groupStart = 0;
  let groupKeyBefore = '';
  const flushGroup = () => {
    if (!group.length) return;
    const items = group;
    group = [];
    const turnKey = groupTurnKey;
    groupTurnKey = undefined;
    const turnStatus = turnStatusOf(turnKey);
    const openingStillOpen = turnKey ? openingRunOpenByTurn.get(turnKey) === true : false;
    const turnEnd = turnKey ? lastIndexByTurn.get(turnKey) : undefined;
    // A process block before a later segment boundary (interaction tool, steer, or another process
    // block in the same turn) has already finished its stage even while the turn keeps running.
    let hasLaterSegment = false;
    let followedByAnswer = false;
    const turnDisplayedRunning = Boolean(turnKey && displayedRunning(turnKey));
    if (turnKey && turnEnd !== undefined) {
      for (let index = groupLastIndex + 1; index <= turnEnd; index += 1) {
        if (turnKeys[index] !== turnKey) continue;
        const later = timeline[index]!;
        if (isStandaloneTool(later) || (later.kind === 'user' && !isUnreceivedSteer(later)) || processItems[index]) hasLaterSegment = true;
        if ((later.kind === 'assistant' && !processItems[index])
          || (isStandaloneTool(later) && !isQuestionTool(later) && (() => {
            const live = toolItemLiveness(later, { stale: !turnDisplayedRunning });
            return !live.active && !live.incomplete;
          })())) {
          followedByAnswer = true;
        }
      }
    }
    // `activeTurns` drops the turn as soon as the session phase goes idle. An opening run that is
    // still `running` or `queued` has not settled, so the active tail block stays in progress until
    // it does; earlier completed stages before an interaction tool or steer do not.
    const groupRunning = turnDisplayedRunning && !hasLaterSegment;
    const groupEndsTurn = Boolean(turnKey && turnEnd === groupLastIndex);
    // Failure still opens its work by default; the result itself is always outside that fold.
    const issueCount = (failureIndexesByTurn.get(turnKey!) ?? []).filter(index => index >= groupStart).length;
    // The block carries the footer only when the turn ends on it without an answer.
    const carries = groupEndsTurn && !finalAnswerIndexByTurn.has(turnKey!);
    const settled = carries && !groupRunning && turnKey !== processingTurn;
    // A turn that stopped on a tool, as an interrupted one does, has no answer row to carry the
    // copy action, so its footer copies the turn's latest prose — what that row would have copied.
    const answerText = settled ? answerBefore(groupLastIndex) : undefined;
    const hasIncompleteTools = items.some((item) => item.kind === 'tool' && toolItemLiveness(item, { stale: !groupRunning }).incomplete);
    // `cancelled` is the older outline spelling of a stop. `interrupted` is the same end. `outcome_unknown` stays open without claiming "已停止".
    const outlineStopped = turnStatus === 'interrupted' || turnStatus === 'cancelled';
    const outcomeUnknown = Boolean(turnStatus === 'outcome_unknown' || (turnKey && outcomeUnknownTurns.has(turnKey)));
    const interrupted = Boolean(turnKey && (interruptedTurns.has(turnKey) || outlineStopped || groupLastIndex < (lastSteerIndexByTurn.get(turnKey) ?? -1)));
    const stopped = Boolean(!outcomeUnknown && turnKey && groupEndsTurn && (interruptedTurns.has(turnKey) || outlineStopped));
    // Earlier process blocks before a mid-turn interaction tool (such as AskUserQuestion) finish
    // their own running indicator, but stay expanded until the whole turn completes normally so
    // all process segments in the turn fold together once the reply is done.
    const turnCompleted = !turnDisplayedRunning && (turnStatus === undefined || turnStatus === 'completed') && !openingStillOpen;
    const canAutoFold = turnCompleted && !interrupted && !outcomeUnknown && issueCount === 0 && followedByAnswer && !hasIncompleteTools;
    const first = items[0]!;
    // The first block of a lane turn is keyed by the turn rather than by its first item: older rows of
    // the same turn paging in above would otherwise remount the whole block, open tools and all.
    const laneTurn = laneTurnOf(first);
    const key = laneTurn !== undefined && !turnBlocks.has(laneTurn) ? `${TURN_BLOCK}${laneTurn}` : `process:${first.key}`;
    if (laneTurn !== undefined) turnBlocks.add(laneTurn);
    add({
      type: 'process', key, items, gaps: items.map((item, index) => index ? contentGap(itemContent(items[index - 1]!), itemContent(item)) : ''),
      gap: rowGap(previousRow, undefined, turnKey === rowTurnKey), running: groupRunning, settled, footer: !carries ? 'none' : settled ? 'shown' : 'held', endsTurn: groupEndsTurn, followedByAnswer,
      interrupted, stopped, hasIncompleteTools, turnStatus, canAutoFold,
      issueCount, answerText, runId: settled && turnKey ? sentRunByTurn.get(turnKey) : undefined,
    }, turnKey, groupStart, groupKeyBefore);
  };

  let lastTurnKey = startIndex > 0 ? prior!.keyBefore[resume]! : '';
  for (let index = startIndex; index < timeline.length; index += 1) {
    const item = timeline[index]!;
    const turnKey = turnKeys[index]!;
    const before = lastTurnKey;
    const rowStart = index;
    // A turn the CLI woke with "task finished" notices (it injects them as user messages) gets one
    // trigger row naming the source, the way DeepSeek Harness presents a non-human turn trigger,
    // instead of reading as if the user had sent those notices.
    if (item.kind === 'task_notification' && turnKey !== lastTurnKey) {
      // The CLI gives each injected notice its own turn id, so the batch is recognised by being
      // consecutive rather than by sharing a turn: they woke the same reply.
      const notices: TaskNotice[] = [];
      while (index < timeline.length && timeline[index]!.kind === 'task_notification') {
        notices.push(timeline[index] as TaskNotice);
        index += 1;
      }
      index -= 1;
      flushGroup();
      add({ type: 'trigger', key: `trigger:${notices[0]!.key}`, notices, gap: rowGap(previousRow, notices[0]!, false, true) }, turnKey, rowStart, before);
      lastTurnKey = turnKey;
      continue;
    }
    // Compaction and task updates remain in the same disclosure as the surrounding work.
    // They do not move its last output index or make a settled process start running again.
    const inProcess = processItems[index] || (processActivity(item) && group.length > 0 && groupTurnKey === turnKey);
    if (inProcess && group.length && groupTurnKey !== turnKey) flushGroup();
    if (inProcess) {
      if (!group.length) { groupTurnKey = turnKey; groupStart = index; groupKeyBefore = before; }
      group.push(item);
      if (item.kind !== 'activity') groupLastIndex = index;
      lastTurnKey = turnKey;
      continue;
    }
    flushGroup();
    lastTurnKey = turnKey;
    const finalAnswer = finalAnswerIndexByTurn.get(turnKey);
    // The turn's answer, or what would be it if the turn ended now.
    const carries = finalAnswer === undefined
      ? (item.kind === 'assistant' || item.kind === 'status' || isStandaloneTool(item)) && lastTurnEnd(index)
      : item.kind === 'assistant' && finalAnswer === index;
    // For a user row, `settled` records that same-turn output already follows it.
    const settled = item.kind === 'user'
      ? !lastTurnEnd(index)
      : carries && !activeTurns.has(turnKey) && turnKey !== processingTurn;
    const answerText = settled && (item.kind === 'status' || item.kind === 'tool') ? answerBefore(index) : undefined;
    // A status row (run_cancelled) already says it stopped; an answer, prompt or decision tool left last says it here.
    const outlineStatus = turnStatusOf(turnKey);
    const outcomeUnknown = outlineStatus === 'outcome_unknown' || outcomeUnknownTurns.has(turnKey);
    const stopped = !outcomeUnknown && (interruptedTurns.has(turnKey) || outlineStatus === 'interrupted' || outlineStatus === 'cancelled') && lastTurnEnd(index) && (item.kind === 'assistant' || item.kind === 'user' || isStandaloneTool(item));
    add({ type: 'item', key: item.key, item, gap: rowGap(previousRow, item, turnKey === rowTurnKey), settled, footer: !carries ? 'none' : settled ? 'shown' : 'held', metrics: carries && settled ? metricsForTurn(turnKey) : undefined, runId: carries && settled ? sentRunByTurn.get(turnKey) : undefined, answerText, stopped }, turnKey, rowStart, before);
  }
  flushGroup();
  if (rows.length) grouped.push(rows);

  // Rebuilt turns still hand back an earlier object wherever their rows came out the same.
  const previousByKey = new Map(previous?.slice(resume).map((turn) => [turn.key, turn]));
  const result: TranscriptTurn[] = previous && resume > 0 ? previous.slice(0, resume) : [];
  for (const next of grouped) {
    const key = next[0]!.key;
    const old = previousByKey.get(key);
    let same = old?.rows.length === next.length;
    for (let index = 0; index < next.length; index += 1) {
      const oldRow = old?.rows[index];
      if (sameRow(oldRow, next[index]!)) next[index] = oldRow;
      else same = false;
    }
    result.push(same && old ? old : { key, rows: next });
  }

  const nextPlan: Plan = {
    timeline, turnKeys,
    starts: prior && resume > 0 ? [...prior.starts.slice(0, resume), ...starts] : starts,
    keyBefore: prior && resume > 0 ? [...prior.keyBefore.slice(0, resume), ...keyBefore] : keyBefore,
    keys: prior && resume > 0 ? prior.keys.slice(0, resume) : [],
    contexts: prior && resume > 0 ? prior.contexts.slice(0, resume) : [],
  };
  for (let turn = nextPlan.keys.length; turn < nextPlan.starts.length; turn += 1) {
    const end = nextPlan.starts[turn + 1] ?? timeline.length;
    const keys = new Set<string>();
    for (let index = nextPlan.starts[turn]!; index < end; index += 1) keys.add(turnKeys[index]!);
    const list = [...keys];
    nextPlan.keys.push(list);
    nextPlan.contexts.push(list.flatMap(contextOf));
  }
  // Nothing moved: hand back the very array, so anything keyed on it stays put too.
  const unchanged = previous && result.length === previous.length && result.every((turn, index) => turn === previous[index]);
  if (unchanged) {
    plans.set(previous, nextPlan);
    return previous as TranscriptTurn[];
  }
  plans.set(result, nextPlan);
  return result;
}
