import { captureTranscriptFile, inheritedBytes } from '../shared/transcript-file.js';
import { contextTranscriptRows } from '../shared/context-transcript.js';
import { queryDirectory } from '../shared/query-directory.js';
import { withStandingProbe } from './standing.js';
import { extensionsOffNames } from '../../extension-toggles.js';
import { probeClaudeLoadedExtensions } from './loaded-extensions.js';
import { CLAUDE_EXTENSION_LAYOUT } from './extensions-layout.js';
import { randomUUID } from 'node:crypto';
import { rm, stat, utimes } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { ModelInfo, NativeActivity, NativeBackendCapabilities, NativeInteraction, NativeInteractionResponse, NativeInteractionResult, NativeRuntimeActionRequest, NativeSlashItem, NativeStatus, NativeTurnTarget, NativeWorkbenchEvent, Project, Run, Session, TerminalInfo } from '../../../../../packages/contracts/src/index.js';
import { AGENT_CALL_BUDGET, SESSION_REFERENCE_BUDGET } from '../../../../../packages/contracts/src/index.js';
import { AppError, sessionInTerminal } from '../../errors.js';
import { activityId } from '../../journal/activity.js';
import { ClaudeActivities } from './activity.js';
import { claudeContextProjection } from './context-transcript.js';
import { leadsWithCommand, leadWithInlineSkill, probeClaudeSlashItems } from './slash.js';
import { slashTokens } from '../shared/slash-tokens.js';
import { DeferredSteerInputs } from '../shared/deferred-steer.js';
import { readClaudeShare } from './share-read.js';
import { launchSource, modelSourceOf } from '../shared/model-source.js';
import { inputAttachment, materializeNativeInput } from '../attachments.js';
import type { NativeBackendAvailability, NativeBackendConfigurePatch, NativeBackendConfigureResult, NativeBackendDriver, NativeBackendHost, NativeInterruptOptions, NativeInterruptOutcome, NativeBackendOpenResult, NativeBackendProfileConfig, NativeBackendSendRequest, NativeBackendTraits, NativeControlMessage, NativeFork, NativeShareReadOptions, NativeDriverExtensions, NativeDriverExternal, NativeDriverStored, ExternalHolder, ExternalSessionEntry, ExternalSessionScan, NativePtyLaunchSpec, NativePrewarmRequest, NativePrewarmResult, StandingLaunch } from '../types.js';
import { MAX_PREVIOUS_NATIVE_SESSIONS } from '../types.js';
import { ClaudeHookBridge } from './hook-bridge.js';
import { WarmPool, canonicalPathSync } from '@riffet/plugin-api/kit';
import { warmTerminals } from '../shared/warm-terminals.js';
import { claudeWarmKey, sessionClaudeWarmKey, startClaudeWarm, stopClaudeWarm, type ClaudeWarm } from './warm.js';
import type { UsageTranscript } from '../../../../../packages/plugin-api/src/kit/stats.js';
import { ClaudeStepMetering, claudeHistoryMetrics, claudeUsageRecord, runForClaudeStep } from './metering.js';
import { findClaudeTranscript, forkClaudeTranscript } from './transcript-files.js';
import { readClaudeImage } from './image-snapshots.js';
import { claudeSubagentFingerprint, listClaudeSubagentFiles, readClaudeMeasurements } from './step-meter.js';
import { mapRow, type MapperState } from './row-mapper.js';
import { claudeSamePrompt, type ClaudeRow } from './rows.js';
import { ClaudeTranscriptChanges, ClaudeTranscriptSource, hasClaudeConversation } from './transcript-source.js';
import { servingClaudeCursor } from './transcript-reads.js';
import { cursorTurn, decode, sameFile } from './lane-read.js';
import { ClaudeScreenFeed } from './live/feed.js';
import { claudeHolders, scanClaudeSessions, type ClaudePaneProcessProvider } from './external.js';
import type { TranscriptSource } from '../../journal/ingest.js';
import { readClaudeRequests } from './request-records.js';
import { ClaudeAutoModeChecks } from './auto-mode.js';
import { string, executableOf, runHelp, backendId, CLAUDE_CLI_VERSIONS, CLAUDE_PERMISSIONS, asRecord, configDirOf, profileEnv, providerEnv, pause, screenDialogEndorsed, claudeAvailability, readClaudeOwnerGateway } from './launch.js';
import { normalizeClaudeModel, selectedModel, validateModelSelection, gatewayCatalogs, claudeGatewayModels, claudeModels } from './models.js';
import { QUICK_EXIT_MS, QUICK_EXIT_LIMIT, ClaudeSessionRuntime } from './runtime.js';
import { recordCompatSignal } from '../../compat-signals.js';
import { agree, lifecycleOf } from '../../store/run-lifecycle.js';
import { releasedWithoutReceipt } from '../input-release.js';
import { workspaceObserver, type WorkspaceObserver } from '../shared/workspace-observer.js';
export { CLAUDE_CLI_VERSIONS } from './launch.js';
export { CLAUDE_CONFIG_SETTLE_MS } from './binding.js';

const PROFILE_ID = 'local';

/** Older provider session ids kept on a conversation that had to start over. */

/** How long a transcript must sit unwritten before its trailing response is taken as finished. */
const TRANSCRIPT_QUIET_MS = 60_000;

/** Queue rows are native receipt evidence only beyond the exact input fence in this same file. */
function queuedInputEvents(runs: readonly Run[], session: Session, row: ClaudeRow, position: { offset: number; inode?: number; receipt?: { nativeId: string; runId: string; commandId: string }; turnId?: string }): NativeWorkbenchEvent[] {
  const nativeSessionId = session.nativeSessionId;
  const text = string(row.content);
  const at = string(row.timestamp);
  if (!nativeSessionId || !text || !at || row.isSidechain === true || row.agentId !== undefined
    || (row.sessionId !== undefined && row.sessionId !== nativeSessionId)
    || !['enqueue', 'remove'].includes(string(row.operation) ?? '')) return [];
  const created = Date.parse(at);
  if (!Number.isFinite(created)) return [];
  if (row.operation === 'remove') {
    // The queue cursor identifies the exact enqueue even across restart and repeated text.
    const receipt = position.receipt;
    if (!receipt?.nativeId.startsWith(`claude:${nativeSessionId}:queue:`)) return [];
    if (row.reason === 'absorbed_mid_turn') {
      // Update the same receipt with its execution identity. DispatchFeed will deliver that
      // turn's actual outcome to every Run that joined it.
      if (!position.turnId) return [];
      return [{ sequence: 0, sessionId: session.id, runId: receipt.runId, nativeId: receipt.nativeId,
        nativeTurnId: position.turnId, createdAt: at, type: 'native_input_receipt',
        data: { commandId: receipt.commandId, nativeSessionId, content: { type: 'text', text } } }];
    }
    const consumed = row.reason === 'delivered_to_agent';
    return [{ sequence: 0, sessionId: session.id, runId: receipt.runId,
      nativeId: `claude:${nativeSessionId}:queue:${position.offset}:remove`, createdAt: at,
      type: consumed ? 'run_completed' : 'run_cancelled',
      data: { commandId: receipt.commandId, nativeMessageId: receipt.nativeId,
        ...(!consumed ? { reason: 'Claude Code removed the message from its input queue.' } : {}) } }];
  }
  const candidates = runs.flatMap(run => {
    const native = run.native;
    if (!native?.nativeInputBoundary || native.slashCommand || native.backendId !== backendId || native.nativeSessionId !== nativeSessionId) return [];
    let fence: Record<string, unknown> | undefined;
    try { fence = asRecord(JSON.parse(native.nativeInputBoundary)); } catch { return []; }
    if (fence?.type !== 'claude-transcript' || fence.nativeSessionId !== nativeSessionId
      || typeof fence.offset !== 'number' || position.offset < fence.offset
      || (fence.inode !== undefined && fence.inode !== position.inode)
      || created < (native.timings?.dispatchAt ?? Infinity)) return [];
    return [{ run, offset: fence.offset }];
  }).sort((left, right) => right.offset - left.offset);
  // A newer write fences all earlier candidates. Equal boundaries cannot identify one command.
  const selected = candidates[0];
  // The queue holds the prompt as the CLI recorded it, a multi-line paste in its paste wrapper.
  // A released uncertain run still fences earlier runs, but must not claim future inputs by text.
  const sent = selected?.run.native!.renderedText;
  if (!selected || candidates[1]?.offset === selected.offset
    || agree('claude/index.queueReceipt.released', Boolean(selected.run.native!.queueReleasedAt && !selected.run.native!.nativeMessageId), releasedWithoutReceipt(selected.run))
    || sent === undefined || !claudeSamePrompt(sent, text)) return [];
  const { run } = selected;
  const prefix = `claude:${nativeSessionId}:queue:`;
  const receiptId = `${prefix}${position.offset}:enqueue`;
  const storedReceipt = run.native!.nativeMessageId;
  if (storedReceipt && storedReceipt !== receiptId) return [];
  return [{ sequence: 0, sessionId: session.id, runId: run.id, nativeId: receiptId, createdAt: at,
    type: 'native_input_receipt', data: { commandId: run.commandId, content: { type: 'text', text } } }];
}

/**
 * Claude's `/` catalog per profile and project. The composer lists it, and a send that names a
 * `/token` needs it too — to tell a skill from a built-in command — so both share one probe: a
 * listing younger than `maxAgeMs` is reused and a probe already running is joined.
 */
// perf-rules: allow bounded to MAX_SLASH_CATALOGS (32) profile/project keys with FIFO eviction in claudeSlashItems
const slashCatalogs = new Map<string, { items?: NativeSlashItem[]; at: number; request?: Promise<NativeSlashItem[]> }>();
const MAX_SLASH_CATALOGS = 32;
/** How stale a catalog a send may decide by; skills change when files do, not per message. */
const SEND_SLASH_CATALOG_MAX_AGE_MS = 10 * 60_000;

function slashCatalogKey(profile: NativeBackendProfileConfig, cwd: string, standing?: StandingLaunch, extensionsOff?: readonly string[]): { key: string; disabled: string[] } {
  // The menu lists disabled skills too. Dispatch only promotes skills the member actually loaded.
  const disabled = standing ? extensionsOffNames(extensionsOff, 'skill').sort() : [];
  const key = JSON.stringify([profile.id, executableOf(profile), configDirOf(profile), cwd, standing?.pluginDirs, standing?.skillsDir, standing?.mcpConfigFiles, standing?.publicStateRoot, disabled]);
  return { key, disabled };
}

function cachedClaudeSlashItems(profile: NativeBackendProfileConfig, cwd: string, maxAgeMs: number, standing?: StandingLaunch, extensionsOff?: readonly string[]): NativeSlashItem[] | undefined {
  const { key } = slashCatalogKey(profile, cwd, standing, extensionsOff);
  const entry = slashCatalogs.get(key);
  if (!entry?.items || Date.now() - entry.at > maxAgeMs) return undefined;
  return entry.items;
}

function claudeSlashItems(profile: NativeBackendProfileConfig, cwd: string, maxAgeMs: number, standing?: StandingLaunch, extensionsOff?: readonly string[]): Promise<NativeSlashItem[]> {
  const { key, disabled } = slashCatalogKey(profile, cwd, standing, extensionsOff);
  const entry = slashCatalogs.get(key) ?? { at: 0 };
  slashCatalogs.delete(key);
  slashCatalogs.set(key, entry);
  if (slashCatalogs.size > MAX_SLASH_CATALOGS) slashCatalogs.delete(slashCatalogs.keys().next().value!);
  if (entry.items && Date.now() - entry.at <= maxAgeMs) return Promise.resolve(entry.items);
  entry.request ??= withStandingProbe(standing, cwd, args => probeClaudeSlashItems(executableOf(profile), cwd, profileEnv(profile), args), disabled)
    .then(items => { entry.items = items; entry.at = Date.now(); return items; })
    .finally(() => { entry.request = undefined; });
  return entry.request;
}

function isClaudeSessionId(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

/**
 * Claude Code answers slash commands in its own pane, reports turn ends by hook, keeps a message it
 * holds in its input box or queue across a stop, and runs background agents on their own.
 */
export const CLAUDE_TRAITS: NativeBackendTraits = {
  settlesSlashOnSubmit: true,
  startsNewTopic: true,
  survivesRestart: true,
  statusFromJournalTurns: true,
  offlineMayBeRunning: true,
  stopKeepsPendingInput: true,
  // Escape ends a running or approval-waiting turn and does nothing at an idle prompt (stops.ts#STOP_KEY).
  repeatableStop: true,
  detachedSubagents: true,
  cachesModels: true,
  terminalName: 'Claude Code',
  resumesByNativeId: true,
  riffetTools: true,
  mcpToolTimeoutSeconds: AGENT_CALL_BUDGET.mcpToolTimeoutSeconds,
  extensionToggles: { mcp: true, skills: true },
  relaunchesForPendingConfig: true,
  consumesProtocols: ['anthropic-messages'],
  crossFamilyProfileContinuation: true,
  profileSettings: { modelContextWindows: true },
  // Claude Code writes its transcript with the first message; resuming an unused id fails outright.
  resumeNeedsActivity: true,
};

export class ClaudeBackendAdapter implements NativeBackendDriver {
  readonly extensions: NativeDriverExtensions = {
    layout: () => CLAUDE_EXTENSION_LAYOUT,
    loaded: (host, project, profile) => this.loadedExtensions(host, project, profile),
  };
  readonly external: NativeDriverExternal = {
    list: (host, profile, options) => this.listExternalSessions(host, profile, options),
    holder: (host, profile, id) => this.externalHolder(host, profile, id),
    terminalLaunch: (host, session, project, profile) => this.terminalLaunch(host, session, project, profile),
    resumeCommand: (session, profile) => this.resumeCommand(session, profile),
    follow: (host, session, profile) => this.followExternal(host, session, profile),
  };
  readonly stored: NativeDriverStored = {
    usage: (host, session, profile, known, signal) => this.usageTranscript(host, session, profile, known, signal),
    context: (host, session, profile, options) => this.readContextTranscript(host, session, profile, options),
    share: (host, session, profile, options) => this.readShareTranscript(host, session, profile, options),
    image: (host, session, profile, snapshot, maxBytes) => readClaudeImage(host.journal, session, configDirOf(profile), snapshot, maxBytes, host.getProject(session.projectId).cwd),
    requests: (_host, session, profile, options) => readClaudeRequests(session, configDirOf(profile), options.lane, options.agentId, options.signal),
    touch: async (_host, session, profile) => {
      const configDir = configDirOf(profile);
      const at = new Date();
      for (const id of new Set([session.nativeSessionId, ...session.previousNativeSessionIds ?? []].filter((value): value is string => Boolean(value)))) {
        const path = await findClaudeTranscript(configDir, id);
        if (path) await utimes(path, at, at);
      }
    },
  };
  readonly id = backendId;
  readonly label = 'Claude Code';
  readonly traits = CLAUDE_TRAITS;
  readonly cliVersions = CLAUDE_CLI_VERSIONS;
  /** One loopback endpoint for every runtime of this process; see `ClaudeHookBridge`. */
  private readonly bridge: ClaudeHookBridge;

  private bridgeAttempt = 0;
  private bridgeRetry?: NodeJS.Timeout;
  private closing = false;
  /** A CLI started for the next new conversation of the project a page shows (`warm.ts`). */
  private readonly warm = new WarmPool<ClaudeWarm>({
    label: 'claude',
    stop: stopClaudeWarm,
    extend: async (warm, until) => { await warm.terminals.extendReservation(warm.reservation.terminal.id, { ownerToken: warm.reservation.ownerToken, resourceKey: warm.reservation.resourceKey, expiresAt: until }); },
  });
  /** Proves this process made a reservation; it dies with the process, and the host ends what it left. */
  private readonly warmOwner = randomUUID();
  /** Settings and hooks of taken warm CLIs, kept until each CLI exits. */
  private readonly takenWarm = new Set<{ overlay: ClaudeWarm['overlay']; end(): void }>();

  /** What a shell command changed, seen around it; only a served state directory keeps snapshots. */
  private readonly observer?: WorkspaceObserver;
  private readonly autoMode: ClaudeAutoModeChecks;
  private readonly paneProcesses?: ClaudePaneProcessProvider;

  constructor(options: { stateDir?: string; paneProcesses?: ClaudePaneProcessProvider } = {}) {
    this.bridge = new ClaudeHookBridge(options);
    this.autoMode = new ClaudeAutoModeChecks(options.stateDir);
    this.paneProcesses = options.paneProcesses;
    if (options.stateDir) this.observer = workspaceObserver(options.stateDir);
    // The descriptor is how a CLI that outlived the previous server finds this one, so it is published as soon as
    // the server is up, not when the first conversation happens to open. Never blocks start-up.
    if (options.stateDir) this.keepBridgeUp();
  }

  /** Starts the hook bridge, and starts it again (with a growing pause) for as long as that fails. */
  private keepBridgeUp(): void {
    this.bridge.start().then(
      () => { this.bridgeAttempt = 0; },
      error => {
        if (this.closing) return;
        const delay = Math.min(30_000, 1_000 * 2 ** Math.min(this.bridgeAttempt, 5));
        this.bridgeAttempt += 1;
        console.warn('[riffet] claude: the hook bridge could not start; trying again', { attempt: this.bridgeAttempt, retryInMs: delay, error: error instanceof Error ? error.message : String(error) });
        this.bridgeRetry = setTimeout(() => { this.bridgeRetry = undefined; if (!this.closing) this.keepBridgeUp(); }, delay);
        this.bridgeRetry.unref?.();
      },
    );
  }

  /**
   * Where a hook from a conversation with no runtime is sent to be brought up: the service looks the
   * conversation up by its Claude session id and opens it (without launching anything).
   */
  setHookWake(wake: (nativeSessionId: string) => Promise<boolean>): void { this.bridge.setWake(wake); }
  private readonly runtimes = new Map<string, ClaudeSessionRuntime>();
  private readonly creating = new Map<string, Promise<ClaudeSessionRuntime>>();
  private readonly clearing = new Set<string>();
  /** Whom a running conversation wakes when its CLI may have written to the transcript (see `transcript`). */
  private readonly changes = new ClaudeTranscriptChanges();

  normalizeModel(model: string): string { return normalizeClaudeModel(model); }

  /** Profiles sharing a config directory resume each other's conversations: `--resume` reads the same transcript. */
  continuationKey(profile: NativeBackendProfileConfig): string { return canonicalPathSync(configDirOf(profile)); }

  private paneProcessProvider(host: NativeBackendHost): ClaudePaneProcessProvider | undefined {
    if (this.paneProcesses) return this.paneProcesses;
    const candidate = (host.terminal as { paneProcesses?: ClaudePaneProcessProvider }).paneProcesses;
    return typeof candidate === 'function' ? () => candidate.call(host.terminal) : undefined;
  }

  private listExternalSessions(host: NativeBackendHost, profile: NativeBackendProfileConfig, options: ExternalSessionScan): Promise<ExternalSessionEntry[]> {
    const paneProcesses = this.paneProcessProvider(host);
    return scanClaudeSessions(configDirOf(profile), options, paneProcesses ? { paneProcesses } : undefined);
  }

  private async externalHolder(host: NativeBackendHost, profile: NativeBackendProfileConfig, nativeSessionId: string): Promise<ExternalHolder | undefined> {
    const paneProcesses = this.paneProcessProvider(host);
    return (await claudeHolders(configDirOf(profile), paneProcesses ? { paneProcesses } : undefined)).get(nativeSessionId);
  }

  private async terminalLaunch(_host: NativeBackendHost, session: Session, project: Project, profile: NativeBackendProfileConfig): Promise<{ spec: NativePtyLaunchSpec }> {
    const configDir = configDirOf(profile);
    const id = session.nativeSessionId;
    if (!id || !await findClaudeTranscript(configDir, id)) throw new AppError('CLAUDE_SESSION_NOT_FOUND', 'The saved Claude session could not be found in this profile', 404);
    // Plain `--resume`: the terminal runs the reader's own Claude, without Riffet's overlay, hooks or MCP. The
    // overlay is where provider settings normally travel, so the endpoint and key go in the environment instead.
    const { RIFFET_CLAUDE_API_KEY: _helperKey, ANTHROPIC_AUTH_TOKEN: _a, ANTHROPIC_API_KEY: _b, CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR: _c, ...provider } = providerEnv(profile);
    const { credential } = launchSource(profile.config);
    const secretEnv = credential?.kind === 'static' ? { [provider.ANTHROPIC_BASE_URL ? 'ANTHROPIC_AUTH_TOKEN' : 'ANTHROPIC_API_KEY']: credential.key } : undefined;
    return { spec: { command: executableOf(profile), args: ['--resume', id], env: { ...profileEnv(profile), ...provider }, ...(secretEnv ? { secretEnv } : {}), cwd: project.cwd, title: 'Claude Agent' } };
  }

  private resumeCommand(session: Session, profile: NativeBackendProfileConfig): { argv: string[]; env: Record<string, string>; credentialsOmitted?: boolean } {
    if (!session.nativeSessionId) throw new AppError('NATIVE_SESSION_NOT_STARTED', 'This conversation has not started yet', 409);
    // The name the reader would type; the launch resolves it to a path only because the daemon's PATH may lack it.
    const command = string(profile.config.executable)?.trim() || process.env.CLAUDE_CLI?.trim() || 'claude';
    const configDir = string(profile.config.configDir)?.trim();
    const { ANTHROPIC_BASE_URL: endpoint, ANTHROPIC_CUSTOM_HEADERS: headers } = providerEnv(profile);
    return {
      argv: [command, '--resume', session.nativeSessionId],
      env: { ...(configDir ? { CLAUDE_CONFIG_DIR: resolve(configDir) } : {}), ...(endpoint ? { ANTHROPIC_BASE_URL: endpoint } : {}) },
      ...(launchSource(profile.config).credential || headers ? { credentialsOmitted: true } : {}),
    };
  }

  private followExternal(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig): () => void {
    const configDir = configDirOf(profile);
    let file: string | undefined;
    let located: string | undefined;
    let seen = '';
    let busy = false;
    // With no runtime of ours, nothing else wakes the transcript reader when the terminal's CLI writes.
    const timer = setInterval(() => {
      if (busy) return;
      busy = true;
      void (async () => {
        // The id can change under a terminal (`/clear`, a fork), so the stored session is asked each tick.
        const id = host.getSession(session.id)?.nativeSessionId ?? session.nativeSessionId;
        if (id !== located || !file) { located = id; file = id ? await findClaudeTranscript(configDir, id) : undefined; }
        const info = file ? await stat(file).catch(() => undefined) : undefined;
        const stamp = info ? `${info.size}:${info.mtimeMs}` : '';
        if (stamp !== seen) { seen = stamp; if (info) this.changes.emit(session.id); }
      })().catch(() => undefined).finally(() => { busy = false; });
    }, 1000);
    timer.unref();
    return () => clearInterval(timer);
  }

  validateNativeSessionId(nativeSessionId: string): void {
    if (!isClaudeSessionId(nativeSessionId)) throw new AppError('INVALID_CLAUDE_SESSION_ID', 'Claude session id must be a UUID');
  }

  profiles(): NativeBackendProfileConfig[] {
    return [{
      id: PROFILE_ID, backendId, name: 'Claude Code CLI', isDefault: true,
      config: {
        executable: process.env.CLAUDE_CLI?.trim() || 'claude',
        ...(process.env.CLAUDE_CONFIG_DIR ? { configDir: process.env.CLAUDE_CONFIG_DIR } : {}),
      },
    }];
  }

  gatewayProfile(profile: NativeBackendProfileConfig): NativeBackendProfileConfig | undefined {
    return readClaudeOwnerGateway(profile);
  }

  capabilities(_host?: NativeBackendHost, profile?: NativeBackendProfileConfig): NativeBackendCapabilities {
    return {
      supportsSessionReferences: true,
      // Consulted by another Agent (docs/AGENT-CALLS.md §5): reads and read-only commands go through; anything that
      // needs permission is refused rather than asked, since nobody watches a consultation (`ask` stopped it in the probe).
      consultPermission: 'dontAsk',
      backendId, label: this.label, modes: [], permissions: profile ? this.autoMode.permissions(profile) : CLAUDE_PERMISSIONS,
      defaultPermission: profile && this.autoMode.unchecked(profile) ? 'acceptEdits' : 'auto',
      interactionTransport: 'both', supportsResume: true, supportsInterrupt: true,
      supportsSteer: true, steerCapabilities: { attachments: 'files', skills: false, maxChars: 6000 },
      supportsHistory: true, supportsModelSelection: true, supportsModeSelection: false,
      supportsPermissionSelection: true, supportsTerminal: true, supportsPrewarm: true,
      profileFields: { executablePlaceholder: 'claude', configDir: true, disableAutoUpdate: true },
      slashPolicy: { unknown: 'forward', result: 'terminal' },
      slashCommands: [
        // /plan is an interactive TUI command omitted from the stream-json listing.
        { name: 'plan', description: 'Enable Plan mode or view the current plan' },
        { name: 'model', description: 'Change the Claude model' },
        { name: 'permissions', description: 'View native permission rules' },
        // /context and /cost write structured output to the transcript; keep them inline in the conversation.
        { name: 'context', description: 'Visualize current context usage as a colored grid', result: 'conversation' },
        { name: 'cost', description: 'Show the total cost and duration of the current session', result: 'conversation' },
      ],
      compactCommand: 'compact',
      inlineSkills: true,
    };
  }

  async slashItems(host: NativeBackendHost, project: Project | undefined, profile: NativeBackendProfileConfig, session?: Session): Promise<NativeSlashItem[]> {
    return await claudeSlashItems(profile, await queryDirectory(project, profile), 0, project ? host.standing?.launch(project, session) : undefined);
  }

  private async loadedExtensions(host: NativeBackendHost, project: Project, profile: NativeBackendProfileConfig) {
    // A standing conversation loads its own directory's extensions only, so that is what is listed for it.
    const cwd = await queryDirectory(project, profile);
    return await withStandingProbe(host.standing?.launch(project), cwd, args => probeClaudeLoadedExtensions(executableOf(profile), cwd, profileEnv(profile), args));
  }

  async available(_host: NativeBackendHost, profile: NativeBackendProfileConfig): Promise<NativeBackendAvailability> {
    return await claudeAvailability(profile);
  }

  async openOrResume(host: NativeBackendHost, session: Session, project: Project, profile: NativeBackendProfileConfig): Promise<NativeBackendOpenResult> {
    return await host.withSessionLock(session.id, async () => {
      let current = host.getSession(session.id);
      let launchNotice: string | undefined;
      if (current.nativeSessionId && (current.quickExitCount ?? 0) >= QUICK_EXIT_LIMIT) {
        // `--resume` keeps failing at once, so the saved conversation is what the CLI chokes on. Start
        // under a new id instead, and keep the old ones on the session: their transcripts still lead
        // the conversation the reader sees (see `ClaudeTranscriptSource`).
        const previousId = current.nativeSessionId;
        // A watch can still be attaching to the exited CLI. Drain before retiring its input fences.
        await this.creating.get(session.id)?.catch(() => undefined);
        await host.transcript?.drain(session.id, { deliver: true });
        current = host.getSession(session.id);
        if (current.nativeSessionId === previousId && !this.clearing.has(session.id)) {
          await this.dispose(host, session.id);
          current = host.updateSession(session.id, { previousNativeSessionIds: [...(current.previousNativeSessionIds ?? []), previousId].slice(-MAX_PREVIOUS_NATIVE_SESSIONS), quickExitCount: 0, nativeSessionId: undefined });
          launchNotice = `Claude Code 已连续 ${QUICK_EXIT_LIMIT} 次在启动后 ${QUICK_EXIT_MS / 1000} 秒内退出，这次放弃 --resume，以全新的 Claude 会话启动；之前的对话记录仍会显示在本会话中。`;
        }
      }
      if (current.nativeSessionId) this.validateNativeSessionId(current.nativeSessionId);
      if (this.clearing.has(session.id)) throw new AppError('NATIVE_LAUNCH_ABORTED', 'Claude Code is switching conversations', 409);
      const runtime = await this.ensureRuntime(host, current, project, profile, true, launchNotice);
      return { nativeSessionId: runtime.nativeSessionId, ...(runtime.terminalId ? { terminalId: runtime.terminalId } : {}), status: runtime.status };
    });
  }

  async settleBeforeLaunch(host: NativeBackendHost, request: NativeBackendSendRequest): Promise<void | { settled: true }> {
    if (!host.standing?.newTopic?.(request.session.id, request.sourceText ?? request.input.text)) return;
    return await host.withSessionLock(request.session.id, () => this.settleEmptyTopic(host, request));
  }

  private async settleEmptyTopic(host: NativeBackendHost, request: NativeBackendSendRequest): Promise<void | { settled: true }> {
    if (request.input.attachmentIds.length || request.input.context.length || request.input.references?.length) {
      throw new AppError('NATIVE_COMMAND_ARGUMENTS', 'Remove attachments and context references before running this command.', 400);
    }
    const session = host.getSession(request.session.id);
    const nativeSessionId = session.nativeSessionId;
    const assertCurrent = () => {
      const current = host.getSession(session.id);
      if (current.terminalHold) throw sessionInTerminal();
      if (this.clearing.has(session.id) || current.nativeSessionId !== nativeSessionId) {
        throw new AppError('CLI_BUSY', 'Claude Code is switching conversations', 409);
      }
    };
    const hasLiveConversation = () => {
      const runtime = this.runtimes.get(session.id);
      return runtime !== undefined && runtime.nativeSessionId === nativeSessionId && runtime.hasConversation;
    };
    assertCurrent();
    if (nativeSessionId) {
      // A Riffet send is fenced before its observed prompt is written. A terminal send may be
      // known only from its prompt hook while Claude is still writing the transcript.
      if (hasLiveConversation() || host.listRuns?.(session.id).some(run => run.native?.nativeSessionId === nativeSessionId
        && !(run.native.slashCommand ?? run.native.input.text.trimStart().startsWith('/'))
        && agree('claude/index.hasConversation', ['dispatching', 'input_sent', 'observed', 'uncertain'].includes(run.native.delivery),
          ['fenced', 'delivered', 'unconfirmed_blocking', 'unconfirmed_released'].includes(lifecycleOf(run)?.ingress.kind ?? '')))) return;
      const file = await findClaudeTranscript(configDirOf(request.profile), nativeSessionId, request.project.cwd);
      const hasTranscriptConversation = file && await hasClaudeConversation(file, session).catch(() => true);
      assertCurrent();
      if (hasTranscriptConversation || hasLiveConversation()) return;
    }
    request.commitDispatchFence({ backendId, slashCommand: true, renderedText: request.sourceText ?? request.input.text });
    return { settled: true };
  }

  async send(host: NativeBackendHost, request: NativeBackendSendRequest): Promise<void | { settled: true }> {
    const session = host.getSession(request.session.id);
    if (this.clearing.has(session.id)) throw new AppError('CLI_BUSY', 'Claude Code is switching conversations', 409);
    const sourceText = request.sourceText ?? request.input.text;
    const newTopic = host.standing?.newTopic?.(request.session.id, sourceText);
    if (newTopic) {
      const settled = await this.settleEmptyTopic(host, request);
      if (settled) return settled;
    }
    const runtime = await this.ensureRuntime(host, session, request.project, request.profile, true);
    const guardedRequest: NativeBackendSendRequest = { ...request, commitDispatchFence: binding => {
      if (this.clearing.has(session.id) || host.getSession(session.id).nativeSessionId !== runtime.nativeSessionId) {
        throw new AppError('CLI_BUSY', 'Claude Code is switching conversations', 409);
      }
      const run = request.commitDispatchFence(binding);
      this.changes.emit(session.id, true);
      return run;
    } };
    await runtime.start();
    // A new topic is the CLI's `/clear`: the same CLI goes on under a new session id.
    if (newTopic) { await runtime.send(guardedRequest, { deliverText: '/clear', command: true }); return; }
    // Only a message naming a `/token` needs the catalog; one that cannot be listed is sent as
    // typed and judged by its text alone.
    const items = slashTokens(sourceText).length
      ? await claudeSlashItems(request.profile, request.project.cwd, SEND_SLASH_CATALOG_MAX_AGE_MS, host.standing?.launch(request.project, session), session.extensionsOff).catch(() => undefined)
      : undefined;
    const leading = items ? leadWithInlineSkill(sourceText, items) : sourceText;
    const text = leading === sourceText ? request.input.text : `${leading}${request.input.text.slice(sourceText.length)}`;
    await runtime.send(guardedRequest, {
      ...(text === request.input.text ? {} : { deliverText: text }),
      ...(items ? { command: leadsWithCommand(sourceText, items) } : {}),
    });
  }

  async steer(host: NativeBackendHost, request: NativeBackendSendRequest & { target: NativeTurnTarget }): Promise<{ deferred: true }> {
    const runtime = this.runtimes.get(request.session.id);
    if (!runtime) throw new AppError('NATIVE_STEER_TARGET_GONE', 'Claude has no live hook connection for this turn.', 409);
    // Attachment reads happen outside the short target/fence lock. The target is checked again
    // when enqueuing and when the matching native tool returns.
    const sourceText = request.sourceText ?? request.input.text;
    const tokens = slashTokens(sourceText);
    if (tokens.length) {
      const leadingOffset = sourceText.length - sourceText.trimStart().length;
      const hasLeading = tokens.some(token => token.start === leadingOffset);
      const cached = cachedClaudeSlashItems(request.profile, request.project.cwd, SEND_SLASH_CATALOG_MAX_AGE_MS, host.standing?.launch(request.project, request.session), request.session.extensionsOff);
      // Only reject inline skills confirmed in the cached catalog; single-segment paths like `/tmp` and inline command names are prose.
      const invokesKnownSkill = cached?.some(item => item.kind === 'skill' && tokens.some(token => token.name === item.name)) ?? false;
      if (hasLeading || invokesKnownSkill) {
        throw new AppError('NATIVE_STEER_UNSUPPORTED_INPUT', 'Claude guidance cannot invoke commands or skills.', 400);
      }
    }
    for (const id of request.input.attachmentIds) {
      const { attachment } = await inputAttachment(host, id);
      if (attachment.mimeType.startsWith('image/')) throw new AppError('NATIVE_STEER_UNSUPPORTED_INPUT', 'Claude hook guidance cannot carry images.', 400);
    }
    const rendered = await materializeNativeInput(host, request.input);
    if (rendered.text.length > 6000) throw new AppError('NATIVE_STEER_INPUT_TOO_LARGE', 'Claude guidance must fit within 6000 characters including file references.', 400);
    return await host.withSessionLock(request.session.id, () => runtime.steer(request, rendered.text));
  }

  async interrupt(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig, options?: Omit<NativeInterruptOptions, 'checkTarget'>): Promise<NativeInterruptOutcome> {
    return host.withSessionLock(session.id, async () => {
      const runtime = this.runtimes.get(session.id)
        ?? await this.ensureRuntime(host, session, host.getProject(session.projectId), profile, false);
      return runtime.interrupt(options);
    });
  }

  requestInterrupt(_host: NativeBackendHost, session: Session): void {
    this.runtimes.get(session.id)?.requestInterrupt();
  }

  async stopActivity(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig, activityId: string): Promise<NativeActivity> {
    return await host.withSessionLock(session.id, async () => {
      const runtime = this.runtimes.get(session.id)
        ?? await this.ensureRuntime(host, session, host.getProject(session.projectId), profile, false);
      return await runtime.stopActivity(activityId);
    });
  }

  async canReleaseInput(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig, run: Run): Promise<boolean> {
    if (!session.nativeSessionId || !session.terminalId || run.native?.backendId !== backendId
      || run.native.nativeSessionId !== session.nativeSessionId || run.native.terminalId !== session.terminalId) return false;
    try {
      const runtime = this.runtimes.get(session.id)
        ?? await this.ensureRuntime(host, session, host.getProject(session.projectId), profile, false);
      return await runtime.canReleaseInput(run);
    } catch { return false; }
  }

  async canReleaseAfterLaterTurn(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig, run: Run): Promise<boolean> {
    if (!session.nativeSessionId || !session.terminalId || run.native?.backendId !== backendId
      || run.native.nativeSessionId !== session.nativeSessionId) return false;
    try {
      const runtime = this.runtimes.get(session.id)
        ?? await this.ensureRuntime(host, session, host.getProject(session.projectId), profile, false);
      return await runtime.canReleaseAfterLaterTurn(run);
    } catch { return false; }
  }

  async respond(host: NativeBackendHost, session: Session, _profile: NativeBackendProfileConfig, response: NativeInteractionResponse): Promise<NativeInteractionResult> {
    const runtime = this.runtimes.get(session.id);
    if (!runtime) return { status: 'uncertain', message: 'Claude has no live permission request.' };
    return await runtime.respond(response);
  }

  async extendInteraction(_host: NativeBackendHost, session: Session, _profile: NativeBackendProfileConfig, interactionId: string): Promise<NativeInteraction> {
    const runtime = this.runtimes.get(session.id);
    if (!runtime) throw new AppError('NATIVE_INTERACTION_GONE', 'Claude has no live permission request.', 409);
    return runtime.extendInteraction(interactionId);
  }

  /** The status's `runtimeControl`: applying a picked setting now (`runtime.ts#relaunchControl`). */
  async runtimeAction(_host: NativeBackendHost, session: Session, _profile: NativeBackendProfileConfig, request: NativeRuntimeActionRequest): Promise<void> {
    const runtime = this.runtimes.get(session.id);
    if (!runtime) throw new AppError('RUNTIME_CONTROL_UNAVAILABLE', 'Claude Code is not running in this conversation', 409);
    await runtime.runtimeAction(request);
  }

  async configure(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig, patch: NativeBackendConfigurePatch): Promise<NativeBackendConfigureResult> {
    if (patch.mode !== undefined && patch.mode !== 'agent') throw new AppError('NATIVE_MODE_UNSUPPORTED', 'Claude Code does not expose a separate work mode.');
    if (patch.approval !== undefined && !CLAUDE_PERMISSIONS.some(item => item.id === patch.approval)) {
      throw new AppError('INVALID_CLAUDE_PERMISSION', 'Choose a permission mode supported by Claude Code');
    }
    await validateModelSelection(profile, patch.model ?? selectedModel(session, profile));
    return await host.withSessionLock(session.id, async () => {
      session = host.getSession(session.id);
      const runtime = this.runtimes.get(session.id);
      // `profile` is the one the conversation moves to when it differs from what it runs on.
      const switching = profile.id !== (runtime?.profileId ?? session.backendProfileId);
      // `isLive`, never `started`: after a workbench restart the CLI is still running behind its
      // saved terminal while this process has launched nothing, and a change reported as applied
      // only because the record now says so is a silent lie. With nothing live the record is the
      // only place the intent can wait — the next `start`/`open`, or the dispatch that finds this
      // terminal, carries it (see `prepareExistingTerminal`).
      if (!runtime?.isLive()) {
        runtime?.useProfile(profile);
        const pending = session.terminalId && (switching || Object.entries(patch).some(([key, value]) => session[key as keyof typeof patch] !== value));
        return pending ? { ...patch, configPending: true } : { ...patch };
      }
      // The running CLI changes only by a relaunch. Doing it here held the picker for a whole stop and
      // `--resume`, once per click; the change is recorded instead and applied once the picks stop
      // (`deferConfig`), or by the next send, whichever comes first.
      runtime.useProfile(profile);
      const pending = !runtime.launchedMatches({ ...session, ...patch });
      if (pending) await runtime.refreshScreenState();
      return pending || session.configPending ? { ...patch, configPending: pending } : { ...patch };
    });
  }

  afterConfigure(_host: NativeBackendHost, session: Session, profile?: NativeBackendProfileConfig): void {
    const runtime = this.runtimes.get(session.id);
    if (profile) runtime?.useProfile(profile);
    if (session.configPending) runtime?.deferConfig();
    else runtime?.refreshStatus();
  }

  invalidateModels(): void { gatewayCatalogs.clear(); }

  async listModels(_host: NativeBackendHost, _project: Project | undefined, profile: NativeBackendProfileConfig, session?: Session): Promise<ModelInfo[]> {
    const configured = session?.model ?? string(profile.config.defaultModel);
    const [probe, gateway] = await Promise.all([
      runHelp(executableOf(profile)).catch(() => undefined), claudeGatewayModels(profile),
    ]);
    // Claude's built-in aliases name Anthropic's own models, so they are meaningless against a
    // gateway. Ask the gateway what it serves; `--model` forwards any id verbatim.
    return claudeModels(configured, gateway, probe, modelSourceOf(profile.config) !== undefined, profile);
  }

  private async readContextTranscript(_host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig, options: { maxBytes: number; signal: AbortSignal }): Promise<NativeWorkbenchEvent[]> {
    if (!session.nativeSessionId) return [];
    const events: NativeWorkbenchEvent[] = [];
    const budget = { bytes: 0, rows: 0 };
    let sequence = 0;
    for (const id of [...(session.previousNativeSessionIds ?? []), session.nativeSessionId]) {
      options.signal.throwIfAborted();
      const file = await findClaudeTranscript(configDirOf(profile), id, undefined, options.signal);
      if (!file) throw new AppError('SESSION_REFERENCE_UNAVAILABLE', 'The native history file is unavailable', 409);
      const state: MapperState = { turnAt: session.createdAt, calls: new Map(), tasks: new Map(), activities: new ClaudeActivities(session.id) };
      const originIdentity = { kind: true, handback: true } as const;
      const overflowProjection = {
        type: true, isSidechain: true, isMeta: true, isCompactSummary: true, agentId: true, sessionId: true, turnOrigin: true,
        origin: originIdentity, attachment: { type: true, origin: originIdentity },
      } as const;
      const eligible = (row: ClaudeRow) => {
        if (row.isSidechain === true || row.agentId !== undefined || row.isCompactSummary === true
          || row.sessionId !== undefined && row.sessionId !== id) return false;
        if (row.type === 'assistant') return true;
        const attachment = asRecord(row.attachment);
        const origin = asRecord(row.type === 'attachment' ? attachment?.origin : row.origin);
        if (origin?.handback === true || origin?.kind === 'task-notification') return false;
        const peer = origin?.kind === 'peer' || origin?.kind === 'coordinator';
        if (row.type === 'attachment') return attachment?.type === 'queued_command' && peer;
        return row.type === 'user' && (row.isMeta !== true || peer || row.turnOrigin === 'scheduled');
      };
      for await (const { row, line } of contextTranscriptRows(file, claudeContextProjection, { ...options, allowAppend: true, overflowProjection }, budget, eligible)) {
        for (const event of mapRow(row, line, { ...session, nativeSessionId: id }, state, { unbounded: true })) {
          if (event.type !== 'user_message_chunk' && event.type !== 'agent_message_chunk') continue;
          if (events.length >= SESSION_REFERENCE_BUDGET.scanRows) throw new AppError('SESSION_REFERENCE_UNAVAILABLE', 'The native transcript projection exceeds the scan budget', 409);
          events.push({ ...event, sequence: ++sequence });
        }
        // Reference capture drops tool results and summaries made from them. The stored tool map
        // exists for timeline projection and must not retain an unneeded call for every row here.
        state.calls.clear();
      }
    }
    return events;
  }

  private readShareTranscript(_host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig, options?: NativeShareReadOptions) {
    return readClaudeShare(session, configDirOf(profile), options);
  }

  /**
   * The conversation's transcripts as the session journal reads them (`transcript-source.ts`). Read-only
   * on the CLI's files; a running conversation wakes it from its hooks and its transcript poll, and lends
   * it what it knows about its rows (the run a prompt belongs to, a prompt it rewrote). Its terminal is looked at for
   * the text the CLI draws before writing it (`live/`).
   */
  transcript(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig): TranscriptSource {
    const configDir = configDirOf(profile);
    const current = () => { try { return host.getSession(session.id); } catch { return session; } };
    const runtime = () => this.runtimes.get(session.id);
    const steering = new DeferredSteerInputs(host, { backendId, sessionId: session.id, currentTarget: () => undefined });
    const tail = host.terminal.tail?.bind(host.terminal);
    const metering = new ClaudeStepMetering(host, session.id, message => runtime()?.emitMetrics(message));
    const source: ClaudeTranscriptSource = new ClaudeTranscriptSource({
      sessionId: session.id,
      ...(tail ? {
        screen: new ClaudeScreenFeed({ terminalId: () => current().terminalId, tail, observe: (id, callback) => host.terminal.observe(id, callback) }),
        drift: drift => {
          console.warn('[claude] live draft differs from its transcript text', drift);
          recordCompatSignal('claude', 'screen-drift');
          // On a version whose screens were never captured, a drift means the layout moved: stop drafting.
          void runtime()?.untestedVersion().then(version => { if (version) source.stopLive(); }).catch(() => undefined);
        },
      } : {}),
      nativeSessionId: () => current().nativeSessionId,
      previousNativeSessionIds: () => current().previousNativeSessionIds ?? [],
      locate: nativeSessionId => findClaudeTranscript(configDir, nativeSessionId),
      reportedPath: id => runtime()?.nativeSessionId === id ? runtime()?.transcriptPath : undefined,
      inheritedBytes: nativeSessionId => inheritedBytes(current(), nativeSessionId),
      watch: wake => this.changes.on(session.id, wake),
      active: () => {
        const state = current().state;
        return state === 'starting' || state === 'running' || state === 'waiting' || state === 'cancelling'
          || runtime()?.pendingSend !== undefined;
      },
      exited: () => runtime()?.exitedAt,
      hooks: {
        inputRuns: () => host.listRuns?.(session.id) ?? [],
        inputRun: host.getRun ? id => { try { return host.getRun?.(id); } catch { return undefined; } } : undefined,
        inputPromptId: commandId => runtime()?.deliveredPromptId(commandId),
        mainChanged: events => runtime()?.journalChanged(events),
        measurements: (steps, ended, serving) => metering.publish(steps, ended, serving),
        inputReceipt: event => {
          host.emitEvent(session.id, event);
          runtime()?.settleQueueReceipt(event);
        },
        queueReceipt: event => runtime()?.settleQueueReceipt(event),
        queuedInput: (row, position, runs) => queuedInputEvents(runs, current(), row, position),
        additionalContext: (text, nativeId, createdAt) => steering.receiptEvents(text, nativeId, createdAt),
        putBlob: text => host.journal?.putSessionBlob(session.id, Buffer.from(text)),
        observedChanges: toolUseId => this.observer?.changes(session.id, toolUseId),
        fileSnapshots: toolUseId => this.observer?.snapshots(session.id, toolUseId),
      },
    });
    return source;
  }

  /**
   * A private parse of the JSONL, never the running watcher's instance, so the read cannot advance
   * the stream's emission state. Honor the serving cursor's end for the same file and tail.
   * The quiet period also recovers old histories with no end record after the terminal is gone.
   */
  private async usageTranscript(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig, known?: string, signal?: AbortSignal): Promise<UsageTranscript | undefined> {
    signal?.throwIfAborted();
    // A watched conversation hands every settled response to the ledger as it reads the file; a second
    // full parse here (hundreds of ms for a long one) would only find the same rows. Allow one v6 pass
    // for conversations whose cursor predates subagent JSONL metering.
    if (known?.startsWith('metrics-v6:') && this.runtimes.get(session.id)?.recordsUsage) return undefined;
    const nativeSessionId = session.nativeSessionId;
    const file = nativeSessionId ? await findClaudeTranscript(configDirOf(profile), nativeSessionId, undefined, signal) : undefined;
    signal?.throwIfAborted();
    if (!nativeSessionId || !file) return known === 'none' ? undefined : { generation: 'none', entries: [] };
    const info = await captureTranscriptFile(file);
    const subagentFiles = await listClaudeSubagentFiles(file, signal);
    signal?.throwIfAborted();
    const cursor = decode(servingClaudeCursor(host, session) ?? null);
    const journalEnded = cursor?.f === (session.previousNativeSessionIds?.length ?? 0) && cursor.i === info.ino && cursor.o === info.size
      && cursorTurn(cursor.s)?.open === false && await sameFile(file, cursor);
    const terminal = session.terminalId ? host.findTerminal?.(session.terminalId) : undefined;
    const terminalMayWrite = terminal ? terminal.state !== 'exited' : Boolean(session.terminalId && !host.findTerminal);
    const quiet = !terminalMayWrite && Date.now() - info.mtimeMs >= TRANSCRIPT_QUIET_MS;
    const settled = journalEnded || quiet;
    const subagents = claudeSubagentFingerprint(subagentFiles);
    const generation = `metrics-v6:${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}:${settled ? 'settled' : 'pending'}:${subagents}`;
    if (generation === known) return undefined;
    const steering = new DeferredSteerInputs(host, { backendId, sessionId: session.id, currentTarget: () => undefined });
    // Streamed: a transcript runs to hundreds of megabytes, and only the meter's state is kept (docs/guide/performance.md §3.8).
    const measured = await readClaudeMeasurements(file, session, {
      additionalContext: (text, nativeId, createdAt) => steering.receiptEvents(text, nativeId, createdAt),
    }, info, signal, { subagentFiles, terminalMayWrite, quietMs: TRANSCRIPT_QUIET_MS });
    const steps = measured.filter(step => !step.live || (step.agentKind !== 'subagent' && settled));
    claudeHistoryMetrics(host, session, steps);
    const entries = steps
      .map(step => {
        const runId = runForClaudeStep(host, session.id, step);
        return { ...(runId ? { runId } : {}), usage: claudeUsageRecord(step) };
      });
    return { generation, entries };
  }

  interaction(_host: NativeBackendHost, session: Session): NativeInteraction | undefined { return this.runtimes.get(session.id)?.status.interaction; }

  screenDialogHandoff(session: Session, request: NativeInteraction, dialog: NativeInteraction): (() => boolean) | undefined {
    return this.runtimes.get(session.id)?.screenDialogHandoff(request, dialog);
  }

  afterScreenAnswer(session: Session, screen: string, terminal: TerminalInfo): NativeInteractionResult | undefined {
    return this.runtimes.get(session.id)?.afterScreenAnswer(screen, terminal);
  }

  /** Without a running runtime only the screens that block the CLI by themselves are believed. */
  endorsesScreenDialog(_host: NativeBackendHost, session: Session, dialog: NativeInteraction): boolean {
    return this.runtimes.get(session.id)?.endorsesDialog(dialog) ?? screenDialogEndorsed(dialog, { held: false, turnOpen: false, open: [] });
  }

  dispatchHold(session: Session): 'attention' | 'turn_running' | null | undefined {
    const runtime = this.runtimes.get(session.id);
    if (runtime) return runtime.dispatchHold(Boolean(session.configPending));
    if (session.configPending && session.terminalId && session.nativeSessionId) return 'attention';
  }

  configWait(session: Session) { return this.runtimes.get(session.id)?.configWait(session); }

  status(_host: NativeBackendHost, session: Session): NativeStatus {
    if (this.clearing.has(session.id)) return { phase: 'starting' };
    const runtime = this.runtimes.get(session.id);
    if (runtime) return runtime.status;
    // status() is synchronous, so defer the cold terminal read to subscribe/snapshot. Never
    // report an attached saved TUI as offline while that read is pending. The phase drives loading;
    // an expected reconnect does not need a separate notice.
    return session.terminalId
      ? { phase: 'starting', transcript: 'unavailable' }
      : { phase: 'offline', transcript: 'unavailable' };
  }

  subscribe(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig, listener: (message: NativeControlMessage) => void): () => void {
    const nativeSessionId = session.nativeSessionId;
    if (!nativeSessionId) {
      queueMicrotask(() => listener({ type: 'status', status: { phase: 'offline', transcript: 'unavailable' } }));
      return () => undefined;
    }
    let closed = false;
    void this.ensureRuntime(host, session, host.getProject(session.projectId), profile, false).then(async runtime => {
      if (closed) return;
      const unsubscribe = runtime.subscribe(listener);
      if (closed) unsubscribe();
      await runtime.monitor();
    }).catch(() => {
      if (!closed) listener({ type: 'status', status: { phase: 'offline', transcript: 'unavailable' } });
    });
    return () => { closed = true; const runtime = this.runtimes.get(session.id); runtime?.unsubscribe(listener); };
  }

  async dispose(host: NativeBackendHost, sessionId: string): Promise<void> {
    const runtime = this.runtimes.get(sessionId);
    if (!runtime) return;
    this.runtimes.delete(sessionId);
    await runtime.dispose();
  }

  async prewarm(host: NativeBackendHost, project: Project, profile: NativeBackendProfileConfig, request: Omit<NativePrewarmRequest, 'project' | 'backendProfileId'>): Promise<NativePrewarmResult> {
    if (this.closing) return { state: 'skipped', reason: 'closing' };
    // The tools are known once the CLI has its server; until then the key matches no conversation.
    const key = claudeWarmKey(project, profile, { ...request, tools: '?' });
    return await this.warm.request({ key, ...(request.claimId ? { claimId: request.claimId } : {}), ...(request.renewOnly ? { renewOnly: true } : {}) }, start => startClaudeWarm({
      host, bridge: this.bridge, terminals: warmTerminals(host, backendId), ownerToken: this.warmOwner, project, profile,
      ...(request.model ? { model: request.model } : {}), ...(request.approval ? { approval: request.approval } : {}), ...(request.appearance ? { appearance: request.appearance } : {}), start,
    }));
  }

  async releasePrewarm(_host: NativeBackendHost, claimId: string): Promise<void> {
    await this.warm.release(claimId);
  }

  /**
   * A new conversation launches the warm CLI started for it, if there is one. A runtime a reader built for it
   * before the launch was asked for has launched nothing yet, and gives way.
   */
  private async launchWarm(host: NativeBackendHost, session: Session, project: Project, profile: NativeBackendProfileConfig): Promise<boolean> {
    if (session.nativeSessionId || session.terminalId) return false;
    await this.creating.get(session.id)?.catch(() => undefined);
    const idle = this.runtimes.get(session.id);
    if (idle?.started || idle?.terminalId || !await this.takeWarm(host, session, project, profile)) return false;
    if (idle && this.runtimes.get(session.id) === idle) { this.runtimes.delete(session.id); await idle.dispose(); }
    return true;
  }

  /**
   * Gives a new conversation the warm CLI started for the same launch: its terminal and session id become the
   * conversation's (`claimWarmup`), so the runtime built next takes the running CLI over. The 助理's launch is its own.
   */
  private async takeWarm(host: NativeBackendHost, session: Session, project: Project, profile: NativeBackendProfileConfig): Promise<boolean> {
    if (host.standing?.launch(project, session)) return false;
    const taken = await this.warm.take(sessionClaudeWarmKey(host, session, project, profile), async warm => {
      // The credential first: once the terminal is claimed the conversation owns the CLI, and nothing may fail after.
      warm.mcp?.adopt(session.id);
      await host.terminal.claimWarmup(warm.reservation.terminal.id, { ownerToken: warm.reservation.ownerToken, resourceKey: warm.reservation.resourceKey, sessionId: session.id });
      const kept = { overlay: warm.overlay, end: () => { stop(); this.takenWarm.delete(kept); warm.held.release(); void warm.overlay.dispose(); } };
      const stop = host.terminal.observe(warm.reservation.terminal.id, observation => {
        if (observation.type === 'exit' || (observation.type === 'state' && observation.terminal.state === 'exited')) kept.end();
      });
      this.takenWarm.add(kept);
      return true;
    });
    return taken === true;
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
    const forked = await forkClaudeTranscript(configDirOf(profile), source.nativeSessionId, sourceProject.cwd, targetProject.cwd, {
      ...(options.upToNativeTurnId ? { upToNativeTurnId: options.upToNativeTurnId } : {}),
      ...(options.upToNativeMessageId ? { upToNativeMessageId: options.upToNativeMessageId } : {}),
    });
    return forked ? { nativeSessionId: forked.nativeSessionId, inheritedBytes: forked.bytes, cleanup: () => rm(forked.path, { force: true }).catch(() => undefined) } : undefined;
  }

  async close(): Promise<void> {
    this.closing = true;
    if (this.bridgeRetry) clearTimeout(this.bridgeRetry);
    this.bridgeRetry = undefined;
    await this.warm.close();
    for (const kept of [...this.takenWarm]) kept.end();
    const pending = await Promise.allSettled([...this.creating.values()]);
    const active = new Set(this.runtimes.values());
    for (const item of pending) if (item.status === 'fulfilled') active.add(item.value);
    for (const runtime of active) await runtime.dispose().catch(() => undefined);
    this.runtimes.clear();
    this.creating.clear();
    await this.bridge.close().catch(() => undefined);
  }

  /** The CLI keeps its terminal across /clear. Retire the old reader before publishing the id that rebinds watches. */
  private async adoptClear(host: NativeBackendHost, runtime: ClaudeSessionRuntime, sessionId: string, nextId: string, project: Project, profile: NativeBackendProfileConfig): Promise<ClaudeSessionRuntime | undefined> {
    const stored = host.getSession(sessionId);
    if (this.closing || this.clearing.has(sessionId) || this.runtimes.get(sessionId) !== runtime || stored.nativeSessionId !== runtime.nativeSessionId
      || !isClaudeSessionId(nextId) || stored.previousNativeSessionIds?.includes(nextId)) return;
    this.clearing.add(sessionId);
    try {
      // An input already fenced may still be waiting for its receipt. Stop its key retries while
      // the old transcript still names its native session, so the final read can recognize it.
      const pendingTrimmed = runtime.pendingSend?.command ? runtime.pendingSend.text.trim() : undefined;
      if (pendingTrimmed !== '/clear' && pendingTrimmed !== '/new') runtime.requestInterrupt();
      const transcript = host.transcript;
      if (transcript?.pullMainTail) await transcript.pullMainTail(sessionId, { deliver: true });
      else await transcript?.drain(sessionId, { deliver: true });
      const current = host.getSession(sessionId);
      if (this.closing || this.runtimes.get(sessionId) !== runtime || current.nativeSessionId !== runtime.nativeSessionId) return;
      // Only count Runs the handoff actually releases, after the old transcript had its last chance to claim them.
      const unreceipted = new Set(host.listRuns?.(sessionId).filter(run => run.native?.backendId === backendId
        && run.native.nativeSessionId === runtime.nativeSessionId && !run.native.slashCommand
        && agree('claude/index.unreceipted', run.native.delivery === 'uncertain' && !run.native.nativeMessageId && !run.native.queueReleasedAt, lifecycleOf(run)?.ingress.kind === 'unconfirmed_blocking')).map(run => run.id));
      this.creating.delete(sessionId);
      const retiring = this.dispose(host, sessionId);
      const next = host.setNativeSessionId(sessionId, nextId, [...current.previousNativeSessionIds ?? [], runtime.nativeSessionId].slice(-MAX_PREVIOUS_NATIVE_SESSIONS));
      if (unreceipted.size) for (const run of host.listRuns?.(sessionId) ?? []) {
        if (unreceipted.has(run.id) && agree('claude/index.receiptOrphan', Boolean(run.native?.queueReleasedAt && !run.native.nativeMessageId), releasedWithoutReceipt(run))) runtime.recordReceiptOrphan(run.id);
      }
      // A terminal-only conversation can have no watcher. Register its next hook route before answering Claude.
      const [, replacement] = await Promise.all([retiring, this.ensureRuntime(host, next, project, profile, false)]);
      return replacement;
    } finally { this.clearing.delete(sessionId); }
  }

  private async ensureRuntime(host: NativeBackendHost, session: Session, project: Project, profile: NativeBackendProfileConfig, start: boolean, launchNotice?: string): Promise<ClaudeSessionRuntime> {
    let resumeRequested = Boolean(session.nativeSessionId);
    if (start && !session.nativeSessionId && !launchNotice && await this.launchWarm(host, session, project, profile)) {
      session = host.getSession(session.id);
      resumeRequested = false;
    }
    const current = this.runtimes.get(session.id);
    if (current) {
      if (start && !session.nativeSessionId) host.setNativeSessionId(session.id, current.nativeSessionId);
      if (start) await current.setStartRequested();
      return current;
    }
    const pending = this.creating.get(session.id);
    if (pending) {
      const runtime = await pending;
      if (start) await runtime.setStartRequested();
      return runtime;
    }
    const task = (async () => {
      const nativeSessionId = session.nativeSessionId ?? randomUUID();
      const runtime: ClaudeSessionRuntime = new ClaudeSessionRuntime(host, { ...session, nativeSessionId }, project, profile, resumeRequested, this.bridge,
        nextId => this.adoptClear(host, runtime, session.id, nextId, project, profile), launchNotice, this.changes, this.observer, this.autoMode);
      this.runtimes.set(session.id, runtime);
      try {
        // Publishing the id synchronously rebinds the watch. It must find this launch's runtime.
        if (!session.nativeSessionId && start) host.setNativeSessionId(session.id, nativeSessionId);
        await runtime.monitor();
        if (start) await runtime.setStartRequested();
        return runtime;
      } catch (error) {
        const stored = host.getSession(session.id);
        // A replacement may still point at the previous, exited terminal until its own CLI launches.
        if (start && !session.nativeSessionId && stored.nativeSessionId === nativeSessionId
          && stored.terminalId === session.terminalId && runtime.terminalId === session.terminalId) {
          host.setNativeSessionId(session.id, undefined);
        }
        if (this.runtimes.get(session.id) === runtime) this.runtimes.delete(session.id);
        await runtime.dispose();
        throw error;
      }
    })();
    this.creating.set(session.id, task);
    try { return await task; }
    finally { if (this.creating.get(session.id) === task) this.creating.delete(session.id); }
  }
}
