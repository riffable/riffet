import type { NativeQueue, Run, SessionControlSnapshot } from '@contracts';
import { isSteerRun, runAllows, runOccupying, runStanding, runStatusIn } from '../../../../../packages/timeline/src/standing';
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

/**
 * A queued message (not a steer) the server holds: it can still be sent now, edited or withdrawn.
 * The control snapshot decides (`placement === 'queued'`); only a server that sends none (an older
 * one) leaves it to the run's own delivery state.
 */
export function inQueue(run: Run, control?: SessionControlSnapshot): boolean {
  if (control) return control.inbox.some((entry) => entry.placement === 'queued' && (entry.id === run.id || entry.commandId === run.commandId));
  return !isSteerRun(run) && sendPhase(run) === 'queued';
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

