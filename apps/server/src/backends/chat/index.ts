import { randomUUID } from 'node:crypto';
import {
  MODEL_CHAT_BUDGET,
  MODEL_CHAT_DEFAULT_CONFIG,
  type AppLocale,
  type AuxiliaryModelRef,
  type ModelChatConfig,
  type ModelChatConfigPatch,
  type ModelChatLiveStream,
  type ModelChatNode,
  type ModelChatSendRequest,
  type ModelChatStreamEvent,
  type ModelChatTreeSnapshot,
  type ModelChatWireRecord,
  type ModelInfo,
  type NativeBackendCapabilities,
  type NativeBackendId,
  type NativeInteraction,
  type NativeInteractionResult,
  type NativeStatus,
  type QuickChatPreset,
  type Session,
} from '../../../../../packages/contracts/src/index.js';
import { join } from 'node:path';
import { AppError } from '../../errors.js';
import { toPromptLanguage } from '../../locale.js';
import {
  AUXILIARY_MODEL_BACKENDS,
  gatewayEfforts,
  gatewayProtocol,
  type ChatEffort,
  type ChatPart,
} from '../../auxiliary/gateway.js';
import { parseNativeModelSelection } from '../shared/model-selection.js';
import { auxiliaryEndpoint, profileModelEndpoint, listAuxiliaryModels, type GatewayProfiles } from '../../auxiliary/models.js';
import type { AuxiliaryCallRecorder } from '../../auxiliary/telemetry.js';
import type { TranscriptSource } from '../../journal/ingest.js';
import { chatDiscussionInstructions, quickChatSystemPrompt } from '../../prompts/index.js';
import { firstMessageTitlePatch } from '../../session-title.js';
import type {
  NativeBackendAvailability, NativeBackendConfigurePatch, NativeBackendConfigureResult, NativeBackendDriver, NativeBackendHost,
  NativeBackendOpenResult, NativeBackendProfileConfig, NativeBackendSendRequest, NativeBackendTraits, NativeControlMessage, NativeShareReadOptions, NativeShareTranscript,
  NativeDriverStored,
} from '../types.js';
import {
  activeRecordsOf,
  appendRecord,
  assembleContext,
  buildChatTree,
  readContextRecords,
  readRecords,
  readRecordsAsync,
  recordEvents,
  resolveEffectiveParentId,
  type ChatAttachment,
  type ChatRecord,
} from './history.js';
import type { BackendCatalog } from '../catalog.js';
import {
  chatModelRef,
  chatModelValue,
  chatSelection,
  EFFORT_OPTION,
  FAST_OPTION,
  fastens,
  parseConfigPatch,
  PLAIN_MODE,
  PRESET_MODE,
  resolveCompareTargets,
  SEARCH_OPTION,
  searches,
  type ChatModelRef,
} from './config.js';
import {
  readChatAttachments,
  readWireRecord,
  runChatModelAnswer,
  type ChatAnswerRunnerDeps,
  type ChatEndpoint,
  type DiscussionRoute,
} from './runner.js';
import { ChatTranscriptSource, type LiveStream } from './transcript.js';

export { chatModelRef, chatModelValue, PLAIN_MODE, type ChatModelRef };

/*
 * Model Chat (docs/QUICK-CHAT.md): a direct LLM workbench conversation. No CLI runs; the server
 * calls a gateway a Claude, DSH or Codex profile already holds credentials for, and keeps the
 * conversation as an append-only message tree in its own JSONL file (`history.ts`), whose active
 * branch the journal projects linearly like any transcript.
 */

const BACKEND_ID: NativeBackendId = 'chat';
const PROFILE_ID = 'default';
/** Streamed text reaches the journal at most this often. */
const DRAFT_INTERVAL_MS = 150;

export interface ChatBackendOptions {
  stateDir: string;
  gatewayProfiles: GatewayProfiles;
  catalog: Pick<BackendCatalog, 'validateProfile' | 'discussionGatewayProfile' | 'discussionRunner' | 'validateDiscussionModel'>;
  /** `auxiliaryModels.chat`, read on every use. */
  defaultModel(): AuxiliaryModelRef | undefined;
  /** Without a default, the model and switches of the latest chat other than `exceptSessionId`. */
  latestModel?(exceptSessionId: string): string | undefined;
  /** `quickChat.presets` in effect, read on every use. */
  presets(locale?: AppLocale): readonly QuickChatPreset[];
  fetchImpl?: typeof fetch;
  recordAuxiliaryCall?: AuxiliaryCallRecorder;
}

export const CHAT_TRAITS: NativeBackendTraits = {
  // The workbench's own gateway-run model conversation, not a CLI Agent.
  modelChat: true,
  // `/clear` is answered by the driver itself: writing it is its delivery and its completion.
  settlesSlashOnSubmit: true,
  // The answer's end is recorded before the status goes idle, but read after; only the record settles a run.
};

export class ChatBackendAdapter implements NativeBackendDriver {
  readonly stored: NativeDriverStored = {
    readOnly: true,
    context: (host, session, profile, options) => this.readContextTranscript(host, session, profile, options),
    share: (host, session, _profile, options) => this.readShareTranscript(host, session, options),
  };
  readonly id = BACKEND_ID;
  readonly label = '模型对话';
  readonly traits = CHAT_TRAITS;
  /** Live streams per session, keyed by `assistantId`. */
  private readonly live = new Map<string, Map<string, LiveStream>>();
  private readonly drafts = new Map<string, NodeJS.Timeout>();
  /** SSE subscribers per session for tree events (`delta`, `turn_done`, `tree_updated`). */
  private readonly treeListeners = new Map<string, Set<(event: ModelChatStreamEvent) => void>>();
  /** At most one background history summary per session; dispose waits for its writer before deleting history. */
  private readonly summaries = new Map<string, { abort: AbortController; done: Promise<void> }>();
  /** Sessions currently being disposed; prevents late background summaries from resurrecting deleted `.jsonl` files. */
  private readonly disposing = new Set<string>();
  private readonly lifetime = new AbortController();

  constructor(private readonly options: ChatBackendOptions) {}

  private runnerDeps(): ChatAnswerRunnerDeps {
    return {
      stateDir: this.options.stateDir,
      file: sessionId => this.file(sessionId),
      gatewayProfiles: this.options.gatewayProfiles,
      ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
      ...(this.options.recordAuxiliaryCall ? { recordAuxiliaryCall: this.options.recordAuxiliaryCall } : {}),
      resolveEndpoint: (model, discussion, signal) => this.endpoint(model, discussion, signal),
      scheduleDraft: (host, sessionId) => this.scheduleDraft(host, sessionId),
      emitTree: (sessionId, event) => this.emitTree(sessionId, event),
      removeLive: (sessionId, live) => this.removeLive(sessionId, live),
      status: (host, session) => this.status(host, session),
      getTree: (sessionId, session) => this.getTree(sessionId, session),
      isDisposing: sessionId => this.disposing.has(sessionId),
      lifetimeSignal: this.lifetime.signal,
      summaries: this.summaries,
    };
  }

  private async endpoint(model: AuxiliaryModelRef, discussion: boolean, signal?: AbortSignal): Promise<ChatEndpoint> {
    if (!discussion) return auxiliaryEndpoint(model, this.options.gatewayProfiles, signal);
    const profile = gatewayProtocol(model.backendId)
      ? this.options.catalog.discussionGatewayProfile(model.backendId, model.profileId)
      : this.options.catalog.validateProfile(model.backendId, model.profileId);
    const run = !gatewayProtocol(model.backendId) && this.options.catalog.discussionRunner(profile);
    if (run) {
      await this.options.catalog.validateDiscussionModel(profile, model.model, model.model);
      return run;
    }
    try { return await profileModelEndpoint(model, profile, signal); }
    catch { throw new AppError('DISCUSSION_PROVIDER_UNAVAILABLE', 'The model provider is unavailable for side chats', 409); }
  }

  private file(sessionId: string): string { return join(this.options.stateDir, 'chat', `${encodeURIComponent(sessionId)}.jsonl`); }

  getWire(sessionId: string, assistantId: string): ModelChatWireRecord | undefined {
    return readWireRecord(this.options.stateDir, sessionId, assistantId);
  }

  private addLive(sessionId: string, live: LiveStream): void {
    let map = this.live.get(sessionId);
    if (!map) { map = new Map(); this.live.set(sessionId, map); }
    map.set(live.assistantId, live);
  }

  private removeLive(sessionId: string, live: LiveStream): void {
    const map = this.live.get(sessionId);
    if (!map) return;
    if (map.get(live.assistantId) === live) map.delete(live.assistantId);
    if (map.size === 0) {
      this.live.delete(sessionId);
      clearTimeout(this.drafts.get(sessionId));
      this.drafts.delete(sessionId);
    }
  }

  private hasLive(sessionId: string): boolean {
    const map = this.live.get(sessionId);
    return Boolean(map && map.size > 0);
  }

  private liveStreamsOf(sessionId: string): ModelChatLiveStream[] {
    const map = this.live.get(sessionId);
    if (!map || map.size === 0) return [];
    const streams: ModelChatLiveStream[] = [];
    for (const item of map.values()) {
      streams.push({
        assistantId: item.assistantId,
        parentId: item.parentId,
        turnId: item.turnId,
        runId: item.runId,
        modelSelection: item.modelSelection,
        ...(item.model ? { model: item.model } : {}),
        ...(item.compareGroupId ? { compareGroupId: item.compareGroupId } : {}),
        text: item.text,
        reasoning: item.reasoning,
        startedAt: item.startedAt,
      });
    }
    return streams;
  }

  subscribeTree(sessionId: string, listener: (event: ModelChatStreamEvent) => void): () => void {
    let set = this.treeListeners.get(sessionId);
    if (!set) { set = new Set(); this.treeListeners.set(sessionId, set); }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0 && this.treeListeners.get(sessionId) === set) this.treeListeners.delete(sessionId);
    };
  }

  private emitTree(sessionId: string, event: ModelChatStreamEvent): void {
    const listeners = this.treeListeners.get(sessionId);
    if (!listeners || listeners.size === 0) return;
    for (const listener of [...listeners]) {
      try { listener(event); } catch { /* a listener must not stop the others */ }
    }
  }

  getTree(sessionId: string, session?: Pick<Session, 'mode'>): ModelChatTreeSnapshot {
    const records = readRecords(this.file(sessionId));
    const tree = buildChatTree(records, MODEL_CHAT_DEFAULT_CONFIG);
    const assembled = assembleContext(tree, { defaultSystemPrompt: this.instructions(session?.mode) });
    const nodes: ModelChatNode[] = tree.nodes.map(node => {
      if (node.kind === 'user' && node.rootFork) {
        const { rootFork: _rootFork, ...rest } = node;
        return rest;
      }
      return node;
    });
    return {
      sessionId,
      ...(tree.activeLeafId !== undefined ? { activeLeafId: tree.activeLeafId } : {}),
      config: tree.config,
      pinnedDocs: tree.pinnedDocs,
      summary: tree.summary,
      nodes,
      tokenBreakdown: assembled.tokenBreakdown,
      liveStreams: this.liveStreamsOf(sessionId),
    };
  }

  validateConfigPatch(patch: ModelChatConfigPatch): void {
    parseConfigPatch(patch);
  }

  updateConfig(sessionId: string, patch: ModelChatConfigPatch, session?: Pick<Session, 'mode'>): ModelChatTreeSnapshot {
    const { hasConfigPatch, configPatch, validatedDocs, validatedSummary } = parseConfigPatch(patch);
    const at = new Date().toISOString();
    const file = this.file(sessionId);
    if (hasConfigPatch) {
      appendRecord(file, { kind: 'config_patch', id: randomUUID(), at, config: configPatch as Partial<ModelChatConfig> });
    }
    if (validatedDocs !== undefined) {
      appendRecord(file, { kind: 'pinned_docs', id: randomUUID(), at, docs: validatedDocs });
    }
    if (validatedSummary !== undefined) {
      appendRecord(file, { kind: 'summary', id: randomUUID(), at, upTo: '', text: validatedSummary, manual: true });
    }

    const snapshot = this.getTree(sessionId, session);
    this.emitTree(sessionId, { type: 'tree_updated', snapshot });
    return snapshot;
  }

  async sendTree(
    host: NativeBackendHost,
    sessionInput: Session,
    req: ModelChatSendRequest,
  ): Promise<{ snapshot: ModelChatTreeSnapshot; assistantIds: string[] }> {
    const sessionId = sessionInput.id;
    let session = host.getSession(sessionId);
    if (session.archivedAt) throw new AppError('ARCHIVED_SESSION', 'Restore this conversation before running it', 409);
    if (this.hasLive(sessionId)) throw new AppError('CLI_BUSY', 'The answer before is still being written', 409);
    if (!session.nativeSessionId) session = host.setNativeSessionId(sessionId, sessionId);

    const file = this.file(sessionId);
    const records = readRecords(file);
    const tree = buildChatTree(records, MODEL_CHAT_DEFAULT_CONFIG);
    const at = new Date().toISOString();

    // Resolve models (1..MODEL_CHAT_BUDGET.maxCompareModels).
    let models: Array<{ ref: AuxiliaryModelRef & Partial<ChatModelRef>; selection: string }> = [];
    if (req.models !== undefined) {
      if (!Array.isArray(req.models) || req.models.length === 0) {
        throw new AppError('INVALID_MODEL', 'Choose at least one model', 400);
      }
      if (req.models.length > MODEL_CHAT_BUDGET.maxCompareModels) {
        throw new AppError('COMPARE_MODEL_LIMIT', `At most ${MODEL_CHAT_BUDGET.maxCompareModels} models can run in parallel`, 400);
      }
      for (const rawSelection of req.models) {
        if (typeof rawSelection !== 'string' || !rawSelection.trim()) {
          throw new AppError('INVALID_MODEL', 'Choose a model from the list', 400);
        }
        const ref = chatModelRef(rawSelection);
        if (!ref) throw new AppError('INVALID_MODEL', `Unsupported model selection: ${rawSelection}`, 400);
        models.push({ ref, selection: chatSelection(ref) });
      }
    } else {
      const primary = this.resolveModel(session) ?? await listAuxiliaryModels(this.options.gatewayProfiles).then(options => options[0]);
      if (!primary) throw new AppError('CHAT_MODEL_UNAVAILABLE', 'No model is available; add a profile with an API endpoint first', 409);
      const primarySelection = session.model && chatModelRef(session.model) ? session.model : chatModelValue(primary);
      models = resolveCompareTargets(primary, primarySelection, tree.config.compareModels);
    }

    const compareGroupId = models.length > 1 ? randomUUID() : undefined;
    const attachmentIds = Array.isArray(req.attachmentIds) ? req.attachmentIds : [];

    // Case A: rerun an existing user turn (regenerate or compare with other models).
    if (req.rerunUserId !== undefined) {
      const targetUser = tree.nodes.find(node => node.id === req.rerunUserId);
      if (!targetUser || targetUser.kind !== 'user') {
        throw new AppError('TURN_NOT_FOUND', 'Target user turn does not exist', 404);
      }
      const rerunAttachmentIds = attachmentIds.length ? attachmentIds : (targetUser.attachments?.map(a => a.id) ?? []);
      const partsByModel = await Promise.all(
        models.map(item => rerunAttachmentIds.length
          ? readChatAttachments(host, rerunAttachmentIds, item.ref).then(list => list.map(f => f.part)).catch(() => [])
          : Promise.resolve<ChatPart[]>([])),
      );
      const turnId = `turn-${randomUUID()}`;
      const runId = randomUUID();
      const lives: LiveStream[] = models.map(item => ({
        turnId,
        runId,
        assistantId: randomUUID(),
        parentId: targetUser.id,
        modelSelection: item.selection,
        model: item.ref.model,
        ...(compareGroupId ? { compareGroupId } : {}),
        text: '',
        reasoning: '',
        startedAt: at,
        abort: new AbortController(),
        done: Promise.resolve(),
      }));
      for (const live of lives) this.addLive(sessionId, live);
      const instructions = this.instructions(session.mode);
      const runnerDeps = this.runnerDeps();
      lives.forEach((live, index) => {
        live.done = runChatModelAnswer(
          runnerDeps,
          host,
          sessionId,
          live,
          tree,
          targetUser.text,
          models[index]!.ref,
          instructions,
          partsByModel[index]!,
          { rerunUserId: targetUser.id },
          undefined,
          false,
        );
      });
      try {
        host.recordActivity?.(sessionId, at);
        host.transcript?.wake(sessionId);
        host.emit(sessionId, { type: 'status', status: this.status(host, host.getSession(sessionId)) });
      } catch { /* best-effort status update */ }
      const snapshot = this.getTree(sessionId, session);
      this.emitTree(sessionId, { type: 'tree_updated', snapshot });
      return { snapshot, assistantIds: lives.map(item => item.assistantId) };
    }

    // Case B: new user turn (append, edit-fork, or `/clear`).
    const text = typeof req.text === 'string' ? req.text.trim() : '';
    const clear = /^\/clear\s*$/i.test(text) && !req.editedFrom && attachmentIds.length === 0;
    if (!clear && !text && attachmentIds.length === 0) {
      throw new AppError('INVALID_SUBMISSION', 'Message text or attachment is required', 400);
    }

    let resolvedParentId: string | undefined;
    let isRootFork = false;
    if (req.parentId !== undefined) {
      if (req.parentId === '') {
        resolvedParentId = undefined;
        isRootFork = true;
      } else {
        if (!tree.nodes.some(node => node.id === req.parentId)) {
          throw new AppError('NODE_NOT_FOUND', 'Parent node does not exist', 404);
        }
        resolvedParentId = req.parentId;
      }
    } else if (req.editedFrom !== undefined) {
      const original = tree.nodes.find(node => node.id === req.editedFrom);
      if (!original || original.kind !== 'user') {
        throw new AppError('NODE_NOT_FOUND', 'Original user node does not exist', 404);
      }
      resolvedParentId = resolveEffectiveParentId(records, original.id);
      if (resolvedParentId === undefined) isRootFork = true;
    } else {
      resolvedParentId = tree.activeLeafId;
    }

    if (req.editedFrom !== undefined && !tree.nodes.some(node => node.id === req.editedFrom && node.kind === 'user')) {
      throw new AppError('NODE_NOT_FOUND', 'Original user node does not exist', 404);
    }

    const commandId = typeof req.commandId === 'string' && req.commandId.trim() ? req.commandId.trim() : randomUUID();
    const runId = randomUUID();
    const turnId = `turn-${runId}`;

    if (clear) {
      appendRecord(file, {
        kind: 'clear',
        id: randomUUID(),
        ...(resolvedParentId !== undefined ? { parentId: resolvedParentId } : {}),
        turnId,
        runId,
        at,
        commandId,
      });
      await this.reprojectJournal(host, sessionId);
      const snapshot = this.getTree(sessionId, session);
      this.emitTree(sessionId, { type: 'tree_updated', snapshot });
      return { snapshot, assistantIds: [] };
    }

    // Validate attachments against every target model before persisting anything.
    const filesPerModel = await Promise.all(
      models.map(item => readChatAttachments(host, attachmentIds, item.ref)),
    );
    const attachments: ChatAttachment[] = filesPerModel[0]!.map(f => f.attachment);
    const userRecord: Extract<ChatRecord, { kind: 'user' }> = {
      kind: 'user',
      id: randomUUID(),
      ...(resolvedParentId !== undefined ? { parentId: resolvedParentId } : {}),
      ...(isRootFork ? { rootFork: true as const } : {}),
      turnId,
      runId,
      at,
      text,
      commandId,
      ...(attachments.length ? { attachments } : {}),
      ...(req.editedFrom !== undefined ? { editedFrom: req.editedFrom } : {}),
    };

    const lives: LiveStream[] = models.map(item => ({
      turnId,
      runId,
      assistantId: randomUUID(),
      parentId: userRecord.id,
      modelSelection: item.selection,
      model: item.ref.model,
      ...(compareGroupId ? { compareGroupId } : {}),
      text: '',
      reasoning: '',
      startedAt: at,
      abort: new AbortController(),
      done: Promise.resolve(),
    }));

    for (const live of lives) this.addLive(sessionId, live);
    try {
      appendRecord(file, userRecord);
    } catch (error) {
      for (const live of lives) this.removeLive(sessionId, live);
      throw error;
    }

    const instructions = this.instructions(session.mode);
    const historyParentOption = resolvedParentId ?? '';
    const runnerDeps = this.runnerDeps();
    lives.forEach((live, index) => {
      live.done = runChatModelAnswer(
        runnerDeps,
        host,
        sessionId,
        live,
        tree,
        text,
        models[index]!.ref,
        instructions,
        filesPerModel[index]!.map(f => f.part),
        { parentId: historyParentOption },
        undefined,
        false,
      );
    });

    try {
      if (!records.some(record => record.kind === 'user')) {
        const patch = firstMessageTitlePatch(session, text);
        if (patch) host.emit(sessionId, { type: 'session', session: host.updateSession(sessionId, patch) });
      }
      host.recordActivity?.(sessionId, at);
      host.transcript?.wake(sessionId);
      host.emit(sessionId, { type: 'status', status: this.status(host, host.getSession(sessionId)) });
    } catch { /* title/status failure does not fail the answer */ }

    const snapshot = this.getTree(sessionId, session);
    this.emitTree(sessionId, { type: 'tree_updated', snapshot });
    return { snapshot, assistantIds: lives.map(item => item.assistantId) };
  }

  async stopStream(sessionId: string, assistantId?: string, session?: Pick<Session, 'mode'>): Promise<ModelChatTreeSnapshot> {
    const map = this.live.get(sessionId);
    if (map && map.size > 0) {
      if (assistantId) {
        const target = map.get(assistantId);
        if (target) {
          target.abort.abort();
          await target.done;
        }
      } else {
        const targets = [...map.values()];
        for (const item of targets) item.abort.abort();
        await Promise.all(targets.map(item => item.done));
      }
    }
    return this.getTree(sessionId, session);
  }

  async selectBranch(host: NativeBackendHost, sessionId: string, leafId: string): Promise<ModelChatTreeSnapshot> {
    const file = this.file(sessionId);
    const records = readRecords(file);
    const tree = buildChatTree(records, MODEL_CHAT_DEFAULT_CONFIG);
    if (!tree.nodes.some(node => node.id === leafId)) {
      throw new AppError('NODE_NOT_FOUND', 'Target branch node does not exist', 404);
    }
    appendRecord(file, { kind: 'branch_select', id: randomUUID(), at: new Date().toISOString(), leafId });
    await this.reprojectJournal(host, sessionId);
    let session: Session | undefined;
    try { session = host.getSession(sessionId); } catch { /* ignore */ }
    const snapshot = this.getTree(sessionId, session);
    this.emitTree(sessionId, { type: 'tree_updated', snapshot });
    return snapshot;
  }

  setTurnFlags(
    sessionId: string,
    userId: string,
    flags: { pinned?: boolean; muted?: boolean },
    session?: Pick<Session, 'mode'>,
  ): ModelChatTreeSnapshot {
    if (!flags || typeof flags !== 'object' || Array.isArray(flags)) {
      throw new AppError('INVALID_INPUT', 'Flags must be an object', 400);
    }
    if (flags.pinned !== undefined && typeof flags.pinned !== 'boolean') {
      throw new AppError('INVALID_INPUT', 'pinned must be a boolean', 400);
    }
    if (flags.muted !== undefined && typeof flags.muted !== 'boolean') {
      throw new AppError('INVALID_INPUT', 'muted must be a boolean', 400);
    }
    const file = this.file(sessionId);
    const records = readRecords(file);
    const tree = buildChatTree(records, MODEL_CHAT_DEFAULT_CONFIG);
    const target = tree.nodes.find(node => node.id === userId);
    if (!target || target.kind !== 'user') {
      throw new AppError('TURN_NOT_FOUND', 'User turn does not exist', 404);
    }
    appendRecord(file, {
      kind: 'turn_flag',
      id: randomUUID(),
      at: new Date().toISOString(),
      userId,
      ...(flags.pinned !== undefined ? { pinned: flags.pinned } : {}),
      ...(flags.muted !== undefined ? { muted: flags.muted } : {}),
    });
    const snapshot = this.getTree(sessionId, session);
    this.emitTree(sessionId, { type: 'tree_updated', snapshot });
    return snapshot;
  }

  async editAssistant(host: NativeBackendHost, sessionId: string, assistantId: string, text: string): Promise<ModelChatTreeSnapshot> {
    if (typeof text !== 'string') throw new AppError('INVALID_INPUT', 'text must be a string', 400);
    const file = this.file(sessionId);
    const records = readRecords(file);
    const tree = buildChatTree(records, MODEL_CHAT_DEFAULT_CONFIG);
    const target = tree.nodes.find(node => node.id === assistantId);
    if (!target || target.kind !== 'assistant') {
      throw new AppError('NODE_NOT_FOUND', 'Assistant message does not exist', 404);
    }
    appendRecord(file, { kind: 'assistant_edit', id: randomUUID(), at: new Date().toISOString(), targetId: assistantId, text });
    await this.reprojectJournal(host, sessionId);
    let session: Session | undefined;
    try { session = host.getSession(sessionId); } catch { /* ignore */ }
    const snapshot = this.getTree(sessionId, session);
    this.emitTree(sessionId, { type: 'tree_updated', snapshot });
    return snapshot;
  }

  private async reprojectJournal(host: NativeBackendHost, sessionId: string): Promise<void> {
    if (!host.transcript) return;
    await host.transcript.drain(sessionId).catch(() => undefined);
    host.transcript.wake(sessionId);
  }

  profiles(_host: NativeBackendHost): NativeBackendProfileConfig[] {
    const preferred = this.options.defaultModel();
    return [{ id: PROFILE_ID, backendId: BACKEND_ID, name: this.label, isDefault: true, config: preferred ? { defaultModel: chatModelValue(preferred) } : {} }];
  }

  /** Presets are the backend's modes, so every client's mode picker offers them and a chat remembers its own. */
  capabilities(_host?: NativeBackendHost, _profile?: NativeBackendProfileConfig, options?: { locale?: AppLocale }): NativeBackendCapabilities {
    const locale = options?.locale;
    const lang = toPromptLanguage(locale);
    const presets = this.options.presets(locale).map(preset => ({ id: `${PRESET_MODE}${preset.id}`, label: preset.name, description: preset.prompt }));
    // A chat takes files (`readChatAttachments`); images, PDFs and text, decided per model when sent.
    return {
      backendId: BACKEND_ID, label: this.label, modes: [{ id: PLAIN_MODE, label: lang === 'en' ? 'Chat' : '对话' }, ...presets], permissions: [], interactionTransport: 'none',
      supportsResume: true, supportsInterrupt: true, supportsHistory: true, supportsModelSelection: true,
      supportsModeSelection: true, supportsPermissionSelection: false, supportsTerminal: false, supportsPrewarm: false,
      slashCommands: [{ name: 'clear', description: 'Start over with an empty context' }],
    };
  }

  async available(): Promise<NativeBackendAvailability> {
    const any = AUXILIARY_MODEL_BACKENDS.some(backendId => { try { return this.options.gatewayProfiles(backendId).length > 0; } catch { return false; } });
    return any ? { available: true } : { available: false, reason: 'Add a Claude Code, DeepSeek Harness or Codex profile with an API endpoint first' };
  }

  normalizeModel(model: string): string { return model.trim(); }

  async listModels(): Promise<ModelInfo[]> {
    const options = await listAuxiliaryModels(this.options.gatewayProfiles);
    return options.map(option => ({
      value: chatModelValue(option), name: `${option.profileName} · ${option.model}`,
      configOptions: [{ ...EFFORT_OPTION }, ...(fastens(option.backendId) ? [{ ...FAST_OPTION }] : []), ...(searches(option.backendId) ? [{ ...SEARCH_OPTION }] : [])],
    }));
  }

  async openOrResume(host: NativeBackendHost, session: Session): Promise<NativeBackendOpenResult> {
    const current = session.nativeSessionId ? session : host.setNativeSessionId(session.id, session.id);
    return { nativeSessionId: current.nativeSessionId!, status: this.status(host, current) };
  }

  async send(host: NativeBackendHost, request: NativeBackendSendRequest): Promise<void> {
    const sessionId = request.session.id;
    if (this.hasLive(sessionId)) throw new AppError('CLI_BUSY', 'The answer before is still being written', 409);
    const session = request.session.nativeSessionId ? host.getSession(sessionId) : host.setNativeSessionId(sessionId, sessionId);
    const text = request.input.text.trim();
    const clear = /^\/clear\s*$/i.test(text);
    const records = readRecords(this.file(sessionId));
    const tree = buildChatTree(records, MODEL_CHAT_DEFAULT_CONFIG);
    const turnId = `turn-${request.runId}`, at = new Date().toISOString();
    // The model is settled before the fence too, so its files are judged against the gateway that will read them.
    const discussion = session.origin?.kind === 'discussion';
    const selectedModel = clear ? undefined : discussion ? chatModelRef(session.model, true) : this.resolveModel(session) ?? await listAuxiliaryModels(this.options.gatewayProfiles).then(options => options[0]);
    if (!clear && discussion && (!selectedModel || gatewayProtocol(selectedModel.backendId))) {
      const selection = parseNativeModelSelection(session.model);
      if (!selectedModel || selection.params.effort && selection.params.effort !== 'default' && !gatewayEfforts(gatewayProtocol(selectedModel.backendId)!).includes(selection.params.effort as ChatEffort)
          || selection.params.fast === 'true' && !fastens(selectedModel.backendId)) throw new AppError('DISCUSSION_PROVIDER_UNAVAILABLE', "This conversation's model configuration is unavailable for side chats", 409);
    }
    const model = session.origin?.kind === 'discussion' && selectedModel ? { ...selectedModel, search: false } : selectedModel;
    if (!clear && !model) throw new AppError('CHAT_MODEL_UNAVAILABLE', 'No model is available; add a profile with an API endpoint first', 409);
    const primarySelection = model ? (session.model && chatModelRef(session.model, discussion) ? session.model : chatModelValue(model)) : '';
    const targets = clear ? []
      : discussion ? [{ ref: model!, selection: primarySelection }]
      : resolveCompareTargets(model!, primarySelection, tree.config.compareModels);
    // Files are read and judged before the fence: one the model cannot take fails the send, and nothing is recorded.
    const filesPerModel = clear ? [] : await Promise.all(
      targets.map(item => readChatAttachments(host, request.input.attachmentIds, item.ref)),
    );
    const context = clear ? undefined : this.discussionContext(host, session);
    const inherited = context && model ? { endpoint: await this.endpoint(model, true), route: context.route } : undefined;
    const baseInstructions = clear ? '' : this.instructions(session.mode);
    request.commitDispatchFence({
      backendId: BACKEND_ID, nativeSessionId: session.nativeSessionId!, nativeTurnId: turnId, renderedText: text, slashCommand: clear,
      resolvedConfig: { mode: session.mode, ...(model ? { model: session.model ?? chatModelValue(model) } : {}) },
    });
    const parentId = tree.activeLeafId;
    if (clear) {
      appendRecord(this.file(sessionId), { kind: 'clear', id: randomUUID(), ...(parentId ? { parentId } : {}), turnId, runId: request.runId, at, commandId: request.commandId });
      host.transcript?.wake(sessionId);
      this.emitTree(sessionId, { type: 'tree_updated', snapshot: this.getTree(sessionId, session) });
      return;
    }
    const attachments: ChatAttachment[] = filesPerModel[0]!.map(file => file.attachment);
    const user: ChatRecord = { kind: 'user', id: randomUUID(), ...(parentId ? { parentId } : {}), turnId, runId: request.runId, at, text, commandId: request.commandId, ...(attachments.length ? { attachments } : {}) };
    const compareGroupId = targets.length > 1 ? randomUUID() : undefined;
    // Registered before the record exists, so no read can take the turn for one a restart left open.
    const lives: LiveStream[] = targets.map(item => ({
      turnId,
      runId: request.runId,
      assistantId: randomUUID(),
      parentId: user.id,
      modelSelection: item.selection,
      model: item.ref.model,
      ...(compareGroupId ? { compareGroupId } : {}),
      text: '',
      reasoning: '',
      startedAt: at,
      abort: new AbortController(),
      done: Promise.resolve(),
    }));
    for (const live of lives) this.addLive(sessionId, live);
    try {
      appendRecord(this.file(sessionId), user);
    } catch (error) {
      // Nothing was recorded, so nothing is open: the send fails as a whole and the next one may go.
      for (const live of lives) this.removeLive(sessionId, live);
      throw error;
    }
    const runnerDeps = this.runnerDeps();
    lives.forEach((live, index) => {
      live.done = runChatModelAnswer(
        runnerDeps,
        host,
        sessionId,
        live,
        tree,
        text,
        targets[index]!.ref,
        baseInstructions,
        filesPerModel[index]!.map(file => file.part),
        { ...(context?.instructions ? { extraSystemPrompt: context.instructions } : {}) },
        index === 0 ? inherited : undefined,
        discussion,
      );
    });
    try {
      if (!records.some(record => record.kind === 'user')) {
        const patch = firstMessageTitlePatch(session, text);
        if (patch) host.emit(sessionId, { type: 'session', session: host.updateSession(sessionId, patch) });
      }
      host.transcript?.wake(sessionId);
      host.emit(sessionId, { type: 'status', status: this.status(host, host.getSession(sessionId)) });
      this.emitTree(sessionId, { type: 'tree_updated', snapshot: this.getTree(sessionId, session) });
    } catch { /* the answer is under way; a title or a status is not worth failing it */ }
  }

  /** The model of a turn: the conversation's own, else the configured default, else the latest chat's, else the first one any gateway serves. */
  private resolveModel(session: Session): (AuxiliaryModelRef & Partial<ChatModelRef>) | undefined {
    return chatModelRef(session.model) ?? this.options.defaultModel() ?? chatModelRef(this.options.latestModel?.(session.id));
  }

  /** The system prompt of a turn: the preset the chat is in follows the base instructions. A preset since removed leaves the plain chat. */
  private instructions(mode: string | undefined): string {
    const preset = mode?.startsWith(PRESET_MODE) ? this.options.presets().find(item => item.id === mode.slice(PRESET_MODE.length)) : undefined;
    return preset ? `${quickChatSystemPrompt()}\n\n${preset.prompt}` : quickChatSystemPrompt();
  }

  /** Source material stays outside the chat journal and is charged against every turn's budget. */
  private discussionContext(host: NativeBackendHost, session: Session) {
    if (session.origin?.kind !== 'discussion') return undefined;
    const source = session.origin.discussion;
    const blob = source && host.journal?.sessionBlob(session.id, source.contextRef);
    if (!source || !blob) throw new AppError('DISCUSSION_CONTEXT_UNAVAILABLE', 'The saved discussion context is unavailable', 409);
    const { sourceAttachment, sessionTitle, messages } = JSON.parse(blob.bytes().toString('utf8'));
    const route: DiscussionRoute = { sourceSessionId: session.origin.sessionId, sourceAttachment };
    const instructions = chatDiscussionInstructions({ snapshot: JSON.stringify({ sessionTitle, messages }), quote: JSON.stringify(source.quote.exact) });
    return { instructions, route };
  }

  private scheduleDraft(host: NativeBackendHost, sessionId: string): void {
    if (this.drafts.has(sessionId)) return;
    const timer = setTimeout(() => { this.drafts.delete(sessionId); host.transcript?.wake(sessionId); }, DRAFT_INTERVAL_MS);
    timer.unref?.();
    this.drafts.set(sessionId, timer);
  }

  async interrupt(_host: NativeBackendHost, session: Session): Promise<void> {
    await this.stopStream(session.id, undefined, session);
  }

  async respond(): Promise<NativeInteractionResult> {
    throw new AppError('NATIVE_INTERACTION_GONE', 'A quick chat never asks for anything', 409);
  }

  async configure(_host: NativeBackendHost, session: Session, _profile: NativeBackendProfileConfig, patch: NativeBackendConfigurePatch): Promise<NativeBackendConfigureResult> {
    if (patch.mode !== undefined && !this.capabilities().modes.some(mode => mode.id === patch.mode)) throw new AppError('INVALID_MODE', 'Choose one of the quick chat presets', 400);
    if (patch.approval !== undefined) throw new AppError('INVALID_APPROVAL_MODE', 'A quick chat runs no tools', 400);
    const mode = patch.mode !== undefined ? { mode: patch.mode } : {};
    if (patch.model === undefined) return mode;
    const ref = chatModelRef(patch.model, session.origin?.kind === 'discussion');
    if (!ref) throw new AppError('INVALID_MODEL', 'Choose a model from the list', 400);
    if (session.origin?.kind === 'discussion') {
      const current = chatModelRef(session.model, true);
      const effort = parseNativeModelSelection(patch.model).params.effort;
      if (!current || current.backendId !== ref.backendId || current.profileId !== ref.profileId) throw new AppError('DISCUSSION_PROVIDER_UNAVAILABLE', 'A side chat keeps its provider', 409);
      if (!gatewayProtocol(ref.backendId)) {
        const profile = this.options.catalog.validateProfile(ref.backendId, ref.profileId);
        if (!this.options.catalog.discussionRunner(profile)) throw new AppError('DISCUSSION_PROVIDER_UNAVAILABLE', 'The model provider is unavailable for side chats', 409);
        const model = await this.options.catalog.validateDiscussionModel(profile, current.model, ref.model);
        return { ...mode, model: chatModelValue({ ...ref, model }) };
      }
      if (effort && effort !== 'default' && !gatewayEfforts(gatewayProtocol(ref.backendId)!).includes(effort as ChatEffort)) throw new AppError('INVALID_MODEL_PARAMETER', 'Unsupported reasoning effort');
      await this.endpoint(ref, true);
      ref.search = false;
    } else await auxiliaryEndpoint(ref, this.options.gatewayProfiles);
    return { ...mode, model: chatSelection(ref) };
  }

  transcript(host: NativeBackendHost, session: Session): TranscriptSource {
    return new ChatTranscriptSource(session.id, () => host.getSession(session.id).nativeSessionId ?? session.id, this.file(session.id), this.live);
  }

  private async readContextTranscript(_host: NativeBackendHost, session: Session, _profile: NativeBackendProfileConfig, options: { maxBytes: number; signal: AbortSignal }) {
    const records = await readContextRecords(this.file(session.id), options);
    return records.flatMap(record => recordEvents(session.id, record))
      .filter(event => event.type === 'user_message_chunk' || event.type === 'agent_message_chunk');
  }

  private async readShareTranscript(_host: NativeBackendHost, session: Session, options: NativeShareReadOptions = {}): Promise<NativeShareTranscript> {
    const records = await readRecordsAsync(this.file(session.id), options.signal, true);
    return { events: activeRecordsOf(records).flatMap(record => recordEvents(session.id, record)), subagents: [] };
  }

  interaction(): NativeInteraction | undefined { return undefined; }

  status(_host: NativeBackendHost, session: Session): NativeStatus {
    const map = this.live.get(session.id);
    if (!map || map.size === 0) return { phase: 'idle', ...(session.model ? { model: session.model } : {}) };
    const first = map.values().next().value!;
    return {
      phase: 'busy',
      activeTurnId: first.runId,
      activeTurn: { nativeSessionId: session.nativeSessionId ?? session.id, turnId: first.turnId, ownerRunId: first.runId },
      ...(session.model ? { model: session.model } : {}),
    };
  }

  subscribe(_host: NativeBackendHost, _session: Session, _profile: NativeBackendProfileConfig, _listener: (message: NativeControlMessage) => void): () => void {
    // Status goes out through `host.emit` as it changes; there is no provider to follow.
    return () => undefined;
  }

  async dispose(_host: NativeBackendHost, sessionId: string): Promise<void> {
    this.disposing.add(sessionId);
    try {
      clearTimeout(this.drafts.get(sessionId));
      this.drafts.delete(sessionId);
      for (;;) {
        const map = this.live.get(sessionId);
        const lives = map ? [...map.values()] : [];
        for (const live of lives) live.abort.abort();
        const summary = this.summaries.get(sessionId);
        summary?.abort.abort();
        if (lives.length === 0 && !summary) break;
        await Promise.all([...lives.map(live => live.done), summary?.done]);
      }
    } finally {
      this.disposing.delete(sessionId);
    }
  }

  async close(): Promise<void> {
    this.lifetime.abort();
    for (const timer of this.drafts.values()) clearTimeout(timer);
    this.drafts.clear();
    this.treeListeners.clear();
    const open: LiveStream[] = [];
    for (const map of this.live.values()) {
      for (const live of map.values()) {
        live.abort.abort();
        open.push(live);
      }
    }
    await Promise.all([...open.map(live => live.done), ...[...this.summaries.values()].map(summary => summary.done)]);
  }
}

/** The directory of the project that holds every quick chat; nothing is ever written there. */
export function chatProjectCwd(stateDir: string): string { return join(stateDir, 'quick-chat'); }
