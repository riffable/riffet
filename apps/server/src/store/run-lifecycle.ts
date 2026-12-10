import type { NativeRunDetails, Run } from '../../../../packages/contracts/src/index.js';

/**
 * A native Run's lifecycle as two machines (docs/TURN-LIFECYCLE.md §12): how its input got in (`IngressState`), and what
 * became of the turn it started (`TurnExecution`). Stored runs still carry the older fields (`state`,
 * `native.delivery`, `native.stage`, `native.queueReleasedAt`); `lifecycleOf` reads them into this model and is the one
 * place that interprets their combinations. Everything else asks the predicates below.
 */

/** Why a queued message starts ahead of older ones. */
export type QueueLane = 'ordinary' | 'stop_followup' | 'steer_fallback';
export type UnconfirmedCause = 'no_receipt' | 'runtime_exit' | 'connection_lost' | 'server_restart' | 'stop_unconfirmed' | 'target_stopped';
/**
 * What let an unconfirmed input stop holding the queue. `turn_settled` is the older encoding's own: the turn got an
 * outcome before the input got a receipt, and the outcome overwrote the delivery.
 */
export type ReleaseProof = 'user' | 'later_turn' | 'target_turn_ended' | 'session_rotated' | 'runtime_ended' | 'stop_confirmed' | 'turn_settled' | 'legacy';
export type AbortCause = 'withdrawn' | 'replaced_by_steer' | 'not_sent' | 'rejected';

export interface InputReceipt {
  /** `echo`: the CLI's own record of the message. `provider`: a protocol receipt. `outcome`: only the turn's end proves it. `command`: a slash command settled on submit. */
  via: 'echo' | 'provider' | 'outcome' | 'command';
  at?: number;
  nativeMessageId?: string;
  /** Arrived after the queue fence was released: the turn it started was never watched. */
  late?: true;
}

export type IngressState =
  | { kind: 'queued'; lane: QueueLane; heldForStop?: true; refused?: { since: number; reason: 'cli_busy' | 'interaction' } }
  /** `lane`: the lane it was taken from when not the ordinary one, to return there if the CLI refuses it. */
  | { kind: 'preparing'; step: 'runtime' | 'resuming' | 'awaiting_boundary'; lane?: QueueLane }
  | { kind: 'fenced'; phase: 'writing' | 'awaiting_echo'; fencedAt?: number; submittedAt?: number; providerAcceptedAt?: number }
  | { kind: 'delivered'; receipt: InputReceipt }
  | { kind: 'unconfirmed_blocking'; cause: UnconfirmedCause }
  | { kind: 'unconfirmed_released'; cause: UnconfirmedCause; releasedAt: string; proof: ReleaseProof }
  | { kind: 'aborted'; cause: AbortCause; restorable: boolean };

export interface TurnBinding { nativeSessionId?: string; turnId: string; previousTurnIds?: readonly string[]; namedAt?: number }

export type TurnExecution =
  | { kind: 'running'; turn?: TurnBinding; busyAt?: number; firstOutputAt?: number }
  /** Not known to have stopped: no longer counted as running, yet the CLI may still be on it, so it holds the queue. */
  | { kind: 'unresolved'; turn?: TurnBinding; cause: 'stop_unconfirmed' | 'runtime_lost' }
  | { kind: 'settled'; finality: 'authoritative'; turn?: TurnBinding; at?: number; error?: string;
      by: 'provider' | 'user_stop' | 'user_ack'; outcome: 'completed' | 'failed' | 'cancelled' | 'stopped' | 'unknown' }
  | { kind: 'settled'; finality: 'inferred'; turn?: TurnBinding; at?: number; outcome: 'unknown';
      by: 'idle' | 'superseded' | 'continued' | 'runtime_exit' | 'dropped' | 'released' };

type Unwritten = Extract<IngressState, { kind: 'queued' | 'preparing' | 'aborted' }>;
type Written = Exclude<IngressState, Unwritten>;

export interface SteerTarget {
  nativeSessionId: string;
  turnId: string;
  ownerRunId?: string;
  /** The older encoding keeps a delivered steer's Run mirroring its turn until that turn's outcome arrives. */
  open?: true;
}

/**
 * `sentOn`: the message was a steer first and goes on as a message. It stays true for the rest of its life, whatever
 * lane it waits in and whatever becomes of it: while it has not been written again, a receipt of that first write can
 * still claim it.
 */
export type RunLifecycle =
  | { role: 'message'; sentOn?: true; ingress: Unwritten }
  | { role: 'message'; sentOn?: true; ingress: Written; execution?: TurnExecution }
  | { role: 'steer'; ingress: IngressState; target: SteerTarget; releaseProofRequired?: true; sourceRunId?: string };

/**
 * `active`: the scheduler still owes it something — it may hold the queue, has a deadline, or is executing.
 * `reconcilable`: released from the queue with nothing known of its turn; the CLI may still be on it.
 * `closed`: neither. A correction keyed by command or turn id can still reach a closed run.
 */
export type LifecycleBucket = 'active' | 'reconcilable' | 'closed';

type Native = NativeRunDetails;
const WRITTEN = new Set<IngressState['kind']>(['fenced', 'delivered', 'unconfirmed_blocking', 'unconfirmed_released']);
const isWritten = (ingress: IngressState): ingress is Written => WRITTEN.has(ingress.kind);
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const at = (...candidates: unknown[]): { at?: number } => {
  const found = candidates.find(finite);
  return found === undefined ? {} : { at: found };
};

/** The input crossed its write fence at some point, whatever became of it. */
function crossedFence(native: Native): boolean {
  return Boolean(native.nativeMessageId || finite(native.timings?.observedAt) || finite(native.timings?.providerAcceptedAt)
    || finite(native.timings?.inputSentAt) || finite(native.timings?.dispatchAt));
}

function turnOf(native: Native): TurnBinding | undefined {
  if (!native.nativeTurnId) return undefined;
  return {
    ...(native.nativeSessionId ? { nativeSessionId: native.nativeSessionId } : {}),
    turnId: native.nativeTurnId,
    ...(native.previousTurnIds?.length ? { previousTurnIds: native.previousTurnIds } : {}),
    ...(finite(native.timings?.turnNamedAt) ? { namedAt: native.timings.turnNamedAt } : {}),
  };
}

/**
 * The older encoding counts an input as received when the CLI's message id is known, when it reached `observed`, or
 * when its run completed. A receipt without a message id is the weakest: a reopened turn waits for the echo again.
 */
function receiptOf(run: Run, native: Native): InputReceipt | undefined {
  const when = at(native.timings?.observedAt);
  const late = native.queueReleasedAt ? { late: true as const } : {};
  if (native.nativeMessageId) {
    return { via: finite(native.timings?.providerAcceptedAt) ? 'provider' : 'echo', ...when, nativeMessageId: native.nativeMessageId, ...late };
  }
  if (run.state === 'completed' && native.stage === 'command_sent') return { via: 'command', ...at(native.timings?.inputSentAt) };
  if (native.delivery === 'observed' || run.state === 'completed') return { via: 'outcome', ...when, ...late };
  return undefined;
}

function unconfirmedCause(run: Run, native: Native): UnconfirmedCause {
  if (native.stage === 'steer_stopped') return 'target_stopped';
  if (native.stage === 'stop_unconfirmed') return 'stop_unconfirmed';
  if (run.errorRef?.code === 'RUN_SERVER_RESTARTED') return 'server_restart';
  if (run.errorRef?.code === 'RUN_CONNECTION_LOST') return 'connection_lost';
  return native.stage === 'runtime_exit' ? 'runtime_exit' : 'no_receipt';
}

function released(run: Run, native: Native, proof: ReleaseProof): Extract<IngressState, { kind: 'unconfirmed_released' }> {
  return { kind: 'unconfirmed_released', cause: unconfirmedCause(run, native), releasedAt: native.queueReleasedAt ?? run.updatedAt, proof };
}

/** Stages under which a turn's outcome overwrote the delivery of an input that had no receipt yet. */
const OUTCOME_STAGES = new Set(['provider_cancelled', 'provider_failed', 'turn_outcome_unknown', 'runtime_exit']);

function ingressOf(run: Run, native: Native): IngressState {
  const steer = native.intent === 'steer';
  const receipt = receiptOf(run, native);
  const stage = native.stage;
  // The run's terminal states decide first: the unfinished query has always excluded them, whatever the delivery says.
  if (run.state === 'cancelled') {
    // An older server's record of the user dismissing an unconfirmed input: it was written, and its late receipt still names it.
    if (stage === 'acknowledged' && native.delivery === 'cancelled' && !steer) return native.nativeMessageId ? { kind: 'delivered', receipt: receipt! } : released(run, native, 'user');
    return { kind: 'aborted', cause: stage === 'steer_replaced' ? 'replaced_by_steer' : 'withdrawn', restorable: false };
  }
  if (run.state === 'completed') return { kind: 'delivered', receipt: receipt! };
  if (run.state === 'failed' || native.delivery === 'failed') {
    if (native.nativeMessageId) return { kind: 'delivered', receipt: receipt! };
    if (stage === 'provider_failed' && !steer && !(native.slashCommand === true && !native.nativeTurnId)) return released(run, native, 'turn_settled');
    const rejected = stage === 'provider_failed' || stage === 'steer_rejected' && finite(native.timings?.dispatchAt);
    return { kind: 'aborted', cause: rejected ? 'rejected' : 'not_sent', restorable: !native.queueReleasedAt && !crossedFence(native) };
  }
  if (native.delivery === 'cancelled') {
    if (native.nativeMessageId) return { kind: 'delivered', receipt: receipt! };
    if (stage !== undefined && OUTCOME_STAGES.has(stage)) return released(run, native, 'turn_settled');
    // A run that is not `cancelled` was past its fence when it was stopped.
    return released(run, native, 'stop_confirmed');
  }
  switch (native.delivery) {
    case 'queued': {
      const lane: QueueLane = stage === 'interrupt_followup' ? 'stop_followup'
        : stage === 'steer_fallback' || finite(native.timings?.fallbackAt) ? 'steer_fallback' : 'ordinary';
      const since = native.timings?.blockedAt;
      return {
        kind: 'queued', lane,
        ...(stage === 'interrupt_pending' ? { heldForStop: true as const } : {}),
        ...(finite(since) ? { refused: { since, reason: stage === 'interaction' ? 'interaction' as const : 'cli_busy' as const } } : {}),
      };
    }
    case 'preparing':
      return {
        kind: 'preparing', step: stage === 'resuming' ? 'resuming' : stage === 'steer_waiting_boundary' ? 'awaiting_boundary' : 'runtime',
        ...(finite(native.timings?.fallbackAt) && !steer ? { lane: 'steer_fallback' as const } : {}),
      };
    case 'dispatching':
    case 'input_sent':
      if (native.queueReleasedAt) return released(run, native, 'legacy');
      // Written by an older server for a turn found running before its echo: the turn is the receipt.
      if (run.state === 'running' && !steer) return { kind: 'delivered', receipt: { via: 'outcome' } };
      return {
        kind: 'fenced', phase: native.delivery === 'dispatching' ? 'writing' : 'awaiting_echo',
        ...(finite(native.timings?.dispatchAt) ? { fencedAt: native.timings.dispatchAt } : {}),
        ...(finite(native.timings?.inputSentAt) ? { submittedAt: native.timings.inputSentAt } : {}),
        ...(finite(native.timings?.providerAcceptedAt) ? { providerAcceptedAt: native.timings.providerAcceptedAt } : {}),
      };
    case 'observed':
      return { kind: 'delivered', receipt: receipt! };
    case 'uncertain':
      // A steer's unconfirmed delivery holds until released, with or without a message id.
      if (native.nativeMessageId && !steer) return { kind: 'delivered', receipt: receipt! };
      return native.queueReleasedAt ? released(run, native, 'legacy') : { kind: 'unconfirmed_blocking', cause: unconfirmedCause(run, native) };
  }
}

type Settled = Extract<TurnExecution, { kind: 'settled' }>;

function inferred(native: Native, by: Extract<Settled, { finality: 'inferred' }>['by']): Settled {
  const turn = turnOf(native);
  return { kind: 'settled', finality: 'inferred', outcome: 'unknown', by, ...(turn ? { turn } : {}), ...at(native.timings?.interruptedAt) };
}

function authoritative(run: Run, native: Native, by: Extract<Settled, { finality: 'authoritative' }>['by'], outcome: Extract<Settled, { finality: 'authoritative' }>['outcome']): Settled {
  const turn = turnOf(native);
  return {
    kind: 'settled', finality: 'authoritative', by, outcome, ...(turn ? { turn } : {}),
    ...at(native.timings?.completedAt, native.timings?.interruptedAt), ...(run.error ? { error: run.error } : {}),
  };
}

function guessedBy(run: Run): Extract<Settled, { finality: 'inferred' }>['by'] {
  const reason = run.errorRef?.code === 'RUN_OUTCOME_UNCONFIRMED' ? run.errorRef.params?.reason : undefined;
  return reason === 'superseded' ? 'superseded' : reason === 'continued' ? 'continued' : 'idle';
}

function executionOf(run: Run, native: Native, ingress: Written): TurnExecution | undefined {
  const stage = native.stage;
  const turn = turnOf(native);
  const bound = turn ? { turn } : {};
  if (run.state === 'completed') return authoritative(run, native, 'provider', 'completed');
  if (run.state === 'failed' || native.delivery === 'failed') return authoritative(run, native, 'provider', 'failed');
  if (native.delivery === 'cancelled') {
    if (stage === 'provider_cancelled') return authoritative(run, native, 'provider', 'cancelled');
    if (stage === 'turn_outcome_unknown') return inferred(native, guessedBy(run));
    if (stage === 'runtime_exit') return inferred(native, 'runtime_exit');
    if (stage === 'acknowledged') return authoritative(run, native, 'user_ack', 'unknown');
    return authoritative(run, native, 'user_stop', 'stopped');
  }
  if (ingress.kind !== 'delivered') return undefined;
  if (native.queueReleasedAt) return inferred(native, 'released');
  if (native.delivery === 'uncertain') return { kind: 'unresolved', cause: stage === 'stop_unconfirmed' ? 'stop_unconfirmed' : 'runtime_lost', ...bound };
  if (run.state === 'interrupted') return stage === 'interrupted' ? authoritative(run, native, 'user_stop', 'stopped') : inferred(native, 'dropped');
  if (stage === 'stop_unconfirmed') return { kind: 'unresolved', cause: 'stop_unconfirmed', ...bound };
  return {
    kind: 'running', ...bound,
    ...(finite(native.timings?.busyAt) ? { busyAt: native.timings.busyAt } : {}),
    ...(finite(native.timings?.firstOutputAt) ? { firstOutputAt: native.timings.firstOutputAt } : {}),
  };
}

/** The turn a steer's fields aim it at. */
export function steerTargetOf(native: Pick<NativeRunDetails, 'nativeSessionId' | 'nativeTurnId' | 'ownerRunId'>): SteerTarget {
  return { nativeSessionId: native.nativeSessionId ?? '', turnId: native.nativeTurnId ?? '', ...(native.ownerRunId ? { ownerRunId: native.ownerRunId } : {}) };
}

/**
 * What the older fields alone say of a run. Undefined for a run that is not a native submission. They cannot say
 * everything the model holds (a receipt with no message id, for one), so a run the machine has written carries its
 * lifecycle beside them and `lifecycleOf` reads that.
 */
export function legacyLifecycleOf(run: Run): RunLifecycle | undefined {
  const native = run.native;
  if (!native) return undefined;
  const ingress = ingressOf(run, native);
  if (native.intent === 'steer') {
    const open = native.delivery === 'observed' && !native.queueReleasedAt && (run.state === 'running' || run.state === 'queued');
    return {
      role: 'steer', ingress,
      target: { ...steerTargetOf(native), ...(open ? { open: true as const } : {}) },
      ...(native.inputReleaseProofRequired ? { releaseProofRequired: true as const } : {}),
      ...(native.sourceRunId ? { sourceRunId: native.sourceRunId } : {}),
    };
  }
  const sentOn = finite(native.timings?.fallbackAt) ? { sentOn: true as const } : {};
  if (!isWritten(ingress)) return { role: 'message', ...sentOn, ingress };
  const execution = executionOf(run, native, ingress);
  return execution ? { role: 'message', ...sentOn, ingress, execution } : { role: 'message', ...sentOn, ingress };
}

type Stored = NativeRunDetails & { lifecycle?: RunLifecycle };

/** The lifecycle the run machine last gave this run, kept beside the older fields until they are retired. */
export function storedLifecycle(native: NativeRunDetails): RunLifecycle | undefined {
  return (native as Stored).lifecycle;
}

export function withLifecycle<N extends NativeRunDetails>(native: N, lifecycle: RunLifecycle | undefined): N {
  const { lifecycle: _previous, ...rest } = native as N & Stored;
  return (lifecycle ? { ...rest, lifecycle } : rest) as N;
}

/** Where a run stands. Undefined for a run that is not a native submission. */
export function lifecycleOf(run: Run): RunLifecycle | undefined {
  return run.native ? storedLifecycle(run.native) ?? legacyLifecycleOf(run) : undefined;
}

/** The turn a message started, as far as anything is known of it. A steer has none: it goes into its target's turn. */
export const executionOfLifecycle = (lifecycle: RunLifecycle): TurnExecution | undefined =>
  lifecycle.role === 'message' && 'execution' in lifecycle ? lifecycle.execution : undefined;

/** The class of a release's proof the older fields can tell apart: they record that it was released, not on what. */
const proofClass = (proof: ReleaseProof): string => proof === 'turn_settled' || proof === 'stop_confirmed' ? proof : 'released';

function ingressShape(ingress: IngressState): string {
  switch (ingress.kind) {
    case 'queued': return `queued:${ingress.lane}${ingress.heldForStop ? ':held' : ''}${ingress.refused ? ':refused' : ''}`;
    // The lane a preparing run came from is the machine's to remember; the older fields keep it in the caller's hands.
    case 'preparing': return `preparing:${ingress.step}`;
    case 'fenced': return `fenced:${ingress.phase}`;
    case 'delivered': return 'delivered';
    case 'unconfirmed_blocking': return `unconfirmed_blocking:${ingress.cause}`;
    case 'unconfirmed_released': return `unconfirmed_released:${proofClass(ingress.proof)}`;
    case 'aborted': return `aborted:${ingress.cause}${ingress.restorable ? ':restorable' : ''}`;
  }
}

function executionShape(execution: TurnExecution | undefined): string {
  if (!execution) return '';
  if (execution.kind === 'settled') return ` settled:${execution.by}:${execution.outcome}`;
  return execution.kind === 'unresolved' ? ` unresolved:${execution.cause}` : ' running';
}

/**
 * The state a lifecycle is in, without what it carries (ids, times, the turn it is bound to): two lifecycles of one
 * shape differ only in data. A steer whose target turn is still open is in a different state from one whose target ended.
 */
export function shapeOf(lifecycle: RunLifecycle): string {
  const steer = lifecycle.role === 'steer' ? `${lifecycle.releaseProofRequired ? ' proof-required' : ''}${lifecycle.target.open ? ' open' : ''}` : '';
  const role = lifecycle.role === 'message' && lifecycle.sentOn ? 'message:sent-on' : lifecycle.role;
  return `${role} ${ingressShape(lifecycle.ingress)}${steer}${executionShape(executionOfLifecycle(lifecycle))}`;
}

/**
 * The stored lifecycle after a write that changed data only (a turn id, a message id, a timing): the data the older
 * fields hold is read from them again, and what only the machine knows (how it was received, on what it was released)
 * is kept.
 */
export function refreshed(stored: RunLifecycle, legacy: RunLifecycle): RunLifecycle {
  const was = stored.ingress, read = legacy.ingress;
  const ingress: IngressState = was.kind === 'delivered'
    ? read.kind === 'delivered' && read.receipt.nativeMessageId ? { ...was, receipt: { ...was.receipt, nativeMessageId: read.receipt.nativeMessageId } } : was
    : was.kind === 'unconfirmed_released' || was.kind === 'preparing' || read.kind !== was.kind ? was : read;
  if (stored.role === 'steer') return legacy.role === 'steer' ? { ...stored, ingress, target: legacy.target } : stored;
  const fresh = executionOfLifecycle(legacy), execution = executionOfLifecycle(stored);
  const sentOn = stored.sentOn ? { sentOn: true as const } : {};
  if (!execution) return { role: 'message', ...sentOn, ingress } as RunLifecycle;
  const turn = fresh?.turn ?? execution.turn;
  const timed = execution.kind === 'running' && fresh?.kind === 'running'
    ? { ...(fresh.busyAt !== undefined ? { busyAt: fresh.busyAt } : {}), ...(fresh.firstOutputAt !== undefined ? { firstOutputAt: fresh.firstOutputAt } : {}) } : {};
  return { role: 'message', ...sentOn, ingress, execution: { ...execution, ...(turn ? { turn } : {}), ...timed } } as RunLifecycle;
}

/**
 * Whether the older fields a call site wrote say what the machine says of the run. They may fall short in one way:
 * where the machine holds a receipt the fields cannot record, they read as an input still unconfirmed.
 */
export function agrees(machine: RunLifecycle, legacy: RunLifecycle): boolean {
  if (shapeOf(machine) === shapeOf(legacy)) return true;
  if (machine.role !== 'message' || legacy.role !== 'message' || machine.ingress.kind !== 'delivered' || machine.ingress.receipt.nativeMessageId) return false;
  if (!['fenced', 'unconfirmed_blocking', 'unconfirmed_released'].includes(legacy.ingress.kind)) return false;
  return executionShape(executionOfLifecycle(machine)) === executionShape(executionOfLifecycle(legacy));
}

const INGRESS_ACTIVE = new Set<IngressState['kind']>(['queued', 'preparing', 'fenced', 'unconfirmed_blocking']);

export function bucketOf(lifecycle: RunLifecycle): LifecycleBucket {
  const execution = executionOfLifecycle(lifecycle);
  if (INGRESS_ACTIVE.has(lifecycle.ingress.kind) || execution?.kind === 'running' || execution?.kind === 'unresolved'
    || lifecycle.role === 'steer' && lifecycle.target.open) return 'active';
  // Let go of the queue with part of its story unheard: no receipt yet, or a receipt that came after the release, for a
  // turn nobody watched. A stop or a turn's outcome that took the input's place in the queue settled it instead.
  const { ingress } = lifecycle;
  if (ingress.kind === 'unconfirmed_released') return !execution && ingress.proof !== 'stop_confirmed' && ingress.proof !== 'turn_settled' ? 'reconcilable' : 'closed';
  return execution?.kind === 'settled' && execution.by === 'released' ? 'reconcilable' : 'closed';
}

/** The bucket stored beside a run; null for a run that is not a native submission. */
export function bucketOfRun(run: Run): LifecycleBucket | null {
  const lifecycle = lifecycleOf(run);
  return lifecycle ? bucketOf(lifecycle) : null;
}

/**
 * Where a refused or unknown transition is reported (`runs.ts#applyRunEvent`). The test suite replaces `report`
 * to fail the test that caused one, including when the write happened inside a handler that swallows errors.
 */
export const lifecycleViolations = { report: (message: string): void => { console.error(message); } };

/**
 * A reader being moved off the older fields computes its answer both ways through here: the older answer is the one
 * returned, and a difference is reported (and fails the test that produced it). Once a reader has gone through the
 * suites without a report, its older expression and this call are deleted and the lifecycle's answer stands alone.
 */
export function agree<T>(label: string, legacy: T, modelled: T): T {
  if (legacy !== modelled && JSON.stringify(legacy) !== JSON.stringify(modelled)) {
    lifecycleViolations.report(`[lifecycle] ${label}: the fields say ${JSON.stringify(legacy)}, the lifecycle says ${JSON.stringify(modelled)}`);
  }
  return legacy;
}

type IngressKind = IngressState['kind'];
type ExecutionKind = TurnExecution['kind'] | 'none';

/** Where an input may go next. Staying in the same state (a data patch, a sub-step) is always allowed. */
const INGRESS_EDGES: Record<IngressKind, readonly IngressKind[]> = {
  queued: ['preparing', 'aborted'],
  preparing: ['queued', 'fenced', 'aborted', 'unconfirmed_blocking'],
  fenced: ['delivered', 'unconfirmed_blocking', 'unconfirmed_released', 'aborted'],
  // `queued`: a fenced steer the driver proved it withdrew goes on as the next message (`runs.ts#requeueSteer`).
  unconfirmed_blocking: ['delivered', 'unconfirmed_released', 'aborted', 'queued'],
  unconfirmed_released: ['delivered', 'aborted'],
  delivered: [],
  aborted: [],
};

const EXECUTION_EDGES: Record<ExecutionKind, readonly ExecutionKind[]> = {
  none: ['running', 'unresolved', 'settled'],
  running: ['unresolved', 'settled'],
  unresolved: ['running', 'settled'],
  settled: ['running'],
};

/** Why going from one lifecycle to another is not a transition this model knows, or undefined when it is. */
export function illegalEdge(from: RunLifecycle, to: RunLifecycle): string | undefined {
  if (from.role !== to.role) {
    // A steer the CLI did not take into its turn goes on as a message: back in the queue, or already started as its own turn.
    const fallback = from.role === 'steer' && to.role === 'message' && (to.ingress.kind === 'queued' || to.ingress.kind === 'delivered');
    // A fallback whose original steer binding still stands is a steer again: unproven, or receipted by the driver.
    const steerAgain = from.role === 'message' && to.role === 'steer' && (to.releaseProofRequired || to.ingress.kind === 'delivered');
    if (!fallback && !steerAgain) return `role ${from.role} -> ${to.role}`;
  }
  const a = from.ingress, b = to.ingress;
  if (a.kind !== b.kind && !INGRESS_EDGES[a.kind].includes(b.kind)) {
    // A steer sent on as a message on the driver's proof, whose receipt then says the first write was taken after all.
    const proofOverruled = from.role === 'message' && from.sentOn === true && (a.kind === 'queued' || a.kind === 'preparing') && b.kind === 'delivered';
    if (!proofOverruled) return `ingress ${a.kind} -> ${b.kind}`;
  }
  if (a.kind === 'fenced' && b.kind === 'fenced' && a.phase === 'awaiting_echo' && b.phase === 'writing') return 'ingress fenced(awaiting_echo) -> fenced(writing)';
  const x = executionOfLifecycle(from), y = executionOfLifecycle(to);
  const xk: ExecutionKind = x?.kind ?? 'none', yk: ExecutionKind = y?.kind ?? 'none';
  if (xk !== yk && !EXECUTION_EDGES[xk].includes(yk)) {
    // A message that is a steer again has no turn of its own.
    if (!(yk === 'none' && to.role === 'steer')) return `execution ${xk} -> ${yk}`;
  }
  if (x?.kind === 'settled' && y) {
    const user = x.finality === 'authoritative' && x.by !== 'provider';
    if (user && (y.kind !== 'settled' || y.by !== x.by)) return `execution settled(${x.by}) -> ${y.kind}`;
    // The provider's record of a cancelled turn gives way to the confirmed stop that caused it.
    const stopConfirmed = y.kind === 'settled' && y.by === 'user_stop' && x.by === 'provider' && x.outcome === 'cancelled';
    if (y.kind === 'running' && a.kind === 'unconfirmed_released' && a.proof !== 'turn_settled') return 'execution settled -> running after release';
    // T7: the CLI went on with the request under another id, which nothing can watch now; the driver's word about the old one no longer holds.
    const continued = y.kind === 'settled' && y.by === 'continued' && x.by === 'provider' && x.outcome !== 'completed';
    if (y.kind === 'settled' && x.finality === 'authoritative' && !stopConfirmed && !continued && (y.finality !== 'authoritative' || y.by !== x.by || y.outcome !== x.outcome)) {
      return `execution settled(${x.by}:${x.outcome}) -> settled(${y.by}:${y.outcome})`;
    }
  }
  if (a.kind === 'unconfirmed_released' && a.proof !== 'turn_settled' && (y?.kind === 'running' || y?.kind === 'unresolved') && x?.kind !== y.kind) {
    return `released input -> execution ${y.kind}`;
  }
  return undefined;
}
