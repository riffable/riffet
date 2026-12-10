import type {
  NativeDeliveryState, NativeRunRecovery, NativeRunStopRequest, NativeStatus, NativeStopRequest, NativeWorkbenchEvent, Run, Session,
} from '../../../../packages/contracts/src/index.js';
import { SERVER_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import type { Store } from '../store.js';
import type { NativeBackendTraits, NativeInterruptOutcome } from '../backends/types.js';
import { AppError, sessionInTerminal } from '../errors.js';
import { redactSensitiveText } from '../settings/config-documents.js';
import { agree, executionOfLifecycle, lifecycleOf } from '../store/run-lifecycle.js';
import { endedBeforeStop, endedMessageRun, failedDeliveryRun, observedRun, queueReleasedRun, queuedStateRun, releasedFromQueue, runningStateRun, steerRun } from '../store/runs.js';
import type { DispatchObservation, NativeDispatcherBackend } from './dispatch.js';
import type { ExecutionAdapter, TurnDeliveryResult } from './execution-adapter.js';
import { assertStopBinding, readStopReceipt, saveStopReceipt, stopFingerprint, pendingStopWrite, needsStopJournal, type StopReceipt } from './stop-receipt.js';
import {
  assertRunStopTarget, assertStopTarget, assertOrOwnStopTarget, completedResult, now, ownedStopTarget, pendingFencedSteer, performInterrupt, recoverStop,
  runStopChanged, runStopUnconfirmed, stopTargets,
} from './actor-interrupt-execution.js';
export { withinStopStage } from './actor-interrupt-execution.js';

export {
  awaitingFencedSteer, awaitingLaterTurn, checkRecovery, continueRecovery, eligibleForLaterTurnRelease, idleForRecovery, releaseAfterLaterTurn, releaseFencedSteer,
} from './actor-recovery.js';

/** A message the stop still has to settle: not let go of, and waiting, on its way in, unconfirmed, or with its turn running or unresolved. */
function stoppableMessage(run: Run): boolean {
  const life = lifecycleOf(run);
  if (life?.role !== 'message' || releasedFromQueue(life)) return false;
  if (['queued', 'preparing', 'fenced', 'unconfirmed_blocking'].includes(life.ingress.kind)) return true;
  const execution = executionOfLifecycle(life);
  return life.ingress.kind === 'delivered' && (execution?.kind === 'running' || execution?.kind === 'unresolved');
}

/** A message being written, or whose turn runs: what a stop that failed leaves to the runtime's shutdown. */
function mayHaveWrittenInput(run: Run): boolean {
  const life = lifecycleOf(run);
  return life?.ingress.kind === 'fenced' || life?.ingress.kind === 'delivered' && executionOfLifecycle(life)?.kind === 'running';
}

const ingressKind = (run: Run | undefined): string | undefined => run && lifecycleOf(run)?.ingress.kind;

/** 4xx rejections proven before a stop could have reached the provider: drop any pending receipt and surface the error. */
const STOP_DEFINITE_REJECTIONS = new Set([
  'NATIVE_STOP_TARGET_CHANGED',
  'NATIVE_STOP_UNSUPPORTED',
  'TARGETED_STOP_UNSUPPORTED',
  'CLEAR_INPUT_UNSUPPORTED',
  'NOT_NATIVE',
  'SESSION_IN_TERMINAL',
  'NATIVE_RUN_NOT_QUEUED',
  'RUN_ALREADY_DISPATCHED',
]);

function deleteStopReceipt(store: Store, sessionId: string, stop: NativeStopRequest): void {
  const key = `native-stops:${sessionId}`;
  const receipts = store.getSetting<Record<string, StopReceipt>>(key, {});
  const entryKey = JSON.stringify(stop.requestId);
  if (!(entryKey in receipts)) return;
  const { [entryKey]: _removed, ...rest } = receipts;
  if (Object.keys(rest).length) store.setSetting(key, rest);
  else store.deleteSetting(key);
}

export interface ActorControlDeps {
  readonly store: Store;
  readonly native: NativeDispatcherBackend;
  readonly adapter: ExecutionAdapter;
  readonly runtime: { withSession<T>(sessionId: string, operation: () => Promise<T>, options?: { detached?: boolean }): Promise<T> };
  readonly nextAttempt: Map<string, number>;
  readonly recoveryChecks: Map<string, Promise<NativeRunRecovery>>;
  readonly pendingSteerOutcomes: Map<string, NativeWorkbenchEvent>;
  readonly pendingTurnOutcomes: Map<string, NativeWorkbenchEvent>;
  readonly turnOutcomeRevisions: Map<string, number>;
  readonly sessionId: string;
  isClosed(): boolean;
  draining(): boolean;
  workspaceReserved(session: Session): boolean;
  workspaceBusy(): AppError;
  getInterrupting(): boolean;
  /** `targets`: the runs this stop set out to end. */
  setInterrupting(value: boolean, targets?: Iterable<string>): void;
  getRecoveryActive(): boolean;
  setRecoveryActive(value: boolean): void;
  getInterruptionTask(): { commandId?: string; fingerprint?: string; task: Promise<Run | undefined> } | undefined;
  setInterruptionTask(task: { commandId?: string; fingerprint?: string; task: Promise<Run | undefined> } | undefined): void;
  traits(backendId: string | undefined): NativeBackendTraits;
  readStatus(sessionId: string): NativeStatus | undefined;
  observe(sessionId: string, message: DispatchObservation): void;
  step(): void;
  requeueSteer(runId: string): boolean;
  armDelivery(run: Run, initial: NonNullable<Run['native']>): { prepareAt: number; checkpoint: boolean } | undefined;
  openDelivery(run: Run, armed: { prepareAt: number; checkpoint: boolean }): Session;
  recoverDelivery(runId: string, initial: NonNullable<Run['native']>, options: { now?: boolean; expectedStop?: NativeStopRequest }, error: unknown): void;
  observeSnapshot(sessionId: string, result: TurnDeliveryResult): void;
  readonly confirmationMs: number;
  readonly clock?: Pick<import('@riffet/plugin-api/kit').AwakeClock, 'elapsedSince'>;
  watchRunStopProgress(check: () => void): () => void;
  notifyStopChanged(): void;
}

export async function beginRunInterrupt(deps: ActorControlDeps, sessionId: string, runId: string): Promise<void> {
  const requestId = `agent-call-stop:${runId}`;
  const session = deps.store.getSession(sessionId);
  const nativeSessionId = session.nativeSessionId ?? '';
  const receipt = readStopReceipt(deps.store, sessionId, { requestId });
  if (receipt) {
    await beginInterrupt(deps, sessionId, { stop: receipt.request, targetRunId: runId });
    return;
  }
  const status = deps.native.status(sessionId);
  assertRunStopTarget(deps.store, sessionId, runId, status);
  const terminal = session.terminalId ? deps.store.getTerminal(session.terminalId) : undefined;
  const stop = {
    requestId, nativeSessionId, ...(status.activeTurn ? { turnId: status.activeTurn.turnId } : {}),
    ...(terminal ? { terminalId: terminal.id, terminalEpoch: terminal.epoch } : {}),
  };
  await beginInterrupt(deps, sessionId, { stop, targetRunId: runId });
}

/** The same fence used to withdraw a queued row, before any write may have escaped to the CLI. */
export function retractRun(store: Store, runId: string): Run | undefined {
  return store.applyRunEvent(runId, { type: 'withdrawn' }, { delivery: 'cancelled', stage: 'cancelled' }, { state: 'cancelled' });
}

type ReadyRunStop = { run: Run; stop?: NativeStopRequest };
export type StopAccepted = (replacement?: Run) => void;

/** Observe acceptance and the Run's own receipt without holding the lock the sender needs. */
function waitForRunStop(deps: ActorControlDeps, sessionId: string, receipt: StopReceipt, recovering: boolean): Promise<ReadyRunStop> {
  const deadline = Date.parse(receipt.createdAt) + deps.confirmationMs;
  return new Promise((resolve, reject) => {
    let queued = false;
    let finished = false;
    const check = () => {
      if (queued || finished) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (finished) return;
        try {
          if (deps.isClosed() || now() >= deadline) throw runStopUnconfirmed();
          const session = deps.store.getSession(sessionId);
          if (session.terminalHold) throw sessionInTerminal();
          const run = deps.store.findRunByCommand(sessionId, receipt.runCommandId!);
          if (!run) return;
          const details = run.native;
          if (!details || steerRun(run, 'native/actor-interrupt.awaitRunStop.steer') && !receipt.queueOnly
            || queueReleasedRun(run, 'native/actor-interrupt.awaitRunStop.released')) throw runStopChanged();
          const retracted = deps.store.transaction(() => {
            const result = retractRun(deps.store, run.id) ?? (!receipt.queueOnly && failedDeliveryRun(run, 'native/actor-interrupt.awaitRunStop.notTaken')
              && details.diagnostic?.code === 'NATIVE_INPUT_NOT_TAKEN'
              ? deps.store.applyRunEvent(run.id, { type: 'dismissed' }, { delivery: 'cancelled', stage: 'cancelled', diagnostic: undefined },
                { state: 'cancelled', error: undefined, errorRef: undefined }) : undefined);
            if (result) saveStopReceipt(deps.store, sessionId, {
              ...receipt, awaitingRun: false, state: 'completed', runId: result.id, targetRunId: result.id,
              outcome: { kind: 'input_retracted', commandId: run.commandId },
              result: 'input_retracted',
            });
            return result;
          });
          if (retracted) {
            deps.pendingSteerOutcomes.delete(run.id);
            finish(); resolve({ run: retracted }); return;
          }
          if (receipt.queueOnly) throw new AppError('RUN_ALREADY_DISPATCHED', 'The message may already be running; use Stop instead', 409);
          if (agree('native/actor-interrupt.awaitRunStop.ended',
            ['cancelled', 'completed', 'failed'].includes(run.state) || details.stage === 'provider_cancelled' && details.delivery === 'cancelled',
            endedBeforeStop(run, true))) {
            saveStopReceipt(deps.store, sessionId, { ...receipt, awaitingRun: false, state: 'completed', runId: run.id, targetRunId: run.id, result: 'already_ended' });
            finish(); resolve({ run }); return;
          }
          const terminal = details.terminalId ? deps.store.findTerminal(details.terminalId) : undefined;
          if (terminal && (terminal.sessionId !== sessionId || terminal.projectId !== session.projectId)) throw runStopChanged();
          if (details.terminalId && (!terminal || terminal.id !== session.terminalId
            || terminal.state !== 'exited' && details.terminalEpoch !== undefined && terminal.epoch !== details.terminalEpoch)) {
            // Startup can recover the prompt from the old lease after rebinding its terminal. That
            // evidence still belongs to the original Run, but its prior stop cannot be confirmed.
            throw recovering ? runStopUnconfirmed() : runStopChanged();
          }
          if (details.nativeSessionId && session.nativeSessionId && details.nativeSessionId !== session.nativeSessionId) throw runStopChanged();
          if (!details.nativeSessionId || !session.nativeSessionId || session.terminalId && (!terminal || details.terminalEpoch === undefined)) return;
          const active = deps.readStatus(sessionId)?.activeTurn;
          if (active && (active.nativeSessionId !== details.nativeSessionId || active.turnId !== details.nativeTurnId
            || active.ownerRunId && active.ownerRunId !== run.id)) throw runStopChanged();
          const stop: NativeStopRequest = {
            requestId: receipt.request.requestId, nativeSessionId: details.nativeSessionId, ...(details.nativeTurnId ? { turnId: details.nativeTurnId } : {}),
            ...(terminal ? { terminalId: terminal.id, terminalEpoch: terminal.state === 'exited' ? terminal.epoch : details.terminalEpoch } : {}),
          };
          if ((!active || !details.nativeTurnId || !details.nativeMessageId || !runningStateRun(run, 'native/actor-interrupt.awaitRunStop.running'))
            && !ownedStopTarget(deps, sessionId, stop, run.id)) return;
          finish();
          resolve({ run, stop });
        } catch (error) { finish(); reject(error); }
      });
    };
    const unsubscribe = deps.watchRunStopProgress(check);
    const finish = () => {
      finished = true;
      clearTimeout(timeout);
      unsubscribe();
    };
    const timeout = setTimeout(() => {
      finish();
      reject(runStopUnconfirmed());
    }, Math.max(0, deadline - now()));
    timeout.unref();
    check();
  });
}

function rejectStreamedStop(deps: ActorControlDeps, sessionId: string, receipt: StopReceipt, error: unknown): void {
  const code = error instanceof AppError ? error.code : undefined;
  const rejected = Boolean(code && (STOP_DEFINITE_REJECTIONS.has(code) || code === 'CLI_INTERACTION_REQUIRED'));
  const message = redactSensitiveText(error instanceof Error ? error.message : String(error)).slice(0, 1000);
  deps.store.transaction(() => {
    const run = receipt.runCommandId ? deps.store.findRunByCommand(sessionId, receipt.runCommandId)
      : receipt.targets?.map(([id]) => deps.store.getRun(id))
        .find(item => !steerRun(item, 'native/actor-interrupt.rejectStreamedStop.target') && item.native?.nativeTurnId === receipt.request.turnId);
    if (run?.native && agree('native/actor-interrupt.rejectStreamedStop.stoppable',
      !run.native.queueReleasedAt && (run.state === 'running' || run.state === 'queued' || run.native.delivery === 'uncertain') && !run.native.intent,
      stoppableMessage(run)) && (receipt.request.turnId === undefined || run.native.nativeTurnId === receipt.request.turnId)) {
      const ownsInput = receipt.runCommandId !== undefined || receipt.targetRunId === run.id;
      const mayHaveWritten = agree('native/actor-interrupt.rejectStreamedStop.mayHaveWritten',
        run.state === 'running' || run.state === 'queued' && run.native.timings?.dispatchAt !== undefined, mayHaveWrittenInput(run));
      const lostTarget = code === 'NATIVE_STOP_UNCONFIRMED' || code === 'NATIVE_STOP_TARGET_CHANGED' || code === 'SESSION_IN_TERMINAL';
      if (deps.native.terminateRuntime && (receipt.attempted || ownsInput && lostTarget)
        && !receipt.outcome && !receipt.replacementRunId && mayHaveWritten) {
        // This request already owned the old Run. If the lease changes or shutdown
        // fails, release its local running state and keep the delivery fence for recovery.
        deps.store.applyRunEvent(run.id, code === 'SESSION_IN_TERMINAL' ? { type: 'stopped', at: now() } : { type: 'stop_abandoned' }, {
          ...(code === 'SESSION_IN_TERMINAL' ? { delivery: 'cancelled', stage: 'interrupted' } : { delivery: 'uncertain', stage: 'stop_unconfirmed' }),
          diagnostic: { ...(code ? { code } : {}), message: receipt.error?.message ?? message, at: new Date().toISOString() },
        }, { state: 'interrupted', error: message });
      } else if (runningStateRun(run, 'native/actor-interrupt.rejectStreamedStop.running') && observedRun(run, 'native/actor-interrupt.rejectStreamedStop.observed')) {
        deps.store.applyRunEvent(run.id, { type: 'stop_unconfirmed' }, { stage: 'stop_unconfirmed' });
      } else {
        // Not yet received: it goes on waiting for its receipt, and only carries the note that a stop was tried.
        deps.store.annotateNativeRun(run.id, { stage: 'stop_unconfirmed' });
      }
    }
    if (receipt.replacementRunId && (rejected || !needsStopJournal(receipt.outcome))) {
      const replacement = deps.store.getRun(receipt.replacementRunId);
      if (agree('native/actor-interrupt.rejectStreamedStop.replacementQueued',
        replacement.state === 'queued' && replacement.native?.delivery === 'queued', ingressKind(replacement) === 'queued')) {
        if (receipt.replacementWaitsForSteer) {
          deps.store.applyRunEvent(replacement.id, { type: 'follows_stop' }, { stage: 'interrupt_followup' });
        } else if (receipt.promotedRunId) {
          const { promotedAt: _promoted, ...timings } = replacement.native?.timings ?? {};
          deps.store.applyRunEvent(replacement.id, { type: 'hold_lifted' }, { stage: receipt.previousStage, timings });
        } else {
          deps.store.applyRunEvent(replacement.id, { type: 'not_sent', restorable: true }, { delivery: 'failed', stage: 'prepare' }, { state: 'failed' });
        }
      }
    }
    saveStopReceipt(deps.store, sessionId, { ...receipt, targetRunId: receipt.targetRunId ?? run?.id,
      result: rejected ? 'rejected' : 'unconfirmed', error: receipt.error ?? { code, message } });
  });
}

interface InterruptOptions {
  commandId?: string; submit?: () => Run; promotedRunId?: string; stop?: NativeStopRequest;
  replacementFingerprint?: string; targetRunId?: string; runStop?: NativeRunStopRequest; onAccepted?: StopAccepted; queueOnly?: boolean;
}

function acceptPendingStop(
  store: Store, session: Session, request: Pick<NativeStopRequest, 'requestId'>, operation: string,
  targets: Map<string, NativeDeliveryState>,
  { submit, promotedRunId, stop, replacementFingerprint, runStop, onAccepted, queueOnly }: InterruptOptions,
): { receipt: StopReceipt; replacement?: Run } {
  const sessionId = session.id;
  return store.transaction(() => {
    let replacement = onAccepted && submit ? submit() : undefined;
    const previousStage = replacement?.native?.stage;
    if (replacement) {
      replacement = store.applyRunEvent(replacement.id, { type: 'held_for_stop' }, { stage: 'interrupt_pending' }) ?? replacement;
    }
    const terminal = !runStop && session.terminalId ? store.getTerminal(session.terminalId) : undefined;
    const originalRun = runStop ? store.findRunByCommand(sessionId, runStop.commandId)
      : [...targets.keys()].map(id => store.getRun(id))
        .find(run => !steerRun(run, 'native/actor-interrupt.acceptPendingStop.target') && run.native?.nativeTurnId === stop?.turnId);
    const pending: StopReceipt = {
      request: stop ?? { requestId: request.requestId, nativeSessionId: '' }, operation, state: 'pending',
      createdAt: new Date().toISOString(), targets: [...targets],
      ...(onAccepted ? { streamed: true } : {}),
      ...(runStop ? { runCommandId: runStop.commandId, awaitingRun: true } : {}),
      ...(originalRun ? { targetRunId: originalRun.id } : {}),
      ...(queueOnly ? { queueOnly } : {}),
      ...(replacementFingerprint ? { replacementFingerprint } : {}),
      ...(replacement ? { replacementRunId: replacement.id, previousStage,
        ...(stop && pendingFencedSteer(store, sessionId, stop) ? { replacementWaitsForSteer: true } : {}),
      } : {}),
      ...(promotedRunId ? { promotedRunId } : {}),
      ...(terminal ? { terminalId: terminal.id, terminalEpoch: terminal.epoch } : {}),
    };
    saveStopReceipt(store, sessionId, pending);
    return { receipt: pending, replacement };
  });
}

async function resolveRunStop(deps: ActorControlDeps, sessionId: string, waiting: StopReceipt, recovering: boolean): Promise<ReadyRunStop> {
  if (waiting.error) throw new AppError(waiting.error.code ?? 'NATIVE_STOP_UNCONFIRMED', waiting.error.message, 409);
  try {
    return await waitForRunStop(deps, sessionId, waiting, recovering);
  } catch (error) {
    if (!waiting.streamed && !deps.isClosed()) {
      const terminalError = error instanceof AppError ? error : runStopUnconfirmed();
      saveStopReceipt(deps.store, sessionId, { ...waiting, error: { code: terminalError.code, message: terminalError.message } });
    }
    throw error;
  }
}

function completeStopReceipt(store: Store, sessionId: string, request: NativeStopRequest, run?: Run): void {
  const saved = readStopReceipt(store, sessionId, request)!;
  saveStopReceipt(store, sessionId, { ...saved, state: 'completed', result: completedResult(saved.outcome), ...(run ? { runId: run.id } : {}) });
}

export function beginInterrupt(deps: ActorControlDeps, sessionId: string, {
  commandId, submit, promotedRunId, stop, replacementFingerprint, targetRunId, runStop, onAccepted, queueOnly = false,
}: InterruptOptions = {}): Promise<Run | undefined> {
  const session = deps.store.getSession(sessionId);
  const operation = commandId ?? 'stop';
  const request = runStop ?? stop;
  const operationKey = request ? `stop:${request.requestId}` : commandId;
  const fingerprint = runStop ? JSON.stringify(['run-stop', runStop.commandId, queueOnly]) : stop && stopFingerprint(stop, operation, replacementFingerprint);
  const receipt = request && readStopReceipt(deps.store, sessionId, request);
  const savedFingerprint = receipt?.runCommandId ? JSON.stringify(['run-stop', receipt.runCommandId, receipt.queueOnly === true])
    : receipt && stopFingerprint(receipt.request, receipt.operation, receipt.replacementFingerprint);
  if (receipt && savedFingerprint !== fingerprint) {
    return Promise.reject(new AppError('NATIVE_STOP_CONFLICT', 'This stop request belongs to a different operation', 409));
  }
  if (!receipt && request && !submit && !queueOnly) {
    const previous = runStop ? deps.store.findRunByCommand(sessionId, runStop.commandId)
      : stop?.turnId ? deps.store.findRunsByNativeTurn(sessionId, stop.nativeSessionId, stop.turnId)
        .find(run => !steerRun(run, 'native/actor-interrupt.interrupt.previous')) : undefined;
    if (previous && endedMessageRun(previous, 'native/actor-interrupt.interrupt.previousEnded')) {
      saveStopReceipt(deps.store, sessionId, {
        request: stop ?? { requestId: request.requestId, nativeSessionId: previous.native?.nativeSessionId ?? '' },
        operation, createdAt: new Date().toISOString(), state: 'completed', result: 'already_ended',
        targetRunId: previous.id, runId: previous.id, ...(onAccepted ? { streamed: true } : {}),
        ...(runStop ? { runCommandId: runStop.commandId } : {}),
      });
      deps.notifyStopChanged();
      onAccepted?.(previous);
      return Promise.resolve(previous);
    }
  }
  const replayingResult = Boolean(onAccepted && (receipt?.state === 'completed' || receipt?.streamed && receipt.result));
  if (session.terminalHold && deps.native.terminateRuntime && !replayingResult && !submit && !queueOnly) {
    const run = runStop ? deps.store.findRunByCommand(sessionId, runStop.commandId)
      : [...stopTargets(deps.store, sessionId, stop, targetRunId).keys()].map(id => deps.store.getRun(id))
        .find(run => !steerRun(run, 'native/actor-interrupt.interrupt.terminalHold.target'));
    if (run?.native?.nativeTurnId && !steerRun(run, 'native/actor-interrupt.interrupt.terminalHold.steer') && run.native.nativeSessionId === session.nativeSessionId
      && (!stop?.turnId || run.native.nativeTurnId === stop.turnId) && runningStateRun(run, 'native/actor-interrupt.interrupt.terminalHold.running')) {
      const message = 'The conversation is open in your terminal. Riffet stopped tracking this run. Stop the CLI from that terminal.';
      const ended = deps.store.transaction(() => {
        const at = now();
        const ended = deps.store.applyRunEvent(run.id, { type: 'stopped', at }, {
          delivery: 'cancelled', stage: 'interrupted', timings: { ...run.native!.timings, interruptedAt: at },
          diagnostic: { code: 'SESSION_IN_TERMINAL', message, at: new Date().toISOString() },
        }, { state: 'interrupted', error: message });
        if (ended && request) saveStopReceipt(deps.store, sessionId, {
          ...(receipt ?? { createdAt: new Date().toISOString(), operation, request: stop ?? { requestId: request.requestId, nativeSessionId: session.nativeSessionId ?? '' } }),
          streamed: Boolean(onAccepted || receipt?.streamed), awaitingRun: false, state: 'completed',
          result: 'stopped', targetRunId: run.id, runId: run.id,
          ...(runStop ? { runCommandId: runStop.commandId } : {}),
        });
        return ended;
      });
      if (ended) {
        deps.notifyStopChanged();
        deps.step();
        onAccepted?.(ended);
        return Promise.resolve(ended);
      }
    }
  }
  const blocked = session.terminalHold ? sessionInTerminal() : deps.workspaceReserved(session) ? deps.workspaceBusy() : undefined;
  if (blocked && !replayingResult) {
    if (receipt?.streamed && !receipt.result && !onAccepted && !deps.getInterruptionTask()) {
      rejectStreamedStop(deps, sessionId, receipt, blocked);
      deps.notifyStopChanged();
    }
    return Promise.reject(blocked);
  }
  const queuedRun = queueOnly && runStop ? deps.store.findRunByCommand(sessionId, runStop.commandId) : undefined;
  let replacement: Run | undefined = receipt?.replacementRunId ? deps.store.getRun(receipt.replacementRunId) : undefined;
  if (receipt && (receipt.state === 'completed' || replayingResult)) {
    const settledRun = receipt.runId ? deps.store.getRun(receipt.runId) : undefined;
    if (onAccepted) {
      saveStopReceipt(deps.store, sessionId, { ...receipt, streamed: true, result: receipt.result ?? completedResult(receipt.outcome) });
      deps.notifyStopChanged();
    }
    onAccepted?.(replacement ?? queuedRun ?? settledRun);
    return Promise.resolve(settledRun ?? replacement);
  }
  const existing = deps.getInterruptionTask();
  if (existing) {
    if (operationKey && existing.commandId === operationKey) {
      if (existing.fingerprint !== fingerprint) return Promise.reject(new AppError('NATIVE_STOP_CONFLICT', 'This stop request belongs to a different operation', 409));
      onAccepted?.(replacement ?? queuedRun);
      return existing.task;
    }
    return Promise.reject(new AppError('NATIVE_INTERRUPT_IN_PROGRESS', 'The current turn is stopping; try again shortly', 409));
  }
  if (pendingStopWrite(deps.store, sessionId, request?.requestId)) {
    return Promise.reject(new AppError('NATIVE_STOP_UNCONFIRMED', 'A confirmed stop is waiting for its Journal end', 409));
  }
  if (receipt && deps.getRecoveryActive()) return Promise.reject(new AppError('NATIVE_RECOVERY_BUSY', 'A recovery action is already running', 409));
  if (!receipt) {
    try {
      if (stop) {
        // Accept the replacement independently of an old stop target when a fenced input
        // still holds this queue. The actual stop below still revalidates the original turn.
        if (submit && onAccepted && pendingFencedSteer(deps.store, sessionId, stop)) assertStopBinding(deps.store, sessionId, stop);
        else assertOrOwnStopTarget(deps, sessionId, stop, targetRunId);
      }
      if (onAccepted && stop && !stop.turnId && !submit
        && deps.store.listActiveRuns(sessionId).some(run => agree('native/actor-interrupt.interrupt.delivering',
          Boolean(run.native && !run.native.intent && ['preparing', 'dispatching', 'input_sent'].includes(run.native.delivery)),
          lifecycleOf(run)?.role === 'message' && ['preparing', 'fenced'].includes(ingressKind(run) ?? '')))) throw runStopUnconfirmed();
      if (queueOnly && agree('native/actor-interrupt.interrupt.queueOnlyTaken',
        queuedRun?.native?.delivery !== 'queued' && queuedRun?.native?.delivery !== 'preparing',
        !queuedRun?.native || !['queued', 'preparing'].includes(ingressKind(queuedRun) ?? ''))) {
        throw new AppError('RUN_ALREADY_DISPATCHED', 'The message may already be running; use Stop instead', 409);
      }
      if (runStop) {
        const run = deps.store.findRunByCommand(sessionId, runStop.commandId);
        if (run && (!run.native || steerRun(run, 'native/actor-interrupt.interrupt.runStop.steer') && !queueOnly
          || queueReleasedRun(run, 'native/actor-interrupt.interrupt.runStop.released'))) throw runStopChanged();
        const ended = run && agree('native/actor-interrupt.interrupt.runStop.ended', ['cancelled', 'completed', 'failed'].includes(run.state), endedBeforeStop(run, false));
        if (!ended && run?.native?.terminalId && run.native.terminalEpoch !== undefined) {
          const terminal = deps.store.findTerminal(run.native.terminalId);
          if (session.terminalId !== run.native.terminalId || !terminal
            || terminal.state !== 'exited' && terminal.epoch !== run.native.terminalEpoch) throw runStopChanged();
        }
        if (!ended && !queueOnly && run?.native?.nativeTurnId && run.native.nativeMessageId) {
          const active = deps.readStatus(sessionId)?.activeTurn;
          if (active && (active.turnId !== run.native.nativeTurnId || active.ownerRunId && active.ownerRunId !== run.id)) throw runStopChanged();
        }
      }
    }
    catch (error) { return Promise.reject(error); }
  }
  if (runStop && receipt && !receipt.awaitingRun) {
    stop = receipt.request;
    targetRunId = receipt.targetRunId ?? receipt.targets?.[0]?.[0];
  }
  let targets = runStop ? new Map(receipt?.targets) : stopTargets(deps.store, sessionId, stop, targetRunId);
  let accepted = receipt;
  if (!receipt && request && (onAccepted || runStop)) {
    try {
      ({ receipt: accepted, replacement } = acceptPendingStop(deps.store, session, request, operation, targets, {
        submit, promotedRunId, stop, replacementFingerprint, runStop, onAccepted, queueOnly,
      }));
    } catch (error) { return Promise.reject(error); }
  }
  if (replacement && (!accepted?.result || needsStopJournal(accepted.outcome)) && queuedStateRun(replacement, 'native/actor-interrupt.interrupt.replacementQueued')) {
    const id = replacement.id;
    submit = () => {
      const run = deps.store.getRun(id);
      if (!agree('native/actor-interrupt.interrupt.replacementStillQueued', run.state === 'queued' && run.native?.delivery === 'queued', ingressKind(run) === 'queued')) throw new AppError('NATIVE_RUN_NOT_QUEUED', 'The replacement message is no longer queued', 409);
      deps.nextAttempt.delete(id);
      return run;
    };
  } else if (replacement && receipt?.streamed) submit = undefined;
  deps.setInterrupting(true, targets.keys());
  if (receipt) deps.setRecoveryActive(true);
  const withStopLock = (operation: () => Promise<Run | undefined>) => {
    if (!accepted?.streamed || queueOnly || !deps.native.terminateRuntime) return deps.runtime.withSession(sessionId, operation);
    let expired = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waiting = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { expired = true; reject(runStopUnconfirmed()); }, SERVER_BUDGET.nativeStopLockMs);
      timer.unref?.();
    });
    return Promise.race([waiting, deps.runtime.withSession(sessionId, async () => {
      clearTimeout(timer);
      if (expired) return undefined;
      return operation();
    })]).finally(() => clearTimeout(timer));
  };
  // Runs under the session lock.
  const attempt = async (): Promise<Run | undefined> => {
    if (runStop) {
      const run = deps.store.getRun(targetRunId!);
      if ((!runningStateRun(run, 'native/actor-interrupt.attempt.running') || run.native?.nativeTurnId !== stop?.turnId)
        && (!stop || !ownedStopTarget(deps, sessionId, stop, run.id))) throw runStopChanged();
      if (deps.isClosed()) throw runStopUnconfirmed();
    }
    if (submit || promotedRunId) {
      const status = deps.native.status(sessionId);
      if (status.phase === 'attention' && status.requiredAction) {
        throw new AppError('CLI_INTERACTION_REQUIRED', 'Handle the pending action before sending', 409);
      }
    }
    if (stop) {
      if (accepted && !runStop) assertStopBinding(deps.store, sessionId, stop, accepted);
      assertOrOwnStopTarget(deps, sessionId, stop, targetRunId);
      const session = deps.store.getSession(sessionId);
      const terminal = session.terminalId ? deps.store.getTerminal(session.terminalId) : undefined;
      saveStopReceipt(deps.store, sessionId, { ...accepted, request: stop, operation, state: 'pending',
        createdAt: accepted?.createdAt ?? new Date().toISOString(), awaitingRun: false,
        ...(targetRunId ? { targetRunId } : {}),
        ...(runStop ? { runCommandId: runStop.commandId } : {}),
        ...(replacementFingerprint ? { replacementFingerprint } : {}), targets: [...targets],
        ...(terminal ? { terminalId: terminal.id, terminalEpoch: terminal.epoch } : {}) });
    }
    const boundStop = stop;
    const onConfirmed = boundStop && ((outcome: NativeInterruptOutcome) => {
      saveStopReceipt(deps.store, sessionId, { ...readStopReceipt(deps.store, sessionId, boundStop)!, outcome });
    });
    const onAttempt = boundStop && (() => {
      const saved = readStopReceipt(deps.store, sessionId, boundStop)!;
      if (!saved.attempted) saveStopReceipt(deps.store, sessionId, { ...saved, attempted: true });
    });
    let run: Run | undefined;
    try { run = await performInterrupt(deps, sessionId, submit, targets, promotedRunId, stop, targetRunId,
      onConfirmed || undefined, Boolean(runStop || accepted?.streamed), onAttempt || undefined); }
    catch (error) {
      if (!stop) throw error;
      if (!readStopReceipt(deps.store, sessionId, stop)?.outcome
        && error instanceof AppError && STOP_DEFINITE_REJECTIONS.has(error.code)) {
        if (accepted?.streamed) throw error;
        if (runStop) saveStopReceipt(deps.store, sessionId, { ...readStopReceipt(deps.store, sessionId, stop)!, error: { code: error.code, message: error.message } });
        else deleteStopReceipt(deps.store, sessionId, stop);
        throw error;
      }
      saveStopReceipt(deps.store, sessionId, { ...readStopReceipt(deps.store, sessionId, stop)!, error: {
        ...(error instanceof AppError ? { code: error.code } : {}),
        message: redactSensitiveText(error instanceof Error ? error.message : String(error)).slice(0, 1000),
      } });
      throw new AppError('NATIVE_STOP_UNCONFIRMED', 'The stop has not been confirmed; check the original task status', 409);
    }
    if (stop) completeStopReceipt(deps.store, sessionId, stop, run);
    return run;
  };
  // On a backend whose stop is repeatable, a plain stop that already ran and went unconfirmed is tried again when
  // the client retries it, if its turn has not ended and is still the one running; elsewhere a stop whose outcome is
  // unknown is never repeated. A stop carrying a message only rechecks, so the message is never sent twice.
  const pressAgain = !runStop && !receipt?.streamed && receipt?.state === 'pending' && !receipt.outcome && receipt.error !== undefined && !submit
    && receipt.operation === 'stop' && receipt.replacementFingerprint === undefined
    && deps.traits(deps.store.getSession(sessionId).backendId).repeatableStop === true;
  const task = Promise.resolve().then(async () => {
    if (runStop && accepted?.awaitingRun) {
      const ready = await resolveRunStop(deps, sessionId, accepted, Boolean(receipt?.streamed && !onAccepted));
      if (!ready.stop) return ready.run;
      stop = ready.stop;
      targetRunId = ready.run.id;
      targets = stopTargets(deps.store, sessionId, stop, targetRunId);
      deps.setInterrupting(true, targets.keys());
      // The provider has bound this command. A sender may still hold the lock waiting
      // for its own view of that receipt; it no longer needs to delay this stop.
      deps.adapter.requestInterrupt(sessionId);
      return withStopLock(attempt);
    }
    if (receipt && !(receipt.streamed && !receipt.attempted)) {
      if (runStop) {
        if (receipt.error?.code && STOP_DEFINITE_REJECTIONS.has(receipt.error.code)) {
          throw new AppError(receipt.error.code, receipt.error.message, 409);
        }
        targetRunId = receipt.targets?.[0]?.[0];
      }
      return deps.runtime.withSession(sessionId, () => recoverStop(deps, sessionId, receipt, submit, promotedRunId,
        pressAgain ? () => { deps.adapter.requestInterrupt(sessionId); return attempt(); } : undefined, targetRunId));
    }
    // A named stop can release a sender holding the lock. A Run stop waits for its binding instead.
    if (!runStop) deps.adapter.requestInterrupt(sessionId);
    return withStopLock(attempt);
  }).catch(error => {
    if (accepted?.streamed && request && !deps.isClosed()) {
      const current = readStopReceipt(deps.store, sessionId, request);
      if (current?.state === 'pending') rejectStreamedStop(deps, sessionId, current, error);
    }
    throw error;
  }).finally(() => {
    deps.setInterrupting(false);
    if (receipt) deps.setRecoveryActive(false);
    if (deps.getInterruptionTask()?.task === task) deps.setInterruptionTask(undefined);
    deps.step();
    if (accepted?.streamed) deps.notifyStopChanged();
    // Evidence held back while the stop ran (a request the CLI went on with, T7) is read against where the CLI stands now.
    try { deps.observe(sessionId, { type: 'status', status: deps.native.status(sessionId) }); } catch { /* no status to read */ }
  });
  deps.setInterruptionTask({ ...(operationKey ? { commandId: operationKey } : {}), ...(fingerprint ? { fingerprint } : {}), task });
  if (runStop || onAccepted) deps.step();
  onAccepted?.(replacement ?? queuedRun);
  return task;
}
