import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { LoadedExtensions, NativeInteractionResponse, NativeInteractionResult, NativeSlashItem, NativeStatus, NativeTurnTarget } from '@contracts';
import {
  canonicalPathSync,
  isCliMissing,
  parseVersion,
  redactSensitiveText,
  resolveCliExecutable,
  runProcess,
  samePath,
  scanSkillRoots,
  stripTerminalSequences,
  verifyTerminalInputRelease,
  versionAtLeast,
} from '@riffet/plugin-api/kit';
import {
  AGENT_PROTOCOL_VERSION, type AgentBackend, type AgentCapabilities, type AgentConfigurePatch, type AgentContext, type AgentDiscussionRequest, type AgentDispatchHold, type AgentExtensionLayout, type AgentExternal, type AgentHistoryOptions, type AgentHost,
  type AgentInterruptOutcome, type AgentModelQuery, type AgentOpenResult, type AgentProfile, type AgentProjectView, type AgentReport, type AgentRunRef, type AgentSendRequest, type AgentSessionView, type AgentStopOptions,
} from '@riffet/plugin-api/experimental/agent';
import { BRIDGE_PLUGIN } from './bridge.js';
import { readyComposer, sameInput } from './composer.js';
import { agyAppearanceTone, agyLaunchConfig, agyMode, agySelection, agySessionGeminiDir, agyToolPermission, parseAgyProfile } from './config.js';
import { streamAgyDiscussion } from './discussion.js';
import { AntigravityExternalSessions } from './external.js';
import { applyPendingRestart, queueConfiguration } from './config-queue.js';
import { interrupt, runtimeAction } from './control.js';
import { interactionOf } from './interactions.js';
import { attach } from './lifecycle.js';
import { open, RIFFET_MCP_TIMEOUT_SECONDS } from './launch.js';
import { mcpServerName } from './mcp-scope.js';
import { capabilities, extensionLayout } from './metadata.js';
import { listModels } from './models.js';
import { AGY_PROTOCOL_VERSION, AGY_STEER_MIN_VERSION, AGY_TESTED_VERSION, agyConversationId, agyRecord, composerInput, type AgyRecord } from './protocol.js';
import { interaction, respond } from './respond.js';
import { detach, idle, loadContext, nativeStatus, owned, sessionRoot, waiting, type Hub } from './runtime.js';
import { send } from './send.js';
import { claimAgySteer, steer, steerReceipts } from './steer.js';
import { AgySteerHookServer } from './steer-hooks.js';
import { scanStandingSkills, standingMcpServers } from './standing.js';
import { AntigravityTranscriptSource, agyStepIdentity, mapLiveSnapshot, readAgyHistory } from './transcript.js';

const READY_PATTERN = /\? for shortcuts|Antigravity|Gemini.*Flash/;

function agyStartupError(screen: string): string | undefined {
  const text = stripTerminalSequences(screen);
  if (READY_PATTERN.test(text)) return undefined;
  const line = text
    .split('\n')
    .map(entry => entry.trim())
    .find(entry =>
      /^(?:Cannot\b|Unable to\b|Failed\b|(?:\w*Error)(?:\s*\[[^\]]+\])?:|error:|Unauthorized\b|Forbidden\b|Not authenticated\b|Authentication (?:failed|required)\b|Login required\b|Please sign in\b|Invalid API key\b|API key\b.*(?:invalid|missing|expired|required))/i.test(
        entry,
      ),
    );
  if (!line) return undefined;
  return `Antigravity failed to start: ${redactSensitiveText(line).slice(0, 500)}`;
}

export class AntigravityBackend implements AgentBackend {
  readonly id = 'antigravity' as const;
  readonly label = 'Antigravity';
  readonly protocolVersion = AGENT_PROTOCOL_VERSION;
  readonly cliVersions = { minimum: AGY_PROTOCOL_VERSION, testedThrough: AGY_TESTED_VERSION };
  readonly readOnlyHistory = true;
  readonly traits = {
    survivesRestart: true,
    resumesByNativeId: true,
    offlineMayBeRunning: true,
    riffetTools: true,
    mcpToolTimeoutSeconds: RIFFET_MCP_TIMEOUT_SECONDS,
    relaunchesForPendingConfig: true,
    startsNewTopic: true,
    cachesModels: true,
    terminalName: 'Antigravity',
    consumesProtocols: ['google-generative-ai'] as const,
    profileSettings: { apiProtocols: ['google-generative-ai'] as const, managedConfigDir: true },
  };
  readonly launchEnv = {
    managed: ['GEMINI_API_KEY', 'GOOGLE_GEMINI_BASE_URL', 'AGY_CLI_DISABLE_AUTO_UPDATE'],
    secrets: ['GEMINI_API_KEY'],
  };
  readonly terminal = {
    title: 'Antigravity',
    ready: (screen: string) => READY_PATTERN.test(screen),
    startupError: (screen: string) => agyStartupError(screen),
  };
  private readonly discussions = new AbortController();
  private readonly externalSessions = new AntigravityExternalSessions();
  private readonly externalFollows = new Set<() => void>();
  private steerProbe?: { executable: string; at: number; supported: Promise<boolean> };
  readonly external: AgentExternal = {
    list: (host, profile, options) => this.externalSessions.list(host, profile, options),
    holder: (host, profile, nativeSessionId) => this.externalSessions.holder(host, profile, nativeSessionId),
    terminalLaunch: (host, context) => this.externalSessions.terminalLaunch(host, context),
    resumeCommand: (session, profile) => this.externalSessions.resumeCommand(session, profile),
    follow: (host, context) => {
      const stop = this.externalSessions.follow(host, context);
      const dispose = () => {
        this.externalFollows.delete(dispose);
        stop();
      };
      this.externalFollows.add(dispose);
      return dispose;
    },
  };
  private readonly hub: Hub;
  private readonly runtimes: Hub['runtimes'];

  constructor(options: { stateDir: string }) {
    this.hub = {
      stateDir: canonicalPathSync(options.stateDir),
      closed: false,
      runtimes: new Map(),
      attaching: new Map(),
      opening: new Map(),
      watchers: new Map(),
      lifecycle: new Map(),
      catalogs: new Map(),
      steerHooks: new AgySteerHookServer((id, nonce, payload, signal) => claimAgySteer(this.hub, id, nonce, payload, signal)),
      reopen: (host, context) => this.open(host, context),
    };
    this.runtimes = this.hub.runtimes;
  }

  profiles(): AgentProfile[] {
    return [{ id: 'default', name: 'Antigravity CLI', isDefault: true, config: {} }];
  }

  validateProfileConfig(config: Record<string, unknown>): void {
    parseAgyProfile(config);
  }

  validateNativeSessionId(id: string): void {
    agyConversationId(id);
  }

  normalizeModel(model: string): string {
    agySelection(model);
    return model.trim();
  }

  async capabilities(host: AgentHost, profile: AgentProfile): Promise<AgentCapabilities> {
    const executable = parseAgyProfile(profile.config).executable;
    if (this.steerProbe?.executable !== executable || Date.now() - this.steerProbe.at >= 60_000) {
      this.steerProbe = { executable, at: Date.now(), supported: this.probeCli(executable)
        .then(available => available.available && 'version' in available && versionAtLeast(available.version, AGY_STEER_MIN_VERSION))
        .catch(() => false) };
    }
    const supportsSteer = await this.steerProbe.supported;
    return {
      ...capabilities(),
      supportsSteer,
      ...(supportsSteer ? { steerCapabilities: { attachments: 'none' as const, skills: false, maxChars: 7000 } } : {}),
    };
  }

  extensionLayout(profile: AgentProfile): AgentExtensionLayout {
    return extensionLayout(parseAgyProfile(profile.config).sourceDir);
  }

  async sessionMcp(session: Pick<AgentSessionView, 'id' | 'projectId' | 'backendProfileId' | 'nativeSessionId'>): Promise<LoadedExtensions['runtimeMcp']> {
    const runtime = this.hub.runtimes.get(session.id);
    if (!runtime || runtime.stopped || !runtime.rpc) return undefined;
    if (session.nativeSessionId && runtime.snapshot?.conversationId && session.nativeSessionId !== runtime.snapshot.conversationId) return undefined;
    const own = mcpServerName(session.id);
    const ownPlugin = `${BRIDGE_PLUGIN}_${own}`;
    try {
      const inventory = await runtime.rpc.call('GetMcpServerStates', {});
      if (!Array.isArray(inventory?.states)) return undefined;
      return inventory.states.flatMap((entry: AgyRecord) => {
        const name = typeof entry?.spec?.serverName === 'string' ? entry.spec.serverName.trim() : '';
        if (!name || name === own || name === ownPlugin || name.startsWith('riffet_') || name.startsWith(`${BRIDGE_PLUGIN}_riffet_`)) return [];
        const rawStatus = String(entry.status ?? '');
        const state: 'loaded' | 'pending' | 'error' | 'unknown' =
          rawStatus === 'MCP_SERVER_STATUS_READY' ? 'loaded'
          : rawStatus === 'MCP_SERVER_STATUS_PENDING' ? 'pending'
          : rawStatus === 'MCP_SERVER_STATUS_ERROR' ? 'error'
          : 'unknown';
        const enabled = rawStatus === 'MCP_SERVER_STATUS_DISABLED_BY_ADMIN' ? false : undefined;
        const tools = Array.isArray(entry.tools) ? entry.tools.length : undefined;
        return [{ name, state, ...(enabled !== undefined ? { enabled } : {}), ...(tools !== undefined ? { tools } : {}) }];
      });
    } catch {
      return undefined;
    }
  }

  async loadedExtensions(host: AgentHost, project: AgentProjectView, profile: AgentProfile, session?: AgentSessionView): Promise<Pick<LoadedExtensions, 'mcp' | 'skills'>> {
    const standing = host.standing?.launch(project, session);
    let servers: Record<string, { enabled?: unknown; disabled?: unknown }>;
    if (standing) servers = standingMcpServers(standing);
    else {
      const configPath = join(parseAgyProfile(profile.config).sourceDir, 'config', 'mcp_config.json');
      try {
        const parsed = JSON.parse(await readFile(configPath, 'utf8'));
        servers = agyRecord(parsed?.mcpServers) ? parsed.mcpServers : {};
      } catch {
        return { mcp: [], skills: [] };
      }
    }
    const mcp = Object.entries(servers).flatMap(([name, value]) => {
      const trimmed = name.trim();
      if (!trimmed || trimmed.startsWith('riffet_') || value?.disabled === true || value?.enabled === false) return [];
      return [{ name: trimmed }];
    });
    const skills = standing ? (await scanStandingSkills(standing)).map(({ name, description }) => ({ name, description })) : [];
    return { mcp, skills };
  }

  continuationKey(profile: AgentProfile): string {
    return canonicalPathSync(parseAgyProfile(profile.config).sourceDir);
  }

  async available(host: AgentHost, profile: AgentProfile) {
    return this.probeCli(parseAgyProfile(await agyLaunchConfig(host, profile)).executable);
  }

  private async probeCli(executable: string) {
    const resolution = resolveCliExecutable({ command: executable });
    if (!resolution.resolved)
      return { available: false, ...(isCliMissing(resolution) ? { cliMissing: true } : {}), reason: 'Antigravity CLI (agy) was not found' };
    const result = await runProcess(executable, ['--version'], { cwd: process.cwd(), timeoutMs: 5000, maxOutputBytes: 4096 }).catch(
      () => undefined,
    );
    const version = parseVersion(result?.stdout)?.text;
    return {
      available: result?.code === 0,
      ...(version ? { version } : {}),
      ...(result?.code === 0 ? {} : { reason: 'Antigravity CLI could not start' }),
    };
  }

  describeProfile(profile: AgentProfile) {
    const p = parseAgyProfile(profile.config);
    return { executable: p.executable, sourceDir: p.sourceDir, apiEndpoint: p.apiEndpoint, disableAutoUpdate: p.disableAutoUpdate };
  }

  listModels(host: AgentHost, query: AgentModelQuery) {
    return listModels(this.hub, host, query);
  }

  invalidateModels(): void {
    this.hub.catalogs.clear();
  }

  streamDiscussion(host: AgentHost, profile: AgentProfile, request: AgentDiscussionRequest): Promise<void> {
    return streamAgyDiscussion(this.hub, host, profile, { ...request, signal: AbortSignal.any([request.signal, this.discussions.signal]) });
  }

  async slashItems(host: AgentHost, project: AgentProjectView | undefined, profile: AgentProfile, session?: AgentSessionView): Promise<NativeSlashItem[]> {
    const standing = project ? host.standing?.launch(project, session) : undefined;
    if (standing) return await scanStandingSkills(standing);
    let sourceDir: string;
    try {
      sourceDir = (session && agySessionGeminiDir(this.hub.stateDir, session.id)) ?? parseAgyProfile(profile.config).sourceDir;
    } catch {
      sourceDir = join(homedir(), '.gemini');
    }
    const layout = extensionLayout(sourceDir);
    return await scanSkillRoots([
      ...(project ? layout.directories.project.skill.map(dir => join(project.cwd, dir)) : []),
      ...layout.directories.user.skill.map(dir => join(sourceDir, dir)),
      ...(layout.sharedRoot?.directories.skill ?? []).map(dir => join(homedir(), dir)),
    ]);
  }

  status(_host: AgentHost, context: AgentContext): NativeStatus {
    const id = context.session.id;
    // With no runtime, the terminal is either being attached or launched, or there is nothing to reach: an exited
    // pane, or one whose launch record does not match. `starting` there would hide the resume action for good.
    const pending = this.hub.attaching.has(id) || this.hub.opening.has(id);
    return this.runtimes.get(id)?.status ?? { phase: pending ? 'starting' : 'offline', connection: { state: 'disconnected' } };
  }

  dispatchHold(_host: AgentHost, context: AgentContext): AgentDispatchHold {
    const session = context.session;
    const runtime = this.runtimes.get(session.id);
    if (!runtime || runtime.stopped || runtime.status.phase === 'offline') return undefined;
    const { phase, interaction, requiredAction, connection } = runtime.status;
    const configPending = session.configPending && session.configRevision !== runtime.launch.configRevision;
    if (phase === 'attention' || interaction || requiredAction) {
      return 'attention';
    }
    if (phase === 'busy' || runtime.cancelling || runtime.applying) return 'turn_running';
    if (runtime.surfaceHold) return runtime.surfaceHold;
    if (phase === 'starting' || configPending) return 'turn_running';
    return phase === 'idle' && connection?.state === 'connected' ? null : undefined;
  }

  configWait(_host: AgentHost, context: AgentContext) {
    const session = context.session;
    if (!session.configPending) return undefined;
    const runtime = this.runtimes.get(session.id);
    if (runtime?.applying) return { cause: 'applying', needsTerminal: false };
    if (!runtime || runtime.stopped || runtime.status.phase === 'offline') {
      return session.terminalId ? { cause: 'next_launch', needsTerminal: false } : undefined;
    }
    const { phase, interaction, requiredAction, activity } = runtime.status;
    if (interaction || requiredAction?.reason === 'setup') {
      return { cause: 'interaction', needsTerminal: requiredAction?.target === 'terminal' };
    }
    if (runtime.surfaceHold || requiredAction?.reason === 'terminal') {
      return { cause: 'surface_unknown', needsTerminal: runtime.surfaceHold === 'attention' || requiredAction?.reason === 'terminal' };
    }
    if (phase === 'starting') return { cause: 'starting', needsTerminal: false };
    if (phase === 'busy' || runtime.cancelling) return { cause: 'foreground_busy', needsTerminal: false };
    if (activity?.background) return { cause: 'live_background_work', needsTerminal: false };
    return { cause: 'applying', needsTerminal: false };
  }

  async start(host: AgentHost): Promise<void> {
    const targets = host.view.sessions().filter(session => session.terminalId && !session.archivedAt);
    const BATCH_SIZE = 4;
    for (let i = 0; i < targets.length; i += BATCH_SIZE) {
      await Promise.allSettled(
        targets.slice(i, i + BATCH_SIZE).map(async session => {
          const context = await loadContext(host, session.id);
          await attach(this.hub, host, context);
        }),
      );
    }
  }

  open(host: AgentHost, context: AgentContext): Promise<AgentOpenResult> {
    return open(this.hub, host, context);
  }

  send(host: AgentHost, request: AgentSendRequest) {
    return send(this.hub, host, request);
  }

  steer(host: AgentHost, request: AgentSendRequest & { target: NativeTurnTarget }) {
    return steer(this.hub, host, request);
  }

  async configure(host: AgentHost, context: AgentContext, patch: AgentConfigurePatch) {
    agySelection(patch.model);
    agyMode(patch.mode);
    agyToolPermission(patch.approval);
    await host.updateSession(context.session.id, { ...patch, configPending: true }, { bump: true });
    const runtime = await attach(this.hub, host, context);
    // The scheduler applies saved intent when the native composer and all native work are idle.
    // A stopped session picks it up on its next explicit open.
    if (runtime) queueConfiguration(this.hub, runtime);
    return patch;
  }

  async relaunchForAppearance(host: AgentHost, context: AgentContext): Promise<void> {
    const runtime = await attach(this.hub, host, context);
    if (!runtime || runtime.stopped) return;
    const wantedTone = agyAppearanceTone(context.session.terminalAppearance);
    if (!wantedTone || wantedTone === runtime.launch.appearanceTone) {
      runtime.appearancePending = false;
      return;
    }
    runtime.appearancePending = true;
    await applyPendingRestart(this.hub, runtime);
  }

  runtimeAction(host: AgentHost, context: AgentContext, request: { action: string; revision: string }): Promise<void> {
    return runtimeAction(this.hub, host, context, request);
  }

  requestInterrupt(_host: AgentHost, id: string): void {
    this.runtimes.get(id)?.steerInputs?.reject('当前任务正在停止，引导尚未发送');
  }

  interrupt(host: AgentHost, context: AgentContext, options: AgentStopOptions = {}): Promise<AgentInterruptOutcome> {
    return interrupt(this.hub, host, context, options);
  }

  interaction(host: AgentHost, context: AgentContext) {
    return interaction(this.hub, host, context);
  }

  respond(host: AgentHost, context: AgentContext, response: NativeInteractionResponse): Promise<NativeInteractionResult> {
    return respond(this.hub, host, context, response);
  }

  observe(host: AgentHost, context: AgentContext, report: AgentReport) {
    // Attaching first makes the first report `starting`; an attach that finds nothing reports again, as offline.
    const attached = attach(this.hub, host, context).catch(() => undefined);
    report({ type: 'status', status: this.status(host, context) });
    void attached.then(runtime => {
      if (!runtime) report({ type: 'status', status: this.status(host, context) });
    });
    return () => {};
  }

  transcriptSource(host: AgentHost, context: AgentContext) {
    const id = context.session.id;
    const { hub } = this;
    return new AntigravityTranscriptSource({
      sessionId: id,
      nativeId: () => host.view.session(id)?.nativeSessionId,
      geminiDir: () => this.geminiDir(id),
      live: () => hub.runtimes.get(id)?.snapshot,
      liveMetrics: () => hub.runtimes.get(id)?.runMetrics,
      steerReceipts: steerReceipts(host, id),
      watch: wake => {
        const set = hub.watchers.get(id) ?? new Set();
        hub.watchers.set(id, set);
        set.add(wake);
        return () => {
          set.delete(wake);
          if (!set.size) hub.watchers.delete(id);
        };
      },
      host,
    });
  }

  async readHistory(_host: AgentHost, context: AgentContext, options?: AgentHistoryOptions) {
    return context.session.nativeSessionId
      ? readAgyHistory(this.geminiDir(context.session.id), context.session.nativeSessionId, context.session.id, options)
      : { events: [], subagents: [] };
  }

  /** A session's data root never changes once recorded; the transcript reads it on every wake, so it is kept. */
  private readonly roots = new Map<string, string>();
  private geminiDir(id: string): string {
    const known = this.roots.get(id);
    if (known) return known;
    const recorded = agySessionGeminiDir(this.hub.stateDir, id);
    if (!recorded) return join(sessionRoot(this.hub, id), 'native');
    this.roots.set(id, recorded);
    return recorded;
  }

  canReleaseInput(host: AgentHost, context: AgentContext, run: AgentRunRef): Promise<boolean> {
    return this.verifyRelease(host, context, run, false);
  }

  canReleaseAfterLaterTurn(host: AgentHost, context: AgentContext, run: AgentRunRef): Promise<boolean> {
    return this.verifyRelease(host, context, run, true);
  }

  private async verifyRelease(
    host: AgentHost,
    context: AgentContext,
    run: AgentRunRef,
    requireLaterTurn: boolean,
  ): Promise<boolean> {
    try {
      if (!run.nativeInputBoundary) return false;
      let boundary: AgyRecord;
      try {
        const parsed: unknown = JSON.parse(run.nativeInputBoundary);
        if (!agyRecord(parsed)) return false;
        boundary = parsed;
      } catch {
        return false;
      }
      if (boundary.version !== 1 || typeof boundary.root !== 'string' || !Array.isArray(boundary.users)) return false;

      const sessionId = context.session.id;
      const runtime = this.runtimes.get(sessionId);
      if (
        !runtime ||
        runtime.stopped ||
        runtime.conflict ||
        runtime.cancelling ||
        !runtime.rpc ||
        runtime.status.connection?.state !== 'connected'
      ) {
        return false;
      }
      await host.transcript.drain?.(sessionId);
      const session = host.view.session(sessionId);
      if (!session || session.archivedAt || !session.terminalId || session.terminalId !== runtime.launch.terminalId) return false;

      if (!(await samePath(boundary.root, runtime.launch.geminiDir))) return false;
      if (boundary.id && boundary.id !== session.nativeSessionId) return false;
      if (run.nativeSessionId && run.nativeSessionId !== session.nativeSessionId) return false;
      if (!session.nativeSessionId && typeof boundary.nonce === 'string' && boundary.nonce !== runtime.launch.nonce) return false;

      if (
        runtime.status.phase !== 'idle' ||
        runtime.status.activeTurn ||
        runtime.status.interaction ||
        runtime.status.activity?.background ||
        runtime.status.activity?.compacting
      ) {
        return false;
      }
      const status = await nativeStatus(runtime);
      if (!idle(runtime, status) || (status?.conversation_id ?? '') !== (session.nativeSessionId ?? '')) return false;

      const snap = runtime.snapshot;
      if (session.nativeSessionId) {
        if (!snap || snap.conversationId !== session.nativeSessionId || waiting(snap) || interactionOf(snap)) return false;
        if (boundary.trajectoryId && snap.trajectoryId !== boundary.trajectoryId) return false;
        const hasText = Boolean(run.renderedText?.trim());
        const recorded = snap.steps.some((step, index) => {
          if (!composerInput(step)) return false;
          const identity = agyStepIdentity(snap, step, index);
          if (boundary.users.includes(identity)) return false;
          const body = step.userInput.userResponse;
          if (hasText) {
            if (sameInput(body, run.renderedText)) return true;
            if (run.inputText && run.inputText !== run.renderedText && sameInput(body, run.inputText)) return true;
            return false;
          }
          const bodyText = typeof body === 'string' ? body : '';
          const hasMedia =
            (Array.isArray(step.userInput.images) && step.userInput.images.length > 0) ||
            (Array.isArray(step.userInput.media) && step.userInput.media.length > 0);
          return !bodyText.trim() && hasMedia;
        });
        if (recorded) return false;
        if (requireLaterTurn) {
          const sentAt = run.inputSentAt ?? run.dispatchAt;
          if (sentAt === undefined) return false;
          const turns = mapLiveSnapshot(snap, sessionId).turns;
          const hasLaterCompleted = turns.some(turn => {
            if (!turn.status || turn.id === run.nativeTurnId) return false;
            const startedAt = Date.parse(turn.at);
            return Number.isFinite(startedAt) && startedAt > sentAt;
          });
          if (!hasLaterCompleted) return false;
        }
      } else {
        if (requireLaterTurn || snap) return false;
      }

      // Opening and closing the terminal drawer bumps epoch, so verify current binding and live process ownership instead.
      const terminalId = session.terminalId;
      return await verifyTerminalInputRelease({
        terminals: host.terminals,
        terminalId,
        requireUnowned: requireLaterTurn,
        matchesTerminal: () => {
          const view = host.view.terminal?.(terminalId);
          return (!view?.sessionId || view.sessionId === session.id)
            && (!view?.projectId || view.projectId === session.projectId);
        },
        verify: async terminal => {
          await owned(runtime);
          const { reading } = await runtime.surface.read({ expectedEpoch: terminal.epoch });
          if (!readyComposer(reading)) return false;
          if (host.dialogs.isResponding?.(terminalId)) return false;
          if (await host.dialogs.current?.(sessionId)) return false;
          // Re-verify live process ownership before confirming terminal epoch and session binding.
          await owned(runtime);
          return true;
        },
        postVerify: async () => {
          const latestSession = host.view.session(sessionId);
          const latestStatus = await nativeStatus(runtime);
          return Boolean(
            latestSession &&
              !latestSession.archivedAt &&
              latestSession.terminalId === terminalId &&
              latestSession.nativeSessionId === session.nativeSessionId &&
              !runtime.stopped &&
              !runtime.conflict &&
              runtime.status.phase === 'idle' &&
              !runtime.status.activeTurn &&
              !runtime.status.interaction &&
              idle(runtime, latestStatus),
          );
        },
      });
    } catch {
      return false;
    }
  }

  detach(_host: AgentHost, id: string): void {
    detach(this.hub, id);
  }

  async stop(host: AgentHost, id: string): Promise<void> {
    const terminalId = host.view.session(id)?.terminalId;
    detach(this.hub, id);
    this.roots.delete(id);
    if (terminalId) await host.terminals.stop(terminalId);
  }

  async close(host?: AgentHost): Promise<void> {
    this.discussions.abort();
    this.hub.closed = true;
    this.roots.clear();
    for (const stop of [...this.externalFollows]) stop();
    this.externalFollows.clear();
    this.externalSessions.clear();
    for (const [id, runtime] of this.hub.runtimes) this.detach(host ?? runtime.host, id);
    await this.hub.steerHooks.close();
  }
}
