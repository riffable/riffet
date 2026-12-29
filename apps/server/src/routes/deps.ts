import type { ExternalSessions } from '../native/external-sessions.js';
import type { TerminalHolds } from '../native/terminal-hold.js';
import type { IncomingHttpHeaders, ServerResponse } from 'node:http';
import type WebSocket from 'ws';
import type { FastifyRequest } from 'fastify';
import type { AppSettings, ClientAccess, NativeRunInput, Run, SecurityEvent, SecurityEventKind, Session } from '../../../../packages/contracts/src/index.js';
import type { Auth } from '../auth.js';
import type { AssistantDelegations } from '../assistant/delegations.js';
import type { WebhookEndpoints } from '../assistant/webhooks.js';
import type { MemberMemoryService } from '../assistant/member-memory.js';
import type { Consolidation } from '../assistant/consolidation.js';
import type { AssistantRuns } from '../assistant/runs.js';
import type { AgentTeamService } from '../assistant/team.js';
import type { NativeBackendService } from '../backends/service.js';
import type { ChatBackendAdapter } from '../backends/chat/index.js';
import type { GitService } from '../git/index.js';
import type { DiagramAssets } from '../diagram-assets.js';
import type { PluginRegistry } from '../plugins/registry.js';
import type { PluginApprovals } from '../plugins/approvals.js';
import type { ServiceMonitor } from '../monitor.js';
import type { NativeDispatcher } from '../native/dispatch.js';
import type { SessionLock } from '../agent-host/session-lock.js';
import type { OrchestrationService } from '../orchestration/service.js';
import type { SessionCommands } from '../orchestration/session-commands.js';
import type { SettingsService } from '../settings/index.js';
import type { TaskService } from '../tasks/service.js';
import type { Store } from '../store.js';
import type { TerminalService } from '../terminal/index.js';
import type { ThemeService } from '../themes/index.js';
import type { OwnerService } from '../owner/index.js';
import type { TitleService } from '../titles/service.js';
import type { WorkspaceService } from '../workspace/index.js';
import type { TaskWorkspaceService } from '../task-workspaces/index.js';
import type { RiffetMcpService } from '../riffet-mcp/service.js';
import type { NoticeLog } from '../riffet-mcp/notices.js';
import type { SessionQuestions } from '../work-items/questions.js';
import type { SessionReferenceService } from '../context-references/service.js';
import type { DeviceChannel } from '../riffet-mcp/devices.js';
import type { DeviceAdb } from '../riffet-mcp/adb.js';
import type { MediaHub } from '../riffet-mcp/media-hub.js';
import type { WorkItemService } from '../work-items/index.js';
import type { ChannelService } from '../channels/service.js';
import type { LinkService } from '../links/service.js';
import type { CouncilService } from '../council/service.js';
import type { AuxiliaryCallRecorder } from '../auxiliary/telemetry.js';
import type { AgentCallService } from '../agent-calls/service.js';
import type { WorkflowService } from '../workflows/service.js';

export type NativeMessageBody = { commandId?: string; text: string; attachments?: Array<{id?:string}>; context?: Array<{path?:string;line?:number}>; references?: unknown; agents?: unknown; expectedConfigRevision?: number };

/** What `createApp` hands every route group: its services and the request helpers they share. */
export interface RouteDeps {
  changes?: import('../changes/client.js').ChangesClient;
  /** Active server memory profile (`full` hub vs `lite` low-footprint node). */
  profile?: 'full' | 'lite';
  /** Unified server resource policy (`HostTier` × `ServerProfile`). */
  resourcePolicy?: import('../memory/resource-policy.js').ServerResourcePolicy;
  /** Team & members (docs/TEAM.md): evolves the singleton personal assistant into configurable members. */
  team?: () => AgentTeamService | undefined;
  /** Workflows service; made after the routes' dependencies. */
  workflows?: () => WorkflowService | undefined;
  /** Agent calls service; made after the routes' dependencies. */
  agentCalls?: () => AgentCallService | undefined;
  /** The 助理's delegations (docs/ASSISTANT.md §7.3); made after the routes' dependencies. */
  assistantDelegations?: () => AssistantDelegations | undefined;
  /** Inbound webhook endpoints (docs/WEBHOOKS.md). */
  webhooks: WebhookEndpoints;
  /** The 助理's background runs (docs/ASSISTANT.md §7.1); made after the routes' dependencies. */
  consolidation?: () => Consolidation | undefined;
  memberMemory: MemberMemoryService;
  assistantRuns?: () => AssistantRuns | undefined;
  /** Restarts continuous team members' standing CLIs once they rest, so they pick up changed shared packs. */
  restartMemberSessions?: () => void;
  /** Stops a conversation's CLI once it rests, so its next message starts it with what changed in its launch. */
  restartWhenRested?: (sessionId: string) => void;
  /** IM channels: accounts, bound users and chats (docs/design/channels.md). */
  channels: ChannelService;
  /** Links to other servers (docs/SERVER-LINKS.md); made after the routes' dependencies. */
  links?: () => LinkService | undefined;
  /** The submitting workbench may bind a new foreground turn before dispatch. */
  bindWorkbench?(request: import('fastify').FastifyRequest, session: Session, run: Run): void;
  stateDir: string;
  /** Tasks (docs/TASK-BOARD.md). */
  workItems: WorkItemService;
  /** What plugins ask the owner to approve (docs/TASK-BOARD.md §7). */
  pluginApprovals: PluginApprovals;
  /** Multi-model discussions. */
  council: CouncilService;
  contextReferences: SessionReferenceService;
  store: Store;
  auth: Auth;
  settings: SettingsService;
  taskWorkspaces: TaskWorkspaceService;
  themes: ThemeService;
  /** The owner's name and avatar (docs/OWNER.md). */
  owner: OwnerService;
  terminal: TerminalService;
  workspace: WorkspaceService;
  git: GitService;
  sessionLock: SessionLock;
  nativeBackends: NativeBackendService;
  chat?: ChatBackendAdapter;
  /** Enabled built-in plugins and their contributions (docs/PLUGIN_ARCHITECTURE.md). */
  plugins: PluginRegistry;
  diagrams: DiagramAssets;
  /** Project tasks (docs/TASKS.md). */
  tasks: TaskService;
  dispatch: NativeDispatcher;
  orchestration: OrchestrationService;
  titles: TitleService;
  /** Each conversation's Riffet MCP server (docs/DEVICES.md §2). */
  riffetMcp: RiffetMcpService;
  /** Paired devices' presence, calls and leases (docs/DEVICES.md §3). */
  devices: DeviceChannel;
  /** VS2 H.264 fan-out + device input fast lane for the unified phone screen. */
  mediaHub: MediaHub;
  /** The optional adb shortcut for a paired Android phone on this Mac's adb. */
  adb: DeviceAdb;
  /** Agent notices, announced on the lists stream. */
  notices: NoticeLog;
  /** Questions conversations ask the owner (`ask_user`), the inbox's 要你回答 next to task questions. */
  questions: SessionQuestions;
  /** Open SSE responses; the server's `preClose` hook ends them. */
  streams: Set<ServerResponse | WebSocket>;
  monitor: ServiceMonitor;
  /** Admission of new commands and the archive/configuration fences that refuse them. */
  sessionCommands: SessionCommands;
  /** [headers] are the request's: one relayed by a proxy came from another machine. */
  allowOutsideRead(headers?: IncomingHttpHeaders): boolean;
  effectiveSettings(headers?: IncomingHttpHeaders): Promise<AppSettings>;
  /** The caller's own access: whether its connection is encrypted and what it may do over it (docs/TRANSPORT-SECURITY.md §6). */
  clientAccess(request: FastifyRequest): ClientAccess;
  /** This server's TLS certificate fingerprint, which apps pin (docs/TRANSPORT-SECURITY.md §2). */
  tlsFingerprint: string;
  /** Adds to the security record (docs/TRANSPORT-SECURITY.md §7), with [request]'s caller as the actor. */
  recordSecurity(request: FastifyRequest, kind: SecurityEventKind, fields?: { subject?: string; subjectId?: string; detail?: string; once?: string }): void;
  securityAudit: { list(options?: { before?: string; limit?: number }): SecurityEvent[]; subscribe(listener: (event: SecurityEvent) => void): () => void };
  renameNative(session: Session): void;
  readNativeInput(body: NativeMessageBody, options?: { validateAttachments?: boolean }): Promise<NativeRunInput>;
  nativeRuns(id: string): Run[];
  /** Provider conversations stored on this machine, for import (docs/TERMINAL-SESSIONS.md). */
  externalSessions: ExternalSessions;
  /** Conversations handed to a terminal by `riffet resume`. */
  terminalHolds: TerminalHolds;
  /** Runs a cold timeline sweep on demand during online storage maintenance. */
  sweepColdTimeline?: () => Promise<number>;
  /** Records auxiliary model call telemetry for the performance leaderboard. */
  recordAuxiliaryCall?: AuxiliaryCallRecorder;
}
