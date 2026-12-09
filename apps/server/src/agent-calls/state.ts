import type { AgentCallState, Run, Session } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';

/*
 * Pure state semantics for Agent calls (docs/AGENT-CALLS.md): how native run outcomes map to call states,
 * which outcomes can reopen (T7/T8) or be continued in the called conversation, and the delivery watermark order.
 */

export type DeliveryState = 'cancelled' | 'failed' | 'completed';

export const ENDED = new Set<Run['state']>(['completed', 'failed', 'cancelled', 'interrupted']);
export const ACTIVE_SESSION_STATES = new Set<Session['state']>(['starting', 'running', 'waiting', 'cancelling']);

const PERMANENT_DELIVERY_ERRORS = new Set(['SESSION_NOT_FOUND', 'ARCHIVED_SESSION', 'NOT_NATIVE', 'SESSION_DELETED']);

export const isCancelledRun = (run: Run): boolean =>
  run.state === 'cancelled' || (run.state === 'interrupted' && run.native?.delivery === 'cancelled'
    && (run.native.stage === 'interrupted' || run.native.stage === 'provider_cancelled'));

/** An interrupted turn frees a call slot while an unconfirmed send can still recover its answer. */
export function resultReady(run: Run): boolean {
  return ENDED.has(run.state) && (run.state !== 'interrupted'
    || run.native?.delivery !== 'uncertain' || Boolean(run.native.queueReleasedAt));
}

export function turnState(run: Run, session: Session): AgentCallState {
  if (run.state === 'completed') return 'completed';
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
  return Boolean(activeRun && resultReady(activeRun) && activeRun.state !== 'completed');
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
