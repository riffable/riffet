import { AGENT_CALL_BUDGET, SERVER_BUDGET } from '../../../../../packages/contracts/src/budgets.js';
import { captureTranscriptFile, inheritedBytes, transcriptChunks } from '../shared/transcript-file.js';
import { rm } from 'node:fs/promises';
import { canonicalPathSync } from '@riffet/plugin-api/kit';
import { contextTranscriptRows, projectTranscript, type Projection } from '../shared/context-transcript.js';
import { NATIVE_MODEL_API_PROTOCOLS } from '../../../../../packages/contracts/src/index.js';
import type {
  ModelInfo, NativeBackendCapabilities, NativeBackendId, NativeInteraction,
  NativeInteractionResult, NativeSlashItem, NativeStatus, Project, Run, Session,
} from '../../../../../packages/contracts/src/index.js';
import { hasCompletedLaterRun } from '../input-release.js';
import { AppError } from '../../errors.js';
import type { TranscriptSource } from '../../journal/ingest.js';
import type { UsageEntry, UsageTranscript } from '../../../../../packages/plugin-api/src/kit/stats.js';
import type { CliVersionRange } from '../shared/cli-version.js';
import type {
  NativeBackendAvailability, NativeBackendConfigurePatch, NativeBackendConfigureResult, NativeBackendDriver, NativeBackendHost,
  NativeBackendOpenResult, NativeBackendProfileConfig, NativeBackendSendRequest, NativeBackendTraits, NativeControlMessage,
  NativeDriverExternal, NativeFork, NativeShareReadOptions, NativeShareTranscript,
  NativeDriverStored,
  NativeDriverExtensions,
} from '../types.js';
import { PiExternalSessions, collectOwnPiPanePids } from './external.js';
import { findPiTranscript, forkPiTranscript, piEntryUsage, piMessageRole, parsePiEntries, readPiTranscript, validatePiSessionId, type PiEntry } from './history.js';
import { parseNativeModelSelection } from '../shared/model-selection.js';
import { splitModel } from './runtime-shared.js';
import { streamPiDiscussion } from './discussion.js';
import { invalidatePiModels, listPiModels, listPiSlashItems, piDefaultModel, piProfileAgentDir, probePiCli, PI_MINIMUM_VERSION } from './models.js';
import { projectPiChain } from './projection.js';
import { closePiRuntime, getPiRuntime, quiescePiRuntime } from './runtime.js';
import { piCustomEndpoint, piProviderId } from './provider.js';
import { PI_EXTENSION_LAYOUT } from './extensions-layout.js';

const BACKEND_ID: NativeBackendId = 'pi';
const PROFILE_ID = 'local';

const contextContent = { '': true, '*': { type: true, text: true, mimeType: true } } as const;
const contextTree = {
  type: true, id: true, parentId: true, timestamp: true, cwd: true,
  display: true, customType: true, message: { role: true },
} satisfies Record<string, Projection>;
const contextBodies = { content: contextContent, message: { role: true, content: contextContent } } satisfies Record<string, Projection>;

function envValue(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value || undefined;
}

function defaultProfile(): NativeBackendProfileConfig {
  const config: Record<string, unknown> = {
    ...(envValue('PI_CLI') ? { executable: envValue('PI_CLI') } : {}),
    ...(envValue('PI_MODEL') ? { defaultModel: envValue('PI_MODEL') } : {}),
    ...(envValue('PI_CODING_AGENT_DIR') ? { configDir: envValue('PI_CODING_AGENT_DIR') } : {}),
  };
  return { id: PROFILE_ID, backendId: BACKEND_ID, name: 'pi', isDefault: true, config };
}

/** Riffet submits one managed turn at a time, while Pi can accept input from its own terminal. */
export const PI_TRAITS: NativeBackendTraits = {
  acceptsInputWhileBusy: false,
  untaggedEcho: false,
  offlineMayBeRunning: true,
  survivesRestart: true,
  screenDialogs: false,
  resumesByNativeId: true,
  riffetTools: true,
  mcpToolTimeoutSeconds: AGENT_CALL_BUDGET.mcpToolTimeoutSeconds,
  rereadsProfile: true,
  profileSettings: { modelInputModalities: true, modelContextWindows: true, apiProtocols: NATIVE_MODEL_API_PROTOCOLS },
};

/** The Pi release range supported by this adapter. */
export const PI_CLI_VERSIONS: CliVersionRange = { minimum: PI_MINIMUM_VERSION, testedThrough: '1.10.0' };

const PI_USAGE_TOTALS = {
  input: true, output: true, cacheRead: true, cacheWrite: true, totalTokens: true,
  cost: { '': true, total: true, input: true, output: true, cacheRead: true, cacheWrite: true },
} as const;

const PI_USAGE_PROJECTION = {
  type: true, id: true, parentId: true, timestamp: true, version: true,
  provider: true, modelId: true, usage: PI_USAGE_TOTALS,
  message: { provider: true, model: true, usage: PI_USAGE_TOTALS },
} as const;

/** The provider/model an assistant entry recorded, when it names one. */
function modelOf(entry: PiEntry): string | undefined {
  const message = entry.message;
  if (!message || typeof message !== 'object' || Array.isArray(message)) return undefined;
  const value = message as Record<string, unknown>;
  const provider = typeof value.provider === 'string' ? value.provider : undefined;
  const model = typeof value.model === 'string' ? value.model : undefined;
  return provider && model ? `${provider}/${model}` : model;
}

/** The Pi coding agent, running its interactive CLI in the conversation's terminal. */
export class PiBackendAdapter implements NativeBackendDriver {
  readonly extensions: NativeDriverExtensions = {
    layout: () => PI_EXTENSION_LAYOUT,
  };
  readonly stored: NativeDriverStored = {
    readOnly: true,
    usage: (host, session, profile, known, signal) => this.usageTranscript(host, session, profile, known, signal),
    context: (host, session, profile, options) => this.readContextTranscript(host, session, profile, options),
    share: (host, session, profile, options) => this.readShareTranscript(host, session, profile, options),
  };
  private readonly externalSessions = new PiExternalSessions();
  private readonly externalFollows = new Set<() => void>();
  readonly external: NativeDriverExternal = {
    list: async (host, profile, options) => this.externalSessions.list(profile, await collectOwnPiPanePids(host, getPiRuntime(host, this.stateDir).activePids()), options),
    holder: async (host, profile, id) => this.externalSessions.holder(profile, await collectOwnPiPanePids(host, getPiRuntime(host, this.stateDir).activePids()), id),
    terminalLaunch: (_host, session, project, profile) => this.externalSessions.terminalLaunch(session, project, profile, this.stateDir),
    resumeCommand: (session, profile) => this.externalSessions.resumeCommand(session, profile),
    follow: (host, session, profile) => {
      const stop = this.externalSessions.follow(host, session, profile, () => {
        getPiRuntime(host, this.stateDir).wakeSession(session.id);
      });
      const dispose = () => {
        this.externalFollows.delete(dispose);
        stop();
      };
      this.externalFollows.add(dispose);
      return dispose;
    },
  };
  readonly id = BACKEND_ID;
  readonly label = 'pi';
  readonly traits = PI_TRAITS;
  readonly cliVersions = PI_CLI_VERSIONS;

  private readonly stateDir?: string;

  constructor(options: { stateDir?: string } = {}) {
    this.stateDir = options.stateDir;
  }

  profiles(_host: NativeBackendHost): NativeBackendProfileConfig[] { return [defaultProfile()]; }

  continuationKey(profile: NativeBackendProfileConfig): string { return canonicalPathSync(piProfileAgentDir(profile)); }

  capabilities(_host: NativeBackendHost, _profile: NativeBackendProfileConfig): NativeBackendCapabilities {
    return {
      backendId: BACKEND_ID,
      label: this.label,
      modes: [{ id: 'agent', label: 'Agent' }],
      permissions: [],
      interactionTransport: 'terminal',
      supportsResume: true,
      supportsInterrupt: true,
      supportsSteer: false,
      supportsHistory: true,
      supportsModelSelection: true,
      supportsModeSelection: false,
      supportsPermissionSelection: false,
      supportsTerminal: true,
      supportsPrewarm: false,
      supportsSessionReferences: true,
      slashPolicy: { unknown: 'reject', result: 'conversation' },
      slashCommands: [],
      inlineSkills: false,
    };
  }

  async available(_host: NativeBackendHost, profile: NativeBackendProfileConfig): Promise<NativeBackendAvailability> {
    return await probePiCli(profile);
  }

  normalizeModel(model: string, profile?: NativeBackendProfileConfig): string {
    return profile && piCustomEndpoint(profile) ? model.trim().replace(new RegExp(`^${piProviderId(profile)}/`), '') : model.trim();
  }

  async resolveDiscussionModel(profile: NativeBackendProfileConfig, selection: string, confirmed?: string): Promise<string | undefined> {
    const custom = piCustomEndpoint(profile);
    const value = selection.trim() || confirmed || (custom ? await piDefaultModel(profile) : undefined);
    if (!value) return undefined;
    const requested = parseNativeModelSelection(value);
    if (!requested.model) return undefined;
    if (custom) return value;
    const chosen = splitModel(requested.model);
    const last = parseNativeModelSelection(confirmed);
    const reported = splitModel(last.model);
    if (reported.provider && reported.modelId === chosen.modelId && (!chosen.provider || chosen.provider === reported.provider)) {
      // An unqualified selection can name several authenticated providers. The actual dispatch identifies which one answered.
      const options = value.slice(requested.model.length) || confirmed!.slice(last.model.length);
      return last.model + options;
    }
    if (chosen.provider) return chosen.modelId ? value : undefined;
    const models = await listPiModels(profile);
    const matches = models.filter(item => {
      const listed = splitModel(item.value);
      return listed.provider && listed.modelId === chosen.modelId;
    });
    return matches.length === 1 ? matches[0]!.value + value.slice(requested.model.length) : undefined;
  }

  discussionModelScope(profile: NativeBackendProfileConfig, model: string): string {
    if (piCustomEndpoint(profile)) return 'profile';
    const id = parseNativeModelSelection(model).model;
    const provider = splitModel(id).provider;
    return provider ? `provider:${provider}` : `model:${id}`;
  }

  readonly streamDiscussion: NonNullable<NativeBackendDriver['streamDiscussion']> = (_host, profile, request) =>
    streamPiDiscussion(profile, request);

  validateNativeSessionId(value: string): void { validatePiSessionId(value); }

  async openOrResume(host: NativeBackendHost, session: Session, project: Project, profile: NativeBackendProfileConfig): Promise<NativeBackendOpenResult> {
    return await host.withSessionLock(session.id, async () =>
      await getPiRuntime(host, this.stateDir).open(host.getSession(session.id), project, profile));
  }

  /** The Bridge reports prompt boundaries directly. Pi owns the actions in its TUI. */
  endorsesScreenDialog(): boolean { return false; }

  async send(host: NativeBackendHost, request: NativeBackendSendRequest): Promise<void> {
    await host.withSessionLock(request.session.id, async () => {
      await getPiRuntime(host, this.stateDir).send({
        session: host.getSession(request.session.id),
        project: request.project,
        profile: request.profile,
        commandId: request.commandId,
        runId: request.runId,
        input: request.input,
        config: request.config,
        isCancelled: () => host.isRunCancelled(request.runId),
        commitDispatchFence: request.commitDispatchFence,
      });
    });
  }

  requestInterrupt(host: NativeBackendHost, session: Session): void {
    getPiRuntime(host, this.stateDir).requestInterrupt(session.id);
  }

  async canReleaseInput(host: NativeBackendHost, session: Session, _profile: NativeBackendProfileConfig, run: Run): Promise<boolean> {
    return getPiRuntime(host, this.stateDir).canReleaseInput(session, run);
  }

  async canReleaseAfterLaterTurn(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig, run: Run): Promise<boolean> {
    return await this.canReleaseInput(host, session, profile, run) && hasCompletedLaterRun(host, session, run);
  }

  async interrupt(host: NativeBackendHost, session: Session, _profile?: NativeBackendProfileConfig, options?: { beforeWrite?: () => void; onAccepted?: (target: { nativeSessionId: string; turnId: string }) => void }): Promise<void> {
    await getPiRuntime(host, this.stateDir).interrupt(session, options?.beforeWrite, options?.onAccepted);
  }

  async respond(host: NativeBackendHost): Promise<NativeInteractionResult> {
    return getPiRuntime(host, this.stateDir).respond();
  }

  async configure(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig, patch: NativeBackendConfigurePatch): Promise<NativeBackendConfigureResult> {
    if (patch.mode !== undefined && patch.mode !== 'agent') throw new AppError('NATIVE_MODE_UNSUPPORTED', 'pi runs in agent mode only.', 400);
    if (patch.approval !== undefined) throw new AppError('NATIVE_APPROVAL_UNSUPPORTED', 'pi has no approval selector.', 400);
    const model = patch.model === undefined ? undefined : this.normalizeModel(patch.model);
    return await host.withSessionLock(session.id, async () => {
      await getPiRuntime(host, this.stateDir).configure(host.getSession(session.id), host.getProject(session.projectId), profile, { ...patch, ...(model !== undefined ? { model } : {}) });
      return {
        ...(model !== undefined ? { model } : {}),
        ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
      };
    });
  }

  async rename(host: NativeBackendHost, session: Session): Promise<void> {
    await getPiRuntime(host, this.stateDir).rename(session);
  }

  async slashItems(_host: NativeBackendHost, project: Project | undefined, profile: NativeBackendProfileConfig): Promise<NativeSlashItem[]> {
    return await listPiSlashItems(profile, project?.cwd);
  }

  async listModels(host: NativeBackendHost, _project: Project | undefined, profile: NativeBackendProfileConfig, session?: Session): Promise<ModelInfo[]> {
    if (piCustomEndpoint(profile)) return await listPiModels(profile);
    if (session) {
      try {
        const project = host.getProject(session.projectId);
        return await getPiRuntime(host, this.stateDir).listModels(session, project, profile);
      } catch { /* fall back to the files pi reads anyway */ }
    }
    try {
      return await listPiModels(profile);
    } catch {
      const fallback = typeof profile.config.defaultModel === 'string' ? profile.config.defaultModel : undefined;
      return fallback ? [{ value: fallback, name: fallback, configOptions: [] }] : [];
    }
  }

  invalidateModels(): void { invalidatePiModels(); }

  transcript(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig): TranscriptSource {
    return getPiRuntime(host, this.stateDir).transcriptSource(session, profile);
  }

  private async readContextTranscript(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig, options: { maxBytes: number; signal: AbortSignal }) {
    if (!session.nativeSessionId) return [];
    const file = await findPiTranscript(session.nativeSessionId, host.getProject(session.projectId).cwd, typeof profile.config.configDir === 'string' ? profile.config.configDir : undefined, options.signal);
    if (!file) throw new AppError('SESSION_REFERENCE_UNAVAILABLE', 'The native history file is unavailable', 409);
    const stamp = await captureTranscriptFile(file);
    const readOptions = { ...options, stamp };
    const budget = { bytes: 0, rows: 0 };
    const rows: Array<Record<string, unknown>> = [], lineOf = new Map<string, number>();
    for await (const { row, line } of contextTranscriptRows(file, contextTree, readOptions, budget, row => typeof row.id === 'string')) {
      rows.push(row);
      lineOf.set(row.id as string, line);
    }
    const transcript = parsePiEntries(rows, file, session.nativeSessionId);
    if (transcript.chain[0]?.parentId) throw new AppError('SESSION_REFERENCE_UNAVAILABLE', 'The pi conversation history is missing a parent message', 409);
    // Pi tool results also store their output in `content[].text`. Select on the complete branch
    // and message role before decoding text, including when the role follows content in a row.
    const visible = new Map<number, PiEntry>();
    for (const entry of transcript.chain) {
      const role = piMessageRole(entry);
      const line = lineOf.get(entry.id);
      if (line !== undefined && (role === 'user' || role === 'assistant' || (role === 'custom' && entry.display === true))) visible.set(line, entry);
    }
    if (!visible.size) { options.signal.throwIfAborted(); return []; }
    for await (const { row, line } of contextTranscriptRows(file, line => visible.has(line) ? contextBodies : undefined, readOptions, budget)) {
      const entry = visible.get(line)!;
      entry.message = row.message;
      entry.content = row.content;
    }
    options.signal.throwIfAborted();
    return projectPiChain(transcript, { sessionId: session.id, unbounded: true }, false)
      .filter(event => event.type === 'user_message_chunk' || event.type === 'agent_message_chunk');
  }

  /** A frozen export reads pi's own file only; it never starts the conversation. */
  private async readShareTranscript(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig, options: NativeShareReadOptions = {}): Promise<NativeShareTranscript> {
    options.signal?.throwIfAborted();
    if (!session.nativeSessionId) return { events: [], subagents: [] };
    const cwd = host.getProject(session.projectId).cwd;
    const file = await findPiTranscript(session.nativeSessionId, cwd, typeof profile.config.configDir === 'string' ? profile.config.configDir : undefined, options.signal);
    options.signal?.throwIfAborted();
    if (!file) throw new AppError('SHARE_HISTORY_UNAVAILABLE', 'The pi conversation history file does not exist', 409);
    const inherited = inheritedBytes(session, session.nativeSessionId);
    const transcript = await readPiTranscript(file, session.nativeSessionId, { share: true, messagesOnly: options.messagesOnly, signal: options.signal, ...(inherited ? { inheritedBytes: inherited } : {}) });
    options.signal?.throwIfAborted();
    if (!inherited && transcript.chain[0]?.parentId) throw new AppError('SHARE_HISTORY_UNAVAILABLE', 'The pi conversation history is missing a parent message', 409);
    const events = projectPiChain(transcript, { sessionId: session.id, unbounded: true }, entryId => {
      const runId = host.findRunIdByNativeMessage(session.id, `msg:${entryId}`);
      return runId ? { runId } : undefined;
    });
    return { events, subagents: [] };
  }

  /** Settled provider requests from pi's stored transcript, for the statistics backfill. */
  private async usageTranscript(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig, known?: string, signal?: AbortSignal): Promise<UsageTranscript | undefined> {
    signal?.throwIfAborted();
    if (!session.nativeSessionId) return known === 'none' ? undefined : { generation: 'none', entries: [] };
    const file = await findPiTranscript(session.nativeSessionId, host.getProject(session.projectId).cwd, typeof profile.config.configDir === 'string' ? profile.config.configDir : undefined, signal);
    if (!file) return known === 'none' ? undefined : { generation: 'none', entries: [] };
    const stamp = await captureTranscriptFile(file);
    signal?.throwIfAborted();
    const generation = `pi:${stamp.dev}:${stamp.ino}:${stamp.size}:${stamp.mtimeMs}:${stamp.ctimeMs}`;
    if (generation === known) return undefined;
    const rows: Record<string, unknown>[] = [];
    let bytes = 0;
    // A fork's copy of its source is the source's usage, counted there.
    const start = inheritedBytes(session, session.nativeSessionId, stamp.size);
    for await (const result of projectTranscript(transcriptChunks(file, { stamp, start, signal, allowAppend: true }), PI_USAGE_PROJECTION)) {
      bytes += result.bytes;
      if (result.overflow || bytes > SERVER_BUDGET.backgroundReadBytes || rows.length >= SERVER_BUDGET.transcriptIndexEntries) {
        throw new AppError('NATIVE_HISTORY_TOO_LARGE', 'The pi usage index exceeds its budget', 413);
      }
      rows.push(result.row);
    }
    const transcript = parsePiEntries(rows, file, session.nativeSessionId);
    const entries: UsageEntry[] = [];
    for (const entry of transcript.entries) {
      signal?.throwIfAborted();
      const usage = piEntryUsage(entry);
      if (!usage) continue;
      const runId = host.findRunIdByNativeMessage(session.id, `msg:${entry.id}`);
      const model = modelOf(entry) ?? transcript.model;
      const at = Date.parse(entry.timestamp);
      entries.push({
        ...(runId ? { runId } : {}),
        usage: {
          stepId: `pi:${entry.id}`,
          ...(model ? { model } : {}),
          ...(Number.isFinite(at) ? { endedAt: at } : {}),
          inputTokens: usage.input,
          outputTokens: usage.output,
          cacheReadTokens: usage.cacheRead,
          cacheWriteTokens: usage.cacheWrite,
          tokenSource: 'provider',
        },
      });
    }
    return { generation, entries };
  }

  interaction(): NativeInteraction | undefined { return undefined; }

  configWait(session: Session, host?: NativeBackendHost) {
    if (!session.configPending || !host) return undefined;
    return getPiRuntime(host, this.stateDir).configWait(session);
  }

  status(host: NativeBackendHost, session: Session): NativeStatus {
    return getPiRuntime(host, this.stateDir).status(session);
  }

  subscribe(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig, listener: (message: NativeControlMessage) => void): () => void {
    return getPiRuntime(host, this.stateDir).subscribe(session, host.getProject(session.projectId), profile, listener);
  }

  async dispose(host: NativeBackendHost, sessionId: string): Promise<void> {
    await getPiRuntime(host, this.stateDir).dispose(sessionId);
  }

  async forkSession(
    host: NativeBackendHost,
    source: Session,
    targetProject: Project,
    profile: NativeBackendProfileConfig,
    options: { upToRunId?: string; upToNativeTurnId?: string; upToNativeMessageId?: string },
  ): Promise<NativeFork | undefined> {
    if (!source.nativeSessionId) return undefined;
    if (options.upToRunId && !options.upToNativeTurnId && !options.upToNativeMessageId) return undefined;
    const sourceProject = host.getProject(source.projectId);
    const sessionDir = typeof profile.config.configDir === 'string' ? profile.config.configDir : undefined;
    const forked = await forkPiTranscript(source.nativeSessionId, sourceProject.cwd, targetProject.cwd, {
      ...(sessionDir ? { sessionDir } : {}),
      ...(options.upToNativeTurnId ? { upToNativeTurnId: options.upToNativeTurnId } : {}),
      ...(options.upToNativeMessageId ? { upToNativeMessageId: options.upToNativeMessageId } : {}),
    });
    return forked ? { nativeSessionId: forked.nativeSessionId, inheritedBytes: forked.bytes, cleanup: () => rm(forked.path, { force: true }).catch(() => undefined) } : undefined;
  }

  quiesce(host: NativeBackendHost): void { quiescePiRuntime(host); }

  async close(host: NativeBackendHost): Promise<void> {
    for (const stop of [...this.externalFollows]) stop();
    this.externalFollows.clear();
    this.externalSessions.clear();
    await closePiRuntime(host);
  }
}
