import type { NativeDeliveryState, NativeStatus, NativeStopRequest, NativeWorkbenchEvent, Run } from '../../../../packages/contracts/src/index.js';
import { SERVER_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import type { Store } from '../store.js';
import type { NativeBackendTraits, NativeInterruptOutcome } from '../backends/types.js';
import { AppError, runFailure, sessionInTerminal } from '../errors.js';
import { redactSensitiveText } from '../settings/config-documents.js';
import { assertStopBinding, needsStopJournal, saveStopReceipt, type StopReceipt } from './stop-receipt.js';
import { isSlashCommand, matchingTerminal, outcomeRevision, turnChain, turnKey, turnOutcomeScope } from './actor-observations.js';
import type { ActorControlDeps } from './actor-interrupt.js';
import type { RunEvent } from '../store/run-machine.js';
import { agree, executionOfLifecycle, lifecycleOf } from '../store/run-lifecycle.js';
import {
  endedBeforeStop, failedDeliveryRun, observedRun, queueReleasedRun, releasedFromQueue, runningStateRun, steerRun, unconfirmedLifecycle, unconfirmedRun,
} from '../store/runs.js';

const ingressKind = (run: Run | undefined): string | undefined => run && lifecycleOf(run)?.ingress.kind;

/** Written and still the target of a stop: on its way in, or received with its turn (a steer's target turn) still running. */
function stoppableTarget(run: Run): boolean {
  const life = lifecycleOf(run);
  if (!life || releasedFromQueue(life)) return false;
  if (life.ingress.kind === 'fenced') return true;
  if (life.ingress.kind !== 'delivered') return false;
  return life.role === 'message' ? executionOfLifecycle(life)?.kind === 'running' : Boolean(life.target.open);
}

/** A message written and not unresolved: on its way in or received. What the older fields call a delivered foreground input. */
function foregroundInput(run: Run): boolean {
  const life = lifecycleOf(run);
  return life?.role === 'message' && (life.ingress.kind === 'fenced' || life.ingress.kind === 'delivered' && executionOfLifecycle(life)?.kind !== 'unresolved');
}

/** Settled by the stop itself: withdrawn before it went, let go on the stop's confirmation, or its turn stopped. */
function stopSettled(run: Run): boolean {
  const life = lifecycleOf(run);
  if (!life) return false;
  const { ingress } = life;
  if (ingress.kind === 'aborted') return ingress.cause === 'withdrawn' || ingress.cause === 'replaced_by_steer';
  if (ingress.kind === 'unconfirmed_released') return ingress.proof === 'stop_confirmed';
  const execution = executionOfLifecycle(life);
  return execution?.kind === 'settled' && execution.by === 'user_stop';
}

/** A turn the provider itself ended: its record of a completed, failed or cancelled turn. */
function providerSettled(run: Run): boolean {
  const life = lifecycleOf(run);
  const execution = life && executionOfLifecycle(life);
  return execution?.kind === 'settled' && execution.finality === 'authoritative' && execution.by === 'provider';
}

/** A message whose end is recorded under it, short of a withdrawal or an acknowledgement. */
function turnEnded(run: Run): boolean {
  const life = lifecycleOf(run);
  if (life?.role !== 'message') return false;
  if (life.ingress.kind === 'aborted') return life.ingress.cause === 'not_sent' || life.ingress.cause === 'rejected';
  const execution = executionOfLifecycle(life);
  return execution?.kind === 'settled' && execution.by !== 'user_ack' && !(execution.finality === 'inferred' && (execution.by === 'released' || execution.by === 'dropped'));
}

export const now = () => Date.now();

export function assertStopTarget(deps: ActorControlDeps, sessionId: string, stop: NativeStopRequest, runId?: string): void {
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

export function assertRunStopTarget(store: Store, sessionId: string, runId: string, status: NativeStatus, allowEnded = false): void {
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
  if (agree('native/actor-interrupt-execution.assertRunStopTarget.changed',
    Boolean(native.queueReleasedAt || native.delivery === 'queued' || native.delivery === 'preparing' || (run.state !== 'running' && run.state !== 'queued')),
    !stoppableTarget(run))) {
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
  const foreground = store.listActiveRuns(sessionId).filter(other => agree('native/actor-interrupt-execution.assertRunStopTarget.foreground',
    !other.native?.intent && (other.native?.delivery === 'dispatching' || other.native?.delivery === 'input_sent' || other.native?.delivery === 'observed'),
    foregroundInput(other)));
  if (foregroundActive && terminalAvailable && terminal.epoch === native.terminalEpoch
    && observedRun(run, 'native/actor-interrupt-execution.assertRunStopTarget.observed') && native.nativeTurnId
    && foreground.length === 1 && foreground[0]?.id === runId) return;
  throw new AppError('NATIVE_STOP_UNCONFIRMED', 'The running task could not be identified; check the original task status', 409);
}

export function runStopChanged(): AppError {
  return new AppError('NATIVE_STOP_TARGET_CHANGED', 'The original task changed; no stop was sent', 409);
}

export function runStopUnconfirmed(): AppError {
  return new AppError('NATIVE_STOP_UNCONFIRMED', 'The running task could not be identified; check the original task status', 409);
}

/** The dispatcher can stop an unidentified foreground only while the original runtime still owns it. */
export function ownedStopTarget(deps: ActorControlDeps, sessionId: string, stop: NativeStopRequest, runId?: string, confirmedBeforeSoftStop = false): boolean {
  if (!deps.native.terminateRuntime) return false;
  const stoppedTerminal = stop.terminalId ? deps.store.findTerminal(stop.terminalId) : undefined;
  // Terminal exit revokes the lease. Its id must still match, but the newly published epoch is
  // not a new owner. An App Server can remain running after its TUI exits.
  assertStopBinding(deps.store, sessionId, stoppedTerminal?.state === 'exited' ? { ...stop, terminalEpoch: undefined } : stop);
  const targets = stopTargets(deps.store, sessionId, stop, runId);
  const foreground = [...targets.keys()].map(id => deps.store.getRun(id)).filter(run => !steerRun(run, 'native/actor-interrupt-execution.ownedStopTarget.foreground'));
  if (foreground.length !== 1 || !foreground[0].native || isSlashCommand(foreground[0].native)) return false;
  const [run] = foreground;
  if (run.native?.timings?.dispatchAt === undefined && !run.native?.nativeMessageId) return false;
  const session = deps.store.getSession(sessionId);
  const terminal = matchingTerminal(deps.store, run);
  if (session.terminalId && (!terminal || terminal.state !== 'exited' && terminal.epoch !== run.native?.terminalEpoch)) return false;
  if (!terminal && (!run.native?.nativeSessionId || run.native.nativeSessionId !== session.nativeSessionId)) return false;
  const soleForeground = [...stopTargets(deps.store, sessionId).keys()]
    .filter(id => !steerRun(deps.store.getRun(id), 'native/actor-interrupt-execution.ownedStopTarget.sole')).length === 1;
  const status = deps.native.status(sessionId);
  if (confirmedBeforeSoftStop && soleForeground && (status.phase === 'offline'
    || status.connection && status.connection.state !== 'connected' || !status.activeTurn && !status.activeTurnId)) return true;
  if (status.activeTurn) return status.activeTurn.nativeSessionId === stop.nativeSessionId
    && (status.activeTurn.ownerRunId ? status.activeTurn.ownerRunId === run.id : turnChain(run).includes(status.activeTurn.turnId));
  return status.activeTurnId ? status.activeTurnId === run.id || turnChain(run).includes(status.activeTurnId)
    : soleForeground;
}

export function assertOrOwnStopTarget(deps: ActorControlDeps, sessionId: string, stop: NativeStopRequest, runId?: string): void {
  try { assertStopTarget(deps, sessionId, stop, runId); }
  catch (error) { if (!ownedStopTarget(deps, sessionId, stop, runId)) throw error; }
}

export function stopTargets(store: Store, sessionId: string, stop?: NativeStopRequest, runId?: string): Map<string, NativeDeliveryState> {
  return new Map(store.listActiveRuns(sessionId).filter(run => {
    if (runId && runId !== run.id) return false;
    const native = run.native;
    if (!native || agree('native/actor-interrupt-execution.stopTargets.queued', native.delivery === 'queued', ingressKind(run) === 'queued')) return false;
    if (!stop) return true;
    const preparing = agree('native/actor-interrupt-execution.stopTargets.preparing', native.delivery === 'preparing', ingressKind(run) === 'preparing')
      && !native.nativeSessionId && !stop.turnId;
    if (!preparing && (native.nativeSessionId ?? '') !== stop.nativeSessionId) return false;
    if (runId !== undefined) return true;
    if (stop.terminalId !== undefined && native.terminalId !== undefined && native.terminalId !== stop.terminalId) return false;
    if (stop.turnId === undefined) return true;
    if (turnChain(run).includes(stop.turnId)) return true;
    // A fallback gets a new provider turn. A replay of the old stop cannot infer that it stopped
    // the new send while the fallback is still waiting for its turn identity.
    if (!steerRun(run, 'native/actor-interrupt-execution.stopTargets.steer') && native.timings?.fallbackAt !== undefined) return false;
    const life = lifecycleOf(run);
    if (!native.nativeTurnId && agree('native/actor-interrupt-execution.stopTargets.unbound',
      native.delivery === 'dispatching' || native.delivery === 'input_sent' || native.delivery === 'uncertain',
      life?.ingress.kind === 'fenced' || Boolean(life && unconfirmedLifecycle(life)))) {
      return !(unconfirmedRun(run, 'native/actor-interrupt-execution.stopTargets.unconfirmed') && isSlashCommand(native));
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
    return deps.store.findRunsByNativeTurn(sessionId, nativeId, turnId).some(run => agree('native/actor-interrupt-execution.stopEnded.provider',
      run.native?.stage === 'provider_cancelled' && run.native.delivery === 'cancelled' && run.state === 'interrupted'
        || run.native?.stage === 'provider_failed' && run.state === 'failed'
        || run.native?.stage === 'completed' && run.state === 'completed',
      providerSettled(run)));
  });
}

export async function recoverStop(deps: ActorControlDeps, sessionId: string, receipt: StopReceipt, submit?: () => Run, promotedRunId?: string, unended?: () => Promise<Run | undefined>, runId?: string): Promise<Run | undefined> {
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
  if (turnIds.length) {
    const originalTargets = new Set(receipt.targets?.map(([id]) => id));
    for (const id of targets.keys()) {
      // An unbound input can be inferred only from the Runs present when the Stop was accepted.
      if (!originalTargets.has(id) && !turnChain(deps.store.getRun(id)).some(turnId => turnIds.includes(turnId))) targets.delete(id);
    }
  }
  const original = (receipt.targets ?? []).map(([id]) => deps.store.getRun(id))
    .find(run => !queueReleasedRun(run, 'native/actor-interrupt-execution.recoverStop.original') && run.native?.nativeSessionId === receipt.request.nativeSessionId
      && (runId ? run.id === runId : turnIds.some(turnId => turnChain(run).includes(turnId))
        || receipt.outcome?.kind === 'input_retracted' && run.commandId === receipt.outcome.commandId))
    ?? turnIds.flatMap(turnId => stopRuns(deps.store, sessionId, receipt.request.nativeSessionId, turnId))
      .find(run => !steerRun(run, 'native/actor-interrupt-execution.recoverStop.steer') && !queueReleasedRun(run, 'native/actor-interrupt-execution.recoverStop.released'));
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
    saveStopReceipt(deps.store, sessionId, { ...receipt, state: 'completed',
      result: completedResult(receipt.outcome, outcome ? 'already_ended' : 'stopped'), ...(run ? { runId: run.id } : {}) });
    return run;
  });
}

export function completedResult(outcome?: NativeInterruptOutcome, fallback: 'stopped' | 'already_ended' = 'stopped'): 'input_retracted' | 'already_ended' | 'stopped' {
  return outcome?.kind === 'input_retracted' || outcome?.kind === 'already_ended' ? outcome.kind : fallback;
}

export function pendingFencedSteer(store: Store, sessionId: string, stop?: NativeStopRequest): boolean {
  return store.listActiveRuns(sessionId).some(run => {
    const native = run.native;
    const life = lifecycleOf(run);
    return native && agree('native/actor-interrupt-execution.pendingFencedSteer.proof', native.intent === 'steer' && Boolean(native.inputReleaseProofRequired),
      life?.role === 'steer' && life.releaseProofRequired === true) && !native.nativeMessageId && (!stop || native.nativeSessionId === stop.nativeSessionId
        && Boolean(stop.turnId && (native.nativeTurnId === stop.turnId || native.previousTurnIds?.includes(stop.turnId))));
  });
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
    return runs.find(run => run.native?.nativeTurnId && turnIds.includes(run.native.nativeTurnId)
      && agree('native/actor-interrupt-execution.settleConfirmedStop.ended', !run.native.intent && (run.state === 'completed' || run.state === 'failed'
        || run.state === 'interrupted' && run.native.delivery === 'cancelled'), turnEnded(run)));
  }
  if (outcome.kind === 'already_ended') return undefined;
  // Without a turn id, a command id or a single unbound input must identify the stopped Run.
  const candidates = runs.filter(run => run.native && !steerRun(run, 'native/actor-interrupt-execution.settleConfirmedStop.steer') && !run.native.nativeTurnId
    && !queueReleasedRun(run, 'native/actor-interrupt-execution.settleConfirmedStop.released')
    && (outcome.kind !== 'input_retracted' || (!run.native.nativeMessageId && (!outcome.commandId || run.commandId === outcome.commandId))));
  if (candidates.length !== 1) return undefined;
  const [run] = candidates;
  if (!agree('native/actor-interrupt-execution.settleConfirmedStop.before', run.native?.delivery === 'cancelled', stopSettled(run))) {
    // The driver confirmed this input stopped, even if it normally keeps pending input on Stop.
    settleInterrupted(deps, new Map([[run.id, targets.get(run.id)!]]), {});
  }
  const settled = deps.store.getRun(run.id);
  return agree('native/actor-interrupt-execution.settleConfirmedStop.after', settled.native?.delivery === 'cancelled', stopSettled(settled)) ? settled : undefined;
}

/** The receipt holds driver evidence even if the Journal cannot currently record it. */
function settleBeforeJournalRecovery(deps: ActorControlDeps, targets: Map<string, NativeDeliveryState>, outcome: NativeInterruptOutcome): void {
  if (!outcome.turnId || outcome.kind === 'input_retracted') return;
  for (const id of targets.keys()) {
    const run = deps.store.getRun(id);
    if (!run.native || steerRun(run, 'native/actor-interrupt-execution.settleBeforeJournalRecovery.steer') || run.native.nativeTurnId !== outcome.turnId
      || !runningStateRun(run, 'native/actor-interrupt-execution.settleBeforeJournalRecovery.running')) continue;
    if (outcome.kind === 'already_ended' && outcome.status === 'completed') {
      deps.store.applyRunEvent(id, { type: 'ended', outcome: 'completed', at: now() }, { stage: 'completed' }, { state: 'completed' });
    } else if (outcome.kind === 'already_ended' && outcome.status === 'failed') {
      deps.store.applyRunEvent(id, { type: 'ended', outcome: 'failed', at: now(), ...(outcome.error ? { error: outcome.error } : {}) }, { delivery: 'failed', stage: 'provider_failed' }, { state: 'failed', error: outcome.error });
    } else if (outcome.kind === 'interrupted' || outcome.status === 'cancelled') {
      settleInterrupted(deps, new Map([[id, targets.get(id)!]]), {});
    }
  }
}

export function withinStopStage<T>(work: Promise<T>, budgetMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([work, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(runStopUnconfirmed()), budgetMs);
  })]).finally(() => clearTimeout(timer));
}

export async function performInterrupt(deps: ActorControlDeps, sessionId: string, submit: (() => Run) | undefined, targets: Map<string, NativeDeliveryState>, promotedRunId?: string, stop?: NativeStopRequest, runId?: string, onConfirmed?: (outcome: NativeInterruptOutcome) => void, requireRunEvidence = false, onAttempt?: () => void): Promise<Run | undefined> {
  const session = deps.store.getSession(sessionId);
  if (session.kind !== 'native') throw new AppError('NOT_NATIVE', 'Only native conversations can be interrupted', 409);
  const plainStreamedStop = Boolean(deps.native.terminateRuntime && requireRunEvidence && !submit && stop);
  const targetCapability = deps.native.supportsTargetedStop?.(session);
  const targetedStop = targetCapability === undefined ? true : plainStreamedStop
    ? await withinStopStage(targetCapability, SERVER_BUDGET.nativeStopTargetCheckMs).catch(() => false)
    : await targetCapability;
  if ((submit || runId && !deps.native.terminateRuntime) && !targetedStop) {
    throw new AppError('TARGETED_STOP_UNSUPPORTED', 'This backend cannot atomically stop a specified execution', 409);
  }
  const activeBefore = deps.readStatus(sessionId)?.activeTurn;
  const activeTurnId = activeBefore && (!session.nativeSessionId || activeBefore.nativeSessionId === session.nativeSessionId)
    ? activeBefore.turnId : undefined;
  let accepted: Run | undefined;
  // A driver can still consume a fenced input after its target ends.
  const pendingSteer = () => pendingFencedSteer(deps.store, sessionId);
  const waitForSteer = pendingSteer();
  if (submit && waitForSteer) accepted = acceptFollowUp(deps.store, submit, promotedRunId);
  if (submit && !waitForSteer && !deps.draining()) {
    const replacement = await deps.adapter.replaceTurn({
      session,
      ...(stop ? { expectedStop: stop } : {}),
      isClosed: () => deps.isClosed(),
      isInterrupting: () => deps.getInterrupting(),
      readStatus: (id) => deps.readStatus(id),
      claim: () => {
        if (stop) assertStopTarget(deps, sessionId, stop);
        if (pendingSteer()) {
          accepted = acceptFollowUp(deps.store, submit, promotedRunId);
          return undefined;
        }
        onAttempt?.();
        const run = acceptFollowUp(deps.store, submit, promotedRunId);
        accepted = run;
        if (!run.native || isSlashCommand(run.native) || !agree('native/actor-interrupt-execution.replaceTurn.claimQueued',
          run.native.delivery === 'queued' && run.state === 'queued', ingressKind(run) === 'queued')) return undefined;
        return { run, initial: run.native, isSlash: isSlashCommand(run.native) };
      },
      arm: (claimed) => deps.armDelivery(claimed.run, claimed.initial),
      open: (claimed, armed) => deps.openDelivery(claimed.run, armed),
      recover: (claimed, error) => deps.recoverDelivery(claimed.run.id, claimed.initial, { now: true, ...(stop ? { expectedStop: stop } : {}) }, error),
      observe: (observedSessionId, result) => deps.observeSnapshot(observedSessionId, result),
    });
    if (replacement.status === 'delivered') {
      const after = deps.store.getRun(replacement.run.id);
      if (failedDeliveryRun(after, 'native/actor-interrupt-execution.replaceTurn.failed')) return after;
      if (!agree('native/actor-interrupt-execution.replaceTurn.queued', after.native?.delivery === 'queued', ingressKind(after) === 'queued')) {
        const oldTurn = stop?.turnId ?? activeTurnId;
        const activeAfter = deps.readStatus(sessionId)?.activeTurn;
        const confirmedReplacement = observedRun(after, 'native/actor-interrupt-execution.replaceTurn.observed') && Boolean(after.native?.nativeMessageId)
          && (!oldTurn || (Boolean(after.native?.nativeTurnId) && after.native?.nativeTurnId !== oldTurn && activeAfter?.turnId !== oldTurn));
        if (!confirmedReplacement) {
          throw new AppError('NATIVE_STOP_UNCONFIRMED', 'The replacement send did not confirm that the previous turn stopped', 409);
        }
        if (requireRunEvidence && oldTurn) onConfirmed?.({ kind: 'interrupted', turnId: oldTurn });
        await deps.adapter.endInterruptedTurns(sessionId, targets, stop, activeTurnId);
        settleInterrupted(deps, targets, deps.traits(session.backendId));
        return after;
      }
      deps.nextAttempt.delete(after.id);
    } else if (accepted) {
      deps.nextAttempt.delete(accepted.id);
    }
  }
  if (stop) assertOrOwnStopTarget(deps, sessionId, stop, runId);
  const foreground = [...targets.keys()].map(id => deps.store.getRun(id)).filter(run => !steerRun(run, 'native/actor-interrupt-execution.performInterrupt.foreground'));
  const fallbackTurnId = stop?.turnId ?? activeTurnId ?? (foreground.length === 1 ? foreground[0].native?.nativeTurnId : undefined);
  const terminal = session.terminalId ? deps.store.findTerminal(session.terminalId) : undefined;
  const target = stop ?? { requestId: '', nativeSessionId: session.nativeSessionId ?? '', turnId: fallbackTurnId,
    ...(terminal ? { terminalId: terminal.id, terminalEpoch: terminal.epoch } : {}) };
  const mayRelease = foreground.length === 1 && ownedStopTarget(deps, sessionId, target, runId);
  const stopEvidence = (outcome: NativeInterruptOutcome): NativeInterruptOutcome => {
    if (requireRunEvidence && outcome.kind !== 'input_retracted'
      && outcome.turnId && fallbackTurnId && outcome.turnId !== fallbackTurnId) throw runStopChanged();
    if (requireRunEvidence && outcome.kind === 'input_retracted' && outcome.commandId
      && foreground.length && !foreground.some(run => run.commandId === outcome.commandId)) throw runStopChanged();
    if (outcome.kind === 'already_ended' && foreground.length && (!outcome.turnId && !fallbackTurnId
      || requireRunEvidence && !outcome.status && !outcome.journaled)) throw runStopUnconfirmed();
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
  const controller = new AbortController();
  const runtimeStartedAt = now();
  const runtimeElapsed = () => deps.clock?.elapsedSince(runtimeStartedAt) ?? now() - runtimeStartedAt;
  let stopAccepted = false;
  const bounded = mayRelease || plainStreamedStop;
  const saveJournal = (write: Promise<void>) => bounded && !submit ? withinStopStage(write, SERVER_BUDGET.nativeStopJournalMs) : write;
  const currentEnd = () => fallbackTurnId && deps.native.turnEndEvents?.(sessionId, [fallbackTurnId]).find(event =>
    ['run_completed', 'run_failed', 'run_cancelled'].includes(event.type) && event.nativeTurnId === fallbackTurnId
    && turnOutcomeScope(deps.store, sessionId, event)?.nativeSessionId === target.nativeSessionId);
  const release = async (): Promise<Run | undefined> => {
    const [original] = foreground;
    const current = deps.store.getRun(original.id);
    if (agree('native/actor-interrupt-execution.release.ended',
      ['failed', 'completed', 'cancelled'].includes(current.state) || current.native?.stage === 'provider_cancelled', endedBeforeStop(current, true))) {
      onConfirmed?.({ kind: 'already_ended', turnId: current.native?.nativeTurnId, journaled: true });
      return current;
    }
    const end = currentEnd();
    if (end) {
      deps.observe(sessionId, { type: 'events', events: [end] });
      onConfirmed?.({ kind: 'already_ended', turnId: fallbackTurnId, journaled: true });
      return deps.store.getRun(original.id);
    }
    if (!ownedStopTarget(deps, sessionId, target, runId, true)) throw runStopChanged();
    const status = deps.native.status(sessionId);
    const session = deps.store.getSession(sessionId);
    const idle = status.phase === 'idle' && !status.activeTurn && !status.activeTurnId;
    const exited = terminal && deps.store.findTerminal(terminal.id)?.state === 'exited' && !session.nativeRuntime;
    if (idle || exited) {
      const settled = settleInterrupted(deps, targets, {});
      await saveJournal(deps.adapter.endInterruptedTurns(sessionId, targets, stop, fallbackTurnId))
        .then(() => onConfirmed?.({ kind: 'interrupted', turnId: fallbackTurnId, journaled: true }), () => undefined);
      return settled;
    }
    const method = session.terminalHold ? 'released_to_terminal' : 'forced';
    const detail = method === 'forced'
      ? 'The CLI did not confirm the stop. Riffet ended its process, including its background tasks and subagents.'
      : 'The conversation is open in your terminal. Riffet stopped tracking this run. Stop the CLI from that terminal.';
    if (method === 'forced') {
      // An already injected steer belongs to the retiring CLI even if the request named
      // only its parent. A queued fallback belongs to the next runtime.
      for (const [id, delivery] of stopTargets(deps.store, sessionId)) {
        const input = deps.store.getRun(id);
        if (steerRun(input, 'native/actor-interrupt-execution.release.steer') && input.native?.nativeSessionId === session.nativeSessionId) targets.set(id, delivery);
      }
      await withinStopStage(deps.native.terminateRuntime!(session),
        Math.max(0, Math.min(SERVER_BUDGET.nativeStopShutdownMs, SERVER_BUDGET.nativeStopRuntimeMs - runtimeElapsed())));
    }
    const settled = deps.store.transaction(() => {
      const settled = settleInterrupted(deps, targets, {}, { message: detail, code: method === 'forced' ? 'NATIVE_STOP_FORCED' : 'SESSION_IN_TERMINAL' });
      if (method === 'forced') deps.store.updateSession(sessionId, { terminalId: undefined, nativeRuntime: undefined, state: 'idle' });
      return settled;
    });
    if (method === 'forced') await saveJournal(deps.adapter.endInterruptedTurns(sessionId, targets, stop, fallbackTurnId, detail)).catch(() => undefined);
    return settled;
  };
  onAttempt?.();
  const softStop = () => deps.adapter.stopTurn(session, {
    clearPrompt: Boolean(submit) && !pendingSteer(), hasTargets: targets.size > 0,
    ...(bounded ? { signal: controller.signal } : {}),
    ...(bounded ? { onAccepted: (accepted: { nativeSessionId: string; turnId: string }) => {
      if (!controller.signal.aborted && runtimeElapsed() <= SERVER_BUDGET.nativeSoftStopMs && accepted.nativeSessionId === target.nativeSessionId
        && accepted.turnId === fallbackTurnId) stopAccepted = true;
    } } : {}),
    ...(onConfirmed ? { onConfirmed: (confirmed: NativeInterruptOutcome) => {
      if (!controller.signal.aborted) onConfirmed(stopEvidence(confirmed));
    } } : {}),
    ...(stop && targetedStop ? { expectedStop: stop } : {}),
    ...(runId ? { checkTarget: (status, allowEnded) => assertRunStopTarget(deps.store, sessionId, runId, status, allowEnded) } : {}),
  });
  const knownEnded = () => foreground.some(run => {
    const current = deps.store.getRun(run.id);
    return agree('native/actor-interrupt-execution.knownEnded', ['completed', 'failed', 'cancelled'].includes(current.state), endedBeforeStop(current, false));
  });
  const idleOrExited = () => {
    const status = deps.native.status(sessionId);
    return status.phase === 'idle' && !status.activeTurn && !status.activeTurnId
      || terminal && deps.store.findTerminal(terminal.id)?.state === 'exited' && !session.nativeRuntime;
  };
  const confirmSoftStop = async (): Promise<NativeInterruptOutcome | void> => {
    let outcome: NativeInterruptOutcome | void;
    for (;;) {
      try { outcome = await softStop(); break; }
      catch (error) {
        const retryable = error instanceof AppError && (error.code === 'CLI_BUSY'
          || (error.details as { stopNotWritten?: boolean } | undefined)?.stopNotWritten === true);
        if (!bounded || stopAccepted || !retryable || controller.signal.aborted) throw error;
        if (knownEnded() || currentEnd() || idleOrExited()) return;
        if (!ownedStopTarget(deps, sessionId, target, runId)) throw error;
        await new Promise(resolve => setTimeout(resolve, SERVER_BUDGET.backgroundBusyRetryMs));
      }
    }
    if (outcome) return outcome;
    // Some transports acknowledge the command separately from the end of the turn.
    while (!controller.signal.aborted && !knownEnded() && !currentEnd() && !idleOrExited()) {
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    controller.signal.throwIfAborted();
  };
  const finishRelease = async () => {
    const interrupted = await release();
    return submit ? acceptFollowUp(deps.store, submit, promotedRunId) : interrupted;
  };
  if (mayRelease && (knownEnded() || currentEnd() || session.terminalHold || idleOrExited())) return await finishRelease();
  let outcome: NativeInterruptOutcome | void;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    outcome = !bounded ? await softStop() : await Promise.race([confirmSoftStop(), new Promise<never>((_, reject) => {
      const startedAt = now();
      const check = () => {
        const elapsed = deps.clock?.elapsedSince(startedAt) ?? now() - startedAt;
        const remaining = (stopAccepted ? SERVER_BUDGET.nativeSoftStopAcceptedMs : SERVER_BUDGET.nativeSoftStopMs) - elapsed;
        if (remaining <= 0) reject(runStopUnconfirmed());
        else timeout = setTimeout(check, remaining);
      };
      timeout = setTimeout(check, SERVER_BUDGET.nativeSoftStopMs);
    })]);
    if (outcome) outcome = stopEvidence(outcome);
  } catch (error) {
    controller.abort();
    if (!mayRelease) throw error;
    return await finishRelease();
  } finally { clearTimeout(timeout); }
  let interrupted: Run | undefined;
  if (outcome) {
    const confirmed = outcome;
    onConfirmed?.(confirmed);
    const turnIds = confirmed.turnId ? [confirmed.turnId] : [];
    try { await saveJournal(recordConfirmedStop(deps, sessionId, turnIds, confirmed)); }
    catch (error) {
      if (bounded && !submit) settleBeforeJournalRecovery(deps, targets, confirmed);
      throw error;
    }
    interrupted = settleConfirmedStop(deps, targets, confirmed, turnIds);
  } else {
    if (requireRunEvidence && fallbackTurnId) {
      const old = foreground.find(run => run.native?.nativeTurnId === fallbackTurnId);
      const settled = old && deps.store.getRun(old.id);
      if (settled?.state === 'completed' || settled?.state === 'failed') {
        onConfirmed?.({ kind: 'already_ended', turnId: fallbackTurnId, status: settled.state });
      } else {
        // Protocol drivers such as Codex return only after the named interrupt resolves.
        onConfirmed?.({ kind: 'interrupted', turnId: fallbackTurnId });
      }
    }
    await saveJournal(deps.adapter.endInterruptedTurns(sessionId, targets, stop, activeTurnId));
    interrupted = settleInterrupted(deps, targets, deps.traits(session.backendId));
  }
  if (submit) return accepted ? deps.store.getRun(accepted.id) : acceptFollowUp(deps.store, submit, promotedRunId);
  return interrupted;
}

function acceptFollowUp(store: Store, submit: () => Run, promotedRunId?: string): Run {
  const accepted = submit();
  if (agree('native/actor-interrupt-execution.acceptFollowUp.queued', accepted.native?.delivery === 'queued' && accepted.state === 'queued', ingressKind(accepted) === 'queued')) {
    return store.applyRunEvent(accepted.id, { type: 'follows_stop' }, {
      stage: 'interrupt_followup',
      ...(accepted.id === promotedRunId ? { timings: { ...accepted.native?.timings, promotedAt: accepted.native?.timings?.promotedAt ?? now() } } : {}),
    }) ?? accepted;
  }
  return accepted;
}

function settleInterrupted(deps: ActorControlDeps, targets: Map<string, NativeDeliveryState>, traits: NativeBackendTraits, detail?: { message: string; code: string }): Run | undefined {
  let interrupted: Run | undefined;
  for (const [runId, initialDelivery] of targets) {
    const run = deps.store.getRun(runId);
    const delivery = run.native?.delivery;
    // A received steer whose target turn already closed has nothing left to stop (the machine refuses `target_stopped`).
    if (!delivery || agree('native/actor-interrupt-execution.settleInterrupted.ended', ['completed', 'failed', 'cancelled'].includes(run.state)
      || run.native?.intent === 'steer' && Boolean(run.native.nativeMessageId) && delivery !== 'uncertain'
        && !(delivery === 'observed' && !run.native.queueReleasedAt && (run.state === 'running' || run.state === 'queued')),
    endedBeforeStop(run, false))) continue;
    const steer = steerRun(run, 'native/actor-interrupt-execution.settleInterrupted.steer');
    const life = lifecycleOf(run);
    if (traits.stopKeepsPendingInput && !steer && agree('native/actor-interrupt-execution.settleInterrupted.keepsPending',
      delivery === 'dispatching' || delivery === 'input_sent'
        || delivery === 'uncertain' && !run.native?.nativeMessageId
        || delivery === 'observed' && !run.native?.nativeTurnId,
      life?.ingress.kind === 'fenced' || life?.ingress.kind === 'unconfirmed_blocking'
        || life?.ingress.kind === 'delivered' && executionOfLifecycle(life)?.kind !== 'unresolved' && !run.native?.nativeTurnId)) continue;
    // A hook can decline its pending input while native stop is in flight. It is already the next turn, also once
    // a later hold or refusal has moved its stage on: its fallback time still marks it.
    if (agree('native/actor-interrupt-execution.settleInterrupted.fallback',
      delivery === 'queued' && run.native?.stage !== 'interrupt_followup'
        && (run.native?.stage === 'steer_fallback' || run.native?.timings?.fallbackAt !== undefined),
      life?.ingress.kind === 'queued' && life.ingress.lane === 'steer_fallback')) continue;
    const preparing = initialDelivery === 'preparing';
    if (preparing && steer) { deps.requeueSteer(run.id); continue; }
    if (!preparing && steer && run.native && !run.native.nativeMessageId) {
      const releasedAt = run.native.queueReleasedAt ?? new Date().toISOString();
      const forced = detail?.code === 'NATIVE_STOP_FORCED';
      deps.store.applyRunEvent(run.id, { type: 'target_stopped', at: releasedAt, ...(forced ? { runtimeEnded: true as const } : {}) }, {
        delivery: 'uncertain', stage: 'steer_stopped',
        ...(!agree('native/actor-interrupt-execution.settleInterrupted.proof', Boolean(run.native.inputReleaseProofRequired),
          life?.role === 'steer' && life.releaseProofRequired === true) || forced ? { queueReleasedAt: releasedAt } : {}),
        timings: { ...run.native.timings, interruptedAt: now() },
      }, { state: 'interrupted', ...(run.error ? { error: run.error, errorRef: run.errorRef } : runFailure('RUN_STEER_UNCONFIRMED')) });
      continue;
    }
    const at = now();
    // A received steer has no turn of its own to stop: its target's stop closes it.
    const stopped: RunEvent = preparing ? { type: 'withdrawn' }
      : steer ? { type: 'target_stopped', at: new Date(at).toISOString() } : { type: 'stopped', at };
    const changed = deps.store.applyRunEvent(run.id, stopped, {
      delivery: 'cancelled',
      stage: preparing ? 'cancelled' : 'interrupted',
      ...(detail ? { diagnostic: { ...detail, at: new Date().toISOString() } } : {}),
      timings: { ...run.native?.timings, ...(preparing ? {} : { interruptedAt: at }) },
    }, preparing
      ? { state: 'cancelled', error: undefined }
      : { state: 'interrupted', error: detail?.message, ...(detail ? { errorRef: undefined } : {}) });
    if (changed) deps.pendingSteerOutcomes.delete(runId);
    if (changed && !preparing) interrupted = changed;
  }
  return interrupted;
}
