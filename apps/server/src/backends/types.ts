import type { AccountActionResult, AccountUsageSnapshot } from '@riffet/plugin-api';
import type { AgentDiscussionRequest, AgentDispatchHold, AgentExtensionLayout, AgentInterruptOutcome } from '@riffet/plugin-api/experimental/agent';
import type {
  AppLocale,
  CapabilityReport, CommandObservation, CommandResult, ConfigFile, GatewayProtocol, LoadedExtensions, ModelInfo, NativeActivity, NativeBackendCapabilities, NativeBackendId, NativeBackendProfile, NativeBackendUsage, NativeModelApiProtocol, ExtensionRuntimeReport, ExtensionActionRequest, ExtensionActionResult, ExtensionItem, ExtensionManagementCapabilities,
  NativeInteraction, NativeInteractionResponse, NativeInteractionResult,
  NativeRunConfig, NativeRunInput, NativeRuntimeActionRequest, NativeStatus, NativeStopRequest, NativeStreamMessage, NativeWorkbenchEvent, NativeTurnTarget,
  NativeSlashItem, Project, Run, RunMetrics, Session, TerminalAppearance, TerminalInfo, ShareSelection, ShareTurn, ShareModelInfo,
} from '../../../../packages/contracts/src/index.js';
import type { SyncLane } from '../../../../packages/contracts/src/sync.js';
import type { TraceRequests } from '../../../../packages/contracts/src/trace.js';
import type { StatsSink, UsageTranscript } from '../../../../packages/plugin-api/src/kit/stats.js';
import type { Journal } from '../journal/journal.js';
import type { LaneWriter, TranscriptSource, TurnEndStatus } from '../journal/ingest.js';
import type { TerminalBehaviour, TerminalInteractionControl, TerminalLaunchEnv, TerminalObserver, TerminalService } from '../terminal/service.js';
import type { CliVersionRange } from './shared/cli-version.js';

export type NativeTerminalControls = Pick<TerminalService,
  'get' | 'screen' | 'paste' | 'sendKeys' | 'stop' | 'observe' | 'subscribe' | 'withInteraction' | 'panePid'
  | 'createWarmup' | 'claimWarmup' | 'extendWarmup' | 'listWarmups' | 'stopWarmup'>
  & Partial<Pick<TerminalService, 'surfaceFrame' | 'watchSurface' | 'supportsSurfaceWatch' | 'inspectPane' | 'paneLaunchMarker' | 'adoptPaneLaunch' | 'tail'>>;

export interface AccountAction { ref: string; fingerprint: string }
export type BackendUsageReading = NativeBackendUsage & {
  accountDetails?: AccountUsageSnapshot['details'];
  /** Server-only binding to the benefit offered on this reading. */
  accountAction?: AccountAction;
};

/** Server-only profile settings. Keep secrets and provider command details out of HTTP responses. */
export interface NativeBackendProfileConfig extends NativeBackendProfile {
  config: Record<string, unknown>;
}

/** Confirmed provider evidence for the exact target of a stop. */
export type NativeInterruptOutcome = AgentInterruptOutcome & (
  | { kind: 'interrupted' | 'already_ended'; journaled?: boolean }
  | { kind: 'input_retracted'; commandId?: string }
);

/** Internal options for stopping through the dispatcher. */
export interface NativeInterruptOptions {
  clearPrompt?: boolean;
  hasTargets?: boolean;
  expectedStop?: NativeStopRequest;
  /** Save confirmed evidence before attempting the Journal write. */
  onConfirmed?: (outcome: NativeInterruptOutcome) => void;
  /** The CLI protocol accepted cancellation of this exact turn; this is not an end. */
  onAccepted?: (target: { nativeSessionId: string; turnId: string }) => void;
  /** Check additional evidence from the driver's live status before it writes. */
  checkTarget?: (status: NativeStatus, allowEnded: boolean) => void;
  /** Invalidates a soft attempt before another key or protocol stop can be written. */
  signal?: AbortSignal;
}

/** Live evidence for the actor to describe a pending configuration. The driver validates the apply token. */
export interface NativeConfigWait {
  cause: string;
  apply?: { token: string; backgroundTasks: number; taskNames: string };
  restart?: { token: string };
  needsTerminal: boolean;
}

/** A backend's project config files: an `id` is the driver's own token for a file, and one it does not know fails `CONFIG_NOT_FOUND` (404). */
export interface NativeProjectConfigs {
  list(host: NativeBackendHost, project: Project, profile: NativeBackendProfileConfig): Promise<ConfigFile[]>;
  read(host: NativeBackendHost, project: Project, profile: NativeBackendProfileConfig, id: string): Promise<ConfigFile>;
  write(host: NativeBackendHost, project: Project, profile: NativeBackendProfileConfig, id: string, content: string, expectedHash: string): Promise<ConfigFile>;
  create(host: NativeBackendHost, project: Project, profile: NativeBackendProfileConfig, input: { kind: ConfigFile['kind']; path: string; content: string }): Promise<ConfigFile>;
}

/** An exact process launch selected by a trusted adapter, never accepted from an HTTP body. */
export interface NativePtyLaunchSpec {
  command: string;
  args: string[];
  env?: Record<string, string>;
  /** Secrets the CLI reads from its environment; never placed on any command line. */
  secretEnv?: Record<string, string>;
  cwd: string;
  title?: string;
  /**
   * An opaque, secret-free fingerprint (64 hex digits) kept beside the pane with the pane process it
   * was written for, so the driver can tell its own launch from a look-alike later (`paneLaunchMarker`,
   * `inspectPane`).
   */
  launchMarker?: string;
  /** The terminal kind clients see; `native` unless the backend is the first one Riffet had (`cursor`, the value old clients know). */
  kind?: 'native' | 'cursor';
  /** A live terminal of the session is returned instead of launching another; concurrent launches share one start. */
  reuseLive?: boolean;
  /** True for a companion TUI whose lifecycle does not own the session's phase (e.g. an app-server remote TUI). */
  preserveSessionState?: boolean;
}

/** How many earlier provider sessions a conversation keeps readable (`Session.previousNativeSessionIds`). */
export const MAX_PREVIOUS_NATIVE_SESSIONS = 8;

/** Values that identify the native execution endpoint whose input is about to be sent. */
export interface NativeDispatchBinding {
  backendId?: NativeBackendId;
  nativeSessionId?: string;
  nativeTurnId?: string;
  ownerRunId?: string;
  terminalId?: string;
  terminalEpoch?: number;
  baselineSequence?: number;
  renderedText?: string;
  /** Opaque native entry boundary, persisted with the no-replay fence before provider input. */
  nativeInputBoundary?: string;
  /** See NativeRunDetails.inputReleaseProofRequired. */
  inputReleaseProofRequired?: true;
  /** See `NativeRunDetails.slashCommand`; omit to let the text decide. */
  slashCommand?: boolean;
  resolvedConfig?: NativeRunConfig;
}

/**
 * What a driver reports of a conversation outside its transcript, on the control path (docs/SYNC-V3.md):
 * the provider's status, context and step metrics, a background job's state, a session record it just
 * wrote, and whether a subagent is running (which keeps the conversation busy unless the backend's
 * subagents are detached; `running` absent says nothing new). The transcript itself only reaches clients
 * through the session journal (`transcript`).
 */
export type NativeControlMessage =
  | (Extract<NativeStreamMessage, { type: 'status' }> & {
    /** A dispatch condition changed even when the displayed status stayed the same. */
    recheckDelivery?: true;
  })
  | Extract<NativeStreamMessage, { type: 'context' | 'metrics' | 'job' | 'session' }>
  | { type: 'subagent'; toolCallId: string; agentId: string; running?: boolean };

/** A caller-owned, complete transcript read which neither starts nor observes an execution runtime. */
export interface NativeShareReadOptions {
  selection?: ShareSelection;
  catalogOnly?: boolean;
  messagesOnly?: boolean;
  signal?: AbortSignal;
}

export interface NativeShareTranscript {
  events: NativeWorkbenchEvent[];
  /** Historical model facts keyed by provider message identity. Never exported without filtering. */
  modelInfo?: Record<string, ShareModelInfo>;
  /** Historical facts available only at the native turn boundary. */
  turnModels?: Record<string, ShareModelInfo>;
  /** Conflicting historical contexts must not be replaced by an older dispatch configuration. */
  ambiguousModelTurns?: string[];
  subagents: Array<{ toolCallId: string; agentId: string; title?: string; prompt?: string; subagentType?: string; model?: string; events: NativeWorkbenchEvent[] }>;
  jobs?: import('../../../../packages/contracts/src/index.js').NativeJob[];
  warnings?: string[];
  turns?: ShareTurn[];
  selectedTurnIds?: string[];
}

/** Durable response fence for idempotent native protocol interactions. */
export interface NativeInteractionReceipt {
  fingerprint: string;
  interactionId: string;
  revision: string;
  result: NativeInteractionResult;
  createdAt: string;
}

export interface NativeBackendHost {
  getSession(sessionId: string): Session;
  /** Original input from the real journal or an unassigned new thread, never a partial tail index. */
  firstUserMessage?(sessionId: string): string | undefined;
  getProject(projectId: string): Project;
  /** Every project known to the store; absent in a bare test host. */
  listProjects?(): Project[];
  /** Every session, for a driver that keeps a picture of its own; the plugin host narrows it to the plugin's. Absent in a bare test host. */
  listSessions?(): Session[];
  /** A terminal record as stored (reservations included), without restoring it; absent in a bare test host. */
  findTerminal?(terminalId: string): TerminalInfo | undefined;
  listTerminals?(): TerminalInfo[];
  /** The agent was active in the session at `at`: `lastActivityAt` moves forward only. Returns the session when it moved. */
  recordActivity?(sessionId: string, at: string): Session | undefined;
  /** The profile resolved for this session, including settings for long-lived readers. */
  getProfile?(session: Session): NativeBackendProfileConfig;
  /** A configured profile of `backendId` as the driver would receive it (`config` merged, secrets included); absent when there is none. */
  findProfile?(backendId: NativeBackendId, profileId: string): NativeBackendProfileConfig | undefined;
  updateSession(sessionId: string, patch: Partial<Session>): Session;
  /** A settings change of meaning: applies `patch` and moves `configRevision` in one store write. */
  bumpConfig(sessionId: string, patch: Partial<Session>): Session;
  /** Writes the provider-owned id and, on a handoff, the ids of the earlier conversations in the same write. */
  setNativeSessionId(sessionId: string, nativeSessionId: string | undefined, previousNativeSessionIds?: string[]): Session;
  emit(sessionId: string, message: NativeControlMessage): void;
  /** An event outside the transcript (a steer receipt, a hook-reported turn end), for the dispatcher. */
  emitEvent(sessionId: string, event: NativeWorkbenchEvent): void;
  /**
   * Persist a turn's measured output speed. The Cursor and Claude providers can only be timed
   * while their transcript is being watched, so a reload has to find the number already stored
   * rather than recompute it. Callers pass the turn-to-date aggregate; later calls replace it.
   */
  saveRunMetrics(runId: string, metrics: RunMetrics): void;
  /**
   * The run a client command id belongs to. Claude identifies a turn by the prompt it saw in its
   * own transcript, so mapping that back onto the persisted run needs the store's lookup rather
   * than any provider-side identity.
   */
  findRunIdByCommand(sessionId: string, commandId: string): string | undefined;
  /** Recover the owner of a native user message after prompt delivery and process restarts. */
  findRunIdByNativeMessage(sessionId: string, nativeMessageId: string): string | undefined;
  /** Read durable input boundaries when a protocol reconnects before its input was receipted. */
  listRuns?(sessionId: string): Run[];
  /** Durable associations, including confirmed inputs, for a provider turn after reconnect. */
  findRunsByNativeTurn?(sessionId: string, nativeSessionId: string, turnId: string): Run[];
  /**
   * Statistics ledger. Always set: a process with no ledger installed passes a sink that records
   * nothing. Drivers write settled usage here; the backend service writes transcript events.
   */
  stats: StatsSink;
  /** The session journal, for the blobs a driver keeps beside it (an activity's full text); absent in a bare test host. */
  journal?: Journal;
  /** Prime the shared dialog before publishing a request whose native menu can be more complete. */
  refreshScreenDialog?(sessionId: string): Promise<NativeInteraction | undefined>;
  getInteractionReceipt(sessionId: string, requestId: string): NativeInteractionReceipt | undefined;
  saveInteractionReceipt(sessionId: string, requestId: string, receipt: NativeInteractionReceipt): NativeInteractionReceipt;
  readAttachmentMetadata?(id: string): Promise<import('../../../../packages/contracts/src/index.js').Attachment>;
  readAttachment(id: string): Promise<{ attachment: import('../../../../packages/contracts/src/index.js').Attachment; data: Buffer }>;
  /** Used immediately before a send can cause an external side effect; persists the no-replay fence. */
  commitDispatchFence(runId: string, binding?: NativeDispatchBinding): Run;
  isRunCancelled(runId: string): boolean;
  /** A run as stored, for the plugin host's ownership checks; absent in a bare test host (which then refuses every run id). */
  getRun?(runId: string): Run;
  /** Adapter-only launch helper; validates that cwd belongs to the session workspace. */
  launchPty(session: Session, project: Project, spec: NativePtyLaunchSpec): Promise<TerminalInfo>;
  /** Server-side controls for a driver-launched TUI; never exposed as arbitrary browser commands. */
  terminal: NativeTerminalControls;
  /** Serializes start/configure/send/interrupt for a single session. */
  withSessionLock<T>(sessionId: string, operation: () => Promise<T> | T): Promise<T>;
  /** The same lock for work started from events and timers, which must not join an inherited scope. */
  withDetachedSessionLock?<T>(sessionId: string, operation: () => Promise<T> | T): Promise<T>;
  /** How conversations are read into the session journal (sync v3); absent in a bare test host. */
  transcript?: NativeTranscriptHost;
  /** The Riffet MCP server a launch carries; absent in a bare test host. */
  riffetMcp?: NativeRiffetMcpHost;
  /** What a standing conversation launches with and is told between turns (docs/ASSISTANT.md §4); absent in a bare test host. */
  standing?: NativeStandingHost;
  /** Active workbench conversation rules block for post-compaction reinforcement; absent in a bare test host. */
  conversationRulesText?(sessionId: string): string | undefined;
}

/**
 * How the CLI of a standing conversation is launched. A standing conversation belongs to the owner rather than to
 * a project's work (the 助理): it runs on its own directory's instructions, skills and MCP servers, never the owner's.
 */
export interface StandingLaunch {
  /** Replaces the CLI's built-in system prompt, which is about writing code. */
  systemPromptFile: string;
  /** Where Riffet keeps this member’s memory, scoped to what the conversation can use. */
  memoryDir: string;
  /** MCP server files of the conversation's own directory; the owner's are not loaded. */
  mcpConfigFiles: string[];
  /** Directories in the CLI's plugin layout that hold Riffet's own skills for this conversation, loaded for the launch only. */
  pluginDirs: string[];
  /** Files of the directory the owner writes and the CLI's file tools must not: its rules, and what it launches with. */
  protectedFiles: string[];
  /** Optional override for the context size at which the CLI summarizes on its own; absent follows the model and CLI window. */
  compactAtTokens?: number;
  /** Permission rules allowed without asking, for a conversation nobody answers (the 助理's background runs). */
  allow?: string[];
  /**
   * The files supplied to the model for this conversation, in order: member rules, owner profile, and permitted memory indexes.
   */
  instructionFiles: string[];
  /** ...and the folder of the skills the owner added, one `<name>/SKILL.md` each. */
  skillsDir: string;
  /** Paths the CLI's file tools must not read or write: a member's private files when it answers in a shared chat. */
  hiddenPaths?: string[];
  /** In shared chats, keep other Riffet state private when granting access to this chat's memory. */
  publicStateRoot?: string;
}

export interface NativeStandingHost {
  /** Undefined for a project whose conversations are not standing ones. [session] is the one launching, when there is one. */
  launch(project: Project, session?: Partial<Pick<Session, 'id' | 'origin' | 'agentMemberId'>>): StandingLaunch | undefined;
  /** The conversation's CLI is about to summarize it on its own. */
  compacting?(sessionId: string): void;
  /**
   * Whether the message starts a new topic (docs/ASSISTANT.md §5.5): the model's context starts over in the same
   * conversation, each driver in its own way (Claude Code's `/clear`, a new Codex thread).
   */
  newTopic?(sessionId: string, text: string): boolean;
}

/** Reserved for the Riffet shim. Omit it from lists of user MCP servers. */
export { RIFFET_MCP_NAME } from '../extension-toggles.js';

/**
 * How a CLI starts its Riffet MCP shim: `command` with `args` (`<shim> --credential <credentialFile>`). A CLI that cannot
 * be given its own arguments per process (Cursor's shared plugin directory) runs the shim without `--credential` and
 * names the file in `RIFFET_MCP_CREDENTIAL_FILE` instead.
 */
export interface RiffetMcpHttpSpec { url: string; headers: Record<string, string> }
export interface RiffetMcpServerSpec { name: string; command: string; args: string[]; credentialFile: string; http?: RiffetMcpHttpSpec }

export interface NativeRiffetMcpHost {
  /**
   * The server to launch this conversation's CLI with, issuing its credential when needed;
   * undefined when the conversation has no tool groups, so nothing is injected at all.
   */
  server(sessionId: string): RiffetMcpServerSpec | undefined;
  /** A runtime can require its native per-call identity in addition to the shim's session credential. */
  bind?(sessionId: string, validate: (metadata: Record<string, unknown>) => Promise<void>): () => void;
  /**
   * The server for a CLI started ahead of a new conversation in the project (a warm one), bound to the
   * conversation that takes it with `adopt`; `revoke` when none does. Its tools are a new conversation's
   * by default: a warm CLI is taken only by a conversation whose `signature` is the same.
   */
  provisional?(projectId: string): { server: RiffetMcpServerSpec; signature: string; adopt(sessionId: string): void; revoke(): void } | undefined;
  /** What decides the conversation's tool list; undefined when it gets no server. */
  signature?(sessionId: string): string | undefined;
}

/**
 * The journal side of a conversation for its driver (`sync/ingest.ts`): what a provider that learns of a
 * turn's end outside the transcript (its process exited, a hook) uses to record it, after the transcript.
 * Control writes run between transcript reads. Status can consult the serving ledger during an import.
 */
export interface NativeTranscriptHost {
  /** Committed activities in the serving main lane. Reading them does not start or wait for an import. */
  activities(sessionId: string): (Pick<LaneWriter['activities'], 'get' | 'live'> & Partial<Pick<LaneWriter['activities'], 'list'>>) | undefined;
  /** Reads what is on disk into the log (G6), optionally waiting for journal readers to observe it. */
  drain(sessionId: string, options?: { deliver?: boolean }): Promise<void>;
  /** Follow the journal while a native runtime needs it, independent of client streams. */
  follow?(sessionId: string): () => void;
  /** Bring the serving main lane to EOF, optionally delivering its receipts before rebinding. */
  pullMainTail?(sessionId: string, options?: { deliver?: boolean }): Promise<void>;
  /** A turn the transcript will not end: drains first, then ends it on the log that serves, unless what was read ended it. */
  endTurn(sessionId: string, turnId: string, status: TurnEndStatus, at: string, error?: string): Promise<void>;
  /** Runs `task` with the conversation's source and main lane writer; undefined when it has no source or the task failed. */
  withSource<T>(sessionId: string, task: (source: TranscriptSource, w: LaneWriter) => Promise<T> | T): Promise<T | undefined>;
  /** The provider's data may have changed: the conversation is read again soon, if anything follows it. */
  wake(sessionId: string): void;
}

export type NativeSteerSubmission = void | { deferred: true; submitted?: never } | { submitted: true; deferred?: never };

export interface NativeBackendSendRequest {
  session: Session;
  project: Project;
  profile: NativeBackendProfileConfig;
  commandId: string;
  runId: string;
  input: NativeRunInput;
  /** User-authored text before context injection; use for command and skill classification. */
  sourceText?: string;
  /** An explicit conversation send may replace unsubmitted terminal input. Never implied by delivery. */
  replaceInput?: boolean;
  config: NativeRunConfig;
  /** Call once immediately before sending the provider request or pasting its input. */
  commitDispatchFence(binding?: NativeDispatchBinding): Run;
  /** Same attempt only. Persist the paste receipt and the intent to press Enter before issuing the key. */
  onInputProgress?(phase: 'pasted' | 'submitting'): void;
  /** Replace the running turn with this message, the provider's own way; only for drivers declaring `sendsNow`. */
  now?: boolean;
  /** Re-check cancellation before replacing input and any targeted stop before the provider write. */
  beforeWrite?: (allowEnded?: boolean) => void;
}

export interface NativeBackendConfigurePatch {
  model?: string;
  mode?: string;
  /** Provider's own permission/approval selector, kept verbatim. */
  approval?: string;
}

export interface NativeBackendConfigureResult extends NativeBackendConfigurePatch {
  /** Commit the pending status and the new selection in the same revision. */
  configPending?: boolean;
  nativeSessionId?: string;
  terminalId?: string;
}

export interface NativeBackendOpenOptions {
  /** Explicitly replace this exact launch binding; retries must not stop a newer backend. */
  restartFingerprint?: string;
  restartAddress?: string;
  /** Explicitly attach a companion interactive TUI (e.g. user opened the terminal view). */
  attachTerminal?: boolean;
  initialPrompt?: string;
  /**
   * Called right before a process carrying `initialPrompt` is spawned, and awaited; the caller
   * commits its no-replay fence here. A throw must abort the spawn (see `runBeforeSpawn`).
   */
  beforeSpawn?: () => void | Promise<void>;
}

export interface NativeBackendOpenResult {
  nativeSessionId?: string;
  terminalId?: string;
  status?: NativeStatus;
}

/**
 * How a backend's turns and sessions behave, read by the dispatcher and the backend service in place
 * of checking which backend it is. Static per driver; an absent field means no.
 */
export interface NativeBackendTraits {
  /** Direct model conversation handled by the workbench gateway runner (no CLI, no workspace tools). */
  modelChat?: boolean;
  /** Configured timeout in seconds for one Riffet MCP tool request. */
  mcpToolTimeoutSeconds?: number;
  /** The client consumes only structuredContent when present, hiding images in MCP content blocks. */
  mcpStructuredContentHidesImages?: boolean;
  /**
   * The provider takes input into its own inbox even while it starts, so a queued message waits for it to be
   * idle then as well. Every backend's queued messages wait while it runs.
   */
  acceptsInputWhileBusy?: boolean;
  /** Its status reads main-lane turn state, so a journal turn mark prompts a fresh status. */
  statusFromJournalTurns?: boolean;
  /** A slash command is answered in the CLI's own pane: its successful submission completes the run. */
  settlesSlashOnSubmit?: boolean;
  /** A standing conversation's new topic (`NativeStandingHost.newTopic`) is carried out: the model's context starts over. */
  startsNewTopic?: boolean;
  /** The provider's prompt echo carries no command id, so a receipt is matched by text after the captured boundary. */
  untaggedEcho?: boolean;
  /**
   * The provider's CLI keeps running while Riffet's service restarts (tmux, or a detached app-server), so its turns
   * do not hold a restart back; `restartObservation` (session-identity.ts) picks up their observed runs afterwards.
   */
  survivesRestart?: boolean;
  /** Going offline does not prove the CLI stopped, so an unconfirmed run is fenced rather than left as it was. */
  offlineMayBeRunning?: boolean;
  /** A stop leaves a message held in the CLI's input box or queue; the CLI's own records settle that run. */
  stopKeepsPendingInput?: boolean;
  /**
   * A stop that went unconfirmed may be sent again while its turn is still the one running: a second stop can do no
   * more than end that turn. Without it a retried stop only rechecks whether the first one took effect.
   */
  repeatableStop?: boolean;
  /** Subagents run on their own and do not keep the conversation busy. */
  detachedSubagents?: boolean;
  /** Session state, statistics and screen dialogs are kept by the driver's own service, not the backend service. */
  ownsSessionObservation?: boolean;
  /** False when the driver observes prompts through its own protocol, including during startup. */
  screenDialogs?: false;
  /**
   * `listModels` answers from a provider catalog the driver keeps itself, because its launch and
   * configuration checks read the same one; the backend service does not cache it a second time.
   */
  cachesModels?: boolean;
  /** What messages call this CLI (`<name> CLI`, for one that exits at launch, say); "CLI" when unset. */
  terminalName?: string;
  /** Relaunching with the stored `nativeSessionId` continues the same provider thread, so an idle conversation's CLI can be reclaimed and resumed later. */
  resumesByNativeId?: boolean;
  /**
   * Each launch can be given the Riffet MCP server without touching the CLI's own config files
   * (docs/DEVICES.md §2). Reported to clients as `supportsRiffetTools`.
   */
  riffetTools?: boolean;
  /**
   * A conversation's `extensionsOff` reaches this backend's launches: `mcp` switches MCP servers off, `skills` skills
   * (docs/EXTENSIONS.md). Reported to clients as `extensionToggles`.
   */
  extensionToggles?: { mcp: boolean; skills: boolean };
  /**
   * A session's `configPending` makes the driver relaunch its idle CLI and clear the flag, so a change that only a new launch
   * applies (tool groups, switched-off extensions) can be recorded that way. Absent: the change waits for the next launch.
   */
  relaunchesForPendingConfig?: boolean;
  /**
   * The gateway protocols a profile of this backend can be pointed at, so a model source serving one is offered to it
   * (no check of the backend's id). Reported to clients as `consumesProtocols`. Absent means no model source.
   */
  consumesProtocols?: readonly GatewayProtocol[];
  /**
   * The CLI reads its own model catalog and account usage even when a profile selects a model source
   * (the source only supplies routing/gateway parameters for launching the CLI).
   */
  modelSourceCatalogFromCli?: boolean;
  /**
   * Profiles sharing a continuation key and passing `canContinueProfile` can move a conversation
   * across model families in place instead of requiring the same `modelFamily`.
   */
  crossFamilyProfileContinuation?: boolean;
  /**
   * The profile settings this backend's launches consume. A saved profile may carry only those: storing any other
   * would look saved while changing nothing. Absent means none of them.
   */
  profileSettings?: NativeBackendProfileSettingsTraits;
  /**
   * The profile's settings change in place (the driver re-reads them), so a conversation's binding holds the
   * catalog's current profile rather than the copy taken when it was made.
   */
  liveProfileConfig?: boolean;
  /** A conversation's profile is read from the catalog on every resolution; the binding made at its first launch is not reused. */
  rereadsProfile?: boolean;
  /**
   * `openOrResume` honours `restartFingerprint` and `restartAddress`: it replaces exactly the launch they name with one
   * that carries the settings waiting for a new launch. Any other backend refuses a start that carries them.
   */
  appliesLaunchBinding?: boolean;
  /** The provider stores a conversation only once it has had a message, so one with no activity has nothing to resume. */
  resumeNeedsActivity?: boolean;
  /**
   * A permission dialog can scroll partly out of the visible screen, so it is rebuilt from the pane's scrollback and
   * answered through its option batch (`agent-host/interaction-choice.ts`).
   */
  approvalDialogScrolls?: boolean;
}

/** What `NativeBackendTraits.profileSettings` lists; a field left out is not consumed. */
export interface NativeBackendProfileSettingsTraits {
  /** `modelInputModalities`: which input types a model takes. */
  modelInputModalities?: boolean;
  /** `modelContextWindows`: the context window of a model. */
  modelContextWindows?: boolean;
  /**
   * The model API protocols a profile can select, the first one being the default. A single entry fixes the protocol:
   * a profile may not name another. Absent: a profile does not select one.
   */
  apiProtocols?: readonly NativeModelApiProtocol[];
  /** The backend keeps its own configuration directory, so a profile may not name one. */
  managedConfigDir?: boolean;
}

export interface ExternalSessionScan {
  includeNonInteractive: boolean;
  limit: number;
  signal: AbortSignal;
}

/** One stored provider conversation, as a driver found it. */
export interface ExternalSessionEntry {
  nativeSessionId: string;
  cwd: string;
  title: string;
  preview?: string;
  gitBranch?: string;
  /** Epoch milliseconds. */
  updatedAt: number;
  source: import('../../../../packages/contracts/src/index.js').ExternalSessionSource;
  live?: ExternalHolder;
}

export interface ExternalHolder {
  pid: number;
  status?: 'idle' | 'busy';
  /** The process runs in one of Riffet's own terminals. */
  ours?: boolean;
}

/** What `available` found. */
export interface NativeBackendAvailability {
  available: boolean;
  reason?: string;
  /** The executable for this profile could not be found on the host. */
  cliMissing?: boolean;
  /** Runnable, but the account is signed out; listed on the catalog entry as `needsLogin`. */
  needsLogin?: boolean;
  /** The CLI's `--version` output, when the probe read it; the service rates it against `cliVersions`. */
  version?: string;
}

/** A request to start the backend's unused process ahead of a new session. The profile is the backend's own id for it; unknown ones are skipped. */
export interface NativePrewarmRequest {
  project: Project;
  backendProfileId?: string;
  appearance?: TerminalAppearance;
  model?: string;
  mode?: string;
  approval?: string;
  /** See `AgentPrewarmRequest.claimId`. */
  claimId?: string;
  renewOnly?: boolean;
}

export interface NativePrewarmResult {
  state: 'ready' | 'preparing' | 'skipped';
  claimId?: string;
  reason?: string;
  expiresAt?: number;
}

/** How the provider's own skills, MCP servers and plugins are found and managed (docs/EXTENSIONS.md). */
export interface NativeDriverExtensions {
  /** Where the provider keeps its skills, rules, MCP and hook files and plugins, and the command that manages them; read by the extension inventory (`extensions/discovery.ts`). */
  layout?(profile: NativeBackendProfileConfig): AgentExtensionLayout;
  /**
   * The MCP servers and skills a launch in `project` would load, as the CLI reports them (Riffet's own server left out).
   * May start a short-lived probe process; it must send no model request and run no user hook. Behind `/api/backends/:id/loaded-extensions`.
   */
  loaded?(host: NativeBackendHost, project: Project, profile: NativeBackendProfileConfig, session?: Session): Promise<Pick<LoadedExtensions, 'mcp' | 'skills'>>;
  /** Inspect only the matching online session. No launch, project scan or reload. */
  sessionMcp?(session: Session, project: Project, profile: NativeBackendProfileConfig): Promise<LoadedExtensions['runtimeMcp']>;
  /** Inspect existing connections only. Must not launch a provider, thread, MCP or hook. */
  runtime?(host: NativeBackendHost, project: Project | undefined, profile: NativeBackendProfileConfig): Promise<ExtensionRuntimeReport>;
  /** Read native skill configuration through a short-lived management connection, without opening a conversation. */
  skillStates?(host: NativeBackendHost, project: Project | undefined, profile: NativeBackendProfileConfig): Promise<Array<{ path: string; enabled: boolean }>>;
  /** Explicit user actions; unlike discovery these may open a short-lived management connection. */
  setSkillEnabled?(host: NativeBackendHost, project: Project | undefined, profile: NativeBackendProfileConfig, path: string, enabled: boolean): Promise<void>;
  reload?(host: NativeBackendHost, project: Project | undefined, profile: NativeBackendProfileConfig): Promise<number>;
  authorizeMcp?(host: NativeBackendHost, project: Project | undefined, profile: NativeBackendProfileConfig, name: string): Promise<string>;
  managementCapabilities?(host: NativeBackendHost, profile: NativeBackendProfileConfig): ExtensionManagementCapabilities;
  manage?(host: NativeBackendHost, profile: NativeBackendProfileConfig, input: ExtensionActionRequest, item?: ExtensionItem): Promise<ExtensionActionResult>;
}

/** Conversations and CLI processes the workbench did not start: the import picker and the hand-off to a terminal (docs/TERMINAL-SESSIONS.md). */
export interface NativeDriverExternal {
  /**
   * The provider's conversations stored for this profile, newest first, for the import picker
   * (docs/TERMINAL-SESSIONS.md). Reads the provider's own files or index only: it must not launch a
   * conversation, a model request or a hook. Subagent threads are left out, and so are non-interactive
   * runs (`-p`, SDK, `exec`) unless `includeNonInteractive`. Bounded by `limit`.
   */
  list?(host: NativeBackendHost, profile: NativeBackendProfileConfig, options: ExternalSessionScan): Promise<ExternalSessionEntry[]>;
  /**
   * A live CLI process holding this provider conversation, whoever started it; `undefined` when none
   * is known. Read-only and cheap: the core asks before every launch of a conversation it has no live CLI for.
   */
  holder?(host: NativeBackendHost, profile: NativeBackendProfileConfig, nativeSessionId: string): Promise<ExternalHolder | undefined>;
  /**
   * How a terminal continues this conversation as its only writer (`riffet resume`). `keepsRuntime`:
   * the command joins the runtime Riffet keeps (a shared app-server), so only Riffet's own terminal
   * client is stopped and the conversation stays live here; otherwise the core disposes the runtime first.
   */
  terminalLaunch?(host: NativeBackendHost, session: Session, project: Project, profile: NativeBackendProfileConfig): Promise<{ spec: NativePtyLaunchSpec; keepsRuntime?: boolean }>;
  /**
   * The command a reader types to continue this conversation in a terminal of their own: the provider's
   * CLI and its resume argument, with the environment that finds the same stored conversation. Nothing
   * secret: credentials Riffet supplies (a gateway key, its headers) are left out and `credentialsOmitted` says so.
   * Pure; it starts nothing.
   */
  resumeCommand?(session: Session, profile: NativeBackendProfileConfig, project: Project): { argv: string[]; env: Record<string, string>; credentialsOmitted?: boolean };
  /**
   * While a terminal holds the conversation, wakes its transcript reader when the CLI there writes,
   * so the timeline follows it. Returns how to stop. Not needed by a backend whose runtime stays live.
   */
  follow?(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig): () => void;
}

/** Reads of the provider's stored transcript that neither start nor observe a runtime. */
export interface NativeDriverStored {
  /**
   * Declares that `share` only reads the provider's own stored files, so the search index
   * may read the provider's conversations speculatively. Any other backend's conversations are indexed
   * only from the journal, as they are read for a client: reading one could start the agent process,
   * which a search must never do.
   */
  readonly readOnly?: boolean;
  /**
   * Settled usage parsed from the provider's own stored transcript, for the statistics backfill.
   * It may only read files — never start the agent or its server. A transcript whose generation
   * equals `known` returns `undefined` unparsed; a missing one is an empty result, and a failed
   * read throws so the caller retries later.
   */
  usage?(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig, known?: string, signal?: AbortSignal): Promise<UsageTranscript | undefined>;
  /** Bounded cold history for explicit references. `maxBytes` bounds projected fields; raw bytes are streamed within `signal`. */
  context?(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig, options: { maxBytes: number; signal: AbortSignal }): Promise<NativeWorkbenchEvent[]>;
  /**
   * Marks the stored copy of this conversation as recently used, so the provider's own retention sweep does not remove it.
   * Touches files only; it must not launch anything.
   */
  touch?(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig): Promise<void>;
  /**
   * Directories outside a project where the provider keeps tool-generated images a preview may read
   * even when general outside reads are off (`workspace/scope.ts` holds each layout).
   * `profiles` are the backend's saved profile settings.
   */
  imageHomes?(profiles: readonly { configDir?: string }[]): { generated?: string[] };
  /** Bytes returned by one tool call in this session's stored transcript. The driver owns and validates the reference. */
  image?(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig, snapshot: string, maxBytes: number): Promise<Buffer | undefined>;
  /** A complete read of the stored transcript; must never launch a process or change live emission state. */
  share?(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig, options?: NativeShareReadOptions): Promise<NativeShareTranscript>;
  /**
   * What a lane's model requests were sent with (system prompt, tools, parameters, injected messages), from the
   * provider's stored transcript, for the trace (docs/TRACE.md §2.1). Reads files only. `agentId` is the child a
   * subagent lane was bound to in the journal.
   */
  requests?(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig, options: { lane: SyncLane; agentId?: string; signal: AbortSignal }): Promise<TraceRequests>;
}

/** Management of the CLI on this machine, outside any conversation. */
export interface NativeDriverAdmin {
  /** The launch of the backend's own login in a terminal; `cwd` is the project's directory. */
  loginLaunch?(host: NativeBackendHost, project: Project, profile: NativeBackendProfileConfig): NativePtyLaunchSpec | Promise<NativePtyLaunchSpec>;
  /** What this machine can do for the backend, behind `/api/cursor/capabilities`. */
  capabilityReport?(host: NativeBackendHost, profile: NativeBackendProfileConfig): Promise<CapabilityReport>;
  /** One of the CLI's named management operations, behind `/api/cursor/command`. */
  runCommand?(host: NativeBackendHost, profile: NativeBackendProfileConfig, request: { operation: string; args?: string[]; cwd?: string }): Promise<CommandResult>;
  /** Counters of the driver's own runtime, behind `/api/native/runtime/stats`. */
  runtimeStats?(host: NativeBackendHost): Record<string, unknown> | Promise<Record<string, unknown>>;
}

export interface NativeDriverCommandObservation {
  state(host: NativeBackendHost, profile: NativeBackendProfileConfig): Promise<CommandObservation>;
  /** Records the user's trust of the observing hooks in the CLI's own trust store. */
  trust(host: NativeBackendHost, profile: NativeBackendProfileConfig): Promise<CommandObservation>;
}

export interface NativeAppServerRuntime {
  process?: { address: string; pgid: number; lastUsedAt: number };
  /** Replacing a transport, or holding its current connection for control or transcript reads. */
  starting: boolean;
  subscribed: boolean;
}

/** A native session copied for a fork (`NativeBackendDriver.forkSession`); `cleanup` removes the copy if the fork fails. */
export interface NativeFork { nativeSessionId: string; inheritedBytes: number; cleanup?: () => Promise<void> }

export interface NativeBackendDriver {
  readonly id: NativeBackendId;
  readonly label: string;
  readonly traits?: NativeBackendTraits;
  /** How the terminal service reads this backend's panes (title, ready test, startup failure). */
  readonly terminal?: TerminalBehaviour;
  /** Environment names the terminal service handles for this backend's launches. */
  readonly launchEnv?: TerminalLaunchEnv;
  /**
   * The upstream CLI versions this adapter was built and verified against. Reported with the
   * backend list and by `doctor`; it refuses nothing by itself.
   */
  readonly cliVersions?: CliVersionRange;

  /** Profile objects are server side; the core strips config before building the public catalog. */
  profiles(host: NativeBackendHost): NativeBackendProfileConfig[];
  capabilities(host: NativeBackendHost, profile: NativeBackendProfileConfig, options?: { locale?: AppLocale }): NativeBackendCapabilities | Promise<NativeBackendCapabilities>;
  available(host: NativeBackendHost, profile: NativeBackendProfileConfig): Promise<NativeBackendAvailability>;
  normalizeModel?(model: string, profile: NativeBackendProfileConfig): string;
  /** Validates an API-supplied persisted provider reference before it is stored. */
  validateNativeSessionId?(nativeSessionId: string): void;
  /**
   * Server-only gateway view of `profile` when a CLI's default login configures an HTTP gateway
   * and key in its own config or environment (`~/.claude/settings.json`, `~/.codex/config.toml`, …).
   */
  gatewayProfile?(profile: NativeBackendProfileConfig): NativeBackendProfileConfig | undefined;
  streamDiscussion?(host: NativeBackendHost, profile: NativeBackendProfileConfig, request: AgentDiscussionRequest): Promise<void>;
  /** Qualifies an ambiguous native selector using the source turn's confirmed model. Undefined means the provider cannot be pinned. */
  resolveDiscussionModel?(profile: NativeBackendProfileConfig, model: string, confirmed?: string): string | undefined | Promise<string | undefined>;
  /** Some native profiles contain credentials for several providers. Only models in the same scope can share a discussion. */
  discussionModelScope?(profile: NativeBackendProfileConfig, model: string): string;
  /** Lists models for auxiliary jobs when this driver executes them directly instead of an HTTP gateway. */
  auxiliaryModels?(profile: NativeBackendProfileConfig, signal?: AbortSignal): Promise<ModelInfo[]>;
  /** Runs a single-turn text completion through this driver when no HTTP gateway exists. */
  auxiliaryComplete?(profile: NativeBackendProfileConfig, request: {
    model: string; system: string; content: string; maxOutputTokens: number; timeoutMs: number; signal?: AbortSignal;
  }): Promise<string>;
  /** Runs a streamed chat completion through this driver when no HTTP gateway exists. */
  auxiliaryStreamChat?(profile: NativeBackendProfileConfig, request: {
    model: string; system?: string; messages: Array<{ role: 'user' | 'assistant'; content: string }>;
    maxOutputTokens: number; idleTimeoutMs: number; signal?: AbortSignal; effort?: string; fast?: boolean;
    onDelta(kind: 'text' | 'reasoning', text: string): void;
  }): Promise<{ text: string; reasoning: string; cutOff: boolean; model?: string; inputTokens?: number; outputTokens?: number }>;

  /**
   * Rejects a profile config this driver could not launch with (a relative directory, a malformed endpoint)
   * before the settings store it; `config` is the merged config `profiles` hands the driver, secrets included.
   * Synchronous and free of I/O. The stored structure itself is checked by the settings.
   */
  validateProfileConfig?(config: Record<string, unknown>): void;
  /** What the profile list shows for a profile that stores nothing for these fields: the values the launch uses. Replaces the config in `NativeBackendService.profileSettings`. */
  describeProfile?(profile: NativeBackendProfileConfig): Partial<{ executable: string; configDir: string; sourceDir: string; apiEndpoint: string; agentEndpoint: string; defaultModel: string; disableAutoUpdate: boolean }>;
  /**
   * Where this profile keeps its conversations. Two profiles with the same key read and write the
   * same native session, so a conversation can move between them in place (`configure` with a
   * `backendProfileId`). A driver without it never switches profiles under a conversation.
   */
  continuationKey?(profile: NativeBackendProfileConfig): string;
  /** Additional protocol compatibility for profiles sharing a continuation key; sources are prepared before this check. */
  canContinueProfile?(from: NativeBackendProfileConfig, to: NativeBackendProfileConfig, session: Session): boolean;
  /**
   * The conversation's transcript as the journal reads it (`journal/ingest.ts`): the service pulls it
   * into the session's lanes, and the timeline and every reader are served from those.
   */
  transcript(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig): TranscriptSource;
  /**
   * The provider can replace its running turn in one step (`send` with `now`) and report the
   * replacement's native input receipt in its own turn before returning.
   */
  readonly sendsNow?: boolean;

  /** `initialPrompt` is only supplied to backends whose capabilities declare `supportsInitialPromptArgs`. */
  openOrResume(host: NativeBackendHost, session: Session, project: Project, profile: NativeBackendProfileConfig, options?: NativeBackendOpenOptions): Promise<NativeBackendOpenResult>;
  /** Settle an empty standing /new before spawning the CLI. Returning void keeps ordinary dispatch. */
  settleBeforeLaunch?(host: NativeBackendHost, request: NativeBackendSendRequest): Promise<void | { settled: true }>;
  /** `settled`: the driver carried the message out itself and no native turn follows; its run completes now. */
  send(host: NativeBackendHost, request: NativeBackendSendRequest): Promise<void | { settled: true }>;
  /** Append to exactly this active turn; never starts a turn or falls back to a queued send. */
  steer?(host: NativeBackendHost, request: NativeBackendSendRequest & { target: NativeTurnTarget }): Promise<NativeSteerSubmission>;
  /**
   * Synchronous notice before the session lock: release a send's receipt wait so Stop can acquire
   * the lock. Must not write to the terminal, claim a stop, or start a runtime.
   */
  requestInterrupt?(host: NativeBackendHost, session: Session): void;
  /** End an owned process that ordinary session disposal leaves alive. */
  terminateRuntime?(host: NativeBackendHost, session: Session): Promise<void>;
  /** Read-only proof that this exact input cannot still run from a native queue or composer. */
  canReleaseInput?(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig, run: Run): Promise<boolean>;
  withdrawUnconfirmedInput?(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig, run: Run, beforeWrite: () => void): Promise<boolean>;
  /** Stronger proof for automatic release: a different, later native turn completed and the input cannot still run. */
  canReleaseAfterLaterTurn?(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig, run: Run): Promise<boolean>;
  interrupt(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig, options?: Omit<NativeInterruptOptions, 'checkTarget'> & { beforeWrite?: (allowEnded?: boolean) => void }): Promise<NativeInterruptOutcome | void>;
  /** Runs an action from the session's `runtimeControl`. */
  runtimeAction?(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig, request: NativeRuntimeActionRequest): Promise<void>;
  respond(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig, response: NativeInteractionResponse): Promise<NativeInteractionResult>;
  /**
   * Asks the provider to stop a system activity that declares `stop` (a background task). The driver first
   * publishes the activity as `stopping`, then performs the native stop, and publishes `stopped` only once
   * the provider's own evidence says it ended; it returns the state at that moment (usually `stopping`).
   * Throws `ACTIVITY_NOT_FOUND` / `ACTIVITY_NOT_STOPPABLE` / `ACTIVITY_ENDED` for an activity it cannot stop.
   */
  stopActivity?(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig, activityId: string): Promise<NativeActivity>;
  /** Pushes back the deadline of a request that carries `extendableUntil`; only backends that time requests out themselves. */
  extendInteraction?(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig, interactionId: string): Promise<NativeInteraction>;
  configure(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig, patch: NativeBackendConfigurePatch): Promise<NativeBackendConfigureResult>;
  /**
   * The requested configuration is persisted and its session event published, including repeated intent.
   * Schedule deferred work here; this notice must not start work before the saved configuration exists.
   */
  afterConfigure?(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig): void;
  /**
   * Relaunches the terminal client of a CLI that probes the terminal colours once at startup, so it
   * picks up `session.terminalAppearance`. Without it the pane is recoloured in place instead.
   */
  relaunchForAppearance?(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig): Promise<void>;
  /**
   * Hands the conversation's current title to a provider that keeps names of its own, so its other
   * clients show the same one. Only reaches a provider that is already running; never starts one.
   */
  rename?(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig): Promise<void>;

  /**
   * Creates an independent native session copied from `source` (optionally truncated through a
   * specific turn/message) so same-backend forks preserve tool history and prompt cache natively.
   * `inheritedBytes` is how much of the new transcript is that copy; the fork records it as
   * `Session.inheritedHistory`, and every reader of the conversation starts after it.
   * Returns `undefined` when the source cannot be natively forked so the caller falls back to a brief.
   */
  forkSession?(
    host: NativeBackendHost,
    source: Session,
    targetProject: Project,
    profile: NativeBackendProfileConfig,
    options: { upToRunId?: string; upToNativeTurnId?: string; upToNativeMessageId?: string },
  ): Promise<NativeFork | undefined>;

  listModels(host: NativeBackendHost, project: Project | undefined, profile: NativeBackendProfileConfig, session?: Session): Promise<ModelInfo[]>;
  /** Drops a model catalog the driver keeps itself (see `cachesModels`), so the next listing reads the provider again. */
  invalidateModels?(): void;
  /** This login belongs to the saved account, independent of a project or a running session. */
  accountUsageProfile?(profile: NativeBackendProfileConfig): boolean;
  runAccountAction?(profile: NativeBackendProfileConfig, action: AccountAction, current: () => boolean): Promise<AccountActionResult>;
  /**
   * Account quota and per-model load, read live from the provider. Optional: a backend whose CLI
   * reports neither leaves it out, and the picker then shows models without either.
   */
  usage?(host: NativeBackendHost, project: Project | undefined, profile: NativeBackendProfileConfig, session?: Session): Promise<BackendUsageReading>;
  /**
   * Skills and custom commands the provider offers in this project, for the composer's `/` menu.
   * Static built-ins stay in `capabilities().slashCommands`. Must not start or touch a conversation.
   */
  slashItems?(host: NativeBackendHost, project: Project | undefined, profile: NativeBackendProfileConfig, session?: Session): Promise<NativeSlashItem[]>;
  /** Called once per registration of a plugin's backend, with its default profile: starts what has to run with nobody using it (sweeps, a warm pool). */
  start?(host: NativeBackendHost, profile: NativeBackendProfileConfig): Promise<void>;
  /** Starts an unused process held for the next session of this project; `skipped` with the reason when it cannot. */
  prewarm?(host: NativeBackendHost, project: Project, profile: NativeBackendProfileConfig, request: Omit<NativePrewarmRequest, 'project' | 'backendProfileId'>): Promise<NativePrewarmResult>;
  /** Stops the unused process `prewarm` answered with `claimId`, unless a session has claimed it. */
  releasePrewarm?(host: NativeBackendHost, claimId: string): Promise<void>;
  /** The project files the backend's CLI reads its configuration from, behind `/api/projects/:id/configs`. */
  readonly projectConfigs?: NativeProjectConfigs;
  /** Skills, MCP servers and plugins of the provider. */
  readonly extensions?: NativeDriverExtensions;
  /** Conversations and CLI processes started outside the workbench. */
  readonly external?: NativeDriverExternal;
  /** Reads of the provider's stored transcript. */
  readonly stored?: NativeDriverStored;
  /** Management of the CLI on this machine. */
  readonly admin?: NativeDriverAdmin;
  /** Whether shell commands are observed for the files they change, and the user's trust of what observes them. */
  readonly commandObservation?: NativeDriverCommandObservation;
  interaction(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig): Promise<NativeInteraction | undefined> | NativeInteraction | undefined;
  /**
   * Whether a dialog recognized on the CLI's screen is backed by something the driver knows the CLI waits on.
   * A driver that leaves this out accepts every dialog the screen shows.
   */
  endorsesScreenDialog?(host: NativeBackendHost, session: Session, dialog: NativeInteraction): boolean;
  /**
   * A complete terminal menu for this exact request can take over the decision. Selection is read-only.
   * The returned function releases the request without answering it, only after a validated selection
   * under the terminal lock. A request which has since changed must refuse the handoff.
   */
  screenDialogHandoff?(session: Session, request: NativeInteraction, dialog: NativeInteraction): (() => boolean) | undefined;
  /** Inspect a readable frame after a shared dialog was answered and disappeared. Undefined waits for the redraw. */
  afterScreenAnswer?(session: Session, screen: string, terminal: TerminalInfo): NativeInteractionResult | undefined;
  /** Evidence of the owning Riffet run, independent of whether the protocol accepts steering. */
  ownedForegroundTurn?(session: Session): (NativeTurnTarget & { ownerRunId: string }) | undefined;
  status(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig): NativeStatus;
  /** Provider-owned admission evidence. null means its pending relaunch can proceed; undefined uses status defaults. */
  dispatchHold?(session: Session, host?: NativeBackendHost): AgentDispatchHold;
  configWait?(session: Session, host?: NativeBackendHost): NativeConfigWait | undefined;
  /** Runtime ownership from the adapter's registry, including read-only history connections. */
  appServerRuntime?(sessionId: string): NativeAppServerRuntime | undefined;
  /** Whether the driver currently owns a live headless process for this session (without a terminal or app-server). */
  hasLiveRuntime?(host: NativeBackendHost, sessionId: string): boolean;
  /** Starts an adapter-owned control pump (see `NativeControlMessage`); the core owns its lifetime. */
  subscribe(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig, listener: (message: NativeControlMessage) => void): () => void;
  /**
   * The session is closed for good (archived, deleted, its terminal closed or handed to the user): release what the
   * driver holds for it and end what it started beside the terminal. The caller stops the terminal itself.
   */
  dispose?(host: NativeBackendHost, sessionId: string): void | Promise<void>;
  /**
   * The service is shutting down: release every session and end only what dies with the service. A CLI that
   * outlives it (`survivesRestart`) keeps running. The service never disposes sessions at shutdown.
   */
  /** Cancel pending protocol I/O before shutdown waits for dispatch workers. Leave the native process alive. */
  quiesce?(host: NativeBackendHost): void;
  close?(host: NativeBackendHost): void | Promise<void>;
}

export type { TerminalInteractionControl, TerminalObserver };

/** Lightweight capability lookup handed to modules that do not hold the backend registry. */
export type ModelChatPredicate = (backendId: NativeBackendId | undefined) => boolean;

const driverGateways = new WeakMap<NativeBackendProfileConfig, NativeBackendDriver>();

/** Associates a server-only gateway profile with the driver that executes auxiliary jobs for it without adding enumerable fields. */
export function withDriverGateway(profile: NativeBackendProfileConfig, driver: NativeBackendDriver): NativeBackendProfileConfig {
  driverGateways.set(profile, driver);
  return profile;
}

export function driverGatewayOf(profile: NativeBackendProfileConfig): NativeBackendDriver | undefined {
  return driverGateways.get(profile);
}
