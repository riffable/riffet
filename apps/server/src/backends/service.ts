import type { NativeSteerSubmission } from './types.js';
import { assertTaskWorkspaceAvailable } from '../task-workspace-identity.js';
import { steerInputRejectReason } from '../../../../packages/contracts/src/index.js';
import type {
  ModelInfo, NativeActivity, NativeBackendId,
  NativeContext, NativeInteraction, NativeJob, NativeInteractionResponse, NativeInteractionResult, NativeStopRequest, NativeWorkbenchEvent,
  NativeBackendProfilesResponse, NativeRunInput, NativeRuntimeActionRequest, NativeStatus, NativeTurnTarget, Project, Run, Session, SessionState, TerminalInfo, WorkbenchEvent,
} from '../../../../packages/contracts/src/index.js';
import { SERVER_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import { AppError, isNativeOperationDeferred, sessionInTerminal } from '../errors.js';
import type { Store } from '../store.js';
import type { WorkspaceService } from '../workspace/index.js';
import type { SessionLockHandle } from '../agent-host/session-lock.js';
import type { TerminalBehaviour, TerminalService } from '../terminal/service.js';
import { isWarmupTerminal } from '../terminal/service.js';
import { isAgentTerminal } from '../terminal/kinds.js';
import { prepareSource } from './shared/model-source.js';
import type { SyncLane } from '../../../../packages/contracts/src/sync.js';
import type { TraceRequests } from '../../../../packages/contracts/src/trace.js';
export { modelFamily } from './shared/model-selection.js';
import { NativeBackendRegistry, isNativeBackendId } from './registry.js';
import { TerminalDialogObserver } from './shared/terminal-dialogs.js';
import { BackendCatalog } from './catalog.js';
import { BackendAdmin } from './admin.js';
import type { StatsSink, UsageTranscript } from '../../../../packages/plugin-api/src/kit/stats.js';
import { servingKey, type TranscriptSource, type TurnEndStatus } from '../journal/ingest.js';
import { backendIdOf } from '../session-identity.js';
import type { TranscriptIngest } from '../sync/ingest.js';
import type { JournalFeed } from '../journal/feed.js';
import type { ExternalSessionEntry, ExternalSessionScan, NativeBackendDriver, NativeBackendHost, NativeBackendOpenOptions, NativeBackendOpenResult, NativeBackendProfileConfig, NativeDispatchBinding, NativeInterruptOptions, NativeInterruptOutcome, NativePtyLaunchSpec, NativeRiffetMcpHost, NativeShareReadOptions, NativeStandingHost } from './types.js';
import { appServerCredentialDirs, stopWorkbenchAppServerAt } from './shared/app-server-daemons.js';
import { activeSubagents, WatchHub, type ControlMessage } from './watch-hub.js';
import * as dispatchOps from './service-dispatch.js';

/** Used when the process has not installed a ledger. Recording must stay optional for the session. */
const noopStats: StatsSink = {
  recordUsage() {},
  observeEvents() {},
};

/** What is known about a native session right now; `deriveSessionState` is the only reader of it. */
export interface SessionStateFacts {
  current: SessionState;
  /** The provider's latest phase. Absent when only a terminal fact is known (attach, exit). */
  phase?: NativeStatus['phase'];
  terminalLive?: boolean;
  runningSubagents?: number;
  /** The CLI or its runtime failed to start; the only way to reach `failed`. */
  startError?: boolean;
  /**
   * A message is on its way into the CLI (`Store.isDeliveringNativeRun`). The CLI still reads idle
   * until it takes the message up, and a cold send reads `starting`, then idle once it has booted.
   */
  delivering?: boolean;
}

/**
 * The single place that turns observations into `Session.state`; every writer reports facts and
 * persists the result. `failed` means a start/recovery failure and nothing else (a notice is not a
 * state): it is held through offline observations and cleared by the next phase the provider reports.
 */
export function deriveSessionState(facts: SessionStateFacts): SessionState {
  const { current, phase, terminalLive = false, runningSubagents = 0 } = facts;
  if (facts.startError) return 'failed';
  if (phase === 'attention') return 'waiting';
  if (phase === 'busy' || runningSubagents > 0) return 'running';
  if (phase === 'starting' || facts.delivering) return 'starting';
  if (phase === 'idle') return 'idle';
  if (current === 'failed') return 'failed';
  if (!terminalLive) return 'idle';
  // A live terminal with no provider phase is not activity: keep the already-derived state
  // (including `starting` during CLI boot and `idle`/`interrupted` on re-attach).
  return current;
}

/** The session patch for a derived state: `error` is only meaningful while the session is `failed`. */
export function sessionStatePatch(session: Session, state: SessionState, error?: string): Partial<Session> {
  if (state === 'failed') return { state, ...(error ? { error } : {}) };
  return { state, ...(session.error ? { error: undefined } : {}) };
}

export interface NativeBackendServiceOptions {
  store: Store;
  workspace: WorkspaceService;
  terminal: TerminalService;
  /** The host's session lock; the runtime manager's own `withSession` pair serves as well. */
  runtime: SessionLockHandle;
  registry: NativeBackendRegistry;
  defaultProfileId?: (backendId: NativeBackendId) => string | undefined;
  /** Ledger for settled usage and transcript events. Absent means record nothing. */
  stats?: StatsSink;
  /** Idle lifetime of an unpinned provider watch; defaults to `WATCH_IDLE_MS`. */
  watchIdleMs?: number;
  profiles?: {
    get(backendId: NativeBackendId): NativeBackendProfilesResponse;
    getConfig(backendId: NativeBackendId, profileId: string): Record<string, unknown> | undefined;
  };
  /** The Riffet MCP server launches carry, handed to drivers through the host. */
  riffetMcp?: NativeRiffetMcpHost;
  /** Standing conversations (docs/ASSISTANT.md §4), handed to drivers through the host. */
  standing?: NativeStandingHost;
  prepareContextInput?: (run: Run) => Promise<NativeRunInput>;
  conversationRulesText?: (sessionId: string) => string | undefined;
}

/** Routes native operations to provider adapters and owns their watches and run write fence. */
export class NativeBackendService {
  readonly registry: NativeBackendRegistry;
  readonly host: NativeBackendHost;
  readonly catalog: BackendCatalog;
  readonly admin: BackendAdmin;
  private readonly sessionProfiles = new Map<string, { driver: NativeBackendDriver; profile: NativeBackendProfileConfig }>();
  private readonly runtimeRetirements = new Map<string, Promise<void>>();
  private readonly terminalDialogs: TerminalDialogObserver;
  private readonly watches: WatchHub;
  private readonly dispatchDeps: dispatchOps.DispatchDeps;
  private closed = false;
  private ingest: TranscriptIngest | undefined;

  constructor(private readonly options: NativeBackendServiceOptions) {
    this.registry = options.registry;
    this.terminalDialogs = new TerminalDialogObserver(options.terminal, (session, dialog) => {
      session = this.catalog.currentSession(session);
      return this.resolveSync(session).driver.endorsesScreenDialog?.(this.host, session, dialog) ?? true;
    }, (session, request, dialog) => this.resolveSync(session).driver.screenDialogHandoff?.(session, request, dialog));
    const stats = options.stats ?? noopStats;
    this.host = {
      getSession: id => options.store.getSession(id),
      firstUserMessage: id => options.store.firstUserMessage(id),
      getProject: id => options.store.getProject(id),
      listProjects: () => options.store.listProjects(),
      listSessions: () => options.store.listSessions(),
      findTerminal: id => options.store.findTerminal(id),
      listTerminals: () => options.store.listTerminals(),
      recordActivity: (id, at) => options.store.updateSessionActivity(id, at),
      getProfile: session => this.resolveSync(session).profile,
      findProfile: (backendId, profileId) => this.catalog.profiles(options.registry.require(backendId)).find(profile => profile.id === profileId),
      updateSession: (id, patch) => options.store.updateSession(id, patch),
      bumpConfig: (id, patch) => options.store.bumpConfig(id, patch),
      setNativeSessionId: (id, nativeSessionId, previousNativeSessionIds) => {
        const session = options.store.getSession(id);
        if (session.nativeSessionId === nativeSessionId) return session;
        const updated = options.store.updateSession(id, { nativeSessionId, ...(previousNativeSessionIds ? { previousNativeSessionIds } : {}) });
        options.store.appendEvent(id, 'session', { session: updated });
        if (nativeSessionId && (this.watches.watches.has(id) || this.watches.controlReaders.get(id)?.size)) {
          try {
            const { driver, profile } = this.resolveSync(updated);
            this.watches.ensureWatch(updated, driver, profile);
            this.watches.scheduleWatchRelease(id);
          } catch { /* the caller's open or send binds the watch */ }
        }
        return updated;
      },
      emit: (id, message) => this.watches.broadcast(id, message),
      emitEvent: (id, event) => this.watches.emitEvent(id, event),
      saveRunMetrics: (runId, metrics) => {
        try { options.store.saveRunMetrics(runId, metrics); }
        catch { /* A turn that finished and was pruned must not break the live stream. */ }
      },
      findRunIdByCommand: (sessionId, commandId) => options.store.findRunByCommand(sessionId, commandId)?.id,
      findRunIdByNativeMessage: (sessionId, nativeMessageId) => options.store.findRunByNativeMessage(sessionId, nativeMessageId)?.id,
      listRuns: sessionId => options.store.listRuns(sessionId),
      findRunsByNativeTurn: (sessionId, nativeSessionId, turnId) => options.store.findRunsByNativeTurn(sessionId, nativeSessionId, turnId),
      stats,
      journal: options.store.journal,
      refreshScreenDialog: sessionId => this.terminalDialogs.refresh(this.catalog.currentSession(options.store.getSession(sessionId))),
      getInteractionReceipt: (sessionId, requestId) => options.store.getNativeInteractionReceipt(sessionId, requestId),
      saveInteractionReceipt: (sessionId, requestId, receipt) => options.store.saveNativeInteractionReceipt(sessionId, requestId, receipt),
      ...(options.workspace.readAttachmentMetadata ? { readAttachmentMetadata: (id: string) => options.workspace.readAttachmentMetadata(id) } : {}),
      readAttachment: id => options.workspace.readAttachment(id),
      commitDispatchFence: (runId, binding) => this.commitDispatchFence(runId, binding),
      isRunCancelled: runId => {
        try { return options.store.getRun(runId).native?.delivery === 'cancelled'; }
        catch { return true; }
      },
      getRun: runId => options.store.getRun(runId),
      launchPty: async (session, project, spec) => {
        const current = options.store.getSession(session.id);
        const currentProject = options.store.getProject(current.projectId);
        await assertTaskWorkspaceAvailable(currentProject);
        if (current.projectId !== project.id || currentProject.cwd !== project.cwd || spec.cwd !== project.cwd) {
          throw new AppError('NATIVE_LAUNCH_CWD_INVALID', 'Native terminal cwd must match the session workspace', 400);
        }
        if (current.archivedAt) throw new AppError('ARCHIVED_SESSION', 'Restore this conversation before opening it', 409);
        return options.terminal.create(currentProject, {
          sessionId: current.id, kind: spec.kind ?? 'native', title: spec.title ?? current.title,
          ...(spec.reuseLive ? { reuseLive: true } : {}),
          ...(spec.preserveSessionState ? { preserveSessionState: true } : {}),
          launchSpec: { command: spec.command, args: spec.args, env: spec.env, ...(spec.secretEnv ? { secretEnv: spec.secretEnv } : {}), cwd: spec.cwd, ...(spec.launchMarker ? { launchMarker: spec.launchMarker } : {}) },
        });
      },
      terminal: options.terminal,
      withSessionLock: (sessionId, operation) => options.runtime.withSession(sessionId, () => Promise.resolve(operation())),
      ...(options.riffetMcp ? { riffetMcp: options.riffetMcp } : {}),
      ...(options.standing ? { standing: options.standing } : {}),
      ...(options.conversationRulesText ? { conversationRulesText: options.conversationRulesText } : {}),
      withDetachedSessionLock: (sessionId, operation) => options.runtime.withDetachedSession(sessionId, () => Promise.resolve(operation())),
    };
    this.catalog = new BackendCatalog(options.registry, this.host, { profiles: options.profiles, defaultProfileId: options.defaultProfileId }, session => this.resolveSync(session).profile);
    this.admin = new BackendAdmin(options.registry, this.host, this.catalog);
    this.watches = new WatchHub({
      store: options.store, registry: options.registry, catalog: this.catalog, terminalDialogs: this.terminalDialogs,
      watchIdleMs: options.watchIdleMs,
      host: () => this.host,
      ingest: () => this.ingest,
      isClosed: () => this.closed,
      unavailable: backendId => this.unavailable(backendId),
      resolveSync: session => this.resolveSync(session),
      bindProfile: (session, driver, profile) => this.bindProfile(session, driver, profile),
      deriveSessionState,
      sessionStatePatch,
      selectedProfile: sessionId => this.sessionProfiles.get(sessionId),
      clearProfilesForBackend: backendId => {
        for (const [sessionId, selected] of [...this.sessionProfiles]) if (selected.driver.id === backendId) this.sessionProfiles.delete(sessionId);
      },
      clearSessionProfile: sessionId => { this.sessionProfiles.delete(sessionId); },
    });
    this.dispatchDeps = {
      store: options.store, terminal: options.terminal, runtime: options.runtime, registry: options.registry,
      catalog: this.catalog, terminalDialogs: this.terminalDialogs, watches: this.watches, host: this.host,
      prepareContextInput: options.prepareContextInput,
      resolve: (session, requestedProfileId) => this.resolve(session, requestedProfileId),
      resolveSync: session => this.resolveSync(session),
      bindProfile: (session, driver, profile) => this.bindProfile(session, driver, profile),
      unavailable: backendId => this.unavailable(backendId),
      assertSessionReferences: session => this.assertSessionReferences(session),
      dispose: sessionId => this.dispose(sessionId),
      journalBaseline: sessionId => this.journalBaseline(sessionId),
    };
  }

  backendId(session: Session): NativeBackendId { return backendIdOf(session); }
  assertAvailable(session: Session): void { this.registry.require(backendIdOf(session)); }

  terminalBehaviour(target: { sessionId?: string; backendId?: NativeBackendId }): TerminalBehaviour | undefined {
    let backendId = target.backendId;
    if (!backendId && target.sessionId) {
      try { backendId = this.options.store.getSession(target.sessionId).backendId; } catch { return undefined; }
    }
    return backendId ? this.registry.get(backendId)?.terminal : undefined;
  }

  private unavailable(backendId: NativeBackendId): AppError | undefined {
    try { this.registry.require(backendId); return undefined; }
    catch (error) {
      if (error instanceof AppError && error.code === 'NATIVE_BACKEND_UNAVAILABLE') return error;
      throw error;
    }
  }

  detachBackend(backendId: NativeBackendId): void { this.watches.detachBackend(backendId); }
  attachBackend(backendId: NativeBackendId): void { this.watches.attachBackend(backendId); }
  backendPending(backendId: string): boolean { return isNativeBackendId(backendId) && this.registry.isPending(backendId); }

  /** Whether the backend drives a direct model conversation (see `NativeBackendTraits.modelChat`). */
  isModelChat(backendId: NativeBackendId | undefined): boolean { return this.registry.isModelChat(backendId); }

  async assertSessionReferences(session: Pick<Session, 'backendId' | 'backendProfileId'>): Promise<void> {
    const capabilities = await this.catalog.capabilitiesFor(session.backendId ?? 'cursor', session.backendProfileId);
    if (!capabilities.supportsSessionReferences) throw new AppError('SESSION_REFERENCES_UNSUPPORTED', 'This agent cannot read session references', 409);
  }

  async rename(session: Session): Promise<void> {
    const { driver, profile } = await this.resolve(session);
    await driver.rename?.(this.host, session, profile);
  }

  private async resolve(session: Session, requestedProfileId?: string): Promise<{ driver: NativeBackendDriver; profile: NativeBackendProfileConfig }> {
    if (this.runtimeRetirements.has(session.id)) throw new AppError('CLI_BUSY', 'The previous CLI is still being closed', 409);
    const backendId = this.backendId(session);
    const cached = this.sessionProfiles.get(session.id);
    const selectedProfileId = requestedProfileId ?? session.backendProfileId;
    if (cached && !cached.driver.traits?.rereadsProfile && cached.driver.id === backendId && (!selectedProfileId || cached.profile.id === selectedProfileId)) return cached;
    const driver = this.registry.require(backendId);
    const all = this.catalog.profiles(driver);
    const wanted = requestedProfileId ?? session.backendProfileId ?? this.options.defaultProfileId?.(backendId);
    const profile = (wanted ? all.find(item => item.id === wanted) : undefined)
      ?? all.find(item => item.isDefault)
      ?? all[0];
    if (!profile) throw new AppError('NATIVE_PROFILE_UNAVAILABLE', 'No profile is configured for ' + driver.label, 503, { backendId });
    if (profile.backendId !== backendId) throw new AppError('INVALID_BACKEND_PROFILE', 'Profile belongs to a different native backend', 400);
    if (wanted && profile.id !== wanted) throw new AppError('NATIVE_PROFILE_NOT_FOUND', 'Profile ' + wanted + ' is not configured for ' + driver.label, 404, { backendId });
    return { driver, profile };
  }

  private resolveSync(session: Session): { driver: NativeBackendDriver; profile: NativeBackendProfileConfig } {
    const cached = this.sessionProfiles.get(session.id);
    const backendId = this.backendId(session);
    const selectedProfileId = session.backendProfileId;
    if (cached && !cached.driver.traits?.rereadsProfile && cached.driver.id === backendId && (!selectedProfileId || cached.profile.id === selectedProfileId)) return cached;
    const driver = this.registry.require(backendId);
    const all = this.catalog.profiles(driver);
    const wanted = session.backendProfileId ?? this.options.defaultProfileId?.(backendId);
    const profile = (wanted ? all.find(item => item.id === wanted) : undefined) ?? all.find(item => item.isDefault) ?? all[0];
    if (!profile) throw new AppError('NATIVE_PROFILE_UNAVAILABLE', 'No profile is configured for ' + driver.label, 503, { backendId });
    if (wanted && profile.id !== wanted) throw new AppError('NATIVE_PROFILE_NOT_FOUND', 'Profile ' + wanted + ' is not configured for ' + driver.label, 404, { backendId });
    return { driver, profile };
  }

  private bindProfile(session: Session, driver: NativeBackendDriver, profile: NativeBackendProfileConfig): void {
    if (driver.traits?.liveProfileConfig) {
      profile = this.catalog.profiles(driver).find(item => item.id === profile.id) ?? profile;
    }
    this.sessionProfiles.set(session.id, { driver, profile });
  }

  forgetProfile(backendId: NativeBackendId, profileId: string): void {
    this.catalog.invalidateAccountUsage(backendId, profileId);
    for (const [sessionId, selected] of this.sessionProfiles) {
      if (selected.driver.id === backendId && selected.profile.id === profileId) this.sessionProfiles.delete(sessionId);
    }
  }

  refreshProfile(backendId: NativeBackendId, profileId: string): void {
    this.catalog.invalidateAccountUsage(backendId, profileId);
    if (!this.catalog.traits(backendId).liveProfileConfig) return;
    const driver = this.registry.require(backendId);
    const profile = this.catalog.profiles(driver).find(item => item.id === profileId);
    if (!profile) return;
    for (const [sessionId, selected] of this.sessionProfiles) {
      if (selected.driver.id !== backendId || selected.profile.id !== profileId) continue;
      const session = this.options.store.getSession(sessionId);
      this.bindProfile(session, driver, profile);
      const watch = this.watches.watches.get(sessionId);
      if (watch) watch.profile = profile;
      this.watches.publishStatus(sessionId, driver, profile);
    }
    this.catalog.invalidateModelCatalogs();
  }

  async supportsInitialPromptArgs(session: Session): Promise<boolean> {
    const { driver, profile } = await this.resolve(session);
    return (await this.catalog.driverCapabilities(driver, profile)).supportsInitialPromptArgs === true;
  }
  async supportsTargetedStop(session: Session): Promise<boolean> {
    const { driver, profile } = await this.resolve(session);
    return (await this.catalog.driverCapabilities(driver, profile)).supportsTargetedStop !== false;
  }
  async supportsSendNow(session: Session): Promise<boolean> {
    const { driver } = await this.resolve(session);
    return driver.sendsNow === true;
  }
  async supportsSteer(session: Session): Promise<boolean> {
    const { driver, profile } = await this.resolve(session);
    return Boolean(driver.steer && (await this.catalog.driverCapabilities(driver, profile)).supportsSteer);
  }
  async assertSteerInput(
    session: Session,
    input: NativeRunInput,
    options: { sessionReferenceExcerptLengths?: readonly number[] } = {},
  ): Promise<void> {
    const { driver, profile } = await this.resolve(session);
    const capabilities = await this.catalog.driverCapabilities(driver, profile);
    if (!driver.steer || !capabilities.supportsSteer) {
      throw new AppError('STEER_UNSUPPORTED', 'This backend does not support steering', 409);
    }
    const attachments: Array<{ mimeType?: string; path?: string }> = [];
    if (input.attachmentIds.length && capabilities.steerCapabilities?.attachments === 'files') {
      for (const id of input.attachmentIds) {
        const meta = await this.options.workspace.readAttachmentMetadata(id);
        attachments.push({ mimeType: meta.mimeType, path: meta.path });
      }
    } else if (input.attachmentIds.length) {
      for (const _ of input.attachmentIds) attachments.push({});
    }
    const reason = steerInputRejectReason({
      text: input.text,
      attachments,
      context: input.context,
      ...(options.sessionReferenceExcerptLengths?.length
        ? { sessionReferenceExcerptLengths: options.sessionReferenceExcerptLengths }
        : input.references?.length ? { sessionReferenceCount: input.references.length } : {}),
    }, capabilities);
    if (!reason) return;
    if (reason === 'too_long') {
      const limit = capabilities.steerCapabilities?.maxChars;
      throw new AppError('NATIVE_STEER_INPUT_TOO_LARGE', limit
        ? `Steer message must fit within ${limit} characters including references`
        : 'The steer message is too long; shorten it and try again', 400);
    }
    if (reason === 'image') {
      throw new AppError('NATIVE_STEER_UNSUPPORTED_INPUT', 'Steering on this backend cannot carry images; send a new message instead', 400);
    }
    if (reason === 'attachment') {
      throw new AppError('NATIVE_STEER_UNSUPPORTED_INPUT', 'Steering on this backend does not support attachments; send a new message instead', 400);
    }
    if (reason === 'skill' || reason === 'slash_command') {
      throw new AppError('NATIVE_STEER_UNSUPPORTED_INPUT', 'Steering on this backend cannot invoke slash commands or skills; send a new message instead', 400);
    }
    throw new AppError('STEER_REJECTED', 'This message cannot be steered into the active turn; send it in the queue instead', 409);
  }

  async ensure(session: Session, options: NativeBackendOpenOptions = {}): Promise<NativeBackendOpenResult & { session: Session; terminal?: TerminalInfo }> {
    return this.options.runtime.withSession(session.id, async () => {
      let current: Session = this.options.store.getSession(session.id);
      if (current.kind !== 'native') throw new AppError('NOT_NATIVE', 'Only native sessions use native backends', 409);
      if (current.archivedAt) throw new AppError('ARCHIVED_SESSION', 'Restore this conversation before running it', 409);
      if (current.terminalHold) throw sessionInTerminal();
      const { driver, profile } = await this.resolve(current);
      await dispatchOps.assertNotHeldElsewhere(this.dispatchDeps, current, driver, profile);
      await prepareSource(profile.config);
      const project = this.options.store.getProject(current.projectId);
      await assertTaskWorkspaceAvailable(project);
      const opened = await driver.openOrResume(this.host, current, project, profile, options).catch(error => {
        if (error instanceof AppError && isNativeOperationDeferred(error.code)) throw error;
        const message = error instanceof Error ? error.message : 'Native backend could not start';
        this.options.store.updateSession(current.id, sessionStatePatch(current, deriveSessionState({ current: current.state, startError: true }), message));
        throw error;
      });
      current = this.options.store.getSession(current.id);
      if (opened.nativeSessionId && opened.nativeSessionId !== current.nativeSessionId) current = this.host.setNativeSessionId(current.id, opened.nativeSessionId);
      if (opened.terminalId && opened.terminalId !== current.terminalId) current = this.options.store.updateSession(current.id, { terminalId: opened.terminalId });
      this.bindProfile(current, driver, profile);
      const watch = this.watches.ensureWatch(current, driver, profile);
      current = this.options.store.getSession(current.id);
      const status = opened.status ?? driver.status(this.host, current, profile);
      if (status.phase !== 'offline') {
        const state = deriveSessionState({ current: current.state, phase: status.phase, runningSubagents: activeSubagents(watch), delivering: !driver.traits?.ownsSessionObservation && this.options.store.isDeliveringNativeRun(current.id) });
        current = this.options.store.updateSession(current.id, sessionStatePatch(current, state));
        this.watches.broadcast(current.id, { type: 'status', status });
      }
      this.watches.scheduleWatchRelease(current.id);
      const terminal = opened.terminalId ? await this.options.terminal.get(opened.terminalId).catch(() => undefined) : undefined;
      return { ...opened, status: this.watches.withOutputRate(current.id, status, current), session: current, ...(terminal ? { terminal } : {}) };
    });
  }

  async wakeNativeSession(backendId: NativeBackendId, nativeSessionId: string): Promise<boolean> {
    if (this.closed) return false;
    const session = this.options.store.listSessions().find(item => item.kind === 'native' && item.backendId === backendId
      && item.nativeSessionId === nativeSessionId && !item.archivedAt && Boolean(item.terminalId));
    if (!session) return false;
    const { driver, profile } = await this.resolve(session);
    this.watches.ensureWatch(session, driver, profile);
    this.watches.scheduleWatchRelease(session.id);
    return true;
  }

  hasListeners(sessionId: string): boolean { return this.watches.hasListeners(sessionId); }

  appServerRuntime(session: Session) {
    if (session.kind === 'native') return this.registry.get(this.backendId(session))?.appServerRuntime?.(session.id);
  }

  /** The conversation's own CLI terminal while it runs; never a shell, a login or an unclaimed warm-up. */
  liveTerminal(session: Session): TerminalInfo | undefined {
    if (!session.terminalId) return undefined;
    try {
      const terminal = this.options.store.getTerminal(session.terminalId);
      if (terminal.sessionId !== session.id || !isAgentTerminal(terminal)) return undefined;
      return terminal.state === 'exited' || isWarmupTerminal(terminal) ? undefined : terminal;
    } catch { return undefined; }
  }

  /**
   * Whether [session] currently has a live provider process: a running agent terminal, a loaded or
   * starting app-server, a driver-owned headless process (such as Droid), and (when `includePersisted`
   * is true) a persisted app-server binding from before a service restart.
   */
  hasLiveRuntime(session: Session, options: { includePersisted?: boolean } = {}): boolean {
    if (session.kind !== 'native') return false;
    if (this.liveTerminal(session)) return true;
    const driver = this.registry.get(this.backendId(session));
    const appServer = driver?.appServerRuntime?.(session.id);
    if (appServer?.process || appServer?.starting) return true;
    if (driver?.hasLiveRuntime?.(this.host, session.id)) return true;
    return options.includePersisted !== false && Boolean(session.nativeRuntime?.address);
  }

  /** Tells the driver and live watchers that launch-time settings are pending on [session]. */
  notifyPendingConfig(session: Session): void {
    if (session.kind !== 'native' || session.archivedAt || !session.configPending) return;
    let driver: NativeBackendDriver;
    let profile: NativeBackendProfileConfig;
    try { ({ driver, profile } = this.resolveSync(session)); } catch { return; }
    try { driver.afterConfigure?.(this.host, session, profile); } catch { /* retried by later session activity */ }
    this.watches.publishStatus(session.id, driver, profile);
  }

  attachIngest(ingest: TranscriptIngest, feed?: JournalFeed): void {
    this.ingest = ingest;
    this.host.transcript = {
      activities: id => ingest.activities(id),
      follow: id => ingest.follow(id),
      pullMainTail: async (id, options) => {
        await ingest.pullMainTail(id);
        if (options?.deliver) await feed?.delivered();
      },
      drain: async (sessionId, options) => {
        await ingest.drain(sessionId);
        if (options?.deliver) await feed?.delivered();
      },
      endTurn: (sessionId, turnId, status, at, error) => ingest.endTurn(sessionId, turnId, status, at, error),
      withSource: (sessionId, task) => ingest.control(sessionId, task),
      wake: sessionId => ingest.wake(sessionId),
    };
  }

  drainTranscript(sessionId: string): Promise<void> { return this.ingest?.pullMainTail(sessionId) ?? Promise.resolve(); }

  async canReleaseInput(session: Session, run: Run): Promise<boolean> {
    const { driver, profile } = this.resolveSync(session);
    return await driver.canReleaseInput?.(this.host, session, profile, run) ?? false;
  }

  async withdrawUnconfirmedInput(session: Session, run: Run, beforeWrite: () => void): Promise<boolean> {
    const { driver, profile } = this.resolveSync(session);
    return await driver.withdrawUnconfirmedInput?.(this.host, session, profile, run, beforeWrite) ?? false;
  }

  async canReleaseAfterLaterTurn(session: Session, run: Run): Promise<boolean> {
    const { driver, profile } = this.resolveSync(session);
    return await driver.canReleaseAfterLaterTurn?.(this.host, session, profile, run) ?? false;
  }

  transcriptSource(sessionId: string): TranscriptSource | undefined {
    const session = this.options.store.getSession(sessionId);
    if (session.kind !== 'native') return undefined;
    if (this.unavailable(this.backendId(session))) return undefined;
    const { driver, profile } = this.resolveSync(session);
    return driver.transcript?.(this.host, session, profile);
  }

  watchControl(sessionId: string, listener: (message: ControlMessage) => void): { status(): NativeStatus; context(): NativeContext | undefined; close(): void } {
    return this.watches.watchControl(sessionId, listener);
  }
  listJobs(sessionId: string): NativeJob[] { return this.watches.listJobs(sessionId); }
  onJobChanged(listener: (sessionId: string, job: NativeJob) => void): () => void { return this.watches.onJobChanged(listener); }
  watchEvents(sessionId: string | undefined, listener: (event: NativeWorkbenchEvent) => void): () => void { return this.watches.watchEvents(sessionId, listener); }
  readJournal(feed: JournalFeed): () => void { return this.watches.readJournal(feed); }

  async contextTranscript(sessionId: string, maxBytes: number, signal: AbortSignal): Promise<NativeWorkbenchEvent[] | undefined> {
    const session = this.options.store.getSession(sessionId);
    const { driver, profile } = this.resolveSync(session);
    return driver.stored?.context?.(this.host, session, profile, { maxBytes, signal });
  }

  async readToolImage(session: Session, snapshot: string, maxBytes: number): Promise<Buffer | undefined> {
    if (session.kind !== 'native' || this.unavailable(this.backendId(session))) return undefined;
    const { driver, profile } = this.resolveSync(session);
    return driver.stored?.image?.(this.host, session, profile, snapshot, maxBytes);
  }

  /** Marks the provider's stored copy of a conversation as recently used (`NativeDriverStored.touch`); a backend without one does nothing. */
  async touchStored(session: Session): Promise<void> {
    if (session.kind !== 'native' || this.unavailable(this.backendId(session))) return;
    const { driver, profile } = await this.resolve(session);
    await driver.stored?.touch?.(this.host, session, profile);
  }

  /**
   * The conversation's messages as its provider stored them. `inherited` keeps the history a native
   * fork copied from its source, for material another agent reads; the conversation itself, its
   * search index and its marks start after it.
   */
  async indexableTranscript(sessionId: string, options: { inherited?: boolean } = {}): Promise<WorkbenchEvent[]> {
    const stored = this.options.store.getSession(sessionId);
    if (this.unavailable(this.backendId(stored))) return [];
    const { driver, profile } = await this.resolve(stored);
    if (!driver.stored?.readOnly || !driver.stored?.share) return [];
    const { inheritedHistory: _inherited, ...whole } = stored;
    const session = options.inherited ? whole : stored;
    return (await driver.stored.share(this.host, session, profile, { messagesOnly: true })).events;
  }

  async traceRequests(sessionId: string, lane: SyncLane, agentId: string | undefined, signal: AbortSignal): Promise<TraceRequests> {
    const session = this.options.store.getSession(sessionId);
    const { driver, profile } = this.resolveSync(session);
    if (!driver.stored?.requests) return { lane, status: 'unsupported', backendId: driver.id, prompts: [], requests: [], params: {}, context: {} };
    return driver.stored.requests(this.host, session, profile, { lane, ...(agentId ? { agentId } : {}), signal });
  }

  async usageTranscript(sessionId: string, known?: string, signal?: AbortSignal): Promise<UsageTranscript | undefined | null> {
    signal?.throwIfAborted();
    const session = this.options.store.getSession(sessionId);
    if (this.unavailable(this.backendId(session))) return null;
    const { driver, profile } = await this.resolve(session);
    if (!driver.stored?.usage) return null;
    signal?.throwIfAborted();
    return driver.stored.usage(this.host, session, profile, known, signal);
  }

  usageTranscriptBackendIds(): NativeBackendId[] { return this.registry.list().filter((driver) => driver.stored?.usage).map((driver) => driver.id); }
  externalSessionSources(): Array<{ backendId: NativeBackendId; profileId: string; list(options: ExternalSessionScan): Promise<ExternalSessionEntry[]> }> {
    return dispatchOps.externalSessionSources(this.dispatchDeps);
  }
  resumeCommand(session: Session): Promise<{ nativeSessionId: string; command: string; credentialsOmitted: boolean }> {
    return dispatchOps.resumeCommand(this.dispatchDeps, session);
  }
  async stopOwnCli(session: Session): Promise<void> {
    await this.dispose(session.id);
    const terminal = dispatchOps.liveTerminalOf(this.options.store, this.options.store.getSession(session.id));
    if (terminal) await this.options.terminal.stop(terminal.id);
  }
  releaseToTerminal(session: Session): Promise<NativePtyLaunchSpec> { return dispatchOps.releaseToTerminal(this.dispatchDeps, session); }
  followExternal(session: Session): () => void {
    const { driver, profile } = this.resolveSync(session);
    return driver.external?.follow?.(this.host, session, profile) ?? (() => undefined);
  }
  offeredBackendIds(): NativeBackendId[] { return this.registry.list().map((driver) => driver.id); }
  availableBackendIds(): Promise<NativeBackendId[]> { return this.catalog.availableBackendIds(); }
  readOnlyTranscriptBackendIds(): NativeBackendId[] { return this.registry.list().filter((driver) => driver.stored?.readOnly).map((driver) => driver.id); }

  async settleBeforeLaunch(session: Session, run: Run, commitDispatchFence: (binding?: NativeDispatchBinding) => Run): Promise<void | { settled: true }> {
    if (!run.native) return;
    const { driver, profile } = await this.resolve(session);
    return driver.settleBeforeLaunch?.(this.host, {
      session, project: this.host.getProject(session.projectId), profile, commandId: run.commandId, runId: run.id,
      input: run.native.input, config: run.native.config, commitDispatchFence,
    });
  }

  sendRun(session: Session, run: Run, commitDispatchFence: (binding?: NativeDispatchBinding) => Run, options: { now?: boolean; expectedStop?: NativeStopRequest } = {}): Promise<void | { settled: true }> {
    return dispatchOps.sendRun(this.dispatchDeps, session, run, commitDispatchFence, options);
  }
  steerRun(session: Session, run: Run, commitDispatchFence: (binding?: NativeDispatchBinding) => Run, beforeWrite?: () => void): Promise<NativeSteerSubmission> {
    return dispatchOps.steerRun(this.dispatchDeps, session, run, commitDispatchFence, beforeWrite);
  }
  commitDispatchFence(runId: string, binding: NativeDispatchBinding = {}): Run {
    return dispatchOps.commitDispatchFence(this.dispatchDeps, runId, binding);
  }

  /**
   * Where the dispatcher's receipts start, now that it reads the journal (`dispatch-feed.ts`): the last row of
   * the log serving the main lane. Only an entity first written after it can be the echo of what is sent now.
   */
  private journalBaseline(sessionId: string): number | undefined {
    if (!this.ingest) return undefined;
    const { journal } = this.options.store;
    return journal.peek(servingKey(journal, sessionId, 'main').key)?.lastSeq ?? 0;
  }

  async readShareTranscript(sessionId: string, options?: NativeShareReadOptions) {
    const session = this.options.store.getSession(sessionId);
    const { driver, profile } = await this.resolve(session);
    if (!driver.stored?.share) throw new AppError('SHARE_HISTORY_UNAVAILABLE', `${driver.label} does not provide a complete read-only transcript`, 409);
    return await driver.stored.share(this.host, session, profile, options);
  }

  runtimeSessionIds(): Iterable<string> { return this.sessionProfiles.keys(); }
  hasRuntime(sessionId: string): boolean { return this.sessionProfiles.has(sessionId); }

  ownedForegroundTurn(sessionId: string): (NativeTurnTarget & { ownerRunId: string }) | undefined {
    const status = this.status(sessionId);
    if (status.phase !== 'busy') return undefined;
    const stored = this.options.store.getSession(sessionId);
    const session = this.catalog.currentSession(stored);
    const selected = session !== stored ? this.resolveSync(session) : this.sessionProfiles.get(sessionId);
    if (selected?.driver.ownedForegroundTurn) return selected.driver.ownedForegroundTurn(session);
    const turn = status.activeTurn;
    return turn?.ownerRunId ? { ...turn, ownerRunId: turn.ownerRunId } : undefined;
  }

  dispatchHold(session: Session): 'attention' | 'turn_running' | null | undefined {
    try {
      return this.registry.get(backendIdOf(session))?.dispatchHold?.(session, this.host);
    } catch {
      return undefined;
    }
  }

  configWait(session: Session) { return this.registry.get(backendIdOf(session))?.configWait?.(session, this.host); }

  status(sessionId: string): NativeStatus {
    const stored = this.options.store.getSession(sessionId);
    const session = this.catalog.currentSession(stored);
    const selected = session !== stored ? this.resolveSync(session) : this.sessionProfiles.get(sessionId);
    if (!selected) return this.watches.withOutputRate(sessionId, { phase: 'offline' });
    return this.watches.withOutputRate(sessionId, this.terminalDialogs.merge(session, selected.driver.status(this.host, session, selected.profile)), session);
  }

  async capabilities(session: Session) {
    session = this.catalog.currentSession(session);
    const { driver, profile } = await this.resolve(session);
    return this.catalog.driverCapabilities(driver, profile);
  }

  interaction(session: Session): Promise<NativeInteraction | undefined> { return dispatchOps.interaction(this.dispatchDeps, session); }
  respondInteraction(session: Session, response: NativeInteractionResponse): Promise<NativeInteractionResult> { return dispatchOps.respondInteraction(this.dispatchDeps, session, response); }
  async extendInteraction(session: Session, interactionId: string): Promise<NativeInteraction> {
    session = this.catalog.currentSession(session);
    const { driver, profile } = await this.resolve(session);
    if (!driver.extendInteraction) throw new AppError('NATIVE_INTERACTION_NOT_EXTENDABLE', 'This backend does not time out its requests', 409);
    return await driver.extendInteraction(this.host, session, profile, interactionId);
  }
  stopActivity(session: Session, activityId: string): Promise<NativeActivity> { return dispatchOps.stopActivity(this.dispatchDeps, session, activityId); }

  requestInterrupt(sessionId: string): void {
    const session = this.options.store.getSession(sessionId);
    this.registry.require(this.backendId(session)).requestInterrupt?.(this.host, session);
  }
  interrupt(sessionId: string, options?: NativeInterruptOptions): Promise<NativeInterruptOutcome | void> {
    return dispatchOps.interrupt(this.dispatchDeps, sessionId, options);
  }
  async endTurn(sessionId: string, turnId: string, status: TurnEndStatus, at: string, error?: string): Promise<void> {
    if (!this.host.transcript) throw new AppError('NATIVE_STOP_UNCONFIRMED', 'The Journal is unavailable to record the stop', 409);
    await this.host.transcript.endTurn(sessionId, turnId, status, at, error);
  }
  async runtimeAction(sessionId: string, request: NativeRuntimeActionRequest): Promise<void> {
    const session = this.catalog.currentSession(this.options.store.getSession(sessionId));
    if (session.kind !== 'native' || session.archivedAt) throw new AppError('RUNTIME_CONTROL_UNAVAILABLE', 'This conversation has no runtime control', 409);
    const { driver, profile } = await this.resolve(session);
    if (!driver.runtimeAction) throw new AppError('RUNTIME_CONTROL_UNAVAILABLE', 'This backend has no runtime control', 409);
    await driver.runtimeAction(this.host, session, profile, request);
  }
  async relaunchForAppearance(session: Session): Promise<boolean> {
    if (session.kind !== 'native' || session.archivedAt) return false;
    const resolved = await this.resolve(session).catch(() => undefined);
    const relaunch = resolved?.driver.relaunchForAppearance?.bind(resolved.driver);
    if (!relaunch) return false;
    await relaunch(this.host, session, resolved!.profile);
    if (!resolved!.driver.traits?.ownsSessionObservation) {
      try { this.watches.publishStatus(session.id, resolved!.driver, resolved!.profile); }
      catch { /* session was deleted while relaunching */ }
    }
    return true;
  }
  configure(session: Session, request: { model?: string; mode?: string; approval?: string; backendProfileId?: string }): Promise<Session> {
    return dispatchOps.configure(this.dispatchDeps, session, request);
  }
  discardPendingConfig(session: Session): Session {
    return dispatchOps.discardPendingConfig(this.dispatchDeps, session);
  }
  models(session: Session): Promise<ModelInfo[]> { return dispatchOps.models(this.dispatchDeps, session); }
  forkNativeSession(source: Session, targetProject: Project, target: { backendId?: NativeBackendId; backendProfileId?: string }, options: { upToRunId?: string; upToNativeTurnId?: string; upToNativeMessageId?: string } = {}) {
    return dispatchOps.forkNativeSession(this.dispatchDeps, source, targetProject, target, options);
  }

  /** Called under the dispatcher's session lock, after it validated the runtime binding. */
  async terminateRuntime(session: Session): Promise<void> {
    let work = this.runtimeRetirements.get(session.id);
    if (!work) {
      work = this.retireRuntime(session).finally(() => this.runtimeRetirements.delete(session.id));
      this.runtimeRetirements.set(session.id, work);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([work, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new AppError('NATIVE_STOP_SHUTDOWN_UNCONFIRMED', 'The CLI shutdown has not been confirmed', 409)),
          SERVER_BUDGET.nativeStopShutdownMs);
      })]);
    } finally { clearTimeout(timer); }
  }

  private async retireRuntime(session: Session): Promise<void> {
    if (this.options.store.getSession(session.id).terminalHold) throw sessionInTerminal();
    const terminal = session.terminalId ? this.options.store.findTerminal(session.terminalId) : undefined;
    if (terminal && terminal.state !== 'exited') await this.options.terminal.stop(terminal.id, terminal.epoch);
    await this.dispose(session.id, true);
  }

  async dispose(sessionId: string, forced = false): Promise<void> {
    if (!forced) await this.ingest?.retire(sessionId);
    this.watches.disposeSession(sessionId);
    let session: Session | undefined;
    try { session = this.options.store.getSession(sessionId); } catch { /* a deleted conversation binds nothing */ }
    const driver = this.sessionProfiles.get(sessionId)?.driver
      ?? (session?.kind === 'native' ? this.registry.get(this.backendId(session)) : undefined);
    // A loaded driver releases the process it actually serves. The saved address is for cleanup
    // after a service restart, when nobody has reconnected to that process yet.
    const address = driver?.appServerRuntime?.(sessionId)?.process ? undefined : session?.nativeRuntime?.address;
    if (forced && driver?.terminateRuntime && session) await driver.terminateRuntime(this.host, session);
    else await driver?.dispose?.(this.host, sessionId);
    this.sessionProfiles.delete(sessionId);
    if (address) {
      // Never kill an App Server process still referenced by another live conversation.
      const shared = this.options.store.listSessions().some(other => other.id !== sessionId && !other.archivedAt && other.nativeRuntime?.address === address);
      const stopped = shared ? undefined : await stopWorkbenchAppServerAt(address, appServerCredentialDirs()).catch(() => undefined);
      if (forced && stopped === undefined) {
        throw new AppError('NATIVE_STOP_SHUTDOWN_UNCONFIRMED', 'The app-server shutdown has not been confirmed', 409);
      }
    }
    // The final transcript can depend on the very process that failed to answer Stop.
    // End its transport first so an in-flight read cannot postpone forced shutdown.
    if (forced) await this.ingest?.retire(sessionId);
  }

  quiesce(): void {
    for (const driver of this.registry.list()) driver.quiesce?.(this.host);
  }

  /** Shutdown is not the end of a session: each driver's `close` releases its sessions, and no session is disposed. */
  async closeAll(): Promise<void> {
    this.closed = true;
    this.watches.closeAll();
    this.sessionProfiles.clear();
    for (const driver of this.registry.list()) {
      try { await driver.close?.(this.host); } catch { /* app shutdown continues for other adapters */ }
    }
  }
}
