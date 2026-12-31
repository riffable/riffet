import { addAbortListener } from 'node:events';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { LoadedExtensions, NativeActivity, NativeInteractionResponse, NativeSlashItem, NativeTurnTarget } from '@contracts';
import { AppError, canonicalPathSync, estimatedTokens, isCliMissing, materializeNativeInput, queryDirectory, redactSensitiveText, resolveCliExecutable, scanCommandRoots, scanSkillRoots, slashTokens, verifyTerminalInputRelease, type AwakeClock } from '@riffet/plugin-api/kit';
import {
  AGENT_PROTOCOL_VERSION, type AgentActivityLedger, type AgentAvailability, type AgentBackend, type AgentCapabilities, type AgentCommandRequest, type AgentConfigurePatch, type AgentContext,
  type AgentControlMessage, type AgentDelivery, type AgentDispatchHold, type AgentDiscussionRequest, type AgentExternal, type AgentHistoryOptions, type AgentHost, type AgentInterruptOutcome, type AgentLaunchSpec, type AgentModelQuery, type AgentOpenOptions, type AgentPrewarmRequest,
  type AgentPrewarmResult, type AgentProfile, type AgentProjectConfigs, type AgentProjectView, type AgentReport, type AgentRunRef, type AgentSendRequest, type AgentSessionView, type AgentStopOptions,
  type AgentTerminalBehaviour, type AgentTraits, type AgentTranscriptSource,
} from '@riffet/plugin-api/experimental/agent';
import { CURSOR_APPROVAL_SURFACE } from './approval-surface.js';
import { CURSOR_AGENT_BUSY_PATTERN, CURSOR_AGENT_READY_PATTERN, CURSOR_CLI_VERSIONS, cursorAgentStartupError } from './cli-adapter.js';
import { CURSOR_LAUNCH_ENV, cursorCanReuseAccountLogin, cursorConfigDirectory, cursorLaunchProfileOf, cursorLaunchSpec, cursorUsesAccountLogin, redactCursorOutput, runCursor, withCursorConfigDir, type CursorLaunchProfile } from './cli-driver.js';
import { cursorCapabilityReport, cursorNeedsLogin, describeCursorProfile, runCursorOperation } from './config.js';
import { cursorPort, type CursorPort } from './host-port.js';
import { CursorActivities } from './backend/activity.js';
import { streamCursorDiscussion } from './backend/discussion.js';
import { CURSOR_EXTENSION_LAYOUT } from './backend/extensions.js';
import { CursorExternalSessions } from './backend/external.js';
import { probeCursorHookSteer } from './backend/launch-plugin.js';
import { CursorLiveReceipts } from './backend/live-receipts.js';
import { CursorProjectConfigs } from './backend/project-configs.js';
import { CURSOR_DEFAULT_PROFILE_ID, cursorChatsKey, cursorProfileConfig, cursorProfileDir, prepareCursorProfileDir, shareCursorChats } from './backend/profiles.js';
import { readCursorShare } from './backend/share-read.js';
import { cursorDataProjectSlug, cursorProjectConfigDir, cursorStandingDir, isStandingProject, prepareStandingLaunch, standingSkills, wrapStandingPrompt } from './backend/standing.js';
import { CursorSteerBridge } from './backend/steer.js';
import { isCursorSteerBoundary, submitCursorTerminalSteer, withdrawCursorTerminalSteer } from './backend/terminal-steer.js';
import { cursorTerminalSteerIdle } from './native/steer-surface.js';
import { requestCursorInterrupt } from './native/input-delivery.js';
import { CursorRiffetTools } from './backend/riffet-tools.js';
import { CursorApiFronts } from './backend/api-cache.js';
import { CursorTranscriptSource, type CursorTranscriptSignals } from './backend/transcript-source.js';
import { CursorUsageIngest } from './backend/usage.js';
import { ChatReader, chatStorePath, userQuery, workspaceChatsDir } from './native/chat-store.js';
import { CursorLive } from './native/live.js';
import { flatNativeModelVariant, nativeModelCatalogFromVariants, normalizeNativeModelSelection } from './native/model-catalog.js';
import { emptyRuntimeStats, NativeRuntimeManager, type NativeLaunchExtras } from './native/runtime.js';
import { captureCursorPane, cursorComposerEmpty, inspectCursorSurface, promptSettled } from './native/screen.js';
import { NativeService } from './native/service.js';
import type { WatchMessage } from './native/watch.js';
import { ResumeTitleWatcher } from './title-watcher.js';

const CURSOR_MODES = [
  { id: 'agent', label: 'Agent' },
  { id: 'plan', label: 'Plan' },
  { id: 'ask', label: 'Ask' },
];
const CURSOR_PERMISSIONS = [
  { id: 'allowlist', label: 'Ask each time' },
  { id: 'auto-review', label: 'Auto review' },
  { id: 'unrestricted', label: 'Run everything' },
];
/** Forward to the CLI. Commands that change a setting without a pane response stay in the conversation. */
const CURSOR_COMMANDS: AgentCapabilities['slashCommands'] = [
  { name: 'model', description: '选择模型', hint: '[filter]' },
  { name: 'max-mode', description: '切换 Max 模式', result: 'conversation' },
  { name: 'fast', description: '切换 Fast 模式', result: 'conversation' },
  { name: 'plan', description: '规划模式：先出方案', hint: '[prompt]', result: 'conversation' },
  { name: 'ask', description: '切换只读问答模式', result: 'conversation' },
  { name: 'goal', description: '设定一个持续推进的目标', hint: '[objective]', result: 'conversation' },
  { name: 'summarize', description: '压缩对话以释放上下文' },
  { name: 'new', description: '开始新的会话' },
  { name: 'clear', description: '开始新的会话', result: 'conversation' },
  { name: 'resume', description: '打开最近会话并恢复' },
  { name: 'fork', description: '把当前会话分叉为新会话', result: 'conversation' },
  { name: 'rewind', description: '回退到之前的某条消息' },
  { name: 'rename', description: '重命名当前会话', hint: '<name>', result: 'conversation' },
  { name: 'changes', description: '查看本次对话、暂存与已提交的变更' },
  { name: 'commit', description: '让 Agent 暂存并提交变更' },
  { name: 'jobs', description: '查看正在运行的任务' },
  { name: 'run-everything', description: '切换 Run Everything', result: 'conversation' },
  { name: 'auto-review', description: '切换 Auto-review', result: 'conversation' },
  { name: 'sandbox', description: '沙箱设置' },
  { name: 'add-dir', description: '添加目录到当前工作区', hint: '[path]' },
  { name: 'skills', description: '打开 Skills 菜单' },
  { name: 'rule', description: '管理 Cursor 规则' },
  { name: 'command', description: '管理自定义命令' },
  { name: 'mcp', description: '管理 MCP 服务', hint: '[subcommand]' },
  { name: 'plugin', description: '管理插件' },
  { name: 'usage', description: '查看套餐与用量' },
  { name: 'config', description: '交互式修改 CLI 设置' },
  { name: 'debug', description: '切换调试模式', hint: '[prompt]', result: 'conversation' },
  { name: 'shell', description: '进入 Shell 模式', hint: '[command]' },
  { name: 'about', description: '版本、系统与账号信息' },
  { name: 'help', description: '帮助', hint: '[command]' },
];
/** Mirrors `apps/server/src/terminal/launch-args.ts#LAUNCH_ARG_MAX_BYTES`; longer prompts go through `native.deliver` (tmux paste-buffer). */
/** How long the CLI has to carry out a stop of a background task before it counts as not done and the task is running again. */
const TASK_STOP_DEADLINE_MS = 30_000;
const LAUNCH_ARG_MAX_BYTES = 8 * 1024;
const fitsLaunchArg = (text: string): boolean => !text.includes('\0') && Buffer.byteLength(text, 'utf8') <= LAUNCH_ARG_MAX_BYTES;

export interface CursorBackendOptions {
  /** Where the hook bridge's plugin (`cursor-hook`) and the project-config backups (`config-backups`) are kept: Riffet's state directory, as they were before this was a plugin (see `legacyStateRoot`). */
  stateDir: string;
  /** The Cursor profiles as configured now, `config` included (`PluginHost.agentProfiles`): how code that cannot await finds a conversation's profile. */
  profiles?(): AgentProfile[];
  nativeSteerEnabled?(profileId: string): boolean;
  /** Settle windows measured without the time the process was suspended (docs/TURN-LIFECYCLE.md T9). Absent: wall time. */
  clock?: AwakeClock;
}

/** Metadata-only output-token estimate for one in-flight Cursor step. */
export interface CursorLiveUsageProgress {
  nativeSessionId: string;
  nativeTurnId: string;
  stepId: string;
  at: number;
  model?: string;
  outputTokens: number;
  sealed: boolean;
}

/**
 * The pieces built from the first resolved launch profile; one set for the activation. `profile` is that launch
 * profile: what the warm CLIs and the hook probe use. A conversation on another
 * profile launches with its own (`CursorBackend.sessionLaunch`).
 */
interface CursorParts {
  profile: CursorLaunchProfile;
  port: CursorPort;
  native: NativeService;
  runtime: NativeRuntimeManager;
  steering: CursorSteerBridge;
  titles: ResumeTitleWatcher;
  live: CursorLive;
  receipts: CursorLiveReceipts;
  usage: CursorUsageIngest;
}

/**
 * cursor-agent echoes a prompt without any command id and answers slash commands in its own pane;
 * its hooks report turn ends; NativeService keeps its session state, statistics and dialogs.
 */
export const CURSOR_TRAITS: AgentTraits = {
  // Riffet's tools reach each CLI through a plugin directory of their own (`backend/riffet-tools.ts`).
  riffetTools: true,
  startsNewTopic: true,
  settlesSlashOnSubmit: true,
  untaggedEcho: true,
  survivesRestart: true,
  ownsSessionObservation: true,
  relaunchesForPendingConfig: true,
  resumesByNativeId: true,
  terminalName: 'Cursor',
  approvalDialogScrolls: true,
};

const MAX_PREVIOUS_NATIVE_SESSIONS = 8;

/**
 * How the terminal host reads cursor-agent's panes: its prompt, or a turn in flight, means it
 * started; before that, its own error text explains an exit. The key is redacted out of that text.
 */
export const cursorTerminalBehaviour = (profile: CursorLaunchProfile | (() => CursorLaunchProfile | string | Array<CursorLaunchProfile | string>)): AgentTerminalBehaviour => ({
  title: 'Cursor Agent',
  ready: text => CURSOR_AGENT_READY_PATTERN.test(text) || CURSOR_AGENT_BUSY_PATTERN.test(text),
  startupError: text => {
    const resolved = typeof profile === 'function' ? profile() : profile;
    return cursorAgentStartupError((Array.isArray(resolved) ? resolved : [resolved]).reduce<string>((output, item) => redactCursorOutput(item, output), text));
  },
});

/** Cursor's dispatcher/runtime/history/TUI implementation behind the Agent protocol. */
export class CursorBackend implements AgentBackend {
  readonly protocolVersion = AGENT_PROTOCOL_VERSION;
  readonly id = 'cursor' as const;
  readonly label = 'Cursor';
  readonly traits = CURSOR_TRAITS;
  readonly cliVersions = CURSOR_CLI_VERSIONS;
  /**
   * A Cursor snapshot reads the CLI's own chat store (`native/chat-store.ts`) and launches nothing,
   * so the search index may read a Cursor conversation nobody has opened.
   */
  readonly readOnlyHistory = true;
  readonly launchEnv = CURSOR_LAUNCH_ENV;
  /** The keys of every launch profile resolved so far are redacted; before any, no Cursor terminal of this process has been launched. */
  readonly terminal: AgentTerminalBehaviour = cursorTerminalBehaviour(() => this.launches.size ? [...this.launches.values()].map(item => item.launch) : 'cursor-agent');
  readonly projectConfigs: AgentProjectConfigs = {
    list: (host, project, profile) => this.configsFor(host, profile).list(project),
    read: (host, project, profile, id) => this.configsFor(host, profile).read(project, id),
    write: (host, project, profile, id, content, expectedHash) => this.configsFor(host, profile).write(project, id, content, expectedHash),
    create: (host, project, profile, input) => this.configsFor(host, profile).create(project, input),
  };
  private readonly externalSessions = new CursorExternalSessions();
  private readonly externalFollows = new Set<() => void>();
  readonly external: AgentExternal = {
    list: (host, profile, options) => this.externalSessions.list(host, this.launchFor(profile), options),
    holder: (host, profile, nativeSessionId) => this.externalSessions.holder(host, this.launchFor(profile), nativeSessionId),
    terminalLaunch: (_host, context) => this.externalSessions.terminalLaunch(this.launchFor(context.profile), context.session, context.project),
    resumeCommand: (session, profile) => this.externalSessions.resumeCommand(this.launchFor(profile), session, profile),
    follow: (host, context) => {
      const stop = this.externalSessions.follow(host, this.launchFor(context.profile), context.session, () => {
        for (const listener of this.transcriptSignals.get(context.session.id) ?? []) listener.changed();
        host.transcript.wake(context.session.id);
      });
      const dispose = () => {
        this.externalFollows.delete(dispose);
        stop();
      };
      this.externalFollows.add(dispose);
      return dispose;
    },
  };
  /** Whether a screen that shows no dialog has the CLI back at its prompt, which completes a dialog answer at once. */
  readonly settledScreen = promptSettled;
  /** Cursor's approval wording markers, declared here so the kernel parser carries no vendor patterns. */
  readonly approvalSurface = CURSOR_APPROVAL_SURFACE;
  private built?: CursorParts;
  /** Set while the activation's parts are; every gateway launch profile resolved meanwhile gets its front. */
  private fronts?: CursorApiFronts;
  private shutdown?: Promise<void>;
  private usageHost?: AgentHost;
  private stopUsageChanges?: () => void;
  private stopLiveUsageWatch?: () => void;
  private readonly usageListeners = new Set<() => void>();
  private readonly liveUsageListeners = new Set<(progress: CursorLiveUsageProgress) => void>();
  private readonly liveUsageEmitted = new Map<string, { outputTokens: number; sealed: boolean }>();
  /** Metadata-only settled counters, plus live step progress; no transcript, launch configuration or credentials. */
  readonly usageService = {
    version: '1.1.0',
    read: async () => {
      const host = this.usageHost;
      if (this.shutdown || !host?.stats.readObservations) throw new AppError('USAGE_UNAVAILABLE', 'Cursor usage is unavailable', 503);
      const records = await host.stats.readObservations();
      if (this.shutdown || host !== this.usageHost) throw new AppError('USAGE_UNAVAILABLE', 'Cursor usage is unavailable', 503);
      return { records };
    },
    subscribe: (listener: () => void) => {
      if (this.shutdown) throw new AppError('USAGE_UNAVAILABLE', 'Cursor usage is unavailable', 503);
      this.usageListeners.add(listener);
      return () => { this.usageListeners.delete(listener); };
    },
    subscribeLive: (listener: (progress: CursorLiveUsageProgress) => void) => {
      if (this.shutdown) throw new AppError('USAGE_UNAVAILABLE', 'Cursor usage is unavailable', 503);
      this.liveUsageListeners.add(listener);
      this.ensureLiveUsageWatch();
      return () => {
        this.liveUsageListeners.delete(listener);
        if (!this.liveUsageListeners.size) {
          this.stopLiveUsageWatch?.();
          this.stopLiveUsageWatch = undefined;
          this.liveUsageEmitted.clear();
        }
      };
    },
  };
  private readonly defaultProfile: AgentProfile = { id: CURSOR_DEFAULT_PROFILE_ID, name: 'Cursor CLI', isDefault: true, config: {} };
  /** The launch profile of each Riffet profile seen, rebuilt when its config changes; the base one stays the same object while its config does. */
  private readonly launches = new Map<string, { config: string; launch: CursorLaunchProfile }>();
  /** The built-in profile's config as last seen: the CLI management other profiles take (`cursorProfileConfig`). */
  private builtinConfig?: Record<string, unknown>;
  /** The default profile's id as last seen: where a conversation that recorded none runs. */
  private defaultProfileId?: string;
  /** Project and user configuration documents, by the configuration directory they edit. */
  private readonly configs = new Map<string, CursorProjectConfigs>();
  /** One per conversation somebody is subscribed to; its jobs also reach clients as background-task activities. */
  private readonly activities = new Map<string, { tracker: CursorActivities; listeners: Set<AgentReport> }>();
  /** The last write of a background task's state to each conversation's lane (`fileTask`). */
  private readonly filing = new Map<string, Promise<unknown>>();
  /** Readers of a conversation's transcript into the journal (`transcriptSource`), told what the hooks report. */
  private readonly transcriptSignals = new Map<string, Set<CursorTranscriptSignals>>();
  /** Standing chat ids that already received their `<riffet-member>` seed prompt; bounded LRU. */
  private readonly seededStandingChats = new Set<string>();
  /** Standing sessions that compacted and should re-seed `<riffet-member>` on their next turn; bounded LRU. */
  private readonly reseedStandingSessions = new Set<string>();

  constructor(private readonly options: CursorBackendOptions) {}

  /** Where the profile's conversations live (`backend/profiles.ts#shareCursorChats`): one store for every profile that shares the built-in one's. */
  continuationKey(profile: AgentProfile): string {
    return cursorChatsKey(this.launchFor(profile).configDir);
  }

  private builtin(): Record<string, unknown> | undefined {
    return this.builtinConfig ?? this.options.profiles?.().find(item => item.id === CURSOR_DEFAULT_PROFILE_ID)?.config;
  }

  /** The built-in profile's configuration directory, whose `chats/` every other profile shares. */
  private builtinConfigDir(): string | undefined {
    try { return cursorLaunchProfileOf(this.builtin() ?? {}).configDir; } catch { return undefined; }
  }

  /**
   * The launch profile `profile` resolves to as configured now (`backend/profiles.ts`). The same object comes back
   * while its config is unchanged, so what is keyed by it (the startup-query front, the hook probe) carries over.
   * A gateway profile's own directory is created here, before anything runs the CLI with it.
   */
  private launchFor(profile: AgentProfile): CursorLaunchProfile {
    if (profile.id === CURSOR_DEFAULT_PROFILE_ID) this.builtinConfig = profile.config;
    if (profile.isDefault) this.defaultProfileId = profile.id;
    const config = cursorProfileConfig(profile, this.builtin(), this.options.stateDir);
    const launch = cursorLaunchProfileOf(config);
    // What the launch is made of; a profile's name, default model or default flag is not.
    const key = JSON.stringify([launch.identityKey, typeof config.apiKey === 'string' ? config.apiKey : null]);
    let cached = this.launches.get(profile.id);
    if (cached?.config !== key) {
      if (profile.id !== CURSOR_DEFAULT_PROFILE_ID && launch.configDir === cursorProfileDir(this.options.stateDir, profile.id)) {
        prepareCursorProfileDir(launch.configDir, cursorConfigDirectory('cursor-agent'));
      }
      const shared = profile.id === CURSOR_DEFAULT_PROFILE_ID ? undefined : this.builtinConfigDir();
      if (shared) shareCursorChats(launch.configDir, shared);
      this.launches.set(profile.id, cached = { config: key, launch });
    }
    void this.fronts?.serve(cached.launch);
    return cached.launch;
  }

  /**
   * The launch profile of the conversation's own profile, for code that cannot await: the one seen last, else the
   * one configured now. A conversation whose profile was removed keeps reading the directory it wrote.
   */
  private sessionLaunch(session: Pick<AgentSessionView, 'backendProfileId'> | undefined, base: CursorLaunchProfile): CursorLaunchProfile {
    // A conversation that never recorded a profile runs on the default one, as the core resolves it.
    const id = session?.backendProfileId ?? this.defaultProfileId ?? this.options.profiles?.().find(item => item.isDefault)?.id ?? CURSOR_DEFAULT_PROFILE_ID;
    const seen = this.launches.get(id)?.launch;
    if (seen) return seen;
    const profile = this.options.profiles?.().find(item => item.id === id);
    if (profile) {
      try { return this.launchFor(profile); } catch { return base; }
    }
    const dir = cursorProfileDir(this.options.stateDir, id);
    return id !== CURSOR_DEFAULT_PROFILE_ID && existsSync(dir) ? withCursorConfigDir(base, dir) : base;
  }

  private configsFor(host: AgentHost, profile: AgentProfile): CursorProjectConfigs {
    this.parts(host, profile);
    const configDir = this.launchFor(profile).configDir;
    let configs = this.configs.get(configDir);
    if (!configs) this.configs.set(configDir, configs = new CursorProjectConfigs(this.options.stateDir, configDir));
    return configs;
  }

  private rememberSeededStandingChat(chatId: string | undefined): void {
    if (!chatId) return;
    this.seededStandingChats.delete(chatId);
    this.seededStandingChats.add(chatId);
    while (this.seededStandingChats.size > 256) this.seededStandingChats.delete(this.seededStandingChats.keys().next().value!);
  }

  private markStandingReseed(sessionId: string): void {
    this.reseedStandingSessions.delete(sessionId);
    this.reseedStandingSessions.add(sessionId);
    while (this.reseedStandingSessions.size > 256) this.reseedStandingSessions.delete(this.reseedStandingSessions.keys().next().value!);
  }

  private chatHasUserTurns(cwd: string, chatId: string): boolean {
    const reader = new ChatReader(chatStorePath(cursorStandingDir(this.options.stateDir), cwd, chatId));
    try {
      const snap = reader.snapshot();
      if (!snap) return false;
      for (const id of snap.messageIds) {
        const message = reader.message(id);
        if (message?.role === 'user' && userQuery(message)) return true;
      }
      return false;
    } catch {
      return false;
    } finally {
      reader.close();
    }
  }

  /**
   * Cursor's interactive TUI skips `sessionStart` when launched with `--resume <chatId>` and does not run
   * `--plugin-dir` hooks on `beforeSubmitPrompt`. For standing members, seed `<riffet-member>` instructions on
   * the first turn of each fresh chat (and after compaction); `userQuery()` strips the tag from transcripts.
   */
  private maybeWrapStandingPrompt(
    host: AgentHost,
    session: AgentSessionView,
    project: AgentProjectView,
    text: string,
  ): { text: string; seeded: boolean } {
    const standing = host.standing?.launch(project, session);
    if (!standing) return { text, seeded: false };
    const chatId = session.nativeSessionId;
    const forceReseed = this.reseedStandingSessions.has(session.id);
    const alreadySeeded = !forceReseed && Boolean(chatId && (this.seededStandingChats.has(chatId) || this.chatHasUserTurns(project.cwd, chatId)));
    if (alreadySeeded) {
      if (chatId) this.rememberSeededStandingChat(chatId);
      return { text, seeded: false };
    }
    return { text: wrapStandingPrompt(project.cwd, standing, text), seeded: true };
  }

  /**
   * The runtime, built from the first launch profile resolved from a profile config (its stored settings, key and
   * the executable the server was started with) and kept until the plugin is turned off: a later change of those
   * settings reaches a new activation, as it always has.
   */
  private parts(host: AgentHost, profile: AgentProfile): CursorParts {
    if (this.built) return this.built;
    // A call that outlived the activation must not build a second runtime (a sweep, a hook server) that nothing would close.
    if (this.shutdown) throw new AppError('AGENT_BACKEND_CLOSED', 'Cursor was turned off', 409);
    // A gateway's startup queries are answered locally; a launch waits for its gateway's front, a failed one is skipped.
    // Every gateway provider's front starts now, not at its first launch: CLIs launched before a restart call theirs.
    const fronts = this.fronts = new CursorApiFronts(this.options.stateDir);
    const launch = this.launchFor(profile);
    for (const item of this.options.profiles?.() ?? []) {
      try { this.launchFor(item); } catch { /* an invalid provider reports where it is used */ }
    }
    const port = cursorPort(host);
    const live = new CursorLive(join(this.options.stateDir, 'cursor-live'));
    const launchOf = (session: AgentSessionView | undefined) => this.sessionLaunch(session, launch);
    const configDirFor = (project: AgentProjectView, session?: AgentSessionView) => cursorProjectConfigDir(launchOf(session).configDir, this.options.stateDir, project, session);
    const tools = new CursorRiffetTools(host, this.options.stateDir, () => probeCursorHookSteer(launch));
    let steering!: CursorSteerBridge;
    /**
     * The conversation's own launch profile, as configured when it starts: read again rather than taken from what was seen last.
     * A conversation moving to another profile names it before the core records it (`configure`), so the name it carries wins.
     */
    const ownLaunch = async (session: AgentSessionView) => {
      try {
        const named = session.backendProfileId ? this.options.profiles?.().find(item => item.id === session.backendProfileId) : undefined;
        return this.launchFor(named ?? await host.profile(session.id));
      } catch { return launchOf(session); }
    };
    const frontFor = async (session: AgentSessionView | undefined, own?: CursorLaunchProfile) => {
      await fronts.serve(session ? await ownLaunch(session) : own ?? launch);
    };
    // A conversation on another profile launches with its own, and takes a warm CLI only one with the same launch identity; a standing one starts cold.
    const sessionExtras = async (session: AgentSessionView, project: AgentProjectView): Promise<NativeLaunchExtras | undefined> => {
      const own = await ownLaunch(session);
      await fronts.serve(own);
      const standing = host.standing?.launch(project, session);
      if (!standing) return own === launch ? undefined : { profile: own };
      const prepared = prepareStandingLaunch({
        baseProfile: own,
        stateDir: this.options.stateDir,
        cwd: project.cwd,
        launch: standing,
      });
      return { ...prepared, skipWarm: true as const };
    };
    const native = new NativeService(port, {
      configDir: launch.configDir,
      cliPath: launch.executable,
      profile: launch,
      live,
      ...(this.options.clock ? { clock: this.options.clock } : {}),
      configDirFor,
      profileFor: launchOf,
      restartLaunch: async (session, project) => {
        await frontFor(session);
        const [pluginArgs, toolsLaunch, standing] = await Promise.all([
          steering.launchArgs(session).catch(() => []),
          tools.forSession(session.id).catch(() => undefined),
          sessionExtras(session, project),
        ]);
        const args = [...pluginArgs, ...standing?.args ?? [], ...toolsLaunch?.args ?? []];
        const env = standing?.env;
        const paneEnv = toolsLaunch?.env;
        if (!standing && !args.length && !paneEnv) return undefined;
        return {
          ...(standing ? { profile: standing.profile } : {}),
          ...(args.length ? { args } : {}),
          ...(env ? { env } : {}),
          ...(paneEnv ? { paneEnv } : {}),
        };
      },
    });
    const runtime = new NativeRuntimeManager({ port, cliPath: launch.executable, configDir: launch.configDir, profile: launch, live, tools, launchExtras: sessionExtras, prepareModel: (model, project, session, own) => native.prepareModel(model, project, session, own) });
    steering = new CursorSteerBridge(host, port, native, this.options.stateDir, launch, launchOf);
    this.usageHost = host;
    this.stopUsageChanges = host.stats.subscribeObservations?.(() => {
      for (const listener of this.usageListeners) { try { listener(); } catch { /* consumers are independent */ } }
    });
    const usage = new CursorUsageIngest(host, live, launch.configDir, configDirFor, (sessionId, runId, turn) => native.noteProviderTurn(sessionId, runId, turn));
    steering.onPreCompact = (sessionId, info) => {
      this.markStandingReseed(sessionId);
      this.activityEntry(host, sessionId, native).tracker.compactionStarted(info);
      for (const listener of this.transcriptSignals.get(sessionId) ?? []) listener.preCompact(info);
    };
    steering.onTurnEnded = (sessionId) => {
      this.activities.get(sessionId)?.tracker.settleLiveCompaction();
      for (const listener of this.transcriptSignals.get(sessionId) ?? []) listener.changed();
    };
    runtime.useLaunchPlugin(async (session, own) => { await frontFor(session, own); return steering.launchArgs(session); });
    const receipts = new CursorLiveReceipts(live, sessionId => native.notePromptReceived(sessionId));
    receipts.watch(chatId => {
      const session = native.sessionForChat(chatId);
      return session ? { host, sessionId: session.id } : undefined;
    });
    this.built = { profile: launch, port, native, runtime, steering, titles: new ResumeTitleWatcher({ port }), live, receipts, usage };
    this.ensureLiveUsageWatch();
    return this.built;
  }

  private ensureLiveUsageWatch(): void {
    if (this.shutdown || !this.built || !this.liveUsageListeners.size || this.stopLiveUsageWatch) return;
    this.stopLiveUsageWatch = this.built.live.watch(chatId => this.emitLiveUsage(chatId));
  }

  private emitLiveUsage(chatId: string): void {
    if (this.shutdown || !this.liveUsageListeners.size) return;
    const step = this.built?.live.read(chatId);
    if (!step?.parts.length) return;
    const outputTokens = estimatedTokens(step.parts.map(part => part.text).join(''));
    if (outputTokens <= 0) return;
    const key = `${chatId}\0${step.step}`;
    const previous = this.liveUsageEmitted.get(key);
    if (previous && previous.outputTokens === outputTokens && previous.sealed === step.sealed) return;
    this.liveUsageEmitted.delete(key);
    this.liveUsageEmitted.set(key, { outputTokens, sealed: step.sealed });
    while (this.liveUsageEmitted.size > 256) this.liveUsageEmitted.delete(this.liveUsageEmitted.keys().next().value!);
    const sessions = this.usageHost?.view.sessions() ?? [];
    const model = step.requestedModel
      ?? sessions.find(item => item.nativeSessionId === chatId && !item.archivedAt)?.model
      ?? sessions.find(item => item.nativeSessionId === chatId)?.model;
    const progress: CursorLiveUsageProgress = {
      nativeSessionId: chatId,
      nativeTurnId: step.run ?? step.turn,
      stepId: step.step,
      at: Date.now(),
      ...(model ? { model } : {}),
      outputTokens,
      sealed: step.sealed,
    };
    for (const listener of [...this.liveUsageListeners]) {
      try { listener(progress); } catch { /* consumers are independent */ }
    }
  }

  profiles(): AgentProfile[] { return [this.defaultProfile]; }

  /**
   * Builds the runtime as soon as the plugin is registered, as the server did at its start before Cursor was a plugin: the
   * sweep that corrects sessions left running by an earlier process must not wait for the first request to arrive. Warm
   * CLIs an earlier process left are the host's to end (`TerminalService.endPreviousWarmupsOnce`).
   */
  start(host: AgentHost, profile: AgentProfile): void { this.parts(host, profile); }

  validateProfileConfig(config: Record<string, unknown>): void { cursorLaunchProfileOf(config); }

  /** What the profile list shows of a profile that stores nothing: the values the launch uses. */
  describeProfile(profile: AgentProfile) {
    return describeCursorProfile(cursorProfileConfig(profile, this.builtin(), this.options.stateDir));
  }

  extensionLayout() { return CURSOR_EXTENSION_LAYOUT; }

  async loadedExtensions(host: AgentHost, project: AgentProjectView, _profile: AgentProfile, session?: AgentSessionView): Promise<Pick<LoadedExtensions, 'mcp' | 'skills'>> {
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
    const standing = host.standing?.launch(project, session);
    if (standing) {
      const files = [...standing.mcpConfigFiles, ...standing.pluginDirs.map(dir => join(dir, '.mcp.json'))];
      const names = new Set((await Promise.all(files.map(readMcpFile))).flat());
      const skills = (await standingSkills(standing, project.cwd)).map(({ name, description }) => ({ name, description }));
      return { mcp: [...names].map(name => ({ name })), skills };
    }
    const dataDir = process.env.CURSOR_DATA_DIR?.trim() || join(homedir(), '.cursor');
    const disabled = new Set<string>();
    const slugs = new Set<string>([cursorDataProjectSlug(project.cwd), cursorDataProjectSlug(canonicalPathSync(project.cwd))]);
    for (const slug of slugs) {
      if (!slug) continue;
      try {
        const raw = JSON.parse(await readFile(join(dataDir, 'projects', slug, 'mcp-disabled.json'), 'utf8'));
        if (Array.isArray(raw)) for (const name of raw) if (typeof name === 'string') disabled.add(name);
      } catch { /* absent */ }
    }
    const names = new Set<string>([
      ...(await readMcpFile(join(dataDir, 'mcp.json'))),
      ...(await readMcpFile(join(project.cwd, '.cursor', 'mcp.json'))),
    ]);
    return {
      mcp: [...names].filter(name => !disabled.has(name)).map(name => ({ name })),
      skills: [],
    };
  }

  async prewarm(host: AgentHost, project: AgentProjectView, profile: AgentProfile, request: AgentPrewarmRequest): Promise<AgentPrewarmResult> {
    // The warm CLI launches with the requesting profile's own launch, keyed by its identity; standing conversations launch isolated.
    const parts = this.parts(host, profile);
    const launch = this.launchFor(profile);
    if (isStandingProject(project)) return { state: 'skipped', reason: 'standing_unsupported' };
    if (request.approval !== undefined && !CURSOR_PERMISSIONS.some(item => item.id === request.approval)) throw new AppError('INVALID_APPROVAL_MODE', 'Choose a known approval mode');
    const { claimId, renewOnly, ...config } = request;
    return parts.runtime.prewarm(project.id, { ...config, launch }, { ...(claimId ? { claimId } : {}), ...(renewOnly ? { renewOnly } : {}) });
  }

  async releasePrewarm(_host: AgentHost, claimId: string): Promise<void> {
    await this.built?.runtime.releasePrewarm(claimId);
  }

  loginLaunch(host: AgentHost, project: AgentProjectView, profile: AgentProfile): AgentLaunchSpec {
    this.parts(host, profile);
    return cursorLaunchSpec(this.launchFor(profile), ['login'], { NO_OPEN_BROWSER: '1' }, project.cwd, { title: 'Cursor Login' });
  }

  capabilityReport(host: AgentHost, profile: AgentProfile) {
    this.parts(host, profile);
    return cursorCapabilityReport(this.launchFor(profile));
  }

  runCommand(host: AgentHost, profile: AgentProfile, request: AgentCommandRequest) {
    this.parts(host, profile);
    return runCursorOperation(this.launchFor(profile), request.operation, request.args, request.cwd);
  }

  runtimeStats(): Record<string, unknown> { return { ...(this.built?.runtime.stats() ?? emptyRuntimeStats()) }; }

  async capabilities(host: AgentHost, profile: AgentProfile): Promise<AgentCapabilities> {
    let steers = false;
    try { this.parts(host, profile); steers = await probeCursorHookSteer(this.launchFor(profile)); }
    catch { /* a profile the CLI cannot launch with has no steering; `available` says why */ }
    return {
      modes: CURSOR_MODES, permissions: CURSOR_PERMISSIONS,
      defaultMode: 'agent', defaultPermission: 'auto-review',
      interactionTransport: 'both', supportsResume: true, supportsInterrupt: true,
      supportsHistory: true, supportsModelSelection: true, supportsModeSelection: true,
      supportsPermissionSelection: true, supportsTerminal: true, requiresLiveTerminal: true, supportsPrewarm: true,
      supportsSteer: steers,
      ...(steers ? { steerCapabilities: { attachments: 'none' as const, skills: false, maxChars: 6000 } } : {}),
      supportsSessionReferences: true,
      // Start without a positional prompt so a login or trust screen can hold the first message.
      // Only the ready composer may take the message after the dispatch fence.
      supportsInitialPromptArgs: false,
      slashPolicy: { unknown: 'forward', result: 'terminal' },
      slashCommands: CURSOR_COMMANDS,
      compactCommand: 'summarize',
    };
  }

  /**
   * cursor-agent has no listing interface, so its skill directories are read the way it reads
   * them: project roots before user roots, the bundled `skills-cursor` last. Custom commands come
   * from `.cursor/commands`. Text after `/` is forwarded to the CLI verbatim either way.
   */
  async slashItems(host: AgentHost, project: AgentProjectView | undefined, _profile: AgentProfile, session?: AgentSessionView): Promise<NativeSlashItem[]> {
    const standing = project ? host.standing?.launch(project, session) : undefined;
    if (standing && project) return standingSkills(standing, project.cwd);
    const home = homedir();
    const skillDirs = ['.cursor/skills', '.agents/skills', '.claude/skills', '.codex/skills'];
    const [skills, commands] = await Promise.all([
      scanSkillRoots([
        ...(project ? skillDirs.map(dir => join(project.cwd, dir)) : []),
        ...skillDirs.map(dir => join(home, dir)),
        join(home, '.cursor/skills-cursor'),
      ]),
      scanCommandRoots([...(project ? [join(project.cwd, '.cursor/commands')] : []), join(home, '.cursor/commands')]),
    ]);
    return [...commands, ...skills];
  }

  async available(host: AgentHost, profile: AgentProfile): Promise<AgentAvailability> {
    try {
      this.parts(host, profile);
      const launch = this.launchFor(profile);
      const [result, needsLogin] = await Promise.all([
        runCursor(launch, ['--version'], { cwd: process.cwd(), timeoutMs: 8000, maxOutputBytes: 16 * 1024 }),
        cursorNeedsLogin(launch).catch(() => false),
      ]);
      if (result.code === 0) return { available: true, version: result.stdout || result.stderr, ...(needsLogin ? { needsLogin: true } : {}) };
      const cliMissing = result.code === null && !result.timedOut && !result.truncated && isCliMissing(resolveCliExecutable({ command: launch.executable }));
      return { available: false, ...(cliMissing ? { cliMissing: true } : {}), reason: `cursor-agent exited with code ${result.code ?? 'unknown'}` };
    } catch (error) {
      return { available: false, reason: error instanceof Error ? error.message : 'cursor-agent is unavailable' };
    }
  }

  async open(host: AgentHost, context: AgentContext, options: AgentOpenOptions = {}) {
    const { native, runtime, port, steering, titles, receipts } = this.parts(host, context.profile);
    const { session } = context;
    steering.bind(session.id);
    const prompt = options.initialPrompt;
    const wrapped = prompt ? this.maybeWrapStandingPrompt(host, session, context.project, prompt) : undefined;
    const deliveredPrompt = wrapped?.text;
    const passPromptViaArgv = Boolean(deliveredPrompt && fitsLaunchArg(deliveredPrompt));
    let fencedAt: number | undefined;
    const fence = async () => { await host.beforeSpawn(session.id); fencedAt = Date.now(); };
    const { terminal, promptPending } = await runtime.ensure(session, {
      ...(deliveredPrompt && passPromptViaArgv ? { initialPrompt: deliveredPrompt } : {}),
      beforeSpawn: fence,
    });
    if (deliveredPrompt && (promptPending || !passPromptViaArgv)) {
      // Either a warm CLI took the conversation or the wrapped standing prompt exceeds the 8 KiB launch-arg cap:
      // start the CLI cleanly without positional argv and submit through `native.deliver` (tmux paste-buffer).
      try { await native.deliver(port.getSession(session.id), deliveredPrompt, fence); }
      catch (error) {
        // Nothing was written, so the message can go again; it is pasted into the CLI now running.
        if (fencedAt === undefined) throw new AppError('NATIVE_LAUNCH_ABORTED', error instanceof Error ? error.message : 'The CLI could not take the message yet', 409, { reason: error instanceof AppError ? error.code : undefined });
        throw error;
      }
    }
    const current = port.getSession(session.id);
    if (wrapped?.seeded && fencedAt !== undefined) {
      this.rememberSeededStandingChat(current.nativeSessionId);
      this.reseedStandingSessions.delete(session.id);
    }
    // The store echoes a prompt only at its step checkpoint; the live tap sees it go out immediately.
    await this.reconcileLiveReceipts(host, receipts, port, session.id);
    if (session.resumePicker && !session.nativeSessionId) titles.watch({ sessionId: session.id, terminalId: terminal.id, projectId: session.projectId });
    return { terminalId: terminal.id, ...(current.nativeSessionId ? { nativeSessionId: current.nativeSessionId } : {}), status: native.status(session.id) };
  }

  private async reconcileLiveReceipts(host: AgentHost, receipts: CursorLiveReceipts, port: CursorPort, sessionId: string): Promise<void> {
    const chatId = port.getSession(sessionId).nativeSessionId;
    if (chatId) await receipts.reconcile(host, sessionId, chatId);
  }

  async send(host: AgentHost, request: AgentSendRequest): Promise<AgentDelivery | void> {
    const sourceText = request.sourceText ?? request.input.text;
    if (host.standing?.newTopic?.(request.context.session.id, sourceText)) return await this.newTopic(host, request);
    const { text } = await materializeNativeInput(host, request.input);
    const { native, port, receipts, live } = this.parts(host, request.context.profile);
    let session = port.getSession(request.context.session.id);
    if (session.configPending) session = await native.applyConfigBeforeDispatch(session.id, request.runId);
    const { text: deliveredText, seeded } = this.maybeWrapStandingPrompt(host, session, request.context.project, text);
    let sentAt = Date.now();
    const fence = async ({ terminalId, epoch, chatId }: { terminalId: string; epoch: number; chatId?: string }) => {
      const nativeSessionId = chatId ?? session.nativeSessionId;
      if (nativeSessionId) await host.setNativeSessionId(session.id, nativeSessionId);
      await host.commitDispatchFence(request.runId, {
        ...(nativeSessionId ? { nativeSessionId } : {}),
        terminal: { id: terminalId, epoch },
        renderedText: text,
        resolvedConfig: { model: session.model, mode: session.mode, approval: session.approval },
      });
      sentAt = Date.now();
      port.noteInputSent(request.runId, sentAt);
    };
    const [original] = await host.runs.find(session.id, { commandId: request.commandId });
    const proveFallback = original && isCursorSteerBoundary(original.nativeInputBoundary)
      ? async ({ chatId }: { chatId?: string }) => {
        if (chatId !== original.nativeSessionId) return false;
        const latest = native.status(session.id);
        const step = chatId ? live.read(chatId) : undefined;
        if (latest.phase !== 'idle' || latest.activeTurn || latest.interaction || step && !step.sealed) return false;
        const stopped = this.terminalSteerTargetStopped(port, original);
        const proven = await host.transcript.withSource(session.id, source =>
          source instanceof CursorTranscriptSource && source.canReleaseTerminalSteer(original, stopped));
        const checked = chatId ? live.read(chatId) : undefined;
        const unchanged = checked?.step === step?.step && checked?.turn === step?.turn && (!checked || checked.sealed);
        if (!proven || !unchanged) host.transcript.wake(session.id);
        return proven === true && unchanged;
      } : undefined;
    await native.deliver(session, deliveredText, fence, { proveFallback, replaceInput: request.replaceInput === true });
    // The echo in the store can be a whole answer away; the CLI taking the prompt is not.
    const chatId = port.getSession(session.id).nativeSessionId;
    if (seeded) {
      this.rememberSeededStandingChat(chatId);
      this.reseedStandingSessions.delete(session.id);
    }
    if (chatId) await receipts.reconcile(host, session.id, chatId);
  }

  /**
   * Starts a fresh topic in the standing member's main conversation (docs/ASSISTANT.md §5.5):
   * archives the current chat id into `previousNativeSessionIds`, stops the old CLI process, and clears
   * `nativeSessionId` so the next user message seeds the fresh Cursor chat with `<riffet-member>`.
   */
  private async newTopic(host: AgentHost, request: AgentSendRequest): Promise<AgentDelivery> {
    if (request.input.attachmentIds.length || request.input.context.length || request.input.references?.length) {
      throw new AppError('NATIVE_COMMAND_ARGUMENTS', 'Remove attachments and context references before running this command.', 400);
    }
    const { port, steering } = this.parts(host, request.context.profile);
    const sessionId = request.context.session.id;
    return await host.withSessionLock(sessionId, async () => {
      const session = port.getSession(sessionId);
      if (session.terminalHold) throw new AppError('TERMINAL_HELD', 'This conversation is open in a terminal; return it first.', 409);
      const previous = session.nativeSessionId;
      if (!previous) {
        await host.commitDispatchFence(request.runId, { slashCommand: true, renderedText: request.input.text });
        return { state: 'settled' as const };
      }
      await host.commitDispatchFence(request.runId, { slashCommand: true, renderedText: request.input.text, nativeSessionId: previous });
      steering.reject(sessionId, 'Starting a new topic');
      this.seededStandingChats.delete(previous);
      this.reseedStandingSessions.delete(sessionId);
      if (session.terminalId) {
        await port.terminals.stop(session.terminalId).catch(() => undefined);
      }
      const archived = [...(session.previousNativeSessionIds ?? []).filter(id => id !== previous), previous].slice(-MAX_PREVIOUS_NATIVE_SESSIONS);
      await host.updateSession(sessionId, { previousNativeSessionIds: archived, terminalId: undefined });
      await host.setNativeSessionId(sessionId, undefined);
      return { state: 'settled' as const };
    });
  }

  /** Strict V1 context accepts plain text; CLI commands/skills and attachments need a normal turn. */
  async steer(host: AgentHost, request: AgentSendRequest & { target: NativeTurnTarget; beforeWrite?: () => void }) {
    const { steering, port, live, profile: base } = this.parts(host, request.context.profile);
    if (!await probeCursorHookSteer(this.launchFor(request.context.profile))) throw new AppError('STEER_REJECTED', 'This Cursor CLI version has not been verified for safe steering', 409);
    if (request.input.attachmentIds.length) throw new AppError('STEER_REJECTED', 'Cursor steering does not support attachments; send a text steer message', 409);
    const sourceText = request.sourceText ?? request.input.text;
    const leadingOffset = sourceText.length - sourceText.trimStart().length;
    const hasLeadingCommand = slashTokens(sourceText).some(token => token.start === leadingOffset);
    const { text } = await materializeNativeInput(host, request.input);
    if (!text.trim() || text.length > 6000 || hasLeadingCommand) {
      throw new AppError('STEER_REJECTED', 'Cursor steering supports at most 6000 characters of text; use a new message for CLI commands and skills', 409);
    }
    if (this.options.nativeSteerEnabled?.(request.context.profile.id)) {
      const session = port.getSession(request.context.session.id);
      const project = port.getProject(session.projectId);
      const directory = cursorProjectConfigDir(this.sessionLaunch(session, base).configDir, this.options.stateDir, project, session);
      const path = chatStorePath(directory, project.cwd, request.target.nativeSessionId);
      const submitted = await submitCursorTerminalSteer(host, request, text, path, live);
      if (submitted) return submitted;
    }
    return steering.enqueue(request, text);
  }

  async interrupt(host: AgentHost, context: AgentContext, options?: AgentStopOptions): Promise<AgentInterruptOutcome> {
    const { native, steering, port } = this.parts(host, context.profile);
    const sessionId = context.session.id;
    const current = port.getSession(sessionId);
    if (options?.expectedStop) {
      native.refreshTurnIdentity?.(current, options.expectedStop);
      await host.checkStopTarget(sessionId, true);
      const active = steering.activeTurn(port.getSession(sessionId));
      if (active && (active.nativeSessionId !== options.expectedStop.nativeSessionId
        || (options.expectedStop.turnId && active.turnId !== options.expectedStop.turnId))) {
        throw new AppError('NATIVE_STOP_TARGET_CHANGED', 'The running Cursor turn already changed', 409);
      }
    }
    const target = steering.activeTurn(port.getSession(sessionId));
    steering.rejectPending(sessionId, 'Current task is stopping');
    const outcome = await native.interrupt(port.getSession(sessionId), {
      onConfirmed: options?.onConfirmed,
      ...(options?.onAccepted ? { onAccepted: options.onAccepted } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(options?.clearPrompt !== undefined ? { clearPrompt: options.clearPrompt } : {}),
      ...(options?.expectedStop ? { expectedStop: options.expectedStop, beforeWrite: allowEnded => host.checkStopTarget(sessionId, allowEnded) } : {}),
    });
    const remaining = steering.activeTurn(port.getSession(sessionId));
    if (target && remaining?.nativeSessionId === target.nativeSessionId && remaining.turnId === target.turnId) {
      steering.reject(sessionId, 'Current task was stopped');
    }
    return outcome;
  }

  /**
   * Stops a background shell or subagent the way the CLI's own task list does (`native/task-stop.ts`). The lane's ledger
   * is the authority: a repeated request joins the stop in flight, and one the CLI never carries out puts the task back
   * to running after {@link TASK_STOP_DEADLINE_MS}.
   */
  async stopActivity(host: AgentHost, context: AgentContext, activityId: string): Promise<NativeActivity> {
    const { native, port } = this.parts(host, context.profile);
    const sessionId = context.session.id;
    return await port.withSessionLock(sessionId, async () => {
      const begun = await this.onLedger(host, sessionId, ledger => ledger.beginStop(activityId));
      const { activity, token } = begun;
      if (token === undefined) return activity;
      const undo = () => this.onLedger(host, sessionId, ledger => ledger.stopFailed(activityId, token)).catch(() => undefined);
      try {
        const kind = activity.task?.kind === 'agent' ? 'agent' : 'shell';
        const tracker = this.activities.get(sessionId)?.tracker;
        const titlesOf = (item: NativeActivity) => tracker?.listedTitles(item) ?? [item.title];
        const peers = await this.onLedger(host, sessionId, ledger => ledger.live().filter(item => item.kind === 'background_task' && (item.task?.kind === 'agent' ? 'agent' : 'shell') === kind)
          .map(item => ({ titles: titlesOf(item), ...(item.startedAt ? { startedAt: item.startedAt } : {}) })));
        await native.stopTask(port.getSession(sessionId), { kind, titles: titlesOf(activity), ...(activity.startedAt ? { startedAt: activity.startedAt } : {}), peers });
      } catch (error) {
        await undo();
        throw error;
      }
      setTimeout(() => { void undo(); }, TASK_STOP_DEADLINE_MS).unref();
      return await this.onLedger(host, sessionId, ledger => ledger.get(activityId)) ?? activity;
    });
  }

  /** Runs `task` on the activity ledger of the conversation's main lane, between its reads. */
  private async onLedger<T>(host: AgentHost, sessionId: string, task: (ledger: AgentActivityLedger) => T): Promise<T> {
    const outcome = await host.transcript.withSource(sessionId, (_source, w) => {
      try { return { value: task((w.scratch ?? w).activities) }; } catch (error) { return { error }; }
    });
    if (!outcome) throw new AppError('ACTIVITY_NOT_FOUND', 'This activity is not known to the conversation', 404);
    if ('error' in outcome) throw outcome.error;
    return outcome.value;
  }

  /** Files a background task's state on the lane, one at a time per conversation so states land in the order they were seen. */
  private fileTask(host: AgentHost, sessionId: string, activity: NativeActivity): void {
    const previous = this.filing.get(sessionId) ?? Promise.resolve();
    const next: Promise<unknown> = previous.then(() => this.onLedger(host, sessionId, ledger => {
      // A task the CLI ended while its stop was asked for was stopped; whatever exit status the abort left says nothing more.
      const ended = activity.status !== 'running' && activity.status !== 'stopping';
      ledger.apply(ended && ledger.get(activity.id)?.status === 'stopping' ? { ...activity, status: 'stopped' } : activity);
    })).catch(() => undefined).finally(() => { if (this.filing.get(sessionId) === next) this.filing.delete(sessionId); });
    this.filing.set(sessionId, next);
  }

  respond(host: AgentHost, context: AgentContext, response: NativeInteractionResponse) {
    const { native, port } = this.parts(host, context.profile);
    return native.respondInteraction(port.getSession(context.session.id), response);
  }

  async configure(host: AgentHost, context: AgentContext, patch: AgentConfigurePatch) {
    const { native, port } = this.parts(host, context.profile);
    // Serialize with start/send/interrupt like every other backend: a configure that decides the CLI
    // is not running and only records the intent races a concurrent start that is already launching.
    return await host.withSessionLock(context.session.id, async () => {
      // The core resolves the profile the conversation moves to (`context.profile`) and records it after this returns.
      const current = await host.profile(context.session.id).then(profile => profile.id, () => context.session.backendProfileId);
      const moving = current !== undefined && context.profile.id !== current;
      const next = await native.configure(port.getSession(context.session.id), moving ? { ...patch, backendProfileId: context.profile.id } : patch);
      return { model: next.model, mode: next.mode, approval: next.approval, nativeSessionId: next.nativeSessionId, terminalId: next.terminalId };
    });
  }

  async streamDiscussion(host: AgentHost, profile: AgentProfile, request: AgentDiscussionRequest): Promise<void> {
    const { signal } = request;
    signal.throwIfAborted();
    const launch = this.launchFor(profile);
    let model = request.model;
    let fallbackModel: string | undefined;
    if (model && model !== 'auto' && (!cursorUsesAccountLogin(launch) || cursorCanReuseAccountLogin(launch))) {
      const { native } = this.parts(host, profile);
      let abortListener: ReturnType<typeof addAbortListener> | undefined;
      const aborted = new Promise<never>((_, reject) => {
        abortListener = addAbortListener(signal, () => reject(signal.reason));
      });
      const readCatalog = async () => {
        const context = { cwd: await queryDirectory(undefined, { backendId: this.id, id: profile.id }) };
        signal.throwIfAborted();
        const variants = await native.models(context, launch);
        return { variants, parameters: native.modelParameters(context, launch) };
      };
      try {
        // The catalog lookup is shared. Cancelling the chat stops only its own wait.
        const catalog = await Promise.race([readCatalog().catch(() => undefined), aborted]);
        if (catalog?.variants.length) {
          const { variants, parameters } = catalog;
          try { model = normalizeNativeModelSelection(model, variants, parameters); }
          catch (error) { if (!(error instanceof AppError) || error.code !== 'INVALID_NATIVE_MODEL') throw error; }
          fallbackModel = flatNativeModelVariant(model, variants, parameters);
        }
      } finally { abortListener?.[Symbol.dispose](); }
    }
    return streamCursorDiscussion(launch, { ...request, model }, { fallbackModel });
  }

  async listModels(host: AgentHost, query: AgentModelQuery) {
    const { native } = this.parts(host, query.profile);
    const launch = this.launchFor(query.profile);
    const context = { cwd: await queryDirectory(query.project, { backendId: this.id, id: query.profile.id }) };
    const variants = await native.models(context, launch);
    if (!variants.length) {
      const reason = native.modelListError(context, launch);
      throw new AppError('MODEL_CATALOG_UNAVAILABLE', reason ?? 'The Cursor CLI model catalog is unavailable; try again shortly', 503, reason ? { reason } : undefined);
    }
    return nativeModelCatalogFromVariants(variants, native.modelParameters(context, launch));
  }

  readHistory(host: AgentHost, context: AgentContext, options?: AgentHistoryOptions) {
    this.parts(host, context.profile);
    const configDir = cursorProjectConfigDir(this.launchFor(context.profile).configDir, this.options.stateDir, context.project, context.session);
    return readCursorShare(context, configDir, options);
  }

  async interaction(host: AgentHost, context: AgentContext) {
    const { native, port } = this.parts(host, context.profile);
    return (await native.interaction(port.getSession(context.session.id))) ?? undefined;
  }

  requestInterrupt(_host: AgentHost, sessionId: string): void {
    requestCursorInterrupt(sessionId);
  }

  dispatchHold(_host: AgentHost, context: AgentContext): AgentDispatchHold {
    try {
      return this.shutdown ? undefined : this.built?.native.dispatchHold(context.session);
    } catch {
      return undefined;
    }
  }

  configWait(_host: AgentHost, context: AgentContext) {
    if (this.shutdown || !context.session.configPending) return undefined;
    const status = this.built?.native.status(context.session.id);
    const hold = this.dispatchHold(_host, context);
    if (!status || status.phase === 'offline') {
      if (hold === 'turn_running') return { cause: 'applying', needsTerminal: false };
      return context.session.terminalId ? { cause: 'next_launch', needsTerminal: false } : undefined;
    }
    if (status.interaction || status.requiredAction?.reason === 'login') {
      return { cause: 'interaction', needsTerminal: status.requiredAction?.target === 'terminal' };
    }
    if (status.requiredAction?.reason === 'terminal') {
      return { cause: status.notice?.includes('草稿') || status.notice?.toLowerCase().includes('draft') ? 'composer_draft' : 'surface_unknown', needsTerminal: true };
    }
    if (status.phase === 'busy') return { cause: 'foreground_busy', needsTerminal: false };
    if (hold === 'attention') return { cause: status.phase === 'attention' ? 'composer_draft' : 'surface_unknown', needsTerminal: true };
    if (status.phase === 'starting') return { cause: 'starting', needsTerminal: false };
    if (status.activity?.background) return { cause: 'live_background_work', needsTerminal: false };
    return { cause: 'applying', needsTerminal: false };
  }

  status(host: AgentHost, context: AgentContext) {
    const status = this.parts(host, context.profile).native.status(context.session.id);
    return this.activities.get(context.session.id)?.tracker.status(status) ?? status;
  }

  /**
   * Read-only proof that `run`'s input is no longer sitting in Cursor's composer, follow-up queue,
   * or an active turn. Mirrors Claude's passive `canReleaseInput` check so "Check status" can
   * offer "Continue" when an unconfirmed prompt was genuinely dropped.
   */
  canReleaseInput(host: AgentHost, context: AgentContext, run: AgentRunRef): Promise<boolean> {
    return this.verifyRelease(host, context, run, false);
  }

  /**
   * Automatic queue recovery proof: requires both the passive idle/empty-composer proof and a
   * later, distinct, completed Cursor turn in the same chat after `run` was sent.
   */
  canReleaseAfterLaterTurn(host: AgentHost, context: AgentContext, run: AgentRunRef): Promise<boolean> {
    return this.verifyRelease(host, context, run, true);
  }

  async withdrawUnconfirmedInput(host: AgentHost, context: AgentContext, run: AgentRunRef, beforeWrite: () => void): Promise<boolean> {
    const { port, live } = this.parts(host, context.profile);
    const session = port.getSession(context.session.id);
    if (!session.terminalId || session.nativeSessionId !== run.nativeSessionId || !this.terminalSteerTargetStopped(port, run)) return false;
    return withdrawCursorTerminalSteer(host, run, session.terminalId, live, beforeWrite, async () =>
      await host.transcript.withSource(session.id, source =>
        source instanceof CursorTranscriptSource && source.canReleaseTerminalSteer(run, true)) === true);
  }

  /** A confirmed user stop can leave its inline assistant step in the store's root indefinitely. */
  private terminalSteerTargetStopped(port: CursorPort, run: AgentRunRef): boolean {
    if (!run.nativeSessionId || !run.nativeTurnId) return false;
    const nativeSessionId = run.nativeSessionId;
    const ids = [run.nativeTurnId, ...run.previousTurnIds ?? []];
    for (const nativeTurnId of ids) {
      const owners = port.runsOfTurn(run.sessionId, nativeSessionId, nativeTurnId);
      if (owners.some(owner => owner.id !== run.id && !owner.intent && owner.delivery === 'cancelled'
        && owner.state === 'interrupted' && (owner.stage === 'interrupted' || owner.stage === 'provider_cancelled'))) return true;
    }
    return false;
  }

  private async verifyRelease(host: AgentHost, context: AgentContext, run: AgentRunRef, requireLaterTurn: boolean): Promise<boolean> {
    try {
      const { native, steering, port, live, receipts } = this.parts(host, context.profile);
      const sessionId = context.session.id;
      await this.reconcileLiveReceipts(host, receipts, port, sessionId).catch(() => undefined);
      await native.refreshStatus(sessionId);
      await host.transcript.drain(sessionId);
      const session = port.getSession(sessionId);
      const terminalId = session.terminalId;
      const chatId = session.nativeSessionId;
      if (session.archivedAt || !terminalId || !chatId || !run.nativeSessionId || run.nativeSessionId !== chatId) return false;
      const terminalSteer = isCursorSteerBoundary(run.nativeInputBoundary);
      const status = this.status(host, context);
      const busyRelease = requireLaterTurn && !terminalSteer && status.phase === 'busy';
      if ((!busyRelease && (status.phase !== 'idle' || status.activeTurn)) || status.interaction
        || status.activity?.background || status.activity?.compacting) return false;
      const steerTurn = steering.activeTurn(session);
      if ((!busyRelease && steerTurn) || (busyRelease && steerTurn && steerTurn.nativeSessionId !== chatId)
        || port.dialogs.isResponding(terminalId)) return false;
      const liveBefore = live.read(chatId);
      if (!busyRelease && liveBefore && !liveBefore.sealed) return false;
      let later: Parameters<CursorTranscriptSource['canReleaseInput']>[1];
      if (requireLaterTurn) {
        const sentAt = run.inputSentAt ?? run.dispatchAt;
        if (sentAt === undefined) return false;
        const stepAt = liveBefore ? Date.parse(liveBefore.at) : undefined;
        if (stepAt !== undefined && (!Number.isFinite(stepAt) || !(stepAt > sentAt))) return false;
        const prompt = run.renderedText ?? run.inputText;
        const rejectPrompts = [prompt, run.inputText !== prompt ? run.inputText : undefined].filter((value): value is string => Boolean(value));
        const activeTurnId = liveBefore?.turn ?? (busyRelease ? status.activeTurn?.turnId ?? status.activeTurnId ?? steerTurn?.turnId : undefined);
        later = {
          chatId,
          ...(activeTurnId ? { turnId: activeTurnId } : {}),
          ...(stepAt !== undefined ? { stepAt } : {}),
          sentAt,
          ...(liveBefore?.prompt ? { livePrompt: liveBefore.prompt } : {}),
          ...(busyRelease ? { allowActive: true } : {}),
          ...(run.nativeTurnId ? { rejectTurnIds: [run.nativeTurnId] } : {}),
          ...(run.nativeMessageId ? { rejectMessageIds: [run.nativeMessageId] } : {}),
          rejectPrompts,
        };
      }
      const stopped = terminalSteer && this.terminalSteerTargetStopped(port, run);
      const releasable = await host.transcript.withSource(sessionId, (source, w) =>
        source instanceof CursorTranscriptSource && (terminalSteer
          ? !requireLaterTurn && source.canReleaseTerminalSteer(run, stopped) : source.canReleaseInput(w, later)));
      if (releasable !== true) return false;
      return await verifyTerminalInputRelease({
        terminals: host.terminals,
        terminalId,
        requireUnowned: requireLaterTurn || terminalSteer,
        matchesTerminal: () => {
          const view = port.findTerminal(terminalId);
          return Boolean(view && view.kind === 'cursor' && view.sessionId === session.id
            && view.projectId === session.projectId && view.state !== 'exited');
        },
        verify: async terminal => {
          const frame = await captureCursorPane(host.terminals, terminal, true);
          if (!frame || terminalSteer && !cursorTerminalSteerIdle(frame)) return false;
          const surface = inspectCursorSurface(frame);
          const { state: parsed, controls } = surface;
          if (!parsed.footer || parsed.phase !== (busyRelease ? 'busy' : 'idle') || parsed.subview) return false;
          if (controls.exitArmed || controls.followUps || (!busyRelease && controls.stoppable)) return false;
          if (busyRelease && surface.followUpTray.kind !== 'absent') return false;
          if (!cursorComposerEmpty(surface)) return false;
          if (await port.dialogs.current(sessionId)) return false;
          return true;
        },
        postVerify: async () => {
          const latest = port.getSession(sessionId);
          const latestStatus = this.status(host, context);
          const liveAfter = live.read(chatId);
          if (!busyRelease && liveAfter && !liveAfter.sealed) return false;
          if ((requireLaterTurn || terminalSteer) && (liveAfter?.turn !== liveBefore?.turn || (!busyRelease && liveAfter?.step !== liveBefore?.step))) return false;
          if (terminalSteer && !await host.transcript.withSource(sessionId, source =>
            source instanceof CursorTranscriptSource && source.canReleaseTerminalSteer(run, stopped))) return false;
          const latestSteerTurn = steering.activeTurn(latest);
          return !latest.archivedAt && latest.terminalId === terminalId && latest.nativeSessionId === chatId
            && latestStatus.phase === (busyRelease ? 'busy' : 'idle') && (busyRelease || !latestStatus.activeTurn) && !latestStatus.interaction
            && !latestStatus.activity?.background && !latestStatus.activity?.compacting
            && (busyRelease ? (!latestSteerTurn || latestSteerTurn.nativeSessionId === chatId) : !latestSteerTurn)
            && !port.dialogs.isResponding(terminalId);
        },
      });
    } catch { return false; }
  }

  /** One conversation's activity tracker and its live listeners, shared by subscribers and the compaction hook. */
  private activityEntry(host: AgentHost, sessionId: string, native: NativeService) {
    let entry = this.activities.get(sessionId);
    if (!entry) {
      const tracker = new CursorActivities();
      tracker.onTask = activity => this.fileTask(host, sessionId, activity);
      const listeners = new Set<AgentReport>();
      tracker.onChange = () => {
        const status = tracker.status(native.status(sessionId));
        for (const target of listeners) target({ type: 'status', status });
      };
      entry = { tracker, listeners };
      this.activities.set(sessionId, entry);
    }
    return entry;
  }

  observe(host: AgentHost, context: AgentContext, report: AgentReport) {
    const { native, steering, port, receipts } = this.parts(host, context.profile);
    const sessionId = context.session.id;
    steering.bind(sessionId);
    void steering.hydrate(context.session).catch(() => undefined);
    // A CLI taken over after a restart or resumed in the terminal may already be streaming an unconfirmed prompt.
    void this.reconcileLiveReceipts(host, receipts, port, sessionId).catch(() => undefined);
    void steering.launchArgs().catch(() => undefined);
    const { tracker, listeners } = this.activityEntry(host, sessionId, native);
    listeners.add(report);
    // Every subscriber sees the same tracker, so a job frame is taken in once and announced to all of them.
    const stop = native.subscribe(sessionId, message => {
      tracker.observe(message);
      const control = controlOf(message, tracker);
      if (control) report(control);
    });
    return () => {
      stop();
      listeners.delete(report);
      if (!listeners.size && this.activities.get(sessionId)?.tracker === tracker) this.activities.delete(sessionId);
    };
  }

  /**
   * The conversation's chat store, read into the journal from each lane's cursor (sync v3). It reads
   * whichever chat the session follows now, and wakes on what the service already watches: its own
   * check of the store (the frames it emits) and the CLI's hooks.
   */
  transcriptSource(host: AgentHost, context: AgentContext): AgentTranscriptSource {
    const { native, profile: base, port, live, steering, receipts } = this.parts(host, context.profile);
    const sessionId = context.session.id;
    this.launchFor(context.profile);
    const launchNow = () => this.sessionLaunch(port.getSession(sessionId), base);
    return new CursorTranscriptSource({
      sessionId,
      live,
      onLiveRead: chatId => receipts.reconcile(host, sessionId, chatId),
      chatsDir: () => {
        const session = port.getSession(sessionId);
        const project = port.getProject(session.projectId);
        return workspaceChatsDir(cursorProjectConfigDir(launchNow().configDir, this.options.stateDir, project, session), project.cwd);
      },
      chatId: () => port.getSession(sessionId).nativeSessionId,
      previousChatIds: () => port.getSession(sessionId).previousNativeSessionIds ?? [],
      tailState: (chatId, turnId) => {
        const session = port.getSession(sessionId);
        if (session.nativeSessionId !== chatId) return;
        const terminal = session.terminalId ? port.findTerminal(session.terminalId) : undefined;
        if (!session.archivedAt && terminal && terminal.state !== 'exited') return 'live';
        const observed = steering.recordedOutcome(sessionId, { nativeSessionId: chatId, turnId });
        if (observed) return observed;
        const run = port.runsOfTurn(sessionId, chatId, turnId).find(run => run.intent !== 'steer');
        if (run?.state === 'failed') {
          const error = run.error && redactSensitiveText(redactCursorOutput(launchNow(), run.error));
          return { status: 'failed', ...(error ? { error } : {}) };
        }
        if (run?.state === 'completed' || run?.state === 'cancelled') return { status: run.state };
        if (run?.state === 'interrupted') return { status: run.stage === 'provider_cancelled' ? 'cancelled' : 'interrupted' };
        return terminal?.state === 'exited' ? 'exited' : undefined;
      },
      ...(host.workspaceChanges ? { observedChanges: (toolCallId: string) => host.workspaceChanges?.changes(sessionId, toolCallId) } : {}),
      additionalContext: (text, sourceNativeId, createdAt) => steering.transcriptReceipts(sessionId, text, sourceNativeId, createdAt),
      terminalSteers: () => host.runs.find(sessionId, { unfinished: true }),
      signals: listener => this.followTranscript(native, sessionId, listener),
    });
  }

  private followTranscript(native: NativeService, sessionId: string, listener: CursorTranscriptSignals): () => void {
    let listeners = this.transcriptSignals.get(sessionId);
    if (!listeners) this.transcriptSignals.set(sessionId, listeners = new Set());
    listeners.add(listener);
    let stop = () => {};
    try {
      stop = native.subscribe(sessionId, message => {
        if (message.type === 'subagent') listener.subagent(message.toolCallId, message.agentId);
        if (message.type === 'reset' || message.type === 'append' || message.type === 'draft' || message.type === 'subagent'
          || (message.type === 'status' && message.status.phase === 'offline')) listener.changed();
      });
    } catch { /* not a conversation the service follows: the hooks still wake it */ }
    return () => {
      stop();
      listeners.delete(listener);
      if (!listeners.size && this.transcriptSignals.get(sessionId) === listeners) this.transcriptSignals.delete(sessionId);
    };
  }

  /** The conversation is closed or no longer watched here: its observation state goes; the CLI is the terminal service's. */
  stop(_host: AgentHost, sessionId: string): void {
    this.activities.get(sessionId)?.tracker.settleTasks();
    this.activities.delete(sessionId);
    this.built?.steering.dispose(sessionId);
    this.built?.native.dispose?.(sessionId);
  }

  detach(host: AgentHost, sessionId: string): void { this.stop(host, sessionId); }

  /**
   * Shuts the runtime down in the order it was wired: the hook server, the unused warm processes, then the
   * observation of conversations. A session's CLI keeps running.
   */
  close(): Promise<void> {
    return this.shutdown ??= (async () => {
      this.stopUsageChanges?.();
      this.stopLiveUsageWatch?.();
      this.stopLiveUsageWatch = undefined;
      this.usageListeners.clear();
      this.liveUsageListeners.clear();
      this.liveUsageEmitted.clear();
      this.seededStandingChats.clear();
      this.reseedStandingSessions.clear();
      for (const stop of [...this.externalFollows]) stop();
      this.externalFollows.clear();
      this.externalSessions.clear();
      this.usageHost = undefined;
      this.configs.clear();
      // Taken out first: fronts started by a build that then threw have no parts to be closed with.
      const fronts = this.fronts;
      this.fronts = undefined;
      const built = this.built;
      if (!built) { await fronts?.close(); return; }
      await built.usage.close();
      await built.steering.close();
      await built.runtime.close();
      built.native.closeAll();
      built.titles.disposeAll();
      built.receipts.close();
      built.live.close();
      await fronts?.close();
    })();
  }
}

/** What the control path takes of a watch message: the transcript itself is read into the journal instead. */
function controlOf(message: WatchMessage, tracker: CursorActivities): AgentControlMessage | undefined {
  switch (message.type) {
    case 'status': return { type: 'status', status: tracker.status(message.status) };
    case 'subagent': return { type: 'subagent', toolCallId: message.toolCallId, agentId: message.agentId, ...(message.running !== undefined ? { running: message.running } : {}) };
    case 'session': return { type: 'session' };
    case 'reset': case 'append': case 'draft': return undefined;
    default: return message;
  }
}
