import type { NativeQueue, NativeStatus, Run } from '../../../../packages/contracts/src/index.js';
import { agree, bucketOf, executionOfLifecycle, lifecycleOf, type IngressState, type RunLifecycle } from '../store/run-lifecycle.js';
import { steerRun } from '../store/runs.js';

/**
 * One conversation's queue: which message starts next, and what holds it. The dispatcher starts a
 * message only when nothing does, and clients are told the same answer (`NativeStatus.queue`), so the
 * dock and the dispatcher decide by one rule. The answer goes out with each status and run change; a
 * hold that ends in the dispatcher alone (a reservation, a retry delay) is corrected by the run change
 * that follows when the message starts.
 *
 * A message is admitted only while the CLI can take a new turn. The CLI is never handed a message to
 * refuse: refusing would move the message through `preparing` and back on every attempt, and take the
 * turn's checkpoint while the turn before it is still editing files.
 */
export interface LaneFacts {
  /** The conversation's active runs, oldest first (`Store.listActiveRuns`). */
  runs: readonly Run[];
  /**
   * An input was let go of the queue with its receipt or its turn's end still unheard (`Store.listReconcilableRuns`).
   * Whatever it started may still be running, and only the provider's own boundary says the CLI is free.
   */
  releasedUnheard: boolean;
  /** The provider's status, or undefined when it cannot be read. */
  status: NativeStatus | undefined;
  /** A dispatch worker holds the conversation. */
  sending: boolean;
  stopping: boolean;
  recovering: boolean;
  workspaceReserved: boolean;
  /** The provider would take a message into its own inbox while it starts as well (`acceptsInputWhileBusy`). */
  waitsWhileStarting: boolean;
  /** The session has a config change that only a relaunch applies (`relaunchesForPendingConfig` and `configPending`). */
  pendingRelaunch?: boolean;
  /** Direct provider evidence; null allows a pending relaunch even if the journal still shows activities. */
  providerHold?: 'attention' | 'turn_running' | null;
  /** Whether persisted history already proves a steer's target turn is over, even while the CLI is offline. */
  steerTurnSettled?: (run: Run) => boolean;
  /** When the run may be tried again after the CLI refused it, in epoch ms. */
  retryAt(runId: string): number;
  now: number;
}

export type QueueHold = NonNullable<NativeQueue['held']>;
export interface Admission { next?: Run; held?: QueueHold; waitsForConfig?: true }

const IN_FLIGHT = new Set(['preparing', 'dispatching', 'input_sent', 'observed', 'uncertain']);

/** A message that was a steer first (`timings.fallbackAt`). */
const sentOnRun = (run: Run): boolean => {
  const life = lifecycleOf(run);
  return life?.role === 'message' && life.sentOn === true;
};

/** `native.delivery === 'queued'` on a run the queue still owes something. */
export function queuedIngress(run: Run): Extract<IngressState, { kind: 'queued' }> | undefined {
  const life = lifecycleOf(run);
  return life?.ingress.kind === 'queued' ? life.ingress : undefined;
}

/** Still counted as an input in flight: `IN_FLIGHT.has(native.delivery)` on the active runs of a conversation. */
const inFlight = (life: RunLifecycle | undefined): boolean => Boolean(life) && bucketOf(life!) === 'active' && life!.ingress.kind !== 'queued';

/**
 * Whether the turn a steer was addressed to is over. A steer reaches only its own turn (a hook's
 * context at that turn's tool boundary, or a provider call naming the turn), so once the CLI is no
 * longer in that turn nothing of it can reach a later one: it no longer holds back other messages.
 * Over means persisted history already proves that turn ended (confirmed stop, settled owner, later
 * turn, exited PTY), or the live CLI is at its prompt or names another turn of the same chat; an
 * offline or starting CLI on its own proves nothing (a provider may keep running a turn its
 * connection lost).
 */
export function steerTurnEnded(run: Run, status: NativeStatus | undefined, settled?: (run: Run) => boolean): boolean {
  const life = lifecycleOf(run);
  if (agree('native/lane.steerTurnEnded.proof', run.native?.intent !== 'steer' || Boolean(run.native.inputReleaseProofRequired), life?.role !== 'steer' || Boolean(life.releaseProofRequired))) return false;
  const native = run.native!;
  if (agree('native/lane.steerTurnEnded.stopped', native.stage === 'steer_stopped',
    life?.ingress.kind === 'unconfirmed_blocking' && life.ingress.cause === 'target_stopped' || life?.ingress.kind === 'unconfirmed_released' && life.ingress.cause === 'target_stopped')) return true;
  if (status) {
    const active = status.activeTurn;
    if (active && active.nativeSessionId === native.nativeSessionId && active.turnId !== native.nativeTurnId) return true;
    if (!active && status.phase === 'idle') return true;
  }
  return Boolean(settled?.(run));
}

/** An unconfirmed delivery holds the conversation: what the CLI may still be running must not be raced. */
export function holdsUnconfirmed(run: Run, status: NativeStatus | undefined, settled?: (run: Run) => boolean): boolean {
  const native = run.native;
  if (!native) return false;
  const life = lifecycleOf(run)!;
  if (agree('native/lane.holdsUnconfirmed.proof', native.intent === 'steer' && Boolean(native.inputReleaseProofRequired), life.role === 'steer' && Boolean(life.releaseProofRequired))) {
    return agree('native/lane.holdsUnconfirmed.written', native.delivery === 'dispatching' || native.delivery === 'input_sent' || native.delivery === 'uncertain',
      life.ingress.kind === 'fenced' || life.ingress.kind === 'unconfirmed_blocking' || life.ingress.kind === 'unconfirmed_released');
  }
  // Not the general `unconfirmedRun`: a lost runtime (`cause: 'runtime_lost'`) is unambiguously `uncertain`, but
  // `stage: 'stop_unconfirmed'` on a turn the CLI may still be running reads into the same lifecycle shape whether
  // the older fields kept `delivery: 'observed'` (turn still counted running) or moved it to `uncertain` (turn let
  // go); only the latter holds here, and those two are told apart only by the literal field, not by anything the
  // model keeps (docs/TURN-LIFECYCLE.md §12.4).
  const execution = executionOfLifecycle(life);
  return agree('native/lane.holdsUnconfirmed', native.delivery === 'uncertain',
    life.ingress.kind === 'unconfirmed_blocking' || life.ingress.kind === 'unconfirmed_released'
      || execution?.kind === 'unresolved' && execution.cause === 'runtime_lost') && !steerTurnEnded(run, status, settled);
}

/** The queued message that starts first: a stop's follow-up, then a steer sent on as a message, then the oldest. */
function nextQueued(runs: readonly Run[]): Run | undefined {
  const queued = runs.filter(run => agree('native/lane.nextQueued', run.native?.intent !== 'steer' && run.native?.delivery === 'queued',
    lifecycleOf(run)?.role === 'message' && queuedIngress(run) !== undefined));
  return queued.find(run => agree('native/lane.nextQueued.followup', run.native!.stage === 'interrupt_followup', queuedIngress(run)?.lane === 'stop_followup'))
    ?? queued.find(run => agree('native/lane.nextQueued.fallback', Number.isFinite(run.native!.timings?.fallbackAt), sentOnRun(run)))
    ?? queued[0];
}

export function admission(facts: LaneFacts): Admission {
  const { runs, status, steerTurnSettled } = facts;
  const next = nextQueued(runs);
  const held = (reason: QueueHold['reason'], runId?: string, waitsForConfig?: boolean): Admission => ({ ...(next ? { next } : {}), held: { reason, ...(runId ? { runId } : {}) }, ...(waitsForConfig ? { waitsForConfig: true } : {}) });
  // An unknown delivery is named before anything else: it is the one hold the user has to settle, and
  // clients read "an unconfirmed message holds the conversation" from it (`holdsUnconfirmed`).
  const unconfirmed = runs.find(run => holdsUnconfirmed(run, status, steerTurnSettled));
  if (unconfirmed) return held('unconfirmed', unconfirmed.id);
  if (facts.workspaceReserved) return held('workspace');
  if (facts.stopping) return held('stopping');
  if (facts.recovering) return held('recovering');
  // An earlier message that may still be on its way in holds every later one: its execution may still be
  // in flight. A steer whose turn is over cannot; a preparing one only while a
  // worker is preparing it (one left behind has written nothing and must not stall the queue).
  const holding = runs.filter(run => run.native && agree('native/lane.admission.inFlight', IN_FLIGHT.has(run.native.delivery), inFlight(lifecycleOf(run))) && !steerTurnEnded(run, status, steerTurnSettled)
    && (agree('native/lane.admission.preparing', run.native.delivery !== 'preparing', lifecycleOf(run)!.ingress.kind !== 'preparing') || steerRun(run, 'native/lane.admission.steer') || facts.sending));
  // Steers are sent only by their own operation, never by the queue, and go first.
  const steering = runs.find(run => steerRun(run, 'native/lane.admission.steering')
    && agree('native/lane.admission.steering.queued', run.native!.delivery === 'queued' || run.native!.delivery === 'preparing', lifecycleOf(run)!.ingress.kind === 'queued' || lifecycleOf(run)!.ingress.kind === 'preparing'));
  if (steering) return held('steering', steering.id);
  const earlier = holding[0];
  if (earlier) return held(agree('native/lane.admission.earlier', earlier.native!.delivery === 'observed', lifecycleOf(earlier)!.ingress.kind === 'delivered') ? 'turn_running' : 'sending', earlier.id);
  if (facts.sending) return held('sending');
  if (status?.phase === 'attention') return held('attention', undefined, facts.pendingRelaunch && Boolean(facts.providerHold));
  if (facts.providerHold) return held(facts.providerHold, undefined, facts.pendingRelaunch);
  // Released history does not waive the provider's current execution boundary,
  // but an offline CLI must still be admitted so the worker can launch or reconnect it.
  const verifiedRelaunch = facts.pendingRelaunch && facts.providerHold === null;
  if (!verifiedRelaunch && facts.releasedUnheard
    && (!status || (status.phase !== 'idle' && status.phase !== 'offline') || status.activeTurn || (facts.providerHold !== null && (status.activity?.background || status.activity?.compacting)))) return held('turn_running');
  if (!verifiedRelaunch && status?.phase === 'busy') return held('turn_running');
  // The relaunch that applies a pending config waits for the CLI's turn and background work to finish; admitting the
  // message now would only have the backend refuse it (CLI_BUSY) and put it back, over and over.
  if (facts.pendingRelaunch && facts.providerHold !== null && status?.phase !== 'offline'
    && (status?.activeTurn || status?.activity?.background || status?.activity?.compacting)) return held('turn_running', undefined, true);
  if (status?.phase === 'starting' && facts.waitsWhileStarting) return held('turn_running');
  if (next && facts.retryAt(next.id) > facts.now) return held('retrying');
  return next ? { next } : {};
}

/** The projection clients read, by id. Empty when nothing waits and nothing holds: present means known. */
export function queueOf(admitted: Admission): NativeQueue {
  return { ...(admitted.next ? { next: admitted.next.id } : {}), ...(admitted.held ? { held: admitted.held } : {}) };
}

/** A message is next and only the provider's status holds it: no run of ours, no operation of ours. */
export function heldByProvider(admitted: Admission): boolean {
  return Boolean(admitted.next && admitted.held && !admitted.held.runId && (admitted.held.reason === 'turn_running' || admitted.held.reason === 'attention'));
}

export interface LookFacts {
  runs: readonly Run[];
  now: number;
  /** How often something that has no deadline of its own is looked at again. */
  intervalMs: number;
  confirmationMs: number;
  /** How much of `since..at` the process was awake for (T9); wall time when absent. */
  elapsedSince?(since: number, at: number): number;
  retryAt(runId: string): number;
  /** Since when an observed run's provider has been idle with no turn, if it has. */
  idleSince(runId: string): number | undefined;
  idleWindow(run: Run): number;
  /** `heldByProvider` for these runs; asked only when a message is queued. */
  held(): boolean;
}

/**
 * The next moment a conversation has to be looked at again: a retry, a receipt window, an idle grace, a
 * status read while an observed run is not idle yet, or a queue that only the provider's status holds —
 * the push that would free it may never come. Undefined when nothing waits on the clock.
 */
export function nextLook(facts: LookFacts): number | undefined {
  const at = facts.now;
  let next: number | undefined;
  let queued = false;
  const consider = (when: number) => { if (next === undefined || when < next) next = when; };
  const elapsed = (since: number) => facts.elapsedSince?.(since, at) ?? at - since;
  for (const run of facts.runs) {
    const native = run.native;
    if (!native) continue;
    const life = lifecycleOf(run)!;
    if (agree('native/lane.nextLook.queued', native.delivery === 'queued' && native.intent !== 'steer', life.role === 'message' && life.ingress.kind === 'queued')) {
      queued = true;
      const retry = facts.retryAt(run.id);
      if (retry > at) consider(retry);
    } else if (agree('native/lane.nextLook.awaitingEcho', native.delivery === 'input_sent', life.ingress.kind === 'fenced' && life.ingress.phase === 'awaiting_echo')) {
      const due = at + facts.confirmationMs + 1 - elapsed(native.timings?.inputSentAt ?? at);
      const unacceptedSteer = agree('native/lane.nextLook.unacceptedSteer', native.intent === 'steer' && !native.timings?.providerAcceptedAt,
        life.role === 'steer' && !(life.ingress.kind === 'fenced' && life.ingress.providerAcceptedAt));
      // Past the window but still input_sent: an unaccepted steer times out immediately, while an
      // ordinary send whose provider is busy is polled again on this conversation only.
      consider(due > at ? due : unacceptedSteer ? at : at + facts.intervalMs);
      // `stop_unconfirmed` and a dispatching/running fence read into the same lifecycle shape whichever literal
      // delivery the older fields kept (docs/TURN-LIFECYCLE.md §12.4); the idle-reconcile window this guards is
      // specific to `observed`, so it stays a direct read rather than `observedRun`.
    } else if (native.delivery === 'observed') {
      const since = facts.idleSince(run.id);
      const left = since === undefined ? undefined : facts.idleWindow(run) - elapsed(since);
      if (left !== undefined) consider(left > 0 ? at + left : at + facts.intervalMs);
      else consider(at + facts.intervalMs);
    }
  }
  if (queued && facts.held()) consider(at + facts.intervalMs);
  return next;
}
