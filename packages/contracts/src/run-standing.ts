import { bucketOf, executionOfLifecycle, type RunLifecycle, type TurnExecution } from './run-lifecycle.js';

/** Where a native run stands, as a client shows it. Computed by the server from the run's lifecycle; clients do not infer it. */
export type RunStatus =
  /** Client-local only: the client's own copy before the server answered. The server never sends it. */
  | 'submitting'
  /** Waits its turn in the queue. */
  | 'queued'
  /** Taken up: the runtime is starting or the input is being written. */
  | 'sending'
  /** Taken up, the CLI is being resumed. */
  | 'resuming'
  /** A steer waiting for a step boundary. */
  | 'waiting_boundary'
  /** Written, its echo not seen yet. */
  | 'awaiting_receipt'
  /** The CLI has it and nothing more is tracked of it: a steer (its turn is its target's), or a message that was let go before its turn was watched. */
  | 'received'
  /** A message whose turn runs. */
  | 'running'
  /** A message whose turn completed. */
  | 'completed'
  /** Delivery not confirmed. */
  | 'unconfirmed'
  /** Received, how its turn ended is not known (or a stop nobody confirmed). */
  | 'outcome_unknown'
  /** Received, the turn failed. */
  | 'task_failed'
  /** Never received: not sent or rejected. */
  | 'send_failed'
  /** Stopped by the user, cancelled by the provider, or cut off when the CLI exited. */
  | 'stopped'
  /** Withdrawn before it was written, or replaced by a steer. */
  | 'cancelled';

/** `retry` is client-local only, like `submitting`: the server never sends it. */
export type RunAction = 'check' | 'restore' | 'cancel' | 'retry';

/**
 * How far the input got. `unwritten`: the CLI does not have it (waiting, being prepared, withdrawn, not sent, refused).
 * `written`: written to the CLI with no word that it was taken. `received`: the CLI's echo, the provider's
 * acknowledgement of the call, or the outcome of the turn it started says it was taken.
 */
export type RunInput = 'unwritten' | 'written' | 'received';

export interface RunStanding {
  status: RunStatus;
  kind: 'message' | 'steer';
  input: RunInput;
  /** It was a steer first and goes on as a message (the lifecycle's `sentOn`). */
  sentOn?: true;
  /** It still holds the conversation: queued, being delivered, running, or unconfirmed and holding the queue (lifecycle bucket `active`). */
  occupying: boolean;
  /** What the user may do with this run that depends on the run alone. Session-dependent actions (send now, steer, edit) stay on the inbox entry. */
  actions: RunAction[];
}

/** How a message's turn ended, or is going. */
function executionStatus(execution: TurnExecution | undefined, occupying: boolean): RunStatus {
  if (!execution) return occupying ? 'running' : 'completed';
  switch (execution.kind) {
    // A stop nobody confirmed: whether the turn still runs is not known, whether or not it is still watched.
    case 'running': return execution.stopUnconfirmed ? 'outcome_unknown' : 'running';
    case 'unresolved': return 'outcome_unknown';
    case 'settled':
      switch (execution.outcome) {
        case 'completed': return 'completed';
        case 'failed': return 'task_failed';
        case 'cancelled': case 'stopped': return 'stopped';
        case 'unknown':
          if (execution.finality === 'inferred') {
            if (execution.by === 'released') return 'received';
            if (execution.by === 'runtime_exit') return 'stopped';
          }
          return 'outcome_unknown';
      }
  }
}

function statusOf(lifecycle: RunLifecycle, occupying: boolean): RunStatus {
  const { ingress } = lifecycle;
  switch (ingress.kind) {
    case 'queued': return 'queued';
    case 'preparing': return ingress.step === 'resuming' ? 'resuming' : ingress.step === 'awaiting_boundary' ? 'waiting_boundary' : 'sending';
    case 'fenced': return ingress.phase === 'awaiting_echo' ? 'awaiting_receipt' : 'sending';
    case 'delivered': return lifecycle.role === 'steer' ? 'received' : executionStatus(executionOfLifecycle(lifecycle), occupying);
    case 'unconfirmed_blocking': return 'unconfirmed';
    case 'unconfirmed_released': {
      if (ingress.proof === 'stop_confirmed') return 'stopped';
      const execution = executionOfLifecycle(lifecycle);
      return ingress.proof === 'turn_settled' && execution ? executionStatus(execution, occupying) : 'unconfirmed';
    }
    case 'aborted': return ingress.cause === 'withdrawn' || ingress.cause === 'replaced_by_steer' ? 'cancelled' : 'send_failed';
  }
}

function inputOf(lifecycle: RunLifecycle): RunInput {
  const { ingress } = lifecycle;
  switch (ingress.kind) {
    case 'queued': case 'preparing': case 'aborted': return 'unwritten';
    case 'delivered': return 'received';
    case 'fenced': return ingress.providerAcceptedAt !== undefined ? 'received' : 'written';
    case 'unconfirmed_blocking': return 'written';
    // Only the provider's own end proves the CLI took it; a guessed end leaves it unconfirmed.
    case 'unconfirmed_released': {
      const execution = executionOfLifecycle(lifecycle);
      return ingress.proof === 'turn_settled' && execution?.kind === 'settled' && execution.finality === 'authoritative' ? 'received' : 'written';
    }
  }
}

/** Pure over the lifecycle: nothing of the run or its session is read. */
export function standingOf(lifecycle: RunLifecycle): RunStanding {
  const occupying = bucketOf(lifecycle) === 'active';
  const status = statusOf(lifecycle, occupying);
  const { ingress } = lifecycle;
  const actions: RunAction[] = [];
  if (status === 'unconfirmed' || status === 'outcome_unknown') actions.push('check');
  if (ingress.kind === 'aborted' && ingress.restorable) actions.push('restore');
  if (ingress.kind === 'queued' || ingress.kind === 'preparing') actions.push('cancel');
  return {
    status, kind: lifecycle.role, input: inputOf(lifecycle), ...(lifecycle.role === 'message' && lifecycle.sentOn ? { sentOn: true as const } : {}), occupying, actions,
  };
}
