import type { AgentControlMessage, AgentDispatchBinding, AgentHost, AgentProfile, AgentProjectView, AgentRunRef, AgentSessionView } from '@riffet/plugin-api/experimental/agent';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import type { NativeContext, NativeInteraction, NativeInteractionResponse, NativeInteractionResult, NativeRunConfig, NativeRunInput, NativeStatus } from '@contracts';
import {
  ActivityLedger, AppError, childHasExited, firstHumanMessage, firstMessageTitlePatch, providerTitlePatch,
  redactProviderError, stopProcessGroup, waitForExit, withActivity,
} from '@riffet/plugin-api/kit';
import { droidUserEventId, projectDroidMessage, projectDroidTurnEnd, type DroidAttachmentInfo } from './events.js';
import { findDroidTranscript, readDroidSessionSettings, readDroidTranscript, type DroidTranscript } from './history.js';
import { DROID_RPC_ERRORS, DroidRpcClient, DroidRpcError } from './rpc.js';
import { DroidTranscriptSource } from './transcript.js';
import { listDroidModels } from './runtime-discovery.js';
import {
  finishDroidSubagent, handleDroidNotification, handleDroidRequest, keepDroidEvents, keepLateDroidCommand,
  refreshDroidContext, type DroidEventHost,
} from './runtime-events.js';
import {
  askUserQuestions, BUSY_STATES, cancelResult, confirmDroidSettings, desiredSettings, droidAutonomy, droidModelValue,
  droidSettingsOverlay, droidTurns, dropPending, errorMessage, IDLE_STOP_MS, IMAGE_MEDIA_TYPES, MAX_INLINE_IMAGE_BYTES,
  notify, questionAnswer, questionInteraction, readSettings, RECENT_MESSAGES, settingsChange, spawnDroid,
  START_TIMEOUT_MS, STDERR_TAIL, str, type DroidConversation, type DroidProcess, type DroidSettings,
} from './runtime-shared.js';

export { DROID_AUTONOMY_LEVELS, DROID_MODES, droidAutonomy, droidMode, droidModelValue, droidSettingsOverlay } from './runtime-shared.js';
export { probeDroidCli, listDroidModels, listDroidSlashItems, droidSlashItems, droidModelInfos } from './runtime-discovery.js';

/** Owns one `droid exec` process per open conversation and routes its stream to the workbench. */
export class DroidRuntime {
  private readonly conversations = new Map<string, DroidConversation>();
  private closed = false;
  private readonly interruptEpochs = new Map<string, number>();

  constructor(private readonly host: AgentHost) {}

  private eventHost(): DroidEventHost {
    return {
      host: this.host,
      emitStatus: state => this.emitStatus(state),
      stop: (state, proc) => this.stop(state, proc),
      scheduleIdleStop: state => this.scheduleIdleStop(state),
      applySettings: (state, proc, change, desired) => this.applySettings(state, proc, change, desired),
      contextBudgetChanged: (proc, desired) => this.contextBudgetChanged(proc, desired),
      hasActiveWork: state => this.hasActiveWork(state),
      endUnechoed: (state, commands, reason) => this.endUnechoed(state, commands, reason),
    };
  }

  conversation(session: AgentSessionView, project: AgentProjectView, profile: AgentProfile): DroidConversation {
    if (this.closed) throw new AppError('NATIVE_BACKEND_UNAVAILABLE', 'The Droid backend is closing', 503);
    const existing = this.conversations.get(session.id);
    if (existing) {
      if (existing.nativeSessionId && session.nativeSessionId && existing.nativeSessionId !== session.nativeSessionId) {
        throw new AppError('NATIVE_SESSION_SCOPE_MISMATCH', 'This Droid conversation is bound to a different Droid session', 409);
      }
      existing.session = session;
      existing.project = project;
      existing.profile = profile;
      existing.nativeSessionId ??= session.nativeSessionId;
      return existing;
    }
    const state: DroidConversation = {
      workbenchSessionId: session.id,
      session,
      project,
      profile,
      ...(session.nativeSessionId ? { nativeSessionId: session.nativeSessionId } : {}),
      listeners: new Set(),
      wakers: new Set(),
      events: new Map(),
      working: 'idle',
      turnActive: false,
      status: { phase: 'idle' },
      drafts: new Map(),
      subagents: new Map(),
      loaded: false,
      commands: new Map(),
      lateCommands: new Map(),
      turns: new Map(),
      pending: [],
      configuring: 0,
      disposed: false,
      metrics: new Map(),
      steps: new Map(),
      activities: new ActivityLedger(() => this.emitStatus(state)),
      compactions: 0,
    };
    state.status = this.statusOf(state);
    this.conversations.set(session.id, state);
    return state;
  }

  status(session: AgentSessionView): NativeStatus {
    return this.conversations.get(session.id)?.status ?? { phase: 'idle' };
  }

  interaction(session: AgentSessionView): NativeInteraction | undefined {
    return this.conversations.get(session.id)?.pending[0]?.interaction;
  }

  context(session: AgentSessionView): NativeContext | undefined {
    return this.conversations.get(session.id)?.context;
  }

  isRunning(sessionId: string): boolean {
    const proc = this.conversations.get(sessionId)?.proc;
    return Boolean(proc && !proc.exited);
  }

  subscribe(session: AgentSessionView, project: AgentProjectView, profile: AgentProfile, listener: (message: AgentControlMessage) => void): () => void {
    const state = this.conversation(session, project, profile);
    state.listeners.add(listener);
    listener({ type: 'context', ...(state.context ? { context: state.context } : {}) });
    void this.ensureLoaded(state);
    return () => { state.listeners.delete(listener); };
  }

  /**
   * The conversation's transcript for the session journal (sync v3): Droid's session file, woken by this
   * process's notifications, with the text it is streaming and the subagents it has running.
   */
  transcriptSource(session: AgentSessionView, project: AgentProjectView, profile: AgentProfile): DroidTranscriptSource {
    const sessionId = session.id;
    const current = () => this.host.view.session(sessionId);
    return new DroidTranscriptSource({
      sessionId,
      nativeSessionId: () => current()?.nativeSessionId,
      locate: async nativeSessionId => {
        const latest = current();
        if (!latest) return undefined;
        const cwd = this.host.view.project(latest.projectId)?.cwd ?? project.cwd;
        return await findDroidTranscript(nativeSessionId, cwd);
      },
      live: {
        watch: wake => {
          const latest = current() ?? session;
          const state = this.conversation(latest, this.host.view.project(latest.projectId) ?? project, profile);
          state.wakers.add(wake);
          return () => { state.wakers.delete(wake); };
        },
        streaming: () => [...this.conversations.get(sessionId)?.drafts.values() ?? []],
        running: () => [...this.conversations.get(sessionId)?.subagents.values() ?? []]
          .filter(item => item.running).map(item => ({ toolCallId: item.toolCallId, childId: item.childId, ...(item.subagentType ? { subagentType: item.subagentType } : {}) })),
        command: messageId => {
          const known = this.conversations.get(sessionId)?.turns.get(messageId);
          if (known) return known;
          // After a restart only the run the dispatcher bound to the echoed prompt knows it.
          const runId = this.host.view.runIdOfMessage?.(sessionId, droidUserEventId(messageId));
          return runId ? { runId } : undefined;
        },
      },
    });
  }

  /**
   * Binds the conversation without starting Droid: its transcript reads from disk, and the process
   * (which also creates the Droid session of a new conversation) starts with the first send.
   */
  open(session: AgentSessionView, project: AgentProjectView, profile: AgentProfile): { nativeSessionId?: string; status: NativeStatus } {
    const state = this.conversation(session, project, profile);
    return { ...(state.nativeSessionId ? { nativeSessionId: state.nativeSessionId } : {}), status: state.status };
  }

  async send(input: {
    session: AgentSessionView;
    project: AgentProjectView;
    profile: AgentProfile;
    commandId: string;
    runId: string;
    input: NativeRunInput;
    config: NativeRunConfig;
    isCancelled(): Promise<boolean>;
    commitDispatchFence(binding: AgentDispatchBinding): Promise<void>;
  }): Promise<void> {
    const stopEpoch = this.interruptEpochs.get(input.session.id) ?? 0;
    const stopRequested = () => (this.interruptEpochs.get(input.session.id) ?? 0) !== stopEpoch;
    const state = this.conversation(input.session, input.project, input.profile);
    const prompt = await this.materialize(input.input);
    if (await input.isCancelled()) return;
    if (stopRequested()) throw new AppError('CLI_BUSY', 'A stop request interrupted sending to Droid.', 409);
    const desired = desiredSettings(input.profile, input.config);
    const proc = await this.ensureProcess(state, desired);
    if (stopRequested()) throw new AppError('CLI_BUSY', 'A stop request interrupted sending to Droid.', 409);
    if (proc.stopping || proc.exited || proc.modelMismatch) throw new AppError('NATIVE_SETTINGS_UNCONFIRMED', state.failure ?? 'Droid stopped before confirming this send. No prompt was sent.', 503);
    const change = settingsChange(state.reported, desired);
    if (change) await this.applySettings(state, proc, change, desired);
    confirmDroidSettings(state.reported, desired);
    if (proc.stopping || proc.exited || proc.modelMismatch) throw new AppError('NATIVE_SETTINGS_UNCONFIRMED', state.failure ?? 'Droid stopped before dispatch. No prompt was sent.', 503);
    // This send has adopted the latest persisted selection, replacing any older deferred change.
    state.deferred = undefined;
    if (await input.isCancelled()) return;
    if (stopRequested()) throw new AppError('CLI_BUSY', 'A stop request interrupted sending to Droid.', 409);
    const modelId = desired.modelId ?? state.reported?.modelId;
    const resolvedConfig: NativeRunConfig = {
      ...(modelId ? { model: droidModelValue(modelId, desired.reasoningEffort ?? state.reported?.reasoningEffort, desired.compactionTokenLimit) } : {}),
      mode: desired.interactionMode === 'spec' ? 'spec' : 'agent',
      approval: desired.autonomyLevel,
    };
    if (state.disposed) throw new AppError('NATIVE_BACKEND_UNAVAILABLE', 'The Droid runtime is closing', 503);
    await input.commitDispatchFence({
      ...(state.nativeSessionId ? { nativeSessionId: state.nativeSessionId } : {}),
      renderedText: prompt.text,
      resolvedConfig,
    });
    if (state.disposed || proc.exited || proc.stopping) {
      throw new AppError('NATIVE_START_FAILED', 'Droid stopped before the prompt could be written.', 503);
    }
    // Droid echoes this id on the user message it creates, which is how the turn finds its command.
    const rpcId = `add:${input.commandId}`;
    state.commands.set(rpcId, { commandId: input.commandId, runId: input.runId, ...(prompt.attachments.length ? { attachments: prompt.attachments } : {}) });
    // Busy before the request: a turn Droid ends at once can report that before this send returns.
    state.turnActive = true;
    state.failure = undefined;
    this.emitStatus(state);
    try {
      await proc.rpc.request('droid.add_user_message', {
        text: prompt.text,
        ...(prompt.images.length ? { images: prompt.images } : {}),
      }, { id: rpcId, timeoutMs: 30_000 });
    } catch (error) {
      const late = state.commands.get(rpcId);
      state.commands.delete(rpcId);
      if (late) keepLateDroidCommand(state, rpcId, late);
      if (!state.activeTurn) {
        state.turnActive = state.commands.size > 0;
        this.emitStatus(state);
      }
      throw new Error(`Droid did not acknowledge this send; its outcome may be uncertain (${errorMessage(error)})`);
    }
  }

  requestInterrupt(sessionId: string): void {
    this.interruptEpochs.set(sessionId, (this.interruptEpochs.get(sessionId) ?? 0) + 1);
  }

  configWait(session: AgentSessionView) {
    const state = this.conversations.get(session.id);
    if (!state || !state.proc || state.proc.exited) return undefined;
    if (state.pending.length) return { cause: 'interaction', needsTerminal: false };
    if (state.turnActive || BUSY_STATES.has(state.working)) return { cause: 'foreground_busy', needsTerminal: false };
    if (this.hasActiveWork(state)) return { cause: 'live_background_work', needsTerminal: false };
    return state.deferred ? { cause: 'foreground_busy', needsTerminal: false } : undefined;
  }

  canReleaseInput(session: AgentSessionView, run: AgentRunRef): boolean {
    const state = this.conversations.get(session.id);
    const proc = state?.proc;
    if (!state || !proc || proc.exited || proc.stopping) return false;
    if (state.status.phase !== 'idle' || state.turnActive || state.activeTurn || state.commands.size > 0 || state.pending.length > 0) return false;
    return !run.nativeSessionId || state.nativeSessionId === run.nativeSessionId;
  }

  async interrupt(session: AgentSessionView, beforeWrite: () => Promise<void>, onAccepted?: (target: { nativeSessionId: string; turnId: string }) => void): Promise<void> {
    const state = this.conversations.get(session.id);
    const proc = state?.proc;
    if (!state || !proc || proc.exited) return;
    const turnId = state.activeTurn;
    await beforeWrite();
    if (state.proc !== proc || proc.exited || state.activeTurn !== turnId) return;
    for (const pending of state.pending.splice(0)) pending.resolve(cancelResult(pending));
    try {
      await proc.rpc.request('droid.interrupt_session', {}, { timeoutMs: 10_000 });
      if (turnId && state.nativeSessionId) onAccepted?.({ nativeSessionId: state.nativeSessionId, turnId });
    } catch (error) {
      throw new AppError('NATIVE_INTERRUPT_UNCONFIRMED', `Droid did not confirm that the turn stopped (${errorMessage(error)}).`, 503);
    }
    this.emitStatus(state);
  }

  /**
   * Switches model, effort, mode or autonomy. A running process takes it at once, or at the end of
   * the turn in flight; a stopped one takes it when it next starts, from the session record.
   */
  async configure(session: AgentSessionView, project: AgentProjectView, profile: AgentProfile, patch: { model?: string; mode?: string; approval?: string }): Promise<void> {
    const state = this.conversation(session, project, profile);
    const desired = desiredSettings(profile, {
      model: patch.model ?? session.model,
      mode: patch.mode ?? session.mode,
      approval: patch.approval ?? session.approval,
    });
    await this.validateContextBudget(profile, desired);
    const proc = state.proc;
    if (!proc || proc.exited) { state.deferred = undefined; return; }
    // Supersede any older deferred choice, including a turn-end application waiting for the lock.
    state.deferred = desired;
    if (state.turnActive || BUSY_STATES.has(state.working) || state.pending.length) {
      return;
    }
    if (this.contextBudgetChanged(proc, desired)) {
      if (this.hasActiveWork(state)) {
        return;
      }
      await this.stop(state, proc);
      if (state.deferred === desired) state.deferred = undefined;
      return;
    }
    const change = settingsChange(state.reported, desired);
    if (change) await this.applySettings(state, proc, change, desired);
    if (state.deferred === desired) state.deferred = undefined;
  }

  async rename(session: AgentSessionView): Promise<void> {
    const proc = this.conversations.get(session.id)?.proc;
    if (!proc || proc.exited || !session.title.trim()) return;
    await proc.rpc.request('droid.rename_session', { title: session.title }, { timeoutMs: 10_000 }).catch(() => undefined);
  }

  async respond(session: AgentSessionView, response: NativeInteractionResponse): Promise<NativeInteractionResult> {
    if (typeof response.requestId !== 'string' || !response.requestId || response.requestId.length > 200 || /[\0\r\n]/.test(response.requestId)) {
      throw new AppError('INVALID_INTERACTION_REQUEST_ID', 'Interaction request id is invalid');
    }
    const fingerprint = createHash('sha256').update(JSON.stringify({
      interactionId: response.interactionId,
      revision: response.revision,
      action: response.action,
      selectedIds: response.selectedIds ?? [],
      otherText: response.otherText ?? '',
    })).digest('hex');
    const previous = await this.host.interactionReceipts.get(session.id, response.requestId);
    if (previous) {
      if (previous.fingerprint !== fingerprint || previous.interactionId !== response.interactionId || previous.revision !== response.revision) {
        throw new AppError('NATIVE_INTERACTION_REQUEST_CONFLICT', 'This interaction retry id was already used for a different answer', 409);
      }
      return previous.result;
    }
    const state = this.conversations.get(session.id);
    const pending = state?.pending[0];
    const current = pending?.interaction;
    if (!state || !pending || !current || current.id !== response.interactionId || current.revision !== response.revision) {
      return { status: 'uncertain', ...(current ? { interaction: current } : {}), message: 'This Droid request is no longer active.' };
    }
    if (!current.actions.some(action => action.id === response.action)) {
      return { status: 'uncertain', interaction: current, message: 'The selected action is not available for this request.' };
    }
    const save = async (result: NativeInteractionResult) => {
      await this.host.interactionReceipts.save(session.id, response.requestId, { fingerprint, interactionId: response.interactionId, revision: response.revision, result, createdAt: new Date().toISOString() });
      return result;
    };
    let answer: unknown;
    if (pending.method === 'droid.ask_user') {
      const questions = askUserQuestions(pending.params);
      if (response.action === 'cancel') {
        answer = { cancelled: true, answers: [] };
      } else {
        const question = questions[pending.questionIndex]!;
        pending.answers.push({ index: question.index, question: question.question, answer: questionAnswer(question, response) });
        if (pending.questionIndex + 1 < questions.length) {
          pending.questionIndex += 1;
          pending.interaction = questionInteraction(current.id, pending.rpcId, questions, pending.questionIndex);
          const advanced = await save({ status: 'advanced', interaction: pending.interaction });
          this.emitStatus(state);
          return advanced;
        }
        answer = { cancelled: false, answers: pending.answers };
      }
    } else if (current.kind === 'plan') {
      answer = { selectedOption: response.action === 'submit' ? (response.selectedIds?.[0] ?? current.options[0]?.id ?? 'proceed_once') : 'cancel' };
    } else {
      answer = { selectedOption: response.action };
    }
    state.pending.shift();
    const next = state.pending[0];
    const result = await save(next ? { status: 'advanced', interaction: next.interaction } : { status: 'completed' });
    pending.resolve(answer);
    this.emitStatus(state);
    return result;
  }

  async dispose(sessionId: string, forced = false): Promise<void> {
    const state = this.conversations.get(sessionId);
    if (!state) return;
    this.conversations.delete(sessionId);
    this.interruptEpochs.delete(sessionId);
    state.disposed = true;
    if (state.idleTimer) clearTimeout(state.idleTimer);
    if (state.backgroundWatch) clearInterval(state.backgroundWatch);
    if (state.subagentTimer) clearInterval(state.subagentTimer);
    state.subagentTimer = undefined;
    state.listeners.clear();
    state.wakers.clear();
    if (state.proc) await this.stop(state, state.proc, forced);
    await state.starting?.catch(() => undefined);
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.allSettled([...this.conversations.keys()].map(id => this.dispose(id)));
  }

  private async transcript(state: DroidConversation): Promise<DroidTranscript | undefined> {
    if (!state.nativeSessionId) return undefined;
    const path = await findDroidTranscript(state.nativeSessionId, state.project.cwd);
    return path ? await readDroidTranscript(path, state.nativeSessionId) : undefined;
  }

  /** Reads Droid's session file once, unless a live process already keeps the conversation current. */
  private async ensureLoaded(state: DroidConversation): Promise<void> {
    if (state.loaded || state.proc || !state.nativeSessionId) return;
    state.loaded = true;
    try { await this.loadTranscript(state); } catch { state.loaded = false; }
  }

  /** What the session file says of the conversation: where its numbering stands, its subagents, its title and its settings. */
  private async loadTranscript(state: DroidConversation): Promise<void> {
    const transcript = await this.transcript(state);
    if (state.disposed) return;
    if (!transcript) {
      state.loaded = Boolean(state.proc);
      return;
    }
    const events = transcript.chain.slice(-RECENT_MESSAGES).flatMap(message => projectDroidMessage(message, { sessionId: state.workbenchSessionId }));
    keepDroidEvents(state, events, this.eventHost());
    state.lastSeq = transcript.lastSeq;
    state.loaded = true;
    state.session = this.host.view.session(state.workbenchSessionId) ?? state.session;
    const first = firstHumanMessage(events);
    if (first && !state.firstMessage) state.firstMessage = first;
    if (first) await this.patchSession(state, firstMessageTitlePatch(state.session, first));
    if (transcript.title) await this.patchSession(state, providerTitlePatch(this.host.view.session(state.workbenchSessionId) ?? state.session, transcript.title));
    await this.adoptStoredSettings(state, transcript.path);
  }

  /** A session imported from Droid takes the settings Droid last used for whatever the record leaves open. */
  private async adoptStoredSettings(state: DroidConversation, path: string): Promise<void> {
    const initial = this.host.view.session(state.workbenchSessionId);
    if (!initial || state.disposed) return;
    if (initial.model && initial.approval) return;
    const stored = await readDroidSessionSettings(path);
    if (!stored) return;
    // Import can overlap a picker change while the sidecar is being read. Only fill fields that
    // are still unspecified now, rather than replacing the user's newer selection.
    const session = this.host.view.session(state.workbenchSessionId);
    if (!session || state.disposed) return;
    const patch: Partial<AgentSessionView> = {
      ...(!session.model && stored.model ? { model: droidModelValue(stored.model, stored.reasoningEffort) } : {}),
      ...(!session.approval && stored.autonomyLevel ? { approval: droidAutonomy(stored.autonomyLevel) } : {}),
    };
    if (Object.keys(patch).length) await this.patchSession(state, patch);
  }

  private async patchSession(state: DroidConversation, patch: Partial<AgentSessionView> | undefined): Promise<void> {
    if (state.disposed || !patch || !Object.keys(patch).length) return;
    await this.host.updateSession(state.workbenchSessionId, patch);
    notify(state, { type: 'session' });
  }

  private async materialize(input: NativeRunInput): Promise<{ text: string; images: Array<{ type: 'base64'; data: string; mediaType: string }>; attachments: DroidAttachmentInfo[] }> {
    const extras = input.context.map(item => `@${item.path}${item.line ? `:${item.line}` : ''}`);
    const images: Array<{ type: 'base64'; data: string; mediaType: string }> = [];
    const attachments: DroidAttachmentInfo[] = [];
    for (const id of input.attachmentIds) {
      const { attachment, data } = await this.host.readAttachment(id);
      attachments.push({
        id: attachment.id, name: attachment.name, mimeType: attachment.mimeType,
        ...(attachment.width !== undefined ? { width: attachment.width } : {}),
        ...(attachment.height !== undefined ? { height: attachment.height } : {}),
      });
      if (IMAGE_MEDIA_TYPES.has(attachment.mimeType.toLowerCase()) && data.length <= MAX_INLINE_IMAGE_BYTES) {
        images.push({ type: 'base64', data: Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64'), mediaType: attachment.mimeType.toLowerCase() });
        continue;
      }
      const directory = join(tmpdir(), 'riffet-attachments', attachment.id);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const target = join(directory, basename(attachment.name) || 'attachment');
      await writeFile(target, data, { mode: 0o600 });
      extras.push(target);
    }
    return { text: [input.text, ...(extras.length ? ['', ...extras] : [])].join('\n'), images, attachments };
  }

  private async ensureProcess(state: DroidConversation, desired?: DroidSettings): Promise<DroidProcess> {
    if (state.disposed) throw new AppError('NATIVE_BACKEND_UNAVAILABLE', 'The Droid runtime is closing', 503);
    const previous = state.proc;
    if (previous?.stopTask) await previous.stopTask;
    if (state.proc && !state.proc.exited && desired && this.contextBudgetChanged(state.proc, desired)) {
      if (this.hasActiveWork(state)) {
        throw new AppError('CLI_BUSY', 'The new Droid context budget takes effect after the current turn and background work finish.', 409);
      }
      await this.stop(state, state.proc);
    }
    if (state.proc && !state.proc.exited) return state.proc;
    if (!state.starting) {
      state.startupError = undefined;
      state.starting = this.launch(state, desired ?? desiredSettings(state.profile, state.session))
        .catch(error => {
          state.startupError = error instanceof Error ? error : new Error(errorMessage(error));
          throw error;
        })
        .finally(() => {
          state.starting = undefined;
          this.emitStatus(state);
        });
      this.emitStatus(state);
    }
    return await state.starting;
  }

  private async launch(state: DroidConversation, desired: DroidSettings): Promise<DroidProcess> {
    await this.validateContextBudget(state.profile, desired);
    if (state.nativeSessionId) await this.loadTranscript(state);
    const cwd = resolve(state.project.cwd);
    let settingsDirectory: string | undefined;
    let settingsFile: string | undefined;
    const overlay = droidSettingsOverlay(desired, await this.host.riffetMcp(state.workbenchSessionId));
    if (overlay) {
      settingsDirectory = await mkdtemp(join(tmpdir(), 'riffet-droid-settings-'));
      settingsFile = join(settingsDirectory, 'settings.json');
      try {
        await writeFile(settingsFile, JSON.stringify(overlay), { mode: 0o600 });
      } catch (error) {
        await rm(settingsDirectory, { recursive: true, force: true });
        throw error;
      }
    }
    if (state.disposed) {
      if (settingsDirectory) await rm(settingsDirectory, { recursive: true, force: true });
      throw new AppError('NATIVE_BACKEND_UNAVAILABLE', 'The Droid runtime is closing', 503);
    }
    const child = spawnDroid(state.profile, cwd, settingsFile, process.platform !== 'win32');
    const eventHost = this.eventHost();
    const proc: DroidProcess = {
      child,
      stderr: '',
      stopping: false,
      exited: false,
      contextRefreshSequence: 0,
      settingsRequests: new Map(),
      ...(desired.modelId ? { pinnedModelId: desired.modelId } : {}),
      ...(desired.compactionTokenLimit !== undefined ? { compactionTokenLimit: desired.compactionTokenLimit, compactionModelId: desired.modelId } : {}),
      ...(settingsDirectory ? { settingsDirectory } : {}),
      rpc: new DroidRpcClient(child.stdin!, child.stdout!, {
        onNotification: notification => handleDroidNotification(eventHost, state, proc, notification),
        onRequest: async (method, params, id) => await handleDroidRequest(eventHost, state, proc, method, params, id),
        // A transport that closed under a live child (a bad frame, a broken stdin) cannot be reused.
        onClose: () => { if (!proc.exited) proc.child.kill('SIGTERM'); },
      }),
    };
    child.stderr!.on('data', (chunk: Buffer) => { proc.stderr = `${proc.stderr}${chunk.toString()}`.slice(-STDERR_TAIL); });
    child.once('error', error => {
      this.handleExit(state, proc, error.message);
      if (settingsDirectory) void rm(settingsDirectory, { recursive: true, force: true }).catch(() => undefined);
    });
    child.once('exit', (code, signal) => {
      this.handleExit(state, proc, `exit ${code ?? signal ?? 'unknown'}`);
      if (settingsDirectory) void rm(settingsDirectory, { recursive: true, force: true }).catch(() => undefined);
    });
    state.proc = proc;
    state.working = 'idle';
    state.configuring += 1;
    try {
      if (state.nativeSessionId) {
        const loaded = await proc.rpc.request<Record<string, unknown>>('droid.load_session', { sessionId: state.nativeSessionId, messageLimit: 1 }, { timeoutMs: START_TIMEOUT_MS });
        state.reported = readSettings(loaded.settings);
        const change = settingsChange(state.reported, desired);
        if (change) await this.applySettings(state, proc, change, desired);
      } else {
        const created = await proc.rpc.request<Record<string, unknown>>('droid.initialize_session', {
          machineId: hostname(),
          cwd,
          ...(desired.modelId ? { modelId: desired.modelId } : {}),
          ...(desired.reasoningEffort ? { reasoningEffort: desired.reasoningEffort } : {}),
          autonomyLevel: desired.autonomyLevel,
          interactionMode: desired.interactionMode,
        }, { timeoutMs: START_TIMEOUT_MS });
        const nativeSessionId = str(created.sessionId);
        if (!nativeSessionId) throw new Error('Droid did not return a session id');
        state.nativeSessionId = nativeSessionId;
        state.loaded = true;
        state.reported = readSettings(created.settings);
        if (state.disposed) throw new AppError('NATIVE_BACKEND_UNAVAILABLE', 'The Droid runtime is closing', 503);
        state.session = await this.host.setNativeSessionId(state.workbenchSessionId, nativeSessionId);
        if (!state.disposed) notify(state, { type: 'session' });
      }
      if (desired.compactionTokenLimit !== undefined) await refreshDroidContext(state, true);
    } catch (error) {
      await this.stop(state, proc);
      if (error instanceof AppError) throw error;
      const detail = proc.stderr.trim().split('\n').slice(-3).join(' ').slice(0, 400);
      const code = error instanceof DroidRpcError ? error.code : undefined;
      if (code === DROID_RPC_ERRORS.unauthorized) {
        if (str(state.profile.config.apiKey) || str(process.env.FACTORY_API_KEY)) {
          throw new AppError('NATIVE_AUTH_REQUIRED', 'Droid rejected its Factory API key. Check the credentials for this provider.', 401, { reason: 'configuration' });
        }
        throw new AppError('NATIVE_AUTH_REQUIRED', 'Droid is not signed in. Run `droid` once in a terminal to sign in, or set an API key on this profile.', 401);
      }
      if (code === DROID_RPC_ERRORS.notFound) throw new AppError('NATIVE_SESSION_NOT_FOUND', 'Droid no longer has this session.', 404);
      throw new AppError('NATIVE_START_FAILED', `Droid could not start: ${errorMessage(error)}${detail ? ` (${detail})` : ''}`, 503);
    } finally {
      state.configuring -= 1;
    }
    state.loaded = true;
    state.failure = undefined;
    if (desired.compactionTokenLimit === undefined) void refreshDroidContext(state);
    return proc;
  }

  private contextBudgetChanged(proc: DroidProcess, desired: DroidSettings): boolean {
    return proc.compactionTokenLimit !== desired.compactionTokenLimit
      || (desired.compactionTokenLimit !== undefined && proc.compactionModelId !== desired.modelId);
  }

  /** A child can still be executing after its parent's turn has ended. */
  private hasActiveWork(state: DroidConversation): boolean {
    return state.turnActive || BUSY_STATES.has(state.working) || state.pending.length > 0
      || [...state.subagents.values()].some(child => child.running);
  }

  private async validateContextBudget(profile: AgentProfile, desired: DroidSettings): Promise<void> {
    if (desired.compactionTokenLimit === undefined) return;
    const model = (await listDroidModels(profile)).find(item => item.value === desired.modelId);
    if (!model?.configOptions.some(option => option.id === 'context')) {
      throw new AppError('INVALID_MODEL', 'Long context requires a Droid-listed built-in model with a known input window; custom and Auto models are not supported.', 400);
    }
  }

  private async applySettings(state: DroidConversation, proc: DroidProcess, change: Partial<DroidSettings>, desired = change): Promise<void> {
    const requestId = `settings:${randomUUID()}`;
    const acknowledgement: { reported?: Partial<DroidSettings> } = {};
    proc.settingsRequests.set(requestId, acknowledgement);
    state.configuring += 1;
    try {
      await proc.rpc.request('droid.update_session_settings', change, { id: requestId, timeoutMs: 15_000 });
      // The supported protocol emits settings_updated(requestId, actual settings) before the
      // empty response. The empty response alone does not prove which model or permission won.
      confirmDroidSettings(acknowledgement.reported, desired);
      confirmDroidSettings(state.reported, desired);
      if (desired.modelId) proc.pinnedModelId = desired.modelId;
    } catch (error) {
      state.failure = errorMessage(error);
      await this.stop(state, proc);
      if (error instanceof AppError) throw error;
      if (error instanceof DroidRpcError && (error.code === undefined || error.code === DROID_RPC_ERRORS.disconnected)) {
        throw new AppError('NATIVE_SETTINGS_UNCONFIRMED', `Droid did not confirm the requested settings (${errorMessage(error)}). No prompt was sent.`, 503);
      }
      if (change.modelId || change.reasoningEffort) throw new AppError('INVALID_MODEL', `Droid refused this model selection (${errorMessage(error)})`, 400);
      throw new AppError('INVALID_APPROVAL_MODE', `Droid refused this setting (${errorMessage(error)})`, 400);
    } finally {
      state.configuring -= 1;
      proc.settingsRequests.delete(requestId);
    }
    if (change.modelId || change.reasoningEffort) void refreshDroidContext(state);
  }

  private handleExit(state: DroidConversation, proc: DroidProcess, reason: string): void {
    if (proc.exited) return;
    proc.exited = true;
    proc.rpc.close(new DroidRpcError(`Droid exited (${reason})`, DROID_RPC_ERRORS.disconnected));
    if (state.proc !== proc || state.disposed) return;
    state.proc = undefined;
    state.working = 'idle';
    dropPending(state);
    if (state.turnActive) {
      // Droid writes no outcome for a turn it died in. The one it echoed ends on the journal (below);
      // a prompt it never echoed is in no transcript, so its run hears the end directly.
      const reason = proc.modelMismatch ? 'model_changed' : proc.stopping ? 'cancelled' : 'process_exit';
      this.endUnechoed(state, [...state.commands.entries()], reason);
    }
    state.commands.clear();
    state.lateCommands.clear();
    state.steps.clear();
    state.drafts.clear();
    state.requestStartAt = undefined;
    state.lastCallUsage = undefined;
    const eventHost = this.eventHost();
    for (const item of state.subagents.values()) if (item.running) finishDroidSubagent(eventHost, state, item);
    if (state.idleTimer) clearTimeout(state.idleTimer);
    state.idleTimer = undefined;
    if (!proc.stopping && state.turnActive) {
      const detail = proc.stderr.trim().split('\n').slice(-2).join(' ').slice(0, 240);
      state.failure = `Droid exited during this turn (${reason})${detail ? `: ${detail}` : ''}`;
    }
    // The journal's copy of the turn (sync v3): its transcript has no outcome line to end it with.
    if (state.turnActive) this.endExitedTurn(state.workbenchSessionId, proc.stopping && !proc.modelMismatch ? 'cancelled' : 'failed', state.failure);
    state.turnActive = false;
    state.activeTurn = undefined;
    // Nothing reports on a compaction once this process is gone; a detached command outlives it and is followed by its process id.
    state.compaction = undefined;
    state.activities.settleWhere(activity => activity.kind === 'compaction', 'unknown');
    this.emitStatus(state);
  }

  /** Tells the runs of prompts Droid never echoed how their turn ended; nothing in its transcript can. */
  private endUnechoed(state: DroidConversation, commands: Array<[string, { commandId: string; runId: string }]>, reason: string): void {
    const createdAt = new Date().toISOString();
    for (const [rpcId, command] of commands) {
      const event = projectDroidTurnEnd({ turnId: rpcId, reason }, state.lastSeq ?? 0, createdAt, { sessionId: state.workbenchSessionId, commandId: command.commandId, runId: command.runId });
      if (event) this.host.emitEvent(state.workbenchSessionId, event);
    }
  }

  /** Ends on the journal the turn a Droid process exited in, after what it wrote; fire and forget. */
  private endExitedTurn(sessionId: string, status: 'cancelled' | 'failed', error: string | undefined): void {
    const at = new Date().toISOString();
    void this.host.transcript?.withSource(sessionId, (source, w) => source instanceof DroidTranscriptSource ? source.endOpenTurns(w, status, at, status === 'failed' ? error : undefined) : undefined)
      .catch(() => undefined);
  }

  private stop(state: DroidConversation, proc: DroidProcess, forced = false): Promise<void> {
    return proc.stopTask ??= (async () => {
      try {
        if (proc.exited) return;
        proc.stopping = true;
        for (const pending of state.pending.splice(0)) pending.resolve(cancelResult(pending));
        if (forced && process.platform !== 'win32' && proc.child.pid) {
          await stopProcessGroup(proc.child.pid);
          return;
        }
        await proc.rpc.request('droid.close_session', {}, { timeoutMs: 2_000 }).catch(() => undefined);
        proc.child.stdin?.end();
        if (await waitForExit(proc.child, 2_000)) return;
        proc.child.kill('SIGTERM');
        if (await waitForExit(proc.child, 3_000)) return;
        proc.child.kill('SIGKILL');
        if (!await waitForExit(proc.child, 3_000)) {
          throw new AppError('NATIVE_STOP_UNCONFIRMED', 'Droid did not confirm that its previous process stopped; the new context budget was not started.', 503);
        }
      } finally {
        if (childHasExited(proc.child)) {
          this.handleExit(state, proc, 'stopped');
          if (proc.settingsDirectory) await rm(proc.settingsDirectory, { recursive: true, force: true }).catch(() => undefined);
        }
      }
    })();
  }

  private scheduleIdleStop(state: DroidConversation): void {
    if (state.idleTimer) clearTimeout(state.idleTimer);
    state.idleTimer = undefined;
    const proc = state.proc;
    if (!proc || proc.exited || proc.stopping || this.hasActiveWork(state)) return;
    state.idleTimer = setTimeout(() => {
      state.idleTimer = undefined;
      if (state.proc === proc && !this.hasActiveWork(state)) {
        void this.stop(state, proc).catch(error => { state.failure = errorMessage(error); this.emitStatus(state); });
      }
    }, IDLE_STOP_MS);
    state.idleTimer.unref();
  }

  private statusOf(state: DroidConversation): NativeStatus {
    const session = state.session;
    const interaction = state.pending[0]?.interaction;
    // Droid's protocol is the only channel, so the tracker only records the lifecycle it reports.
    const phase = droidTurns.report(state, state.failure && state.proc?.modelMismatch ? 'attention' : interaction
      ? 'attention'
      : state.turnActive || (state.proc && BUSY_STATES.has(state.working))
        ? 'busy'
        : state.starting ? 'starting' : state.failure || state.startupError ? 'offline' : 'idle', 'protocol');
    const approval = droidAutonomy(session.approval);
    const startupError = phase === 'offline' ? state.startupError : undefined;
    return withActivity({
      phase,
      ...(state.activeTurn && state.nativeSessionId ? { activeTurn: {
        nativeSessionId: state.nativeSessionId, turnId: state.activeTurn,
        ...(state.turns.get(state.activeTurn)?.runId ? { ownerRunId: state.turns.get(state.activeTurn)!.runId } : {}),
      } } : {}),
      ...(session.model ?? str(state.profile.config.defaultModel) ? { model: session.model ?? str(state.profile.config.defaultModel) } : {}),
      approval,
      permission: approval,
      ...(interaction ? { interaction } : {}),
      ...(startupError ? {
        connection: { state: 'failed' as const, message: redactProviderError(startupError.message) },
      } : {}),
      ...(startupError instanceof AppError && startupError.code === 'NATIVE_AUTH_REQUIRED'
        ? { requiredAction: {
            reason: (startupError.details as { reason?: unknown } | undefined)?.reason === 'configuration' ? 'configuration' as const : 'login' as const,
            target: 'provider' as const,
          } } : {}),
      ...(state.failure && (phase === 'offline' || phase === 'attention') ? { notice: state.failure, noticeLevel: 'error' } : {}),
    }, state.activities.list());
  }

  activePids(): Set<number> {
    const pids = new Set<number>();
    for (const state of this.conversations.values()) {
      const pid = state.proc && !state.proc.exited ? state.proc.child.pid : undefined;
      if (pid !== undefined) pids.add(pid);
    }
    return pids;
  }

  private emitStatus(state: DroidConversation): void {
    if (state.disposed) return;
    state.session = this.host.view.session(state.workbenchSessionId) ?? state.session;
    state.status = this.statusOf(state);
    notify(state, { type: 'status', status: state.status });
    this.scheduleIdleStop(state);
  }
}

