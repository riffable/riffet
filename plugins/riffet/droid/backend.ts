import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { AGENT_CALL_BUDGET, type LoadedExtensions, type ModelInfo, type NativeSlashItem, type NativeStatus } from '@contracts';
import {
  AGENT_PROTOCOL_VERSION, type AgentAvailability, type AgentBackend, type AgentCapabilities,
  type AgentConfigurePatch, type AgentConfigureResult, type AgentContext, type AgentExternal, type AgentHost,
  type AgentModelQuery, type AgentProfile, type AgentProjectView, type AgentReport, type AgentRunRef,
  type AgentSendRequest,
} from '@riffet/plugin-api/experimental/agent';
import { AppError, canonicalPathSync, parseNativeModelSelection, queryDirectory, type CliVersionRange } from '@riffet/plugin-api/kit';
import { streamDroidDiscussion } from './discussion.js';
import { DroidExternalSessions } from './external.js';
import { readDroidContext, readDroidShare } from './share-read.js';
import { droidSessionsRoot, validateDroidSessionId } from './history.js';
import { DroidRuntime, DROID_AUTONOMY_LEVELS, DROID_MODES, listDroidModels, listDroidSlashItems, probeDroidCli } from './runtime.js';
import { DROID_EXTENSION_LAYOUT } from './extensions.js';

const BACKEND_ID = 'droid';
const PROFILE_ID = 'local';

function envValue(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value || undefined;
}

function defaultProfile(): AgentProfile {
  const config: Record<string, unknown> = {
    ...(envValue('DROID_CLI') ? { executable: envValue('DROID_CLI') } : {}),
    ...(envValue('DROID_MODEL') ? { defaultModel: envValue('DROID_MODEL') } : {}),
    ...(envValue('FACTORY_API_KEY') ? { apiKey: envValue('FACTORY_API_KEY') } : {}),
  };
  return { id: PROFILE_ID, name: 'Droid', isDefault: true, config };
}

/** Factory's Droid, driven through `droid exec --input-format stream-jsonrpc` with one process per conversation. */
const DROID_TRAITS = {
  screenDialogs: false,
  offlineMayBeRunning: true,
  resumesByNativeId: true,
  riffetTools: true,
  mcpToolTimeoutSeconds: AGENT_CALL_BUDGET.mcpToolTimeoutSeconds,
} as const;

/**
 * The help probe gates `stream-jsonrpc`. 1.21.1 has been exercised through Riffet's queued sends,
 * targeted interrupt, and recovery of a conversation created by 1.6.0.
 */
export const DROID_CLI_VERSIONS: CliVersionRange = { testedThrough: '1.33.0' };

export class DroidBackend implements AgentBackend {
  readonly protocolVersion = AGENT_PROTOCOL_VERSION;
  readonly readOnlyHistory = true;
  readonly id = BACKEND_ID;
  readonly label = 'Droid';
  readonly traits = DROID_TRAITS;
  readonly cliVersions = DROID_CLI_VERSIONS;
  readonly readHistory = readDroidShare;
  readonly readContextHistory = readDroidContext;
  private readonly externalSessions = new DroidExternalSessions();
  private readonly externalFollows = new Set<() => void>();
  private runtime?: DroidRuntime;
  private closing?: Promise<void>;

  private runtimeFor(host: AgentHost): DroidRuntime {
    if (this.closing) throw new AppError('NATIVE_BACKEND_UNAVAILABLE', 'The Droid backend is closing', 503);
    return this.runtime ??= new DroidRuntime(host);
  }

  readonly external: AgentExternal = {
    list: (_host, profile, options) => this.externalSessions.list(profile, this.runtime?.activePids() ?? new Set(), options),
    holder: (_host, profile, id) => this.externalSessions.holder(profile, this.runtime?.activePids() ?? new Set(), id),
    terminalLaunch: (_host, { session, project, profile }) => this.externalSessions.terminalLaunch(session, project, profile),
    resumeCommand: (session, profile) => this.externalSessions.resumeCommand(session, profile),
    follow: (host, { session }) => {
      const stop = this.externalSessions.follow(host, session, () => {
        host.transcript.wake(session.id);
      });
      const dispose = () => {
        this.externalFollows.delete(dispose);
        stop();
      };
      this.externalFollows.add(dispose);
      return dispose;
    },
  };

  profiles(): AgentProfile[] { return [defaultProfile()]; }

  extensionLayout() { return DROID_EXTENSION_LAYOUT; }

  continuationKey(): string { return canonicalPathSync(droidSessionsRoot()); }

  capabilities(): AgentCapabilities {
    return {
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
      slashPolicy: { unknown: 'reject', planMode: 'spec' },
      slashCommands: [],
      inlineSkills: true,
    };
  }

  async available(_host: AgentHost, profile: AgentProfile): Promise<AgentAvailability> {
    return await probeDroidCli(profile);
  }

  async loadedExtensions(_host: AgentHost, project: AgentProjectView, _profile: AgentProfile): Promise<Pick<LoadedExtensions, 'mcp' | 'skills'>> {
    const readMcpFile = async (filePath: string): Promise<string[]> => {
      try {
        const parsed = JSON.parse(await readFile(filePath, 'utf8')) as { mcpServers?: Record<string, { disabled?: boolean; enabled?: boolean }> };
        const servers = parsed?.mcpServers && typeof parsed.mcpServers === 'object' ? parsed.mcpServers : {};
        return Object.entries(servers).flatMap(([name, value]) => {
          const trimmed = name.trim();
          return trimmed && value?.disabled !== true && value?.enabled !== false ? [trimmed] : [];
        });
      } catch {
        return [];
      }
    };
    const names = new Set<string>([
      ...(await readMcpFile(join(homedir(), '.factory', 'mcp.json'))),
      ...(await readMcpFile(join(project.cwd, '.factory', 'mcp.json'))),
    ]);
    return { mcp: [...names].map(name => ({ name })), skills: [] };
  }

  normalizeModel(model: string): string {
    return model.trim();
  }

  resolveDiscussionModel(_profile: AgentProfile, selection: string, confirmed?: string): string | undefined {
    const value = selection.trim();
    if (!value) return confirmed || undefined;
    return confirmed && value === parseNativeModelSelection(confirmed).model ? confirmed : value;
  }

  discussionModelScope(_profile: AgentProfile, model: string): string {
    const id = parseNativeModelSelection(model).model;
    // Each BYOK entry has its own API endpoint and credentials, even inside the same Droid profile.
    return !id || id.startsWith('custom:') ? `model:${id}` : 'factory';
  }

  readonly streamDiscussion: NonNullable<AgentBackend['streamDiscussion']> = (_host, profile, request) =>
    streamDroidDiscussion(profile, request);

  validateNativeSessionId(value: string): void { validateDroidSessionId(value); }

  async open(host: AgentHost, { session, project, profile }: AgentContext) {
    return this.runtimeFor(host).open(session, project, profile);
  }

  async send(host: AgentHost, request: AgentSendRequest): Promise<void> {
    const { session, project, profile } = request.context;
    await host.withSessionLock(session.id, async () => {
      await this.runtimeFor(host).send({
        session: await host.session(session.id),
        project,
        profile,
        commandId: request.commandId,
        runId: request.runId,
        input: request.input,
        config: request.config,
        isCancelled: () => host.isRunCancelled(request.runId),
        commitDispatchFence: binding => host.commitDispatchFence(request.runId, binding),
      });
    });
  }

  requestInterrupt(_host: AgentHost, sessionId: string): void {
    this.runtime?.requestInterrupt(sessionId);
  }

  async canReleaseInput(_host: AgentHost, { session }: AgentContext, run: AgentRunRef): Promise<boolean> {
    return this.runtime?.canReleaseInput(session, run) ?? false;
  }

  async canReleaseAfterLaterTurn(host: AgentHost, context: AgentContext, run: AgentRunRef): Promise<boolean> {
    return await this.canReleaseInput(host, context, run) && Boolean(await host.runs.hasCompletedLater?.(context.session.id, run.id));
  }

  readonly interrupt: NonNullable<AgentBackend['interrupt']> = async (host, { session }, options) => {
    await this.runtime?.interrupt(session, () => host.checkStopTarget(session.id), options?.onAccepted);
  };

  readonly respond: NonNullable<AgentBackend['respond']> = (host, { session }, response) =>
    this.runtimeFor(host).respond(session, response);

  async configure(host: AgentHost, { session, project, profile }: AgentContext, patch: AgentConfigurePatch): Promise<AgentConfigureResult> {
    if (patch.mode !== undefined && !(DROID_MODES as readonly string[]).includes(patch.mode)) {
      throw new AppError('NATIVE_MODE_UNSUPPORTED', 'Droid supports the Agent and Spec modes.', 400);
    }
    if (patch.approval !== undefined && !(DROID_AUTONOMY_LEVELS as readonly string[]).includes(patch.approval)) {
      throw new AppError('INVALID_APPROVAL_MODE', 'Droid autonomy is one of off, low, medium or high.', 400);
    }
    const model = patch.model === undefined ? undefined : this.normalizeModel(patch.model);
    return await host.withSessionLock(session.id, async () => {
      await this.runtimeFor(host).configure(await host.session(session.id), project, profile, { ...patch, ...(model !== undefined ? { model } : {}) });
      return {
        ...(model !== undefined ? { model } : {}),
        ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
        ...(patch.approval !== undefined ? { approval: patch.approval } : {}),
      };
    });
  }

  async rename(_host: AgentHost, { session }: AgentContext): Promise<void> {
    await this.runtime?.rename(session);
  }

  async slashItems(_host: AgentHost, project: AgentProjectView | undefined, profile: AgentProfile): Promise<NativeSlashItem[]> {
    return await listDroidSlashItems(profile, await queryDirectory(project, { backendId: this.id, id: profile.id }));
  }

  async listModels(_host: AgentHost, { profile }: AgentModelQuery): Promise<ModelInfo[]> {
    try {
      return await listDroidModels(profile);
    } catch {
      const fallback = typeof profile.config.defaultModel === 'string' ? profile.config.defaultModel : undefined;
      return fallback ? [{ value: fallback, name: fallback, configOptions: [] }] : [];
    }
  }

  transcriptSource(host: AgentHost, { session, project, profile }: AgentContext) {
    return this.runtimeFor(host).transcriptSource(session, project, profile);
  }

  async interaction(_host: AgentHost, { session }: AgentContext) {
    return this.runtime?.interaction(session);
  }

  configWait(_host: AgentHost, { session }: AgentContext) {
    if (!session.configPending) return undefined;
    return this.runtime?.configWait(session);
  }

  status(_host: AgentHost, { session }: AgentContext): NativeStatus {
    return this.runtime?.status(session) ?? { phase: 'idle' };
  }

  hasLiveRuntime(_host: AgentHost, sessionId: string): boolean {
    return this.runtime?.isRunning(sessionId) ?? false;
  }

  observe(host: AgentHost, { session, project, profile }: AgentContext, report: AgentReport): () => void {
    return this.runtimeFor(host).subscribe(session, project, profile, report);
  }

  async stop(_host: AgentHost, sessionId: string): Promise<void> {
    await this.runtime?.dispose(sessionId);
  }

  async terminateRuntime(_host: AgentHost, sessionId: string): Promise<void> {
    await this.runtime?.dispose(sessionId, true);
  }

  close(): Promise<void> {
    return this.closing ??= this.release();
  }

  private async release(): Promise<void> {
    for (const stop of this.externalFollows) stop();
    await this.runtime?.close();
    this.externalSessions.clear();
  }
}
