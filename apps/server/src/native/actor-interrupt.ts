import type {
  NativeDeliveryState, NativeRunRecovery, NativeStatus, NativeStopRequest, NativeWorkbenchEvent, Run, Session,
} from '../../../../packages/contracts/src/index.js';
import type { Store } from '../store.js';
import type { NativeBackendTraits, NativeInterruptOutcome } from '../backends/types.js';
import { AppError, runFailure, sessionInTerminal } from '../errors.js';
import { redactSensitiveText } from '../settings/config-documents.js';
import type { DispatchObservation, NativeDispatcherBackend } from './dispatch.js';
import type { ExecutionAdapter, TurnDeliveryResult } from './execution-adapter.js';
import { assertStopBinding, readStopReceipt, saveStopReceipt, stopFingerprint, pendingStopWrite, needsStopJournal, type StopReceipt } from './stop-receipt.js';
import { isSlashCommand, matchingTerminal, outcomeRevision, turnChain, turnKey, turnOutcomeScope } from './actor-observations.js';

const now = () => Date.now();

/** 4xx rejections proven before a stop could have reached the provider: drop any pending receipt and surface the error. */
const STOP_DEFINITE_REJECTIONS = new Set([
  'NATIVE_STOP_TARGET_CHANGED',
  'NATIVE_STOP_UNSUPPORTED',
  'TARGETED_STOP_UNSUPPORTED',
  'CLEAR_INPUT_UNSUPPORTED',
  'NOT_NATIVE',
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
  setInterrupting(value: boolean): void;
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
}

function recoveryRun(store: Store, sessionId: string, runId: string): Run {
  const run = store.getRun(runId);
  if (run.sessionId !== sessionId || !run.native) throw new AppError('RUN_NOT_FOUND', 'The message does not exist', 404);
  return run;
}

function queuedRunIds(store: Store, sessionId: string): string[] {
  return store.listUnfinishedNativeRuns(sessionId)
    .filter(run => run.native?.delivery === 'queued' && !run.native.intent).map(run => run.id);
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

export function awaitingLaterTurn(run: Run): boolean {
  const native = run.native;
  return Boolean(native && native.delivery === 'uncertain' && !native.intent && !native.queueReleasedAt
    && !native.nativeMessageId && !isSlashCommand(native)
    && (native.timings?.inputSentAt !== undefined || native.timings?.dispatchAt !== undefined));
}

function mayReleaseInput(
  deps: ActorControlDeps, session: Session, run: Run, status: NativeStatus | undefined,
  options: { allowRecreatedTerminal?: boolean } = {},
): boolean {
  const native = run.native;
  return Boolean(native && native.delivery === 'uncertain' && !native.queueReleasedAt
    && !session.archivedAt && !deps.getInterrupting() && !deps.workspaceReserved(session)
    && idleForRecovery(status)
    && (native.nativeSessionId
      ? native.nativeSessionId === session.nativeSessionId && (options.allowRecreatedTerminal
        ? Boolean(session.terminalId) && (!native.backendId || native.backendId === session.backendId)
        : (!native.terminalId || native.terminalId === session.terminalId))
      : Boolean(session.terminalId) && (!native.backendId || native.backendId === session.backendId)
        && native.terminalId === session.terminalId));
}

/** Automatically releases a non-steer uncertain send once the backend proves a later turn completed. */
export async function releaseAfterLaterTurn(
  deps: ActorControlDeps, sessionId: string, runId: string, isWorkerActive: () => boolean,
): Promise<boolean> {
  if (!deps.native.canReleaseAfterLaterTurn || deps.isClosed() || isWorkerActive() || deps.getRecoveryActive()) return false;
  let run: Run, session: Session;
  try {
    run = recoveryRun(deps.store, sessionId, runId);
    session = deps.store.getSession(sessionId);
  } catch { return false; }
  if (!awaitingLaterTurn(run) || !mayReleaseInput(deps, session, run, deps.readStatus(sessionId), { allowRecreatedTerminal: true })) return false;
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
    || !mayReleaseInput(deps, latestSession, latestRun, deps.readStatus(sessionId), { allowRecreatedTerminal: true })) return false;
  return Boolean(deps.store.transitionNativeRun(runId, ['uncertain'], { queueReleasedAt: new Date().toISOString() }));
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
  let canContinue = mayReleaseInput(deps, session, run, status);
  if (canContinue) canContinue = await deps.native.canReleaseInput?.(session, run) ?? false;
  run = recoveryRun(deps.store, sessionId, runId);
  const latest = deps.store.getSession(sessionId);
  const currentStatus = deps.native.status(sessionId);
  canContinue &&= mayReleaseInput(deps, latest, run, currentStatus)
    && latest.nativeSessionId === session.nativeSessionId && latest.terminalId === session.terminalId;
  return { run, canContinue, queuedRunIds: queuedRunIds(deps.store, sessionId) };
}

/** A user may release a proven-empty input, while late evidence still corrects its history. */
export async function continueRecovery(deps: ActorControlDeps, sessionId: string, runId: string, expectedQueuedRunIds: string[], isWorkerActive: () => boolean): Promise<Run> {
  const run = recoveryRun(deps.store, sessionId, runId);
  if (run.native?.queueReleasedAt) return run;
  if (deps.getRecoveryActive()) throw new AppError('NATIVE_RECOVERY_BUSY', 'A recovery action is already running', 409);
  deps.setRecoveryActive(true);
  try {
    return await deps.runtime.withSession(sessionId, async () => {
      if (isWorkerActive()) throw new AppError('NATIVE_RECOVERY_UNSAFE', 'The original input cannot yet be safely released', 409);
      const checked = await readRecovery(deps, sessionId, runId);
      if (checked.run.native?.queueReleasedAt) return checked.run;
      if (!checked.canContinue) throw new AppError('NATIVE_RECOVERY_UNSAFE', 'The original input cannot yet be safely released', 409);
      if (JSON.stringify(checked.queuedRunIds) !== JSON.stringify(expectedQueuedRunIds)) throw new AppError('NATIVE_QUEUE_CHANGED', 'The queued messages changed; review them before continuing', 409);
      return deps.store.transitionNativeRun(runId, ['uncertain'], { queueReleasedAt: new Date().toISOString() })
        ?? recoveryRun(deps.store, sessionId, runId);
    });
  } finally { deps.setRecoveryActive(false); deps.step(); }
}

function assertStopTarget(deps: ActorControlDeps, sessionId: string, stop: NativeStopRequest, runId?: string): void {
  assertStopBinding(deps.store, sessionId, stop);
  const status = deps.native.status(sessionId);
  const allowEnded = deps.traits(deps.store.getSession(sessionId).backendId).statusFromJournalTurns
    && !status.activeTurn && !status.activeTurnId;
  if (!allowEnded && (status.phase === 'offline' || status.connection && status.connection.state !== 'connected')) {
    throw new AppError('NATIVE_STOP_UNCONFIRMED', 'Reconnect before stopping the original task', 409);
  }
  if ((!allowEnded && status.activeTurn?.turnId !== stop.turnId)
    || (status.activeTurn && status.activeTurn.nativeSessionId !== stop.nativeSessionId)) {
    throw new AppError('NATIVE_STOP_TARGET_CHANGED', 'The original task changed; no stop was sent', 409);
  }
  if (runId) assertRunStopTarget(deps.store, sessionId, runId, status, allowEnded);
}

function assertRunStopTarget(store: Store, sessionId: string, runId: string, status: NativeStatus, allowEnded = false): void {
  const run = store.getRun(runId);
  const native = run.native;
  const session = store.getSession(sessionId);
  if (run.sessionId !== sessionId || !native) throw new AppError('RUN_NOT_FOUND', 'The message does not exist', 404);
  if (session.terminalHold) throw sessionInTerminal();
  if (!native.nativeSessionId || native.nativeSessionId !== session.nativeSessionId) {
    throw new AppError('NATIVE_STOP_TARGET_CHANGED', 'The original task changed; no stop was sent', 409);
  }
  if (status.phase === 'offline' || status.connection && status.connection.state !== 'connected') {
    throw new AppError('NATIVE_STOP_UNCONFIRMED', 'Reconnect before stopping the original task', 409);
  }
  if (allowEnded && status.phase === 'idle' && !status.activeTurn && !status.activeTurnId) return;
  if (native.queueReleasedAt || native.delivery === 'queued' || native.delivery === 'preparing' || (run.state !== 'running' && run.state !== 'queued')) {
    throw new AppError('NATIVE_STOP_TARGET_CHANGED', 'The original task changed; no stop was sent', 409);
  }
  const active = status.activeTurn;
  if (active) {
    if (active.nativeSessionId === native.nativeSessionId
      && (active.ownerRunId ? active.ownerRunId === run.id : turnChain(run).includes(active.turnId))) return;
    throw new AppError('NATIVE_STOP_TARGET_CHANGED', 'The original task changed; no stop was sent', 409);
  }
  const terminal = matchingTerminal(store, run);
  const terminalAvailable = terminal?.state === 'running' && !terminal.ownerId;
  const foregroundActive = status.phase === 'busy' || status.phase === 'attention';
  if (status.activeTurnId) {
    if (status.activeTurnId !== runId && status.activeTurnId !== native.nativeTurnId) {
      throw new AppError('NATIVE_STOP_TARGET_CHANGED', 'The original task changed; no stop was sent', 409);
    }
    if (foregroundActive && terminalAvailable) return;
  }
  // Some terminal drivers report phase but do not expose an active provider turn. The target must
  // be the sole delivered foreground run, with the terminal lease unchanged since delivery.
  const foreground = store.listUnfinishedNativeRuns(sessionId).filter(other => !other.native?.intent && !other.native?.queueReleasedAt
    && (other.native?.delivery === 'dispatching' || other.native?.delivery === 'input_sent' || other.native?.delivery === 'observed'));
  if (foregroundActive && terminalAvailable && terminal.epoch === native.terminalEpoch && native.delivery === 'observed' && native.nativeTurnId
    && foreground.length === 1 && foreground[0]?.id === runId) return;
  throw new AppError('NATIVE_STOP_UNCONFIRMED', 'The running task could not be identified; check the original task status', 409);
}

export async function beginRunInterrupt(deps: ActorControlDeps, sessionId: string, runId: string): Promise<void> {
  const requestId = `agent-call-stop:${runId}`;
  const session = deps.store.getSession(sessionId);
  const nativeSessionId = session.nativeSessionId ?? '';
  const receipt = readStopReceipt(deps.store, sessionId, { requestId, nativeSessionId });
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

function stopTargets(store: Store, sessionId: string, stop?: NativeStopRequest, runId?: string): Map<string, NativeDeliveryState> {
  return new Map(store.listUnfinishedNativeRuns(sessionId).filter(run => {
    if (runId && runId !== run.id) return false;
    const native = run.native;
    if (!native || native.delivery === 'queued' || native.queueReleasedAt) return false;
    if (!stop) return true;
    const preparing = native.delivery === 'preparing' && !native.nativeSessionId && !stop.turnId;
    if (!preparing && (native.nativeSessionId ?? '') !== stop.nativeSessionId) return false;
    if (runId !== undefined) return true;
    if (stop.terminalId !== undefined && native.terminalId !== undefined && native.terminalId !== stop.terminalId) return false;
    if (stop.turnId === undefined) return true;
    if (turnChain(run).includes(stop.turnId)) return true;
    if (!native.nativeTurnId && (native.delivery === 'dispatching' || native.delivery === 'input_sent' || native.delivery === 'uncertain')) {
      return !(native.delivery === 'uncertain' && isSlashCommand(native));
    }
    return false;
  }).map(run => [run.id, run.native!.delivery]));
}

/** Runs of a stopped turn id: bound to it, or gone on from it under another id. */
const stopRuns = (store: Store, sessionId: string, nativeSessionId: string, turnId: string): Run[] =>
  [...store.findRunsByNativeTurn(sessionId, nativeSessionId, turnId), ...store.findRunsContinuingTurn(sessionId, nativeSessionId, turnId)];

function stopTurnIds(deps: ActorControlDeps, sessionId: string, receipt: StopReceipt, runId?: string): string[] {
  const turnId = (receipt.outcome && 'turnId' in receipt.outcome ? receipt.outcome.turnId : undefined)
    ?? receipt.request.turnId ?? (runId ? deps.store.getRun(runId).native?.nativeTurnId : undefined);
  if (!turnId) return [];
  // T7 can associate the original stop with a continued turn.
  const runs = stopRuns(deps.store, sessionId, receipt.request.nativeSessionId, turnId);
  return [...new Set([turnId, ...runs.flatMap(run => run.native?.nativeTurnId ?? [])])];
}

function stopEnded(deps: ActorControlDeps, sessionId: string, receipt: StopReceipt, events: NativeWorkbenchEvent[], turnIds: string[]): boolean {
  const nativeId = receipt.request.nativeSessionId;
  const statusFromJournalTurns = deps.traits(deps.store.getSession(sessionId).backendId).statusFromJournalTurns;
  return turnIds.some(turnId => {
    const key = turnKey(nativeId, turnId);
    const outcome = (event: NativeWorkbenchEvent) => ['run_completed', 'run_failed', 'run_cancelled'].includes(event.type)
      && turnOutcomeScope(deps.store, sessionId, event)?.nativeSessionId === nativeId && event.nativeTurnId === turnId
      && outcomeRevision(event) >= (deps.turnOutcomeRevisions.get(key) ?? 1);
    const pending = deps.pendingTurnOutcomes.get(key);
    const precise = events.filter(outcome);
    if (pending && outcome(pending)) precise.push(pending);
    if (precise.length) return precise.some(event => !statusFromJournalTurns || event.data.turnEndStatus !== 'interrupted');
    return deps.store.findRunsByNativeTurn(sessionId, nativeId, turnId).some(run =>
        run.native?.stage === 'provider_cancelled' && run.native.delivery === 'cancelled' && run.state === 'interrupted'
        || run.native?.stage === 'provider_failed' && run.state === 'failed'
        || run.native?.stage === 'completed' && run.state === 'completed');
  });
}

async function recoverStop(deps: ActorControlDeps, sessionId: string, receipt: StopReceipt, submit?: () => Run, promotedRunId?: string, unended?: () => Promise<Run | undefined>, runId?: string): Promise<Run | undefined> {
  assertStopBinding(deps.store, sessionId, receipt.request, receipt);
  try {
    await deps.native.reconcile?.(sessionId);
  } catch (cause) {
    throw Object.assign(new AppError('NATIVE_STOP_UNCONFIRMED', 'The original stop could not be reconciled with the Journal', 409), { cause });
  }
  const snapshot = await deps.native.snapshot(sessionId);
  const turnIds = stopTurnIds(deps, sessionId, receipt, runId);
  const events = [...snapshot.events, ...(deps.native.turnEndEvents?.(sessionId, turnIds) ?? [])];
  deps.observe(sessionId, { type: 'events', events });
  deps.observe(sessionId, { type: 'status', status: snapshot.status });
  assertStopBinding(deps.store, sessionId, receipt.request, receipt);
  if (receipt.outcome) {
    await recordConfirmedStop(deps, sessionId, turnIds, receipt.outcome);
  } else if (!stopEnded(deps, sessionId, receipt, events, turnIds)) {
    if (unended) return unended();
    throw new AppError('NATIVE_STOP_UNCONFIRMED', 'The previous stop has not been confirmed; check the original task status', 409);
  }
  const session = deps.store.getSession(sessionId);
  const targets = stopTargets(deps.store, sessionId, receipt.request, runId);
  const original = (receipt.targets ?? []).map(([id]) => deps.store.getRun(id))
    .find(run => !run.native?.queueReleasedAt && run.native?.nativeSessionId === receipt.request.nativeSessionId
      && (runId ? run.id === runId : turnIds.some(turnId => turnChain(run).includes(turnId))
        || receipt.outcome?.kind === 'input_retracted' && run.commandId === receipt.outcome.commandId))
    ?? turnIds.flatMap(turnId => stopRuns(deps.store, sessionId, receipt.request.nativeSessionId, turnId))
      .find(run => !run.native?.intent && !run.native?.queueReleasedAt);
  if (submit || (!receipt.outcome && deps.traits(session.backendId).stopKeepsPendingInput)) {
    const status = deps.native.status(sessionId);
    if (status.phase !== 'idle' || status.activeTurn || status.activity?.background || status.activity?.compacting
      || status.connection && status.connection.state !== 'connected'
      || !original || !await deps.native.canReleaseInput?.(session, original)) {
      throw new AppError('NATIVE_STOP_UNCONFIRMED', 'The original input has not been confirmed safe to continue', 409);
    }
    assertStopBinding(deps.store, sessionId, receipt.request, receipt);
    const latest = deps.native.status(sessionId);
    if (latest.phase !== 'idle' || latest.activeTurn || latest.activity?.background || latest.activity?.compacting
      || latest.connection && latest.connection.state !== 'connected') {
      throw new AppError('NATIVE_STOP_TARGET_CHANGED', 'A newer task is running; the replacement was not sent', 409);
    }
  }
  return deps.store.transaction(() => {
    const outcome = events.find(event => event.nativeTurnId && turnIds.includes(event.nativeTurnId)
      && turnOutcomeScope(deps.store, sessionId, event)?.nativeSessionId === receipt.request.nativeSessionId
      && (event.type === 'run_completed' || event.type === 'run_failed'));
    const interrupted = receipt.outcome
      ? settleConfirmedStop(deps, new Map(receipt.targets ?? targets), receipt.outcome, turnIds)
      : outcome || deps.traits(session.backendId).statusFromJournalTurns
        ? undefined : settleInterrupted(deps, targets, deps.traits(session.backendId));
    const run = submit ? acceptFollowUp(deps.store, submit, promotedRunId) : interrupted;
    saveStopReceipt(deps.store, sessionId, { ...receipt, state: 'completed', ...(run ? { runId: run.id } : {}) });
    return run;
  });
}

export function beginInterrupt(deps: ActorControlDeps, sessionId: string, {
  commandId, submit, promotedRunId, stop, replacementFingerprint, targetRunId,
}: {
  commandId?: string; submit?: () => Run; promotedRunId?: string; stop?: NativeStopRequest;
  replacementFingerprint?: string; targetRunId?: string;
} = {}): Promise<Run | undefined> {
  if (deps.workspaceReserved(deps.store.getSession(sessionId))) return Promise.reject(deps.workspaceBusy());
  const operation = commandId ?? 'stop';
  const operationKey = stop ? `stop:${stop.requestId}` : commandId;
  const fingerprint = stop ? stopFingerprint(stop, operation, replacementFingerprint) : undefined;
  const receipt = stop ? readStopReceipt(deps.store, sessionId, stop) : undefined;
  if (receipt && stopFingerprint(receipt.request, receipt.operation, receipt.replacementFingerprint) !== fingerprint) {
    return Promise.reject(new AppError('NATIVE_STOP_CONFLICT', 'This stop request belongs to a different operation', 409));
  }
  if (receipt?.state === 'completed') return Promise.resolve(receipt.runId ? deps.store.getRun(receipt.runId) : undefined);
  const existing = deps.getInterruptionTask();
  if (existing) {
    if (operationKey && existing.commandId === operationKey) {
      if (existing.fingerprint !== fingerprint) return Promise.reject(new AppError('NATIVE_STOP_CONFLICT', 'This stop request belongs to a different operation', 409));
      return existing.task;
    }
    return Promise.reject(new AppError('NATIVE_INTERRUPT_IN_PROGRESS', 'The current turn is stopping; try again shortly', 409));
  }
  if (pendingStopWrite(deps.store, sessionId, stop?.requestId)) {
    return Promise.reject(new AppError('NATIVE_STOP_UNCONFIRMED', 'A confirmed stop is waiting for its Journal end', 409));
  }
  if (receipt && deps.getRecoveryActive()) return Promise.reject(new AppError('NATIVE_RECOVERY_BUSY', 'A recovery action is already running', 409));
  if (!receipt) {
    try { if (stop) assertStopTarget(deps, sessionId, stop, targetRunId); }
    catch (error) { return Promise.reject(error); }
  }
  deps.setInterrupting(true);
  if (receipt) deps.setRecoveryActive(true);
  const targets = stopTargets(deps.store, sessionId, stop, targetRunId);
  // Runs under the session lock.
  const attempt = async (): Promise<Run | undefined> => {
    if (submit || promotedRunId) {
      const status = deps.native.status(sessionId);
      if (status.phase === 'attention' && status.requiredAction) {
        throw new AppError('CLI_INTERACTION_REQUIRED', 'Handle the pending action before sending', 409);
      }
    }
    if (stop) {
      assertStopTarget(deps, sessionId, stop, targetRunId);
      const session = deps.store.getSession(sessionId);
      const terminal = session.terminalId ? deps.store.getTerminal(session.terminalId) : undefined;
      saveStopReceipt(deps.store, sessionId, { request: stop, operation, state: 'pending', createdAt: new Date().toISOString(),
        ...(replacementFingerprint ? { replacementFingerprint } : {}), targets: [...targets],
        ...(terminal ? { terminalId: terminal.id, terminalEpoch: terminal.epoch } : {}) });
    }
    const onConfirmed = stop && ((outcome: NativeInterruptOutcome) => {
      saveStopReceipt(deps.store, sessionId, { ...readStopReceipt(deps.store, sessionId, stop)!, outcome });
    });
    let run: Run | undefined;
    try { run = await performInterrupt(deps, sessionId, submit, targets, promotedRunId, stop, targetRunId, onConfirmed || undefined); }
    catch (error) {
      if (!stop) throw error;
      if (!readStopReceipt(deps.store, sessionId, stop)?.outcome
        && error instanceof AppError && STOP_DEFINITE_REJECTIONS.has(error.code)) {
        deleteStopReceipt(deps.store, sessionId, stop);
        throw error;
      }
      saveStopReceipt(deps.store, sessionId, { ...readStopReceipt(deps.store, sessionId, stop)!, error: {
        ...(error instanceof AppError ? { code: error.code } : {}),
        message: redactSensitiveText(error instanceof Error ? error.message : String(error)).slice(0, 1000),
      } });
      throw new AppError('NATIVE_STOP_UNCONFIRMED', 'The stop has not been confirmed; check the original task status', 409);
    }
    if (stop) saveStopReceipt(deps.store, sessionId, { ...readStopReceipt(deps.store, sessionId, stop)!, state: 'completed', ...(run ? { runId: run.id } : {}) });
    return run;
  };
  // On a backend whose stop is repeatable, a plain stop that already ran and went unconfirmed is tried again when
  // the client retries it, if its turn has not ended and is still the one running; elsewhere a stop whose outcome is
  // unknown is never repeated. A stop carrying a message only rechecks, so the message is never sent twice.
  const pressAgain = receipt?.state === 'pending' && !receipt.outcome && receipt.error !== undefined && !submit
    && receipt.operation === 'stop' && receipt.replacementFingerprint === undefined
    && deps.traits(deps.store.getSession(sessionId).backendId).repeatableStop === true;
  const task = Promise.resolve().then(() => {
    if (receipt) {
      return deps.runtime.withSession(sessionId, () => recoverStop(deps, sessionId, receipt, submit, promotedRunId,
        pressAgain ? () => { deps.adapter.requestInterrupt(sessionId); return attempt(); } : undefined, targetRunId));
    }
    deps.adapter.requestInterrupt(sessionId);
    return deps.runtime.withSession(sessionId, attempt);
  }).finally(() => {
    deps.setInterrupting(false);
    if (receipt) deps.setRecoveryActive(false);
    if (deps.getInterruptionTask()?.task === task) deps.setInterruptionTask(undefined);
    deps.step();
    // Evidence held back while the stop ran (a request the CLI went on with, T7) is read against where the CLI stands now.
    try { deps.observe(sessionId, { type: 'status', status: deps.native.status(sessionId) }); } catch { /* no status to read */ }
  });
  deps.setInterruptionTask({ ...(operationKey ? { commandId: operationKey } : {}), ...(fingerprint ? { fingerprint } : {}), task });
  return task;
}

async function recordConfirmedStop(deps: ActorControlDeps, sessionId: string, turnIds: string[], outcome: NativeInterruptOutcome): Promise<void> {
  const [turnId] = turnIds;
  if (!turnId || outcome.kind === 'input_retracted') return;
  let events = deps.native.turnEndEvents?.(sessionId, turnIds) ?? [];
  // A live event can arrive before the durable end. Only the Journal can satisfy the write.
  const writeEnd = needsStopJournal(outcome)
    || outcome.kind === 'already_ended' && outcome.status !== undefined && outcome.journaled !== true;
  if (writeEnd && !events.some(event => event.data.turnEndStatus !== 'interrupted')) {
    await deps.adapter.endConfirmedTurn(sessionId, turnId, outcome);
    events = deps.native.turnEndEvents?.(sessionId, turnIds) ?? [];
  }
  if (events.length) deps.observe(sessionId, { type: 'events', events });
}

function settleConfirmedStop(deps: ActorControlDeps, targets: Map<string, NativeDeliveryState>, outcome: NativeInterruptOutcome, turnIds: string[]): Run | undefined {
  const runs = [...targets.keys()].map(id => deps.store.getRun(id));
  if (outcome.kind !== 'input_retracted' && turnIds.length) {
    // The Journal end has already been observed. Return its Run without rewriting its result.
    return runs.find(run => !run.native?.intent && run.native?.nativeTurnId && turnIds.includes(run.native.nativeTurnId)
      && (run.state === 'completed' || run.state === 'failed'
        || run.state === 'interrupted' && run.native.delivery === 'cancelled'));
  }
  if (outcome.kind === 'already_ended') return undefined;
  // Without a turn id, a command id or a single unbound input must identify the stopped Run.
  const candidates = runs.filter(run => run.native && !run.native.intent && !run.native.nativeTurnId && !run.native.queueReleasedAt
    && (outcome.kind !== 'input_retracted' || (!run.native.nativeMessageId && (!outcome.commandId || run.commandId === outcome.commandId))));
  if (candidates.length !== 1) return undefined;
  const [run] = candidates;
  if (run.native?.delivery !== 'cancelled') {
    // The driver confirmed this input stopped, even if it normally keeps pending input on Stop.
    settleInterrupted(deps, new Map([[run.id, targets.get(run.id)!]]), {});
  }
  const settled = deps.store.getRun(run.id);
  return settled.native?.delivery === 'cancelled' ? settled : undefined;
}

async function performInterrupt(deps: ActorControlDeps, sessionId: string, submit: (() => Run) | undefined, targets: Map<string, NativeDeliveryState>, promotedRunId?: string, stop?: NativeStopRequest, runId?: string, onConfirmed?: (outcome: NativeInterruptOutcome) => void): Promise<Run | undefined> {
  const session = deps.store.getSession(sessionId);
  if (session.kind !== 'native') throw new AppError('NOT_NATIVE', 'Only native conversations can be interrupted', 409);
  const targetedStop = deps.native.supportsTargetedStop ? await deps.native.supportsTargetedStop(session) : true;
  if ((submit || runId) && !targetedStop) {
    throw new AppError('TARGETED_STOP_UNSUPPORTED', 'This backend cannot atomically stop a specified execution', 409);
  }
  const activeBefore = deps.readStatus(sessionId)?.activeTurn;
  const activeTurnId = activeBefore && (!session.nativeSessionId || activeBefore.nativeSessionId === session.nativeSessionId)
    ? activeBefore.turnId : undefined;
  let accepted: Run | undefined;
  if (submit && !deps.draining()) {
    const replacement = await deps.adapter.replaceTurn({
      session,
      ...(stop ? { expectedStop: stop } : {}),
      isClosed: () => deps.isClosed(),
      isInterrupting: () => deps.getInterrupting(),
      readStatus: (id) => deps.readStatus(id),
      claim: () => {
        if (stop) assertStopTarget(deps, sessionId, stop);
        const run = acceptFollowUp(deps.store, submit, promotedRunId);
        accepted = run;
        if (!run.native || isSlashCommand(run.native) || run.native.delivery !== 'queued' || run.state !== 'queued') return undefined;
        return { run, initial: run.native, isSlash: isSlashCommand(run.native) };
      },
      arm: (claimed) => deps.armDelivery(claimed.run, claimed.initial),
      open: (claimed, armed) => deps.openDelivery(claimed.run, armed),
      recover: (claimed, error) => deps.recoverDelivery(claimed.run.id, claimed.initial, { now: true, ...(stop ? { expectedStop: stop } : {}) }, error),
      observe: (observedSessionId, result) => deps.observeSnapshot(observedSessionId, result),
    });
    if (replacement.status === 'delivered') {
      const after = deps.store.getRun(replacement.run.id);
      if (after.native?.delivery === 'failed') return after;
      if (after.native?.delivery !== 'queued') {
        const oldTurn = stop?.turnId ?? activeTurnId;
        const activeAfter = deps.readStatus(sessionId)?.activeTurn;
        const confirmedReplacement = after.native?.delivery === 'observed' && Boolean(after.native.nativeMessageId)
          && (!oldTurn || (Boolean(after.native.nativeTurnId) && after.native.nativeTurnId !== oldTurn && activeAfter?.turnId !== oldTurn));
        if (!confirmedReplacement) {
          throw new AppError('NATIVE_STOP_UNCONFIRMED', 'The replacement send did not confirm that the previous turn stopped', 409);
        }
        await deps.adapter.endInterruptedTurns(sessionId, targets, stop, activeTurnId);
        settleInterrupted(deps, targets, deps.traits(session.backendId));
        return after;
      }
      deps.nextAttempt.delete(after.id);
    } else if (accepted) {
      deps.nextAttempt.delete(accepted.id);
    }
  }
  if (stop) assertStopTarget(deps, sessionId, stop, runId);
  const foreground = [...targets.keys()].map(id => deps.store.getRun(id)).filter(run => !run.native?.intent);
  const fallbackTurnId = stop?.turnId ?? activeTurnId ?? (foreground.length === 1 ? foreground[0].native?.nativeTurnId : undefined);
  const stopEvidence = (outcome: NativeInterruptOutcome): NativeInterruptOutcome => {
    if (outcome.kind === 'input_retracted') return outcome;
    const turnId = outcome.turnId ?? fallbackTurnId;
    const identified = turnId ? { ...outcome, turnId } : outcome;
    if (identified.kind !== 'already_ended') return identified;
    return {
      ...identified,
      ...(identified.error ? { error: redactSensitiveText(identified.error).slice(0, 1000) } : {}),
      // A natural result reported by a driver may still need its Journal end.
      ...(turnId && identified.status && identified.journaled === undefined ? { journaled: false } : {}),
    };
  };
  const outcome = await deps.adapter.stopTurn(session, {
    clearPrompt: Boolean(submit), hasTargets: targets.size > 0,
    ...(onConfirmed ? { onConfirmed: (confirmed: NativeInterruptOutcome) => onConfirmed(stopEvidence(confirmed)) } : {}),
    ...(stop && targetedStop ? { expectedStop: stop } : {}),
    ...(runId ? { checkTarget: (status, allowEnded) => assertRunStopTarget(deps.store, sessionId, runId, status, allowEnded) } : {}),
  });
  let interrupted: Run | undefined;
  if (outcome) {
    const confirmed = stopEvidence(outcome);
    onConfirmed?.(confirmed);
    const turnIds = confirmed.turnId ? [confirmed.turnId] : [];
    await recordConfirmedStop(deps, sessionId, turnIds, confirmed);
    interrupted = settleConfirmedStop(deps, targets, confirmed, turnIds);
  } else {
    await deps.adapter.endInterruptedTurns(sessionId, targets, stop, activeTurnId);
    interrupted = settleInterrupted(deps, targets, deps.traits(session.backendId));
  }
  if (submit) return accepted ? deps.store.getRun(accepted.id) : acceptFollowUp(deps.store, submit, promotedRunId);
  return interrupted;
}

function acceptFollowUp(store: Store, submit: () => Run, promotedRunId?: string): Run {
  const accepted = submit();
  if (accepted.native?.delivery === 'queued' && accepted.state === 'queued') {
    return store.transitionNativeRun(accepted.id, ['queued'], {
      stage: 'interrupt_followup',
      ...(accepted.id === promotedRunId ? { timings: { ...accepted.native.timings, promotedAt: accepted.native.timings?.promotedAt ?? now() } } : {}),
    }) ?? accepted;
  }
  return accepted;
}

function settleInterrupted(deps: ActorControlDeps, targets: Map<string, NativeDeliveryState>, traits: NativeBackendTraits): Run | undefined {
  let interrupted: Run | undefined;
  for (const [runId, initialDelivery] of targets) {
    const run = deps.store.getRun(runId);
    const delivery = run.native?.delivery;
    if (!delivery || ['completed', 'failed', 'cancelled'].includes(run.state)) continue;
    if (traits.stopKeepsPendingInput && run.native?.intent !== 'steer'
      && (delivery === 'dispatching' || delivery === 'input_sent'
        || delivery === 'uncertain' && !run.native?.nativeMessageId
        || delivery === 'observed' && !run.native?.nativeTurnId)) continue;
    // A hook can decline its pending input while native stop is in flight. It is already the next turn.
    if (delivery === 'queued' && run.native?.stage === 'steer_fallback') continue;
    const preparing = initialDelivery === 'preparing';
    if (preparing && run.native?.intent === 'steer') { deps.requeueSteer(run.id); continue; }
    const allowed: NativeDeliveryState[] = preparing ? ['queued', 'preparing'] : [delivery];
    if (!preparing && run.native?.intent === 'steer' && !run.native.nativeMessageId) {
      deps.store.transitionNativeRun(run.id, allowed, {
        delivery: 'uncertain', stage: 'steer_stopped',
        queueReleasedAt: run.native.queueReleasedAt ?? new Date().toISOString(),
        timings: { ...run.native.timings, interruptedAt: now() },
      }, { state: 'interrupted', ...(run.error ? { error: run.error, errorRef: run.errorRef } : runFailure('RUN_STEER_UNCONFIRMED')) });
      continue;
    }
    const changed = deps.store.transitionNativeRun(run.id, allowed, {
      delivery: 'cancelled',
      stage: preparing ? 'cancelled' : 'interrupted',
      timings: { ...run.native?.timings, ...(preparing ? {} : { interruptedAt: now() }) },
    }, preparing
      ? { state: 'cancelled', error: undefined }
      : { state: 'interrupted', error: undefined });
    if (changed) deps.pendingSteerOutcomes.delete(runId);
    if (changed && !preparing) interrupted = changed;
  }
  return interrupted;
}
