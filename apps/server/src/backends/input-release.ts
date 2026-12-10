import type { Run, Session } from '../../../../packages/contracts/src/index.js';
import { agree, executionOfLifecycle, lifecycleOf } from '../store/run-lifecycle.js';
import type { NativeBackendHost } from './types.js';

/** The queue fence was let go of for this run: released with no receipt, or settled by the release, or a receipt that came after it. */
export function queueReleasedOf(run: Run | undefined): boolean {
  const life = run && lifecycleOf(run);
  if (!life) return false;
  // A stop or a turn's outcome that took the input's place settled it without a release.
  if (life.ingress.kind === 'unconfirmed_released') return life.ingress.proof !== 'turn_settled' && life.ingress.proof !== 'stop_confirmed';
  if (life.ingress.kind !== 'delivered') return false;
  const execution = executionOfLifecycle(life);
  return life.ingress.receipt.late === true || execution?.kind === 'settled' && execution.finality === 'inferred' && execution.by === 'released';
}

/**
 * True when an independently sent non-steer run on the same native session completed strictly after
 * `run` crossed its dispatch fence, proving the CLI has moved past the unconfirmed input.
 */
export function hasCompletedLaterRun(host: NativeBackendHost, session: Session, run: Run): boolean {
  const anchor = run.native?.timings?.dispatchAt ?? run.native?.timings?.inputSentAt;
  if (anchor === undefined || !session.nativeSessionId) return false;
  const runs = host.listRuns?.(session.id) ?? [];
  return runs.some(other => other.id !== run.id
    && other.native?.nativeSessionId === session.nativeSessionId
    && agree('input-release.hasCompletedLaterRun', other.state === 'completed' && other.native?.intent !== 'steer', completedMessage(other))
    && (other.native?.timings?.dispatchAt ?? other.native?.timings?.inputSentAt ?? Date.parse(other.createdAt)) > anchor);
}

/** Released from the queue with no receipt for it. */
export function releasedWithoutReceipt(run: Run): boolean {
  return lifecycleOf(run)?.ingress.kind === 'unconfirmed_released' && queueReleasedOf(run);
}

/** An ordinary message whose input is known to have been received. */
export function deliveredMessage(run: Run): boolean {
  const life = lifecycleOf(run);
  return life?.role === 'message' && life.ingress.kind === 'delivered';
}

export function completedMessage(run: Run): boolean {
  const life = lifecycleOf(run);
  const execution = life && executionOfLifecycle(life);
  return life?.role === 'message' && execution?.kind === 'settled' && execution.finality === 'authoritative' && execution.outcome === 'completed';
}
