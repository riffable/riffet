import { isAssistantBackend } from '../../../../packages/contracts/src/assistant-choice.js';
import type { SessionBlockage } from '../../../../packages/contracts/src/control.js';
import { SERVER_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import type { NativeQueue, NativeRunRecovery, NativeRunStopRequest, NativeStatus, NativeStopRequest, NativeWorkbenchEvent, Run, Session } from '../../../../packages/contracts/src/index.js';
import type { Store } from '../store.js';
import type { NativeBackendTraits } from '../backends/types.js';
import { AppError, isNativeOperationDeferred, errorRefOf, runFailure } from '../errors.js';
import { safeDiagnostic } from '../../../../packages/plugin-api/src/kit/error-diagnostics.js';
import { admission, heldByProvider, holdsUnconfirmed, nextLook, queueOf, runtimeAdmissionHold, steerTurnEnded, turnEndEvidence, type Admission } from './lane.js';
import type { DispatchObservation, NativeDispatcherBackend } from './dispatch.js';
import { ExecutionAdapter, type TurnDeliveryResult } from './execution-adapter.js';
import type { CallCapacity } from './call-capacity.js';
import { Mailbox } from './mailbox.js';
import { wallClock, type AwakeClock } from '../../../../packages/plugin-api/src/kit/awake-clock.js';
import { DispatchTrace, phaseOf, type DispatchTraceEntry, type SessionPhase, type TraceSource } from './trace.js';
import {
  applyObservation, IDLE_RECONCILE_MS, INPUT_CONFIRMATION_MS, isSlashCommand, isTurnOutcome,
  releaseEndedSteers, watchDeliveries, type ActorObservationDeps,
} from './actor-observations.js';
import {
  awaitingLaterTurn, awaitingFencedSteer, beginInterrupt, beginRunInterrupt, checkRecovery, continueRecovery, eligibleForLaterTurnRelease, idleForRecovery,
  releaseAfterLaterTurn, releaseFencedSteer, retractRun,
  type ActorControlDeps, type StopAccepted,
} from './actor-interrupt.js';
import {
  assertInputReleaseAction, buildAttentionBlockage, buildConfigBlockage, buildInputReleaseBlockage, buildStopBlockage, endRuntimeForRelease,
  type ActorBlockageDeps,
} from './actor-blockage.js';
import { needsStopJournal, pendingStopReplacement, pendingStopWrite, readStopReceipt, recoverableStreamedStops, type StopReceipt } from './stop-receipt.js';
import { lifecycleOf, steerTargetOf } from '../store/run-lifecycle.js';
import { endedBeforeStop, hasReleasedUnheardTurn, steerRun } from '../store/runs.js';
import type { RunEvent } from '../store/run-machine.js';

/** Where an input stands on its way in: the older `delivery` values up to the write, and `other` past or beside it. */
type InputStep = 'queued' | 'preparing' | 'writing' | 'awaiting_echo' | 'other';

function inputStep(run: Run, label: string): InputStep {
  const ingress = lifecycleOf(run)?.ingress;
  if (ingress) {
    return ingress.kind === 'queued' || ingress.kind === 'preparing' ? ingress.kind
      : ingress.kind === 'fenced' ? ingress.phase : 'other';
  }
  // No lifecycle model: fall back to the older `delivery` values, evaluated only here.
  const delivery = run.native?.delivery;
  return delivery === 'queued' || delivery === 'preparing' ? delivery
    : delivery === 'dispatching' ? 'writing' : delivery === 'input_sent' ? 'awaiting_echo' : 'other';
}

/** Queued behind a stop, to go once it ends: `stage === 'interrupt_followup'`. */
function followsStop(run: Run, label: string): boolean {
  const ingress = lifecycleOf(run)?.ingress;
  return ingress?.kind === 'queued' && ingress.lane === 'stop_followup';
}

/** A message waiting in the queue: `intent !== 'steer' && delivery === 'queued'`. */
function queuedMessage(run: Run, label: string): boolean {
  const life = lifecycleOf(run);
  return life?.role === 'message' && life.ingress.kind === 'queued';
}

export { IDLE_RECONCILE_MS };

const now = () => Date.now();
/**
 * How long a message may keep bouncing off a CLI that is not at a prompt *and* is not running a turn
 * (still starting, or a screen we cannot read) before it is failed. Waiting behind a live turn is the
 * queue working as intended and is never counted; this only bounds a wedge that would otherwise retry
 * silently for ever. Longer than a cold Claude Code start with MCP servers and a large resume.
 */
export const CLI_BUSY_LIMIT_MS = 3 * 60_000;
/** The terminal service refuses these launches before any process exists (`terminal/service.ts#assertLaunchSpec`). */
const LAUNCH_REFUSED = new Set(['NATIVE_LAUNCH_REQUIRED', 'NATIVE_LAUNCH_INVALID', 'NATIVE_LAUNCH_CWD_INVALID', 'NATIVE_LAUNCH_ENV_INVALID']);
/**
 * A backend wrote the message, saw the CLI hold only part of it, emptied the prompt and never submitted it
 * (Cursor: `plugins/riffet/cursor/native/input-delivery.ts#writePrompt`). Past the fence, yet nothing ran.
 */
const INPUT_NOT_TAKEN = 'NATIVE_INPUT_NOT_TAKEN';

export interface SessionDispatchOptions {
  intervalMs?: number;
  confirmationMs?: number;
  beforeTurn?: (session: Session, run: Run, since: number) => Promise<unknown>;
  busyLimitMs?: number;
  idleReconcileMs?: number;
  /** Measures the confirmation, idle and busy windows without the time the process was suspended (T9). Absent: wall time. */
  clock?: AwakeClock;
  /** Where phase and delivery changes are reported (`trace.ts`). Absent: nothing is traced. */
  log?: (entry: DispatchTraceEntry) => void;
}

type ActorMessage =
  | { type: 'wake' }
  | { type: 'observation'; sessionId: string; observation: DispatchObservation }
  | { type: 'settle' };

function sourceOf(observation: DispatchObservation): TraceSource {
  if (observation.type === 'status') return 'status';
  if (observation.events.some(isTurnOutcome)) return 'turn_end';
  return observation.events.some(event => event.type === 'user_message_chunk' || event.type === 'native_input_receipt') ? 'echo' : 'events';
}

/** Process-wide services a session actor may use. Cross-session state stays on the coordinator. */
export interface SessionActorHost {
  readonly store: Store;
  readonly native: NativeDispatcherBackend;
  readonly runtime: {
    withSession<T>(sessionId: string, operation: () => Promise<T>, options?: { detached?: boolean }): Promise<T>;
    ensure(session: Session, options?: { initialPrompt?: string; beforeSpawn?: () => void | Promise<void> }): Promise<unknown>;
  };
  readonly workspace: import('../workspace/index.js').WorkspaceService;
  readonly options: SessionDispatchOptions;
  readonly calls?: CallCapacity;
  readonly closed: boolean;
  draining(): boolean;
  workspaceReserved(session: Session): boolean;
  workspaceBusy(): AppError;
  onIdle(sessionId: string, actor: SessionActor): void;
  current(sessionId: string): SessionActor | undefined;
  /** The conversation's phase (`trace.ts#SessionPhase`) changed, and with it what `queue` reports. */
  phaseChanged?(sessionId: string): void;
}

/**
 * One conversation's dispatch mailbox: its in-flight work, retry and confirmation deadlines, and the
 * single timer that wakes it. Idle actors are dropped by the coordinator so a long-lived process does
 * not keep a timer and an observer for every session it has ever touched.
 */
export class SessionActor {
  worker: Promise<void> | undefined;
  /** The run the worker took up, from before the session lock is held until it lets go. */
  private workerRunId: string | undefined;
  unsubscribeObserver: (() => void) | undefined;
  readonly nextAttempt = new Map<string, number>();
  startReservations = 0;
  interrupting = false;
  /** The runs the stop in progress set out to end. */
  private stopTargets: ReadonlySet<string> = new Set();
  interruptionTask: { commandId?: string; fingerprint?: string; task: Promise<Run | undefined> } | undefined;
  readonly recoveryChecks = new Map<string, Promise<NativeRunRecovery>>();
  recoveryActive = false;
  readonly steerTasks = new Map<string, Promise<Run>>();
  readonly pendingSteerOutcomes = new Map<string, NativeWorkbenchEvent>();
  readonly pendingTurnOutcomes = new Map<string, NativeWorkbenchEvent>();
  readonly turnOutcomeRevisions = new Map<string, number>();
  readonly heardEnds = new Set<string>();
  readonly continuedTurns = new Map<string, string>();
  readonly idleSince = new Map<string, number>();
  readonly drainHeldSteers = new Set<string>();
  timer: NodeJS.Timeout | undefined;

  private timerAt: number | undefined;
  private readonly mailbox = new Mailbox<ActorMessage>(message => this.receive(message),
    (last, next) => next.type !== 'observation' && (last.type === 'wake' || last.type === next.type),
    (message, error) => console.warn(`[dispatch] a queued ${message.type} for ${this.sessionId} failed:`, error));
  private waking = false;
  private subscribing = false;
  private idleQueued = false;
  private releaseCheck: Promise<void> | undefined;
  private lastReleaseProbe: { key: string; checkedAt: number; attempts: number } | undefined;
  private steerEvidenceVersion = 0;
  private fencedSteerProbe?: { runId: string; version: number };
  private lastStatusIdle = false;
  private checkRunStop?: () => void;
  private shuttingDown = false;
  private configBlockageIdentity?: Pick<SessionBlockage, 'id' | 'since'>;
  private attentionBlockageIdentity?: Pick<SessionBlockage, 'id' | 'since'>;
  private readonly traced: DispatchTrace | undefined;
  /** The phase last announced through `host.phaseChanged`. */
  private announcedPhase: SessionPhase = 'idle';
  private readonly adapter: ExecutionAdapter;
  private readonly obsDeps: ActorObservationDeps;
  private readonly ctrlDeps: ActorControlDeps;
  private readonly blockageDeps: ActorBlockageDeps;

  constructor(private readonly host: SessionActorHost, readonly sessionId: string) {
    this.adapter = new ExecutionAdapter({
      store: host.store,
      native: host.native,
      runtime: host.runtime,
      workspace: host.workspace,
      traits: backendId => (backendId && host.native.traits?.(backendId)) || {},
    });
    if (host.options.log) this.traced = new DispatchTrace(sessionId, host.options.log);
    this.obsDeps = {
      store: host.store,
      native: host.native,
      adapter: this.adapter,
      options: host.options,
      idleSince: this.idleSince,
      pendingSteerOutcomes: this.pendingSteerOutcomes,
      pendingTurnOutcomes: this.pendingTurnOutcomes,
      turnOutcomeRevisions: this.turnOutcomeRevisions,
      heardEnds: this.heardEnds,
      continuedTurns: this.continuedTurns,
      isClosed: () => this.host.closed || this.shuttingDown,
      isInterrupting: () => this.interrupting,
      isStopTarget: runId => this.stopTargets.has(runId),
      traits: backendId => this.traits(backendId),
      requeueSteer: runId => this.requeueSteer(runId),
      wakeSoon: () => this.wakeSoon(),
    };
    this.ctrlDeps = {
      store: host.store,
      native: host.native,
      adapter: this.adapter,
      runtime: host.runtime,
      nextAttempt: this.nextAttempt,
      recoveryChecks: this.recoveryChecks,
      pendingSteerOutcomes: this.pendingSteerOutcomes,
      pendingTurnOutcomes: this.pendingTurnOutcomes,
      turnOutcomeRevisions: this.turnOutcomeRevisions,
      sessionId,
      isClosed: () => this.host.closed || this.shuttingDown,
      draining: () => this.host.draining(),
      workspaceReserved: session => this.host.workspaceReserved(session),
      workspaceBusy: () => this.host.workspaceBusy(),
      getInterrupting: () => this.interrupting,
      setInterrupting: (value, targets) => { this.interrupting = value; this.stopTargets = new Set(value ? targets ?? this.stopTargets : []); },
      getRecoveryActive: () => this.recoveryActive,
      setRecoveryActive: value => { this.recoveryActive = value; },
      getInterruptionTask: () => this.interruptionTask,
      setInterruptionTask: task => { this.interruptionTask = task; },
      traits: backendId => this.traits(backendId),
      readStatus: id => this.readStatus(id),
      observe: (id, message) => this.observe(id, message),
      step: () => this.step(),
      requeueSteer: runId => this.requeueSteer(runId),
      armDelivery: (run, initial) => this.armDelivery(run, initial),
      openDelivery: (run, armed) => this.openDelivery(run, armed),
      recoverDelivery: (runId, initial, options, error) => this.recoverDelivery(runId, initial, options, error),
      observeSnapshot: (id, result) => this.observeSnapshot(id, result),
      confirmationMs: this.options.confirmationMs ?? SERVER_BUDGET.nativeStopBindMs,
      clock: this.options.clock,
      watchRunStopProgress: check => {
        const unsubscribe = this.store.subscribe(sessionId, check);
        this.checkRunStop = check;
        return () => { this.checkRunStop = undefined; unsubscribe(); };
      },
      notifyStopChanged: () => this.host.phaseChanged?.(sessionId),
      scheduleStopRecovery: request => {
        queueMicrotask(() => {
          if (this.interruptionTask || this.host.closed) return;
          const pending = readStopReceipt(this.store, sessionId, request);
          if (pending?.state === 'pending') void this.resumeStop(pending).catch(() => undefined);
        });
      },
    };
    this.blockageDeps = {
      sessionId,
      store: host.store,
      native: host.native,
      adapter: this.adapter,
      runtime: host.runtime,
      isBusyForRelease: () => Boolean(this.worker || this.interrupting || this.recoveryActive),
      setRecoveryActive: value => { this.recoveryActive = value; },
      workspaceReserved: session => this.host.workspaceReserved(session),
      workspaceBusy: () => this.host.workspaceBusy(),
      readStatus: id => this.readStatus(id),
      admission: (id, runs, status) => this.admission(id, runs, status),
      getConfigBlockageIdentity: () => this.configBlockageIdentity,
      setConfigBlockageIdentity: identity => { this.configBlockageIdentity = identity; },
      getAttentionBlockageIdentity: () => this.attentionBlockageIdentity,
      setAttentionBlockageIdentity: identity => { this.attentionBlockageIdentity = identity; },
      phaseChanged: () => this.host.phaseChanged?.(sessionId),
      step: () => this.step(),
    };
  }

  private get store() { return this.host.store; }
  private get native() { return this.host.native; }
  private get runtime() { return this.host.runtime; }
  private get options() { return this.host.options; }
  private get clock(): AwakeClock { return this.host.options.clock ?? wallClock; }

  /** Released runs do not keep the actor: late receipts settle them through `subscribeCorrections`. */
  isIdle(runs = this.store.listActiveRuns(this.sessionId)): boolean {
    return !runs.length && this.worker === undefined && !this.interrupting && this.interruptionTask === undefined
      && !this.recoveryActive && this.recoveryChecks.size === 0 && this.releaseCheck === undefined && this.steerTasks.size === 0
      && this.startReservations === 0 && this.drainHeldSteers.size === 0 && this.timer === undefined;
  }

  blocksWorkspace(): boolean {
    return this.worker !== undefined || this.startReservations > 0 || this.steerTasks.size > 0 || this.interrupting;
  }

  /** The queued run this conversation's worker is bringing in now, while it has not left `queued` yet. */
  taken(): string | undefined {
    return this.worker !== undefined ? this.workerRunId : undefined;
  }

  queue(status: NativeStatus): NativeQueue {
    return queueOf(this.admission(this.sessionId, this.store.listActiveRuns(this.sessionId), status));
  }

  get hasConfigBlockage(): boolean { return this.configBlockageIdentity !== undefined || this.attentionBlockageIdentity !== undefined; }

  stopBlockage(session: Session): SessionBlockage | null {
    return buildStopBlockage(this.blockageDeps, session);
  }

  inputReleaseBlockage(session: Session, status = this.readStatus(session.id)): SessionBlockage | null {
    return buildInputReleaseBlockage(this.blockageDeps, session, status);
  }

  assertInputReleaseAction(session: Session, runId: string | undefined, kind: string, token: string): SessionBlockage {
    return assertInputReleaseAction(this.blockageDeps, session, runId, kind, token);
  }

  endRuntimeForRelease(runId: string, token: string): Promise<Run> {
    return endRuntimeForRelease(this.blockageDeps, runId, token);
  }

  configBlockage(session: Session, status: NativeStatus): SessionBlockage | null {
    return buildConfigBlockage(this.blockageDeps, session, status);
  }

  attentionBlockage(session: Session, status: NativeStatus): SessionBlockage | null {
    return buildAttentionBlockage(this.blockageDeps, session, status);
  }

  kick(): void {
    this.lastReleaseProbe = undefined;
    this.steerEvidenceVersion++;
    this.step();
  }
  /**
   * The process was suspended (T9): what it saw of an idle CLI before is no evidence about now, so idle waits
   * start over and the conversation is looked at again with a fresh status.
   */
  resumed(): void {
    this.idleSince.clear();
    this.lastReleaseProbe = undefined;
    const status = this.readStatus(this.sessionId);
    if (status) this.observe(this.sessionId, { type: 'status', status });
    this.step();
  }
  step(): void { this.mailbox.post({ type: 'wake' }); }
  observe(sessionId: string, message: DispatchObservation): void { this.mailbox.post({ type: 'observation', sessionId, observation: message }); }
  settle(): void { this.mailbox.post({ type: 'settle' }); }

  private receive(message: ActorMessage): void {
    if (message.type === 'wake') { this.wake(); return; }
    if (message.type === 'settle') {
      if (!this.host.closed && this.attached()) this.finish(false, message.type);
      return;
    }
    if (this.host.closed) return;
    try { this.apply(message.sessionId, message.observation); }
    finally { this.checkRunStop?.(); this.finish(false, sourceOf(message.observation)); }
  }

  private wake(): void {
    if (this.host.closed || !this.attached()) return;
    let startedIdle = false;
    let watchedAt: number | undefined;
    try {
      let runs = this.store.listActiveRuns(this.sessionId);
      startedIdle = !runs.length;
      if (startedIdle) this.dropObserver();
      const activeIds = new Set(runs.map(run => run.id));
      for (const id of this.nextAttempt.keys()) if (!activeIds.has(id)) this.nextAttempt.delete(id);
      for (const id of this.idleSince.keys()) if (!activeIds.has(id)) this.idleSince.delete(id);
      if (this.pendingSteerOutcomes.size) {
        // A released steer still waits for the receipt its turn's outcome is held for.
        for (const run of this.store.listReconcilableRuns(this.sessionId)) activeIds.add(run.id);
        for (const id of this.pendingSteerOutcomes.keys()) if (!activeIds.has(id)) this.pendingSteerOutcomes.delete(id);
      }
      if (!this.host.draining()) this.resumeDrainHeldSteers();
      let session: Session;
      try { session = this.store.getSession(this.sessionId); }
      catch { return; }
      if (!this.host.workspaceReserved(session)) {
        if (runs.length) this.ensureObserver();
        if (!this.native.pending?.(session.backendId ?? '')) {
          if (releaseEndedSteers(this.store, runs)) runs = this.store.listActiveRuns(this.sessionId);
          if (!this.stopping() && this.sendOrphanedSteers(this.sessionId, runs)) runs = this.store.listActiveRuns(this.sessionId);
          if (runs.some(run => queuedMessage(run, 'native/session-actor.watch.queued')) && !this.host.draining() && this.worker === undefined) {
            const { next: run, held } = this.admission(this.sessionId, runs);
            if (!held && run && (this.host.calls?.take(run) ?? true)) this.startWorker(run.id);
          }
        }
      }
      watchedAt = now();
      this.watchDeliveries(runs, watchedAt);
      const afterWatch = this.store.listActiveRuns(this.sessionId);
      if (!this.stopping() && afterWatch.some(run => lifecycleOf(run)?.role === 'steer' && lifecycleOf(run)!.ingress.kind === 'unconfirmed_blocking')) {
        releaseEndedSteers(this.store, afterWatch, this.recoveryStatus());
      }
    } finally {
      this.finish(startedIdle, 'wake', watchedAt);
    }
  }

  shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.checkRunStop?.();
    this.dropObserver();
    this.clearTimer();
    const pending: Array<Promise<unknown>> = [];
    if (this.worker) pending.push(this.worker);
    if (this.releaseCheck) pending.push(this.releaseCheck);
    for (const task of this.steerTasks.values()) pending.push(task);
    if (this.interruptionTask) pending.push(this.interruptionTask.task);
    this.pendingSteerOutcomes.clear();
    this.pendingTurnOutcomes.clear();
    this.turnOutcomeRevisions.clear();
    this.heardEnds.clear();
    this.continuedTurns.clear();
    this.idleSince.clear();
    this.nextAttempt.clear();
    this.drainHeldSteers.clear();
    this.traced?.clear();
    this.mailbox.clear();
    return Promise.allSettled(pending).then(() => undefined);
  }

  private attached(): boolean { return this.host.current(this.sessionId) === this; }

  private finish(evictNow: boolean, cause: TraceSource, checkedAt?: number): void {
    if (this.host.closed || !this.attached()) { this.clearTimer(); return; }
    let runs = this.store.listActiveRuns(this.sessionId);
    if (runs.length && !this.workspaceBlocked()) this.ensureObserver();
    if (!this.attached()) { this.clearTimer(); return; }
    runs = this.store.listActiveRuns(this.sessionId);
    const dispatch = !this.mailbox.pending && this.shouldDispatch(runs);
    if (!this.mailbox.pending && !dispatch) this.maybeReleaseFencedSteer(runs);
    const releaseAt = !this.mailbox.pending && !dispatch ? this.maybeReleaseAfterLaterTurn(runs) : undefined;
    this.scheduleTimer(runs, checkedAt, releaseAt);
    const phase = this.phase(runs);
    // The trace follows a released input too: its late receipt is the line that explains a correction,
    // without replaying ancient unchanged reconcilable runs on every wake after idle eviction.
    this.traced?.record(runs, phase, cause, id => { try { return this.store.getRun(id); } catch { return undefined; } }, this.store.listReconcilableRuns(this.sessionId));
    // An operation ending (a stop, a recovery, a send) can change the queue clients see with no run or provider
    // status changing alongside it, so nothing else would push it to them.
    if (phase !== this.announcedPhase) {
      this.announcedPhase = phase;
      this.host.phaseChanged?.(this.sessionId);
    }
    if (this.mailbox.pending) return;
    if (dispatch) this.wakeSoon();
    else if (this.isIdle(runs)) {
      if (evictNow) this.host.onIdle(this.sessionId, this);
      else this.deferIdle();
    }
  }

  private maybeReleaseFencedSteer(runs: readonly Run[]): void {
    if (!this.native.canReleaseInput || this.releaseCheck || this.worker || this.steerTasks.size || this.stopping()
      || this.interruptionTask || this.recoveryActive) return;
    const run = runs.find(awaitingFencedSteer);
    if (!run) { this.fencedSteerProbe = undefined; return; }
    if (!idleForRecovery(this.recoveryStatus())) return;
    const version = this.steerEvidenceVersion;
    if (this.fencedSteerProbe?.runId === run.id && this.fencedSteerProbe.version === version) return;
    this.fencedSteerProbe = { runId: run.id, version };
    const task = this.runtime.withSession(this.sessionId, () => releaseFencedSteer(this.ctrlDeps, this.sessionId, run.id), { detached: true })
      .then(released => { if (released) this.step(); }, () => undefined)
      .finally(() => { if (this.releaseCheck === task) this.releaseCheck = undefined; this.settle(); });
    this.releaseCheck = task;
  }

  /** Start a check, or return the deadline of a bounded retry for a transient provider read failure. */
  private maybeReleaseAfterLaterTurn(runs: readonly Run[]): number | undefined {
    if (this.host.closed || !this.attached() || !this.native.canReleaseAfterLaterTurn
      || this.worker !== undefined || this.interrupting || this.recoveryActive || this.releaseCheck !== undefined) return;
    const candidate = runs.find(awaitingLaterTurn);
    if (!candidate) { this.lastReleaseProbe = undefined; return; }
    let session: Session;
    try { session = this.store.getSession(this.sessionId); } catch { return; }
    if (session.archivedAt || session.terminalHold || !session.nativeSessionId
      || this.host.workspaceReserved(session) || this.native.pending?.(session.backendId ?? '')) return;
    const status = this.recoveryStatus();
    if (!eligibleForLaterTurnRelease(status)) return;
    const latestQueued = runs.findLast(run => queuedMessage(run, 'native/session-actor.laterTurn.latestQueued'));
    const terminal = session.terminalId ? this.store.findTerminal(session.terminalId) : undefined;
    const activeTurnId = status?.activeTurn?.turnId ?? status?.activeTurnId;
    const key = JSON.stringify([candidate.id, session.nativeSessionId, session.terminalId, terminal?.epoch, Boolean(terminal?.ownerId), status?.phase, activeTurnId, latestQueued?.id]);
    const previous = this.lastReleaseProbe?.key === key ? this.lastReleaseProbe : undefined;
    const attempts = (previous?.attempts ?? 0) + 1;
    if (attempts > 1 + SERVER_BUDGET.deliveryReleaseMaxRetries) return;
    const at = now();
    if (previous) {
      const left = SERVER_BUDGET.deliveryReleaseRetryMs - this.clock.elapsedSince(previous.checkedAt, at);
      if (left > 0) return at + left;
    }
    const probe = { key, checkedAt: at, attempts };
    this.lastReleaseProbe = probe;
    let released = false;
    let release!: (result: Promise<void>) => void;
    const gate = new Promise<Promise<void>>(resolve => { release = resolve; });
    const task = gate.then(inner => inner).finally(() => {
      probe.checkedAt = now();
      if (this.releaseCheck === task) this.releaseCheck = undefined;
      if (!this.host.closed && this.attached()) {
        if (released) { this.lastReleaseProbe = undefined; this.step(); }
        else this.settle();
      }
    });
    this.releaseCheck = task;
    release(this.runtime.withSession(this.sessionId, async () => {
      released = await releaseAfterLaterTurn(this.ctrlDeps, this.sessionId, candidate.id, () => this.worker !== undefined);
    }, { detached: true }).then(() => undefined, () => undefined));
  }

  phase(runs: readonly Run[] = this.store.listActiveRuns(this.sessionId)): SessionPhase {
    return phaseOf(runs, { stopping: this.interrupting || this.interruptionTask !== undefined, recovering: this.recoveryActive || pendingStopWrite(this.store, this.sessionId), sending: this.worker !== undefined || this.steerTasks.size > 0 });
  }

  private deferIdle(): void {
    if (this.idleQueued || this.host.closed) return;
    this.idleQueued = true;
    queueMicrotask(() => {
      this.idleQueued = false;
      if (this.host.closed || !this.attached() || !this.isIdle()) return;
      this.dropObserver();
      this.host.onIdle(this.sessionId, this);
    });
  }

  private shouldDispatch(runs: readonly Run[]): boolean {
    if (this.worker !== undefined || this.host.closed || this.host.draining()) return false;
    if (!runs.some(run => queuedMessage(run, 'native/session-actor.shouldDispatch.queued'))) return false;
    try {
      const session = this.store.getSession(this.sessionId);
      if (this.host.workspaceReserved(session) || this.native.pending?.(session.backendId ?? '')) return false;
    } catch { return false; }
    const { next, held } = this.admission(this.sessionId, runs);
    return Boolean(next && !held);
  }

  private wakeSoon(): void {
    if (this.waking || this.host.closed) return;
    this.waking = true;
    queueMicrotask(() => {
      this.waking = false;
      if (!this.host.closed && this.attached()) this.step();
    });
  }

  private workspaceBlocked(): boolean {
    try { return this.host.workspaceReserved(this.store.getSession(this.sessionId)); }
    catch { return false; }
  }

  private startWorker(runId: string): void {
    let release!: (result: Promise<void>) => void;
    const gate = new Promise<Promise<void>>(resolve => { release = resolve; });
    const work = gate.then(inner => inner).finally(() => {
      if (this.worker === work) { this.worker = undefined; this.workerRunId = undefined; }
      if (this.attached()) this.host.calls?.workerDone(runId);
      if (!this.host.closed && this.attached()) this.step();
    });
    this.worker = work;
    this.workerRunId = runId;
    release(this.runtime.withSession(this.sessionId, () => this.execute(runId)).then(() => undefined, () => undefined));
  }

  private ensureObserver(): void {
    if (this.unsubscribeObserver || this.subscribing) return;
    this.subscribing = true;
    try {
      const unsubscribe = this.native.subscribe(this.sessionId, message => this.observe(this.sessionId, message));
      if (!this.attached()) unsubscribe();
      else this.unsubscribeObserver = unsubscribe;
    } catch { /* unresolvable profile: the send fails the queued run with the same error */ }
    finally { this.subscribing = false; }
  }

  private dropObserver(): void {
    const unsubscribe = this.unsubscribeObserver;
    if (!unsubscribe) return;
    this.unsubscribeObserver = undefined;
    unsubscribe();
  }

  clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.timerAt = undefined;
  }

  private scheduleTimer(runs: readonly Run[], checkedAt?: number, releaseAt?: number): void {
    if (this.host.closed || !this.attached()) { this.clearTimer(); return; }
    const idleWindow = () => this.options.idleReconcileMs ?? IDLE_RECONCILE_MS;
    let at = nextLook({ runs, now: checkedAt ?? now(), intervalMs: this.options.intervalMs ?? 500, confirmationMs: this.options.confirmationMs ?? INPUT_CONFIRMATION_MS,
      elapsedSince: (since, at) => this.clock.elapsedSince(since, at),
      retryAt: id => this.nextAttempt.get(id) ?? 0, idleSince: id => this.idleSince.get(id), idleWindow, held: () => this.providerHold(runs) });
    if (releaseAt !== undefined && (at === undefined || releaseAt < at)) at = releaseAt;
    if (at === undefined) { this.clearTimer(); return; }
    if (this.timer && this.timerAt !== undefined && this.timerAt <= at) return;
    this.clearTimer();
    this.timerAt = at;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.timerAt = undefined;
      if (!this.host.closed && this.attached()) this.step();
    }, Math.max(0, at - now()));
    this.timer.unref?.();
  }

  private providerHold(runs: readonly Run[]): boolean {
    if (this.worker !== undefined || this.host.closed || this.host.draining()) return false;
    try { return heldByProvider(this.admission(this.sessionId, runs)); } catch { return false; }
  }

  private stopping(): boolean {
    return this.interrupting || pendingStopWrite(this.store, this.sessionId);
  }

  private watchDeliveries(runs: readonly Run[], at = now()): void {
    if (this.stopping()) return;
    watchDeliveries(this.obsDeps, runs, at);
  }

  private resumeDrainHeldSteers(): void {
    for (const runId of [...this.drainHeldSteers]) {
      this.drainHeldSteers.delete(runId);
      try { void this.steer(this.sessionId, runId).catch(() => undefined); } catch { /* sent on as a message or gone */ }
    }
  }

  private admission(sessionId: string, runs: readonly Run[], status = this.readStatus(sessionId)): Admission {
    const session = this.store.getSession(sessionId);
    const result = admission({
      runs, releasedUnheard: hasReleasedUnheardTurn(session, this.store.listReconcilableRuns(sessionId), id => this.store.findTerminal(id)), status,
      sending: this.worker !== undefined, stopping: this.interrupting,
      recovering: this.recoveryActive || pendingStopWrite(this.store, sessionId) || pendingStopReplacement(this.store, sessionId),
      workspaceReserved: this.host.workspaceReserved(session),
      waitsWhileStarting: Boolean(this.traits(session.backendId).acceptsInputWhileBusy),
      providerHold: this.native.dispatchHold?.(session),
      pendingRelaunch: Boolean(session.configPending && this.traits(session.backendId).relaunchesForPendingConfig),
      steerTurnSettled: run => this.store.isSteerTargetTurnEnded(run),
      retryAt: runId => this.nextAttempt.get(runId) ?? 0, now: now(),
    });
    return !result.held && result.next && this.host.calls?.queued(result.next) ? {} : result;
  }

  private readStatus(sessionId: string): NativeStatus | undefined {
    try { return this.native.status(sessionId); } catch { return undefined; }
  }

  /** A held idle screen cannot spend a recovery retry or signal a return to the prompt. */
  private recoveryStatus(status = this.readStatus(this.sessionId)): NativeStatus | undefined {
    return status?.phase === 'idle' ? turnEndEvidence(status, this.native.dispatchHold?.(this.store.getSession(this.sessionId))) : status;
  }

  private sendOrphanedSteers(sessionId: string, runs: readonly Run[]): boolean {
    const orphaned = runs.filter(run => lifecycleOf(run)?.role === 'steer' && ['queued', 'preparing'].includes(lifecycleOf(run)!.ingress.kind) && !this.steerTasks.has(run.id));
    if (!orphaned.length) return false;
    const status = this.recoveryStatus(this.readStatus(sessionId));
    let moved = false;
    for (const run of orphaned) if (steerTurnEnded(run, status, item => this.store.isSteerTargetTurnEnded(item))) moved = this.requeueSteer(run.id) || moved;
    return moved;
  }

  private requeueSteer(runId: string): boolean {
    this.pendingSteerOutcomes.delete(runId);
    this.nextAttempt.delete(runId);
    return Boolean(this.store.requeueSteer(runId));
  }

  private armDelivery(run: Run, initial: NonNullable<Run['native']>): { prepareAt: number; checkpoint: boolean } | undefined {
    if (this.host.closed || inputStep(run, 'native/session-actor.armDelivery') !== 'queued') return undefined;
    const checkpoint = Boolean(this.options.beforeTurn && !initial.checkpointAttempted && !isSlashCommand(initial));
    const prepareAt = now();
    if (!this.store.applyRunEvent(run.id, { type: 'taken' }, {
      delivery: 'preparing', stage: 'runtime', attempt: initial.attempt + 1,
      // The reason the previous attempt waited belongs to that attempt.
      ...(initial.diagnostic?.stage === 'waiting' ? { diagnostic: undefined } : {}),
      ...(checkpoint ? { checkpointAttempted: true } : {}),
      timings: { ...initial.timings, prepareAt },
    })) return undefined;
    return { prepareAt, checkpoint };
  }

  private openDelivery(run: Run, armed: { prepareAt: number; checkpoint: boolean }): Session {
    const session = this.store.getSession(run.sessionId);
    if (session.archivedAt) throw new AppError('ARCHIVED_SESSION', 'This conversation is archived', 409);
    const project = this.store.getProject(session.projectId);
    if (project.archivedAt) throw new AppError('ARCHIVED_PROJECT', 'Restore this project before running a conversation', 409);
    const supportsMember = this.traits(session.backendId).startsNewTopic ?? isAssistantBackend(session.backendId);
    if ((project.system === 'assistant' || Boolean(session.agentMemberId)) && !supportsMember) throw new AppError('ASSISTANT_BACKEND_UNSUPPORTED', 'This Agent backend does not support team member isolation', 409);
    if (armed.checkpoint) void Promise.resolve().then(() => this.options.beforeTurn!(session, run, armed.prepareAt)).catch(() => undefined);
    return session;
  }

  private async execute(runId: string): Promise<void> {
    const run = this.store.getRun(runId);
    if (steerRun(run, 'native/session-actor.execute.steer')) throw new AppError('STEER_ACTION_UNSUPPORTED', 'A steer message cannot be sent as a new turn', 409);
    if (this.host.draining()) return;
    if (!run.native || inputStep(run, 'native/session-actor.execute.queued') !== 'queued') return;
    const initial = run.native;
    const armed = this.armDelivery(run, initial);
    if (!armed) return;
    try {
      const session = this.openDelivery(run, armed);
      const result = await this.adapter.startTurn({
        session, run, initial, isSlash: isSlashCommand(initial),
        isClosed: () => this.host.closed,
        isInterrupting: () => this.interrupting,
        readStatus: (sessionId) => this.readStatus(sessionId),
      });
      this.observeSnapshot(session.id, result);
    } catch (error) {
      this.recoverDelivery(runId, initial, {}, error);
    }
  }

  private observeSnapshot(sessionId: string, result: TurnDeliveryResult): void {
    if (!result.snapshot) return;
    this.observe(sessionId, { type: 'events', events: result.snapshot.events });
    this.observe(sessionId, { type: 'status', status: result.snapshot.status });
  }

  private recoverDelivery(runId: string, initial: NonNullable<Run['native']>, options: { now?: boolean; expectedStop?: NativeStopRequest }, error: unknown): void {
    const run = this.store.getRun(runId);
    const delivery = inputStep(run, 'native/session-actor.recoverDelivery');
    if (delivery === 'other') return;
    const message = safeDiagnostic(error instanceof Error ? error.message : '无法执行消息');
    const code = error instanceof AppError ? error.code : '';
    if (delivery === 'writing' && (LAUNCH_REFUSED.has(code) || code === INPUT_NOT_TAKEN)) {
      // The fence went down, but either the terminal service refused the launch before any process existed or
      // the backend withdrew a partial write unsubmitted: nothing ran, so this is a plain failure the message can
      // be restored from, not an unconfirmed send. Dropping `dispatchAt` is what lets `control.ts#canRestore` offer it back.
      const { dispatchAt: _dispatchAt, ...timings } = run.native?.timings ?? {};
      this.store.applyRunEvent(runId, { type: 'not_sent', restorable: true }, {
        delivery: 'failed', stage: 'prepare', timings,
        diagnostic: { code, message, stage: run.native?.stage, at: new Date().toISOString() },
      }, { state: 'failed', ...runFailure('RUN_NOT_SENT', { reason: code === INPUT_NOT_TAKEN ? 'input' : 'launch' }) });
    } else if (delivery === 'writing' || delivery === 'awaiting_echo') {
      this.store.applyRunEvent(runId, { type: 'unconfirmed', cause: 'no_receipt' }, {
        delivery: 'uncertain', stage: 'confirmation',
        diagnostic: { ...(error instanceof AppError ? { code: error.code } : {}),
          message, stage: run.native?.stage, at: new Date().toISOString() },
      }, { state: 'interrupted', ...runFailure('RUN_DELIVERY_UNCONFIRMED') });
    } else if (delivery === 'preparing') {
      if (code === 'NATIVE_STEER_FALLBACK_UNPROVEN' && run.native?.inputReleaseProofRequired) {
        this.store.applyRunEvent(runId, { type: 'steer_unproven', target: steerTargetOf(run.native) }, { intent: 'steer', delivery: 'uncertain', stage: 'steer_confirmation' },
          { state: 'interrupted', ...runFailure('RUN_DELIVERY_UNCONFIRMED') });
        return;
      }
      if (code === 'NATIVE_STOP_TARGET_CHANGED' && options.now && options.expectedStop) {
        const { promotedAt: _promoted, ...timings } = run.native?.timings ?? {};
        this.store.applyRunEvent(runId, { type: 'returned' }, { delivery: 'queued', stage: undefined, timings }, { state: 'queued', error: undefined });
        throw error;
      }
      if (isNativeOperationDeferred(code)) {
        const { blockedAt: since, ...timings } = run.native?.timings ?? {};
        const session = this.store.getSession(run.sessionId);
        const pendingRelaunch = Boolean(session.configPending && this.traits(session.backendId).relaunchesForPendingConfig);
        const providerHold = this.native.dispatchHold?.(session);
        const status = this.readStatus(run.sessionId);
        const runtimeHold = runtimeAdmissionHold({
          status,
          providerHold,
          releasedUnheard: hasReleasedUnheardTurn(session, this.store.listReconcilableRuns(run.sessionId), id => this.store.findTerminal(id)),
          pendingRelaunch,
          waitsWhileStarting: Boolean(this.traits(session.backendId).acceptsInputWhileBusy),
        });
        const softWait = pendingRelaunch || Boolean(runtimeHold);
        const blockedAt = (code === 'CLI_BUSY' || code === 'CLI_INTERACTION_REQUIRED') && !softWait ? since ?? now() : undefined;
        const limit = this.options.busyLimitMs ?? CLI_BUSY_LIMIT_MS;
        // Why the backend turned the message back. Without it a run that waited for minutes leaves no trace of which check held it.
        const diagnostic = { code, message, stage: 'waiting', at: new Date().toISOString() };
        if (blockedAt !== undefined && this.clock.elapsedSince(blockedAt) >= limit) {
          this.store.applyRunEvent(runId, { type: 'not_sent', restorable: true }, { delivery: 'failed', stage: 'prepare', timings, diagnostic }, {
            state: 'failed', ...runFailure('RUN_NOT_SENT', { reason: 'terminal' }),
          });
          return;
        }
        // Once the provider advertises the obstruction, only observation can move the queue.
        if (runtimeHold) this.nextAttempt.delete(run.id);
        else this.nextAttempt.set(run.id, now() + 1500);
        const refusal: RunEvent = blockedAt === undefined ? { type: 'deferred' }
          : { type: 'refused', at: blockedAt, reason: code === 'CLI_INTERACTION_REQUIRED' ? 'interaction' : 'cli_busy' };
        this.store.applyRunEvent(run.id, refusal, { delivery: 'queued', stage: initial.stage === 'interrupt_followup' ? 'interrupt_followup' : code === 'CLI_INTERACTION_REQUIRED' ? 'interaction' : 'waiting', timings: blockedAt === undefined ? timings : { ...timings, blockedAt }, diagnostic }, { state: 'queued', error: undefined });
      } else {
        this.store.applyRunEvent(runId, { type: 'not_sent', restorable: true }, { delivery: 'failed', stage: 'prepare',
          diagnostic: { ...(code ? { code } : {}), message, stage: run.native?.stage, at: new Date().toISOString() } },
        { state: 'failed', error: message, errorRef: errorRefOf(error) });
      }
    }
  }

  private traits(backendId: string | undefined): NativeBackendTraits {
    return (backendId && this.native.traits?.(backendId)) || {};
  }

  steer(sessionId: string, runId: string): Promise<Run> {
    const existing = this.steerTasks.get(runId);
    if (existing) return existing;
    const run = this.store.getRun(runId);
    if (this.host.workspaceReserved(this.store.getSession(sessionId))) return Promise.reject(this.host.workspaceBusy());
    if (run.sessionId !== sessionId || !run.native || !steerRun(run, 'native/session-actor.steer.steer')) throw new AppError('RUN_NOT_FOUND', 'The steer message does not exist', 404);
    if (inputStep(run, 'native/session-actor.steer.queued') !== 'queued') return Promise.resolve(run);
    if (this.host.draining()) { this.drainHeldSteers.add(runId); return Promise.resolve(run); }
    const task = this.runtime.withSession(sessionId, async () => {
      const current = this.store.getRun(runId);
      if (!current.native || inputStep(current, 'native/session-actor.steer.current') !== 'queued') return current;
      this.store.applyRunEvent(runId, { type: 'taken' }, { delivery: 'preparing', stage: 'steer_preparing', attempt: current.native.attempt + 1 });
      try {
        const check = () => {
          if (this.host.closed) throw new AppError('DISPATCH_STOPPED', 'The service is shutting down; the steer message was not sent', 503);
          if (this.stopping()) throw new AppError('NATIVE_INTERRUPT_IN_PROGRESS', 'The current turn is stopping; the steer message was not sent', 409);
          const session = this.store.getSession(sessionId);
          if (session.archivedAt) throw new AppError('ARCHIVED_SESSION', 'This conversation is archived', 409);
          const status = this.native.status(sessionId), target = status.activeTurn;
          if (status.interaction || (status.phase === 'attention' && status.requiredAction)) throw new AppError('CLI_INTERACTION_REQUIRED', 'Handle the pending action first', 409);
          if (!target || session.nativeSessionId !== current.native!.nativeSessionId || target.nativeSessionId !== current.native!.nativeSessionId || target.turnId !== current.native!.nativeTurnId) {
            throw new AppError('STEER_TARGET_CHANGED', 'The target turn ended or changed; the steer message was not sent', 409);
          }
          if (this.store.listActiveRuns(sessionId).some(other => other.id !== runId && holdsUnconfirmed(other, status, item => this.store.isSteerTargetTurnEnded(item)))) {
            throw new AppError('NATIVE_DELIVERY_UNCERTAIN', 'Another message has an unconfirmed outcome; check it first', 409);
          }
          return session;
        };
        const session = check();
        const result = await this.adapter.steerTurn(session, current, binding => {
          if (!steerRun(this.store.getRun(runId), 'native/session-actor.steer.sentOn')) throw new AppError('RUN_CANCELLED', 'The steer message was sent on as the next message', 409);
          check();
          if (binding?.nativeSessionId && binding.nativeSessionId !== current.native!.nativeSessionId || binding?.nativeTurnId && binding.nativeTurnId !== current.native!.nativeTurnId) {
            throw new AppError('STEER_TARGET_CHANGED', 'The steer target changed', 409);
          }
          if (this.native.commitDispatchFence) return this.native.commitDispatchFence(runId, binding);
          const fencedAt = now();
          const changed = this.store.applyRunEvent(runId, {
            type: 'fenced', at: fencedAt, target: steerTargetOf({ ...this.store.getRun(runId).native, ...binding }),
            ...(binding?.inputReleaseProofRequired ? { releaseProofRequired: true as const } : {}),
          }, { ...binding, delivery: 'dispatching', stage: 'steer_input', timings: { ...this.store.getRun(runId).native?.timings, dispatchAt: fencedAt } });
          if (!changed) throw new AppError('RUN_CANCELLED', 'The steer message was cancelled', 409);
          return changed;
        }, () => this.ensureObserver(), check);
        const delivered = this.store.getRun(runId);
        if (result?.deferred) {
          this.store.applyRunEvent(runId, { type: 'step', step: 'awaiting_boundary' }, { stage: 'steer_waiting_boundary' });
          return this.store.getRun(runId);
        }
        const step = inputStep(delivered, 'native/session-actor.steer.delivered');
        if (step === 'preparing') throw new AppError('STEER_REJECTED', 'The backend has not accepted the steer message', 409);
        const sentAt = now();
        const sent = { timings: { ...delivered.native!.timings, inputSentAt: sentAt, ...(result?.submitted ? {} : { providerAcceptedAt: sentAt }) } };
        if (step === 'writing') {
          this.store.applyRunEvent(runId, { type: 'submitted', at: sentAt, ...(result?.submitted ? {} : { providerAccepted: true as const }) },
            { delivery: 'input_sent', stage: 'steer_confirmation', ...sent });
        } else this.store.annotateNativeRun(runId, sent);
        const snapshot = await this.native.snapshot(sessionId).catch(() => undefined);
        if (snapshot) this.observe(sessionId, { type: 'events', events: snapshot.events });
      } catch (error) {
        const failed = this.store.getRun(runId);
        const delivery = inputStep(failed, 'native/session-actor.steer.failed');
        const code = error instanceof AppError ? error.code : undefined;
        const message = safeDiagnostic(error instanceof Error ? error.message : String(error));
        if (delivery === 'queued' || delivery === 'preparing') {
          if (code === 'STEER_TARGET_CHANGED' || code === 'NATIVE_STEER_TARGET_GONE' || code === 'NATIVE_INTERRUPT_IN_PROGRESS' || code === 'DISPATCH_STOPPED') {
            this.requeueSteer(runId);
          } else {
            this.pendingSteerOutcomes.delete(runId);
            this.store.applyRunEvent(runId, { type: 'not_sent', restorable: true }, {
              delivery: 'failed', stage: 'steer_rejected',
              diagnostic: { ...(code ? { code } : {}), message, stage: failed.native?.stage, at: new Date().toISOString() },
            }, {
              state: 'failed', ...(error instanceof Error ? { error: message, errorRef: errorRefOf(error) } : runFailure('RUN_NOT_SENT', { reason: 'steer' })),
            });
          }
        } else if (delivery !== 'other' || lifecycleOf(failed)?.ingress.kind === 'unconfirmed_blocking') {
          const definite = !failed.native!.inputReleaseProofRequired && code !== undefined && ['STEER_TARGET_CHANGED', 'STEER_REJECTED', 'STEER_UNSUPPORTED', 'RUN_CANCELLED'].includes(code);
          if (definite) this.pendingSteerOutcomes.delete(runId);
          this.store.applyRunEvent(runId, definite ? { type: 'rejected' } : { type: 'unconfirmed', cause: 'no_receipt' }, { delivery: definite ? 'failed' : 'uncertain', stage: definite ? 'steer_rejected' : 'steer_confirmation',
            diagnostic: { ...(code ? { code } : {}), message, stage: failed.native?.stage, at: new Date().toISOString() },
          }, {
            state: definite ? 'failed' : 'interrupted', ...(definite && error instanceof Error ? { error: message, errorRef: errorRefOf(error) } : runFailure('RUN_DELIVERY_UNCONFIRMED')),
          });
        }
      }
      return this.store.getRun(runId);
    }).finally(() => { this.steerTasks.delete(runId); this.step(); });
    this.steerTasks.set(runId, task);
    return task;
  }

  private apply(sessionId: string, message: DispatchObservation): void {
    this.steerEvidenceVersion++;
    if (message.type === 'events' && message.events.some(event => ['user_message_chunk', 'run_completed', 'run_failed', 'run_cancelled'].includes(event.type))) {
      this.lastReleaseProbe = undefined;
      if (!this.interruptionTask) {
        const stopped = recoverableStreamedStops(this.store, sessionId).find(receipt =>
          (receipt.result === 'unconfirmed' || needsStopJournal(receipt.outcome))
          && receipt.request.turnId && message.events.some(event => isTurnOutcome(event) && event.nativeTurnId === receipt.request.turnId));
        if (stopped) queueMicrotask(() => {
          if (!this.interruptionTask && !this.host.closed) void this.resumeStop(stopped).catch(() => undefined);
        });
      }
    } else if (message.type === 'status') {
      if (pendingStopWrite(this.store, sessionId)) return;
      const idle = idleForRecovery(this.recoveryStatus(message.status));
      if (message.recheckDelivery || (idle && !this.lastStatusIdle)) this.lastReleaseProbe = undefined;
      this.lastStatusIdle = idle;
      // A startup can first look busy and then reveal a setup prompt. Time spent waiting for
      // the user must not expire the first retry when the CLI reconnects after that prompt.
      if (message.status.phase === 'attention' && (message.status.requiredAction || message.status.interaction)) {
        for (const run of this.store.listActiveRuns(sessionId)) {
          const ingress = lifecycleOf(run)?.ingress;
          if (!run.native || !(ingress?.kind === 'queued' && ingress.refused !== undefined)) continue;
          const { blockedAt: _blockedAt, ...timings } = run.native.timings ?? {};
          this.store.applyRunEvent(run.id, { type: 'unblocked' }, { timings });
        }
      }
    }
    applyObservation(this.obsDeps, sessionId, message);
  }

  cancel(sessionId: string, runId: string): Run {
    const run = this.store.getRun(runId);
    if (run.sessionId !== sessionId || !run.native) throw new AppError('RUN_NOT_FOUND', 'The message does not exist', 404);
    const changed = retractRun(this.store, runId);
    if (!changed && !endedBeforeStop(run, false)) throw new AppError('RUN_ALREADY_DISPATCHED', 'The message may already be running; use Stop instead', 409);
    this.pendingSteerOutcomes.delete(runId);
    return changed ?? run;
  }

  acceptCancel(sessionId: string, runId: string, requestId: string, onAccepted: StopAccepted): Promise<Run | undefined> {
    const run = this.store.getRun(runId);
    if (run.sessionId !== sessionId || !run.native) throw new AppError('RUN_NOT_FOUND', 'The message does not exist', 404);
    return beginInterrupt(this.ctrlDeps, sessionId, { runStop: { requestId, commandId: run.commandId }, onAccepted, queueOnly: true });
  }

  async check(sessionId: string, runId: string): Promise<NativeRunRecovery> {
    const stop = recoverableStreamedStops(this.store, sessionId).find(item =>
      item.targets?.some(([id]) => id === runId) || item.runCommandId && this.store.getRun(runId).commandId === item.runCommandId);
    if (stop && !this.interruptionTask) await this.resumeStop(stop).catch(() => undefined);
    const result = await checkRecovery(this.ctrlDeps, sessionId, runId);
    if (this.native.canReleaseAfterLaterTurn && awaitingLaterTurn(result.run)
      && !this.worker && !this.interrupting && !this.recoveryActive) {
      const released = await this.runtime.withSession(sessionId, () =>
        releaseAfterLaterTurn(this.ctrlDeps, sessionId, runId, () => this.worker !== undefined), { detached: true }).catch(() => false);
      if (released) {
        this.lastReleaseProbe = undefined;
        this.step();
        const latest = this.store.getRun(runId);
        const queuedRunIds = this.store.listActiveRuns(sessionId)
          .filter(run => queuedMessage(run, 'native/session-actor.check.queued')).map(run => run.id);
        return { run: latest, canContinue: false, queuedRunIds };
      }
    }
    return result;
  }

  continue(sessionId: string, runId: string, queuedRunIds: string[]): Promise<Run> {
    return continueRecovery(this.ctrlDeps, sessionId, runId, queuedRunIds, () => this.worker !== undefined);
  }

  interrupt(sessionId: string, stop?: NativeStopRequest | NativeRunStopRequest, onAccepted?: StopAccepted): Promise<Run | undefined> {
    return beginInterrupt(this.ctrlDeps, sessionId, stop && 'commandId' in stop ? { runStop: stop, onAccepted } : { stop, onAccepted });
  }

  resumeStop(receipt: StopReceipt): Promise<Run | undefined> {
    const { operation, request, replacementRunId, replacementFingerprint, promotedRunId, runCommandId } = receipt;
    return beginInterrupt(this.ctrlDeps, this.sessionId, {
      ...(runCommandId ? { runStop: { commandId: runCommandId, requestId: request.requestId } } : { stop: request }),
      ...(replacementRunId ? { commandId: operation, submit: () => this.store.getRun(replacementRunId) } : {}),
      replacementFingerprint, promotedRunId, queueOnly: receipt.queueOnly,
    });
  }

  interruptRun(sessionId: string, runId: string): Promise<void> {
    return beginRunInterrupt(this.ctrlDeps, sessionId, runId);
  }

  interruptAndSend(sessionId: string, commandId: string, submit: () => Run, stop?: NativeStopRequest, replacementFingerprint?: string, onAccepted?: StopAccepted): Promise<Run> {
    if (!commandId || commandId.length > 200) return Promise.reject(new AppError('INVALID_COMMAND_ID', 'commandId must be a non-empty string up to 200 characters'));
    if (stop && !replacementFingerprint) return Promise.reject(new AppError('NATIVE_STOP_CONFLICT', 'The replacement message must keep its original identity', 409));
    return beginInterrupt(this.ctrlDeps, sessionId, { commandId, submit, stop, replacementFingerprint, onAccepted }).then(run => {
      if (!run) throw new AppError('NATIVE_INTERRUPT_SUBMISSION_FAILED', 'The turn stopped, but the follow-up message could not be queued', 500);
      return run;
    });
  }

  sendQueuedNow(sessionId: string, runId: string, stop?: NativeStopRequest, onAccepted?: StopAccepted): Promise<Run> {
    const operationKey = `queued:${runId}`;
    const inFlight = this.interruptionTask;
    if (!stop && inFlight?.commandId === operationKey) {
      return inFlight.task.then(run => {
        if (!run) throw new AppError('NATIVE_INTERRUPT_SUBMISSION_FAILED', 'The turn stopped, but the queued message could not be promoted', 500);
        return run;
      });
    }

    let run: Run;
    try { run = this.store.getRun(runId); }
    catch (error) { return Promise.reject(error); }
    if (run.sessionId !== sessionId || !run.native) return Promise.reject(new AppError('RUN_NOT_FOUND', 'The message does not exist', 404));
    if (steerRun(run, 'native/session-actor.promote.steer')) return Promise.reject(new AppError('STEER_ACTION_UNSUPPORTED', 'A steer message cannot interrupt and be sent as a new turn', 409));
    if (onAccepted && stop && readStopReceipt(this.store, sessionId, stop)) {
      return beginInterrupt(this.ctrlDeps, sessionId, { commandId: operationKey, submit: () => run, promotedRunId: runId, stop, onAccepted })
        .then(result => result ?? run);
    }
    const promoted = followsStop(run, 'native/session-actor.promote.followsStop') || Number.isFinite(run.native.timings?.promotedAt);
    if (promoted && !onAccepted) return Promise.resolve(run);
    if (promoted || !(inputStep(run, 'native/session-actor.promote.step') === 'queued')) {
      return Promise.reject(new AppError('NATIVE_RUN_NOT_QUEUED', 'Only a message that is still queued can run now', 409));
    }

    const submit = () => {
      const current = this.store.getRun(runId);
      if (current.sessionId !== sessionId || !current.native) throw new AppError('RUN_NOT_FOUND', 'The message does not exist', 404);
      if (followsStop(current, 'native/session-actor.promote.current.followsStop') || Number.isFinite(current.native.timings?.promotedAt)) return current;
      if (!(inputStep(current, 'native/session-actor.promote.current.step') === 'queued')) {
        throw new AppError('NATIVE_RUN_NOT_QUEUED', 'The queued message was cancelled or already started', 409);
      }
      this.nextAttempt.delete(runId);
      return current;
    };
    return beginInterrupt(this.ctrlDeps, sessionId, { commandId: operationKey, submit, promotedRunId: runId, stop, onAccepted }).then(promoted => {
      if (!promoted) throw new AppError('NATIVE_INTERRUPT_SUBMISSION_FAILED', 'The turn stopped, but the queued message could not be promoted', 500);
      return promoted;
    });
  }
}
