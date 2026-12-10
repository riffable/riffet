import type { Run, RunAction, RunInput, RunStanding, RunStatus } from '../../contracts/src/index.js';

/*
 * What a client asks of a native Run goes through here: the server's `run.native.standing`, not the older
 * delivery fields. A run without `native` (or from a server that sends no standing) has none and answers no to all.
 */

export const runStanding = (run: Run | undefined): RunStanding | undefined => run?.native?.standing;

export const runStatus = (run: Run | undefined): RunStatus | undefined => run?.native?.standing?.status;

/** How far the input got: `unwritten`, `written`, or `received` (the CLI's echo, acknowledgement, or outcome). */
export const runInput = (run: Run | undefined): RunInput | undefined => run?.native?.standing?.input;

/** The CLI's own id for this run's echo, when it gave one. Identity, not state: a literal field, read the same with or without `standing`. */
export const hasEchoId = (run: Run | undefined): boolean => Boolean(run?.native?.nativeMessageId);

/** `status` is one of `statuses`. */
export const runStatusIn = (run: Run | undefined, ...statuses: RunStatus[]): boolean => {
  const status = runStatus(run);
  return status !== undefined && statuses.includes(status);
};

/** A steer: it joins the turn running, instead of starting one. */
export const isSteerRun = (run: Run | undefined): boolean => run?.native?.standing?.kind === 'steer';

/** It still holds the conversation: queued, being delivered, running, or unconfirmed and holding the queue. */
export const runOccupying = (run: Run | undefined): boolean => run?.native?.standing?.occupying === true;

/** The run alone allows this action. */
export const runAllows = (run: Run | undefined, action: RunAction): boolean => run?.native?.standing?.actions.includes(action) === true;

/** The CLI's echo, the provider's acknowledgement of the call, or the outcome of the turn it started: it was taken. */
export const hasReceivedInput = (run: Run | undefined): boolean => runInput(run) === 'received';

/** Past the write fence: written, with or without word it was taken. */
export const isDispatched = (run: Run | undefined): boolean => runInput(run) !== undefined && runInput(run) !== 'unwritten';

/** Still on its way in: waiting its turn, being written, or written and waiting for its echo. The server never sends `submitting`; it is this tab's own copy before the server answered. */
export const isInFlight = (run: Run | undefined): boolean =>
  runStatusIn(run, 'submitting', 'queued', 'sending', 'resuming', 'waiting_boundary', 'awaiting_receipt');

/** Its target turn is open: a message running, or a steer the CLI took that still holds the conversation. */
export const isTurnLive = (run: Run | undefined): boolean => runStatusIn(run, 'running') || (isSteerRun(run) && runStatusIn(run, 'received') && runOccupying(run));

/** Unconfirmed (or a stop nobody confirmed) and still holding the queue, until it is checked or let go. */
export const holdsUnconfirmed = (run: Run | undefined): boolean => runOccupying(run) && runStatusIn(run, 'unconfirmed', 'outcome_unknown');

/** Not finished delivering: being sent, or sent and not confirmed. */
export const isDeliveryOpen = (run: Run | undefined): boolean => isInFlight(run) || holdsUnconfirmed(run);

/** The send or its turn failed. A run without `native` has no standing and reads its own state. */
export const runFailed = (run: Run): boolean => run.native ? runStatusIn(run, 'task_failed', 'send_failed') : run.state === 'failed';

/** A delivery or outcome the user is told about as a problem. */
export const hasDeliveryError = (run: Run | undefined): boolean => runStatusIn(run, 'send_failed', 'task_failed', 'unconfirmed', 'outcome_unknown');

/** Withdrawn before it was written, or replaced by a steer. */
export const isWithdrawn = (run: Run | undefined): boolean => runStatusIn(run, 'cancelled');

/** A recovery that continues past this run applies only while it still holds the queue, unconfirmed. */
export const canContinueFrom = (canContinue: boolean | undefined, run: Run | undefined): boolean => Boolean(canContinue) && holdsUnconfirmed(run);

/** It is still going: a native run holds the conversation; any other reads its own state. It was in flight, or its turn is live. */
export const runOpen = (run: Run): boolean => run.native ? isInFlight(run) || isTurnLive(run) : run.state === 'running' || run.state === 'queued';

/** Its turn was stopped, withdrawn or cut off. */
export const runStopped = (run: Run): boolean => run.native ? runStatusIn(run, 'stopped', 'cancelled') : run.state === 'interrupted' || run.state === 'cancelled';

/** Its turn ended and how is not known. */
export const runOutcomeUnknown = (run: Run): boolean => runStatusIn(run, 'outcome_unknown');
