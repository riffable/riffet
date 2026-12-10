import type { NativeStatus, NativeWorkbenchEvent, Run, TerminalInfo } from '../../../../packages/contracts/src/index.js';
import { samePromptText } from '../../../../packages/contracts/src/prompt-match.js';
import type { Store } from '../store.js';
import type { NativeBackendTraits } from '../backends/types.js';
import { runFailure, UNSPECIFIED_NATIVE_RUN_FAILURE } from '../errors.js';
import { isAgentTerminal } from '../terminal/kinds.js';
import { redactSensitiveText } from '../settings/config-documents.js';
import { steerTurnEnded } from './lane.js';
import type { DispatchObservation, NativeDispatcherBackend } from './dispatch.js';
import type { ExecutionAdapter } from './execution-adapter.js';
import type { StopReceipt } from './stop-receipt.js';
import { wallClock, type AwakeClock } from '../../../../packages/plugin-api/src/kit/awake-clock.js';
import { steerTargetOf } from '../store/run-lifecycle.js';
import type { RunEvent } from '../store/run-machine.js';

/**
 * How long an observed run waits on an idle CLI for its turn's end before it closes as unconfirmed. Long enough
 * for a Stop hook chain and a batched transcript write (docs/TURN-LIFECYCLE.md T4).
 */
export const IDLE_RECONCILE_MS = 60_000;
export const OUTCOME_MEMORY = 256;
/** Earlier ids of a run's turn kept on the run (T7): enough for a few re-sends, bounded against a looping CLI. */
const TURN_CHAIN_MEMORY = 8;

const now = () => Date.now();
const turnOf = (event: NativeWorkbenchEvent) => event.type === 'native_input_receipt' && typeof event.data.targetTurnId === 'string' ? event.data.targetTurnId : event.nativeTurnId;
export const isTurnOutcome = (event: NativeWorkbenchEvent) => ['run_completed', 'run_failed', 'run_cancelled', 'native_turn_reopened'].includes(event.type);
export const outcomeRevision = (event: NativeWorkbenchEvent): number => Number.isSafeInteger(event.data.outcomeRevision) && Number(event.data.outcomeRevision) > 0 ? Number(event.data.outcomeRevision) : 1;
export const turnKey = (nativeSessionId: string, turnId: string): string => JSON.stringify([nativeSessionId, turnId]);

/** Whether the CLI answers this run in its own pane: the provider's verdict when it gave one, else a leading `/`. */
export function isSlashCommand(native: NonNullable<Run['native']>): boolean {
  return native.slashCommand ?? native.input.text.trimStart().startsWith('/');
}

/** A replayable native outcome may refine lost-result recovery, never a user's resolution. */
export function canApplyTurnOutcome(run: Run): boolean {
  const native = run.native;
  // An input that has not crossed its write fence started no turn. An end naming it is another turn's: a steer sent on
  // as a message keeps its command id, and the end of the turn it was first meant for still carries that id.
  if (native?.delivery === 'queued' || native?.delivery === 'preparing') return false;
  if (!native || ['completed', 'failed', 'cancelled'].includes(run.state)
    || ['acknowledged', 'cancelled', 'steer_rejected', 'steer_stopped'].includes(native.stage ?? '')
    || native.delivery === 'failed') return false;
  return native.delivery !== 'cancelled'
    || run.state === 'interrupted' && ['turn_outcome_unknown', 'runtime_exit'].includes(native.stage ?? '');
}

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
  const details = run.native;
  if (!details?.terminalId) return undefined;
  const session = store.getSession(run.sessionId);
  const linkedSessionId = session.nativeSessionId;
  const expectedSessionId = details.nativeSessionId;
  if (session.kind !== 'native' || session.terminalId !== details.terminalId || (expectedSessionId && linkedSessionId !== expectedSessionId)) return undefined;
  try {
    const terminal = store.getTerminal(details.terminalId);
    if (terminal.id !== details.terminalId || terminal.projectId !== session.projectId || !isAgentTerminal(terminal) || terminal.sessionId !== session.id) return undefined;
    return terminal;
  } catch {
    return undefined;
  }
}

export function turnOutcomeScope(store: Store, sessionId: string, event: NativeWorkbenchEvent): { key: string; nativeSessionId: string; turnId: string } | undefined {
  if (event.sessionId !== sessionId || !event.nativeTurnId) return undefined;
  const command = typeof event.data.commandId === 'string' ? store.findRunByCommand(sessionId, event.data.commandId) : undefined;
  const nativeSessionId = typeof event.data.nativeSessionId === 'string' ? event.data.nativeSessionId
    : command?.native?.nativeSessionId;
  const session = store.getSession(sessionId);
  if (!nativeSessionId || nativeSessionId !== session.nativeSessionId) return undefined;
  if (command?.native && ((command.native.nativeSessionId ?? nativeSessionId) !== nativeSessionId
    || command.native.nativeTurnId && command.native.nativeTurnId !== event.nativeTurnId)) return undefined;
  return { key: turnKey(nativeSessionId, event.nativeTurnId), nativeSessionId, turnId: event.nativeTurnId };
}

/**
 * A status named this run's own turn: proof that the provider's turn ids are the ones its runs are bound to, kept on
 * the Run (`timings.turnNamedAt`) so it survives a restart. Only such runs can be superseded by a later named turn.
 */
function noteActiveTurn(deps: ActorObservationDeps, sessionId: string, status: NativeStatus): void {
  const target = status.activeTurn;
  if (!target) return;
  for (const run of deps.store.findRunsByNativeTurn(sessionId, target.nativeSessionId, target.turnId)) {
    const native = run.native;
    if (!native || native.timings?.turnNamedAt !== undefined || ['completed', 'failed', 'cancelled'].includes(run.state)) continue;
    deps.store.annotateNativeRun(run.id, { timings: { ...native.timings, turnNamedAt: now() } });
  }
}

/** Whether a status has followed this run's turn: now (`turnNamedAt`), or by a hook before every run waited for its end. */
export const turnFollowed = (native: NonNullable<Run['native']>): boolean =>
  native.timings?.turnNamedAt !== undefined || native.expectsTurnOutcome === true || native.intent === 'steer';

/**
 * T5 (docs/TURN-LIFECYCLE.md): evidence about a run is evidence about its own turn. An event or status naming another
 * turn says nothing about it — typically the turn stopped just before it, still flushing output or lagging in a status.
 * A run is written at most once, so its write fence already marks the attempt: evidence counts only after it.
 */
function ownTurn(deps: Pick<ActorObservationDeps, 'store' | 'heardEnds'>, run: Run, turnId: string | undefined, nativeSessionId?: string, ownerRunId?: string): boolean {
  const native = run.native!, store = deps.store;
  if (!turnId) return true;
  if (native.nativeTurnId) return turnId === native.nativeTurnId && (!nativeSessionId || !native.nativeSessionId || nativeSessionId === native.nativeSessionId);
  if (ownerRunId) return ownerRunId === run.id || ownerRunId === native.ownerRunId;
  const chat = nativeSessionId ?? native.nativeSessionId ?? store.getSession(run.sessionId).nativeSessionId;
  // An unbound run takes no evidence from a turn already over: it is the one stopped before it, even with no run bound.
  if (chat && deps.heardEnds.has(turnKey(chat, turnId))) return false;
  return !chat || !store.findRunsByNativeTurn(run.sessionId, chat, turnId).some(other => other.id !== run.id);
}

/** When the run crossed its write fence; its creation for a run from before that was recorded. */
const writtenAt = (run: Run): number => run.native?.timings?.dispatchAt ?? run.native?.timings?.inputSentAt ?? Date.parse(run.createdAt);

/**
 * A status naming this turn as running lags behind it: one of our earlier messages started it, or its end was heard.
 * The second covers a stopped message the CLI recorded after its run was settled, so no run is bound to its turn.
 */
function earlierTurn(deps: Pick<ActorObservationDeps, 'store' | 'heardEnds' | 'continuedTurns'>, run: Run, target: NonNullable<NativeStatus['activeTurn']>): boolean {
  if (deps.heardEnds.has(turnKey(target.nativeSessionId, target.turnId))) return true;
  // An id this run's request had before the CLI went on with it (T7): a status naming it lags behind the new one.
  if (run.native?.nativeSessionId === target.nativeSessionId && run.native.previousTurnIds?.includes(target.turnId)) return true;
  if (run.native?.nativeTurnId) {
    let id: string | undefined = target.turnId;
    for (let hop = 0; id && hop < TURN_CHAIN_MEMORY; hop++) {
      id = deps.continuedTurns.get(turnKey(target.nativeSessionId, id));
      if (id === run.native.nativeTurnId) return true;
    }
  }
  const store = deps.store;
  let owners: Run[];
  if (target.ownerRunId) {
    try { owners = [store.getRun(target.ownerRunId)]; } catch { owners = []; }
  } else owners = store.findRunsByNativeTurn(run.sessionId, target.nativeSessionId, target.turnId);
  // Written before this run, not created before it: Send now and a restarted steer write later-created runs first.
  return owners.some(other => other.id !== run.id && other.id !== run.native?.ownerRunId && writtenAt(other) <= writtenAt(run));
}

export function releaseEndedSteers(store: Store, runs: readonly Run[], status?: NativeStatus): boolean {
  let released = false;
  for (const run of runs) {
    if (run.native?.intent !== 'steer' || run.native.delivery !== 'uncertain') continue;
    if (!steerTurnEnded(run, status, item => store.isSteerTargetTurnEnded(item))) continue;
    const at = new Date().toISOString();
    if (store.applyRunEvent(run.id, { type: 'released', at, proof: 'target_turn_ended' }, { queueReleasedAt: at })) released = true;
  }
  return released;
}

/** A steer has no turn of its own: what ends its target's turn closes it. */
const turnOver = (run: Run, event: RunEvent): RunEvent => run.native?.intent === 'steer' ? { type: 'target_ended' } : event;

export const INPUT_CONFIRMATION_MS = 30_000;

export function watchDeliveries(deps: ActorObservationDeps, runs: readonly Run[], at = now()): void {
  for (const run of runs) {
    if (run.native?.delivery === 'observed' && typeof deps.native.status === 'function') {
      applyObservation(deps, run.sessionId, { type: 'status', status: deps.native.status(run.sessionId) });
    }
    if (run.native?.delivery === 'input_sent' && (deps.options.clock ?? wallClock).elapsedSince(run.native.timings?.inputSentAt ?? at, at) > (deps.options.confirmationMs ?? INPUT_CONFIRMATION_MS)) {
      const terminal = matchingTerminal(deps.store, run);
      const session = deps.store.getSession(run.sessionId);
      const linkedProtocol = deps.adapter.hasDriverSend() && run.native.nativeSessionId
        && run.native.nativeSessionId === session.nativeSessionId
        && run.native.backendId === session.backendId;
      const status = linkedProtocol || (terminal && terminal.state !== 'exited')
        ? deps.native.status(run.sessionId) : undefined;
      const unacceptedSteer = run.native.intent === 'steer' && !run.native.timings?.providerAcceptedAt;
      if (!unacceptedSteer && (status?.phase === 'busy' || status?.phase === 'attention')) continue;
      deps.store.applyRunEvent(run.id, { type: 'unconfirmed', cause: 'no_receipt' }, { delivery: 'uncertain', stage: 'confirmation',
        diagnostic: { code: 'NATIVE_RECEIPT_TIMEOUT', message: 'The provider receipt did not arrive within the confirmation window', stage: 'confirmation', at: new Date().toISOString() },
      }, { state: 'interrupted', ...runFailure('RUN_DELIVERY_UNCONFIRMED') });
    }
  }
}

function replayTurnOutcome(deps: ActorObservationDeps, run: Run): void {
  const native = run.native;
  if (!native || native.intent || !native.nativeMessageId || !native.nativeSessionId || !native.nativeTurnId) return;
  const key = turnKey(native.nativeSessionId, native.nativeTurnId);
  const outcome = deps.pendingTurnOutcomes.get(key);
  if (!outcome) return;
  deps.pendingTurnOutcomes.delete(key);
  applyObservation(deps, run.sessionId, { type: 'events', events: [outcome] });
}

/** Take all correction evidence before receipts can replay cached outcomes from this batch. */
function reconcileTurnCorrections(deps: ActorObservationDeps, sessionId: string, events: NativeWorkbenchEvent[]): void {
  const newest = new Map<string, { nativeSessionId: string; turnId: string; revision: number; type: string; error?: string; reopenedRevision?: number }>();
  for (const event of events) {
    if (!isTurnOutcome(event)) continue;
    const scope = turnOutcomeScope(deps.store, sessionId, event);
    if (!scope) continue;
    const revision = outcomeRevision(event);
    const previous = newest.get(scope.key);
    const reopenedRevision = Math.max(previous?.reopenedRevision ?? 0, event.type === 'native_turn_reopened' ? revision : 0);
    const error = typeof event.data.error === 'string' ? event.data.error : typeof event.data.reason === 'string' ? event.data.reason : undefined;
    if (revision > (previous?.revision ?? 0)) newest.set(scope.key, { ...scope, revision, type: event.type, ...(error ? { error } : {}), ...(reopenedRevision ? { reopenedRevision } : {}) });
    else if (previous && reopenedRevision) previous.reopenedRevision = reopenedRevision;
  }
  for (const [key, correction] of newest) {
    const previousRevision = deps.turnOutcomeRevisions.get(key) ?? 1;
    if (correction.revision <= previousRevision) continue;
    deps.turnOutcomeRevisions.delete(key);
    deps.turnOutcomeRevisions.set(key, correction.revision);
    if (deps.turnOutcomeRevisions.size > OUTCOME_MEMORY) deps.turnOutcomeRevisions.delete(deps.turnOutcomeRevisions.keys().next().value!);
    deps.pendingTurnOutcomes.delete(key);
    for (const run of deps.store.findRunsByNativeTurn(sessionId, correction.nativeSessionId, correction.turnId)) {
      deps.pendingSteerOutcomes.delete(run.id);
      const native = run.native!;
      const matches = correction.type === 'run_completed' && run.state === 'completed' && native.stage === 'completed'
        || correction.type === 'run_failed' && run.state === 'failed' && native.stage === 'provider_failed'
        || correction.type === 'run_cancelled' && run.state === 'interrupted' && native.stage === 'provider_cancelled';
      if (matches && run.error === correction.error) continue;
      if (matches && correction.type === 'run_failed' && correction.error
        && (!run.error || run.error === UNSPECIFIED_NATIVE_RUN_FAILURE)) {
        deps.store.annotateNativeRun(run.id, {}, { error: redactSensitiveText(correction.error).slice(0, 1000) });
        continue;
      }
      // A turn the CLI dropped unrecorded is settled as unknown; the driver's later word about it corrects that too.
      const cancellation = correction.type !== 'run_cancelled' && run.state === 'interrupted'
        && native.delivery === 'cancelled' && (native.stage === 'provider_cancelled' || native.stage === 'turn_outcome_unknown');
      const retracted = (correction.reopenedRevision ?? 0) > previousRevision
        && (run.state === 'failed' && native.delivery === 'failed' && native.stage === 'provider_failed'
          || run.state === 'completed' && native.delivery === 'observed' && native.stage === 'completed');
      if ((!cancellation && !retracted) || native.queueReleasedAt) continue;
      if (stoppedTurn(deps, sessionId, correction.nativeSessionId, [correction.turnId, ...turnChain(run)])) continue;
      deps.idleSince.delete(run.id);
      const { completedAt: _completed, interruptedAt: _interrupted, ...timings } = native.timings ?? {};
      // A turn that runs was started by this input, echo or not: it is received, and the echo still names its message.
      deps.store.applyRunEvent(run.id, native.intent === 'steer' ? { type: 'target_reopened' } : { type: 'reopened' },
        { delivery: 'observed', stage: 'executing', timings }, { state: 'running', error: undefined });
    }
  }
}

function reconcileIdleRun(deps: ActorObservationDeps, sessionId: string, runId: string, status: NativeStatus): void {
  const current = deps.store.getRun(runId);
  const claimed = status.activeTurn;
  const staleClaim = claimed !== undefined && (claimed.turnId === current.native?.nativeTurnId
    && (current.native?.nativeSessionId === undefined || claimed.nativeSessionId === current.native.nativeSessionId)
    || current.native !== undefined && earlierTurn(deps, current, claimed));
  if (status.phase !== 'idle' || (claimed && !staleClaim) || current.native?.delivery !== 'observed' || current.state !== 'running' || deps.isInterrupting()) {
    deps.idleSince.delete(runId);
    return;
  }
  const since = deps.idleSince.get(runId) ?? now();
  deps.idleSince.set(runId, since);
  if ((deps.options.clock ?? wallClock).elapsedSince(since) < (deps.options.idleReconcileMs ?? IDLE_RECONCILE_MS)) return;
  deps.idleSince.delete(runId);
  const at = now();
  const closed = deps.store.applyRunEvent(runId, turnOver(current, { type: 'guessed', by: 'idle', at }), {
    delivery: 'cancelled', stage: 'turn_outcome_unknown', timings: { ...current.native.timings, interruptedAt: at },
  }, { state: 'interrupted', ...runFailure('RUN_OUTCOME_UNCONFIRMED', { reason: 'idle' }) });
  if (closed) deps.wakeSoon();
}

function noteHeardEnd(deps: ActorObservationDeps, sessionId: string, event: NativeWorkbenchEvent): void {
  if (!isTurnOutcome(event) || !event.nativeTurnId) return;
  let chat = typeof event.data.nativeSessionId === 'string' ? event.data.nativeSessionId : undefined;
  if (!chat) { try { chat = deps.store.getSession(sessionId).nativeSessionId; } catch { return; } }
  if (!chat) return;
  const key = turnKey(chat, event.nativeTurnId);
  deps.heardEnds.delete(key);
  if (event.type === 'native_turn_reopened') return;
  deps.heardEnds.add(key);
  if (deps.heardEnds.size > OUTCOME_MEMORY) deps.heardEnds.delete(deps.heardEnds.values().next().value!);
}

/** A run's turn ids, the current one first: a stop or an end naming an earlier one is about the same request (T7). */
export const turnChain = (run: Run): string[] =>
  [...(run.native?.nativeTurnId ? [run.native.nativeTurnId] : []), ...(run.native?.previousTurnIds ?? [])];

/** The user stopped one of these turns: its end is the user's, and no later evidence reopens it. */
function stoppedTurn(deps: ActorObservationDeps, sessionId: string, nativeSessionId: string, turnIds: readonly string[]): boolean {
  return Object.values(deps.store.getSetting<Record<string, StopReceipt>>(`native-stops:${sessionId}`, {}))
    .some(receipt => (!receipt.streamed || receipt.attempted && receipt.result !== 'rejected')
      && receipt.request.nativeSessionId === nativeSessionId && receipt.request.turnId !== undefined && turnIds.includes(receipt.request.turnId));
}

/**
 * T8: an outcome that is a guess, or a driver's word about a request the CLI went on with, gives way to evidence
 * that the turn runs on. A user's stop, a released queue fence and every outcome the CLI itself recorded do not.
 */
function reopenable(run: Run, stages: readonly string[]): boolean {
  const native = run.native;
  if (!native || native.intent || native.queueReleasedAt || !native.nativeSessionId || !native.nativeTurnId) return false;
  return run.state === 'interrupted' && ['cancelled', 'uncertain'].includes(native.delivery) && stages.includes(native.stage ?? '')
    || run.state === 'failed' && native.delivery === 'failed' && stages.includes(native.stage ?? '');
}

/**
 * A stop is in progress, or a later message is on its way or was written: the CLI was free for it, so evidence that this run's request went on
 * is older than that. One turn runs at a time; the late evidence rebinds the run but does not run it again.
 */
function overtaken(deps: ActorObservationDeps, run: Run): boolean {
  // A stop in progress ends whatever runs; it settles the runs it found, not one reopened under it.
  if (deps.isInterrupting()) return true;
  const recent = deps.store.listRecentNativeRuns(run.sessionId, 50);
  // A run this far back has been followed by plenty.
  if (!recent.some(other => other.id === run.id)) return true;
  // Written after it, not created after it: Send now and a restarted steer write later-created runs first.
  return recent.some(other => other.id !== run.id && other.native && !other.native.intent
    && (other.native.delivery === 'preparing'
      || (other.native.timings?.dispatchAt !== undefined || other.native.timings?.inputSentAt !== undefined) && writtenAt(other) > writtenAt(run)));
}

function reopen(deps: ActorObservationDeps, run: Run, patch: Partial<NonNullable<Run['native']>> = {}): void {
  const native = run.native!;
  const { completedAt: _completed, interruptedAt: _interrupted, ...timings } = native.timings ?? {};
  deps.idleSince.delete(run.id);
  // Received, echo or not: the turn that runs is this input's.
  deps.store.applyRunEvent(run.id, { type: 'reopened' }, { ...patch, delivery: 'observed', stage: 'executing', diagnostic: undefined, timings }, { state: 'running', error: undefined });
}

/**
 * T7: the CLI went on with a turn's request under a new id. Every run bound to the old id follows it; a run the old
 * id's end settled by a guess or a driver's verdict runs again, since the request evidently did not stop.
 */
function continueTurn(deps: ActorObservationDeps, sessionId: string, event: NativeWorkbenchEvent): void {
  const previous = typeof event.data.previousTurnId === 'string' ? event.data.previousTurnId : undefined;
  const turnId = event.nativeTurnId;
  if (event.sessionId !== sessionId || !previous || !turnId || previous === turnId) return;
  const session = deps.store.getSession(sessionId);
  const chat = typeof event.data.nativeSessionId === 'string' ? event.data.nativeSessionId : session.nativeSessionId;
  if (!chat || chat !== session.nativeSessionId) return;
  deps.heardEnds.delete(turnKey(chat, turnId));
  const key = turnKey(chat, previous);
  deps.continuedTurns.delete(key);
  deps.continuedTurns.set(key, turnId);
  if (deps.continuedTurns.size > OUTCOME_MEMORY) deps.continuedTurns.delete(deps.continuedTurns.keys().next().value!);
  for (const run of deps.store.findRunsByNativeTurn(sessionId, chat, previous)) {
    const native = run.native!;
    const stopped = stoppedTurn(deps, sessionId, chat, [turnId, ...turnChain(run)]);
    const previousTurnIds = [...(native.previousTurnIds ?? []).filter(id => id !== previous && id !== turnId), previous].slice(-TURN_CHAIN_MEMORY);
    const patch = { nativeTurnId: turnId, previousTurnIds };
    if (stopped || !reopenable(run, ['provider_cancelled', 'provider_failed', 'turn_outcome_unknown', 'runtime_exit'])) {
      deps.store.annotateNativeRun(run.id, patch);
    } else if (!overtaken(deps, run) || deps.isStopTarget(run.id)) {
      // Also under a stop aimed at this very run: the CLI went on with the request the stop was to end. The run runs
      // again, and the stop settles it as one of the runs it found, or fails and leaves it running.
      reopen(deps, run, patch);
    } else {
      // What was said of the old id no longer holds, and the new one cannot be watched now: the outcome is unknown,
      // which the new id's end, or a status naming it, still corrects.
      deps.idleSince.delete(run.id);
      const at = native.timings?.interruptedAt ?? now();
      deps.store.applyRunEvent(run.id, { type: 'guessed', by: 'continued', at }, {
        ...patch, delivery: 'cancelled', stage: 'turn_outcome_unknown', timings: { ...native.timings, interruptedAt: at },
      }, { state: 'interrupted', ...runFailure('RUN_OUTCOME_UNCONFIRMED', { reason: 'continued' }) });
    }
    replayTurnOutcome(deps, deps.store.getRun(run.id));
  }
}

/**
 * T8: a status naming a turn as running is the evidence a guessed end lacked. Only the core's own guesses reopen
 * this way; an end a driver reported is retracted by the driver (`turnReopened`) or by a continuation.
 */
function reopenNamedTurn(deps: ActorObservationDeps, sessionId: string, status: NativeStatus): void {
  const target = status.activeTurn;
  if (!target || (status.phase !== 'busy' && status.phase !== 'attention')) return;
  if (deps.heardEnds.has(turnKey(target.nativeSessionId, target.turnId))) return;
  if (deps.store.getSession(sessionId).nativeSessionId !== target.nativeSessionId) return;
  for (const run of deps.store.findRunsByNativeTurn(sessionId, target.nativeSessionId, target.turnId)) {
    if (target.ownerRunId && target.ownerRunId !== run.id) continue;
    if (!reopenable(run, ['turn_outcome_unknown'])) continue;
    if (stoppedTurn(deps, sessionId, target.nativeSessionId, turnChain(run))) continue;
    if (!overtaken(deps, run)) reopen(deps, run);
  }
}

/** A driver receipt can name a new request while the fence still binds the original one. */
function settleFencedSteerReceipt(deps: ActorObservationDeps, sessionId: string, event: NativeWorkbenchEvent): void {
  const commandId = typeof event.data.commandId === 'string' ? event.data.commandId : undefined;
  const run = commandId ? deps.store.findRunByCommand(sessionId, commandId) : undefined;
  const native = run?.native;
  const chat = native?.nativeSessionId;
  const turn = event.nativeTurnId;
  const recoveringFallback = native?.intent === undefined && native?.timings?.fallbackAt !== undefined
    && ['queued', 'preparing'].includes(native.delivery);
  if (!run || !native || !(native.intent === 'steer' || recoveringFallback) || !native.inputReleaseProofRequired
    || native.nativeMessageId || native.queueReleasedAt || !chat || !turn
    || (!recoveringFallback && !['dispatching', 'input_sent', 'uncertain'].includes(native.delivery))
    || event.sessionId !== sessionId || event.runId !== run.id || event.data.nativeSessionId !== chat
    || deps.store.getSession(sessionId).nativeSessionId !== chat
    || typeof event.data.targetTurnId !== 'string' || !turnChain(run).includes(event.data.targetTurnId)) return;
  const fallback = event.data.fallback === true;
  if (fallback === turnChain(run).includes(turn)) return;
  const owner = deps.store.findRunsByNativeTurn(sessionId, chat, turn).find(other => !other.native?.intent);
  if (fallback && owner && owner.id !== run.id) return;
  const stopped = !fallback && (native.stage === 'steer_stopped' || stoppedTurn(deps, sessionId, chat, turnChain(run)));
  const settledAt = now();
  const { fallbackAt, ...timings } = native.timings ?? {};
  const target = { ...steerTargetOf(native), ...(owner ? { ownerRunId: owner.id } : {}) };
  const received: RunEvent = fallback ? { type: 'started_own_turn', at: settledAt, nativeMessageId: event.nativeId, turn: { nativeSessionId: chat, turnId: turn } }
    : recoveringFallback ? { type: 'received_as_steer', at: settledAt, nativeMessageId: event.nativeId, target, ...(stopped ? {} : { targetOpen: true as const }) }
      : { type: 'receipt', via: 'provider', at: settledAt, nativeMessageId: event.nativeId, ...(stopped ? {} : { targetOpen: true as const }) };
  const result = deps.store.applyRunEvent(run.id, received, {
    delivery: 'observed', stage: fallback ? 'steer_fallback' : stopped ? 'interrupted' : 'executing',
    nativeMessageId: event.nativeId, inputReleaseProofRequired: undefined,
    ...(fallback ? { intent: undefined, nativeTurnId: turn, previousTurnIds: undefined, ownerRunId: undefined }
      : { intent: 'steer', ...(owner ? { ownerRunId: owner.id } : {}) }),
    diagnostic: undefined, timings: { ...timings, observedAt: settledAt, ...(fallback ? { fallbackAt: fallbackAt ?? settledAt } : {}) },
  }, { state: stopped ? 'interrupted' : 'running', error: undefined });
  if (!result) return;
  const outcome = (!fallback ? deps.pendingSteerOutcomes.get(run.id) : undefined) ?? deps.pendingTurnOutcomes.get(turnKey(chat, turn));
  deps.pendingSteerOutcomes.delete(run.id);
  if (outcome && !stopped) applyObservation(deps, sessionId, {
    type: 'events', events: [{ ...outcome, data: { ...outcome.data, commandId: run.commandId } }],
  });
  deps.wakeSoon();
}

/** Applies one observation to the conversation's runs. Handlers call it directly for what they read themselves. */
export function applyObservation(deps: ActorObservationDeps, sessionId: string, message: DispatchObservation): void {
  if (deps.isClosed()) return;
  if (message.type === 'events') {
    reconcileTurnCorrections(deps, sessionId, message.events);
    for (const source of message.events) {
      const event = source;
      // In order: output the batch carries before the end is still that turn's own.
      noteHeardEnd(deps, sessionId, event);
      if (event.type === 'native_input_receipt' && event.data.receiptKind === 'fenced_steer') {
        settleFencedSteerReceipt(deps, sessionId, event);
        continue;
      }
      if (event.type === 'native_turn_continued') { continueTurn(deps, sessionId, event); continue; }
      if (event.type === 'native_input_rejected' && event.data.receiptKind === 'native_command') {
        const commandId = typeof event.data.commandId === 'string' ? event.data.commandId : undefined;
        const run = commandId ? deps.store.findRunByCommand(sessionId, commandId) : undefined;
        const native = run?.native;
        const session = deps.store.getSession(sessionId);
        if (event.sessionId !== sessionId || !run || !native || native.intent === 'steer' || native.slashCommand !== true
          || event.nativeTurnId || native.nativeTurnId || native.nativeMessageId
          || native.backendId !== session.backendId || !native.nativeSessionId || event.data.nativeSessionId !== native.nativeSessionId
          || session.nativeSessionId !== native.nativeSessionId || event.runId !== undefined && event.runId !== run.id
          || !['dispatching', 'input_sent', 'uncertain'].includes(native.delivery) || !canApplyTurnOutcome(run)) continue;
        const error = typeof event.data.error === 'string' ? redactSensitiveText(event.data.error).slice(0, 1000) : 'The native command was rejected.';
        deps.store.applyRunEvent(run.id, { type: 'rejected' }, { delivery: 'failed', stage: 'provider_failed',
          timings: { ...native.timings, completedAt: now() } }, { state: 'failed', error });
        continue;
      }
      if (isTurnOutcome(event)) {
        const scope = turnOutcomeScope(deps.store, sessionId, event);
        if (typeof event.data.nativeSessionId === 'string' && !scope) continue;
        if (scope && outcomeRevision(event) < (deps.turnOutcomeRevisions.get(scope.key) ?? 1)) continue;
        if (event.type === 'native_turn_reopened') continue;
      }
      const taggedCommandId = typeof event.data.commandId === 'string' ? event.data.commandId : undefined;
      if (!taggedCommandId && event.nativeTurnId && ['run_completed', 'run_failed', 'run_cancelled'].includes(event.type)
        && typeof event.data.nativeSessionId === 'string') {
        const session = deps.store.getSession(sessionId), nativeSessionId = event.data.nativeSessionId;
        if (session.nativeSessionId !== nativeSessionId) continue;
        const key = turnKey(nativeSessionId, event.nativeTurnId);
        deps.pendingTurnOutcomes.set(key, event);
        if (deps.pendingTurnOutcomes.size > OUTCOME_MEMORY) deps.pendingTurnOutcomes.delete(deps.pendingTurnOutcomes.keys().next().value!);
        const turnRuns = deps.store.findRunsByNativeTurn(sessionId, nativeSessionId, event.nativeTurnId);
        const owner = turnRuns.find(run => !run.native?.intent && run.native?.nativeMessageId);
        if (!owner) continue;
        if (!turnRuns.some(run => run.native?.intent === 'steer' && !run.native.nativeMessageId
          && !run.native.queueReleasedAt && run.native.inputReleaseProofRequired)) deps.pendingTurnOutcomes.delete(key);
        const outcomes = turnRuns.filter(run => run.native?.nativeMessageId && canApplyTurnOutcome(run))
          .map(run => ({ ...event, runId: owner.id, data: { ...event.data, commandId: run.commandId } }));
        if (outcomes.length) applyObservation(deps, sessionId, { type: 'events', events: outcomes });
        continue;
      }
      const matchingRun = taggedCommandId ? deps.store.findRunByCommand(sessionId, taggedCommandId)
        : event.type === 'user_message_chunk' ? deps.store.findRunByNativeMessage(sessionId, event.nativeId) : undefined;
      if (!matchingRun?.native) continue;
      const commandId = taggedCommandId ?? matchingRun.commandId;
      const current = deps.store.getRun(matchingRun.id);
      if (!current.native) continue;
      if (current.native.intent === 'steer' && current.native.inputReleaseProofRequired
        && !current.native.nativeMessageId && (event.type === 'native_input_rejected' || event.type === 'user_message_chunk'
          || event.type === 'native_input_receipt')) continue;
      if ((event.type === 'native_input_rejected' || event.type === 'native_input_submitted') && current.native.intent !== 'steer') continue;
      const eventTurn = turnOf(event);
      if (current.native.nativeTurnId && eventTurn && current.native.nativeTurnId !== eventTurn) continue;
      if (current.native.intent === 'steer' && eventTurn !== current.native.nativeTurnId) continue;
      if (eventTurn && !current.native.nativeTurnId) deps.store.annotateNativeRun(current.id, { nativeTurnId: eventTurn });
      if (current.native.intent === 'steer' && !current.native.ownerRunId && current.native.nativeSessionId && current.native.nativeTurnId
        && (event.type === 'user_message_chunk' || event.type === 'native_input_receipt')) {
        const owner = deps.store.findRunsByNativeTurn(sessionId, current.native.nativeSessionId, current.native.nativeTurnId).find(run => !run.native?.intent);
        if (owner) deps.store.annotateNativeRun(current.id, { ownerRunId: owner.id });
      }
      const receiptEvent = message.events.find(item => (item.type === 'user_message_chunk' || item.type === 'native_input_receipt')
        && item.data.commandId === commandId && (!current.native!.nativeTurnId || turnOf(item) === current.native!.nativeTurnId));
      if (event.type === 'native_input_rejected' && current.native.intent === 'steer' && event.data.beforeWrite === true) {
        deps.requeueSteer(current.id);
        continue;
      }
      if (event.type === 'native_input_submitted' && current.native.intent === 'steer') {
        const at = now();
        deps.store.applyRunEvent(current.id, { type: 'submitted', at }, { delivery: 'input_sent', stage: 'steer_confirmation',
          timings: { ...current.native.timings, inputSentAt: at } });
        continue;
      }
      if (event.type === 'run_completed' || event.type === 'run_failed' || event.type === 'run_cancelled') {
        if (current.native.intent === 'steer' && ['steer_rejected', 'acknowledged', 'cancelled'].includes(current.native.stage ?? '')) {
          deps.pendingSteerOutcomes.delete(current.id);
          continue;
        }
        if (current.native.intent === 'steer' && !current.native.nativeMessageId && !receiptEvent) {
          deps.pendingSteerOutcomes.set(current.id, event);
          continue;
        }
        const providerMessageId = typeof event.data.nativeMessageId === 'string' && event.data.nativeMessageId.length <= 500
          ? event.data.nativeMessageId : undefined;
        const nativeMessageId = receiptEvent?.nativeId ?? providerMessageId ?? current.native.nativeMessageId;
        const sameTerminal = event.type === 'run_completed'
          ? current.state === 'completed' && current.native.delivery === 'observed'
          : event.type === 'run_failed'
            ? current.state === 'failed' && current.native.delivery === 'failed'
            : current.state === 'interrupted' && current.native.delivery === 'cancelled';
        if (sameTerminal) {
          if (!current.native.nativeMessageId && nativeMessageId) {
            deps.store.applyRunEvent(current.id, { type: 'receipt', via: receiptEvent?.type === 'native_input_receipt' ? 'provider' : 'echo', at: now(), nativeMessageId }, { nativeMessageId });
          }
          continue;
        }
        if (!canApplyTurnOutcome(current)) continue;
        const at = now();
        // A steer has no turn of its own: the end is its target's, and is its receipt when it brings the message id.
        const steerOver: RunEvent | undefined = current.native.intent !== 'steer' ? undefined
          : current.native.nativeMessageId || !nativeMessageId ? { type: 'target_ended' } : { type: 'receipt', via: 'echo', at, nativeMessageId };
        if (event.type === 'run_completed') {
          deps.store.applyRunEvent(current.id, steerOver ?? { type: 'ended', outcome: 'completed', at }, {
            delivery: 'observed', stage: 'completed', ...(nativeMessageId ? { nativeMessageId } : {}),
            timings: { ...current.native.timings, observedAt: current.native.timings?.observedAt ?? at, completedAt: at },
          }, { state: 'completed', error: undefined });
        } else if (event.type === 'run_failed') {
          const failure = typeof event.data.error === 'string' ? { error: event.data.error.slice(0, 1000) } : runFailure('RUN_FAILED_UNSPECIFIED');
          deps.store.applyRunEvent(current.id, steerOver ?? { type: 'ended', outcome: 'failed', at, ...(failure.error ? { error: failure.error } : {}) }, {
            delivery: 'failed', stage: 'provider_failed', ...(nativeMessageId ? { nativeMessageId } : {}),
            timings: { ...current.native.timings, completedAt: at },
          }, { state: 'failed', ...failure });
        } else {
          const reason = typeof event.data.reason === 'string' ? event.data.reason.slice(0, 1000) : undefined;
          // An `interrupted` turn end is the CLI leaving the turn without a record of how it ended (T8). Nobody
          // cancelled it unless a stop named this turn, so what happened to the request is not known.
          const { nativeSessionId: chat, nativeTurnId: turn } = current.native;
          const dropped = event.data.turnEndStatus === 'interrupted'
            && !(chat && turn && stoppedTurn(deps, sessionId, chat, [turn, ...turnChain(current)]));
          deps.store.applyRunEvent(current.id, steerOver ?? (dropped ? { type: 'guessed', by: 'idle', at } : { type: 'ended', outcome: 'cancelled', at }), {
            delivery: 'cancelled', stage: dropped ? 'turn_outcome_unknown' : 'provider_cancelled', ...(nativeMessageId ? { nativeMessageId } : {}),
            timings: { ...current.native.timings, interruptedAt: at },
          }, { state: 'interrupted', ...(dropped ? runFailure('RUN_OUTCOME_UNCONFIRMED', { reason: 'idle' }) : { error: reason }) });
        }
        deps.store.updateSessionActivity(current.sessionId);
      } else if ((event.type === 'user_message_chunk' || event.type === 'native_input_receipt') && !current.native.nativeMessageId) {
        const isFinished = current.native.delivery !== 'uncertain'
          && (['completed', 'failed', 'cancelled', 'interrupted'].includes(current.state) || ['failed', 'cancelled'].includes(current.native.delivery));
        const stoppedSteer = current.native.intent === 'steer' && current.native.stage === 'steer_stopped';
        const session = deps.store.getSession(sessionId);
        const linkedSessionId = session.nativeSessionId;
        const expectedSessionId = current.native.nativeSessionId;
        const eventSessionId = typeof event.data.nativeSessionId === 'string' ? event.data.nativeSessionId : undefined;
        if (expectedSessionId && linkedSessionId !== expectedSessionId) continue;
        if (eventSessionId && ((expectedSessionId && eventSessionId !== expectedSessionId) || (linkedSessionId && eventSessionId !== linkedSessionId))) continue;
        const at = now();
        const open = current.native.intent === 'steer' && !isFinished && !stoppedSteer && !current.native.queueReleasedAt;
        deps.store.applyRunEvent(current.id, {
          type: 'receipt', via: event.type === 'native_input_receipt' ? 'provider' : 'echo', at, nativeMessageId: event.nativeId, ...(open ? { targetOpen: true as const } : {}),
        }, isFinished
          ? { nativeMessageId: event.nativeId }
          : {
            delivery: stoppedSteer ? 'cancelled' : 'observed', stage: stoppedSteer ? 'interrupted' : 'executing', nativeMessageId: event.nativeId,
            ...(linkedSessionId ? { nativeSessionId: linkedSessionId } : {}),
            timings: { ...current.native.timings, observedAt: current.native.timings?.observedAt ?? at, ...(event.type === 'native_input_receipt' ? { providerAcceptedAt: at } : {}) },
          }, isFinished ? {} : { state: stoppedSteer || current.native.queueReleasedAt ? 'interrupted' : 'running', error: undefined });
        const outcome = deps.pendingSteerOutcomes.get(current.id);
        if (outcome) { deps.pendingSteerOutcomes.delete(current.id); applyObservation(deps, sessionId, { type: 'events', events: [outcome] }); }
      }
      if (event.type === 'user_message_chunk' || event.type === 'native_input_receipt') replayTurnOutcome(deps, deps.store.getRun(current.id));
    }
  }
  if (message.type === 'status') {
    reopenNamedTurn(deps, sessionId, message.status);
    noteActiveTurn(deps, sessionId, message.status);
  }
  // A released input is read as well: its echo and its turn's first output still correct what history says of it.
  const runs = [...deps.store.listActiveRuns(sessionId), ...deps.store.listReconcilableRuns(sessionId)];
  for (const run of runs) {
    const delivery = run.native!;
    const backendId = deps.store.getSession(sessionId).backendId;
    if (deps.traits(backendId).settlesSlashOnSubmit && isSlashCommand(delivery)) continue;
    if (delivery.intent !== 'steer' && message.type === 'events' && ['dispatching', 'input_sent', 'uncertain', 'observed'].includes(delivery.delivery)) {
      const session = deps.store.getSession(sessionId);
      const linkedSessionId = session.nativeSessionId;
      const expectedSessionId = delivery.nativeSessionId;
      if ((delivery.terminalId && session.terminalId !== delivery.terminalId) || (expectedSessionId && expectedSessionId !== linkedSessionId)) continue;
      const sent = (delivery.renderedText ?? delivery.input.text).trim();
      const afterBaseline = message.events.filter(event => event.sequence > (delivery.baselineSequence ?? Infinity));
      const matches = deps.traits(session.backendId).untaggedEcho
        ? delivery.queueReleasedAt
          ? []
          : afterBaseline.filter(event => event.type === 'user_message_chunk'
            && samePromptText(sent, ((event.data.content as { text?: string } | undefined)?.text ?? '').trim()))
        : message.events.filter(event => event.type === 'user_message_chunk' && event.data.commandId === run.commandId);
      if (!delivery.nativeMessageId && matches.length === 1) {
        const at = now();
        deps.store.applyRunEvent(run.id, { type: 'receipt', via: 'echo', at, nativeMessageId: matches[0]!.nativeId }, {
          delivery: 'observed', nativeMessageId: matches[0]!.nativeId,
          ...(matches[0]!.nativeTurnId ? { nativeTurnId: matches[0]!.nativeTurnId } : {}),
          ...(session.nativeSessionId ? { nativeSessionId: session.nativeSessionId } : {}),
          stage: 'executing', timings: { ...delivery.timings, observedAt: at },
        }, { state: delivery.queueReleasedAt ? 'interrupted' : 'running', error: undefined });
        replayTurnOutcome(deps, deps.store.getRun(run.id));
      }
      const updated = deps.store.getRun(run.id);
      if (updated.native?.delivery === 'observed' && !updated.native.timings?.firstOutputAt && message.events.some(event => event.sequence > (delivery.baselineSequence ?? Infinity) && event.type === 'agent_message_chunk'
        && ownTurn(deps, updated, event.nativeTurnId, typeof event.data.nativeSessionId === 'string' ? event.data.nativeSessionId : undefined))) {
        deps.store.annotateNativeRun(run.id, { timings: { ...updated.native.timings, firstOutputAt: updated.native.timings?.firstOutputAt ?? now() } });
      }
    }
    if (message.type === 'status') {
      let current = deps.store.getRun(run.id);
      if (current.native?.queueReleasedAt) { deps.idleSince.delete(run.id); continue; }
      const terminal = matchingTerminal(deps.store, current);
      const target = message.status.activeTurn;
      const linkedSession = deps.store.getSession(sessionId);
      const expectedSessionId = current.native?.nativeSessionId;
      if ((expectedSessionId && expectedSessionId !== linkedSession.nativeSessionId)
        || current.native?.terminalId && !terminal) {
        deps.idleSince.delete(run.id);
        continue;
      }
      // Another named turn running says this one is over; only for runs whose turn ids a status has used.
      if (current.native?.delivery === 'observed' && current.native.nativeMessageId && current.native.nativeTurnId && current.native.nativeSessionId
        && turnFollowed(current.native) && target
        && ['busy', 'attention'].includes(message.status.phase)
        && target.nativeSessionId === current.native.nativeSessionId
        && target.turnId !== current.native.nativeTurnId && !earlierTurn(deps, current, target)) {
        const at = now();
        deps.store.applyRunEvent(run.id, turnOver(current, { type: 'guessed', by: 'superseded', at }), {
          delivery: 'cancelled', stage: 'turn_outcome_unknown', timings: { ...current.native.timings, interruptedAt: at },
        }, { state: 'interrupted', ...runFailure('RUN_OUTCOME_UNCONFIRMED', { reason: 'superseded' }) });
        deps.idleSince.delete(run.id);
        deps.wakeSoon();
        continue;
      }
      if (current.native?.delivery === 'uncertain' && current.native.stage === 'runtime_exit'
        && current.native.nativeMessageId
        && ['busy', 'idle', 'attention'].includes(message.status.phase)
        && terminal && terminal.state !== 'exited') {
        const back: RunEvent = current.native.intent === 'steer'
          ? { type: 'receipt', via: 'echo', at: now(), nativeMessageId: current.native.nativeMessageId, targetOpen: true } : { type: 'reopened' };
        current = deps.store.applyRunEvent(run.id, back, {
          delivery: 'observed', stage: 'executing',
        }, { state: 'running', error: undefined }) ?? current;
      }
      // An idle screen names no turn: it never completes a run (T4), it only starts the wait in `reconcileIdleRun`.
      if (message.status.phase === 'busy' && ['input_sent', 'observed'].includes(current.native?.delivery ?? '') && !current.native?.timings?.busyAt
        && ownTurn(deps, current, target?.turnId, target?.nativeSessionId, target?.ownerRunId)) {
        deps.store.annotateNativeRun(run.id, { timings: { ...current.native?.timings, busyAt: now() } });
      } else if (message.status.phase === 'offline' && ['dispatching', 'input_sent', 'observed'].includes(current.native?.delivery ?? '')) {
        const mayBeRunning = deps.traits(linkedSession.backendId).offlineMayBeRunning;
        // A bound app-server owns the turn separately from its TUI. On restart the reader is
        // initially offline even if only the TUI exited. The driver reports the app-server's end.
        const terminalExited = terminal?.state === 'exited' && !(mayBeRunning && linkedSession.nativeRuntime);
        if (terminalExited) {
          if (current.native?.delivery === 'observed') {
            const at = now();
            deps.store.applyRunEvent(run.id, turnOver(current, { type: 'guessed', by: 'runtime_exit', at }), { delivery: 'cancelled', stage: 'runtime_exit', timings: { ...current.native.timings, interruptedAt: at } }, { state: 'interrupted', ...runFailure('RUN_CLI_EXITED', { phase: 'replying' }) });
          } else {
            const startupError = deps.store.getSession(sessionId).error;
            deps.store.applyRunEvent(run.id, { type: 'unconfirmed', cause: 'runtime_exit' }, { delivery: 'uncertain', stage: 'runtime_exit' }, { state: 'interrupted', ...runFailure('RUN_CLI_EXITED', startupError ? { phase: 'startup', detail: startupError } : { phase: 'unconfirmed' }) });
          }
        } else if (mayBeRunning && current.native?.delivery !== 'observed') {
          deps.store.applyRunEvent(run.id, { type: 'unconfirmed', cause: 'connection_lost' }, {
            delivery: 'uncertain', stage: 'runtime_exit',
          }, { state: 'interrupted', ...runFailure('RUN_CONNECTION_LOST') });
        }
      }
      reconcileIdleRun(deps, sessionId, run.id, message.status);
    }
  }
  releaseEndedSteers(deps.store, deps.store.listActiveRuns(sessionId), message.type === 'status' ? message.status : undefined);
}
