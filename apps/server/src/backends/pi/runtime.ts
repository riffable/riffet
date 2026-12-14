import type {
  ModelInfo, NativeInteractionResult,
  NativeRunConfig, NativeRunInput, NativeStatus,
  Project, Run, Session,
} from '../../../../../packages/contracts/src/index.js';
import { AppError } from '../../errors.js';
import { PiStepMetering } from './metering.js';
import { providerTitlePatch } from '../../session-title.js';
import type {
  NativeBackendHost, NativeBackendProfileConfig, NativeControlMessage,
  NativeDispatchBinding,
} from '../types.js';
import { findPiTranscript, readPiTranscript, type PiTranscript } from './history.js';
import {
  applyPiSelection, listPiModels, piDesiredSelection,
  piModelInfos, piRuntimeModelValue, piSelection, readPiSettings,
} from './models.js';
import { launchPiTerminal, piLaunchKey } from './runtime-launch.js';
import { piTurnOutcome } from './projection.js';
import type { PiTranscriptSource } from './transcript.js';
import { PiBridge } from './bridge.js';
import { bufferPiSnapshotEvent, handlePiEvent, isPiBusy, observePiBranch, piStatus } from './runtime-events.js';
import { PiTerminalBinding, type PiTerminalConnection } from './binding.js';
import { PiRpcError, type PiRpcTransport } from './transport.js';
import {
  adoptPiName, bindPiReceipt, endPiCompaction, finishPiDelivery, patchPiSession, refreshPiContext,
  persistPiReportedModel, piRuntimeTranscript, reconcilePiSession, restorePiDeliveries, selectPiTurn, startPiCompaction,
} from './runtime-reconcile.js';
import {
  PROMPT_ACK_GRACE_MS, REQUEST_TIMEOUT_MS,
  errorMessage, notify, piModelValue, readReported,
  record, sameSelection, str, wake,
  type PiConversation, type PiDelivery, type PiDesired, type PiDraft, type PiProcess, type RecordValue,
} from './runtime-shared.js';
import { materializePiInput } from './runtime-ui.js';

export type { PiDraft };
export { piModelValue };

const runtimes = new WeakMap<NativeBackendHost, PiRuntime>();
const closingHosts = new WeakSet<NativeBackendHost>();

function bridgeClosing(): AppError {
  return new AppError('NATIVE_LAUNCH_ABORTED', 'The Pi terminal bridge is closing.', 503);
}

/** Follows the Pi extension inside each conversation's tmux pane. */
export class PiRuntime {
  private readonly conversations = new Map<string, PiConversation>();
  private readonly interruptEpochs = new Map<string, number>();

  private readonly bridge: PiBridge;
  private readonly shutdown = new AbortController();

  constructor(private readonly host: NativeBackendHost, private readonly stateDir?: string) {
    this.bridge = new PiBridge(stateDir);
  }

  conversation(session: Session, project: Project, profile: NativeBackendProfileConfig): PiConversation {
    this.shutdown.signal.throwIfAborted();
    const existing = this.conversations.get(session.id);
    if (existing) {
      if (existing.nativeSessionId && session.nativeSessionId && existing.nativeSessionId !== session.nativeSessionId) {
        throw new AppError('NATIVE_SESSION_SCOPE_MISMATCH', 'This pi conversation is bound to a different pi session', 409);
      }
      existing.session = session;
      existing.project = project;
      existing.profile = profile;
      existing.nativeSessionId ??= session.nativeSessionId;
      return existing;
    }
    const state: PiConversation = {
      workbenchSessionId: session.id,
      session,
      project,
      profile,
      ...(session.nativeSessionId ? { nativeSessionId: session.nativeSessionId } : {}),
      listeners: new Set(),
      wakers: new Set(),
      status: { phase: 'idle' },
      reported: {},
      deliveries: new Map(),
      turns: new Map(),
      drafts: new Map(),
      metering: new PiStepMetering(this.host, msg => notify(state, msg)),
      assistantStep: 0,
      settlingTurns: new Set(),
      terminal: new PiTerminalBinding(this.host, this.bridge, session.id, {
        onConnect: connection => {
          const proc = this.attach(state, connection);
          const rpc = connection.rpc;
          void this.synchronize(state, proc).catch(error => {
            if (state.proc === proc && connection.rpc === rpc) this.reportConnectionError(state, error);
          });
        },
        onDisconnect: connection => {
          if (state.proc?.connection !== connection || state.disposed) return;
          state.proc.ready = false;
          state.proc.identityConfirmed = false;
          state.proc.eventSequence = undefined;
          state.proc.snapshotEvents = { frames: [], bytes: 0 };
          state.connectionFailure = undefined;
          this.emitStatus(state);
        },
        onEvent: (connection, frame) => this.handleEvent(state, this.attach(state, connection), frame),
        onExit: async (connection, reason) => this.handleExit(state, this.attach(state, connection), reason),
      }),
      loaded: false,
      disposed: false,
      nativeActive: false,
      compactions: 0,
    };
    state.status = piStatus(state);
    this.conversations.set(session.id, state);
    return state;
  }

  status(session: Session): NativeStatus {
    return this.conversations.get(session.id)?.status ?? { phase: 'idle' };
  }

  subscribe(session: Session, project: Project, profile: NativeBackendProfileConfig, listener: (message: NativeControlMessage) => void): () => void {
    const state = this.conversation(session, project, profile);
    state.listeners.add(listener);
    listener({ type: 'status', status: state.status });
    if (state.context) listener({ type: 'context', context: state.context });
    void this.ensureLoaded(state);
    void this.observe(state).catch(error => this.reportConnectionError(state, error));
    return () => {
      state.listeners.delete(listener);
      this.releaseIfUnused(state);
    };
  }

  /**
   * The conversation's transcript for the journal: pi's own session file, woken by this process's
   * events, with the blocks it is still streaming. Viewing history never starts a process.
   */
  transcriptSource(session: Session, profile: NativeBackendProfileConfig): PiTranscriptSource {
    const sessionId = session.id;
    return piRuntimeTranscript(this.host, sessionId, profile,
      () => this.conversations.get(sessionId),
      wake => {
        const latest = this.host.getSession(sessionId);
        const state = this.conversation(latest, this.host.getProject(latest.projectId), profile);
        state.wakers.add(wake);
        return () => {
          state.wakers.delete(wake);
          this.releaseIfUnused(state);
        };
      },
    );
  }

  /** Only an explicit start or a dispatch opens a pane. History subscriptions just observe. */
  async open(session: Session, project: Project, profile: NativeBackendProfileConfig): Promise<{ nativeSessionId?: string; terminalId: string; status: NativeStatus }> {
    const state = this.conversation(session, project, profile);
    const proc = await this.ensureProcess(state);
    return { ...(state.nativeSessionId ? { nativeSessionId: state.nativeSessionId } : {}), terminalId: proc.connection.terminalId, status: state.status };
  }

  async send(input: {
    session: Session;
    project: Project;
    profile: NativeBackendProfileConfig;
    commandId: string;
    runId: string;
    input: NativeRunInput;
    config: NativeRunConfig;
    isCancelled(): boolean;
    commitDispatchFence(binding?: NativeDispatchBinding): unknown;
  }): Promise<void> {
    const stopEpoch = this.interruptEpochs.get(input.session.id) ?? 0;
    const stopRequested = () => (this.interruptEpochs.get(input.session.id) ?? 0) !== stopEpoch;
    const state = this.conversation(input.session, input.project, input.profile);
    const prompt = await materializePiInput(this.host, input.input);
    if (input.isCancelled()) return;
    if (stopRequested()) throw new AppError('CLI_BUSY', 'A stop request interrupted sending to Pi.', 409);
    const desired = await piDesiredSelection(state, input.config, this.shutdown.signal);
    const proc = await this.ensureProcess(state, desired);
    if (stopRequested()) throw new AppError('CLI_BUSY', 'A stop request interrupted sending to Pi.', 409);
    const rpc = await this.requireReady(state, proc);
    if (stopRequested()) throw new AppError('CLI_BUSY', 'A stop request interrupted sending to Pi.', 409);
    await this.applySelection(state, rpc, desired);
    const boundary = await rpc.request({ type: 'get_entry_boundary' }, { timeoutMs: REQUEST_TIMEOUT_MS }).catch(error => {
      throw new AppError('CLI_BUSY', `Waiting for the Pi terminal (${errorMessage(error)}).`, 409);
    });
    if (input.isCancelled()) return;
    if (stopRequested()) throw new AppError('CLI_BUSY', 'A stop request interrupted sending to Pi.', 409);
    this.assertWritable(state, proc, rpc);
    const current = this.host.getSession(state.workbenchSessionId);
    if (current.archivedAt || current.terminalHold || current.terminalId !== proc.connection.terminalId
      || current.nativeSessionId !== state.nativeSessionId || !this.matchesLaunch(state, proc)) {
      throw new AppError('NATIVE_LAUNCH_ABORTED', 'The Pi conversation changed before its input was sent.', 409);
    }
    const lastEntryId = str(boundary.lastEntryId) ?? null;
    const leafId = str(boundary.leafId) ?? null;
    const nativeInputBoundary = JSON.stringify({ v: 2, lastEntryId, leafId });
    const dispatchAt = new Date().toISOString();
    const expectedModel = { ...state.reported };
    const { provider, modelId, thinkingLevel } = expectedModel;
    const resolvedConfig: NativeRunConfig = {
      mode: 'agent',
      ...(modelId ? { model: piRuntimeModelValue(state.profile, provider, modelId, thinkingLevel) } : {}),
    };
    input.commitDispatchFence({
      backendId: 'pi',
      ...(state.nativeSessionId ? { nativeSessionId: state.nativeSessionId } : {}),
      terminalId: proc.connection.terminalId,
      terminalEpoch: proc.connection.terminalEpoch,
      baselineSequence: 0,
      renderedText: prompt.text,
      nativeInputBoundary,
      resolvedConfig,
    });
    if (input.isCancelled()) return;

    const delivery: PiDelivery = { commandId: input.commandId, runId: input.runId, at: dispatchAt, lastEntryId };
    state.deliveries.set(delivery.commandId, delivery);
    state.failure = undefined;
    const waitForReceipt = () => {
      delivery.receiptTimer = setTimeout(() => {
        if (!this.hasDelivery(state, delivery) || delivery.entryId) return;
        if (state.terminalAttention || proc.pendingCommandId === delivery.commandId) waitForReceipt();
        else this.unconfirm(state, delivery, 'Pi did not confirm this input.');
      }, PROMPT_ACK_GRACE_MS);
      delivery.receiptTimer.unref();
    };
    waitForReceipt();
    this.emitStatus(state);

    // Pi can ask for input from the same TUI before returning a disposition. Release the session
    // lock as soon as the bridge frame was written. Only a provider receipt owns the next turn.
    let written!: () => void;
    let writeFailed!: (error: unknown) => void;
    const sent = new Promise<void>((resolve, reject) => { written = resolve; writeFailed = reject; });
    let wasWritten = false;
    const response = rpc.request({
      type: 'prompt', commandId: input.commandId, message: prompt.text, expectedModel, expectedLeafId: leafId,
      ...(prompt.images.length ? { images: prompt.images } : {}),
    }, {
      id: `prompt:${input.commandId}`,
      timeoutMs: PROMPT_ACK_GRACE_MS,
      onWritten: () => {
        wasWritten = true;
        if (this.hasDelivery(state, delivery) && !delivery.entryId) {
          proc.pendingCommandId = delivery.commandId;
          this.emitStatus(state);
        }
        written();
      },
    });
    void response.then(async answer => {
      if (!this.hasDelivery(state, delivery)) return;
      if (answer.disposition !== 'started' && answer.disposition !== 'accepted') {
        this.unconfirm(state, delivery, 'Pi did not confirm this input.');
      }
    }).catch(error => {
      writeFailed(error);
      // A lost socket is reconciled from the replacement bridge, without replaying the frame.
      if (!wasWritten) this.unconfirm(state, delivery, errorMessage(error));
      else if (error instanceof PiRpcError && error.refused) {
        this.finishUndelivered(state, delivery, 'failed', error.message);
      }
    });
    await sent;
  }

  requestInterrupt(sessionId: string): void {
    this.interruptEpochs.set(sessionId, (this.interruptEpochs.get(sessionId) ?? 0) + 1);
  }

  configWait(session: Session) {
    const state = this.conversations.get(session.id);
    if (!state || !state.proc || state.proc.exited) return undefined;
    if (state.status.phase === 'starting') return { cause: 'starting', needsTerminal: false };
    if (state.status.phase === 'attention') return { cause: 'interaction', needsTerminal: Boolean(state.status.requiredAction?.target === 'terminal') };
    if (state.status.phase === 'busy' || state.activeTurn) return { cause: 'foreground_busy', needsTerminal: false };
    return undefined;
  }

  canReleaseInput(session: Session, run: Run): boolean {
    const state = this.conversations.get(session.id);
    const proc = state?.proc;
    if (!state || !proc || proc.exited || !proc.ready) return false;
    if (state.status.phase !== 'idle' || state.activeTurn || proc.pendingCommandId) return false;
    return !run.native?.nativeSessionId || state.nativeSessionId === run.native.nativeSessionId;
  }

  async interrupt(session: Session, beforeWrite?: () => void, onAccepted?: (target: { nativeSessionId: string; turnId: string }) => void): Promise<void> {
    const state = this.conversations.get(session.id);
    if (!state) return;
    const proc = state.proc ?? await this.observe(state);
    if (!proc || proc.exited) return;
    const rpc = await state.terminal.connect(proc.connection);
    if (!proc.ready) await this.synchronize(state, proc);
    beforeWrite?.();
    const entryId = state.activeTurn;
    const commandId = entryId ? undefined : proc.pendingCommandId;
    if (beforeWrite && !entryId && !commandId) {
      throw new AppError('NATIVE_INTERRUPT_UNCONFIRMED', 'Pi has not confirmed which turn is running.', 409);
    }
    // The bridge checks the owner again before clearing Pi's native queues and aborting.
    try {
      await rpc.request({
        type: 'abort',
        ...(entryId ? { expectedEntryId: entryId } : {}),
        ...(commandId ? { expectedCommandId: commandId } : {}),
      }, { timeoutMs: REQUEST_TIMEOUT_MS });
      if (entryId && state.nativeSessionId) onAccepted?.({ nativeSessionId: state.nativeSessionId, turnId: entryId });
    } catch (error) {
      beforeWrite?.();
      throw new AppError('NATIVE_INTERRUPT_UNCONFIRMED', `Pi could not confirm the stop (${errorMessage(error)}).`, 503);
    }
  }

  async configure(session: Session, project: Project, profile: NativeBackendProfileConfig, patch: { model?: string; mode?: string; approval?: string }): Promise<void> {
    if (patch.mode !== undefined && patch.mode !== 'agent') throw new AppError('NATIVE_MODE_UNSUPPORTED', 'pi runs in agent mode only.', 400);
    if (patch.approval !== undefined) throw new AppError('NATIVE_APPROVAL_UNSUPPORTED', 'pi has no approval selector.', 400);
    const state = this.conversation(session, project, profile);
    if (patch.model === undefined) return;
    state.desired = await piSelection(state.profile, patch.model);
    const proc = state.proc ?? await this.observe(state);
    if (proc) await this.applyPendingSelection(state, proc);
    else this.releaseIfUnused(state);
  }

  async rename(session: Session): Promise<void> {
    const state = this.conversations.get(session.id);
    const rpc = state?.proc?.connection.rpc;
    if (!rpc || !state?.proc?.ready || !session.title.trim()) return;
    await rpc.request({ type: 'set_session_name', name: session.title }, { timeoutMs: REQUEST_TIMEOUT_MS }).catch(() => undefined);
  }

  respond(): NativeInteractionResult {
    return { status: 'uncertain', message: 'Answer this Pi request in its terminal.' };
  }

  async dispose(sessionId: string): Promise<void> {
    let state = this.conversations.get(sessionId);
    if (!state) {
      // A saved terminal can outlive the service even if nobody has opened the conversation yet.
      let session: Session;
      try { session = this.host.getSession(sessionId); } catch { return; }
      let profile: NativeBackendProfileConfig | undefined;
      try { profile = this.host.getProfile?.(session); } catch { /* The profile may already have been removed. */ }
      state = this.conversation(session, this.host.getProject(session.projectId), profile ?? {
        id: session.backendProfileId ?? 'local', backendId: 'pi', name: 'pi', config: {},
      });
    }
    if (state.proc) state.proc.stopping = true;
    try {
      await state.terminal.stop(state.session, state.project);
    } finally {
      this.detach(state);
      this.conversations.delete(sessionId);
    }
  }

  quiesce(): void {
    this.shutdown.abort(bridgeClosing());
    for (const state of this.conversations.values()) this.detach(state);
  }

  async close(): Promise<void> {
    this.quiesce();
    this.conversations.clear();
    await this.bridge.close();
  }

  private detach(state: PiConversation): void {
    state.disposed = true;
    state.terminal.detach();
    state.listeners.clear();
    state.wakers.clear();
    for (const delivery of state.deliveries.values()) clearTimeout(delivery.receiptTimer);
  }

  private releaseIfUnused(state: PiConversation): void {
    if (this.conversations.get(state.workbenchSessionId) !== state || state.proc || state.starting
      || state.observing || state.listeners.size || state.wakers.size || state.deliveries.size || state.configuring) return;
    this.detach(state);
    this.conversations.delete(state.workbenchSessionId);
  }

  private hasDelivery(state: PiConversation, delivery: PiDelivery): boolean {
    return !state.disposed && state.deliveries.get(delivery.commandId) === delivery;
  }

  private unconfirm(state: PiConversation, delivery: PiDelivery, message: string): void {
    if (!this.hasDelivery(state, delivery) || delivery.entryId) return;
    clearTimeout(delivery.receiptTimer);
    state.deliveries.delete(delivery.commandId);
    if (state.proc?.pendingCommandId === delivery.commandId) state.proc.pendingCommandId = undefined;
    state.failure = message;
    this.emitStatus(state);
  }

  private finishUndelivered(state: PiConversation, delivery: PiDelivery, status: 'failed' | 'cancelled', reason?: string): void {
    if (!this.hasDelivery(state, delivery) || delivery.entryId) return;
    void finishPiDelivery(this.host, state, delivery, status, new Date().toISOString(), reason)
      .then(() => this.emitStatus(state)).catch(error => this.reportConnectionError(state, error));
  }

  private async applySelection(state: PiConversation, rpc: PiRpcTransport, desired: PiDesired): Promise<void> {
    if (sameSelection(state.reported, desired)) return;
    state.configuring = true;
    try {
      await applyPiSelection(state, rpc, desired);
    } finally {
      state.configuring = false;
      this.emitStatus(state);
    }
  }

  private async applyPendingSelection(state: PiConversation, proc: PiProcess): Promise<void> {
    const desired = state.desired;
    const rpc = proc.connection.rpc;
    if (!desired || !rpc || !proc.ready || proc.exited || state.terminalAttention || state.configuring || isPiBusy(state)) return;
    if (!this.matchesLaunch(state, proc)) return;
    await this.applySelection(state, rpc, desired);
    if (state.desired === desired) state.desired = undefined;
  }

  private matchesLaunch(state: PiConversation, proc: PiProcess): boolean {
    try {
      const session = this.host.getSession(state.workbenchSessionId);
      const profile = this.host.getProfile?.(session) ?? state.profile;
      if (profile.id !== state.profile.id || (session.backendProfileId && session.backendProfileId !== profile.id)) return false;
      const expected = piLaunchKey(state, profile);
      return expected === piLaunchKey(state) && (!proc.connection.launchKey || proc.connection.launchKey === expected);
    } catch {
      return false;
    }
  }

  private async ensureProcess(state: PiConversation, selection?: PiDesired): Promise<PiProcess> {
    const signal = this.shutdown.signal;
    signal.throwIfAborted();
    const previous = state.proc ?? await this.observe(state);
    if (previous?.settling) await previous.settling;
    if (previous?.exitTask) await previous.exitTask;
    signal.throwIfAborted();
    if (previous && !previous.exited) {
      const launchKey = previous.connection.launchKey;
      if (!selection || !launchKey || launchKey === piLaunchKey(state)) return previous;
      if (state.terminalAttention) throw new AppError('CLI_INTERACTION_REQUIRED', 'Handle the Pi request in its terminal.', 409);
      if (!previous.ready || isPiBusy(state)) {
        throw new AppError('CLI_BUSY', 'Wait for the Pi terminal to finish its current work before applying its new settings.', 409);
      }
      previous.stopping = true;
      await state.terminal.stop();
    }
    if (state.disposed) throw new AppError('NATIVE_LAUNCH_ABORTED', 'Pi terminal attachment has closed.', 503);
    signal.throwIfAborted();
    state.starting ??= this.launch(state, selection).finally(() => { state.starting = undefined; });
    return await state.starting;
  }

  private async launch(state: PiConversation, selection: PiDesired | undefined): Promise<PiProcess> {
    const signal = this.shutdown.signal;
    const desired = selection ?? await piDesiredSelection(state, { mode: 'agent' }, signal);
    signal.throwIfAborted();
    const connection = await launchPiTerminal(this.host, state, this.stateDir, desired, signal);
    signal.throwIfAborted();
    const proc = this.attach(state, connection);
    this.emitStatus(state);
    return proc;
  }

  private observe(state: PiConversation): Promise<PiProcess | undefined> {
    if (state.proc || state.disposed || !state.session.terminalId) return Promise.resolve(state.proc);
    state.observing ??= state.terminal.observe(state.session, state.project).then(connection => {
      if (!connection || state.disposed) return;
      const proc = this.attach(state, connection);
      this.emitStatus(state);
      return proc;
    }).finally(() => { state.observing = undefined; });
    return state.observing;
  }

  private attach(state: PiConversation, connection: PiTerminalConnection): PiProcess {
    if (state.proc?.connection === connection) return state.proc;
    const proc: PiProcess = {
      connection, ready: false, identityConfirmed: false, stopping: false, exited: false,
      snapshotEvents: { frames: [], bytes: 0 }, adopted: connection.adopted,
    };
    if (!state.disposed) {
      state.proc = proc;
      restorePiDeliveries(this.host, state);
    }
    return proc;
  }

  private async requireReady(state: PiConversation, proc: PiProcess): Promise<PiRpcTransport> {
    this.shutdown.signal.throwIfAborted();
    let rpc: PiRpcTransport;
    try {
      rpc = await state.terminal.connect(proc.connection);
      if (proc.syncing?.rpc === rpc || !proc.ready) await this.synchronize(state, proc);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError('CLI_BUSY', `Waiting for the Pi terminal (${errorMessage(error)}).`, 409);
    }
    this.assertWritable(state, proc, rpc);
    return rpc;
  }

  private assertWritable(state: PiConversation, proc: PiProcess, rpc: PiRpcTransport): void {
    if (state.disposed || state.proc !== proc || proc.stopping || proc.exited || proc.connection.rpc !== rpc || rpc.isClosed) {
      throw new AppError('NATIVE_LAUNCH_ABORTED', 'The Pi terminal disconnected before its input was sent.', 409);
    }
    if (state.terminalAttention) throw new AppError('CLI_INTERACTION_REQUIRED', 'Handle the Pi request in its terminal.', 409);
    if (!proc.ready || state.configuring || isPiBusy(state)) throw new AppError('CLI_BUSY', 'The Pi terminal is not ready for the next input.', 409);
  }

  private synchronize(state: PiConversation, proc: PiProcess): Promise<void> {
    const rpc = proc.connection.rpc;
    if (!rpc) return Promise.resolve();
    if (proc.syncing?.rpc === rpc) return proc.syncing.task;
    proc.snapshotEvents ??= { frames: [], bytes: 0 };
    const task = this.readState(state, proc, rpc).finally(() => {
      if (proc.syncing?.task === task) proc.syncing = undefined;
    });
    proc.syncing = { rpc, task };
    return task;
  }

  private async readState(state: PiConversation, proc: PiProcess, rpc: PiRpcTransport): Promise<void> {
    const current = () => !state.disposed && state.proc === proc && !proc.exited && proc.connection.rpc === rpc;
    const info = await rpc.request({ type: 'get_state' }, { timeoutMs: REQUEST_TIMEOUT_MS }).catch(error => {
      if (current() && !rpc.isClosed) rpc.close();
      throw error;
    });
    if (!current()) return;
    state.connectionFailure = undefined;
    const frames = proc.snapshotEvents?.frames ?? [];
    proc.snapshotEvents = undefined;
    proc.eventSequence = typeof info.eventSequence === 'number' ? info.eventSequence : undefined;
    const replay = () => {
      for (const frame of frames) this.handleEvent(state, proc, frame);
    };
    if (info.ready === false) {
      state.terminalAttention = info.projectTrust === true ? record(info.uiPrompt) ?? { type: 'project_trust' } : undefined;
      replay();
      this.emitStatus(state);
      return;
    }
    this.acceptIdentity(state, info);
    proc.identityConfirmed = true;
    if (typeof info.pid === 'number' && Number.isSafeInteger(info.pid) && info.pid > 0) proc.pid = info.pid;
    const compacting = record(info.compaction);
    const activeEntryId = str(info.activeEntryId);
    state.terminalAttention = record(info.uiPrompt);
    state.nativeActive = info.isStreaming === true && (!compacting || Boolean(activeEntryId));
    proc.pendingCommandId = str(info.pendingSubmission);
    selectPiTurn(state, activeEntryId);
    observePiBranch(state, info.leafId, info.entryCount);
    state.reported = readReported(info);
    if (proc.adopted && this.matchesLaunch(state, proc)) persistPiReportedModel(this.host, state);
    if (!state.compaction && compacting) startPiCompaction(this.host, state, compacting);
    else if (state.compaction && !compacting) endPiCompaction(this.host, state, {});
    if (proc.adopted) adoptPiName(this.host, state, str(info.sessionName));
    const settled = record(info.lastSettled);
    if (settled) void this.queueSettled(state, proc, settled, true).catch(error => this.reportConnectionError(state, error));
    replay();
    await this.recoverReceipts(state, rpc).catch(() => undefined);
    if (!current()) return;
    proc.ready = true;
    if (state.activeTurn) selectPiTurn(state, state.activeTurn);
    // A disconnected socket may have missed multiple turns. The transcript settles earlier
    // entries from their own messages once Pi proves it is doing different work.
    if (state.activeTurn || !state.nativeActive) {
      for (const delivery of state.deliveries.values()) {
        if (delivery.entryId && delivery.entryId !== state.activeTurn
          && !state.settlingTurns.has(delivery.entryId)) state.deliveries.delete(delivery.commandId);
      }
    }
    wake(state);
    proc.adopted = true;
    if (!current()) return;
    await this.applyPendingSelection(state, proc).catch(error => this.reportConnectionError(state, error));
    this.emitStatus(state);
  }

  private async recoverReceipts(state: PiConversation, rpc: PiRpcTransport): Promise<void> {
    const commandIds = [...state.deliveries.values()].filter(delivery => !delivery.entryId).map(delivery => delivery.commandId);
    if (!commandIds.length) return;
    const result = await rpc.request({ type: 'get_receipts', commandIds }, { timeoutMs: REQUEST_TIMEOUT_MS });
    if (state.disposed || state.proc?.connection.rpc !== rpc || !Array.isArray(result.receipts)) return;
    for (const receipt of result.receipts) {
      const frame = record(receipt);
      if (frame) bindPiReceipt(this.host, state, frame);
    }
  }

  private acceptIdentity(state: PiConversation, frame: RecordValue): void {
    const nativeSessionId = str(frame.sessionId);
    if (!nativeSessionId || (state.nativeSessionId && state.nativeSessionId !== nativeSessionId)) {
      throw new AppError('NATIVE_SESSION_SCOPE_MISMATCH', 'Pi opened a different native session than this conversation owns.', 409);
    }
    if (!state.nativeSessionId) {
      state.nativeSessionId = nativeSessionId;
      state.session = this.host.setNativeSessionId(state.workbenchSessionId, nativeSessionId);
      notify(state, { type: 'session', session: state.session });
    }
  }

  private reportConnectionError(state: PiConversation, error: unknown): void {
    if (state.disposed) return;
    state.connectionFailure = errorMessage(error);
    this.emitStatus(state);
  }

  private handleExit(state: PiConversation, proc: PiProcess, reason: string): Promise<void> {
    return proc.exitTask ??= (async () => {
      proc.exited = true;
      if (state.proc !== proc || state.disposed) return;
      await proc.settling;
      if (state.disposed) return;
      const activeTurn = state.activeTurn;
      state.nativeActive = false;
      selectPiTurn(state, undefined);
      const transcript = await this.transcript(state).catch(() => undefined);
      if (transcript) reconcilePiSession(this.host, state, { entries: transcript.entries });
      await this.host.transcript?.drain(state.workbenchSessionId).catch(() => undefined);
      const at = new Date().toISOString();
      const error = `Pi exited during this turn (${reason}).`;
      const ended = new Set<string>();
      const outcomeOf = (turnId: string) => piTurnOutcome(transcript?.chain ?? [], turnId, false)
        ?? { status: 'interrupted' as const, at, error };
      for (const delivery of state.deliveries.values()) {
        clearTimeout(delivery.receiptTimer);
        if (!delivery.recovered && delivery.entryId) {
          ended.add(delivery.entryId);
          const outcome = outcomeOf(delivery.entryId);
          await finishPiDelivery(this.host, state, delivery, outcome.status, outcome.at, outcome.error);
        }
      }
      if (activeTurn && !ended.has(activeTurn)) {
        const outcome = outcomeOf(activeTurn);
        await this.host.transcript?.endTurn(state.workbenchSessionId, activeTurn, outcome.status, outcome.at, outcome.error).catch(() => undefined);
      }
      if (!proc.stopping && [...state.deliveries.values()].some(delivery => !delivery.recovered)) state.failure = `Pi exited (${reason}) before confirming its input.`;
      state.proc = undefined;
      state.connectionFailure = undefined;
      state.terminalAttention = undefined;
      state.drafts.clear();
      state.metering.clearOpen();
      state.deliveries.clear();
      if (state.compaction) endPiCompaction(this.host, state, { errorMessage: error });
      this.emitStatus(state);
      if (!proc.stopping) this.releaseIfUnused(state);
    })().catch(error => {
      state.proc = undefined;
      this.reportConnectionError(state, error);
    });
  }

  private emitStatus(state: PiConversation): void {
    if (state.disposed) return;
    try { state.session = this.host.getSession(state.workbenchSessionId); } catch { /* deleted; keep the last record */ }
    state.status = piStatus(state);
    notify(state, { type: 'status', status: state.status });
  }

  private async ensureLoaded(state: PiConversation): Promise<void> {
    if (state.loaded || state.proc || !state.nativeSessionId) return;
    state.loaded = true;
    try { await this.loadTranscript(state); } catch { state.loaded = false; }
  }

  private async transcript(state: PiConversation): Promise<PiTranscript | undefined> {
    if (!state.nativeSessionId) return undefined;
    const path = await findPiTranscript(state.nativeSessionId, state.project.cwd, str(state.profile.config.configDir));
    return path ? await readPiTranscript(path, state.nativeSessionId) : undefined;
  }

  private async loadTranscript(state: PiConversation): Promise<void> {
    const transcript = await this.transcript(state);
    if (!transcript) return;
    restorePiDeliveries(this.host, state);
    reconcilePiSession(this.host, state, { entries: transcript.entries });
    if (transcript.title) patchPiSession(this.host, state, providerTitlePatch(this.host.getSession(state.workbenchSessionId), transcript.title));
  }

  private handleEvent(state: PiConversation, proc: PiProcess, frame: RecordValue): void {
    if (state.disposed || state.proc !== proc || proc.exited) return;
    if (bufferPiSnapshotEvent(proc, frame)) return;
    const type = str(frame.type);
    if (typeof frame.eventSequence === 'number') {
      if (proc.eventSequence !== undefined && frame.eventSequence <= proc.eventSequence) return;
      proc.eventSequence = frame.eventSequence;
    }
    if (!proc.identityConfirmed && type !== 'session_start' && type !== 'project_trust' && type !== 'ui_prompt_end') return;
    switch (type) {
      case 'session_start':
        try { this.acceptIdentity(state, frame); }
        catch (error) { this.reportConnectionError(state, error); return; }
        proc.identityConfirmed = true;
        state.terminalAttention = undefined;
        // A get_state in flight can still report the startup trust screen.
        void this.synchronize(state, proc).then(() => {
          if (!proc.ready) return this.synchronize(state, proc);
        }).catch(error => this.reportConnectionError(state, error));
        this.emitStatus(state);
        return;
      case 'session_shutdown':
        proc.ready = false;
        this.emitStatus(state);
        return;
    }
    handlePiEvent(this.host, state, proc, frame, {
      onStatus: () => this.emitStatus(state),
      onSettled: () => { void this.queueSettled(state, proc, frame).catch(error => this.reportConnectionError(state, error)); },
      onUnconfirmed: (delivery, reason, outcome) => {
        if (outcome) this.finishUndelivered(state, delivery, outcome, reason);
        else this.unconfirm(state, delivery, reason ?? 'Pi did not confirm this input.');
      },
      onInteractionEnd: () => { void this.applyPendingSelection(state, proc).catch(error => this.reportConnectionError(state, error)); },
      canPersistModel: () => this.matchesLaunch(state, proc),
    });
  }

  private queueSettled(state: PiConversation, proc: PiProcess, frame: RecordValue, recovered = false): Promise<void> {
    const turnId = str(frame.entryId) ?? (recovered ? undefined : state.activeTurn);
    if (recovered && (!turnId || proc.lastSettlement === turnId)) return Promise.resolve();
    if (turnId) proc.lastSettlement = turnId;
    if (turnId) state.settlingTurns.add(turnId);
    const draftKeys = [...state.drafts.entries()]
      .filter(([, draft]) => !recovered || draft.turnId === turnId)
      .map(([key]) => key);
    const assistant = record(frame.assistant) ?? (recovered ? undefined : proc.lastAssistant);
    const status = frame.aborted === true || assistant?.stopReason === 'aborted' ? 'cancelled'
      : assistant?.stopReason === 'error' ? 'failed' : 'completed';
    const error = status === 'failed' ? str(assistant?.errorMessage) ?? 'Pi ended this turn without completing it.' : undefined;
    const at = new Date().toISOString();
    if (!recovered) {
      selectPiTurn(state, undefined);
      state.nativeActive = false;
      state.metering.clearOpen();
    }

    // Capture whose turn ended before the next agent_start reaches us. Journal drainage can
    // overlap a terminal-initiated successor, so none of this path resets that successor's state.
    const next = (proc.settling ?? Promise.resolve()).catch(() => undefined).then(async () => {
      if (state.disposed || state.proc !== proc) return;
      const rpc = proc.connection.rpc;
      if (rpc) await this.recoverReceipts(state, rpc).catch(() => undefined);
      const transcript = await this.transcript(state).catch(() => undefined);
      if (state.disposed) return;
      if (transcript) reconcilePiSession(this.host, state, { entries: transcript.entries });
      await this.host.transcript?.drain(state.workbenchSessionId).catch(() => undefined);
      if (state.disposed) return;
      if (turnId) {
        const delivery = [...state.deliveries.values()].find(item => item.entryId === turnId);
        if (delivery) await finishPiDelivery(this.host, state, delivery, status, at, error);
        else await this.host.transcript?.endTurn(state.workbenchSessionId, turnId, status, at, error).catch(() => undefined);
      }
      for (const key of draftKeys) state.drafts.delete(key);
    }).finally(() => {
      if (turnId) state.settlingTurns.delete(turnId);
      if (proc.settling !== next) return;
      proc.settling = undefined;
      this.emitStatus(state);
      void refreshPiContext(state, proc).catch(() => undefined);
      void this.applyPendingSelection(state, proc).catch(error => this.reportConnectionError(state, error));
      wake(state);
    });
    proc.settling = next;
    this.emitStatus(state);
    return next;
  }

  activePids(): Set<number> {
    const pids = new Set<number>();
    for (const { proc } of this.conversations.values()) {
      if (proc?.pid && !proc.exited) pids.add(proc.pid);
    }
    return pids;
  }

  wakeSession(sessionId: string): void {
    const state = this.conversations.get(sessionId);
    if (state) wake(state);
  }

  async listModels(session: Session, _project: Project, profile: NativeBackendProfileConfig): Promise<ModelInfo[]> {
    const state = this.conversations.get(session.id);
    const proc = state?.proc;
    const rpc = proc?.connection.rpc;
    if (state && rpc && proc?.ready && this.matchesLaunch(state, proc)
      && piLaunchKey(state, profile) === piLaunchKey(state)) {
      try {
        const answer = await rpc.request({ type: 'get_available_models' }, { timeoutMs: REQUEST_TIMEOUT_MS });
        const infos = piModelInfos(Array.isArray(answer.models) ? answer.models : [], (await readPiSettings(profile)).defaultThinkingLevel);
        if (infos.length) {
          await listPiModels(profile, infos);
          return infos;
        }
      } catch { /* fall back to the files pi would read anyway */ }
    }
    return await listPiModels(profile);
  }
}

export function getPiRuntime(host: NativeBackendHost, stateDir?: string): PiRuntime {
  let runtime = runtimes.get(host);
  if (!runtime) {
    if (closingHosts.has(host)) throw bridgeClosing();
    runtime = new PiRuntime(host, stateDir);
    runtimes.set(host, runtime);
  }
  return runtime;
}

export function quiescePiRuntime(host: NativeBackendHost): void {
  closingHosts.add(host);
  runtimes.get(host)?.quiesce();
}

export async function closePiRuntime(host: NativeBackendHost): Promise<void> {
  const runtime = runtimes.get(host);
  runtimes.delete(host);
  await runtime?.close();
}
