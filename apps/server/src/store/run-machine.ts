import type {
  IngressState, InputReceipt, QueueLane, ReleaseProof, RunLifecycle, SteerTarget, TurnBinding, TurnExecution, UnconfirmedCause,
} from './run-lifecycle.js';

/**
 * What can happen to one native Run, and what it becomes (docs/TURN-LIFECYCLE.md §12.7). `advance` is the whole rule:
 * given where a run stands and one event, where it stands next, or undefined when the event does not apply there.
 * It reads no clock and no store, so every edge it can produce is known by reading it.
 *
 * Three things hold of every sequence of events, and the property tests check them: a received input stays received,
 * a released input is never run again, and a user's stop is never undone.
 */
export type RunEvent =
  // The queue.
  | { type: 'held_for_stop' }
  | { type: 'follows_stop' }
  | { type: 'hold_lifted' }
  | { type: 'unblocked' }
  // On the way in.
  | { type: 'taken'; step?: PreparingStep }
  | { type: 'step'; step: PreparingStep }
  /** The CLI could not take it now; it goes back to its place and is tried again, for a limited time counted from `at`. */
  | { type: 'refused'; at: number; reason: 'cli_busy' | 'interaction' }
  /** The CLI is visibly occupied (a turn, a prompt, a pending relaunch): back to its place, and the wait is not counted. */
  | { type: 'deferred' }
  /** Back in the queue as any other message: a restart, or a send the user's stop no longer covers. */
  | { type: 'returned' }
  | { type: 'fenced'; at: number; target?: SteerTarget; releaseProofRequired?: true }
  | { type: 'submitted'; at: number; providerAccepted?: true }
  /** A command the CLI runs without a turn of its own is done when it is submitted. */
  | { type: 'command_settled'; at: number }
  | { type: 'receipt'; via: 'echo' | 'provider'; at: number; nativeMessageId: string; turn?: TurnBinding; targetOpen?: true }
  | { type: 'unconfirmed'; cause: UnconfirmedCause }
  | { type: 'released'; at: string; proof: ReleaseProof }
  // Out of the queue without being run.
  | { type: 'withdrawn' }
  /** The user gives up on an input that failed before it was sent. */
  | { type: 'dismissed' }
  | { type: 'replaced_by_steer' }
  | { type: 'not_sent'; restorable: boolean }
  | { type: 'rejected' }
  // A steer and the message it may become.
  /** The steer was not written into its turn (the turn ended, changed, or is being stopped): it goes on as the next message. */
  | { type: 'fell_back' }
  /** Written behind a fence, and the driver proved the CLI holds none of it: it goes on as the next message. */
  | { type: 'proven_empty' }
  /** The driver's receipt says the steer started a turn of its own. */
  | { type: 'started_own_turn'; at: number; nativeMessageId: string; turn: TurnBinding }
  /** A steer sent on as a message whose first write the driver cannot prove empty is a steer again, and holds. */
  | { type: 'steer_unproven'; target: SteerTarget }
  /** Sent on as a message on the driver's proof, and its receipt says the CLI took the first write into the target turn after all. */
  | { type: 'received_as_steer'; at: number; nativeMessageId: string; target: SteerTarget; targetOpen?: true }
  /** The turn a received steer went into is over, however it ended. */
  | { type: 'target_ended' }
  /** That turn runs after all: a guess or a driver's word about its end was corrected. */
  | { type: 'target_reopened' }
  /** `runtimeEnded`: the stop ended the CLI itself, so nothing it held is left to prove empty. */
  | { type: 'target_stopped'; at: string; runtimeEnded?: true }
  // The turn.
  | { type: 'turn_bound'; turn: TurnBinding }
  /** T7: the CLI goes on with the turn's request under a new id. */
  | { type: 'continued'; turnId: string }
  | { type: 'busy'; at: number }
  | { type: 'first_output'; at: number }
  | { type: 'ended'; outcome: 'completed' | 'failed' | 'cancelled'; at: number; error?: string }
  | { type: 'guessed'; by: 'idle' | 'superseded' | 'continued' | 'runtime_exit' | 'dropped'; at: number }
  /** Evidence that the turn runs on: a status naming it, a continuation, a driver's correction. */
  | { type: 'reopened' }
  | { type: 'stopped'; at: number }
  /** The stop could not be confirmed and the turn is still watched: its own end, or a stop confirmed later, settles it. */
  | { type: 'stop_unconfirmed' }
  /** The stop could not be confirmed and the server stops watching the turn: it holds the queue until it is checked or let go. */
  | { type: 'stop_abandoned' }
  | { type: 'runtime_lost' };

export type PreparingStep = Extract<IngressState, { kind: 'preparing' }>['step'];

type Message = Extract<RunLifecycle, { role: 'message' }>;
type Steer = Extract<RunLifecycle, { role: 'steer' }>;
type Settled = Extract<TurnExecution, { kind: 'settled' }>;

const UNWRITTEN = new Set<IngressState['kind']>(['queued', 'preparing', 'aborted']);

function executionOf(lifecycle: RunLifecycle): TurnExecution | undefined {
  return lifecycle.role === 'message' && 'execution' in lifecycle ? lifecycle.execution : undefined;
}

/** The same run with another ingress, and its execution kept, replaced, or (null) dropped. Only a written message has one. */
function moved(lifecycle: RunLifecycle, ingress: IngressState, execution?: TurnExecution | null): RunLifecycle {
  if (lifecycle.role === 'steer') return { ...lifecycle, ingress };
  const next = execution === undefined ? executionOf(lifecycle) : execution ?? undefined;
  const sentOn = lifecycle.sentOn ? { sentOn: true as const } : {};
  // Written again, it no longer leans on the proof its first write as a steer was given.
  const proof = 'releaseProofRequired' in lifecycle && lifecycle.releaseProofRequired && UNWRITTEN.has(ingress.kind) ? { releaseProofRequired: true as const } : {};
  if (UNWRITTEN.has(ingress.kind) || !next) return { role: 'message', ...sentOn, ...proof, ingress } as Message;
  return { role: 'message', ...sentOn, ingress, execution: next } as Message;
}

function bound(execution: TurnExecution | undefined, turn?: TurnBinding): { turn?: TurnBinding } {
  const known = turn ?? execution?.turn;
  return known ? { turn: known } : {};
}

/** A user's stop and a user's acknowledgement are final: nothing heard later changes them. */
function userSettled(execution: TurnExecution | undefined): boolean {
  return execution?.kind === 'settled' && execution.finality === 'authoritative' && execution.by !== 'provider';
}

/**
 * Released on something other than the turn's own outcome, before or after its receipt: whatever it started is
 * nobody's to watch or run again. Its turn's end may still be recorded.
 */
function letGo(ingress: IngressState): boolean {
  if (ingress.kind === 'delivered') return ingress.receipt.late === true || ingress.releasedAt !== undefined;
  return ingress.kind === 'unconfirmed_released' && ingress.proof !== 'turn_settled';
}

function better(current: InputReceipt, event: Extract<RunEvent, { type: 'receipt' }>): InputReceipt {
  const late = current.late ? { late: true as const } : {};
  return { via: current.via === 'provider' ? 'provider' : event.via, at: current.at ?? event.at, nativeMessageId: current.nativeMessageId ?? event.nativeMessageId, ...late };
}

function receive(lifecycle: RunLifecycle, event: Extract<RunEvent, { type: 'receipt' }>): RunLifecycle | undefined {
  const { ingress } = lifecycle;
  if (UNWRITTEN.has(ingress.kind)) return undefined;
  if (ingress.kind === 'delivered') {
    if (ingress.receipt.nativeMessageId && ingress.receipt.nativeMessageId !== event.nativeMessageId) return undefined;
    const next = moved(lifecycle, { kind: 'delivered', receipt: better(ingress.receipt, event) });
    return lifecycle.role === 'steer' ? next : withTurn(next, event.turn);
  }
  const late = lateAfter(ingress);
  const receipt: InputReceipt = { via: event.via, at: event.at, nativeMessageId: event.nativeMessageId, ...(late ? { late: true as const } : {}) };
  const delivered: IngressState = { kind: 'delivered', receipt };
  if (lifecycle.role === 'steer') {
    const { open: _open, ...target } = lifecycle.target;
    // Received, it has nothing left for the driver to prove empty.
    const { releaseProofRequired: _proof, ...steer } = lifecycle;
    return { ...steer, ingress: delivered, target: { ...target, ...(event.targetOpen && !late ? { open: true as const } : {}) } };
  }
  const execution = executionOf(lifecycle);
  // Heard of after it was let go: the turn it started was never watched, and is not taken up now.
  if (late && !execution) return moved(lifecycle, delivered, { kind: 'settled', finality: 'inferred', outcome: 'unknown', by: 'released', ...bound(undefined, event.turn) });
  return moved(lifecycle, delivered, execution ? withBinding(execution, event.turn) : { kind: 'running', ...bound(undefined, event.turn) });
}

function withBinding(execution: TurnExecution, turn: TurnBinding | undefined): TurnExecution {
  return turn && !execution.turn ? { ...execution, turn } : execution;
}

function withTurn(lifecycle: RunLifecycle, turn: TurnBinding | undefined): RunLifecycle {
  const execution = executionOf(lifecycle);
  return execution && turn ? moved(lifecycle, lifecycle.ingress, withBinding(execution, turn)) : lifecycle;
}

/** Heard of after the queue let it go. A turn's end or a confirmed stop that settled it let go of nothing. */
const lateAfter = (ingress: IngressState): boolean =>
  ingress.kind === 'unconfirmed_released' && ingress.proof !== 'turn_settled' && ingress.proof !== 'stop_confirmed';

/** The turn's outcome is also the receipt of an input that had none: the CLI took it, or there would be no turn. */
function proven(lifecycle: Message, at: number): IngressState {
  const { ingress } = lifecycle;
  if (ingress.kind === 'delivered') return ingress;
  return { kind: 'delivered', receipt: { via: 'outcome', at, ...(lateAfter(ingress) ? { late: true as const } : {}) } };
}

function end(lifecycle: RunLifecycle, event: Extract<RunEvent, { type: 'ended' }>): RunLifecycle | undefined {
  if (lifecycle.role !== 'message' || UNWRITTEN.has(lifecycle.ingress.kind)) return undefined;
  const execution = executionOf(lifecycle);
  if (userSettled(execution)) return undefined;
  if (execution?.kind === 'settled' && execution.finality === 'authoritative') {
    // The provider's word stands; hearing it again changes nothing, and a different word is a correction (`reopened`).
    return execution.outcome === event.outcome ? lifecycle : undefined;
  }
  const settled: Settled = {
    kind: 'settled', finality: 'authoritative', by: 'provider', outcome: event.outcome, at: event.at,
    ...bound(execution), ...(event.error ? { error: event.error } : {}),
  };
  return moved(lifecycle, proven(lifecycle, event.at), settled);
}

function guess(lifecycle: RunLifecycle, event: Extract<RunEvent, { type: 'guessed' }>): RunLifecycle | undefined {
  if (lifecycle.role !== 'message' || UNWRITTEN.has(lifecycle.ingress.kind)) return undefined;
  const execution = executionOf(lifecycle);
  const { ingress } = lifecycle;
  if (userSettled(execution) || letGo(ingress)) return undefined;
  // A stop the server gave up on ends only on a confirmed stop, the turn's real outcome, or the user's release.
  if (execution?.kind === 'unresolved' && execution.cause === 'stop_unconfirmed') return undefined;
  if (execution?.kind === 'settled' && execution.finality === 'authoritative') {
    // T7: the CLI went on with the request under another id; what the provider said of the old one no longer holds.
    if (event.by !== 'continued' || execution.outcome === 'completed') return undefined;
  }
  if (execution?.kind === 'settled' && execution.finality === 'inferred' && execution.by === 'released') return undefined;
  const settled: Settled = { kind: 'settled', finality: 'inferred', outcome: 'unknown', by: event.by, at: event.at, ...bound(execution) };
  // A guess proves nothing about an input that has no receipt: it stops holding the queue, and stays unconfirmed.
  const next: IngressState = ingress.kind === 'fenced' || ingress.kind === 'unconfirmed_blocking'
    ? { kind: 'unconfirmed_released', cause: ingress.kind === 'fenced' ? 'no_receipt' : ingress.cause, releasedAt: new Date(event.at).toISOString(), proof: 'turn_settled' }
    : ingress;
  return moved(lifecycle, next, settled);
}

function reopen(lifecycle: RunLifecycle): RunLifecycle | undefined {
  if (lifecycle.role !== 'message' || UNWRITTEN.has(lifecycle.ingress.kind)) return undefined;
  const execution = executionOf(lifecycle);
  const { ingress } = lifecycle;
  if (execution?.kind === 'running' || userSettled(execution) || letGo(ingress)) return undefined;
  // With no turn on record, only an input still holding the queue can be found running: its turn is what it waited on.
  if (!execution && (ingress.kind !== 'unconfirmed_blocking' || ingress.cause === 'stop_unconfirmed')) return undefined;
  if (execution?.kind === 'unresolved' && execution.cause === 'stop_unconfirmed') return undefined;
  if (execution?.kind === 'settled' && execution.finality === 'inferred' && execution.by === 'released') return undefined;
  // A turn that evidently runs was started by this input, receipt or not.
  const delivered: IngressState = ingress.kind === 'delivered' ? ingress : { kind: 'delivered', receipt: { via: 'outcome' } };
  return moved(lifecycle, delivered, { kind: 'running', ...bound(execution) });
}

function stop(lifecycle: RunLifecycle, at: number): RunLifecycle | undefined {
  if (lifecycle.role !== 'message' || UNWRITTEN.has(lifecycle.ingress.kind)) return undefined;
  const execution = executionOf(lifecycle);
  if (userSettled(execution)) return undefined;
  if (execution?.kind === 'settled' && execution.finality === 'authoritative' && execution.outcome !== 'cancelled') return undefined;
  if (execution?.kind === 'settled' && execution.finality === 'inferred' && execution.by === 'released') return undefined;
  const { ingress } = lifecycle;
  if (letGo(ingress)) return undefined;
  const settled: Settled = { kind: 'settled', finality: 'authoritative', by: 'user_stop', outcome: 'stopped', at, ...bound(execution) };
  if (ingress.kind === 'delivered') return moved(lifecycle, ingress, settled);
  const cause: UnconfirmedCause = ingress.kind === 'fenced' ? 'no_receipt' : (ingress as Extract<IngressState, { cause: UnconfirmedCause }>).cause;
  return moved(lifecycle, { kind: 'unconfirmed_released', cause, releasedAt: new Date(at).toISOString(), proof: 'stop_confirmed' }, settled);
}

function release(lifecycle: RunLifecycle, event: Extract<RunEvent, { type: 'released' }>): RunLifecycle | undefined {
  const { ingress } = lifecycle;
  if (ingress.kind === 'unconfirmed_blocking') {
    return moved(lifecycle, { kind: 'unconfirmed_released', cause: ingress.cause, releasedAt: event.at, proof: event.proof }, null);
  }
  // Let go while its receipt was still awaited: the user's word, or the CLI it was written to is gone.
  if (ingress.kind === 'fenced' && (event.proof === 'user' || event.proof === 'runtime_ended')) {
    return moved(lifecycle, { kind: 'unconfirmed_released', cause: 'no_receipt', releasedAt: event.at, proof: event.proof }, null);
  }
  const execution = executionOf(lifecycle);
  // A stop nobody could confirm, let go by the user: the turn may still run, unwatched.
  if (ingress.kind === 'delivered' && (execution?.kind === 'unresolved' || execution?.kind === 'running' && execution.stopUnconfirmed)) {
    return moved(lifecycle, { ...ingress, releasedAt: event.at }, { kind: 'settled', finality: 'inferred', outcome: 'unknown', by: 'released', ...bound(execution) });
  }
  return undefined;
}

const laneOf = (lane: QueueLane): { lane?: QueueLane } => lane === 'ordinary' ? {} : { lane };

/** A steer sent on as a message and not written again yet. */
function sentOn(lifecycle: RunLifecycle): boolean {
  const { ingress } = lifecycle;
  return lifecycle.role === 'message' && lifecycle.sentOn === true && (ingress.kind === 'queued' || ingress.kind === 'preparing');
}

export function advance(lifecycle: RunLifecycle, event: RunEvent): RunLifecycle | undefined {
  const { ingress } = lifecycle;
  const execution = executionOf(lifecycle);
  switch (event.type) {
    case 'held_for_stop':
      return ingress.kind === 'queued' ? moved(lifecycle, { ...ingress, heldForStop: true }) : undefined;
    case 'follows_stop': {
      if (ingress.kind !== 'queued') return undefined;
      const { heldForStop: _held, ...rest } = ingress;
      return moved(lifecycle, { ...rest, lane: 'stop_followup' });
    }
    case 'hold_lifted': {
      if (ingress.kind !== 'queued' || !ingress.heldForStop) return undefined;
      const { heldForStop: _held, ...rest } = ingress;
      return moved(lifecycle, rest);
    }
    case 'unblocked': {
      if (ingress.kind !== 'queued' || !ingress.refused) return undefined;
      const { refused: _refused, ...rest } = ingress;
      return moved(lifecycle, rest);
    }
    case 'taken':
      // It keeps the lane it was taken from, to go back there if the CLI refuses it.
      return ingress.kind === 'queued' ? moved(lifecycle, { kind: 'preparing', step: event.step ?? 'runtime', ...laneOf(ingress.lane) }) : undefined;
    case 'step':
      return ingress.kind === 'preparing' ? moved(lifecycle, { ...ingress, step: event.step }) : undefined;
    case 'refused':
      return ingress.kind === 'preparing' ? moved(lifecycle, { kind: 'queued', lane: ingress.lane ?? 'ordinary', refused: { since: event.at, reason: event.reason } }) : undefined;
    case 'deferred':
      return ingress.kind === 'preparing' ? moved(lifecycle, { kind: 'queued', lane: ingress.lane ?? 'ordinary' }) : undefined;
    case 'returned':
      // The stop it was to follow is over or was never made; a steer sent on is still that.
      if (ingress.kind === 'preparing') return moved(lifecycle, { kind: 'queued', lane: sentOn(lifecycle) ? 'steer_fallback' : 'ordinary' });
      return ingress.kind === 'queued' ? lifecycle : undefined;
    case 'fenced': {
      if (ingress.kind !== 'preparing') return undefined;
      const fenced: IngressState = { kind: 'fenced', phase: 'writing', fencedAt: event.at };
      if (lifecycle.role === 'message') return moved(lifecycle, fenced);
      return {
        ...lifecycle, ingress: fenced, ...(event.target ? { target: event.target } : {}),
        ...(event.releaseProofRequired ? { releaseProofRequired: true as const } : {}),
      };
    }
    case 'submitted':
      if (ingress.kind !== 'fenced' || ingress.phase !== 'writing') return undefined;
      return moved(lifecycle, { ...ingress, phase: 'awaiting_echo', submittedAt: event.at, ...(event.providerAccepted ? { providerAcceptedAt: event.at } : {}) });
    case 'command_settled':
      if (lifecycle.role !== 'message' || ingress.kind !== 'fenced') return undefined;
      return moved(lifecycle, { kind: 'delivered', receipt: { via: 'command', at: event.at } },
        { kind: 'settled', finality: 'authoritative', by: 'provider', outcome: 'completed', at: event.at });
    case 'receipt':
      return receive(lifecycle, event);
    case 'unconfirmed':
      // Only what was written can be unconfirmed, and only while it still holds the queue.
      if (ingress.kind === 'fenced') return moved(lifecycle, { kind: 'unconfirmed_blocking', cause: event.cause }, null);
      if (ingress.kind === 'unconfirmed_blocking') return moved(lifecycle, { kind: 'unconfirmed_blocking', cause: event.cause });
      // A launch that handed the prompt over on the command line may have delivered it without crossing the fence.
      if (ingress.kind === 'preparing' && lifecycle.role === 'message') return moved(lifecycle, { kind: 'unconfirmed_blocking', cause: event.cause });
      return undefined;
    case 'released':
      return release(lifecycle, event);
    case 'withdrawn':
      return ingress.kind === 'queued' || ingress.kind === 'preparing' ? moved(lifecycle, { kind: 'aborted', cause: 'withdrawn', restorable: false }) : undefined;
    case 'dismissed':
      return ingress.kind === 'aborted' && ingress.cause === 'not_sent' ? moved(lifecycle, { kind: 'aborted', cause: 'withdrawn', restorable: false }) : undefined;
    case 'replaced_by_steer':
      return lifecycle.role === 'message' && ingress.kind === 'queued' ? moved(lifecycle, { kind: 'aborted', cause: 'replaced_by_steer', restorable: false }) : undefined;
    case 'not_sent':
      if (ingress.kind === 'queued' || ingress.kind === 'preparing') return moved(lifecycle, { kind: 'aborted', cause: 'not_sent', restorable: event.restorable });
      // Past the fence only the driver's word that the CLI took nothing makes it unsent, and it is not restored blindly.
      if (ingress.kind === 'fenced' && ingress.phase === 'writing' && !execution) return moved(lifecycle, { kind: 'aborted', cause: 'not_sent', restorable: event.restorable });
      return undefined;
    case 'rejected':
      // A refused steer was not taken, so its text can be restored; a refused command is over.
      if ((ingress.kind === 'fenced' || ingress.kind === 'unconfirmed_blocking') && !execution) return moved(lifecycle, { kind: 'aborted', cause: 'rejected', restorable: lifecycle.role === 'steer' });
      return undefined;
    case 'fell_back':
      if (lifecycle.role !== 'steer' || ingress.kind !== 'queued' && ingress.kind !== 'preparing') return undefined;
      return { role: 'message', sentOn: true, ingress: { kind: 'queued', lane: 'steer_fallback' } };
    case 'proven_empty':
      if (lifecycle.role !== 'steer' || ingress.kind !== 'unconfirmed_blocking' || !lifecycle.releaseProofRequired) return undefined;
      // Proven absent under the binding it was written with, and only under that one.
      return { role: 'message', sentOn: true, releaseProofRequired: true, ingress: { kind: 'queued', lane: 'steer_fallback' } };
    case 'started_own_turn': {
      const steer = lifecycle.role === 'steer' && lifecycle.releaseProofRequired === true && (ingress.kind === 'fenced' || ingress.kind === 'unconfirmed_blocking');
      // Sent on as a message on the driver's proof that the CLI held none of it, and the receipt says it ran after all.
      if (!steer && !sentOn(lifecycle)) return undefined;
      // Either way it was a steer first.
      return {
        role: 'message', sentOn: true, ingress: { kind: 'delivered', receipt: { via: 'provider', at: event.at, nativeMessageId: event.nativeMessageId } },
        execution: { kind: 'running', turn: event.turn },
      };
    }
    case 'steer_unproven':
      if (lifecycle.role !== 'message' || ingress.kind !== 'preparing') return undefined;
      return { role: 'steer', ingress: { kind: 'unconfirmed_blocking', cause: 'no_receipt' }, target: event.target, releaseProofRequired: true };
    case 'received_as_steer':
      if (!sentOn(lifecycle)) return undefined;
      return {
        role: 'steer', ingress: { kind: 'delivered', receipt: { via: 'provider', at: event.at, nativeMessageId: event.nativeMessageId } },
        target: { ...event.target, ...(event.targetOpen ? { open: true as const } : {}) },
      };
    case 'target_ended': {
      if (lifecycle.role !== 'steer' || ingress.kind !== 'delivered') return undefined;
      const { open: _open, ...target } = lifecycle.target;
      return { ...lifecycle, target };
    }
    case 'target_reopened':
      if (lifecycle.role !== 'steer' || ingress.kind !== 'delivered' || lifecycle.target.open) return undefined;
      return { ...lifecycle, target: { ...lifecycle.target, open: true } };
    case 'target_stopped': {
      if (lifecycle.role !== 'steer') return undefined;
      // A steer the driver has to prove empty keeps holding the queue; any other is let go with its turn.
      if (ingress.kind === 'fenced' || ingress.kind === 'unconfirmed_blocking') {
        return lifecycle.releaseProofRequired && !event.runtimeEnded
          ? { ...lifecycle, ingress: { kind: 'unconfirmed_blocking', cause: 'target_stopped' } }
          : { ...lifecycle, ingress: { kind: 'unconfirmed_released', cause: 'target_stopped', releasedAt: event.at, proof: 'target_turn_ended' } };
      }
      if (ingress.kind === 'unconfirmed_released') return { ...lifecycle, ingress: { ...ingress, cause: 'target_stopped' } };
      return lifecycle.target.open ? advance(lifecycle, { type: 'target_ended' }) : undefined;
    }
    case 'turn_bound':
      return execution && !execution.turn ? moved(lifecycle, ingress, { ...execution, turn: event.turn }) : undefined;
    case 'continued': {
      const turn = execution?.turn;
      if (!execution || !turn || turn.turnId === event.turnId) return undefined;
      const previousTurnIds = [...(turn.previousTurnIds ?? []).filter(id => id !== event.turnId), turn.turnId];
      return moved(lifecycle, ingress, { ...execution, turn: { ...turn, turnId: event.turnId, previousTurnIds } });
    }
    case 'busy':
      return execution?.kind === 'running' && execution.busyAt === undefined ? moved(lifecycle, ingress, { ...execution, busyAt: event.at }) : undefined;
    case 'first_output':
      return execution?.kind === 'running' && execution.firstOutputAt === undefined ? moved(lifecycle, ingress, { ...execution, firstOutputAt: event.at }) : undefined;
    case 'ended':
      return end(lifecycle, event);
    case 'guessed':
      return guess(lifecycle, event);
    case 'reopened':
      return reopen(lifecycle);
    case 'stopped':
      return stop(lifecycle, event.at);
    case 'stop_unconfirmed':
    case 'stop_abandoned':
      if (lifecycle.role !== 'message') return undefined;
      if (ingress.kind === 'delivered' && execution?.kind === 'running') {
        if (event.type === 'stop_abandoned') return moved(lifecycle, ingress, { kind: 'unresolved', cause: 'stop_unconfirmed', ...bound(execution) });
        return execution.stopUnconfirmed ? undefined : moved(lifecycle, ingress, { ...execution, stopUnconfirmed: true });
      }
      if (ingress.kind === 'fenced' || ingress.kind === 'unconfirmed_blocking') return moved(lifecycle, { kind: 'unconfirmed_blocking', cause: 'stop_unconfirmed' }, null);
      return undefined;
    case 'runtime_lost':
      return ingress.kind === 'delivered' && execution?.kind === 'running'
        ? moved(lifecycle, ingress, { kind: 'unresolved', cause: 'runtime_lost', ...bound(execution) }) : undefined;
  }
}

/** A run as it is accepted: in the queue, or a steer waiting for its own operation. */
export function accepted(role: 'message'): Message;
export function accepted(role: 'steer', target: SteerTarget, sourceRunId?: string): Steer;
export function accepted(role: 'message' | 'steer', target?: SteerTarget, sourceRunId?: string): RunLifecycle {
  const ingress: IngressState = { kind: 'queued', lane: 'ordinary' };
  return role === 'message' ? { role, ingress } : { role, ingress, target: target!, ...(sourceRunId ? { sourceRunId } : {}) };
}
