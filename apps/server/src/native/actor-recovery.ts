import type { NativeRunRecovery, NativeStatus, Run, Session } from '../../../../packages/contracts/src/index.js';
import type { Store } from '../store.js';
import { AppError, runFailure } from '../errors.js';
import { agree, executionOfLifecycle, lifecycleOf } from '../store/run-lifecycle.js';
import { queueReleasedRun, releasedFromQueue, unconfirmedRun } from '../store/runs.js';
import { pendingStopWrite } from './stop-receipt.js';
import { isSlashCommand } from './actor-observations.js';
import { queuedIngress } from './lane.js';
import type { ActorControlDeps } from './actor-interrupt.js';

function recoveryRun(store: Store, sessionId: string, runId: string): Run {
  const run = store.getRun(runId);
  if (run.sessionId !== sessionId || !run.native) throw new AppError('RUN_NOT_FOUND', 'The message does not exist', 404);
  return run;
}

function queuedRunIds(store: Store, sessionId: string): string[] {
  return store.listActiveRuns(sessionId)
    .filter(run => agree('native/actor-recovery.queuedRunIds', run.native?.delivery === 'queued' && !run.native.intent,
      lifecycleOf(run)?.role === 'message' && queuedIngress(run) !== undefined)).map(run => run.id);
}

/** Checks only the persisted request and existing provider evidence; never submits input. */
export function checkRecovery(deps: ActorControlDeps, sessionId: string, runId: string): Promise<NativeRunRecovery> {
  const key = JSON.stringify([sessionId, runId]);
  const existing = deps.recoveryChecks.get(key);
  if (existing) return existing;
  const task = readRecovery(deps, sessionId, runId).finally(() => {
    if (deps.recoveryChecks.get(key) === task) deps.recoveryChecks.delete(key);
  });
  deps.recoveryChecks.set(key, task);
  return task;
}

export function idleForRecovery(status: NativeStatus | undefined): boolean {
  return Boolean(status && status.phase === 'idle' && !status.activeTurn && !status.interaction
    && !status.activity?.background && !status.activity?.compacting
    && (!status.connection || status.connection.state === 'connected'));
}

/** Automatic later-turn release may also run while a distinct later turn is executing cleanly. */
export function eligibleForLaterTurnRelease(status: NativeStatus | undefined): boolean {
  if (idleForRecovery(status)) return true;
  return Boolean(status && status.phase === 'busy' && !status.interaction
    && !status.activity?.background && !status.activity?.compacting
    && (!status.connection || status.connection.state === 'connected'));
}

export function awaitingFencedSteer(run: Run): boolean {
  const native = run.native;
  const life = lifecycleOf(run);
  return agree('native/actor-recovery.awaitingFencedSteer', Boolean(native?.intent === 'steer' && native.inputReleaseProofRequired
    && !native.nativeMessageId && !native.queueReleasedAt && ['input_sent', 'uncertain'].includes(native.delivery)),
    life?.role === 'steer' && Boolean(life.releaseProofRequired)
      && (life.ingress.kind === 'unconfirmed_blocking' || life.ingress.kind === 'fenced' && life.ingress.phase === 'awaiting_echo'));
}

/** Uses the existing manual proof, then follows the hook's before-write rejection path. */
export async function releaseFencedSteer(deps: ActorControlDeps, sessionId: string, runId: string): Promise<boolean> {
  const permitted = (session: Session, run: Run) => {
    const terminal = session.terminalId ? deps.store.findTerminal(session.terminalId) : undefined;
    return !deps.isClosed() && !deps.getRecoveryActive() && !deps.getInterruptionTask() && !pendingStopWrite(deps.store, sessionId)
      && awaitingFencedSteer(run) && mayReleaseInput(deps, session, run, deps.readStatus(sessionId))
      && (!run.native?.terminalId || terminal?.id === run.native.terminalId && terminal.epoch === run.native.terminalEpoch);
  };
  const session = deps.store.getSession(sessionId);
  let run = recoveryRun(deps.store, sessionId, runId);
  const ingress = lifecycleOf(run)?.ingress;
  if (agree('native/actor-recovery.releaseFencedSteer.awaitingEcho', run.native?.delivery === 'input_sent', ingress?.kind === 'fenced' && ingress.phase === 'awaiting_echo')
    && awaitingFencedSteer(run) && idleForRecovery(deps.readStatus(sessionId))) {
    run = deps.store.applyRunEvent(runId, { type: 'unconfirmed', cause: 'no_receipt' }, { delivery: 'uncertain', stage: 'steer_confirmation' },
      { state: 'interrupted', ...runFailure('RUN_DELIVERY_UNCONFIRMED') }) ?? run;
  }
  const stillPending = () => {
    const latest = recoveryRun(deps.store, sessionId, runId);
    return latest.native?.nativeInputBoundary === run.native?.nativeInputBoundary
      && permitted(deps.store.getSession(sessionId), latest);
  };
  if (!stillPending()) return false;
  if (!await deps.native.canReleaseInput?.(session, run)) {
    if (!stillPending() || !await deps.native.withdrawUnconfirmedInput?.(session, run, () => {
      if (!stillPending()) throw new AppError('NATIVE_RECOVERY_UNSAFE', 'The staged input can no longer be safely withdrawn', 409);
    })) return false;
    if (!stillPending() || !await deps.native.canReleaseInput?.(session, run)) return false;
  }
  if (!stillPending()) return false;
  if (!deps.store.requeueSteer(runId, { provenInputEmpty: true })) return false;
  deps.pendingSteerOutcomes.delete(runId);
  deps.nextAttempt.delete(runId);
  return true;
}

export function awaitingLaterTurn(run: Run): boolean {
  const native = run.native;
  if (!native) return false;
  const life = lifecycleOf(run);
  return agree('native/actor-recovery.awaitingLaterTurn', native.delivery === 'uncertain' && !native.intent && !native.queueReleasedAt && !native.nativeMessageId,
    life?.role === 'message' && life.ingress.kind === 'unconfirmed_blocking')
    && !isSlashCommand(native) && (native.timings?.inputSentAt !== undefined || native.timings?.dispatchAt !== undefined);
}

function mayReleaseInput(
  deps: ActorControlDeps, session: Session, run: Run, status: NativeStatus | undefined,
  options: { allowRecreatedTerminal?: boolean; allowBusy?: boolean } = {},
): boolean {
  const native = run.native;
  const life = native && lifecycleOf(run);
  const execution = life && executionOfLifecycle(life);
  return Boolean(native && agree('native/actor-recovery.mayReleaseInput',
    (native.delivery === 'uncertain' || native.delivery === 'observed' && native.stage === 'stop_unconfirmed') && !native.queueReleasedAt,
    life?.ingress.kind === 'unconfirmed_blocking' || life?.ingress.kind === 'delivered' && (execution?.kind === 'unresolved' || execution?.kind === 'running' && execution.stopUnconfirmed === true))
    && !session.archivedAt && !deps.getInterrupting() && !deps.workspaceReserved(session)
    && (options.allowBusy ? eligibleForLaterTurnRelease(status) : idleForRecovery(status))
    && (native.nativeSessionId
      ? native.nativeSessionId === session.nativeSessionId && (options.allowRecreatedTerminal
        ? Boolean(session.terminalId) && (!native.backendId || native.backendId === session.backendId)
        : (!native.terminalId || native.terminalId === session.terminalId))
      : Boolean(session.terminalId) && (!native.backendId || native.backendId === session.backendId)
        && native.terminalId === session.terminalId));
}

/** Automatically releases a non-steer uncertain send once the backend proves a later distinct turn is running or completed with no leftover input. */
export async function releaseAfterLaterTurn(
  deps: ActorControlDeps, sessionId: string, runId: string, isWorkerActive: () => boolean,
): Promise<boolean> {
  if (!deps.native.canReleaseAfterLaterTurn || deps.isClosed() || isWorkerActive() || deps.getRecoveryActive()) return false;
  let run: Run, session: Session;
  try {
    run = recoveryRun(deps.store, sessionId, runId);
    session = deps.store.getSession(sessionId);
  } catch { return false; }
  if (!awaitingLaterTurn(run) || !mayReleaseInput(deps, session, run, deps.readStatus(sessionId), { allowRecreatedTerminal: true, allowBusy: true })) return false;
  const proven = await deps.native.canReleaseAfterLaterTurn(session, run).catch(() => false);
  if (!proven || deps.isClosed() || isWorkerActive() || deps.getRecoveryActive()) return false;
  let latestRun: Run, latestSession: Session;
  try {
    latestRun = recoveryRun(deps.store, sessionId, runId);
    latestSession = deps.store.getSession(sessionId);
  } catch { return false; }
  if (!awaitingLaterTurn(latestRun)
    || latestSession.nativeSessionId !== session.nativeSessionId
    || latestSession.terminalId !== session.terminalId
    || !mayReleaseInput(deps, latestSession, latestRun, deps.readStatus(sessionId), { allowRecreatedTerminal: true, allowBusy: true })) return false;
  const at = new Date().toISOString();
  return Boolean(deps.store.applyRunEvent(runId, { type: 'released', at, proof: 'later_turn' }, { queueReleasedAt: at }));
}

function runtimeProvenExited(deps: ActorControlDeps, session: Session, status: NativeStatus | undefined): boolean {
  if (status?.phase !== 'offline' || session.nativeRuntime || session.terminalHold) return false;
  if (!session.terminalId) return true;
  const terminal = deps.store.findTerminal(session.terminalId);
  return !terminal || terminal.state === 'exited';
}

function mayReleaseExitedInput(deps: ActorControlDeps, session: Session, run: Run, status: NativeStatus | undefined): boolean {
  const native = run.native;
  const life = native && lifecycleOf(run);
  return Boolean(native && agree('native/actor-recovery.mayReleaseExitedInput', native.delivery === 'uncertain' && !native.queueReleasedAt,
    life?.ingress.kind === 'unconfirmed_blocking' || life?.ingress.kind === 'delivered' && executionOfLifecycle(life)?.kind === 'unresolved')
    && !session.archivedAt && !deps.getInterrupting() && !deps.workspaceReserved(session)
    && runtimeProvenExited(deps, session, status)
    && (!native.nativeSessionId || native.nativeSessionId === session.nativeSessionId));
}

async function readRecovery(deps: ActorControlDeps, sessionId: string, runId: string): Promise<NativeRunRecovery> {
  recoveryRun(deps.store, sessionId, runId);
  await deps.native.reconcile?.(sessionId);
  const snapshot = await deps.native.snapshot(sessionId);
  deps.observe(sessionId, { type: 'events', events: snapshot.events });
  deps.observe(sessionId, { type: 'status', status: snapshot.status });
  let run = recoveryRun(deps.store, sessionId, runId);
  const session = deps.store.getSession(sessionId);
  const status = snapshot.status;
  const exitedRelease = mayReleaseExitedInput(deps, session, run, status);
  let canContinue = exitedRelease || mayReleaseInput(deps, session, run, status);
  if (canContinue && !exitedRelease) canContinue = await deps.native.canReleaseInput?.(session, run) ?? false;
  run = recoveryRun(deps.store, sessionId, runId);
  const latest = deps.store.getSession(sessionId);
  const currentStatus = deps.native.status(sessionId);
  canContinue &&= (exitedRelease ? mayReleaseExitedInput(deps, latest, run, currentStatus) : mayReleaseInput(deps, latest, run, currentStatus))
    && latest.nativeSessionId === session.nativeSessionId && latest.terminalId === session.terminalId;
  return { run, canContinue, queuedRunIds: queuedRunIds(deps.store, sessionId) };
}

/** A user may release a proven-empty input, while late evidence still corrects its history. */
export async function continueRecovery(deps: ActorControlDeps, sessionId: string, runId: string, expectedQueuedRunIds: string[], isWorkerActive: () => boolean): Promise<Run> {
  const run = recoveryRun(deps.store, sessionId, runId);
  // Nothing is left to release: let go already, or refused (a steer that owed its proof is refused on release).
  const life = lifecycleOf(run);
  if (agree('native/actor-recovery.continueRecovery.done', Boolean(run.native?.queueReleasedAt),
    Boolean(life && (releasedFromQueue(life) || life.ingress.kind === 'aborted' && life.role === 'steer')))) return run;
  if (deps.getRecoveryActive()) throw new AppError('NATIVE_RECOVERY_BUSY', 'A recovery action is already running', 409);
  deps.setRecoveryActive(true);
  try {
    return await deps.runtime.withSession(sessionId, async () => {
      if (isWorkerActive()) throw new AppError('NATIVE_RECOVERY_UNSAFE', 'The original input cannot yet be safely released', 409);
      const checked = await readRecovery(deps, sessionId, runId);
      if (queueReleasedRun(checked.run, 'native/actor-recovery.continueRecovery.checkedReleased')) return checked.run;
      if (!checked.canContinue) throw new AppError('NATIVE_RECOVERY_UNSAFE', 'The original input cannot yet be safely released', 409);
      if (JSON.stringify(checked.queuedRunIds) !== JSON.stringify(expectedQueuedRunIds)) throw new AppError('NATIVE_QUEUE_CHANGED', 'The queued messages changed; review them before continuing', 409);
      const native = checked.run.native!;
      const delivery = native.delivery;
      const checkedLife = lifecycleOf(checked.run);
      if (agree('native/actor-recovery.continueRecovery.provingSteer', native.intent === 'steer' && Boolean(native.inputReleaseProofRequired),
        checkedLife?.role === 'steer' && checkedLife.releaseProofRequired === true)) {
        return deps.store.applyRunEvent(runId, { type: 'rejected' }, {
          delivery: 'failed', stage: 'steer_rejected', queueReleasedAt: new Date().toISOString(),
        }, { state: 'failed', ...runFailure('RUN_NOT_SENT', { reason: 'steer' }) })
          ?? recoveryRun(deps.store, sessionId, runId);
      }
      const at = new Date().toISOString();
      return deps.store.applyRunEvent(runId, { type: 'released', at, proof: 'user' }, { queueReleasedAt: at,
        ...(checked.run.native?.stage === 'stop_unconfirmed' ? { stage: delivery === 'observed' ? 'executing' : 'confirmation' } : {}),
      })
        ?? recoveryRun(deps.store, sessionId, runId);
    });
  } finally { deps.setRecoveryActive(false); deps.step(); }
}
