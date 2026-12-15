import type { NativeRunDetails, NativeStatus, NativeWorkbenchEvent, Run, TerminalInfo } from '../../../../packages/contracts/src/index.js';
import { samePromptText } from '../../../../packages/contracts/src/prompt-match.js';
import type { NativeBackendTraits } from '../backends/types.js';
import { runFailure, UNSPECIFIED_NATIVE_RUN_FAILURE } from '../errors.js';
import type { IdentifiedSession } from '../session-identity.js';
import { redactSensitiveText } from '../settings/config-documents.js';
import { agree, bucketOfRun, executionOfLifecycle, lifecycleOf, shapeOf, steerTargetOf } from '../store/run-lifecycle.js';
import { endedBeforeStopRun, queueReleasedRun, releasedFromQueue, steerRun, unconfirmedLifecycle } from '../store/runs.js';
import type { TurnExecution } from '../../../../packages/contracts/src/run-lifecycle.js';
import type { RunEvent } from '../store/run-machine.js';
import { annotatedRun, steerFallbackPatch, stepRun, type StepContext } from '../store/run-step.js';
import { isAgentTerminal } from '../terminal/kinds.js';
import type { StopReceipt } from './stop-receipt.js';

/**
 * The session-level decision core (docs/TURN-LIFECYCLE.md §12.6, P2). What a conversation's runs make of an
 * observation (events the CLI wrote, a status it reported) is decided here as a pure step:
 * `reduce(state, event, clock)` reads the runs through `state.durable`, keeps what the actor remembers in
 * `state.memory`, takes the time from `clock`, and returns the writes it wants as `Effect`s, in the order the
 * handler wanted them. `actor-observations.ts` is the shell that gathers the inputs and applies the effects.
 *
 * A decision may read what an earlier decision of the same step wrote (a receipt that binds a turn, then an
 * outcome that finds its run by that turn). The shell applies the effects only after the step, so the core reads
 * through a `Ledger` that lays its own effects over what `durable` returns, computed with the same pure functions
 * the store writes with (`advance`, the patch merge, the release of an input retired by a handoff).
 */

/** How long an observed run waits on an idle CLI for its turn's end before it closes as unconfirmed (T4). */
export const IDLE_RECONCILE_MS = 60_000;
export const OUTCOME_MEMORY = 256;
/** Earlier ids of a run's turn kept on the run (T7): enough for a few re-sends, bounded against a looping CLI. */
const TURN_CHAIN_MEMORY = 8;

/** Time, as the core reads it: wall milliseconds, and a span that leaves out the time the process was suspended (T9). */
export interface Clock {
  now(): number;
  elapsedSince(at: number, now?: number): number;
}

/**
 * What the shell reads from the store before it hands a message to the core. It is a port to the store, not a
 * second copy of it: every read is lazy and answers as the store does (a missing run or session throws).
 */
export interface DurableView {
  readonly sessionId: string;
  readonly idleReconcileMs: number;
  getSession(sessionId: string): IdentifiedSession;
  /** Whether the backend takes input through a protocol driver. */
  hasDriverSend(): boolean;
  /** The provider's status now; throws as the provider's read does. */
  providerStatus(sessionId: string): NativeStatus;
  getRun(id: string): Run;
  findRunByCommand(sessionId: string, commandId: string): Run | undefined;
  findRunByNativeMessage(sessionId: string, nativeMessageId: string): Run | undefined;
  /** In the order the runs were created. */
  findRunsByNativeTurn(sessionId: string, nativeSessionId: string, turnId: string): readonly Run[];
  listActiveRuns(sessionId: string): readonly Run[];
  listReconcilableRuns(sessionId: string): readonly Run[];
  listRecentNativeRuns(sessionId: string, limit: number): readonly Run[];
  /** The conversation's run ids in the order they were created; read only to place a run an effect of this step touched. */
  runOrder(sessionId: string): readonly string[];
  terminal(id: string): TerminalInfo | undefined;
  stopReceipts(sessionId: string): readonly StopReceipt[];
  /** Runs created before this are read into the lifecycle model on a best effort (`store/runs.ts#LIFECYCLE_MODEL_SINCE`). */
  lifecycleModelSince(): string | undefined;
  traits(backendId: string | undefined): NativeBackendTraits;
}

/** What the actor remembers between messages, as plain data. The core never changes what it is given; it returns the next. */
export interface ActorMemory {
  readonly idleSince: ReadonlyMap<string, number>;
  readonly pendingSteerOutcomes: ReadonlyMap<string, NativeWorkbenchEvent>;
  readonly pendingTurnOutcomes: ReadonlyMap<string, NativeWorkbenchEvent>;
  readonly turnOutcomeRevisions: ReadonlyMap<string, number>;
  /** Turns whose end this conversation has heard (bounded): a status still naming one as running lags behind it. */
  readonly heardEnds: ReadonlySet<string>;
  /**
   * Continuations heard (bounded), the old turn's key to the new id: what a status still naming the old id is about,
   * also when no run was bound to it yet (T7).
   */
  readonly continuedTurns: ReadonlyMap<string, string>;
  /** A stop is in progress. */
  readonly interrupting: boolean;
  /** The runs the stop in progress set out to end. */
  readonly stopTargets: { has(runId: string): boolean };
}

export interface MachineState { readonly durable: DurableView; readonly memory: ActorMemory }

export type MachineEvent =
  | { type: 'events'; events: NativeWorkbenchEvent[] }
  | { type: 'status'; status: NativeStatus; recheckDelivery?: boolean }
  /**
   * The wake looked at a run whose input was written and has no receipt yet (`run` as the caller listed it). Past the
   * confirmation window it is unconfirmed, unless the CLI visibly works on it.
   */
  | { type: 'delivery_check'; run: Run; at: number; confirmationMs: number };

export type Effect =
  /** `Store.applyRunEvent`. Emitted only for an event the run's lifecycle takes (or the store is to refuse and report). */
  | { type: 'run_event'; runId: string; event: RunEvent; native: Partial<NativeRunDetails>; run: Partial<Run>;
    /** `shapeOf` the lifecycle the store is expected to make of it; undefined when it is expected to refuse the write. */
    expect: string | undefined }
  /** `Store.annotateNativeRun`. */
  | { type: 'annotate'; runId: string; native: Partial<NativeRunDetails>; run?: Partial<Run>; expect: 'applied' | 'refused' }
  /** A steer goes on as the next message (the actor also drops its retry mark). */
  | { type: 'requeue_steer'; runId: string; /** Whether the run is expected to move. */ expect: boolean }
  | { type: 'wake_soon' }
  | { type: 'session_activity'; sessionId: string }
  /**
   * Release the steers whose target turn is over. Whether a turn is over reads the other runs of the conversation
   * through the store's own query (`Store.isSteerTargetTurnEnded`), so the shell decides it against the store after
   * every effect before this one has been applied.
   */
  | { type: 'release_ended_steers'; status?: NativeStatus };

export interface Reduced {
  state: MachineState;
  effects: Effect[];
  /** A read the step made threw. The effects before it are still to be applied, and the error is then the shell's to raise. */
  failure?: { error: unknown };
}

export const isTurnOutcome = (event: NativeWorkbenchEvent) => ['run_completed', 'run_failed', 'run_cancelled', 'native_turn_reopened'].includes(event.type);
export const outcomeRevision = (event: NativeWorkbenchEvent): number => Number.isSafeInteger(event.data.outcomeRevision) && Number(event.data.outcomeRevision) > 0 ? Number(event.data.outcomeRevision) : 1;
export const turnKey = (nativeSessionId: string, turnId: string): string => JSON.stringify([nativeSessionId, turnId]);
const turnOf = (event: NativeWorkbenchEvent) => event.type === 'native_input_receipt' && typeof event.data.targetTurnId === 'string' ? event.data.targetTurnId : event.nativeTurnId;

/** Whether the CLI answers this run in its own pane: the provider's verdict when it gave one, else a leading `/`. */
export function isSlashCommand(native: NonNullable<Run['native']>): boolean {
  return native.slashCommand ?? native.input.text.trimStart().startsWith('/');
}

/** A replayable native outcome may refine lost-result recovery, never a user's resolution. */
export function canApplyTurnOutcome(run: Run): boolean {
  // A received steer whose target closed keeps how that turn ended only in its older fields, which an outcome may still
  // refine; its lifecycle has nothing more to change (`target_ended` leaves it as it is).
  if (closedSteer(run)) return legacyCanApplyTurnOutcome(run);
  return agree('native/session-machine.canApplyTurnOutcome', legacyCanApplyTurnOutcome(run), turnOutcomeApplies(run));
}

const closedSteer = (run: Run): boolean => {
  const life = lifecycleOf(run);
  return life?.role === 'steer' && life.ingress.kind === 'delivered' && !life.target.open;
};

type Settled = Extract<TurnExecution, { kind: 'settled' }>;

const settledOf = (run: Run): Settled | undefined => {
  const life = lifecycleOf(run);
  const execution = life && executionOfLifecycle(life);
  return execution?.kind === 'settled' ? execution : undefined;
};

/**
 * Whether a turn's outcome may still settle or refine this run: written (an unwritten input started no turn), not
 * withdrawn, refused or let go by the user or a confirmed stop, and, if its turn is settled, settled by a guess. A
 * steer: on its way, unconfirmed short of its target's stop, or received with its target open.
 */
function turnOutcomeApplies(run: Run): boolean {
  const life = lifecycleOf(run);
  if (!life) return false;
  const { ingress } = life;
  if (ingress.kind === 'queued' || ingress.kind === 'preparing' || ingress.kind === 'aborted') return false;
  if (life.role === 'steer') {
    if (ingress.kind === 'delivered') return Boolean(life.target.open);
    if (ingress.kind === 'unconfirmed_released') return ingress.cause !== 'target_stopped' && ingress.proof !== 'stop_confirmed' && ingress.proof !== 'turn_settled';
    return ingress.kind === 'fenced' || ingress.cause !== 'target_stopped';
  }
  const execution = executionOfLifecycle(life);
  if (execution?.kind === 'settled') return execution.finality === 'inferred';
  if (execution) return true;
  return ingress.kind !== 'unconfirmed_released' || ingress.proof !== 'stop_confirmed' && ingress.proof !== 'turn_settled';
}

function legacyCanApplyTurnOutcome(run: Run): boolean {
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

/** Whether a status has followed this run's turn: now (`turnNamedAt`), or by a hook before every run waited for its end. */
export const turnFollowed = (run: Run): boolean =>
  run.native?.timings?.turnNamedAt !== undefined || run.native?.expectsTurnOutcome === true || steerRun(run, 'native/session-machine.turnFollowed');

/** A run's turn ids, the current one first: a stop or an end naming an earlier one is about the same request (T7). */
export const turnChain = (run: Run): string[] =>
  [...(run.native?.nativeTurnId ? [run.native.nativeTurnId] : []), ...(run.native?.previousTurnIds ?? [])];

export function matchingTerminalIn(read: Pick<DurableView, 'getSession' | 'terminal'>, run: Run): TerminalInfo | undefined {
  const details = run.native;
  if (!details?.terminalId) return undefined;
  const session = read.getSession(run.sessionId);
  const linkedSessionId = session.nativeSessionId;
  const expectedSessionId = details.nativeSessionId;
  if (session.kind !== 'native' || session.terminalId !== details.terminalId || (expectedSessionId && linkedSessionId !== expectedSessionId)) return undefined;
  const terminal = read.terminal(details.terminalId);
  if (!terminal || terminal.id !== details.terminalId || terminal.projectId !== session.projectId || !isAgentTerminal(terminal) || terminal.sessionId !== session.id) return undefined;
  return terminal;
}

export function turnOutcomeScope(read: Pick<DurableView, 'getSession' | 'findRunByCommand'>, sessionId: string, event: NativeWorkbenchEvent): { key: string; nativeSessionId: string; turnId: string } | undefined {
  if (event.sessionId !== sessionId || !event.nativeTurnId) return undefined;
  const command = typeof event.data.commandId === 'string' ? read.findRunByCommand(sessionId, event.data.commandId) : undefined;
  const nativeSessionId = typeof event.data.nativeSessionId === 'string' ? event.data.nativeSessionId
    : command?.native?.nativeSessionId;
  const session = read.getSession(sessionId);
  if (!nativeSessionId || nativeSessionId !== session.nativeSessionId) return undefined;
  if (command?.native && ((command.native.nativeSessionId ?? nativeSessionId) !== nativeSessionId
    || command.native.nativeTurnId && command.native.nativeTurnId !== event.nativeTurnId)) return undefined;
  return { key: turnKey(nativeSessionId, event.nativeTurnId), nativeSessionId, turnId: event.nativeTurnId };
}

/** Copy-on-first-touch over the memory the step was given: a field the step never touches is returned as it came. */
class Scratch {
  private readonly fields: { -readonly [K in keyof ActorMemory]: ActorMemory[K] };
  private readonly copied = new Set<string>();
  constructor(memory: ActorMemory) { this.fields = { ...memory }; }
  private map<V>(key: 'idleSince' | 'pendingSteerOutcomes' | 'pendingTurnOutcomes' | 'turnOutcomeRevisions' | 'continuedTurns'): Map<string, V> {
    if (!this.copied.has(key)) { this.copied.add(key); (this.fields as Record<string, unknown>)[key] = new Map(this.fields[key] as ReadonlyMap<string, V>); }
    return this.fields[key] as Map<string, V>;
  }
  private set(key: 'heardEnds'): Set<string> {
    if (!this.copied.has(key)) { this.copied.add(key); this.fields[key] = new Set(this.fields[key]); }
    return this.fields[key] as Set<string>;
  }
  get idleSince() { return this.map<number>('idleSince'); }
  get pendingSteerOutcomes() { return this.map<NativeWorkbenchEvent>('pendingSteerOutcomes'); }
  get pendingTurnOutcomes() { return this.map<NativeWorkbenchEvent>('pendingTurnOutcomes'); }
  get turnOutcomeRevisions() { return this.map<number>('turnOutcomeRevisions'); }
  get continuedTurns() { return this.map<string>('continuedTurns'); }
  get heardEnds() { return this.set('heardEnds'); }
  get interrupting(): boolean { return this.fields.interrupting; }
  isStopTarget(runId: string): boolean { return this.fields.stopTargets.has(runId); }
  result(): ActorMemory { return { ...this.fields }; }
}

/**
 * The runs as this step has left them: what `durable` says, with the effects the step has produced laid over it.
 * It computes a run's next value with the functions the store writes with (`store/run-step.ts`), so that applying the
 * effects to the store in order yields the runs read here; each effect carries what the store is expected to make of it.
 * An event the run's lifecycle does not take leaves no effect and no change.
 */
class Ledger {
  private readonly overlay = new Map<string, Run>();
  private order: Map<string, number> | undefined;

  constructor(private readonly view: DurableView, private readonly clock: Clock, private readonly effects: Effect[]) {}

  private iso(): string { return new Date(this.clock.now()).toISOString(); }

  getSession(id: string): IdentifiedSession { return this.view.getSession(id); }
  terminal(id: string): TerminalInfo | undefined { return this.view.terminal(id); }
  getRun(id: string): Run { return this.overlay.get(id) ?? this.view.getRun(id); }
  findRunByCommand(sessionId: string, commandId: string): Run | undefined {
    const run = this.view.findRunByCommand(sessionId, commandId);
    return run && (this.overlay.get(run.id) ?? run);
  }
  findRunByNativeMessage(sessionId: string, nativeMessageId: string): Run | undefined {
    const matches = (run: Run) => run.sessionId === sessionId && run.native?.nativeMessageId === nativeMessageId;
    const base = this.view.findRunByNativeMessage(sessionId, nativeMessageId);
    const candidates = this.merged(sessionId, base ? [base] : [], matches);
    return candidates.at(-1);
  }
  findRunsByNativeTurn(sessionId: string, nativeSessionId: string, turnId: string): Run[] {
    return this.merged(sessionId, this.view.findRunsByNativeTurn(sessionId, nativeSessionId, turnId),
      run => run.sessionId === sessionId && run.native?.nativeSessionId === nativeSessionId && run.native.nativeTurnId === turnId);
  }
  listActiveRuns(sessionId: string): Run[] {
    return this.merged(sessionId, this.view.listActiveRuns(sessionId), run => bucketOfRun(run) === 'active');
  }
  listReconcilableRuns(sessionId: string): Run[] {
    return this.merged(sessionId, this.view.listReconcilableRuns(sessionId), run => bucketOfRun(run) === 'reconcilable');
  }
  listRecentNativeRuns(sessionId: string, limit: number): Run[] {
    return this.view.listRecentNativeRuns(sessionId, limit).map(run => this.overlay.get(run.id) ?? run);
  }

  /** `base` as the step has changed it, plus the runs it changed into `matches`, all in creation order. */
  private merged(sessionId: string, base: readonly Run[], matches: (run: Run) => boolean): Run[] {
    const seen = new Set<string>();
    const out: Run[] = [];
    for (const run of base) {
      seen.add(run.id);
      const latest = this.overlay.get(run.id) ?? run;
      if (matches(latest)) out.push(latest);
    }
    const extra = [...this.overlay.values()].filter(run => run.sessionId === sessionId && !seen.has(run.id) && matches(run));
    if (!extra.length) return out;
    const order = this.order ??= new Map(this.view.runOrder(sessionId).map((id, index) => [id, index]));
    return [...out, ...extra].sort((a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity));
  }

  private stepContext(current: Run): StepContext {
    return { now: this.iso(), session: () => this.view.getSession(current.sessionId), modelSince: () => this.view.lifecycleModelSince() };
  }

  /** `Store.applyRunEvent`: the run it becomes, or undefined when the event does not apply or the store refuses the edge. */
  apply(runId: string, event: RunEvent, nativePatch: Partial<NativeRunDetails> = {}, runPatch: Partial<Run> = {}): Run | undefined {
    const current = this.getRun(runId);
    const step = stepRun(current, event, nativePatch, runPatch, this.stepContext(current));
    if (!step) return undefined;
    // An edge the store refuses is still asked of it, so that it reports.
    const taken = !step.illegal || step.older;
    this.effects.push({ type: 'run_event', runId, event, native: nativePatch, run: runPatch, expect: taken ? shapeOf(lifecycleOf(step.run)!) : undefined });
    if (!taken) return undefined;
    this.overlay.set(runId, step.run);
    return step.run;
  }

  /** `Store.requeueSteer`: the steer goes on as the next message. */
  requeueSteer(runId: string): void {
    const current = this.getRun(runId);
    const fallback = steerFallbackPatch(current, this.clock.now(), false);
    const step = fallback && stepRun(current, fallback.event, fallback.native, fallback.run, this.stepContext(current));
    const moves = Boolean(step && (!step.illegal || step.older));
    if (step && moves) this.overlay.set(runId, step.run);
    // The actor drops the run's retry mark whether or not the run moves, so the effect is not conditional on it.
    this.effects.push({ type: 'requeue_steer', runId, expect: moves });
  }

  /** `Store.annotateNativeRun`: data only; a patch that reads as another state is refused (and reported by the store). */
  annotate(runId: string, nativePatch: Partial<NativeRunDetails>, runPatch: Partial<Run> = {}): void {
    const current = this.getRun(runId);
    const result = annotatedRun(current, nativePatch, runPatch, this.stepContext(current));
    if (!result) return;
    this.effects.push({ type: 'annotate', runId, native: nativePatch, run: runPatch, expect: 'refused' in result ? 'refused' : 'applied' });
    if (!('refused' in result)) this.overlay.set(runId, result.run);
  }
}

interface Ctx {
  readonly sessionId: string;
  readonly view: DurableView;
  readonly clock: Clock;
  readonly mem: Scratch;
  readonly ledger: Ledger;
  readonly effects: Effect[];
}

/**
 * A status named this run's own turn: proof that the provider's turn ids are the ones its runs are bound to, kept on
 * the Run (`timings.turnNamedAt`) so it survives a restart. Only such runs can be superseded by a later named turn.
 */
function noteActiveTurn(c: Ctx, status: NativeStatus): void {
  const target = status.activeTurn;
  if (!target) return;
  for (const run of c.ledger.findRunsByNativeTurn(c.sessionId, target.nativeSessionId, target.turnId)) {
    const native = run.native;
    if (!native || native.timings?.turnNamedAt !== undefined
      || endedBeforeStopRun(run, 'native/session-machine.noteActiveTurn.ended')) continue;
    c.ledger.annotate(run.id, { timings: { ...native.timings, turnNamedAt: c.clock.now() } });
  }
}

/**
 * T5 (docs/TURN-LIFECYCLE.md): evidence about a run is evidence about its own turn. An event or status naming another
 * turn says nothing about it — typically the turn stopped just before it, still flushing output or lagging in a status.
 * A run is written at most once, so its write fence already marks the attempt: evidence counts only after it.
 */
function ownTurn(c: Ctx, run: Run, turnId: string | undefined, nativeSessionId?: string, ownerRunId?: string): boolean {
  const native = run.native!;
  if (!turnId) return true;
  if (native.nativeTurnId) return turnId === native.nativeTurnId && (!nativeSessionId || !native.nativeSessionId || nativeSessionId === native.nativeSessionId);
  if (ownerRunId) return ownerRunId === run.id || ownerRunId === native.ownerRunId;
  const chat = nativeSessionId ?? native.nativeSessionId ?? c.ledger.getSession(run.sessionId).nativeSessionId;
  // An unbound run takes no evidence from a turn already over: it is the one stopped before it, even with no run bound.
  if (chat && c.mem.heardEnds.has(turnKey(chat, turnId))) return false;
  return !chat || !c.ledger.findRunsByNativeTurn(run.sessionId, chat, turnId).some(other => other.id !== run.id);
}

/** When the run crossed its write fence; its creation for a run from before that was recorded. */
const writtenAt = (run: Run): number => run.native?.timings?.dispatchAt ?? run.native?.timings?.inputSentAt ?? Date.parse(run.createdAt);

/**
 * A status naming this turn as running lags behind it: one of our earlier messages started it, or its end was heard.
 * The second covers a stopped message the CLI recorded after its run was settled, so no run is bound to its turn.
 */
function earlierTurn(c: Ctx, run: Run, target: NonNullable<NativeStatus['activeTurn']>): boolean {
  if (c.mem.heardEnds.has(turnKey(target.nativeSessionId, target.turnId))) return true;
  // An id this run's request had before the CLI went on with it (T7): a status naming it lags behind the new one.
  if (run.native?.nativeSessionId === target.nativeSessionId && run.native.previousTurnIds?.includes(target.turnId)) return true;
  if (run.native?.nativeTurnId) {
    let id: string | undefined = target.turnId;
    for (let hop = 0; id && hop < TURN_CHAIN_MEMORY; hop++) {
      id = c.mem.continuedTurns.get(turnKey(target.nativeSessionId, id));
      if (id === run.native.nativeTurnId) return true;
    }
  }
  let owners: Run[];
  if (target.ownerRunId) {
    try { owners = [c.ledger.getRun(target.ownerRunId)]; } catch { owners = []; }
  } else owners = c.ledger.findRunsByNativeTurn(run.sessionId, target.nativeSessionId, target.turnId);
  // Written before this run, not created before it: Send now and a restarted steer write later-created runs first.
  return owners.some(other => other.id !== run.id && other.id !== run.native?.ownerRunId && writtenAt(other) <= writtenAt(run));
}

/** A steer has no turn of its own: what ends its target's turn closes it. */
const turnOver = (run: Run, event: RunEvent): RunEvent => steerRun(run, 'native/session-machine.turnOver') ? { type: 'target_ended' } : event;

function replayTurnOutcome(c: Ctx, run: Run): void {
  const native = run.native;
  if (!native || steerRun(run, 'native/session-machine.replayTurnOutcome') || !native.nativeMessageId || !native.nativeSessionId || !native.nativeTurnId) return;
  const key = turnKey(native.nativeSessionId, native.nativeTurnId);
  const outcome = c.mem.pendingTurnOutcomes.get(key);
  if (!outcome) return;
  c.mem.pendingTurnOutcomes.delete(key);
  // Nested, not queued behind the rest of the batch: what the replay settles is read by what follows it.
  observe(c, { type: 'events', events: [outcome] });
}

/** Take all correction evidence before receipts can replay cached outcomes from this batch. */
function reconcileTurnCorrections(c: Ctx, events: NativeWorkbenchEvent[]): void {
  const { ledger, mem, sessionId } = c;
  const newest = new Map<string, { nativeSessionId: string; turnId: string; revision: number; type: string; error?: string; reopenedRevision?: number }>();
  for (const event of events) {
    if (!isTurnOutcome(event)) continue;
    const scope = turnOutcomeScope(ledger, sessionId, event);
    if (!scope) continue;
    const revision = outcomeRevision(event);
    const previous = newest.get(scope.key);
    const reopenedRevision = Math.max(previous?.reopenedRevision ?? 0, event.type === 'native_turn_reopened' ? revision : 0);
    const error = typeof event.data.error === 'string' ? event.data.error : typeof event.data.reason === 'string' ? event.data.reason : undefined;
    if (revision > (previous?.revision ?? 0)) newest.set(scope.key, { ...scope, revision, type: event.type, ...(error ? { error } : {}), ...(reopenedRevision ? { reopenedRevision } : {}) });
    else if (previous && reopenedRevision) previous.reopenedRevision = reopenedRevision;
  }
  for (const [key, correction] of newest) {
    const previousRevision = mem.turnOutcomeRevisions.get(key) ?? 1;
    if (correction.revision <= previousRevision) continue;
    mem.turnOutcomeRevisions.delete(key);
    mem.turnOutcomeRevisions.set(key, correction.revision);
    if (mem.turnOutcomeRevisions.size > OUTCOME_MEMORY) mem.turnOutcomeRevisions.delete(mem.turnOutcomeRevisions.keys().next().value!);
    mem.pendingTurnOutcomes.delete(key);
    for (const run of ledger.findRunsByNativeTurn(sessionId, correction.nativeSessionId, correction.turnId)) {
      mem.pendingSteerOutcomes.delete(run.id);
      const native = run.native!;
      const steer = steerRun(run, 'native/session-machine.reconcileTurnCorrections.steer');
      // How a steer's closed target ended is kept only in its older fields (see `canApplyTurnOutcome`): those decide for it.
      const check = <T>(label: string, legacy: T, modelled: T): T => steer ? legacy : agree(label, legacy, modelled);
      const turnEnd = settledOf(run);
      const providerSaid = turnEnd?.finality === 'authoritative' && turnEnd.by === 'provider' ? turnEnd.outcome : undefined;
      const matches = check('native/session-machine.reconcileTurnCorrections.matches',
        correction.type === 'run_completed' && run.state === 'completed' && native.stage === 'completed'
        || correction.type === 'run_failed' && run.state === 'failed' && native.stage === 'provider_failed'
        || correction.type === 'run_cancelled' && run.state === 'interrupted' && native.stage === 'provider_cancelled',
        providerSaid !== undefined && providerSaid === ({ run_completed: 'completed', run_failed: 'failed', run_cancelled: 'cancelled' } as Record<string, string>)[correction.type]);
      if (matches && run.error === correction.error) continue;
      if (matches && correction.type === 'run_failed' && correction.error
        && (!run.error || run.error === UNSPECIFIED_NATIVE_RUN_FAILURE)) {
        ledger.annotate(run.id, {}, { error: redactSensitiveText(correction.error).slice(0, 1000) });
        continue;
      }
      // A turn the CLI dropped unrecorded is settled as unknown; the driver's later word about it corrects that too.
      const cancellation = correction.type !== 'run_cancelled' && check('native/session-machine.reconcileTurnCorrections.cancellation',
        run.state === 'interrupted' && native.delivery === 'cancelled' && (native.stage === 'provider_cancelled' || native.stage === 'turn_outcome_unknown'),
        providerSaid === 'cancelled' || guessedEnd(turnEnd));
      const retracted = (correction.reopenedRevision ?? 0) > previousRevision && check('native/session-machine.reconcileTurnCorrections.retracted',
        run.state === 'failed' && native.delivery === 'failed' && native.stage === 'provider_failed'
          || run.state === 'completed' && native.delivery === 'observed' && native.stage === 'completed',
        providerSaid === 'failed' || providerSaid === 'completed');
      if ((!cancellation && !retracted) || queueReleasedRun(run, 'native/session-machine.reconcileTurnCorrections.released')) continue;
      if (stoppedTurn(c, correction.nativeSessionId, [correction.turnId, ...turnChain(run)])) continue;
      mem.idleSince.delete(run.id);
      const { completedAt: _completed, interruptedAt: _interrupted, ...timings } = native.timings ?? {};
      // A turn that runs was started by this input, echo or not: it is received, and the echo still names its message.
      ledger.apply(run.id, steer ? { type: 'target_reopened' } : { type: 'reopened' },
        { delivery: 'observed', stage: 'executing', timings }, { state: 'running', error: undefined });
    }
  }
}

/** The core's own guess at a turn's end: idle, superseded by another named turn, or continued under a new id. */
const guessedEnd = (settled: Settled | undefined): boolean =>
  settled?.finality === 'inferred' && (settled.by === 'idle' || settled.by === 'superseded' || settled.by === 'continued');

/** Received, and its turn (a steer's target turn) still running. */
function receivedRunning(run: Run): boolean {
  const life = lifecycleOf(run);
  if (life?.ingress.kind !== 'delivered') return false;
  return life.role === 'steer' ? Boolean(life.target.open) : executionOfLifecycle(life)?.kind === 'running';
}

function reconcileIdleRun(c: Ctx, runId: string, status: NativeStatus): void {
  const { ledger, mem } = c;
  const current = ledger.getRun(runId);
  const claimed = status.activeTurn;
  const staleClaim = claimed !== undefined && (claimed.turnId === current.native?.nativeTurnId
    && (current.native?.nativeSessionId === undefined || claimed.nativeSessionId === current.native.nativeSessionId)
    || current.native !== undefined && earlierTurn(c, current, claimed));
  if (status.phase !== 'idle' || (claimed && !staleClaim) || !current.native || !agree('native/session-machine.reconcileIdleRun.running',
    current.native.delivery === 'observed' && current.state === 'running', receivedRunning(current)) || mem.interrupting) {
    mem.idleSince.delete(runId);
    return;
  }
  const since = mem.idleSince.get(runId) ?? c.clock.now();
  mem.idleSince.set(runId, since);
  if (c.clock.elapsedSince(since) < c.view.idleReconcileMs) return;
  mem.idleSince.delete(runId);
  const at = c.clock.now();
  const closed = ledger.apply(runId, turnOver(current, { type: 'guessed', by: 'idle', at }), {
    delivery: 'cancelled', stage: 'turn_outcome_unknown', timings: { ...current.native?.timings, interruptedAt: at },
  }, { state: 'interrupted', ...runFailure('RUN_OUTCOME_UNCONFIRMED', { reason: 'idle' }) });
  if (closed) c.effects.push({ type: 'wake_soon' });
}

function noteHeardEnd(c: Ctx, event: NativeWorkbenchEvent): void {
  if (!isTurnOutcome(event) || !event.nativeTurnId) return;
  let chat = typeof event.data.nativeSessionId === 'string' ? event.data.nativeSessionId : undefined;
  if (!chat) { try { chat = c.ledger.getSession(c.sessionId).nativeSessionId; } catch { return; } }
  if (!chat) return;
  const key = turnKey(chat, event.nativeTurnId);
  c.mem.heardEnds.delete(key);
  if (event.type === 'native_turn_reopened') return;
  c.mem.heardEnds.add(key);
  if (c.mem.heardEnds.size > OUTCOME_MEMORY) c.mem.heardEnds.delete(c.mem.heardEnds.values().next().value!);
}

/** The user stopped one of these turns: its end is the user's, and no later evidence reopens it. */
function stoppedTurn(c: Ctx, nativeSessionId: string, turnIds: readonly string[]): boolean {
  return c.view.stopReceipts(c.sessionId)
    .some(receipt => (!receipt.streamed || receipt.attempted && receipt.result !== 'rejected')
      && receipt.request.nativeSessionId === nativeSessionId && receipt.request.turnId !== undefined && turnIds.includes(receipt.request.turnId));
}

/**
 * T8: an outcome that is a guess, or a driver's word about a request the CLI went on with, gives way to evidence
 * that the turn runs on. A user's stop, a released queue fence and every outcome the CLI itself recorded do not.
 */
function reopenable(run: Run, by: 'any_end' | 'guess'): boolean {
  const native = run.native;
  if (!native || !native.nativeSessionId || !native.nativeTurnId) return false;
  const stages = by === 'guess' ? ['turn_outcome_unknown'] : ['provider_cancelled', 'provider_failed', 'turn_outcome_unknown', 'runtime_exit'];
  const legacy = !native.intent && !native.queueReleasedAt && (run.state === 'interrupted' && ['cancelled', 'uncertain'].includes(native.delivery) && stages.includes(native.stage ?? '')
    || run.state === 'failed' && native.delivery === 'failed' && stages.includes(native.stage ?? ''));
  return agree(`native/session-machine.reopenable.${by}`, legacy, reopenableLifecycle(run, by));
}

/**
 * A message whose turn's end may give way: a guess (`guess`), or also the provider's cancelled or failed verdict and
 * a lost runtime (`any_end`). Its queue fence still held, received or settled with its turn.
 */
function reopenableLifecycle(run: Run, by: 'any_end' | 'guess'): boolean {
  const life = lifecycleOf(run);
  if (life?.role !== 'message' || releasedFromQueue(life)) return false;
  const { ingress } = life;
  if (ingress.kind === 'unconfirmed_released' && ingress.proof !== 'turn_settled') return false;
  if (ingress.kind === 'unconfirmed_blocking') return by === 'any_end' && (ingress.cause === 'runtime_exit' || ingress.cause === 'connection_lost' || ingress.cause === 'server_restart');
  // Received, or settled with its turn before any receipt: how that turn ended decides.
  if (ingress.kind !== 'delivered' && ingress.kind !== 'unconfirmed_released') return false;
  const execution = executionOfLifecycle(life);
  if (execution?.kind === 'unresolved') return by === 'any_end' && execution.cause === 'runtime_lost';
  if (execution?.kind !== 'settled') return false;
  if (guessedEnd(execution)) return true;
  return by === 'any_end' && (execution.finality === 'inferred' ? execution.by === 'runtime_exit'
    : execution.by === 'provider' && (execution.outcome === 'cancelled' || execution.outcome === 'failed'));
}

/**
 * A stop is in progress, or a later message is on its way or was written: the CLI was free for it, so evidence that this run's request went on
 * is older than that. One turn runs at a time; the late evidence rebinds the run but does not run it again.
 */
function overtaken(c: Ctx, run: Run): boolean {
  // A stop in progress ends whatever runs; it settles the runs it found, not one reopened under it.
  if (c.mem.interrupting) return true;
  const recent = c.ledger.listRecentNativeRuns(run.sessionId, 50);
  // A run this far back has been followed by plenty.
  if (!recent.some(other => other.id === run.id)) return true;
  // Written after it, not created after it: Send now and a restarted steer write later-created runs first.
  return recent.some(other => other.id !== run.id && other.native && !steerRun(other, 'native/session-machine.overtaken.steer')
    && (agree('native/session-machine.overtaken.preparing', other.native.delivery === 'preparing', lifecycleOf(other)?.ingress.kind === 'preparing')
      || (other.native.timings?.dispatchAt !== undefined || other.native.timings?.inputSentAt !== undefined) && writtenAt(other) > writtenAt(run)));
}

function reopen(c: Ctx, run: Run, patch: Partial<NonNullable<Run['native']>> = {}): void {
  const native = run.native!;
  const { completedAt: _completed, interruptedAt: _interrupted, ...timings } = native.timings ?? {};
  c.mem.idleSince.delete(run.id);
  // Received, echo or not: the turn that runs is this input's.
  c.ledger.apply(run.id, { type: 'reopened' }, { ...patch, delivery: 'observed', stage: 'executing', diagnostic: undefined, timings }, { state: 'running', error: undefined });
}

/**
 * T7: the CLI went on with a turn's request under a new id. Every run bound to the old id follows it; a run the old
 * id's end settled by a guess or a driver's verdict runs again, since the request evidently did not stop.
 */
function continueTurn(c: Ctx, event: NativeWorkbenchEvent): void {
  const { ledger, mem, sessionId } = c;
  const previous = typeof event.data.previousTurnId === 'string' ? event.data.previousTurnId : undefined;
  const turnId = event.nativeTurnId;
  if (event.sessionId !== sessionId || !previous || !turnId || previous === turnId) return;
  const session = ledger.getSession(sessionId);
  const chat = typeof event.data.nativeSessionId === 'string' ? event.data.nativeSessionId : session.nativeSessionId;
  if (!chat || chat !== session.nativeSessionId) return;
  mem.heardEnds.delete(turnKey(chat, turnId));
  const key = turnKey(chat, previous);
  mem.continuedTurns.delete(key);
  mem.continuedTurns.set(key, turnId);
  if (mem.continuedTurns.size > OUTCOME_MEMORY) mem.continuedTurns.delete(mem.continuedTurns.keys().next().value!);
  for (const run of ledger.findRunsByNativeTurn(sessionId, chat, previous)) {
    const native = run.native!;
    const stopped = stoppedTurn(c, chat, [turnId, ...turnChain(run)]);
    const previousTurnIds = [...(native.previousTurnIds ?? []).filter(id => id !== previous && id !== turnId), previous].slice(-TURN_CHAIN_MEMORY);
    const patch = { nativeTurnId: turnId, previousTurnIds };
    if (stopped || !reopenable(run, 'any_end')) {
      ledger.annotate(run.id, patch);
    } else if (!overtaken(c, run) || mem.isStopTarget(run.id)) {
      // Also under a stop aimed at this very run: the CLI went on with the request the stop was to end. The run runs
      // again, and the stop settles it as one of the runs it found, or fails and leaves it running.
      reopen(c, run, patch);
    } else {
      // What was said of the old id no longer holds, and the new one cannot be watched now: the outcome is unknown,
      // which the new id's end, or a status naming it, still corrects.
      mem.idleSince.delete(run.id);
      const at = native.timings?.interruptedAt ?? c.clock.now();
      ledger.apply(run.id, { type: 'guessed', by: 'continued', at }, {
        ...patch, delivery: 'cancelled', stage: 'turn_outcome_unknown', timings: { ...native.timings, interruptedAt: at },
      }, { state: 'interrupted', ...runFailure('RUN_OUTCOME_UNCONFIRMED', { reason: 'continued' }) });
    }
    replayTurnOutcome(c, ledger.getRun(run.id));
  }
}

/**
 * T8: a status naming a turn as running is the evidence a guessed end lacked. Only the core's own guesses reopen
 * this way; an end a driver reported is retracted by the driver (`turnReopened`) or by a continuation.
 */
function reopenNamedTurn(c: Ctx, status: NativeStatus): void {
  const target = status.activeTurn;
  if (!target || (status.phase !== 'busy' && status.phase !== 'attention')) return;
  if (c.mem.heardEnds.has(turnKey(target.nativeSessionId, target.turnId))) return;
  if (c.ledger.getSession(c.sessionId).nativeSessionId !== target.nativeSessionId) return;
  for (const run of c.ledger.findRunsByNativeTurn(c.sessionId, target.nativeSessionId, target.turnId)) {
    if (target.ownerRunId && target.ownerRunId !== run.id) continue;
    if (!reopenable(run, 'guess')) continue;
    if (stoppedTurn(c, target.nativeSessionId, turnChain(run))) continue;
    if (!overtaken(c, run)) reopen(c, run);
  }
}

/** A driver receipt can name a new request while the fence still binds the original one. */
function settleFencedSteerReceipt(c: Ctx, event: NativeWorkbenchEvent): void {
  const { ledger, mem, sessionId } = c;
  const commandId = typeof event.data.commandId === 'string' ? event.data.commandId : undefined;
  const run = commandId ? ledger.findRunByCommand(sessionId, commandId) : undefined;
  const native = run?.native;
  const chat = native?.nativeSessionId;
  const turn = event.nativeTurnId;
  const life = run && lifecycleOf(run);
  const recoveringFallback = Boolean(native) && agree('native/session-machine.settleFencedSteerReceipt.fallback',
    native?.intent === undefined && native?.timings?.fallbackAt !== undefined && ['queued', 'preparing'].includes(native.delivery),
    life?.role === 'message' && life.sentOn === true && (life.ingress.kind === 'queued' || life.ingress.kind === 'preparing'));
  const steer = Boolean(run) && steerRun(run!, 'native/session-machine.settleFencedSteerReceipt.steer');
  const proofRequired = agree('native/session-machine.settleFencedSteerReceipt.proof', Boolean(native?.inputReleaseProofRequired),
    Boolean(life && 'releaseProofRequired' in life && life.releaseProofRequired));
  if (!run || !native || !(steer || recoveringFallback) || !proofRequired
    || native.nativeMessageId || queueReleasedRun(run, 'native/session-machine.settleFencedSteerReceipt.released') || !chat || !turn
    || (!recoveringFallback && !agree('native/session-machine.settleFencedSteerReceipt.written', ['dispatching', 'input_sent', 'uncertain'].includes(native.delivery),
      life?.ingress.kind === 'fenced' || life?.ingress.kind === 'unconfirmed_blocking'))
    || event.sessionId !== sessionId || event.runId !== run.id || event.data.nativeSessionId !== chat
    || ledger.getSession(sessionId).nativeSessionId !== chat
    || typeof event.data.targetTurnId !== 'string' || !turnChain(run).includes(event.data.targetTurnId)) return;
  const fallback = event.data.fallback === true;
  if (fallback === turnChain(run).includes(turn)) return;
  const owner = ledger.findRunsByNativeTurn(sessionId, chat, turn).find(other => !steerRun(other, 'native/session-machine.settleFencedSteerReceipt.owner'));
  if (fallback && owner && owner.id !== run.id) return;
  const targetStopped = agree('native/session-machine.settleFencedSteerReceipt.targetStopped', native.stage === 'steer_stopped',
    (life?.ingress.kind === 'unconfirmed_blocking' || life?.ingress.kind === 'unconfirmed_released') && life.ingress.cause === 'target_stopped');
  const stopped = !fallback && (targetStopped || stoppedTurn(c, chat, turnChain(run)));
  const settledAt = c.clock.now();
  const { fallbackAt, ...timings } = native.timings ?? {};
  const target = { ...steerTargetOf(native), ...(owner ? { ownerRunId: owner.id } : {}) };
  const received: RunEvent = fallback ? { type: 'started_own_turn', at: settledAt, nativeMessageId: event.nativeId, turn: { nativeSessionId: chat, turnId: turn } }
    : recoveringFallback ? { type: 'received_as_steer', at: settledAt, nativeMessageId: event.nativeId, target, ...(stopped ? {} : { targetOpen: true as const }) }
      : { type: 'receipt', via: 'provider', at: settledAt, nativeMessageId: event.nativeId, ...(stopped ? {} : { targetOpen: true as const }) };
  const result = ledger.apply(run.id, received, {
    delivery: 'observed', stage: fallback ? 'steer_fallback' : stopped ? 'interrupted' : 'executing',
    nativeMessageId: event.nativeId, inputReleaseProofRequired: undefined,
    ...(fallback ? { intent: undefined, nativeTurnId: turn, previousTurnIds: undefined, ownerRunId: undefined }
      : { intent: 'steer', ...(owner ? { ownerRunId: owner.id } : {}) }),
    diagnostic: undefined, timings: { ...timings, observedAt: settledAt, ...(fallback ? { fallbackAt: fallbackAt ?? settledAt } : {}) },
  }, { state: stopped ? 'interrupted' : 'running', error: undefined });
  if (!result) return;
  const outcome = (!fallback ? mem.pendingSteerOutcomes.get(run.id) : undefined) ?? mem.pendingTurnOutcomes.get(turnKey(chat, turn));
  mem.pendingSteerOutcomes.delete(run.id);
  if (outcome && !stopped) observe(c, {
    type: 'events', events: [{ ...outcome, data: { ...outcome.data, commandId: run.commandId } }],
  });
  c.effects.push({ type: 'wake_soon' });
}

/** A run whose input was written waits for its receipt: past the window, and with no sign the CLI works on it, it is unconfirmed. */
function deliveryCheck(c: Ctx, event: Extract<MachineEvent, { type: 'delivery_check' }>): void {
  const { run, at } = event;
  const ingress = lifecycleOf(run)?.ingress;
  // A released input is past its check: the machine refuses `unconfirmed` for it.
  if (!run.native || !agree('native/session-machine.deliveryCheck.awaitingEcho', run.native.delivery === 'input_sent' && !run.native.queueReleasedAt,
    ingress?.kind === 'fenced' && ingress.phase === 'awaiting_echo')
    || c.clock.elapsedSince(run.native.timings?.inputSentAt ?? at, at) <= event.confirmationMs) return;
  const terminal = matchingTerminalIn(c.ledger, run);
  const session = c.ledger.getSession(run.sessionId);
  const linkedProtocol = c.view.hasDriverSend() && run.native.nativeSessionId
    && run.native.nativeSessionId === session.nativeSessionId
    && run.native.backendId === session.backendId;
  const status = linkedProtocol || (terminal && terminal.state !== 'exited')
    ? c.view.providerStatus(run.sessionId) : undefined;
  const unacceptedSteer = steerRun(run, 'native/session-machine.deliveryCheck.steer') && !run.native.timings?.providerAcceptedAt;
  if (!unacceptedSteer && (status?.phase === 'busy' || status?.phase === 'attention')) return;
  c.ledger.apply(run.id, { type: 'unconfirmed', cause: 'no_receipt' }, { delivery: 'uncertain', stage: 'confirmation',
    diagnostic: { code: 'NATIVE_RECEIPT_TIMEOUT', message: 'The provider receipt did not arrive within the confirmation window', stage: 'confirmation', at: new Date(c.clock.now()).toISOString() },
  }, { state: 'interrupted', ...runFailure('RUN_DELIVERY_UNCONFIRMED') });
}

/** Applies one observation to the conversation's runs. Replays of what it cached call it again, nested. */
function observe(c: Ctx, message: Exclude<MachineEvent, { type: 'delivery_check' }>): void {
  const { ledger, mem, view, sessionId } = c;
  const traits = (backendId: string | undefined) => view.traits(backendId);
  if (message.type === 'events') {
    reconcileTurnCorrections(c, message.events);
    for (const event of message.events) {
      // In order: output the batch carries before the end is still that turn's own.
      noteHeardEnd(c, event);
      if (event.type === 'native_input_receipt' && event.data.receiptKind === 'fenced_steer') {
        settleFencedSteerReceipt(c, event);
        continue;
      }
      if (event.type === 'native_turn_continued') { continueTurn(c, event); continue; }
      if (event.type === 'native_input_rejected' && event.data.receiptKind === 'native_command') {
        const commandId = typeof event.data.commandId === 'string' ? event.data.commandId : undefined;
        const run = commandId ? ledger.findRunByCommand(sessionId, commandId) : undefined;
        const native = run?.native;
        const session = ledger.getSession(sessionId);
        if (event.sessionId !== sessionId || !run || !native || steerRun(run, 'native/session-machine.nativeCommand.steer') || native.slashCommand !== true
          || event.nativeTurnId || native.nativeTurnId || native.nativeMessageId
          || native.backendId !== session.backendId || !native.nativeSessionId || event.data.nativeSessionId !== native.nativeSessionId
          || session.nativeSessionId !== native.nativeSessionId || event.runId !== undefined && event.runId !== run.id
          || !agree('native/session-machine.nativeCommand.written', ['dispatching', 'input_sent', 'uncertain'].includes(native.delivery),
            lifecycleOf(run)?.ingress.kind === 'fenced' || unconfirmedLifecycle(lifecycleOf(run)!))
          || !canApplyTurnOutcome(run)) continue;
        const error = typeof event.data.error === 'string' ? redactSensitiveText(event.data.error).slice(0, 1000) : 'The native command was rejected.';
        ledger.apply(run.id, { type: 'rejected' }, { delivery: 'failed', stage: 'provider_failed',
          timings: { ...native.timings, completedAt: c.clock.now() } }, { state: 'failed', error });
        continue;
      }
      if (isTurnOutcome(event)) {
        const scope = turnOutcomeScope(ledger, sessionId, event);
        if (typeof event.data.nativeSessionId === 'string' && !scope) continue;
        if (scope && outcomeRevision(event) < (mem.turnOutcomeRevisions.get(scope.key) ?? 1)) continue;
        if (event.type === 'native_turn_reopened') continue;
      }
      const taggedCommandId = typeof event.data.commandId === 'string' ? event.data.commandId : undefined;
      if (!taggedCommandId && event.nativeTurnId && ['run_completed', 'run_failed', 'run_cancelled'].includes(event.type)
        && typeof event.data.nativeSessionId === 'string') {
        const session = ledger.getSession(sessionId), nativeSessionId = event.data.nativeSessionId;
        if (session.nativeSessionId !== nativeSessionId) continue;
        const key = turnKey(nativeSessionId, event.nativeTurnId);
        mem.pendingTurnOutcomes.set(key, event);
        if (mem.pendingTurnOutcomes.size > OUTCOME_MEMORY) mem.pendingTurnOutcomes.delete(mem.pendingTurnOutcomes.keys().next().value!);
        const turnRuns = ledger.findRunsByNativeTurn(sessionId, nativeSessionId, event.nativeTurnId);
        const owner = turnRuns.find(run => !steerRun(run, 'native/session-machine.turnOutcome.owner') && run.native?.nativeMessageId);
        if (!owner) continue;
        // A steer still owed its proof of release may yet take this outcome as its own.
        if (!turnRuns.some(run => !run.native?.nativeMessageId && agree('native/session-machine.turnOutcome.provingSteer',
          run.native?.intent === 'steer' && !run.native.queueReleasedAt && Boolean(run.native.inputReleaseProofRequired),
          provingSteer(run)))) {
          mem.pendingTurnOutcomes.delete(key);
        }
        const outcomes = turnRuns.filter(run => run.native?.nativeMessageId && canApplyTurnOutcome(run))
          .map(run => ({ ...event, runId: owner.id, data: { ...event.data, commandId: run.commandId } }));
        if (outcomes.length) observe(c, { type: 'events', events: outcomes });
        continue;
      }
      const matchingRun = taggedCommandId ? ledger.findRunByCommand(sessionId, taggedCommandId)
        : event.type === 'user_message_chunk' ? ledger.findRunByNativeMessage(sessionId, event.nativeId) : undefined;
      if (!matchingRun?.native) continue;
      const commandId = taggedCommandId ?? matchingRun.commandId;
      const current = ledger.getRun(matchingRun.id);
      if (!current.native) continue;
      const currentLife = lifecycleOf(current);
      const currentSteer = steerRun(current, 'native/session-machine.observe.steer');
      if (currentSteer && agree('native/session-machine.observe.proof', Boolean(current.native.inputReleaseProofRequired),
        currentLife?.role === 'steer' && currentLife.releaseProofRequired === true)
        && !current.native.nativeMessageId && (event.type === 'native_input_rejected' || event.type === 'user_message_chunk'
          || event.type === 'native_input_receipt')) continue;
      if ((event.type === 'native_input_rejected' || event.type === 'native_input_submitted') && !currentSteer) continue;
      // Validate the receipt's provider identity before it can even bind a turn id.
      const linked = ledger.getSession(sessionId).nativeSessionId;
      const expected = current.native.nativeSessionId;
      const acceptsReceipt = (item: NativeWorkbenchEvent) => item.sessionId === sessionId
        && (!expected || expected === linked)
        && (typeof item.data.nativeSessionId !== 'string' || !linked || item.data.nativeSessionId === linked);
      if ((event.type === 'user_message_chunk' || event.type === 'native_input_receipt') && !acceptsReceipt(event)) continue;
      const eventTurn = turnOf(event);
      if (current.native.nativeTurnId && eventTurn && current.native.nativeTurnId !== eventTurn) continue;
      if (currentSteer && eventTurn !== current.native.nativeTurnId) continue;
      if (eventTurn && !current.native.nativeTurnId) ledger.annotate(current.id, { nativeTurnId: eventTurn });
      if (currentSteer && !current.native.ownerRunId && current.native.nativeSessionId && current.native.nativeTurnId
        && (event.type === 'user_message_chunk' || event.type === 'native_input_receipt')) {
        const owner = ledger.findRunsByNativeTurn(sessionId, current.native.nativeSessionId, current.native.nativeTurnId)
          .find(run => !steerRun(run, 'native/session-machine.observe.owner'));
        if (owner) ledger.annotate(current.id, { ownerRunId: owner.id });
      }
      const receiptEvent = message.events.find(item => (item.type === 'user_message_chunk' || item.type === 'native_input_receipt')
        && acceptsReceipt(item) && item.data.commandId === commandId && (!current.native!.nativeTurnId || turnOf(item) === current.native!.nativeTurnId));
      if (event.type === 'native_input_rejected' && currentSteer && event.data.beforeWrite === true) {
        mem.pendingSteerOutcomes.delete(current.id);
        ledger.requeueSteer(current.id);
        continue;
      }
      if (event.type === 'native_input_submitted' && currentSteer) {
        const at = c.clock.now();
        ledger.apply(current.id, { type: 'submitted', at }, { delivery: 'input_sent', stage: 'steer_confirmation',
          timings: { ...current.native.timings, inputSentAt: at } });
        continue;
      }
      if (event.type === 'run_completed' || event.type === 'run_failed' || event.type === 'run_cancelled') {
        if (currentSteer && agree('native/session-machine.observe.steerOver', ['steer_rejected', 'acknowledged', 'cancelled'].includes(current.native.stage ?? ''),
          currentLife?.ingress.kind === 'aborted')) {
          mem.pendingSteerOutcomes.delete(current.id);
          continue;
        }
        if (currentSteer && !current.native.nativeMessageId && !receiptEvent) {
          mem.pendingSteerOutcomes.set(current.id, event);
          continue;
        }
        const providerMessageId = typeof event.data.nativeMessageId === 'string' && event.data.nativeMessageId.length <= 500
          ? event.data.nativeMessageId : undefined;
        const nativeMessageId = receiptEvent?.nativeId ?? providerMessageId ?? current.native.nativeMessageId;
        // A run settled on submit keeps the delivery it was written with: its state says it completed.
        const sameTerminalLegacy = event.type === 'run_completed'
          ? current.state === 'completed'
          : event.type === 'run_failed'
            ? current.state === 'failed' && current.native.delivery === 'failed'
            : current.state === 'interrupted' && current.native.delivery === 'cancelled';
        // A steer's closed target keeps its end in the older fields (see `canApplyTurnOutcome`).
        const sameTerminal = currentSteer ? sameTerminalLegacy
          : agree('native/session-machine.observe.sameTerminal', sameTerminalLegacy,
            sameEnd(settledOf(current), event.type) || event.type === 'run_failed' && neverWent(current));
        if (sameTerminal) {
          if (!current.native.nativeMessageId && nativeMessageId) {
            ledger.apply(current.id, { type: 'receipt', via: receiptEvent?.type === 'native_input_receipt' ? 'provider' : 'echo', at: c.clock.now(), nativeMessageId }, { nativeMessageId });
          }
          continue;
        }
        if (!canApplyTurnOutcome(current)) continue;
        const at = c.clock.now();
        // A steer has no turn of its own: the end is its target's, and is its receipt when it brings the message id.
        const steerOver: RunEvent | undefined = !currentSteer ? undefined
          : current.native.nativeMessageId || !nativeMessageId ? { type: 'target_ended' } : { type: 'receipt', via: 'echo', at, nativeMessageId };
        if (event.type === 'run_completed') {
          ledger.apply(current.id, steerOver ?? { type: 'ended', outcome: 'completed', at }, {
            delivery: 'observed', stage: 'completed', ...(nativeMessageId ? { nativeMessageId } : {}),
            timings: { ...current.native.timings, observedAt: current.native.timings?.observedAt ?? at, completedAt: at },
          }, { state: 'completed', error: undefined });
        } else if (event.type === 'run_failed') {
          const failure = typeof event.data.error === 'string' ? { error: event.data.error.slice(0, 1000) } : runFailure('RUN_FAILED_UNSPECIFIED');
          ledger.apply(current.id, steerOver ?? { type: 'ended', outcome: 'failed', at, ...(failure.error ? { error: failure.error } : {}) }, {
            delivery: 'failed', stage: 'provider_failed', ...(nativeMessageId ? { nativeMessageId } : {}),
            timings: { ...current.native.timings, completedAt: at },
          }, { state: 'failed', ...failure });
        } else {
          const reason = typeof event.data.reason === 'string' ? event.data.reason.slice(0, 1000) : undefined;
          // An `interrupted` turn end is the CLI leaving the turn without a record of how it ended (T8). Nobody
          // cancelled it unless a stop named this turn, so what happened to the request is not known.
          const { nativeSessionId: chat, nativeTurnId: turn } = current.native;
          const dropped = event.data.turnEndStatus === 'interrupted'
            && !(chat && turn && stoppedTurn(c, chat, [turn, ...turnChain(current)]));
          ledger.apply(current.id, steerOver ?? (dropped ? { type: 'guessed', by: 'idle', at } : { type: 'ended', outcome: 'cancelled', at }), {
            delivery: 'cancelled', stage: dropped ? 'turn_outcome_unknown' : 'provider_cancelled', ...(nativeMessageId ? { nativeMessageId } : {}),
            timings: { ...current.native.timings, interruptedAt: at },
          }, { state: 'interrupted', ...(dropped ? runFailure('RUN_OUTCOME_UNCONFIRMED', { reason: 'idle' }) : { error: reason }) });
        }
        c.effects.push({ type: 'session_activity', sessionId: current.sessionId });
      } else if ((event.type === 'user_message_chunk' || event.type === 'native_input_receipt') && !current.native.nativeMessageId) {
        const isFinished = agree('native/session-machine.observe.finished', current.native.delivery !== 'uncertain'
          && (['completed', 'failed', 'cancelled', 'interrupted'].includes(current.state) || ['failed', 'cancelled'].includes(current.native.delivery)),
          finishedBeforeReceipt(current));
        const stoppedSteer = currentSteer && agree('native/session-machine.observe.stoppedSteer', current.native.stage === 'steer_stopped',
          (currentLife?.ingress.kind === 'unconfirmed_blocking' || currentLife?.ingress.kind === 'unconfirmed_released') && currentLife.ingress.cause === 'target_stopped');
        const released = queueReleasedRun(current, 'native/session-machine.observe.released');
        // A stop the server gave up on stays unresolved when the echo comes: the echo names the message, nothing more.
        const abandoned = abandonedStop(current);
        const linkedSessionId = linked;
        const at = c.clock.now();
        const open = currentSteer && !isFinished && !stoppedSteer && !released;
        ledger.apply(current.id, {
          type: 'receipt', via: event.type === 'native_input_receipt' ? 'provider' : 'echo', at, nativeMessageId: event.nativeId, ...(open ? { targetOpen: true as const } : {}),
        }, isFinished || abandoned
          ? { nativeMessageId: event.nativeId }
          : {
            delivery: stoppedSteer ? 'cancelled' : 'observed', stage: stoppedSteer ? 'interrupted' : 'executing', nativeMessageId: event.nativeId,
            ...(linkedSessionId ? { nativeSessionId: linkedSessionId } : {}),
            timings: { ...current.native.timings, observedAt: current.native.timings?.observedAt ?? at, ...(event.type === 'native_input_receipt' ? { providerAcceptedAt: at } : {}) },
          }, isFinished || abandoned ? {} : { state: stoppedSteer || released ? 'interrupted' : 'running', error: undefined });
        const outcome = mem.pendingSteerOutcomes.get(current.id);
        if (outcome) { mem.pendingSteerOutcomes.delete(current.id); observe(c, { type: 'events', events: [outcome] }); }
      }
      if (event.type === 'user_message_chunk' || event.type === 'native_input_receipt') replayTurnOutcome(c, ledger.getRun(current.id));
    }
  }
  if (message.type === 'status') {
    reopenNamedTurn(c, message.status);
    noteActiveTurn(c, message.status);
  }
  // A released input is read as well: its echo and its turn's first output still correct what history says of it.
  const runs = [...ledger.listActiveRuns(sessionId), ...ledger.listReconcilableRuns(sessionId)];
  for (const run of runs) {
    const delivery = run.native!;
    const backendId = ledger.getSession(sessionId).backendId;
    if (traits(backendId).settlesSlashOnSubmit && isSlashCommand(delivery)) continue;
    const life = lifecycleOf(run);
    const released = queueReleasedRun(run, 'native/session-machine.observe.loop.released');
    if (message.type === 'events' && agree('native/session-machine.observe.loop.written',
      delivery.intent !== 'steer' && ['dispatching', 'input_sent', 'uncertain', 'observed'].includes(delivery.delivery),
      life?.role === 'message' && ['fenced', 'unconfirmed_blocking', 'unconfirmed_released', 'delivered'].includes(life.ingress.kind))) {
      const session = ledger.getSession(sessionId);
      const linkedSessionId = session.nativeSessionId;
      const expectedSessionId = delivery.nativeSessionId;
      if (expectedSessionId && expectedSessionId !== linkedSessionId) continue;
      // Tagged receipts were already handled above, including identity and turn checks.
      // Only drivers without command tags need an unambiguous echo after their own fence.
      const untagged = traits(session.backendId).untaggedEcho && !released && !delivery.nativeMessageId
        && (!delivery.terminalId || session.terminalId === delivery.terminalId);
      const matches = untagged ? message.events.filter(event => event.type === 'user_message_chunk'
        && event.sessionId === sessionId && !event.data.commandId
        && (typeof event.data.nativeSessionId !== 'string' || !linkedSessionId || event.data.nativeSessionId === linkedSessionId)
        && (!delivery.nativeTurnId || !event.nativeTurnId || event.nativeTurnId === delivery.nativeTurnId)
        && event.sequence > (delivery.baselineSequence ?? Infinity)
        && samePromptText((delivery.renderedText ?? delivery.input.text).trim(),
          ((event.data.content as { text?: string } | undefined)?.text ?? '').trim())) : [];
      if (!delivery.nativeMessageId && matches.length === 1) {
        const at = c.clock.now();
        const binding = {
          nativeMessageId: matches[0]!.nativeId,
          ...(matches[0]!.nativeTurnId ? { nativeTurnId: matches[0]!.nativeTurnId } : {}),
          ...(session.nativeSessionId ? { nativeSessionId: session.nativeSessionId } : {}),
        };
        ledger.apply(run.id, { type: 'receipt', via: 'echo', at, nativeMessageId: matches[0]!.nativeId }, abandonedStop(run) ? binding : {
          delivery: 'observed', ...binding, stage: 'executing', timings: { ...delivery.timings, observedAt: at },
        }, abandonedStop(run) ? {} : { state: released ? 'interrupted' : 'running', error: undefined });
        replayTurnOutcome(c, ledger.getRun(run.id));
      }
      const updated = ledger.getRun(run.id);
      if (updated.native && agree('native/session-machine.observe.loop.observed', updated.native.delivery === 'observed', observedDelivery(updated))
        && !updated.native.timings?.firstOutputAt && message.events.some(event => event.sequence > (delivery.baselineSequence ?? Infinity) && event.type === 'agent_message_chunk'
        && ownTurn(c, updated, event.nativeTurnId, typeof event.data.nativeSessionId === 'string' ? event.data.nativeSessionId : undefined))) {
        ledger.annotate(run.id, { timings: { ...updated.native.timings, firstOutputAt: updated.native.timings?.firstOutputAt ?? c.clock.now() } });
      }
    }
    if (message.type === 'status') {
      let current = ledger.getRun(run.id);
      if (queueReleasedRun(current, 'native/session-machine.observe.status.released')) { mem.idleSince.delete(run.id); continue; }
      const terminal = matchingTerminalIn(ledger, current);
      const target = message.status.activeTurn;
      const linkedSession = ledger.getSession(sessionId);
      const expectedSessionId = current.native?.nativeSessionId;
      if ((expectedSessionId && expectedSessionId !== linkedSession.nativeSessionId)
        || current.native?.terminalId && !terminal) {
        mem.idleSince.delete(run.id);
        continue;
      }
      // Another named turn running says this one is over; only for runs whose turn ids a status has used.
      if (current.native && agree('native/session-machine.observe.status.received', current.native.delivery === 'observed', inputPhase(current) === 'received')
        && current.native.nativeMessageId && current.native.nativeTurnId && current.native.nativeSessionId
        && turnFollowed(current) && target
        && ['busy', 'attention'].includes(message.status.phase)
        && target.nativeSessionId === current.native.nativeSessionId
        && target.turnId !== current.native.nativeTurnId && !earlierTurn(c, current, target)) {
        const at = c.clock.now();
        ledger.apply(run.id, turnOver(current, { type: 'guessed', by: 'superseded', at }), {
          delivery: 'cancelled', stage: 'turn_outcome_unknown', timings: { ...current.native.timings, interruptedAt: at },
        }, { state: 'interrupted', ...runFailure('RUN_OUTCOME_UNCONFIRMED', { reason: 'superseded' }) });
        mem.idleSince.delete(run.id);
        c.effects.push({ type: 'wake_soon' });
        continue;
      }
      // A received message the older fields call `uncertain` lost its runtime whatever stage they name (only a stop's has its own).
      if (current.native && agree('native/session-machine.observe.status.runtimeLost', current.native.delivery === 'uncertain'
        && (current.native.stage === 'runtime_exit' || Boolean(current.native.nativeMessageId) && current.native.intent !== 'steer' && current.native.stage !== 'stop_unconfirmed'),
        runtimeLost(current))
        && current.native.nativeMessageId
        && ['busy', 'idle', 'attention'].includes(message.status.phase)
        && terminal && terminal.state !== 'exited') {
        const back: RunEvent = steerRun(current, 'native/session-machine.observe.status.steer')
          ? { type: 'receipt', via: 'echo', at: c.clock.now(), nativeMessageId: current.native.nativeMessageId, targetOpen: true } : { type: 'reopened' };
        current = ledger.apply(run.id, back, {
          delivery: 'observed', stage: 'executing',
        }, { state: 'running', error: undefined }) ?? current;
      }
      // An idle screen names no turn: it never completes a run (T4), it only starts the wait in `reconcileIdleRun`.
      const step = inputPhase(current);
      if (message.status.phase === 'busy' && agree('native/session-machine.observe.status.busy',
        ['input_sent', 'observed'].includes(current.native?.delivery ?? ''), step === 'awaiting_echo' || step === 'received') && !current.native?.timings?.busyAt
        && ownTurn(c, current, target?.turnId, target?.nativeSessionId, target?.ownerRunId)) {
        ledger.annotate(run.id, { timings: { ...current.native?.timings, busyAt: c.clock.now() } });
      } else if (message.status.phase === 'offline' && agree('native/session-machine.observe.status.offline',
        ['dispatching', 'input_sent', 'observed'].includes(current.native?.delivery ?? ''), step !== undefined)) {
        const mayBeRunning = traits(linkedSession.backendId).offlineMayBeRunning;
        // A bound app-server owns the turn separately from its TUI. On restart the reader is
        // initially offline even if only the TUI exited. The driver reports the app-server's end.
        const terminalExited = terminal?.state === 'exited' && !(mayBeRunning && linkedSession.nativeRuntime);
        if (terminalExited) {
          if (step === 'received') {
            const at = c.clock.now();
            ledger.apply(run.id, turnOver(current, { type: 'guessed', by: 'runtime_exit', at }), { delivery: 'cancelled', stage: 'runtime_exit', timings: { ...current.native?.timings, interruptedAt: at } }, { state: 'interrupted', ...runFailure('RUN_CLI_EXITED', { phase: 'replying' }) });
          } else {
            const startupError = ledger.getSession(sessionId).error;
            ledger.apply(run.id, { type: 'unconfirmed', cause: 'runtime_exit' }, { delivery: 'uncertain', stage: 'runtime_exit' }, { state: 'interrupted', ...runFailure('RUN_CLI_EXITED', startupError ? { phase: 'startup', detail: startupError } : { phase: 'unconfirmed' }) });
          }
        } else if (mayBeRunning && step !== 'received') {
          ledger.apply(run.id, { type: 'unconfirmed', cause: 'connection_lost' }, {
            delivery: 'uncertain', stage: 'runtime_exit',
          }, { state: 'interrupted', ...runFailure('RUN_CONNECTION_LOST') });
        }
      }
      reconcileIdleRun(c, run.id, message.status);
    }
  }
  c.effects.push({ type: 'release_ended_steers', ...(message.type === 'status' ? { status: message.status } : {}) });
}

/**
 * Received, and the older fields still say `observed`: its turn running or unresolved short of a lost runtime, or
 * settled as completed, as dropped, or by a release.
 */
function observedDelivery(run: Run): boolean {
  const life = lifecycleOf(run);
  if (life?.ingress.kind !== 'delivered') return false;
  if (life.role === 'steer') return true;
  const execution = executionOfLifecycle(life);
  if (execution?.kind !== 'settled') return execution?.kind !== 'unresolved';
  return execution.finality === 'authoritative' ? execution.by === 'provider' && execution.outcome === 'completed'
    : execution.by === 'dropped' || execution.by === 'released';
}

/** A steer with no receipt that still owes its proof of release, and still holds the queue. */
function provingSteer(run: Run): boolean {
  const life = lifecycleOf(run);
  return life?.role === 'steer' && life.releaseProofRequired === true && !releasedFromQueue(life);
}

/** A receipt that arrives after the run ended: its end (or its refusal or withdrawal) stays, and only the message id is noted. */
function finishedBeforeReceipt(run: Run): boolean {
  const life = lifecycleOf(run);
  if (!life) return false;
  const { ingress } = life;
  if (ingress.kind === 'aborted') return true;
  if (life.role === 'steer') return ingress.kind === 'delivered' ? !life.target.open
    : ingress.kind === 'unconfirmed_released' && (ingress.proof === 'stop_confirmed' || ingress.proof === 'turn_settled');
  const execution = executionOfLifecycle(life);
  if (execution?.kind === 'settled') return true;
  return ingress.kind === 'unconfirmed_released' && (ingress.proof === 'stop_confirmed' || ingress.proof === 'turn_settled');
}

/** A run whose runtime went away before it was confirmed: what the older fields call `uncertain` at `runtime_exit`. */
function runtimeLost(run: Run): boolean {
  const life = lifecycleOf(run);
  if (!life) return false;
  if (life.ingress.kind === 'unconfirmed_blocking') return life.ingress.cause === 'runtime_exit' || life.ingress.cause === 'connection_lost';
  const execution = executionOfLifecycle(life);
  return life.ingress.kind === 'delivered' && execution?.kind === 'unresolved' && execution.cause === 'runtime_lost';
}

/** Where a run stands for a status: being written, written and awaiting its echo, or received and not unresolved. */
function inputPhase(run: Run): 'writing' | 'awaiting_echo' | 'received' | undefined {
  const life = lifecycleOf(run);
  if (life?.ingress.kind === 'fenced') return life.ingress.phase;
  if (life?.ingress.kind === 'delivered' && executionOfLifecycle(life)?.kind !== 'unresolved') return 'received';
  return undefined;
}

/** Received, and the stop on its turn was given up on: only a confirmed stop, the real outcome or the user ends it. */
function abandonedStop(run: Run): boolean {
  const life = lifecycleOf(run);
  const execution = life && executionOfLifecycle(life);
  return execution?.kind === 'unresolved' && execution.cause === 'stop_unconfirmed';
}

/** Refused or not sent: the older fields' `failed` delivery with no turn. */
function neverWent(run: Run): boolean {
  const ingress = lifecycleOf(run)?.ingress;
  return ingress?.kind === 'aborted' && (ingress.cause === 'not_sent' || ingress.cause === 'rejected');
}

/** The run already holds the end this event reports. */
function sameEnd(settled: Settled | undefined, type: string): boolean {
  if (!settled) return false;
  if (type === 'run_completed') return settled.finality === 'authoritative' && settled.by === 'provider' && settled.outcome === 'completed';
  if (type === 'run_failed') return settled.finality === 'authoritative' && settled.by === 'provider' && settled.outcome === 'failed';
  return !(settled.finality === 'authoritative' && (settled.by === 'user_ack' || settled.by === 'provider' && settled.outcome !== 'cancelled'))
    && !(settled.finality === 'inferred' && (settled.by === 'released' || settled.by === 'dropped'));
}

/**
 * One observation, decided. Pure: it reads the runs only through `state.durable` and the time only from `clock`, and
 * leaves every write to the effects it returns, in the order they are to be applied.
 */
export function reduce(state: MachineState, event: MachineEvent, clock: Clock): Reduced {
  const effects: Effect[] = [];
  const mem = new Scratch(state.memory);
  const c: Ctx = { sessionId: state.durable.sessionId, view: state.durable, clock, mem, ledger: new Ledger(state.durable, clock, effects), effects };
  let failure: Reduced['failure'];
  try { if (event.type === 'delivery_check') deliveryCheck(c, event); else observe(c, event); } catch (error) { failure = { error }; }
  return { state: { durable: state.durable, memory: mem.result() }, effects, ...(failure ? { failure } : {}) };
}
