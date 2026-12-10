import type { AgentCallState, Run, Session } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import { agree, bucketOf, executionOfLifecycle, lifecycleOf, type RunLifecycle } from '../store/run-lifecycle.js';

/*
 * Pure state semantics for Agent calls (docs/AGENT-CALLS.md): how native run outcomes map to call states,
 * which outcomes can reopen (T7/T8) or be continued in the called conversation, and the delivery watermark order.
 */

export type DeliveryState = 'cancelled' | 'failed' | 'completed';

export const ENDED = new Set<Run['state']>(['completed', 'failed', 'cancelled', 'interrupted']);
export const ACTIVE_SESSION_STATES = new Set<Session['state']>(['starting', 'running', 'waiting', 'cancelling']);

const PERMANENT_DELIVERY_ERRORS = new Set(['SESSION_NOT_FOUND', 'ARCHIVED_SESSION', 'NOT_NATIVE', 'SESSION_DELETED']);

/** Whether the older `queued` or `running` state holds: the input waits, its turn runs, or a steer's target turn is open. */
const unendedOf = (life: RunLifecycle): boolean => {
  const execution = executionOfLifecycle(life);
  return ['queued', 'preparing', 'fenced'].includes(life.ingress.kind) || execution?.kind === 'running'
    || (execution?.kind === 'unresolved' && execution.cause === 'stop_unconfirmed') || (life.role === 'steer' && Boolean(life.target.open));
};

/** `ENDED.has(run.state)`, read from the lifecycle. */
export function endedRun(run: Run, label: string): boolean {
  const legacy = ENDED.has(run.state);
  const life = lifecycleOf(run);
  return agree(label, legacy, life ? !unendedOf(life) : legacy);
}

/** `run.state === 'completed'`, read from the lifecycle. */
export function completedRun(run: Run, label: string): boolean {
  const legacy = run.state === 'completed';
  const life = lifecycleOf(run);
  const execution = life && executionOfLifecycle(life);
  return agree(label, legacy, !life ? legacy : life.role === 'steer' ? life.ingress.kind === 'delivered' && !life.target.open
    : execution?.kind === 'settled' && execution.finality === 'authoritative' && execution.by === 'provider' && execution.outcome === 'completed');
}

/** `run.state === 'running'`, read from the lifecycle. */
export function runningRun(run: Run, label: string): boolean {
  const legacy = run.state === 'running';
  const life = lifecycleOf(run);
  const execution = life && executionOfLifecycle(life);
  return agree(label, legacy, !life ? legacy : life.role === 'steer' ? Boolean(life.target.open)
    : execution?.kind === 'running' || (execution?.kind === 'unresolved' && execution.cause === 'stop_unconfirmed'));
}

/** `run.native?.intent === 'steer'`, read from the lifecycle. */
export function steerRun(run: Run, label: string): boolean {
  const legacy = run.native?.intent === 'steer';
  const life = lifecycleOf(run);
  return agree(label, legacy, life ? life.role === 'steer' : legacy);
}

/** A message that was a steer first and goes on as a message, at any point of its life. */
export function steerFallbackRun(run: Run, label: string): boolean {
  const legacy = Boolean(run.native) && run.native?.intent !== 'steer' && (run.native?.stage === 'steer_fallback' || run.native?.timings?.fallbackAt !== undefined);
  const life = lifecycleOf(run);
  return agree(label, legacy, life ? life.role === 'message' && life.sentOn === true : legacy);
}

/** `run.native?.delivery === 'uncertain'`, read from the lifecycle. */
export function uncertainRun(run: Run, label: string): boolean {
  const legacy = run.native?.delivery === 'uncertain';
  const life = lifecycleOf(run);
  return agree(label, legacy, life ? life.ingress.kind === 'unconfirmed_blocking' || executionOfLifecycle(life)?.kind === 'unresolved' : legacy);
}

/** `run.native?.delivery === 'failed'`, read from the lifecycle. */
export function failedDelivery(run: Run, label: string): boolean {
  const legacy = run.native?.delivery === 'failed';
  const life = lifecycleOf(run);
  const execution = life && executionOfLifecycle(life);
  return agree(label, legacy, !life ? legacy : life.ingress.kind === 'aborted' && (life.ingress.cause === 'not_sent' || life.ingress.cause === 'rejected')
    || execution?.kind === 'settled' && execution.finality === 'authoritative' && execution.by === 'provider' && execution.outcome === 'failed');
}

/** The CLI's message id as the proof the input was received. */
export function receivedRun(run: Run, label: string): boolean {
  const legacy = Boolean(run.native?.nativeMessageId);
  const life = lifecycleOf(run);
  return agree(label, legacy, life ? life.ingress.kind === 'delivered' && Boolean(life.ingress.receipt.nativeMessageId) : legacy);
}

export const isCancelledRun = (run: Run): boolean => {
  const legacy = run.state === 'cancelled' || (run.state === 'interrupted' && run.native?.delivery === 'cancelled'
    && (run.native.stage === 'interrupted' || run.native.stage === 'provider_cancelled'));
  const life = lifecycleOf(run);
  const execution = life && executionOfLifecycle(life);
  return agree('agent-calls/state.isCancelledRun', legacy, !life ? legacy
    : life.ingress.kind === 'aborted' && (life.ingress.cause === 'withdrawn' || life.ingress.cause === 'replaced_by_steer')
      || execution?.kind === 'settled' && execution.finality === 'authoritative'
        && (execution.by === 'user_stop' && execution.outcome === 'stopped' || execution.by === 'provider' && execution.outcome === 'cancelled' || execution.by === 'user_ack'));
};

/** An interrupted turn frees a call slot while an unconfirmed send can still recover its answer. */
export function resultReady(run: Run): boolean {
  const legacy = ENDED.has(run.state) && (run.state !== 'interrupted'
    || run.native?.delivery !== 'uncertain' || Boolean(run.native.queueReleasedAt));
  const life = lifecycleOf(run);
  return agree('agent-calls/state.resultReady', legacy, life ? bucketOf(life) !== 'active' : legacy);
}

export function turnState(run: Run, session: Session): AgentCallState {
  if (completedRun(run, 'agent-calls/state.turnState')) return 'completed';
  if (isCancelledRun(run)) return 'cancelled';
  if (resultReady(run)) return 'failed';
  return session.state === 'waiting' ? 'input-required' : 'working';
}

export function isTerminalCallState(state: AgentCallState): state is DeliveryState {
  return state === 'completed' || state === 'failed' || state === 'cancelled';
}

/** Strict outcome maturity order: nothing < cancelled/failed < completed. */
export function deliveryRank(state: DeliveryState | undefined): number {
  if (state === 'completed') return 2;
  if (state === 'cancelled' || state === 'failed') return 1;
  return 0;
}

export interface DeliveryWatermarkView {
  byServer?: boolean;
  background: boolean;
  suppressed: boolean;
  abandonedByStop: boolean;
  deliveredRevision: number;
  deliveredState?: DeliveryState;
  deliveredAt?: string;
}

/** Whether a background turn still owes the caller a message for `state`. */
export function shouldDeliver(turn: DeliveryWatermarkView, state: AgentCallState): boolean {
  if (turn.byServer || !turn.background || turn.suppressed || turn.deliveredAt) return false;
  if (!isTerminalCallState(state)) return false;
  return deliveryRank(state) > deliveryRank(turn.deliveredState);
}

/**
 * Whether a non-call user follow-up in the called conversation should take over as this call turn's
 * active execution: only when the call ended without completing and was not explicitly abandoned via `agent_stop`.
 */
export function canAdoptContinuation(turn: DeliveryWatermarkView, activeRun: Run | undefined): boolean {
  if (turn.byServer || turn.abandonedByStop || turn.deliveredState === 'completed') return false;
  return Boolean(activeRun && resultReady(activeRun) && !completedRun(activeRun, 'agent-calls/state.canAdoptContinuation'));
}

/**
 * Versioned idempotency key for background delivery messages. The first delivery keeps `call-<runId>`
 * for compatibility; subsequent upgrades (e.g. completed after stop/reopen) advance the revision suffix.
 */
export function deliveryCommandId(turn: { runId: string; deliveredRevision: number }): string {
  return turn.deliveredRevision === 0 ? `call-${turn.runId}` : `call-${turn.runId}-r${turn.deliveredRevision + 1}`;
}

export function isPermanentDeliveryError(error: unknown): boolean {
  return error instanceof AppError && PERMANENT_DELIVERY_ERRORS.has(error.code);
}
