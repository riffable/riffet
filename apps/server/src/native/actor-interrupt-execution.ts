import type { NativeDeliveryState, NativeStatus, NativeStopRequest, NativeWorkbenchEvent, Run } from '../../../../packages/contracts/src/index.js';
import type { Store } from '../store.js';
import type { NativeBackendTraits, NativeInterruptOutcome } from '../backends/types.js';
import { AppError, runFailure, sessionInTerminal } from '../errors.js';
import { redactSensitiveText } from '../settings/config-documents.js';
import { assertStopBinding, needsStopJournal, saveStopReceipt, type StopReceipt } from './stop-receipt.js';
import { isSlashCommand, matchingTerminal, outcomeRevision, turnChain, turnKey, turnOutcomeScope } from './actor-observations.js';
import type { ActorControlDeps } from './actor-interrupt.js';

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

export function runStopChanged(): AppError {
  return new AppError('NATIVE_STOP_TARGET_CHANGED', 'The original task changed; no stop was sent', 409);
}

export function runStopUnconfirmed(): AppError {
  return new AppError('NATIVE_STOP_UNCONFIRMED', 'The running task could not be identified; check the original task status', 409);
}

export function stopTargets(store: Store, sessionId: string, stop?: NativeStopRequest, runId?: string): Map<string, NativeDeliveryState> {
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
    // A fallback gets a new provider turn. A replay of the old stop cannot infer that it stopped
    // the new send while the fallback is still waiting for its turn identity.
    if (!native.intent && native.timings?.fallbackAt !== undefined) return false;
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
    saveStopReceipt(deps.store, sessionId, { ...receipt, state: 'completed',
      result: completedResult(receipt.outcome, outcome ? 'already_ended' : 'stopped'), ...(run ? { runId: run.id } : {}) });
    return run;
  });
}

export function completedResult(outcome?: NativeInterruptOutcome, fallback: 'stopped' | 'already_ended' = 'stopped'): 'input_retracted' | 'already_ended' | 'stopped' {
  return outcome?.kind === 'input_retracted' || outcome?.kind === 'already_ended' ? outcome.kind : fallback;
}

export function pendingFencedSteer(store: Store, sessionId: string, stop?: NativeStopRequest): boolean {
  return store.listUnfinishedNativeRuns(sessionId).some(run => {
    const native = run.native;
    return native?.intent === 'steer' && !native.nativeMessageId && !native.queueReleasedAt
      && native.inputReleaseProofRequired && (!stop || native.nativeSessionId === stop.nativeSessionId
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

export async function performInterrupt(deps: ActorControlDeps, sessionId: string, submit: (() => Run) | undefined, targets: Map<string, NativeDeliveryState>, promotedRunId?: string, stop?: NativeStopRequest, runId?: string, onConfirmed?: (outcome: NativeInterruptOutcome) => void, requireRunEvidence = false, onAttempt?: () => void): Promise<Run | undefined> {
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
  if (stop) assertStopTarget(deps, sessionId, stop, runId);
  const foreground = [...targets.keys()].map(id => deps.store.getRun(id)).filter(run => !run.native?.intent);
  const fallbackTurnId = stop?.turnId ?? activeTurnId ?? (foreground.length === 1 ? foreground[0].native?.nativeTurnId : undefined);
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
  onAttempt?.();
  const outcome = await deps.adapter.stopTurn(session, {
    clearPrompt: Boolean(submit) && !pendingSteer(), hasTargets: targets.size > 0,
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
        ...(!run.native.inputReleaseProofRequired ? { queueReleasedAt: run.native.queueReleasedAt ?? new Date().toISOString() } : {}),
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
