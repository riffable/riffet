import type { InboxEntry, NativeQueue, Run, Session, SessionControlSnapshot } from '@contracts';
import type { TimelineItem } from './model';
import { hasReceivedInput, isInFlight, isSteerRun, runOccupying, runStanding, runStatusIn } from '../../../../../packages/timeline/src/standing';
export { nativeTaskOutcome } from '../../../../../packages/timeline/src/failures';

export type NativeDeliveryStatus = '' | 'sending' | 'waiting_boundary' | 'awaiting_receipt' | 'steer_fallback' | 'resuming' | 'outcome_unknown' | 'unconfirmed' | 'task_failed' | 'send_failed' | 'stopped' | 'cancelled';

/** A steer the server could not hand to its turn goes on as a message. */
export function steerFellBack(run: Run): boolean {
  const standing = runStanding(run);
  return standing?.kind === 'message' && standing.sentOn === true;
}

/**
 * What a prompt says about its delivery, in the words the interface has labels for. A turn stopped after the
 * prompt arrived is the turn's outcome, not the prompt's: `stopShown` false leaves `stopped` to the row that ends
 * the turn. Output of the turn already seen (`hasTurnOutput`) means a message is past sending, whatever the status says.
 */
export function nativeDeliveryStatus(run: Run, stopShown = true, hasTurnOutput = false): NativeDeliveryStatus {
  const standing = runStanding(run);
  if (!standing) return '';
  const { status, sentOn } = standing;
  const received = hasTurnOutput && standing.kind === 'message';
  switch (status) {
    case 'submitting': case 'queued': case 'sending': return sentOn ? 'steer_fallback' : received ? '' : 'sending';
    case 'resuming': return sentOn ? 'steer_fallback' : received ? '' : status;
    case 'waiting_boundary': return sentOn ? 'steer_fallback' : status;
    // Written, echo not seen: a message shows it the same as still being written; only a steer keeps its own label.
    case 'awaiting_receipt': return sentOn ? 'steer_fallback' : standing.kind === 'steer' ? status : received ? '' : 'sending';
    case 'received': case 'running': case 'completed': return sentOn ? 'steer_fallback' : '';
    case 'unconfirmed': return received ? 'outcome_unknown' : status;
    case 'send_failed': return received ? 'task_failed' : status;
    case 'outcome_unknown': case 'task_failed': case 'cancelled': return status;
    case 'stopped': return stopShown ? status : '';
  }
}

/**
 * Where a message sent to the CLI stands, as the client sees it. The places that ask "is it still
 * queued", "can it still be sent now or withdrawn" and "where does it show" all read it here, so
 * they cannot disagree about the same run in the same frame.
 *
 *   submitting ─▶ queued ─▶ starting ─▶ sent
 *        └───────────┴──────────┴──────▶ uncertain · failed · cancelled
 *
 * `submitting` is this tab's own copy before the server answered; `starting` is
 * the server preparing and dispatching it; `sent` is the CLI having it.
 */
export type SendPhase = 'submitting' | 'queued' | 'starting' | 'sent' | 'uncertain' | 'failed' | 'cancelled';

export function sendPhase(run: Run): SendPhase | undefined {
  const standing = runStanding(run);
  if (!standing) return undefined;
  switch (standing.status) {
    case 'submitting': return 'submitting';
    case 'queued': return 'queued';
    case 'sending': case 'resuming': case 'waiting_boundary': return 'starting';
    case 'awaiting_receipt': case 'received': case 'running': case 'completed': return 'sent';
    case 'unconfirmed': case 'outcome_unknown': return 'uncertain';
    case 'task_failed': case 'send_failed': return 'failed';
    case 'stopped': case 'cancelled': return 'cancelled';
  }
}

/** Consume each local request once, even when the stream delivers several receipts together. */
export function takeTerminalResult(requested: Set<string>, runs: readonly Run[]): boolean {
  if (!requested.size) return false;
  let delivered = false;
  const pending = new Set<string>();
  for (const run of runs) {
    if (!requested.has(run.commandId)) continue;
    if (isInFlight(run)) pending.add(run.commandId);
    else if (hasReceivedInput(run) && runStatusIn(run, 'received', 'running', 'completed')) delivered = true;
  }
  for (const id of requested) if (!pending.has(id)) requested.delete(id);
  return delivered;
}

/**
 * Whether a known Run can still occupy the queue dock. On the server (`control.ts#placementOf`),
 * only an ordinary (non-steer) message still in `queued` (or this tab's unanswered `submitting`
 * copy) can be placed in `queued`; once a fresher `run` frame or local settle moves it onward,
 * a stale `control.inbox` entry must not keep it docked.
 */
export function canHoldQueuePlace(run: Run): boolean {
  return !isSteerRun(run) && runStatusIn(run, 'queued', 'submitting');
}

/**
 * A queued message (not a steer) the server holds: it can still be sent now, edited or withdrawn.
 * The control snapshot decides (`placement === 'queued'`); only a server that sends none (an older
 * one) leaves it to the run's own delivery state.
 */
export function inQueue(run: Run, control?: SessionControlSnapshot): boolean {
  if (!canHoldQueuePlace(run)) return false;
  if (control) return control.inbox.some((entry) => entry.placement === 'queued' && (entry.id === run.id || entry.commandId === run.commandId));
  return sendPhase(run) === 'queued';
}

/** A dock-only Run synthesized from a server inbox entry before its `run` frame has arrived. */
function inboxEntryRun(
  entry: InboxEntry,
  sessionId: string,
  session?: Pick<Session, 'model' | 'mode' | 'approval' | 'configRevision'>,
): Run {
  const delivery = entry.status === 'preparing' ? 'preparing'
    : entry.status === 'sending' ? 'dispatching'
    : entry.status === 'uncertain' ? 'uncertain'
    : entry.status === 'failed' ? 'failed'
    : 'queued';
  const state = entry.status === 'failed' ? 'failed'
    : entry.status === 'uncertain' ? 'interrupted'
    : 'queued';
  return {
    id: entry.id,
    sessionId,
    commandId: entry.commandId,
    prompt: entry.prompt.text,
    state,
    ...(entry.error ? { error: entry.error, ...(entry.errorRef ? { errorRef: entry.errorRef } : {}) } : {}),
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    native: {
      standing: entry.standing,
      ...(entry.kind === 'steer' ? { intent: 'steer' as const } : {}),
      input: entry.prompt,
      ...(entry.contextSnapshots ? { contextSnapshots: entry.contextSnapshots } : {}),
      config: { ...(session?.model ? { model: session.model } : {}), mode: session?.mode ?? 'agent', ...(session?.approval ? { approval: session.approval } : {}) },
      fingerprint: 'control-inbox',
      delivery,
      attempt: 0,
      ...(entry.diagnostic ? { diagnostic: entry.diagnostic } : {}),
      configRevision: session?.configRevision ?? 0,
    },
  };
}

/**
 * Resolves the runs that belong in the composer queue dock rather than the main transcript.
 *
 * When the server's `control` snapshot is present, `control.inbox` (`placement === 'queued'`) is
 * authoritative, with two race guards so messages never bounce between the transcript and the dock
 * while HTTP responses, `run` frames, and `control` frames arrive in separate tasks:
 * 1. A known Run whose fresher state already left `queued`/`submitting` (e.g. cancelled, replaced
 *    by steer, or started sending) is dropped even before the next `control` frame removes it.
 * 2. Both local `submitting` copies AND freshly accepted `queued` runs not yet listed in
 *    `control.inbox` stay docked whenever a live turn, a hold, or an earlier occupying message
 *    would queue them on the server.
 */
export function resolveQueuedRuns(
  runs: readonly Run[],
  control: SessionControlSnapshot | undefined,
  options: {
    sessionId?: string;
    session?: Pick<Session, 'model' | 'mode' | 'approval' | 'configRevision'>;
    working: boolean;
    inlineCommandId?: string;
    queue?: NativeQueue;
  },
): Run[] {
  const { working, inlineCommandId, queue, session } = options;
  const sessionId = options.sessionId || runs[0]?.sessionId || '';
  if (control) {
    const byId = new Map(runs.map((run) => [run.id, run]));
    const byCommand = new Map<string, Run>();
    for (const run of runs) {
      if (!run.commandId) continue;
      const prior = byCommand.get(run.commandId);
      // A server receipt outranks this tab's copy when both still share a command id.
      if (!prior || prior.native?.fingerprint === 'client-pending') byCommand.set(run.commandId, run);
    }
    const inInbox = new Set<string>();
    let inboxHasOccupyingMessage = false;
    for (const entry of control.inbox) {
      if (entry.id) inInbox.add(entry.id);
      if (entry.commandId) inInbox.add(entry.commandId);
      if (entry.kind !== 'message') continue;
      const known = byId.get(entry.id) ?? (entry.commandId ? byCommand.get(entry.commandId) : undefined);
      if (known ? !isSteerRun(known) && runOccupying(known) : (entry.standing ? entry.standing.occupying : entry.status !== 'failed')) {
        inboxHasOccupyingMessage = true;
      }
    }
    const queued: Run[] = [];
    const added = new Set<string>();
    const addedCommands = new Set<string>();
    for (const entry of control.inbox) {
      if (entry.placement !== 'queued') continue;
      const known = byId.get(entry.id) ?? (entry.commandId ? byCommand.get(entry.commandId) : undefined);
      if (known && known.native?.fingerprint !== 'client-pending') {
        if (!canHoldQueuePlace(known) || known.commandId === inlineCommandId || added.has(known.id) || (known.commandId && addedCommands.has(known.commandId))) continue;
        added.add(known.id);
        if (known.commandId) addedCommands.add(known.commandId);
        queued.push(known);
        continue;
      }
      // If only a local placeholder exists, prefer it while it is `submitting` so dock actions can
      // resolve its id in `runs`; if the local copy was marked `unconfirmed` (e.g. lost HTTP), the
      // server's inbox entry outranks it rather than hiding a confirmed queued message.
      const resolved = known && canHoldQueuePlace(known) ? known : inboxEntryRun(entry, sessionId, session);
      if (resolved.commandId === inlineCommandId || added.has(resolved.id) || (resolved.commandId && addedCommands.has(resolved.commandId))) continue;
      added.add(resolved.id);
      if (resolved.commandId) addedCommands.add(resolved.commandId);
      queued.push(resolved);
    }
    const sessionBlocked = control.activeTurn !== null || Boolean(control.held);
    let earlierOccupying = inboxHasOccupyingMessage;
    for (const run of runs) {
      const unlisted = !inInbox.has(run.id) && (!run.commandId || !inInbox.has(run.commandId));
      const ordinary = !isSteerRun(run);
      if (
        unlisted
        && ordinary
        && !added.has(run.id)
        && (!run.commandId || !addedCommands.has(run.commandId))
        && run.commandId !== inlineCommandId
        && canHoldQueuePlace(run)
      ) {
        if (sessionBlocked || earlierOccupying) {
          added.add(run.id);
          if (run.commandId) addedCommands.add(run.commandId);
          queued.push(run);
        }
      }
      if (ordinary && runOccupying(run)) earlierOccupying = true;
    }
    return queued;
  }
  // Fallback for a server that sends no control snapshot.
  // The run the server starts next when nothing runs: the oldest one it holds. None while an
  // earlier send is still on its way into the CLI: the session is about to work, and the rest wait.
  const starting = runs.some((run) => sendPhase(run) === 'starting' || runStatusIn(run, 'awaiting_receipt'));
  const next = starting ? undefined : runs.reduce<Run | undefined>((first, run) => inQueue(run) && (!first || run.createdAt < first.createdAt) ? run : first, undefined);
  return runs.filter((run) => messagePlace(run, working, run === next, queue) === 'dock' && run.commandId !== inlineCommandId);
}

/**
 * Row keys in `timeline` owned by `queuedRuns`. Matches by row key (`user:<commandId>`), attached
 * `item.run.id`, and `item.event.runId` so a server `user:` row never leaks into the transcript
 * while its local/server run identity is converging.
 */
export function queuedRowKeys(timeline: readonly TimelineItem[], queuedRuns: readonly Run[]): Set<string> {
  if (!queuedRuns.length) return new Set();
  const ids = new Set<string>();
  const keys = new Set<string>();
  for (const run of queuedRuns) {
    ids.add(run.id);
    keys.add(`user:${run.commandId || run.id}`);
    keys.add(`user:${run.id}`);
  }
  const hidden = new Set<string>();
  for (const item of timeline) {
    if (item.kind !== 'user') continue;
    if (
      keys.has(item.key)
      || (item.run !== undefined && ids.has(item.run.id))
      || (item.event.runId !== undefined && ids.has(item.event.runId))
    ) {
      hidden.add(item.key);
    }
  }
  return hidden;
}

/**
 * Where the message shows: in the dock above the composer while it waits its turn, else in the
 * transcript.
 *
 * The server says where its queue stands (`NativeStatus.queue`): a queued message is in the dock
 * unless it is the one starting now (`next`, nothing holding it), and a send it has not answered yet
 * goes where it will land, the dock when something holds the queue or starts before it. A run newer
 * than the answer it arrived with (no `next` yet) is placed by [next], the oldest one the server holds.
 *
 * An older server says nothing of its queue. Then a send the server has not answered goes to the dock
 * while the session is working, and the one it starts first when nothing runs ([next], with no stated
 * reason to wait) stays in the transcript, so a direct send does not pass through the dock.
 */
export function messagePlace(run: Run, sessionWorking: boolean, next = false, queue?: NativeQueue): 'dock' | 'transcript' {
  if (isSteerRun(run)) return 'transcript';
  const phase = sendPhase(run);
  if (queue) {
    if (phase === 'queued') return queue.held ? 'dock' : queue.next === run.id || !queue.next && next ? 'transcript' : 'dock';
    return phase === 'submitting' && (queue.held || queue.next) ? 'dock' : 'transcript';
  }
  if (phase === 'queued') return sessionWorking || !next ? 'dock' : 'transcript';
  return phase === 'submitting' && sessionWorking ? 'dock' : 'transcript';
}

