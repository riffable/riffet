/**
 * A native Run's lifecycle as two machines (docs/TURN-LIFECYCLE.md §12): how its input got in (`IngressState`), and what
 * became of the turn it started (`TurnExecution`). The server reads stored runs into this model
 * (`apps/server/src/store/run-lifecycle.ts#lifecycleOf`) and writes it beside the older fields as `NativeRunDetails.lifecycle`.
 */

/** Why a queued message starts ahead of older ones. */
export type QueueLane = 'ordinary' | 'stop_followup' | 'steer_fallback';
export type UnconfirmedCause = 'no_receipt' | 'runtime_exit' | 'connection_lost' | 'server_restart' | 'stop_unconfirmed' | 'target_stopped';
/**
 * What let an unconfirmed input stop holding the queue. `turn_settled` is the older encoding's own: the turn got an
 * outcome before the input got a receipt, and the outcome overwrote the delivery.
 */
export type ReleaseProof = 'user' | 'later_turn' | 'target_turn_ended' | 'session_rotated' | 'runtime_ended' | 'stop_confirmed' | 'turn_settled' | 'legacy';
export type AbortCause = 'withdrawn' | 'replaced_by_steer' | 'not_sent' | 'rejected';

export interface InputReceipt {
  /** `echo`: the CLI's own record of the message. `provider`: a protocol receipt. `outcome`: only the turn's end proves it. `command`: a slash command settled on submit. */
  via: 'echo' | 'provider' | 'outcome' | 'command';
  at?: number;
  nativeMessageId?: string;
  /** Arrived after the queue fence was released: the turn it started was never watched. */
  late?: true;
}

export type IngressState =
  | { kind: 'queued'; lane: QueueLane; heldForStop?: true; refused?: { since: number; reason: 'cli_busy' | 'interaction' } }
  /** `lane`: the lane it was taken from when not the ordinary one, to return there if the CLI refuses it. */
  | { kind: 'preparing'; step: 'runtime' | 'resuming' | 'awaiting_boundary'; lane?: QueueLane }
  | { kind: 'fenced'; phase: 'writing' | 'awaiting_echo'; fencedAt?: number; submittedAt?: number; providerAcceptedAt?: number }
  /** `releasedAt`: received, and let go by the queue later while how its turn went was not known (a stop nobody confirmed). */
  | { kind: 'delivered'; receipt: InputReceipt; releasedAt?: string }
  | { kind: 'unconfirmed_blocking'; cause: UnconfirmedCause }
  | { kind: 'unconfirmed_released'; cause: UnconfirmedCause; releasedAt: string; proof: ReleaseProof }
  | { kind: 'aborted'; cause: AbortCause; restorable: boolean };

export interface TurnBinding { nativeSessionId?: string; turnId: string; previousTurnIds?: readonly string[]; namedAt?: number }

export type TurnExecution =
  /** `stopUnconfirmed`: a stop was asked for and not confirmed; the turn is still watched as running, and its own end settles it. */
  | { kind: 'running'; turn?: TurnBinding; busyAt?: number; firstOutputAt?: number; stopUnconfirmed?: true }
  /**
   * Not known to have stopped and no longer watched as running, yet the CLI may still be on it, so it holds the queue
   * until it is checked or let go: the server gave up on a stop it could not confirm, or the CLI's runtime was lost.
   */
  | { kind: 'unresolved'; turn?: TurnBinding; cause: 'stop_unconfirmed' | 'runtime_lost' }
  | { kind: 'settled'; finality: 'authoritative'; turn?: TurnBinding; at?: number; error?: string;
      by: 'provider' | 'user_stop' | 'user_ack'; outcome: 'completed' | 'failed' | 'cancelled' | 'stopped' | 'unknown' }
  | { kind: 'settled'; finality: 'inferred'; turn?: TurnBinding; at?: number; outcome: 'unknown';
      by: 'idle' | 'superseded' | 'continued' | 'runtime_exit' | 'dropped' | 'released' };

type Unwritten = Extract<IngressState, { kind: 'queued' | 'preparing' | 'aborted' }>;
type Written = Exclude<IngressState, Unwritten>;

export interface SteerTarget {
  nativeSessionId: string;
  turnId: string;
  ownerRunId?: string;
  /** The older encoding keeps a delivered steer's Run mirroring its turn until that turn's outcome arrives. */
  open?: true;
}

/**
 * `sentOn`: the message was a steer first and goes on as a message. It stays true for the rest of its life, whatever
 * lane it waits in and whatever becomes of it: while it has not been written again, a receipt of that first write can
 * still claim it.
 *
 * `releaseProofRequired` on a message not written yet: it was a steer the driver proved absent from the CLI only under
 * the binding it was written with (chat, terminal and its epoch), so it may be written again only under that binding.
 */
export type RunLifecycle =
  | { role: 'message'; sentOn?: true; releaseProofRequired?: true; ingress: Unwritten }
  | { role: 'message'; sentOn?: true; ingress: Written; execution?: TurnExecution }
  | { role: 'steer'; ingress: IngressState; target: SteerTarget; releaseProofRequired?: true; sourceRunId?: string };

/**
 * `active`: the scheduler still owes it something — it may hold the queue, has a deadline, or is executing.
 * `reconcilable`: released from the queue with nothing known of its turn; the CLI may still be on it.
 * `closed`: neither. A correction keyed by command or turn id can still reach a closed run.
 */
export type LifecycleBucket = 'active' | 'reconcilable' | 'closed';

/** The turn a message started, as far as anything is known of it. A steer has none: it goes into its target's turn. */
export const executionOfLifecycle = (lifecycle: RunLifecycle): TurnExecution | undefined =>
  lifecycle.role === 'message' && 'execution' in lifecycle ? lifecycle.execution : undefined;

const INGRESS_ACTIVE = new Set<IngressState['kind']>(['queued', 'preparing', 'fenced', 'unconfirmed_blocking']);

export function bucketOf(lifecycle: RunLifecycle): LifecycleBucket {
  const execution = executionOfLifecycle(lifecycle);
  if (INGRESS_ACTIVE.has(lifecycle.ingress.kind) || execution?.kind === 'running' || execution?.kind === 'unresolved'
    || lifecycle.role === 'steer' && lifecycle.target.open) return 'active';
  // Let go of the queue with part of its story unheard: no receipt yet, or a receipt that came after the release, for a
  // turn nobody watched. A stop or a turn's outcome that took the input's place in the queue settled it instead.
  const { ingress } = lifecycle;
  if (ingress.kind === 'unconfirmed_released') return !execution && ingress.proof !== 'stop_confirmed' && ingress.proof !== 'turn_settled' ? 'reconcilable' : 'closed';
  return execution?.kind === 'settled' && execution.by === 'released' ? 'reconcilable' : 'closed';
}
