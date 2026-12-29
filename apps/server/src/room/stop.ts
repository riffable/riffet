import type { Run } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import { endedRun } from '../native/run-settlement.js';
import { executionOfLifecycle, lifecycleOf } from '../store/run-lifecycle.js';

export interface SeatRunStopDeps {
  findRun: () => Run | undefined;
  cancel(sessionId: string, runId: string): void;
  interruptRun(sessionId: string, runId: string): Promise<void>;
}

/**
 * Stops one guest seat run by retracting it if still queued/preparing, or interrupting the
 * active CLI turn once dispatched. Returns the terminal run if present, or `undefined` when
 * the run record no longer exists.
 */
export async function stopSeatRun(sessionId: string, runId: string, deps: SeatRunStopDeps): Promise<Run | undefined> {
  const run = deps.findRun();
  if (!run || endedRun(run, 'room/stop.ended')) return run;

  const unconfirmed = () => new AppError('NATIVE_STOP_UNCONFIRMED', 'The participant has not confirmed that it stopped', 409);
  const life = lifecycleOf(run);
  const lifeExecution = life && executionOfLifecycle(life);
  if (life
    ? life.ingress.kind === 'unconfirmed_blocking'
      || (lifeExecution?.kind === 'unresolved' && lifeExecution.cause === 'runtime_lost')
    : run.state === 'interrupted') {
    throw unconfirmed();
  }

  const delivery = run.native?.delivery;
  const queuedOrPreparing = life
    ? life.ingress.kind === 'queued' || life.ingress.kind === 'preparing'
    : delivery === 'queued' || delivery === 'preparing';

  try {
    if (queuedOrPreparing) {
      try {
        deps.cancel(sessionId, runId);
      } catch (error) {
        if (!(error instanceof AppError && error.code === 'RUN_ALREADY_DISPATCHED')) throw error;
        await deps.interruptRun(sessionId, runId);
      }
    } else {
      await deps.interruptRun(sessionId, runId);
    }
  } catch (error) {
    const latest = deps.findRun();
    if (!(error instanceof AppError && error.code === 'NATIVE_STOP_TARGET_CHANGED' && (!latest || endedRun(latest, 'room/stop.raced')))) {
      throw error;
    }
  }

  const latest = deps.findRun();
  if (latest && !endedRun(latest, 'room/stop.verify')) throw unconfirmed();
  return latest;
}
