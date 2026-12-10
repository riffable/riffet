import type { NativeStatus, NativeWorkbenchEvent, Run, TerminalInfo } from '../../../../packages/contracts/src/index.js';
import type { Store } from '../store.js';
import type { NativeBackendTraits } from '../backends/types.js';
import { steerTurnEnded } from './lane.js';
import type { DispatchObservation, NativeDispatcherBackend } from './dispatch.js';
import type { ExecutionAdapter } from './execution-adapter.js';
import type { StopReceipt } from './stop-receipt.js';
import { wallClock } from '../../../../packages/plugin-api/src/kit/awake-clock.js';
import { LIFECYCLE_MODEL_SINCE } from '../store/runs.js';
import { agree, lifecycleOf, lifecycleViolations, shapeOf } from '../store/run-lifecycle.js';
import {
  IDLE_RECONCILE_MS, matchingTerminalIn, reduce,
  type ActorMemory, type Clock, type DurableView, type Effect, type MachineEvent,
} from './session-machine.js';
import type { AwakeClock } from '../../../../packages/plugin-api/src/kit/awake-clock.js';

/*
 * The shell around `session-machine.ts`: what an observation does to the conversation's runs is decided there as a
 * pure step. This file gathers its inputs (the store as a `DurableView`, the actor's maps as `ActorMemory`, the clock),
 * calls it, and applies what it returns: the actor's memory first, then the effects in order.
 */
export {
  canApplyTurnOutcome, IDLE_RECONCILE_MS, isSlashCommand, isTurnOutcome, OUTCOME_MEMORY, outcomeRevision, turnChain, turnFollowed, turnKey,
  turnOutcomeScope,
} from './session-machine.js';

const now = () => Date.now();

export interface ActorObservationDeps {
  readonly store: Store;
  readonly native: NativeDispatcherBackend;
  readonly adapter: ExecutionAdapter;
  readonly options: {
    confirmationMs?: number;
    idleReconcileMs?: number;
    clock?: AwakeClock;
  };
  readonly idleSince: Map<string, number>;
  readonly pendingSteerOutcomes: Map<string, NativeWorkbenchEvent>;
  readonly pendingTurnOutcomes: Map<string, NativeWorkbenchEvent>;
  readonly turnOutcomeRevisions: Map<string, number>;
  /** Turns whose end this conversation has heard (bounded): a status still naming one as running lags behind it. */
  readonly heardEnds: Set<string>;
  /**
   * Continuations heard (bounded), the old turn's key to the new id: what a status still naming the old id is about,
   * also when no run was bound to it yet (T7).
   */
  readonly continuedTurns: Map<string, string>;
  isClosed(): boolean;
  isInterrupting(): boolean;
  /** The stop in progress set out to end this run. */
  isStopTarget(runId: string): boolean;
  traits(backendId: string | undefined): NativeBackendTraits;
  requeueSteer(runId: string): boolean;
  wakeSoon(): void;
}

export function matchingTerminal(store: Store, run: Run): TerminalInfo | undefined {
  return matchingTerminalIn({ getSession: id => store.getSession(id), terminal: id => store.findTerminal(id) }, run);
}

export function releaseEndedSteers(store: Store, runs: readonly Run[], status?: NativeStatus): boolean {
  let released = false;
  for (const run of runs) {
    if (!agree('native/actor-observations.releaseEndedSteers', run.native?.intent === 'steer' && run.native.delivery === 'uncertain',
      lifecycleOf(run)?.role === 'steer' && lifecycleOf(run)!.ingress.kind === 'unconfirmed_blocking')) continue;
    if (!steerTurnEnded(run, status, item => store.isSteerTargetTurnEnded(item))) continue;
    const at = new Date().toISOString();
    if (store.applyRunEvent(run.id, { type: 'released', at, proof: 'target_turn_ended' }, { queueReleasedAt: at })) released = true;
  }
  return released;
}

export const INPUT_CONFIRMATION_MS = 30_000;

const awaitingEcho = (life: ReturnType<typeof lifecycleOf>): boolean => life?.ingress.kind === 'fenced' && life.ingress.phase === 'awaiting_echo';

export function watchDeliveries(deps: ActorObservationDeps, runs: readonly Run[], at = now()): void {
  for (const run of runs) {
    // `stop_unconfirmed` and a dispatching/running fence read into the same lifecycle shape whichever literal
    // delivery the older fields kept (docs/TURN-LIFECYCLE.md §12.4); re-polling status is specific to `observed`
    // itself, so it stays a direct read rather than `observedRun`.
    if (run.native?.delivery === 'observed' && typeof deps.native.status === 'function') {
      applyObservation(deps, run.sessionId, { type: 'status', status: deps.native.status(run.sessionId) });
    }
    if (agree('native/actor-observations.watchDeliveries.sent', run.native?.delivery === 'input_sent', awaitingEcho(lifecycleOf(run)))) step(deps, run.sessionId, { type: 'delivery_check', run, at, confirmationMs: deps.options.confirmationMs ?? INPUT_CONFIRMATION_MS });
  }
}

/** The store, read lazily as the core asks: nothing is copied before the message is handled. */
function durableView(deps: ActorObservationDeps, sessionId: string): DurableView {
  const { store } = deps;
  return {
    sessionId,
    idleReconcileMs: deps.options.idleReconcileMs ?? IDLE_RECONCILE_MS,
    getSession: id => store.getSession(id),
    hasDriverSend: () => deps.adapter.hasDriverSend(),
    providerStatus: id => deps.native.status(id),
    getRun: id => store.getRun(id),
    findRunByCommand: (session, commandId) => store.findRunByCommand(session, commandId),
    findRunByNativeMessage: (session, nativeMessageId) => store.findRunByNativeMessage(session, nativeMessageId),
    findRunsByNativeTurn: (session, nativeSessionId, turnId) => store.findRunsByNativeTurn(session, nativeSessionId, turnId),
    listActiveRuns: session => store.listActiveRuns(session),
    listReconcilableRuns: session => store.listReconcilableRuns(session),
    listRecentNativeRuns: (session, limit) => store.listRecentNativeRuns(session, limit),
    runOrder: session => store.listRuns(session).map(run => run.id),
    terminal: id => store.findTerminal(id),
    stopReceipts: session => Object.values(store.getSetting<Record<string, StopReceipt>>(`native-stops:${session}`, {})),
    lifecycleModelSince: () => store.getSetting<string | undefined>(LIFECYCLE_MODEL_SINCE, undefined),
    traits: backendId => deps.traits(backendId),
  };
}

/** The actor's own maps, as the core reads them. The core copies before it changes anything. */
function actorMemory(deps: ActorObservationDeps): ActorMemory {
  return {
    idleSince: deps.idleSince,
    pendingSteerOutcomes: deps.pendingSteerOutcomes,
    pendingTurnOutcomes: deps.pendingTurnOutcomes,
    turnOutcomeRevisions: deps.turnOutcomeRevisions,
    heardEnds: deps.heardEnds,
    continuedTurns: deps.continuedTurns,
    interrupting: deps.isInterrupting(),
    stopTargets: { has: runId => deps.isStopTarget(runId) },
  };
}

/** What the core changed in the maps it was given goes back into them; a map it did not touch is the same object. */
function adopt<K, V>(target: Map<K, V>, before: ReadonlyMap<K, V>, after: ReadonlyMap<K, V>): void {
  if (after === before) return;
  target.clear();
  for (const [key, value] of after) target.set(key, value);
}

function adoptMemory(deps: ActorObservationDeps, before: ActorMemory, after: ActorMemory): void {
  adopt(deps.idleSince, before.idleSince, after.idleSince);
  adopt(deps.pendingSteerOutcomes, before.pendingSteerOutcomes, after.pendingSteerOutcomes);
  adopt(deps.pendingTurnOutcomes, before.pendingTurnOutcomes, after.pendingTurnOutcomes);
  adopt(deps.turnOutcomeRevisions, before.turnOutcomeRevisions, after.turnOutcomeRevisions);
  adopt(deps.continuedTurns, before.continuedTurns, after.continuedTurns);
  if (after.heardEnds !== before.heardEnds) {
    deps.heardEnds.clear();
    for (const key of after.heardEnds) deps.heardEnds.add(key);
  }
}

/** The core predicted what the store makes of a write; a difference is the core and the store disagreeing about a rule. */
function diverged(runId: string, what: string, expected: unknown, actual: unknown): void {
  if (expected !== actual) lifecycleViolations.report(`[dispatch] session step expected run ${runId} ${what} to be "${String(expected)}", the store made it "${String(actual)}"`);
}

function applyEffect(deps: ActorObservationDeps, sessionId: string, effect: Effect): void {
  const { store } = deps;
  switch (effect.type) {
    case 'run_event': {
      const run = store.applyRunEvent(effect.runId, effect.event, effect.native, effect.run);
      diverged(effect.runId, effect.event.type, effect.expect, run && shapeOf(lifecycleOf(run)!));
      break;
    }
    case 'annotate': {
      const run = store.annotateNativeRun(effect.runId, effect.native, effect.run ?? {});
      diverged(effect.runId, 'annotation', effect.expect, run ? 'applied' : 'refused');
      break;
    }
    case 'requeue_steer': diverged(effect.runId, 'requeue', effect.expect, deps.requeueSteer(effect.runId)); break;
    case 'wake_soon': deps.wakeSoon(); break;
    case 'session_activity': store.updateSessionActivity(effect.sessionId); break;
    case 'release_ended_steers': releaseEndedSteers(store, store.listActiveRuns(sessionId), effect.status); break;
  }
}

/** Decides one event in the core and applies what it asks for. */
function step(deps: ActorObservationDeps, sessionId: string, event: MachineEvent): void {
  const clock: Clock = { now, elapsedSince: (at, to) => (deps.options.clock ?? wallClock).elapsedSince(at, to) };
  const memory = actorMemory(deps);
  const result = reduce({ durable: durableView(deps, sessionId), memory }, event, clock);
  adoptMemory(deps, memory, result.state.memory);
  for (const effect of result.effects) applyEffect(deps, sessionId, effect);
  if (result.failure) throw result.failure.error;
}

/** Applies one observation to the conversation's runs. Handlers call it directly for what they read themselves. */
export function applyObservation(deps: ActorObservationDeps, sessionId: string, message: DispatchObservation): void {
  if (deps.isClosed()) return;
  step(deps, sessionId, message);
}
