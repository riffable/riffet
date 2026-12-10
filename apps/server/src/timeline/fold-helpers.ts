import { createHash } from 'node:crypto';
import type { NativeWorkbenchEvent, Run, WorkbenchEvent } from '../../../../packages/contracts/src/index.js';
import { SYNC_BUDGET, type SessionOutputsSummary, type TimelineRow, type TurnOutlineV3 } from '../../../../packages/contracts/src/sync.js';
import { nativeTaskOutcome } from '../../../../packages/timeline/src/failures.js';
import type { TimelineItem } from '../../../../packages/timeline/src/model.js';
import type { ProjectedEvent } from '../../../../packages/timeline/src/projectEvents.js';
import { POS_STEP, type RowPlace } from '../../../../packages/timeline/src/rows.js';
import { UNSPECIFIED_NATIVE_RUN_FAILURE } from '../errors.js';
import { turnMetaId, type TurnEndStatus } from '../journal/ingest.js';
import { TOMBSTONE_KIND, type JournalRow } from '../journal/journal.js';
import { agree, executionOfLifecycle, lifecycleOf } from '../store/run-lifecycle.js';

const TERMINAL_STATES = new Set<Run['state']>(['completed', 'failed', 'cancelled', 'interrupted']);

/** `run.state` is neither `queued` nor `running`, read from the lifecycle. */
export function endedRun(run: Run, label: string): boolean {
  const legacy = TERMINAL_STATES.has(run.state);
  const life = lifecycleOf(run);
  const execution = life && executionOfLifecycle(life);
  return agree(label, legacy, life ? !(['queued', 'preparing', 'fenced'].includes(life.ingress.kind) || execution?.kind === 'running'
    || (execution?.kind === 'unresolved' && execution.cause === 'stop_unconfirmed') || (life.role === 'steer' && Boolean(life.target.open))) : legacy);
}

const PREVIEW_CHARS = 120;

export type ResetReason = 'rebuilt' | 'promoted' | 'fold';

/** What subscribers hear about a lane. A `rows` change is contiguous in seq and fits one frame. */
export type TimelineChange =
  | { type: 'rows'; generation: string; from: number; to: number; upserts: TimelineRow[]; deletes: string[] }
  | { type: 'reset'; generation: string; reason: ResetReason }
  | { type: 'outline'; generation: string; turnCount: number; turns: TurnOutlineV3[] }
  | { type: 'outputs'; outputs: SessionOutputsSummary };

/** A row's latest change: its content, or the key of a row that left. */
export type RowEntry = { seq: number; row: TimelineRow } | { seq: number; key: string };

export interface TurnMeta {
  started: boolean;
  runId?: string;
  status?: TurnEndStatus;
  endedAt?: string;
  error?: string;
  endIdentity?: number;
  reopened?: boolean;
}

export interface SubagentMeta {
  agentId: string;
  title?: string;
  subagentType?: string;
  model?: string;
}

export interface TurnTally {
  turn: string;
  startPos: number;
  endPos: number;
  at: string;
  rows: number;
  nativeTurn?: string;
  preview?: string;
  runId?: string;
  hasUserMessage: boolean;
  hasAttachments: boolean;
}

export const sha1 = (text: string) => createHash('sha1').update(text).digest('hex');
export const str = (value: unknown): string | undefined => typeof value === 'string' && value ? value : undefined;
export const nativeTurnOf = (item: TimelineItem): string | undefined =>
  (item.event as Partial<NativeWorkbenchEvent>).nativeTurnId ?? (item.kind === 'user' ? item.run?.native?.nativeTurnId : undefined);
export const identityOfPos = (pos: number) => Math.floor(pos / POS_STEP);
export const isTurnReopened = (row: JournalRow): boolean =>
  row.kind === TOMBSTONE_KIND && Boolean(row.turnId) && row.nativeId === turnMetaId(row.turnId!, 'ended');

export function sameSources(left: ProjectedEvent, right: ProjectedEvent): boolean {
  return left.projectionKey === right.projectionKey && left.sourceEvents.length === right.sourceEvents.length
    && left.sourceEvents.every((event, index) => event === right.sourceEvents[index]);
}

/** What a fold reads of a run: everything but its metrics, which change all the time and no row shows. */
export const runSignature = (run: Run): string => JSON.stringify(run, (key, value) => key === 'metrics' ? undefined : value);

/**
 * The runs a timeline is built with: all but a cancellation that never reached the CLI, as the web did
 * (`NativeTimelineModel.syncPending`).
 */
export const timelineRuns = (runs: Run[]): Run[] => runs.filter(run => {
  const legacy = run.state === 'cancelled' && Boolean(run.native) && !run.native!.nativeMessageId;
  const life = lifecycleOf(run);
  const execution = life && executionOfLifecycle(life);
  // A cancellation that never reached the CLI: withdrawn or replaced, or an older server's dismissal of an unconfirmed input.
  return !agree('timeline/fold-helpers.timelineRuns', legacy, life ? life.ingress.kind === 'aborted' && (life.ingress.cause === 'withdrawn' || life.ingress.cause === 'replaced_by_steer')
    || life.ingress.kind === 'unconfirmed_released' && execution?.kind === 'settled' && execution.finality === 'authoritative' && execution.by === 'user_ack' : legacy);
});

/** `stage === 'turn_outcome_unknown'`, read from the lifecycle: the turn ended with no word of how. */
function outcomeUnknown(run: Run): boolean {
  const legacy = run.native?.stage === 'turn_outcome_unknown';
  const life = lifecycleOf(run);
  const execution = life && executionOfLifecycle(life);
  return agree('timeline/fold-helpers.turnOutlines.unknown', legacy, life ? execution?.kind === 'settled' && execution.finality === 'inferred'
    && (execution.by === 'idle' || execution.by === 'superseded' || execution.by === 'continued') : legacy);
}

/** `run.state === 'failed'`, read from the lifecycle. */
function failedState(run: Run): boolean {
  const legacy = run.state === 'failed';
  const life = lifecycleOf(run);
  const execution = life && executionOfLifecycle(life);
  return agree('timeline/fold-helpers.boundRunMessages.failed', legacy, !life ? legacy : life.ingress.kind === 'aborted' && (life.ingress.cause === 'not_sent' || life.ingress.cause === 'rejected')
    || execution?.kind === 'settled' && execution.finality === 'authoritative' && execution.by === 'provider' && execution.outcome === 'failed');
}

/** A tool card's run and call id, read back from its row key (`tool:[<run>:]<id>`, both percent-encoded). */
export function toolKeyParts(key: string): { run?: string; id: string } | undefined {
  const parts = key.split(':');
  try {
    if (parts.length === 2) return { id: decodeURIComponent(parts[1]!) };
    if (parts.length === 3) return { run: decodeURIComponent(parts[1]!), id: decodeURIComponent(parts[2]!) };
  } catch { /* not a key the fold wrote */ }
  return undefined;
}

export function subagentMetaOf(payload: unknown): SubagentMeta | null {
  const value = payload as Record<string, unknown> | undefined;
  const agentId = str(value?.agentId);
  if (!agentId) return null;
  return {
    agentId,
    ...(str(value?.title) ? { title: str(value?.title) } : {}),
    ...(str(value?.subagentType) ? { subagentType: str(value?.subagentType) } : {}),
    ...(str(value?.model) ? { model: str(value?.model) } : {}),
  };
}

/**
 * Changes in seq order as `rows` frames that each fit one SSE frame and together cover `from..to`
 * without a gap: each frame runs to its last entry's seq, the last one to `to`.
 */
export function rowFrames(generation: string, from: number, to: number, entries: readonly RowEntry[]): Array<Extract<TimelineChange, { type: 'rows' }>> {
  const frames: Array<Extract<TimelineChange, { type: 'rows' }>> = [];
  let frame: { upserts: TimelineRow[]; deletes: string[]; to: number; bytes: number } | undefined;
  const close = () => {
    if (frame) frames.push({ type: 'rows', generation, from: frames.length ? frames.at(-1)!.to + 1 : from, to: frame.to, upserts: frame.upserts, deletes: frame.deletes });
    frame = undefined;
  };
  for (const entry of entries) {
    const bytes = 'row' in entry ? Buffer.byteLength(JSON.stringify(entry.row)) : entry.key.length + 8;
    if (frame && frame.bytes + bytes > SYNC_BUDGET.frameBytes - 1024) close();
    frame ??= { upserts: [], deletes: [], to: entry.seq, bytes: 0 };
    frame.to = entry.seq;
    frame.bytes += bytes;
    if ('row' in entry) frame.upserts.push(entry.row); else frame.deletes.push(entry.key);
  }
  if (frame) frame.to = to;
  close();
  return frames;
}

/** Run messages belong to a unique turn of the same native chat; forced-stop scope supplements its native end. */
export function boundRunMessages(runs: readonly Run[], chatId: string | undefined, kind: 'failure' | 'forced-stop' = 'failure'): Map<string, string> {
  const seen = new Set<string>();
  const failures = new Map<string, string>();
  for (const run of runs) {
    const native = run.native;
    const turnId = native?.nativeTurnId;
    if (!turnId || agree('timeline/fold-helpers.boundRunMessages.steer', native.intent === 'steer', lifecycleOf(run) ? lifecycleOf(run)!.role === 'steer' : native.intent === 'steer') || !chatId || (native.nativeSessionId ?? native.cursorSessionId) !== chatId) continue;
    if (seen.has(turnId)) failures.delete(turnId);
    else if (kind === 'forced-stop' && native.diagnostic?.code === 'NATIVE_STOP_FORCED') failures.set(turnId, native.diagnostic.message);
    else if (kind === 'failure' && failedState(run) && nativeTaskOutcome(run) === 'failed' && run.error && run.error !== UNSPECIFIED_NATIVE_RUN_FAILURE) failures.set(turnId, run.error);
    seen.add(turnId);
  }
  return failures;
}

/** End metadata owns a native turn's failure; command outcomes remain available for settlement. */
export function eventsWithTurnFailures(
  sessionId: string,
  windowStart: number,
  sourceEvents: WorkbenchEvent[],
  turnMetas: ReadonlyMap<string, TurnMeta>,
  runFailures: ReadonlyMap<string, string>,
  forcedStops: ReadonlyMap<string, string> = new Map(),
): WorkbenchEvent[] {
  const legacy = new Map<string, string>();
  const contentEnds = new Map<string, number>();
  for (const event of sourceEvents) {
    const turnId = (event as Partial<NativeWorkbenchEvent>).nativeTurnId;
    const reason = event.type === 'run_failed' ? str(event.data.error) : undefined;
    if (turnId && reason) legacy.set(turnId, reason);
    if (turnId && !event.type.startsWith('run_')) contentEnds.set(turnId, Math.max(contentEnds.get(turnId) ?? 0, event.sequence));
  }
  const events = sourceEvents.filter(event => {
    if (event.type !== 'run_failed' && event.type !== 'run_cancelled' && event.type !== 'run_interrupted') return true;
    const turnId = (event as Partial<NativeWorkbenchEvent>).nativeTurnId ?? '';
    const meta = turnMetas.get(turnId);
    if (meta?.reopened) return false;
    // A reopened/corrected result also retires a former cancellation, without changing the
    // command outcome retained by the journal for settlement.
    return !meta?.status || (event.type !== 'run_failed' && meta.status === 'interrupted' && !meta.error && !forcedStops.has(turnId));
  });
  for (const [turnId, meta] of turnMetas) {
    if (meta.reopened || !meta.status) continue;
    const forced = forcedStops.get(turnId);
    const interrupted = meta.status !== 'failed' && (Boolean(forced) || meta.status === 'interrupted' && Boolean(meta.error));
    if (meta.status !== 'failed' && !interrupted || meta.endIdentity === undefined || meta.endIdentity < windowStart) continue;
    const original = meta.error ?? legacy.get(turnId) ?? runFailures.get(turnId);
    const error = forced && !original?.includes(forced) ? [original, forced].filter(Boolean).join('\n') : original;
    events.push({
      // Reopening retains the first end identity. Put the failure after any newer content of
      // its own turn, beyond that event's run-row slots and before the next journal entity.
      sessionId, sequence: Math.max(meta.endIdentity, (contentEnds.get(turnId) ?? 0) + 0.5), type: interrupted ? 'run_interrupted' : 'run_failed',
      nativeId: `${turnMetaId(turnId, 'ended')}:${interrupted ? 'interruption' : 'failure'}`, nativeTurnId: turnId,
      createdAt: meta.endedAt!, data: error ? interrupted ? { reason: error } : { error } : {},
      ...(meta.runId ? { runId: meta.runId } : {}),
    } as NativeWorkbenchEvent);
  }
  // Preserve the fast append path when no end metadata contributes to this view.
  if (events.length === sourceEvents.length && events.every((event, index) => event === sourceEvents[index])) return sourceEvents;
  return events.sort((left, right) => left.sequence - right.sequence);
}

export function accumulateTurn(turns: Map<string, TurnTally>, item: TimelineItem, place: RowPlace): void {
  const nativeTurn = nativeTurnOf(item);
  const runId = place.turn.startsWith('run:') ? place.turn.slice('run:'.length) : item.kind === 'user' ? item.run?.id : undefined;
  const preview = item.kind === 'user' ? item.text.replace(/\s+/g, ' ').trim().slice(0, PREVIEW_CHARS) : undefined;
  const tally = turns.get(place.turn);
  if (!tally) {
    turns.set(place.turn, { turn: place.turn, startPos: place.pos, endPos: place.pos, at: item.event.createdAt, rows: 1, hasUserMessage: item.kind === 'user', hasAttachments: item.kind === 'user' && item.attachments.length > 0, ...(nativeTurn ? { nativeTurn } : {}), ...(preview ? { preview } : {}), ...(runId ? { runId } : {}) });
    return;
  }
  tally.rows += 1;
  tally.startPos = Math.min(tally.startPos, place.pos);
  tally.endPos = Math.max(tally.endPos, place.pos);
  tally.nativeTurn ??= nativeTurn;
  tally.preview ??= preview || undefined;
  tally.runId ??= runId;
  tally.hasUserMessage ||= item.kind === 'user';
  tally.hasAttachments ||= item.kind === 'user' && item.attachments.length > 0;
}

/** Each turn's status: its end mark, else its run, else whether it has started without ending. */
export function buildTurnOutlines(
  turns: ReadonlyMap<string, TurnTally>,
  turnMetas: ReadonlyMap<string, TurnMeta>,
  runsById: (id: string) => Run | undefined,
): Map<string, TurnOutlineV3> {
  const outlines = new Map<string, TurnOutlineV3>();
  for (const [turn, tally] of turns) {
    const turnId = tally.nativeTurn ?? tally.runId ?? turn;
    const meta = turnMetas.get(turnId);
    const run = tally.runId ? runsById(tally.runId) : undefined;
    const status: TurnOutlineV3['status'] = meta?.status ? meta.status
      : meta?.reopened ? 'running'
        : run ? (!endedRun(run, 'timeline/fold-helpers.turnOutlines.live') ? 'running'
          : outcomeUnknown(run) ? 'outcome_unknown' : run.state as Exclude<Run['state'], 'queued'>)
          : meta?.started ? 'running' : 'completed';
    outlines.set(turn, {
      turn, turnId, startPos: tally.startPos, ...(status !== 'running' ? { endPos: tally.endPos } : {}), status, at: tally.at,
      ...(meta?.endedAt ? { endedAt: meta.endedAt } : {}), ...(tally.preview ? { preview: tally.preview } : {}), hasUserMessage: tally.hasUserMessage, hasAttachments: tally.hasAttachments, rows: tally.rows, ...(tally.runId ? { runId: tally.runId } : {}),
    });
  }
  return outlines;
}
