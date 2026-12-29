import { randomUUID } from 'node:crypto';
import { lifecycleOf } from '../../store/run-lifecycle.js';
import { deliveredMessage } from '../input-release.js';
import { AppError } from '../../errors.js';
import { recordCompatSignal } from '../../compat-signals.js';
import type { NativeActivity, NativeInteraction, NativeInteractionResponse, NativeInteractionResult, NativeModelFallback, NativeRuntimeActionRequest, NativeRuntimeControl, NativeStatus, NativeTurnTarget, NativeWorkbenchEvent, Project, Run, Session, TerminalInfo } from '../../../../../packages/contracts/src/index.js';
import { APPLY_CONFIG_ACTION } from '../../../../../packages/contracts/src/native.js';
import { isLiveActivity, withActivity } from '../../journal/activity.js';
import { DeferredSteerInputs } from '../shared/deferred-steer.js';
import { isVerifiedCliVersion, type CliVersionRange } from '../shared/cli-version.js';
import { parseNativeModelSelection } from '../shared/model-selection.js';
import type { NativeBackendHost, NativeBackendProfileConfig, NativeBackendSendRequest, NativeControlMessage, NativeInterruptOptions, NativeInterruptOutcome } from '../types.js';
import { ClaudeHookBridge } from './hook-bridge.js';
import { waitFor } from '../shared/wait-for.js';
import { findClaudeTranscript } from './transcript-files.js';
import { claudeModelBase, isClaudeModelAlias, sameConcreteClaudeModel } from './models.js';
import { CLAUDE_TURN_FAILED } from './rows.js';
import type { ClaudeAutoModeChecks } from './auto-mode.js';
import { ClaudeTranscriptChanges } from './transcript-source.js';
import { activeTurnOf, initialState, phaseOf, reduce, type ClaudeProcess, type ClaudeSessionState, type ClaudeSignal, type Transition } from './session-state.js';
import { executableOf, runHelp, backendId, CLAUDE_CLI_VERSIONS, configDirOf } from './launch.js';
import { ComposerDriver, type PendingSend } from './composer.js';
import { ClaudeHookOverlay } from './hook-overlay.js';
import { ClaudeInteractions } from './interactions.js';
import { TranscriptAdoption } from './title-adoption.js';
import { LaunchCrashGuard } from './launch-guard.js';
import { ReadyGate } from './ready-gate.js';
import type { WorkspaceObserver } from '../shared/workspace-observer.js';
import { ClaudeSends } from './sends.js';
import { ClaudeStops, type WithdrawnTurn } from './stops.js';
import { ClaudeTerminalBinding } from './binding.js';
import { ClaudeTranscriptReads } from './transcript-reads.js';
import { isClaudeScreenInteraction } from './screen-dialog.js';
import { ClaudeScreenWatch } from './screen-watch.js';
import { ClaudeHookRoutes } from './hook-routes.js';
import { ClaudeSurfaceReader } from './surface.js';
import { admit, type AdmissionRejection } from './admission.js';
import { relaunchControl } from './config-control.js';
import { ClaudeSurfaceObservation } from './surface-observation.js';

export { QUICK_EXIT_MS, QUICK_EXIT_LIMIT } from './launch-guard.js';
/**
 * The composer and background footer used for screen convergence have been verified in this range.
 */
const SCREEN_CONVERGENCE_VERSIONS: CliVersionRange = { minimum: '2.1.302', testedThrough: CLAUDE_CLI_VERSIONS.testedThrough };
/**
 * A turn that is neither ended nor showing any sign of life — no transcript growth, no hook — for this long
 * is reported with a notice. Ending it requires a record, a hook, or sustained positive idle evidence.
 */
const TURN_SILENCE_MS = 30 * 60_000;
const TURN_SILENCE_NOTICE = 'Claude Code has shown no activity; check the terminal.';
const STARTUP_FAILED_MESSAGE = 'Claude Code startup timed out; check the terminal.';
const QUEUED_SURFACE_NOTICE = 'Messages are queued until the Claude Code input prompt is ready.';
/** The SurfaceTracker's 2 s prose settlement window plus one screen poll. */
const QUEUED_TERMINAL_NOTICE = 'Open the Claude Code terminal to let queued messages continue.';
const SURFACE_TERMINAL_ACTION = { reason: 'terminal', target: 'terminal' } satisfies NonNullable<NativeStatus['requiredAction']>;

export class ClaudeSessionRuntime {
  readonly nativeSessionId: string;
  readonly transcript: ClaudeTranscriptReads;
  readonly listeners = new Set<(message: NativeControlMessage) => void>();
  /** Live process and hook state. The control view reads transcript turns from the serving cursor. */
  private state = initialState();
  private current: NativeStatus = { phase: 'offline', transcript: 'unavailable' };
  // The journal feed can reach WatchHub between terminal observations.
  get status(): NativeStatus {
    const status = this.host.transcript ? this.withActivities(this.current) : this.current;
    const phase = this.phase();
    const activeTurnId = this.activeTurnId(phase);
    const activeTurn = phase === 'busy' || phase === 'attention' ? this.nativeTurn ?? this.journalTarget() : undefined;
    if (status.phase === phase && status.activeTurnId === activeTurnId && status.activeTurn?.turnId === activeTurn?.turnId
      && status.activeTurn?.ownerRunId === activeTurn?.ownerRunId) return status;
    const { activeTurnId: _previous, activeTurn: _target, ...rest } = status;
    return { ...rest, phase, ...(activeTurnId ? { activeTurnId } : {}), ...(activeTurn ? { activeTurn } : {}) };
  }

  private withActivities(status: NativeStatus): NativeStatus {
    return withActivity(status, this.state.process === 'exited' ? [] : this.reads.activities(), { upgradePhase: false });
  }
  private readonly surfaceReader: ClaudeSurfaceReader;
  private readonly surfaceObservation: ClaudeSurfaceObservation;

  private monitorStarted = false;
  /** The most recent named end from a live hook, while its transcript rows catch up. */
  private lastHookEnd?: { turnId: string; status: 'completed' | 'failed' | 'cancelled'; error?: string };
  /** The current terminal blocker, with its tool call when a foreground question owns it. */
  private screenBlocker?: { questionToolUseId?: string; turnId?: string };
  private get screenAttention(): boolean { return this.screenBlocker !== undefined; }
  private readonly readyGate = new ReadyGate({
    phase: () => this.current.phase,
    process: () => this.state.process,
    isDisposed: () => this.disposed,
    onFail: () => { this.setStatus({ ...this.current, notice: STARTUP_FAILED_MESSAGE, noticeLevel: 'error', connection: { state: 'failed', message: STARTUP_FAILED_MESSAGE } }); },
    onOpen: () => { this.dispatchSignal({ type: 'process', process: 'alive' }, { ...this.current, notice: undefined, noticeLevel: undefined }); },
  });
  private readonly launchGuard: LaunchCrashGuard;
  private readonly adoption: TranscriptAdoption;
  private readonly overlay: ClaudeHookOverlay;
  private readonly composer: ComposerDriver;
  private nativeTurn?: NativeTurnTarget & { ownerRunId?: string };
  private readonly steerTools = new Set<string>();
  private readonly steering: DeferredSteerInputs;
  private readonly interactions: ClaudeInteractions;
  private readonly statusWaiters = new Set<() => void>();
  /** Hooks can prove execution before the CLI flushes its assistant/tool rows. */
  private outputPromptId?: string;
  /** The last committed turn identity observed by this runtime. */
  private journalTurnKey?: string;
  private releaseTranscript?: () => void;
  /** Counts the turns that have started, so a stop can tell "my turn ended" from "another began". */
  private turnSeq = 0;
  /** A prompt hook can arrive before the conversation is committed to its transcript. */
  private conversationSubmitted = false;
  /** Last sign of life from the CLI (a hook, transcript growth), for the long-silence notice. */
  private lastActivityAt = Date.now();
  private silenceNoticed = false;
  /** A notice about one turn (a response Claude never confirmed), and the turn it is about. */
  private turnNotice?: { text: string; turnSeq: number };
  private disposed = false;
  /** When the CLI was first found gone since it last ran (see `exitedAt`). */
  private exitSeen?: string;
  private observedModel?: string;
  private statusLineModel?: string;
  private session: Session;

  private readonly sends: ClaudeSends;
  private readonly stops: ClaudeStops;
  private readonly binding: ClaudeTerminalBinding;
  private readonly reads: ClaudeTranscriptReads;
  private readonly watch: ClaudeScreenWatch;
  private readonly hooks: ClaudeHookRoutes;
  constructor(private readonly host: NativeBackendHost, session: Session, private readonly project: Project, profile: NativeBackendProfileConfig, private readonly resumeRequested: boolean, private readonly bridge: ClaudeHookBridge, adoptClear: (nativeSessionId: string) => Promise<ClaudeSessionRuntime | undefined>, launchNotice?: string, private readonly changes?: ClaudeTranscriptChanges, private readonly observer?: WorkspaceObserver, private readonly autoMode?: ClaudeAutoModeChecks) {
    this.session = session;
    this.surfaceReader = new ClaudeSurfaceReader(host.terminal, () => this.nativeTurnOpen());
    this.surfaceObservation = new ClaudeSurfaceObservation({
      terminalId: () => this.binding.terminalId,
      cliVersion: () => this.binding.cliVersion,
      disposed: () => this.disposed,
      process: () => this.state.process,
      nativeTurnOpen: () => this.nativeTurnOpen(),
      hasQueuedRun: () => this.hasQueuedRun(),
      journalTurnId: () => this.openJournalTurn()?.turnId,
      turnSeq: () => this.turnSeq,
      session: () => this.session,
      getSession: id => this.host.getSession(id),
      status: () => this.current,
      setStatus: (...args) => this.setStatus(...args),
    });
    this.launchGuard = new LaunchCrashGuard({
      host,
      session: () => this.session,
      isDisposed: () => this.disposed,
      isTerminalExited: () => this.binding.terminalExited,
    });
    this.adoption = new TranscriptAdoption({
      host,
      session: () => this.session,
      emit: message => this.emit(message),
    });
    // Adopted terminals have no launch record in this process. All screen walks use the same version probe.
    const cliVersion = async (terminalId?: string) => terminalId && terminalId !== this.binding.terminalId ? undefined
      : this.binding.cliVersion ?? (await runHelp(executableOf(this.binding.profile)).catch(() => undefined))?.parsed.text;
    this.composer = new ComposerDriver({
      terminal: host.terminal,
      surfaceReader: this.surfaceReader,
      sessionId: () => this.session.id,
      assertExpectedStop: (stop, terminalId, allowEnded) => this.stops.assertExpectedStop(stop, terminalId, allowEnded),
      cliVersion,
      // The CLI stops background tasks one row at a time but the request is for all of them, and each stop is proved by
      // the transcript's own report (`stops.ts#stopBackground`). What has to hold before the key is the stop's target.
      fenceBackgroundStop: async (terminal, _label, expectedStop) => {
        if (expectedStop) await this.stops.assertExpectedStop(expectedStop, terminal.id);
      },
    });
    this.interactions = new ClaudeInteractions({
      host,
      project,
      observer,
      session: () => this.session,
      status: () => this.current,
      mainTurn: () => this.controlState().mainTurn,
      isDisposed: () => this.disposed,
      transcript: () => this.transcript,
      setStatus: status => this.setStatus(status),
      setTurnNotice: (status, notice) => {
        this.turnNotice = { text: notice, turnSeq: this.turnSeq };
        this.setStatus({ ...status, notice });
      },
      dispatchSignal: (signal, status) => { this.dispatchSignal(signal, status); },
      refreshTranscript: () => this.reads.refreshTranscript(),
      refreshScreenState: () => this.watch.refreshScreenState(),
      permissionTerminal: async () => {
        const id = this.binding.terminalId;
        return id && isVerifiedCliVersion(CLAUDE_CLI_VERSIONS, await cliVersion(id)) ? id : undefined;
      },
      clearQuestionHookDue: toolUseId => { this.watch.questionAsked(toolUseId); },
      screenQuestionSettled: toolUseId => this.clearScreenQuestion(toolUseId),
      respondScreenDialog: (response, fingerprint) => this.watch.respondScreenDialog(response, fingerprint),
    });
    this.nativeSessionId = session.nativeSessionId ?? randomUUID();
    this.overlay = new ClaudeHookOverlay({
      host,
      bridge,
      nativeSessionId: this.nativeSessionId,
      project,
      profile: () => this.binding.profile,
      session: () => this.session,
      isDisposed: () => this.disposed,
      onHook: (payload, deliveryId, signal) => this.hooks.handleHook(payload, deliveryId, signal),
    });
    this.steering = new DeferredSteerInputs(host, { backendId, sessionId: session.id, currentTarget: () => this.steerTarget() });
    if (session.terminalId) {
      this.state = initialState('starting');
      this.current = { phase: 'starting', transcript: 'unavailable' };
    }
    this.transcript = this.reads = new ClaudeTranscriptReads({
      host: this.host,
      nativeSessionId: this.nativeSessionId,
      session: () => this.session,
      disposed: () => this.disposed,
      state: () => this.state,
      dispatchSignal: signal => { this.dispatchSignal(signal); },
      compactionStarted: () => this.sends.compactionStarted(),
      changed: () => this.journalChanged(),
    });
    this.sends = new ClaudeSends({
      composer: this.composer,
      host: this.host,
      nativeSessionId: this.nativeSessionId,
      transcript: this.transcript,
      locateTranscript: () => findClaudeTranscript(configDirOf(this.binding.profile), this.nativeSessionId),
      disposed: () => this.disposed,
      session: () => this.session,
      started: () => this.binding.started,
      state: () => this.controlState(),
      status: () => this.status,
      terminalId: () => this.binding.terminalId,
      surfaceReader: this.surfaceReader,
      blocksSend: (...args) => this.watch.blocksSend(...args),
      inspect: (...args) => this.watch.inspect(...args),
      observeSurface: (...args) => this.surfaceObservation.observeSurface(...args),
      logSurface: (...args) => this.surfaceObservation.logSurface(...args),
      logSubmitBlock: (...args) => this.surfaceObservation.logSubmitBlock(...args),
      recordReceiptOrphan: () => recordCompatSignal(backendId, 'receipt-orphan', this.binding.cliVersion),
      noteActivity: (...args) => this.noteActivity(...args),
      ownPublishedTurn: (...args) => this.ownPublishedTurn(...args),
      refreshTranscript: (...args) => this.reads.refreshTranscript(...args),
      schedulePolling: (...args) => this.watch.schedulePolling(...args),
      stopLateTurn: (...args) => this.stops.stopLateTurn(...args),
      untestedVersion: (...args) => this.untestedVersion(...args),
      waitUntil: (...args) => this.waitUntil(...args),
    });
    this.stops = new ClaudeStops({
      composer: this.composer,
      host: this.host,
      interactions: this.interactions,
      nativeSessionId: this.nativeSessionId,
      sends: this.sends,
      statusWaiters: this.statusWaiters,
      steering: this.steering,
      transcript: this.transcript,
      lastActivityAt: () => this.lastActivityAt,
      nativeTurn: () => this.nativeTurn ?? this.journalTarget(),
      outputPromptId: () => this.outputPromptId,
      journalTurn: () => this.openJournalTurn(),
      hookTurn: () => activeTurnOf(this.state.mainTurn),
      probeMainTurn: (...args) => this.watch.probeMainTurn(...args),
      surfaceReader: this.surfaceReader,
      inspect: (...args) => this.watch.inspect(...args),
      hookEnd: turnId => this.lastHookEnd?.turnId === turnId ? this.lastHookEnd : undefined,
      screenAttention: () => this.screenAttention,
      session: () => this.session,
      state: () => this.controlState(),
      status: () => this.status,
      terminalExited: () => this.binding.terminalExited,
      terminalId: () => this.binding.terminalId,
      turnSeq: () => this.turnSeq,
      refreshTerminalStatus: (...args) => this.binding.refreshTerminalStatus(...args),
      refreshTranscript: (...args) => this.reads.refreshTranscript(...args),
      logSurface: (...args) => this.surfaceObservation.logSurface(...args),
      restorePublishedTurn: withdrawn => this.restorePublishedTurn(withdrawn),
      setStatus: (...args) => this.setStatus(...args),
      untestedVersion: (...args) => this.untestedVersion(...args),
      waitUntil: (...args) => this.waitUntil(...args),
      withdrawPublishedTurn: (...args) => this.withdrawPublishedTurn(...args),
    });
    this.binding = new ClaudeTerminalBinding({
      bridge: this.bridge,
      host: this.host,
      interactions: this.interactions,
      launchGuard: this.launchGuard,
      nativeSessionId: this.nativeSessionId,
      overlay: this.overlay,
      project: this.project,
      readyGate: this.readyGate,
      resumeRequested: this.resumeRequested,
      transcript: this.transcript,
      surfaceReader: this.surfaceReader,
      disposed: () => this.disposed,
      session: () => this.session,
      state: () => this.state,
      status: () => this.current,
      dispatchSignal: (...args) => this.dispatchSignal(...args),
      emit: (...args) => this.emit(...args),
      idleForRelaunch: (...args) => this.idleForRelaunch(...args),
      inspect: (...args) => this.watch.inspect(...args),
      observeSurface: (...args) => this.surfaceObservation.observeSurface(...args),
      relaunchAdmission: (...args) => this.relaunchAdmission(...args),
      logSurface: (...args) => this.surfaceObservation.logSurface(...args),
      refreshTranscript: (...args) => this.reads.refreshTranscript(...args),
      setScreenAttention: (...args) => this.setScreenAttention(...args),
      setSession: (...args) => this.setSession(...args),
      setStatus: (...args) => this.setStatus(...args),
    }, profile, session, launchNotice);
    this.watch = new ClaudeScreenWatch({
      recordUnknown: (frame, reading) => this.surfaceObservation.recordUnknown(frame, reading),
      binding: this.binding,
      composer: this.composer,
      host: this.host,
      interactions: this.interactions,
      listeners: this.listeners,
      nativeSessionId: this.nativeSessionId,
      reads: this.reads,
      sends: this.sends,
      stops: this.stops,
      surfaceReader: this.surfaceReader,
      transcript: this.transcript,
      disposed: () => this.disposed,
      monitorStarted: () => this.monitorStarted,
      hasQueuedRun: () => this.hasQueuedRun(),
      hookTurn: () => activeTurnOf(this.state.mainTurn),
      journalTurn: () => this.openJournalTurn(),
      nativeTurn: () => this.nativeTurn,
      turnSeq: () => this.turnSeq,
      screenAttention: () => this.screenAttention,
      session: () => this.session,
      state: () => this.controlState(),
      surface: () => this.surfaceObservation.boundSurface(),
      status: () => this.current,
      checkSilence: (...args) => this.checkSilence(...args),
      dispatchSignal: (...args) => this.dispatchSignal(...args),
      mainTurnConverged: (...args) => this.mainTurnConverged(...args),
      observeSurface: (...args) => this.surfaceObservation.observeSurface(...args),
      screenConvergenceSupported: (...args) => this.screenConvergenceSupported(...args),
      setScreenAttention: (...args) => this.setScreenAttention(...args),
      setStatus: (...args) => this.setStatus(...args),
    });
    this.hooks = new ClaudeHookRoutes({
      adoptClear: async id => (await adoptClear(id))?.hooks,
      binding: this.binding,
      changes: this.changes,
      host: this.host,
      interactions: this.interactions,
      nativeSessionId: this.nativeSessionId,
      observer: this.observer,
      project: this.project,
      reads: this.reads,
      readyGate: this.readyGate,
      sends: this.sends,
      steerTools: this.steerTools,
      steering: this.steering,
      stops: this.stops,
      transcript: this.transcript,
      watch: this.watch,
      disposed: () => this.disposed,
      nativeTurn: () => this.nativeTurn,
      session: () => this.session,
      state: () => this.state,
      status: () => this.current,
      dispatchSignal: (...args) => this.dispatchSignal(...args),
      emit: (...args) => this.emit(...args),
      finishSteering: (...args) => this.finishSteering(...args),
      markTurnOutput: (...args) => this.markTurnOutput(...args),
      adoptPublishedTurn: (...args) => this.adoptPublishedTurn(...args),
      noteActivity: (...args) => this.noteActivity(...args),
      noteObservedModel: model => this.noteObservedModel(model),
      setSession: (...args) => this.setSession(...args),
      setStatus: (...args) => this.setStatus(...args),
      steerTarget: (...args) => this.steerTarget(...args),
    });
  }

  /** Polling the transcript, so each settled response reaches the ledger without a backfill read. */
  get recordsUsage(): boolean { return this.monitorStarted && !this.disposed; }
  get hasConversation(): boolean { return this.conversationSubmitted; }

  async monitor(): Promise<void> {
    if (this.monitorStarted || this.disposed) return;
    this.monitorStarted = true;
    // A CLI that outlived a restart keeps posting hooks; its conversation has to be routable before
    // anything else about it is known. Cold monitoring works from the transcript when this fails.
    if (this.binding.terminalId) await this.overlay.registerHooks().catch(() => undefined);
    const configDir = configDirOf(this.binding.profile);
    const file = await findClaudeTranscript(configDir, this.nativeSessionId);
    if (file) await this.transcript.setFile(file);
    this.followTranscript();
    this.watch.schedulePolling();
    await this.reads.refreshTranscript();
    await this.binding.refreshTerminalStatus();
  }

  /**
   * The CLI's version when its screens were never captured (newer than `CLAUDE_CLI_VERSIONS.testedThrough`, or
   * unreadable). Walking a screen over several keys (the footer's agent list, the background task list) is left
   * to the reader on such a version: one misread step there presses keys into a surface nobody checked.
   */
  async untestedVersion(): Promise<string | undefined> {
    const probe = await runHelp(executableOf(this.binding.profile)).catch(() => undefined);
    return isVerifiedCliVersion(CLAUDE_CLI_VERSIONS, probe?.parsed) ? undefined : probe?.parsed.text ?? 'of an unknown version';
  }

  /** The CLI draws its footer the way screen convergence reads it (`SCREEN_CONVERGENCE_VERSIONS`). */
  private async screenConvergenceSupported(): Promise<boolean> {
    const probe = await runHelp(executableOf(this.binding.profile)).catch(() => undefined);
    return isVerifiedCliVersion(SCREEN_CONVERGENCE_VERSIONS, probe?.parsed);
  }

  private hasQueuedRun(): boolean {
    return this.host.listRuns?.(this.session.id).some(run => lifecycleOf(run)?.ingress.kind === 'queued') ?? false;
  }

  private relaunchAdmission(endingBackground = false, surface = this.surfaceObservation.boundSurface()) {
    return admit({ op: 'reconfigure', surface, endingBackground, process: this.state.process,
      interactionPending: this.interactions.hasPending() || Boolean(this.current.interaction), screenAttention: this.screenAttention,
      writeInProgress: Boolean(this.sends.pendingSend || this.stops.interrupting || this.stops.stopping),
      nativeTurnOpen: this.nativeTurnOpen(),
      backgroundCount: endingBackground || surface?.background === 'present' ? 0 : this.controlState().background.length });
  }

  private idleForRelaunch(endingBackground = false): boolean {
    return this.state.process === 'alive' && this.relaunchAdmission(endingBackground).allow;
  }

  /** Admission reads the same boundary that is checked again under the terminal binding. */
  dispatchHold(pending: boolean): 'attention' | 'turn_running' | null | undefined {
    if (!this.isLive() || this.state.process === 'exited') return pending ? null : undefined;
    const surface = this.surfaceObservation.boundSurface();
    const decision = pending ? this.relaunchAdmission() : this.surfaceObservation.sendSurfaceAdmission(surface);
    if (!decision.allow) {
      if (this.hasQueuedRun() || (!pending && this.current.phase === 'idle' && !this.nativeTurnOpen())) this.watch.wakeForDispatchHold();
      if (!pending && decision.reason === 'surface_unknown' && !surface?.escalationReady) return 'turn_running';
      return decision.kind === 'interaction' ? 'attention' : 'turn_running';
    }
    return decision.defer ? undefined : null;
  }

  private relaunchControl(config: Session, reason: AdmissionRejection['reason']) {
    const canEnd = reason === 'live_background_work' && this.relaunchAdmission(true).allow;
    const surface = this.surfaceObservation.boundSurface();
    return relaunchControl({
      reason, canEnd, tasks: canEnd ? this.controlState().background : [],
      terminalId: this.binding.terminalId, epoch: surface?.epoch, revision: config.configRevision,
      needsTerminal: reason === 'background_unknown' || reason === 'surface_unknown' && Boolean(surface?.escalationReady),
    });
  }

  configWait(config: Session) {
    if (!config.configPending) return undefined;
    if (this.binding.writeInProgress) return { cause: 'applying', needsTerminal: false };
    if (!this.isLive()) return { cause: 'next_launch', needsTerminal: false };
    const decision = this.relaunchAdmission();
    return decision.allow ? { cause: 'applying', needsTerminal: false } : this.relaunchControl(config, decision.reason).wait;
  }

  async runtimeAction(request: NativeRuntimeActionRequest): Promise<void> {
    await this.host.withSessionLock(this.session.id, async () => {
      const stillCurrent = () => {
        const session = this.host.getSession(this.session.id);
        const decision = this.relaunchAdmission();
        if (session.archivedAt || session.terminalHold || !session.configPending || decision.allow || decision.reason !== 'live_background_work') return false;
        const { legacy: control } = this.relaunchControl(session, decision.reason);
        return control.notice?.action?.id === request.action && request.revision === control.revision;
      };
      if (request.action !== APPLY_CONFIG_ACTION || !stillCurrent()) {
        throw new AppError('RUNTIME_CONTROL_UNAVAILABLE', 'The new settings were already applied or can no longer be applied this way', 409);
      }
      try { await this.binding.applyPendingConfig(true, this.surfaceObservation.boundSurface()?.epoch, stillCurrent); }
      finally { this.setStatus({ ...this.current }); }
    });
  }

  subscribe(listener: (message: NativeControlMessage) => void): () => void {
    this.listeners.add(listener);
    this.watch.schedulePolling();
    queueMicrotask(() => {
      if (!this.listeners.has(listener)) return;
      if (this.hooks.context) this.safeCall(listener, { type: 'context', context: this.hooks.context });
      this.safeCall(listener, { type: 'status', status: this.status });
    });
    return () => this.unsubscribe(listener);
  }

  unsubscribe(listener: (message: NativeControlMessage) => void): void {
    this.listeners.delete(listener);
    this.watch.schedulePolling();
  }

  private safeCall(listener: (message: NativeControlMessage) => void, message: NativeControlMessage): void {
    try { listener(message); } catch { /* A disconnected stream does not stop the CLI watcher. */ }
  }

  private emit(message: NativeControlMessage): void {
    for (const listener of this.listeners) this.safeCall(listener, message);
  }

  /** `NativeStatus.phase`: the process and the main turn, plus a dialog that blocks the CLI itself. */
  private phase(): NativeStatus['phase'] {
    const phase = phaseOf(this.state);
    if (this.screenAttention && phase !== 'offline') return 'attention';
    const turn = this.reads.turn;
    const coldSurfaceBusy = !this.binding.started && turn?.open === false && this.surfaceObservation.boundSurface()?.foreground === 'busy'
      && this.reads.endStatus(turn.k) === 'cancelled';
    return phase === 'idle' && (this.openJournalTurn() || coldSurfaceBusy) ? 'busy' : phase;
  }

  private journalTarget(): (NativeTurnTarget & { ownerRunId?: string }) | undefined {
    const turn = this.openJournalTurn();
    return this.binding.started && turn ? { turnId: turn.turnId, nativeSessionId: this.nativeSessionId } : undefined;
  }

  private nativeTurnOpen(): boolean { return this.state.mainTurn.kind !== 'idle' || this.openJournalTurn() !== undefined; }

  private openJournalTurn(): { turnId: string; promptId?: string } | undefined {
    if (this.state.process !== 'alive') return undefined;
    let current: Session;
    try { current = this.host.getSession(this.session.id); } catch { return undefined; }
    if (current.nativeSessionId !== this.nativeSessionId || !this.binding.terminalId || current.terminalId !== this.binding.terminalId) return undefined;
    const turn = this.reads.turn;
    const tail = this.reads.tailPosition;
    if (!turn?.open || !tail || !this.binding.ownsTranscriptTurn(tail.file, tail.inode, turn)
      || turn.k === this.lastHookEnd?.turnId || this.reads.endStatus(turn.k)) return undefined;
    return { turnId: turn.k, promptId: turn.p };
  }

  /**
   * The live turn as clients group the transcript: the app Run that owns it, the prompt id every row of a
   * turn the CLI opened on its own carries as `nativeTurnId` (a peer's hand-back, a prompt typed in the
   * terminal), or for a task report's turn, whose rows carry no `nativeTurnId`, the `runId` they do carry.
   * Without it a client has to guess the turn from the latest visible prompt — and a turn opened by a hidden
   * row has none, so its rows read as finished while the CLI is still working.
   */
  private activeTurnId(phase: NativeStatus['phase']): string | undefined {
    if (phase !== 'busy' && phase !== 'attention') return undefined;
    const promptId = activeTurnOf(this.state.mainTurn)?.promptId;
    if (!promptId) return this.openJournalTurn()?.turnId;
    const journalOwner = this.journalOwnerOf(promptId);
    if (journalOwner) return journalOwner;
    if (this.nativeTurn?.turnId === promptId && this.nativeTurn.ownerRunId) return this.nativeTurn.ownerRunId;
    return promptId;
  }

  /** The Run the journal filed prompt `promptId` under, when it is not the prompt's own turn. */
  private journalOwnerOf(promptId: string): string | undefined {
    const journal = this.reads.journalTurn;
    return journal?.promptId === promptId && journal.turnId !== promptId ? journal.turnId : undefined;
  }

  /** Derives active model fallback state by reconciling transcript/status-line evidence against configured selection. */
  private effectiveModelFallback(): NativeModelFallback | undefined {
    let persisted: Session | undefined;
    try { persisted = this.host.getSession(this.session.id); } catch { persisted = undefined; }
    const configured = (persisted?.model ?? this.session.model ?? this.binding.profile.config.defaultModel);
    const configuredId = typeof configured === 'string' ? claudeModelBase(parseNativeModelSelection(configured).model) : undefined;
    const transcriptFallback = this.reads.metadata?.fallback;
    if (transcriptFallback) {
      if (configuredId && sameConcreteClaudeModel(configuredId, transcriptFallback.model)) return undefined;
      if (configuredId && !isClaudeModelAlias(configuredId) && transcriptFallback.originalModel && !sameConcreteClaudeModel(configuredId, transcriptFallback.originalModel)) return undefined;
      if (this.statusLineModel && transcriptFallback.originalModel && sameConcreteClaudeModel(this.statusLineModel, transcriptFallback.originalModel)) return undefined;
      return transcriptFallback;
    }
    if (persisted?.configPending || !configuredId || isClaudeModelAlias(configuredId)) return undefined;
    if (this.statusLineModel && this.binding.started && !isClaudeModelAlias(this.statusLineModel) && !sameConcreteClaudeModel(configuredId, this.statusLineModel)) {
      return { model: this.statusLineModel, originalModel: configuredId };
    }
    if (this.observedModel && !isClaudeModelAlias(this.observedModel) && !sameConcreteClaudeModel(configuredId, this.observedModel)) {
      let latestRun: Run | undefined;
      try { latestRun = this.host.listRuns?.(this.session.id).findLast(run => deliveredMessage(run)); } catch { latestRun = undefined; }
      const expected = latestRun?.native?.resolvedConfig?.model;
      if (expected && sameConcreteClaudeModel(expected, configuredId)) {
        return { model: this.observedModel, originalModel: configuredId };
      }
    }
    return undefined;
  }

  /** Publish everything but the phase, which always comes from the state. */
  private setStatus(requested: Omit<NativeStatus, 'phase'>, recheckDelivery = false, surfaceChanged = false): void {
    const phase = this.phase();
    if (phase !== 'starting') this.readyGate.clear();
    // The launch failure is only true while the launch has not recovered.
    const { activeTurn: _oldTarget, activeTurnId: _oldTurnId, phase: _ignored, runtimeControl: _oldControl, modelFallback: _oldFallback, approvalWarning: _oldApprovalWarning, connection, notice: requestedNotice, noticeLevel: requestedLevel, interaction: requestedInteraction, requiredAction: requestedAction, ...withoutInteraction } = requested as NativeStatus;
    // A card the CLI raised through a hook lives exactly as long as the request behind it: a status built before the request
    // went away must not bring it back.
    const interaction = requestedInteraction?.transport === 'protocol' && !this.interactions.has(requestedInteraction.id) ? undefined : requestedInteraction;
    const rest = { ...withoutInteraction, ...(interaction ? { interaction } : {}) };
    // The long-silence notice is withdrawn as soon as the CLI shows life or the turn ends.
    // So is a notice about one turn, once the next has started.
    const staleTurnNotice = this.turnNotice !== undefined && requestedNotice === this.turnNotice.text && this.turnNotice.turnSeq !== this.turnSeq;
    if (staleTurnNotice) this.turnNotice = undefined;
    let notice = (requestedNotice === TURN_SILENCE_NOTICE && !this.silenceNoticed) || staleTurnNotice
      || requestedNotice === QUEUED_SURFACE_NOTICE
      || requestedNotice === QUEUED_TERMINAL_NOTICE ? undefined : requestedNotice;
    let noticeLevel = notice === undefined ? undefined : requestedLevel;
    const activeTurnId = this.activeTurnId(phase);
    let config: Session | undefined;
    try { config = this.host.getSession(this.session.id); } catch { /* Deleted session */ }
    const surface = this.surfaceObservation.boundSurface();
    const live = this.binding.isLive() && phase !== 'offline';
    const configDecision = live && config?.configPending ? this.relaunchAdmission() : undefined;
    const configBlock = configDecision?.allow === false ? configDecision.reason : undefined;
    const configControl = config && configBlock ? this.relaunchControl(config, configBlock) : undefined;
    const runtimeControl = configControl?.legacy;
    const sendDecision = this.surfaceObservation.sendSurfaceAdmission(surface);
    const sendBlock = sendDecision.allow ? undefined : sendDecision.reason;
    const queued = live && sendBlock === 'surface_unknown' && this.hasQueuedRun();
    const configNeedsTerminal = configControl?.wait.needsTerminal;
    const surfaceNotice = !runtimeControl && queued && surface?.escalationReady && !this.nativeTurnOpen() ? QUEUED_TERMINAL_NOTICE : undefined;
    const existingAction = requestedAction === SURFACE_TERMINAL_ACTION ? undefined : requestedAction;
    const requiredAction = existingAction ?? (!interaction && (surfaceNotice || configNeedsTerminal) ? SURFACE_TERMINAL_ACTION : undefined);
    if (!notice && !interaction && !existingAction) {
      if (surfaceNotice) {
        notice = surfaceNotice;
        noticeLevel = 'warning';
      } else if (!this.screenAttention && !runtimeControl && queued) {
        notice = QUEUED_SURFACE_NOTICE;
        noticeLevel = 'warning';
      }
    }
    if (configDecision?.allow === false) this.surfaceObservation.logSurface('reconfigure', configDecision);
    else this.surfaceObservation.clearDecision('reconfigure');
    // Wake both dispatch and a pending relaunch when the terminal once again proves the composer is ready.
    if (this.current.requiredAction === SURFACE_TERMINAL_ACTION && !requiredAction && live
      && !sendBlock && (!configBlock || configBlock === 'live_background_work') && surface?.keyboard === 'main_composer' && surface.foreground === 'ready') recheckDelivery = true;
    const modelFallback = this.effectiveModelFallback();
    const approval = requested.approval ?? this.session.approval;
    const approvalWarning = phase !== 'offline' && this.autoMode?.warning(this.binding.profile, approval);
    // Background work and compaction in progress, independent of the main turn. A CLI that has exited has none: its tasks died with it.
    const status = this.withActivities({ ...rest, ...(requiredAction ? { requiredAction } : {}), ...(notice !== undefined ? { notice, noticeLevel } : {}), ...(activeTurnId ? { activeTurnId } : {}), phase, transcript: this.transcript.state,
      ...(modelFallback ? { modelFallback } : {}),
      ...(approvalWarning ? { approval, approvalWarning } : {}),
      ...(connection && !(phase !== 'starting' && connection.state === 'failed') ? { connection } : {}), ...((phase === 'busy' || phase === 'attention') ? { activeTurn: this.nativeTurn ?? this.journalTarget() } : {}),
      ...(runtimeControl ? { runtimeControl } : {}) });
    if (!recheckDelivery && !surfaceChanged && JSON.stringify(this.current) === JSON.stringify(status)) return;
    this.current = status;
    this.emit({ type: 'status', status, ...(recheckDelivery ? { recheckDelivery: true } : {}) });
    this.watch.schedulePolling();
  }

  /**
   * Feed one signal to the state, carry out what the transition means, and publish. `status` is what
   * to publish alongside; the phase in it is always the state's.
   */
  private dispatchSignal(signal: ClaudeSignal, status?: Omit<NativeStatus, 'phase'>): Transition {
    if ((signal.type === 'prompt' || signal.type === 'tool_activity') && signal.promptId) {
      if (this.reads.endStatus(signal.promptId) || this.lastHookEnd?.turnId === signal.promptId) return { state: this.state };
      const journal = this.openJournalTurn();
      // A tool hook can fill in a lost start. An older hook may arrive while a different prompt is current.
      if (signal.type === 'tool_activity' && journal && journal.promptId && journal.promptId !== signal.promptId) return { state: this.state };
    }
    const transition = reduce(this.state, signal);
    if (signal.type === 'prompt' && !signal.slash || signal.type === 'tool_activity' && transition.started) this.conversationSubmitted = true;
    this.state = transition.state;
    const ended = transition.ended;
    if (ended && signal.type === 'turn_end' && signal.source === 'hook' && signal.reason !== 'session_end' && ended.promptId) {
      const { error } = ended;
      this.lastHookEnd = { turnId: ended.promptId, status: ended.reason === 'stop_failure' ? 'failed' : ended.reason === 'interrupted' ? 'cancelled' : 'completed',
        ...(error ? { error } : {}) };
    }
    if (ended) this.onTurnEnded(ended, signal.type === 'turn_end' && signal.source === 'journal');
    if (transition.started) this.onTurnStarted(transition.started);
    if (signal.type === 'process') this.onProcess(signal.process);
    // The callbacks above publish on their own (a turn that ends clears the card it left open): the status that goes out
    // is the one they left, not the one from before them.
    this.setStatus(status ?? this.current);
    for (const wake of [...this.statusWaiters]) wake();
    return transition;
  }

  /** Hook state describes live control. A cold turn and background jobs come from the serving cursor. */
  private controlState(): ClaudeSessionState {
    const journal = this.openJournalTurn();
    const turn = this.reads.turn;
    const mainTurn = this.state.mainTurn.kind === 'idle' && journal ? {
      kind: turn?.c ? 'compacting' as const : 'running' as const, promptId: journal.promptId ?? journal.turnId,
    } : this.state.mainTurn;
    const background = this.state.process === 'alive' ? this.reads.activities().flatMap(activity =>
      isLiveActivity(activity) && activity.task && activity.task.kind !== 'terminal' && activity.toolCallId ? [{ toolUseId: activity.toolCallId, kind: activity.task.kind,
        taskId: activity.id.slice('claude:'.length), description: activity.title }] : []) : [];
    return { ...this.state, mainTurn, background };
  }

  private mainTurnConverged(turnSeq: number, hookPromptId?: string): void {
    this.journalChanged();
    const live = activeTurnOf(this.state.mainTurn);
    if (live && this.turnSeq === turnSeq && live.promptId === hookPromptId) {
      this.dispatchSignal({ type: 'turn_end', source: 'journal', reason: 'interrupted', promptId: hookPromptId });
    }
    if (!this.nativeTurnOpen() && this.hasQueuedRun()) this.setStatus(this.current, true);
  }

  private followTranscript(): void {
    if (!this.releaseTranscript && this.binding.terminalId && !this.binding.terminalExited) {
      this.releaseTranscript = this.host.transcript?.follow?.(this.session.id);
    }
  }

  get transcriptPath(): string | undefined { return this.reads.path; }

  journalChanged(events: readonly NativeWorkbenchEvent[] = []): void {
    if (this.disposed) return;
    if (events.length) this.noteActivity();
    const turn = this.reads.turn;
    const live = activeTurnOf(this.state.mainTurn);
    if (turn && turn.k !== this.journalTurnKey) {
      this.journalTurnKey = turn.k;
      const tail = this.reads.tailPosition;
      if (tail && this.binding.ownsTranscriptTurn(tail.file, tail.inode, turn) && (!live || live.promptId !== turn.p || turn.a)) this.turnSeq += 1;
    }
    const closedTurnId = live?.promptId && live.promptId !== turn?.p ? live.promptId
      : turn && !turn.open && (live?.promptId === turn.p || live?.promptId === turn.k || live?.kind === 'compacting' && !live.promptId && turn.c)
        ? turn.k : undefined;
    if (live && closedTurnId) {
      const outcome = this.reads.turnEnd(closedTurnId);
      if (outcome?.status === 'completed' && live.kind === 'compacting') this.dispatchSignal({ type: 'compact_boundary' });
      else if (outcome) this.dispatchSignal({ type: 'turn_end', source: 'journal',
        reason: outcome.status === 'failed' ? 'stop_failure' : outcome.status === 'cancelled' || outcome.status === 'interrupted' ? 'interrupted' : 'stop',
        promptId: live.promptId, error: outcome.error });
    }
    if (this.lastHookEnd && this.reads.endStatus(this.lastHookEnd.turnId)) this.lastHookEnd = undefined;
    if (live?.kind === 'compacting' && !this.reads.activities().some(activity => activity.kind === 'compaction' && isLiveActivity(activity))
      && this.reads.activities().some(activity => activity.kind === 'compaction' && activity.status === 'completed'
        && Date.parse(activity.endedAt ?? '') >= this.lastActivityAt - 1000)) {
      this.dispatchSignal({ type: 'compact_boundary' });
    }
    for (const event of events) {
      if (event.type === 'user_message_chunk' && typeof event.data.commandId === 'string') this.sends.settleReceipt(event.data.commandId, event);
      const id = event.data.toolCallId;
      if (typeof id !== 'string') continue;
      if (event.type === 'tool_call') {
        const call = this.reads.openToolUses().find(call => call.id === id);
        if (call) this.interactions.onToolUse(id, call.name, call.input);
      } else if (event.type === 'tool_call_update' && (event.data.status === 'completed' || event.data.status === 'failed')) {
        this.interactions.onToolResult(id, event.data.status === 'failed');
      }
    }
    const web = this.sends.activeWebTurn;
    if (web?.promptId && this.reads.endStatus(web.promptId)) this.sends.takeWebTurn();
    const metadata = this.reads.metadata;
    if (metadata?.firstHuman) this.adoption.nameFromMessage(metadata.firstHuman);
    const title = metadata?.customTitle ?? metadata?.aiTitle;
    if (title && (metadata?.firstHuman || metadata?.customTitle || metadata?.fromStart)) this.adoption.adoptTranscriptTitle(title, metadata?.firstHuman, metadata?.customTitle !== undefined);
    if (metadata?.goal !== undefined) this.adoption.adoptTranscriptGoal(metadata.goal ?? undefined);
    if (metadata?.autoCheckUnchecked) {
      const profile = this.binding.profile;
      this.autoMode?.note(profile, id => this.host.findProfile ? this.host.findProfile(profile.backendId, id) !== undefined : true);
    }
    if (metadata?.model) this.observedModel = metadata.model;
    this.setStatus({ ...this.current, model: metadata?.model ?? this.current.model });
    for (const wake of [...this.statusWaiters]) wake();
  }

  emitMetrics(message: Extract<NativeControlMessage, { type: 'metrics' }>): void { this.emit(message); }

  /** The record as the running CLI was last launched or last reported itself. */
  private setSession(session: Session): void { this.session = session; }

  /** A dialog the CLI drew itself is, or is no longer, on screen. */
  private setScreenAttention(shown: boolean, questionToolUseId?: string): void {
    const turn = questionToolUseId ? this.reads.turn : undefined;
    this.screenBlocker = shown ? { questionToolUseId, turnId: turn?.p ?? turn?.k } : undefined;
    if (shown) this.watch.wakePolling(Date.now());
  }

  private clearScreenQuestion(toolUseId: string): void {
    if (this.screenBlocker?.questionToolUseId !== toolUseId) return;
    this.screenBlocker = undefined;
    const { interaction } = this.current;
    this.setStatus({ ...this.current, requiredAction: undefined,
      interaction: isClaudeScreenInteraction(interaction) && interaction?.kind === 'question' ? undefined : interaction }, true);
  }

  /** A tool hook of the running prompt arrived: the turn is executing, whatever the rows show yet. */
  private markTurnOutput(promptId: string | undefined): void { this.outputPromptId = promptId; }

  /** Takes the published turn down, with the tools a steer was waiting on, and returns both. */
  private withdrawPublishedTurn(): WithdrawnTurn | undefined {
    const target = this.nativeTurn;
    const tools = [...this.steerTools];
    this.nativeTurn = undefined;
    this.steerTools.clear();
    return target ? { target, tools } : undefined;
  }

  /**
   * Restores a withdrawn turn target when a stop fails while that exact turn is still running, with the tools that were
   * running: a long call that ends after the failed stop is still where guidance lands.
   */
  private restorePublishedTurn({ target, tools }: WithdrawnTurn): void {
    if (this.nativeTurn) return;
    this.nativeTurn = target;
    for (const tool of tools) this.steerTools.add(tool);
  }

  /**
   * A main-thread tool hook of the running prompt reached this service while nothing is published: the turn was opened by
   * the serving cursor on cold attachment, or by a hook without a prompt id. The hook proves the
   * CLI's hooks reach this service, so the turn is published from here on and guidance can land at its next tool boundary.
   * A busy terminal no hook has reached is still not published.
   */
  private adoptPublishedTurn(promptId: string): void {
    if (this.nativeTurn || this.stops.interrupting || this.state.process === 'exited' || activeTurnOf(this.state.mainTurn)?.promptId !== promptId) return;
    const web = this.sends.activeWebTurn;
    const ownerRunId = this.journalOwnerOf(promptId) ?? (web && (!web.promptId || web.promptId === promptId) ? web.runId : undefined);
    this.nativeTurn = { nativeSessionId: this.nativeSessionId, turnId: promptId, ...(ownerRunId ? { ownerRunId } : {}) };
    this.setStatus(this.current);
  }

  /** Names the run the published turn belongs to, when it is the turn `promptId` names (or no prompt is named). */
  private ownPublishedTurn(promptId: string | undefined, runId: string): void {
    if (this.nativeTurn && (!promptId || this.nativeTurn.turnId === promptId)) this.nativeTurn = { ...this.nativeTurn, ownerRunId: runId };
  }

  private onTurnStarted(started: NonNullable<Transition['started']>): void {
    this.noteActivity();
    this.outputPromptId = undefined;
    this.turnSeq += 1;
    if (started.promptId && this.state.process !== 'exited') {
      this.nativeTurn = { nativeSessionId: this.nativeSessionId, turnId: started.promptId };
    }
  }

  /** Whatever ended the turn closes everything that hung on it, now, without asking the screen. */
  private onTurnEnded(ended: NonNullable<Transition['ended']>, journaled: boolean): void {
    this.noteActivity();
    this.interactions.clearSettledQuestions();
    const question = this.screenBlocker;
    if (question?.questionToolUseId && question.turnId === ended.promptId) this.clearScreenQuestion(question.questionToolUseId);
    // A compaction that ends any way but its boundary did not finish; the rows may say so later, the hook says so now.
    if (ended.compact && (ended.reason === 'stop_failure' || ended.reason === 'interrupted')) this.reads.settleCompactions(ended.reason === 'interrupted' ? 'stopped' : 'failed');
    const target = this.nativeTurn;
    this.nativeTurn = undefined;
    this.steerTools.clear();
    if (this.interactions.hasPending()) this.interactions.cancelPending('Claude returned to its prompt without confirming the submitted response.');
    this.steering.reject(ended.reason === 'exit' ? 'Claude hook connection was lost.' : 'Claude finished before receiving further guidance.', target);
    const web = this.sends.takeWebTurn();
    // Exit and supersession close live control. Any terminal Run outcome comes from the named Journal end (T8).
    if (ended.reason === 'exit' || ended.reason === 'session_end' || ended.reason === 'superseded') return;
    const outcome = ended.reason === 'stop_failure' ? 'run_failed' : ended.reason === 'interrupted' ? 'run_cancelled' : 'run_completed';
    const reason = ended.reason === 'interrupted' ? 'Claude confirmed that the turn was interrupted.' : undefined;
    const error = ended.reason === 'stop_failure' ? ended.error ?? CLAUDE_TURN_FAILED : undefined;
    if (target && (!this.stops.interrupting || journaled)) this.steering.finish(target, { type: outcome, ...(reason ? { reason } : {}), ...(error ? { error } : {}) });
    if (this.isLive() && !this.stops.interrupting && !this.surfaceObservation.sendSurfaceAdmission(this.surfaceObservation.boundSurface()).allow) {
      this.watch.wakeForDispatchHold();
    }
    if (!web || this.stops.interrupting) return;
    // Without a readable transcript a hook outcome follows its command id (docs/TURN-LIFECYCLE.md T4).
    const marked = journaled || !!(web.promptId && this.reads.endStatus(web.promptId))
      || this.transcript.state === 'ok' && (ended.reason === 'stop' || ended.reason === 'stop_failure');
    this.sends.emitRunTerminal(outcome, web, error, reason, marked);
  }

  private onProcess(process: ClaudeProcess): void {
    if (process === 'exited') {
      this.surfaceReader.reset();
      this.surfaceObservation.clearSurface();
      this.interactions.cancelPending('Claude Code terminal exited before confirming the response.');
      this.releaseTranscript?.();
      this.releaseTranscript = undefined;
      if (!this.exitSeen) {
        this.exitSeen = new Date().toISOString();
        this.host.transcript?.wake(this.session.id);
      }
    } else { this.exitSeen = undefined; this.followTranscript(); }
    if (process === 'starting') {
      this.lastHookEnd = undefined;
      this.outputPromptId = undefined;
      this.nativeTurn = undefined;
      this.steerTools.clear();
      this.journalTurnKey = undefined;
      this.turnSeq += 1;
      this.surfaceReader.reset();
      this.surfaceObservation.clearSurface();
      this.screenBlocker = undefined;
    }
  }

  /**
   * Since when the CLI is known to be gone, while it is. The journal's reader ends the turn and the activities it left
   * open as of then, once it has read what is on disk (`ClaudeTranscriptSource`), however much later that read comes.
   */
  get exitedAt(): string | undefined { return this.exitSeen; }

  /** Any sign of life from the CLI: the long-silence notice is withdrawn. */
  private noteActivity(): void {
    this.lastActivityAt = Date.now();
    this.watch.wakePolling(this.lastActivityAt);
    if (!this.silenceNoticed) return;
    this.silenceNoticed = false;
    this.setStatus(this.current);
  }

  private noteObservedModel(model: string): void {
    if (this.statusLineModel === model && this.observedModel === model && this.current.model === model) return;
    this.statusLineModel = model;
    this.observedModel = model;
    this.setStatus({ ...this.current, model });
  }

  /** A turn that neither ends nor shows life for a very long time is said out loud; its state is left alone. */
  private checkSilence(): void {
    const turn = activeTurnOf(this.state.mainTurn);
    if (!turn || this.interactions.hasPending() || this.silenceNoticed || Date.now() - this.lastActivityAt < TURN_SILENCE_MS) return;
    this.silenceNoticed = true;
    this.setStatus({ ...this.current, notice: TURN_SILENCE_NOTICE, noticeLevel: 'warning' });
  }


  private steerTarget(): NativeTurnTarget | undefined {
    const current = this.host.getSession(this.session.id);
    // Guidance answers this turn's tool hooks: a CLI this service did not launch (a restart) takes it once they arrive here.
    return (this.binding.started || this.outputPromptId === this.nativeTurn?.turnId) && !this.disposed && !this.binding.terminalExited && !this.stops.interrupting
      && this.overlay.registered && current.terminalId === this.binding.terminalId
      && current.nativeSessionId === this.nativeSessionId
      && (this.current.phase === 'busy' || this.current.phase === 'attention') ? this.nativeTurn : undefined;
  }

  steer(request: NativeBackendSendRequest & { target: NativeTurnTarget }, renderedText: string): { deferred: true } {
    return this.steering.enqueue(request, renderedText, { terminalId: this.binding.terminalId, ...(this.nativeTurn?.ownerRunId ? { ownerRunId: this.nativeTurn.ownerRunId } : {}) });
  }

  private finishSteering(type: 'run_completed' | 'run_failed' | 'run_cancelled', reason?: string): void {
    const target = this.nativeTurn;
    if (target) this.steering.finish(target, { type, ...(reason ? { reason } : {}) });
    this.nativeTurn = undefined;
    this.steerTools.clear();
  }

  /**
   * Waits for `done`, re-reading the transcript so a record written now is seen now. The condition is read once
   * more after the window and the window gives back time the event loop lost (`waitFor`).
   */
  private async waitUntil(done: () => boolean, timeoutMs: number, probe?: () => Promise<boolean>): Promise<boolean> {
    if (done()) return true;
    const reached = await waitFor(async () => {
      await this.reads.refreshTranscript().catch(() => undefined);
      await probe?.().catch(() => undefined);
      return done() ? true : undefined;
    }, { timeoutMs, intervalMs: 250, wake: notify => { this.statusWaiters.add(notify); return () => { this.statusWaiters.delete(notify); }; } });
    return reached === true;
  }

  get terminalId(): string | undefined { return this.binding.terminalId; }
  /** Whether this process launched or took over the CLI; the tests set it to stand in for a restart. */
  get started(): boolean { return this.binding.started; }
  set started(value: boolean) { this.binding.started = value; }
  get profileId(): string { return this.binding.profileId; }
  start(): Promise<{ nativeSessionId: string; terminalId?: string }> { return this.binding.start(); }
  setStartRequested(): Promise<void> { return this.binding.setStartRequested(); }
  isLive(): boolean { return this.binding.isLive(); }
  setConfiguring(configuring: boolean): void { this.binding.setConfiguring(configuring); }
  launchedMatches(next: Session, profile?: NativeBackendProfileConfig): boolean { return this.binding.launchedMatches(next, profile); }
  /** A pick was recorded; the status says whether its relaunch waits on background work. */
  deferConfig(): void { this.binding.deferConfig(); this.setStatus({ ...this.current }); }
  /** Re-publishes status so a config update on a non-live session reconciles fallback state immediately. */
  refreshStatus(): void { this.setStatus(this.current); }
  useProfile(profile: NativeBackendProfileConfig): void { this.binding.useProfile(profile); }
  reconfigure(next: Session, profile?: NativeBackendProfileConfig): Promise<{ nativeSessionId: string; terminalId?: string }> { return this.binding.reconfigure(next, profile); }
  /** Reads the saved terminal now, as the tests ask for it. */
  refreshTerminalStatus(force?: boolean): Promise<void> { return this.binding.refreshTerminalStatus(force); }
  canReleaseInput(run: Run): Promise<boolean> { return this.watch.canReleaseInput(run); }
  canReleaseAfterLaterTurn(run: Run): Promise<boolean> { return this.watch.canReleaseAfterLaterTurn(run); }
  afterScreenAnswer(screen: string, terminal: TerminalInfo): NativeInteractionResult | undefined { return this.watch.afterScreenAnswer(screen, terminal); }
  endorsesDialog(dialog: NativeInteraction): boolean { return this.watch.endorsesDialog(dialog); }

  screenDialogHandoff(request: NativeInteraction, dialog: NativeInteraction): (() => boolean) | undefined {
    if (!this.binding.isLive() || this.binding.terminalId !== dialog.terminalId) return;
    const pending = this.interactions.permissionForDialog(request, dialog);
    if (!pending) return;
    return () => {
      if (this.disposed || !this.binding.isLive() || this.binding.terminalId !== dialog.terminalId
        || this.current.interaction !== request || this.interactions.permissionForDialog(request, dialog) !== pending) return false;
      this.setScreenAttention(true);
      this.interactions.releaseToScreen(pending);
      return true;
    };
  }
  /** The screen read in flight and the two reads the tests drive by hand. */
  get screenDialogTask(): Promise<void> | undefined { return this.watch.screenDialogTask; }
  refreshScreenState(): Promise<void> { return this.watch.refreshScreenState(); }
  convergeBackground(screen: string): Promise<void> { return this.watch.convergeBackground(screen); }
  /** Reads the transcript now; the recorder and the tests ask for it. */
  refreshTranscript(follow?: boolean): Promise<void> { return this.reads.refreshTranscript(follow); }
  async send(request: NativeBackendSendRequest, options: { deliverText?: string; command?: boolean } = {}): Promise<void> {
    try { await this.sends.send(request, options); }
    catch (error) { this.surfaceObservation.logSurfaceFailure('send', error); throw error; }
  }
  requestInterrupt(): void { this.sends.requestInterrupt(); }
  async interrupt(options: Omit<NativeInterruptOptions, 'checkTarget'> = {}): Promise<NativeInterruptOutcome> {
    try {
      const result = await this.stops.interrupt(options);
      this.journalChanged();
      this.surfaceObservation.clearDecision('interrupt');
      return result;
    } catch (error) { this.surfaceObservation.logSurfaceFailure('interrupt', error); throw error; }
  }

  stopActivity(activityId: string): Promise<NativeActivity> { return this.stops.stopActivity(activityId); }

  settleQueueReceipt(event: Parameters<ClaudeSends['settleReceipt']>[1]): void {
    if (typeof event.data.commandId === 'string') this.sends.settleReceipt(event.data.commandId, event);
  }
  deliveredPromptId(commandId: string): string | undefined { return this.sends.deliveredPromptId(commandId); }
  recordReceiptOrphan(runId: string): void { this.sends.recordReceiptOrphan(runId); }
  /** The send in flight, as the tests read it. */
  get pendingSend(): PendingSend | undefined { return this.sends.pendingSend; }

  respond(response: NativeInteractionResponse): Promise<NativeInteractionResult> { return this.interactions.respond(response); }

  extendInteraction(interactionId: string): NativeInteraction { return this.interactions.extendInteraction(interactionId); }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    // Closing this observer (including a service restart) does not stop the persistent CLI.
    // Receipted inputs keep their result open for the next observer; only unwritten input is rejected.
    this.steering.reject('Claude hook connection was closed.');
    this.disposed = true;
    this.interactions.cancelPending('Claude runtime was closed.');
    this.releaseTranscript?.();
    this.watch.dispose();
    this.surfaceReader.reset();
    this.binding.dispose();
    this.launchGuard.dispose();
    this.listeners.clear();
    const overlayDisposed = this.overlay.dispose();
    this.readyGate.clear();
    await overlayDisposed;
  }
}
