import { SESSION_RUNTIME_POOL, type LaneToolSummary, type NativeActivity, type TimelineRow } from '@contracts';
import { boundedCache } from '@/lib/bounded-cache';
import { registerCache } from '@/lib/cache-registry';
import { onSessionsDeleted } from '@/lib/session-deletion';
import { onTranscriptsCleared } from '@/lib/transcript-store';
import { NativeJobStore, SubagentStore, type SubagentBrief } from './subagents';

/**
 * Per-conversation view state kept warm alongside `SessionRuntimePool` so switching back to a
 * recent session restores subagents, jobs, linked activities, subagent briefs, measured virtual
 * heights, and remembered disclosure choices on the very first paint.
 */
export interface WarmSessionView {
  readonly sessionId: string;
  readonly subagents: SubagentStore;
  readonly jobs: NativeJobStore;
  readonly summarySeq: Map<string, number>;
  summaryGeneration: string | undefined;
  summaryThread: string | undefined;
  summaryRows: readonly TimelineRow[] | undefined;
  summaryList: readonly LaneToolSummary[] | undefined;
  readonly linkedActivities: Map<string, NativeActivity>;
  readonly summaryBriefs: Map<string, SubagentBrief>;
  readonly heights: Map<string, number>;
  readonly remembered: Map<string, unknown>;
  heightsResetVersion: number;
}

/** Creates an isolated (unpooled) view record for replay/unit tests or fresh cache admission. */
export function createWarmSessionView(sessionId: string): WarmSessionView {
  return {
    sessionId,
    subagents: new SubagentStore(),
    jobs: new NativeJobStore(),
    summarySeq: new Map(),
    summaryGeneration: undefined,
    summaryThread: undefined,
    summaryRows: undefined,
    summaryList: undefined,
    linkedActivities: new Map(),
    summaryBriefs: new Map(),
    heights: new Map(),
    remembered: new Map(),
    heightsResetVersion: -1,
  };
}

const warmViews = boundedCache<string, WarmSessionView>({ limit: SESSION_RUNTIME_POOL.maxEntries });
registerCache('session-views', {
  size: () => warmViews.size,
  limit: SESSION_RUNTIME_POOL.maxEntries,
  clear: () => warmViews.clear(),
});
onTranscriptsCleared(() => warmViews.clear());
onSessionsDeleted((ids) => { for (const id of ids) warmViews.delete(id); });

/** Returns the warm view for [sessionId] (promoting to MRU) or creates and caches a new one. */
export function getWarmSessionView(sessionId: string): WarmSessionView {
  const existing = warmViews.get(sessionId);
  if (existing) return existing;
  const created = createWarmSessionView(sessionId);
  warmViews.set(sessionId, created);
  return created;
}

/** Clears lane-scoped summary state while keeping measured heights and remembered UI choices. */
export function resetWarmSessionView(view: WarmSessionView): void {
  view.summarySeq.clear();
  view.subagents.clear();
  view.jobs.clear();
  view.summaryRows = undefined;
  view.summaryList = undefined;
  view.linkedActivities.clear();
  view.summaryBriefs.clear();
}

export function dropWarmSessionView(sessionId: string): void {
  warmViews.delete(sessionId);
}

export function clearWarmSessionViews(): void {
  warmViews.clear();
}

function applySubagentSummary(
  toolCallId: string,
  seq: number,
  createdAt: string,
  summary: NonNullable<Extract<TimelineRow, { kind: 'tool' }>['subagent']>,
  subagents: SubagentStore,
  consumed: Map<string, number>,
): void {
  const canonical = subagents.canonical(toolCallId, summary.agentId);
  const summaryKey = `sub:${canonical}`;
  const held = subagents.get(toolCallId);
  // A newer claim under an old alias can name a different agent. Its transcript and descriptive
  // metadata start afresh; only an unidentified entry or this same agent may supply history.
  const previous = !held?.agentId || held.agentId === summary.agentId ? held : undefined;
  // A resumed/repaired child can have several tool rows. Their canonical entry shares one
  // watermark; an older alias may join it, but must not move its current lane or execution state.
  if ((consumed.get(summaryKey) ?? -1) > seq) {
    const current = subagents.get(canonical);
    if (current && previous !== current) subagents.set(toolCallId, current);
    return;
  }
  consumed.set(summaryKey, seq);
  const startedAt = summary.startedAt ?? createdAt;
  if (
    previous?.agentId === summary.agentId
    && previous.running === summary.running
    && previous.title === summary.title
    && previous.model === summary.model
    && previous.subagentType === summary.subagentType
    && previous.lane === summary.lane
    && previous.status === summary.status
    && previous.activeTurnId === summary.turnId
    && previous.startedAt === startedAt
    && previous.endedAt === summary.endedAt
  ) return;
  subagents.set(toolCallId, {
    ...previous,
    events: previous?.events ?? [],
    agentId: summary.agentId,
    running: summary.running,
    lane: summary.lane,
    status: summary.status,
    activeTurnId: summary.turnId,
    startedAt,
    endedAt: summary.endedAt,
    ...(summary.title ? { title: summary.title } : {}),
    ...(summary.model ? { model: summary.model } : {}),
    ...(summary.subagentType ? { subagentType: summary.subagentType } : {}),
  });
}

function recordLinkedActivity(key: string, activity: NativeActivity, map: Map<string, NativeActivity>): boolean {
  const prev = map.get(key);
  map.set(key, activity);
  return !prev || prev.id !== activity.id || prev.toolCallId !== activity.toolCallId;
}

/**
 * Applies window-independent `toolSummaries` from `hello` and `toolSummaries` frames.
 * Returns true when `linkedActivities` or `summaryBriefs` changed.
 */
export function writeLaneToolSummaries(summaries: readonly LaneToolSummary[], view: WarmSessionView): boolean {
  let metaChanged = false;
  for (const summary of summaries) {
    if ((view.summarySeq.get(summary.key) ?? -1) > summary.seq) continue;
    view.summarySeq.set(summary.key, summary.seq);
    if (summary.job && view.jobs.get(summary.job.toolCallId) !== summary.job) view.jobs.set(summary.job);
    if (summary.activity && recordLinkedActivity(summary.key, summary.activity, view.linkedActivities)) {
      metaChanged = true;
    }
    if (summary.brief) {
      const prev = view.summaryBriefs.get(summary.toolCallId);
      if (!prev || prev.title !== summary.brief.title || prev.detail !== summary.brief.detail) {
        view.summaryBriefs.set(summary.toolCallId, summary.brief);
        metaChanged = true;
      }
    }
    if (summary.subagent) {
      applySubagentSummary(summary.toolCallId, summary.seq, summary.createdAt, summary.subagent, view.subagents, view.summarySeq);
    }
  }
  return metaChanged;
}

/**
 * Applies tool summaries from loaded window rows or accepted live upserts.
 * Returns true when `linkedActivities` changed.
 */
export function writeToolSummaries(rows: readonly TimelineRow[], view: WarmSessionView): boolean {
  let metaChanged = false;
  for (const row of rows) {
    if (row.kind !== 'tool' || (!row.job && !row.subagent && !row.activity)) continue;
    // A page can know more than the live stream has reached. Keep that watermark even after its
    // row leaves the window, so a delayed live row or older hydration cannot undo its summary.
    if ((view.summarySeq.get(row.key) ?? -1) > row.seq) continue;
    view.summarySeq.set(row.key, row.seq);
    if (row.job && view.jobs.get(row.job.toolCallId) !== row.job) view.jobs.set(row.job);
    if (row.activity && recordLinkedActivity(row.key, row.activity, view.linkedActivities)) {
      metaChanged = true;
    }
    const summary = row.subagent;
    if (!summary) continue;
    const toolCallId = typeof row.event.data.toolCallId === 'string' ? row.event.data.toolCallId : summary.lane.slice('sub:'.length);
    applySubagentSummary(toolCallId, row.seq, row.event.createdAt, summary, view.subagents, view.summarySeq);
  }
  return metaChanged;
}
