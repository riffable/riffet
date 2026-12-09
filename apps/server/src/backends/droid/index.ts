import { resolve } from 'node:path';
import { contextTranscriptRows, type Projection } from '../shared/context-transcript.js';
import { captureTranscriptFile } from '../shared/transcript-file.js';
import { parseNativeModelSelection } from '../shared/model-selection.js';
import { streamDroidDiscussion } from './discussion.js';
import { queryDirectory } from '../shared/query-directory.js';
import { AGENT_CALL_BUDGET } from '../../../../../packages/contracts/src/index.js';
import type {
  ModelInfo, NativeBackendCapabilities, NativeBackendId, NativeInteraction,
  NativeInteractionResponse, NativeInteractionResult, NativeSlashItem, NativeStatus, Project, Run, Session,
} from '../../../../../packages/contracts/src/index.js';
import { hasCompletedLaterRun } from '../shared/input-release.js';
import { AppError } from '../../errors.js';
import type { TranscriptSource } from '../../journal/ingest.js';
import { readDroidShare } from '../shared/share-read.js';
import type {
  NativeBackendAvailability, NativeBackendConfigurePatch, NativeBackendConfigureResult, NativeBackendDriver, NativeBackendHost,
  NativeBackendOpenResult, NativeBackendProfileConfig, NativeBackendSendRequest, NativeBackendTraits, NativeControlMessage, NativeDriverExternal, NativeShareReadOptions,
  NativeDriverStored,
} from '../types.js';
import { DroidExternalSessions } from './external.js';
import { isDroidPrompt, isHiddenMessage, type DroidMessage } from './events.js';
import { droidSessionsRoot, findDroidTranscript, parseDroidEntries, projectDroidChain, validateDroidSessionId } from './history.js';
import { closeDroidRuntime, DROID_AUTONOMY_LEVELS, DROID_MODES, getDroidRuntime, listDroidModels, listDroidSlashItems, probeDroidCli } from './runtime.js';
import type { CliVersionRange } from '../shared/cli-version.js';

const BACKEND_ID: NativeBackendId = 'droid';
const PROFILE_ID = 'local';

const contextTree = {
  type: true, id: true, parentId: true, timestamp: true, seq: true,
  message: { role: true, visibility: true, content: { '*': { type: true } } },
} satisfies Record<string, Projection>;
const contextBodies = {
  message: { content: { '*': { type: true, text: true, mediaType: true, mimeType: true, source: { media_type: true } } } },
} satisfies Record<string, Projection>;

function envValue(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value || undefined;
}

function defaultProfile(): NativeBackendProfileConfig {
  const config: Record<string, unknown> = {
    ...(envValue('DROID_CLI') ? { executable: envValue('DROID_CLI') } : {}),
    ...(envValue('DROID_MODEL') ? { defaultModel: envValue('DROID_MODEL') } : {}),
    ...(envValue('FACTORY_API_KEY') ? { apiKey: envValue('FACTORY_API_KEY') } : {}),
  };
  return { id: PROFILE_ID, backendId: BACKEND_ID, name: 'Droid', isDefault: true, config };
}

/** Factory's Droid, driven through `droid exec --input-format stream-jsonrpc` with one process per conversation. */
export const DROID_TRAITS: NativeBackendTraits = {
  offlineMayBeRunning: true,
  riffetTools: true,
  mcpToolTimeoutSeconds: AGENT_CALL_BUDGET.mcpToolTimeoutSeconds,
};

/**
 * The help probe gates `stream-jsonrpc`. 1.21.1 has been exercised through Riffet's queued sends,
 * targeted interrupt, and recovery of a conversation created by 1.6.0.
 */
export const DROID_CLI_VERSIONS: CliVersionRange = { testedThrough: '1.21.1' };

export class DroidBackendAdapter implements NativeBackendDriver {
  readonly stored: NativeDriverStored = {
    readOnly: true,
    context: (host, session, profile, options) => this.readContextTranscript(host, session, profile, options),
    share: (host, session, profile, options) => this.readShareTranscript(host, session, profile, options),
  };
  private readonly externalSessions = new DroidExternalSessions();
  private readonly externalFollows = new Set<() => void>();
  readonly external: NativeDriverExternal = {
    list: (host, profile, options) => this.externalSessions.list(profile, getDroidRuntime(host).activePids(), options),
    holder: (host, profile, id) => this.externalSessions.holder(profile, getDroidRuntime(host).activePids(), id),
    terminalLaunch: (_host, session, project, profile) => this.externalSessions.terminalLaunch(session, project, profile),
    resumeCommand: (session, profile) => this.externalSessions.resumeCommand(session, profile),
    follow: (host, session) => {
      const stop = this.externalSessions.follow(host, session, () => {
        getDroidRuntime(host).wakeSession(session.id);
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
  readonly label = 'Droid';
  readonly traits = DROID_TRAITS;
  readonly cliVersions = DROID_CLI_VERSIONS;

  profiles(_host: NativeBackendHost): NativeBackendProfileConfig[] { return [defaultProfile()]; }

  continuationKey(): string { return resolve(droidSessionsRoot()); }

  capabilities(_host: NativeBackendHost, _profile: NativeBackendProfileConfig): NativeBackendCapabilities {
    return {
      backendId: BACKEND_ID,
      label: this.label,
      modes: [
        { id: 'agent', label: 'Agent', description: 'Works on the task directly' },
        { id: 'spec', label: 'Spec', description: 'Writes a spec first and asks you to approve it before changing anything' },
      ],
      permissions: [
        { id: 'off', label: 'Ask first', description: 'Reads freely; asks before every edit and command' },
        { id: 'low', label: 'Auto (Low)', description: 'Edits files and runs read-only commands without asking' },
        { id: 'medium', label: 'Auto (Medium)', description: 'Also runs reversible commands, such as installs and local git' },
        { id: 'high', label: 'Auto (High)', description: 'Runs every command without asking, including irreversible ones' },
      ],
      defaultMode: 'agent',
      defaultPermission: 'medium',
      interactionTransport: 'protocol',
      supportsResume: true,
      supportsInterrupt: true,
      // The native RPC cancels the session, without an expected-turn parameter.
      supportsTargetedStop: false,
      supportsHistory: true,
      supportsModelSelection: true,
      supportsModeSelection: true,
      supportsPermissionSelection: true,
      supportsTerminal: false,
      profileFields: { executablePlaceholder: 'droid', configDir: false },
      supportsPrewarm: false,
      supportsSessionReferences: true,
      slashCommands: [],
      inlineSkills: true,
    };
  }

  async available(_host: NativeBackendHost, profile: NativeBackendProfileConfig): Promise<NativeBackendAvailability> {
    return await probeDroidCli(profile);
  }

  normalizeModel(model: string): string {
    return model.trim();
  }

  resolveDiscussionModel(_profile: NativeBackendProfileConfig, selection: string, confirmed?: string): string | undefined {
    const value = selection.trim();
    if (!value) return confirmed || undefined;
    return confirmed && value === parseNativeModelSelection(confirmed).model ? confirmed : value;
  }

  discussionModelScope(_profile: NativeBackendProfileConfig, model: string): string {
    const id = parseNativeModelSelection(model).model;
    // Each BYOK entry has its own API endpoint and credentials, even inside the same Droid profile.
    return !id || id.startsWith('custom:') ? `model:${id}` : 'factory';
  }

  readonly streamDiscussion: NonNullable<NativeBackendDriver['streamDiscussion']> = (_host, profile, request) =>
    streamDroidDiscussion(profile, request);

  validateNativeSessionId(value: string): void { validateDroidSessionId(value); }

  async openOrResume(host: NativeBackendHost, session: Session, project: Project, profile: NativeBackendProfileConfig): Promise<NativeBackendOpenResult> {
    return getDroidRuntime(host).open(session, project, profile);
  }

  async send(host: NativeBackendHost, request: NativeBackendSendRequest): Promise<void> {
    await host.withSessionLock(request.session.id, async () => {
      await getDroidRuntime(host).send({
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
    getDroidRuntime(host).requestInterrupt(session.id);
  }

  async canReleaseInput(host: NativeBackendHost, session: Session, _profile: NativeBackendProfileConfig, run: Run): Promise<boolean> {
    return getDroidRuntime(host).canReleaseInput(session, run);
  }

  async canReleaseAfterLaterTurn(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig, run: Run): Promise<boolean> {
    return await this.canReleaseInput(host, session, profile, run) && hasCompletedLaterRun(host, session, run);
  }

  async interrupt(host: NativeBackendHost, session: Session, _profile?: NativeBackendProfileConfig, options?: { onAccepted?: (target: { nativeSessionId: string; turnId: string }) => void }): Promise<void> {
    await getDroidRuntime(host).interrupt(session, options?.onAccepted);
  }

  async respond(host: NativeBackendHost, session: Session, _profile: NativeBackendProfileConfig, response: NativeInteractionResponse): Promise<NativeInteractionResult> {
    return await getDroidRuntime(host).respond(session, response);
  }

  async configure(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig, patch: NativeBackendConfigurePatch): Promise<NativeBackendConfigureResult> {
    if (patch.mode !== undefined && !(DROID_MODES as readonly string[]).includes(patch.mode)) {
      throw new AppError('NATIVE_MODE_UNSUPPORTED', 'Droid supports the Agent and Spec modes.', 400);
    }
    if (patch.approval !== undefined && !(DROID_AUTONOMY_LEVELS as readonly string[]).includes(patch.approval)) {
      throw new AppError('INVALID_APPROVAL_MODE', 'Droid autonomy is one of off, low, medium or high.', 400);
    }
    const model = patch.model === undefined ? undefined : this.normalizeModel(patch.model);
    return await host.withSessionLock(session.id, async () => {
      await getDroidRuntime(host).configure(host.getSession(session.id), host.getProject(session.projectId), profile, { ...patch, ...(model !== undefined ? { model } : {}) });
      return {
        ...(model !== undefined ? { model } : {}),
        ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
        ...(patch.approval !== undefined ? { approval: patch.approval } : {}),
      };
    });
  }

  async rename(host: NativeBackendHost, session: Session): Promise<void> {
    await getDroidRuntime(host).rename(session);
  }

  async slashItems(_host: NativeBackendHost, project: Project | undefined, profile: NativeBackendProfileConfig): Promise<NativeSlashItem[]> {
    return await listDroidSlashItems(profile, await queryDirectory(project, profile));
  }

  async listModels(_host: NativeBackendHost, _project: Project | undefined, profile: NativeBackendProfileConfig): Promise<ModelInfo[]> {
    try {
      return await listDroidModels(profile);
    } catch {
      const fallback = typeof profile.config.defaultModel === 'string' ? profile.config.defaultModel : undefined;
      return fallback ? [{ value: fallback, name: fallback, configOptions: [] }] : [];
    }
  }

  transcript(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig): TranscriptSource {
    return getDroidRuntime(host).transcriptSource(session, profile);
  }

  private async readContextTranscript(host: NativeBackendHost, session: Session, _profile: NativeBackendProfileConfig, options: { maxBytes: number; signal: AbortSignal }) {
    if (!session.nativeSessionId) return [];
    const file = await findDroidTranscript(session.nativeSessionId, host.getProject(session.projectId).cwd, undefined, options.signal);
    if (!file) throw new AppError('SESSION_REFERENCE_UNAVAILABLE', 'The native history file is unavailable', 409);
    const readOptions = { ...options, stamp: await captureTranscriptFile(file), includeUnterminated: true };
    const budget = { bytes: 0, rows: 0 };
    const rows: Array<Record<string, unknown>> = [], lineOf = new Map<string, number>();
    for await (const { row, line } of contextTranscriptRows(file, contextTree, readOptions, budget, row => row.type === 'message')) {
      rows.push(row);
      if (typeof row.id === 'string') lineOf.set(row.id, line);
    }
    const transcript = parseDroidEntries(rows, file, session.nativeSessionId);
    const visible = new Map<number, DroidMessage>();
    for (const message of transcript.chain) {
      const line = lineOf.get(message.id);
      if (line !== undefined && (isDroidPrompt(message) || (message.role === 'assistant' && !isHiddenMessage(message)))) visible.set(line, message);
    }
    if (!visible.size) { options.signal.throwIfAborted(); return []; }
    for await (const { row, line } of contextTranscriptRows(file, index => visible.has(index) ? contextBodies : undefined, readOptions, budget)) {
      const content = (row.message as { content?: unknown } | undefined)?.content;
      if (Array.isArray(content)) visible.get(line)!.content = content;
    }
    options.signal.throwIfAborted();
    return projectDroidChain(transcript, { sessionId: session.id, unbounded: true }, false).flatMap(event => {
      if (event.type === 'agent_message_chunk') return [event];
      if (event.type !== 'user_message_chunk') return [];
      const id = (event.raw as { id?: unknown } | undefined)?.id;
      return typeof id === 'string' ? [{ ...event, nativeAliases: [id] }] : [event];
    });
  }

  private readShareTranscript(host: NativeBackendHost, session: Session, _profile: NativeBackendProfileConfig, options?: NativeShareReadOptions) {
    return readDroidShare(host, session, options);
  }

  interaction(host: NativeBackendHost, session: Session): NativeInteraction | undefined {
    return getDroidRuntime(host).interaction(session);
  }

  configWait(session: Session, host?: NativeBackendHost) {
    if (!session.configPending || !host) return undefined;
    return getDroidRuntime(host).configWait(session);
  }

  status(host: NativeBackendHost, session: Session): NativeStatus {
    return getDroidRuntime(host).status(session);
  }

  subscribe(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig, listener: (message: NativeControlMessage) => void): () => void {
    return getDroidRuntime(host).subscribe(session, host.getProject(session.projectId), profile, listener);
  }

  async dispose(host: NativeBackendHost, sessionId: string): Promise<void> {
    await getDroidRuntime(host).dispose(sessionId);
  }

  async terminateRuntime(host: NativeBackendHost, session: Session): Promise<void> {
    await getDroidRuntime(host).dispose(session.id, true);
  }

  async close(host: NativeBackendHost): Promise<void> {
    for (const stop of [...this.externalFollows]) stop();
    this.externalFollows.clear();
    this.externalSessions.clear();
    await closeDroidRuntime(host);
  }
}
