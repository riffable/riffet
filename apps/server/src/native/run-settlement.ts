import { AGENT_CALL_BUDGET, type Run } from '../../../../packages/contracts/src/index.js';
import { agree, executionOfLifecycle, lifecycleOf, type RunLifecycle } from '../store/run-lifecycle.js';

/** Terminal run states shared across orchestration consumers. */
export const ENDED_RUN_STATES: ReadonlySet<Run['state']> = new Set(['completed', 'failed', 'cancelled', 'interrupted']);

/** Whether the older `queued` or `running` state holds: the input waits, its turn runs, or a steer's target turn is open. */
const unendedOf = (life: RunLifecycle): boolean => {
  const execution = executionOfLifecycle(life);
  return ['queued', 'preparing', 'fenced'].includes(life.ingress.kind)
    || execution?.kind === 'running'
    || (life.role === 'steer' && Boolean(life.target.open));
};

/** `ENDED_RUN_STATES.has(run.state)`, read from the lifecycle. */
export function endedRun(run: Run, label: string): boolean {
  const legacy = ENDED_RUN_STATES.has(run.state);
  const life = lifecycleOf(run);
  return agree(label, legacy, life ? !unendedOf(life) : legacy);
}

/** `run.state === 'completed'`, read from the lifecycle. */
export function completedRun(run: Run, label: string): boolean {
  const legacy = run.state === 'completed';
  const life = lifecycleOf(run);
  const execution = life && executionOfLifecycle(life);
  return agree(
    label,
    legacy,
    !life
      ? legacy
      : life.role === 'steer'
        ? life.ingress.kind === 'delivered' && !life.target.open
        : execution?.kind === 'settled' && execution.finality === 'authoritative' && execution.by === 'provider' && execution.outcome === 'completed',
  );
}

/** Whether a run ended by cancellation/stop (authoritative user stop, provider cancel, or user ack). */
export function isCancelledRun(run: Run, label = 'native/run-settlement.isCancelledRun'): boolean {
  const legacy = run.state === 'cancelled' || (run.state === 'interrupted' && run.native?.delivery === 'cancelled'
    && (run.native.stage === 'interrupted' || run.native.stage === 'provider_cancelled'));
  const life = lifecycleOf(run);
  const execution = life && executionOfLifecycle(life);
  return agree(
    label,
    legacy,
    !life
      ? legacy
      : life.ingress.kind === 'aborted' && (life.ingress.cause === 'withdrawn' || life.ingress.cause === 'replaced_by_steer')
        || execution?.kind === 'settled' && execution.finality === 'authoritative'
          && (execution.by === 'user_stop' && execution.outcome === 'stopped'
            || execution.by === 'provider' && execution.outcome === 'cancelled'
            || execution.by === 'user_ack'),
  );
}

/** Whether a run's send failed (aborted before acceptance or authoritatively failed by provider). */
export function failedDeliveryRun(run: Run, label: string): boolean {
  const legacy = run.native?.delivery === 'failed';
  const life = lifecycleOf(run);
  const execution = life && executionOfLifecycle(life);
  return agree(
    label,
    legacy,
    !life
      ? legacy
      : life.ingress.kind === 'aborted' && (life.ingress.cause === 'not_sent' || life.ingress.cause === 'rejected')
        || execution?.kind === 'settled' && execution.finality === 'authoritative' && execution.by === 'provider' && execution.outcome === 'failed',
  );
}

export interface SettleTurnAnswerOptions {
  /** Maximum time to wait for timeline folding to produce a non-empty answer (ms). */
  settleMs?: number;
  /** Delay between read attempts while waiting (ms). */
  intervalMs?: number;
  /** Optional abort/stop check; when returning true, stop polling immediately. */
  isCancelled?: () => boolean;
}

/**
 * Bounded wait for timeline folding to catch up after a native run ends.
 * Calls `readAnswer` immediately and retries at `intervalMs` up to `settleMs` until a non-empty answer is returned.
 */
export async function settleTurnAnswer(
  readAnswer: () => Promise<string> | string,
  options: SettleTurnAnswerOptions = {},
): Promise<string> {
  const settleMs = Math.max(0, options.settleMs ?? AGENT_CALL_BUDGET.answerSettleMs);
  const intervalMs = Math.max(10, options.intervalMs ?? 150);
  const deadline = Date.now() + settleMs;
  for (;;) {
    const answer = await readAnswer();
    if (answer.trim()) return answer;
    if (options.isCancelled?.()) return answer;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return answer;
    await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, Math.min(intervalMs, remaining));
      timer.unref?.();
    });
  }
}
