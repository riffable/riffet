import type { NativeQueue, NativeStatus, Run } from '../../../../packages/contracts/src/index.js';
import { agree, bucketOf, lifecycleOf, type IngressState, type RunLifecycle } from '../store/run-lifecycle.js';
import { observedRun, steerRun, unconfirmedRun } from '../store/runs.js';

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

/** Provider and runtime boundary facts shared by queue admission, post-ensure recheck, and retry classification. */
export interface RuntimeHoldFacts {
  status: NativeStatus | undefined;
  /** Direct provider evidence; `null` confirms the surface can take input even if journal activity lags. */
  providerHold?: 'attention' | 'turn_running' | null;
  /** A released, unheard main turn may still be running on the current runtime (`hasReleasedUnheardTurn`). */
  releasedUnheard: boolean;
  /** The session has a config change that only a relaunch applies (`relaunchesForPendingConfig` and `configPending`). */
  pendingRelaunch?: boolean;
  /** The provider would take a message into its own inbox while it starts as well (`acceptsInputWhileBusy`). */
  waitsWhileStarting?: boolean;
  /**
   * True when re-checking after `runtime.ensure()` right before writing. A freshly spawned CLI reporting
   * `phase: 'starting'` with a `turn_running` provider hold is allowed into the backend's send path (which
   * waits for its prompt) unless `waitsWhileStarting`, `releasedUnheard`, or `pendingRelaunch` holds it.
   */
  afterEnsure?: boolean;
}

export interface RuntimeHold {
  reason: 'attention' | 'turn_running';
  waitsForConfig?: true;
  code: 'CLI_INTERACTION_REQUIRED' | 'CLI_BUSY';
  message: string;
}

/**
 * Single runtime-status gate shared by `admission` (pre-dispatch), `ExecutionAdapter.startTurn` (post-ensure),
 * and `SessionActor.recoverDelivery` (soft-wait classification). Keeping one rule guarantees that a snapshot
 * admitted by the queue cannot be rejected by the adapter's own pre-write recheck.
 */
export function runtimeAdmissionHold(facts: RuntimeHoldFacts): RuntimeHold | undefined {
  const { status, providerHold, releasedUnheard, pendingRelaunch, waitsWhileStarting, afterEnsure } = facts;
  if (status?.phase === 'attention' || status?.interaction) {
    return {
      reason: 'attention',
      ...(pendingRelaunch && Boolean(providerHold) ? { waitsForConfig: true as const } : {}),
      code: 'CLI_INTERACTION_REQUIRED',
      message: status.requiredAction ? 'Handle the pending action first' : 'Handle the pending confirmation first',
    };
  }
  if (providerHold === 'attention') {
    return {
      reason: 'attention',
      ...(pendingRelaunch ? { waitsForConfig: true as const } : {}),
      code: 'CLI_INTERACTION_REQUIRED',
      message: 'Handle the pending confirmation first',
    };
  }
  if (providerHold === 'turn_running') {
    const launchingBoot = afterEnsure && status?.phase === 'starting' && !status.activeTurn && !waitsWhileStarting && !releasedUnheard && !pendingRelaunch;
    if (!launchingBoot) {
      return {
        reason: 'turn_running',
        ...(pendingRelaunch ? { waitsForConfig: true as const } : {}),
        code: 'CLI_BUSY',
        message: 'A turn is already running',
      };
    }
  }
  // Released history does not waive the provider's current execution boundary,
  // but an offline CLI must still be admitted so the worker can launch or reconnect it.
  // Background tasks never block an ordinary send on an idle prompt — only a pending relaunch
  // (which would terminate the CLI process) waits for them.
  const verifiedRelaunch = Boolean(pendingRelaunch && providerHold === null);
  if (!verifiedRelaunch && releasedUnheard
    && (!status || (status.phase !== 'idle' && status.phase !== 'offline') || Boolean(status.activeTurn)
      || (providerHold !== null && Boolean(status.activity?.compacting)))) {
    return { reason: 'turn_running', code: 'CLI_BUSY', message: 'Finish active or compacting work first' };
  }
  if (!verifiedRelaunch && status?.phase === 'busy') {
    return { reason: 'turn_running', code: 'CLI_BUSY', message: 'A turn is already running' };
  }
  // The relaunch that applies a pending config waits for the CLI's turn and background work to finish; admitting the
  // message now would only have the backend refuse it (CLI_BUSY) and put it back, over and over.
  if (pendingRelaunch && providerHold !== null && status?.phase !== 'offline'
    && (status?.activeTurn || status?.activity?.background || status?.activity?.compacting)) {
    return { reason: 'turn_running', waitsForConfig: true, code: 'CLI_BUSY', message: 'Finish active or background work first' };
  }
  if (status?.phase === 'starting' && waitsWhileStarting) {
    return { reason: 'turn_running', code: 'CLI_BUSY', message: 'The CLI is still starting' };
  }
  return undefined;
}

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
  return unconfirmedRun(run, 'native/lane.holdsUnconfirmed') && !steerTurnEnded(run, status, settled);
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
  const runtimeHold = runtimeAdmissionHold(facts);
  if (runtimeHold) return held(runtimeHold.reason, undefined, runtimeHold.waitsForConfig);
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
    } else if (observedRun(run, 'native/lane.nextLook.observed')) {
      const since = facts.idleSince(run.id);
      const left = since === undefined ? undefined : facts.idleWindow(run) - elapsed(since);
      if (left !== undefined) consider(left > 0 ? at + left : at + facts.intervalMs);
      else consider(at + facts.intervalMs);
    }
  }
  if (queued && facts.held()) consider(at + facts.intervalMs);
  return next;
}
