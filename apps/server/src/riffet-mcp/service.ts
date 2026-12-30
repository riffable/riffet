import { CHANGES_READ_TOOLS, workflowTools, WORKFLOW_TOOLS } from './workflow-tools.js';
import { canSessionAskUser, isLinkedMemberSession, isPrivateMemberInteractiveSession, isPublicSession } from '../session-audience.js';
import { type ScreenProgress, type ScreenProgressInput, toolObject as object, type BoundAssistantTool, type ToolDefinition } from '../assistant-capability.js';
import { createHash, randomUUID } from 'node:crypto';
import type { AgentToolGroup } from '@riffet/plugin-api';
import type { AgentMember, Session, RiffetWakeup, ServerInfo, WorkItem, WorkItemQuestion, NativeBackendId } from '../../../../packages/contracts/src/index.js';
import type { SessionReferenceService } from '../context-references/service.js';
import type { Auth } from '../auth.js';
import type { NativeBackendTraits, NativeRiffetMcpHost, RiffetMcpServerSpec } from '../backends/types.js';
import { RIFFET_MCP_NAME } from '../extension-toggles.js';
import { AppError } from '../errors.js';
import { parseTriggers } from '../orchestration/automation.js';
import type { OrchestrationService } from '../orchestration/service.js';
import type { Store } from '../store.js';
import type { WorkspaceService } from '../workspace/index.js';
import { isProvisionalOwner, type RiffetMcpCredentials } from './credentials.js';
import { deviceAppearance, deviceAppearanceTool } from './device-appearance.js';
import { discoveryTools, type CapabilityCatalog } from './capability-catalog.js';
import { workbenchAppearanceTools, type WorkbenchAppearance } from './workbench-appearance.js';
import { deviceGroupIds, type DeviceChannel } from './devices.js';
import type { NoticeLog } from './notices.js';
import { isWindowDevice, WINDOW_TOOLS } from './window.js';
import { canvasIssue, delegatedTools, scopedOps, whileDelegated } from './screen-frames.js';
import { isScreenDevice, SCREEN_ERRORS, SCREEN_HELP_TOOL, SCREEN_TOOLS, screenHelp } from './screen.js';
import { isPluginCallDevice, PLUGIN_CALL_TOOLS } from './plugin-call.js';
import { T2Bridge } from './t2-bridge.js';
import { callT2Tool, T2_TOOL_NAMES, t2ToolDefinitions } from './t2-tools.js';
import { callRealtimeCanvasTool, hasRealtimeCanvasDevice, REALTIME_CANVAS_PLUGIN_ID, REALTIME_CANVAS_TOOL_NAMES, realtimeCanvasToolDefinitions } from './realtime-canvas.js';
import { callAgentMemberTool, type AgentMemberMcpTeam } from './agent-member.js';
import { SESSION_LIST_TOOL, SESSION_SEND_TOOL, type SessionMessageTools } from './session-tools.js';
import { IM_TOOLS, type ImReadingTools } from './im-tools.js';
import { MAIL_TOOLS, type MailAgentTools } from './mail-tools.js';
import { CODE_HOSTING_TOOLS, type CodeHostingAgentTools } from './code-hosting-tools.js';
import { buildRemoteTools, callRemoteTool, maxRemoteWaitSeconds, REMOTE_TOOL_NAMES, type LinkedServersSource } from './remote.js';
import type { RemoteJobDelivery } from './remote-delivery.js';
import { callDeviceTool } from './device-calls.js';
import { callTerminalTool, type TerminalMcpHost } from './terminal-tools.js';
import {
  AGENT_NAMES, AGENT_TOOLS, CORE_NAMES, DEVICE_ERRORS, DEVICE_TOOLS, REMOTE_CATALOG, ROOM_READ_TOOL, TASK_NAMES, TASK_TOOLS, TOOLS, WORKBENCH_TOOLS,
  TERMINAL_NAMES, TERMINAL_TOOLS, allowsAssistantTool, errorResult, intArg, stringArg, textResult, type AssistantRole, type DeviceTool, type McpToolResult,
} from './tool-catalog.js';

export type { DeviceTool, McpToolResult } from './tool-catalog.js';

/** The MCP server name every CLI sees; Claude Code names its tools `mcp__riffet__<tool>`. */
export { RIFFET_MCP_NAME };

/** What the agent tools do (`agent-calls/service.ts`, given by `app.ts`). */
export interface AgentCallTools {
  callsAllowed(session: Session): boolean;
  checkScreenProgress?(session: Session, input: ScreenProgressInput): ScreenProgress | undefined;
  canDelegateScreen?(session: Session, id: string, open?: boolean): boolean;
  delegatedScreen?(session: Session, listing?: boolean): string | undefined;
  agentList(caller: Session, args: Record<string, unknown>): Promise<Record<string, unknown>>;
  agentCall(caller: Session, args: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>>;
  agentWait(caller: Session, args: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>>;
  agentStop(caller: Session, args: Record<string, unknown>): Promise<Record<string, unknown>>;
  agentRead(caller: Session, args: Record<string, unknown>): Promise<Record<string, unknown>>;
}

const wakeupView = (item: RiffetWakeup) => ({ id: item.id, dueAt: item.dueAt, note: item.note, status: item.status, ...(item.firedAt ? { firedAt: item.firedAt } : {}), ...(item.error ? { error: item.error } : {}) });

/** The plugins' tool groups (`Contributions.agentTools`, docs/BROWSER.md §2), given by `app.ts`: the registry is a feature of its own. */
export interface PluginToolSource {
  /** Groups of the enabled plugins; `signal` aborts when the plugin is turned off. */
  agentToolGroups(): ReadonlyArray<{ owner: string; declaration: { id: string; toolPrefix: string }; group: AgentToolGroup; signal: AbortSignal }>;
  /** Every declared group, on or off. */
  declaredAgentTools(): ReadonlyArray<{ owner: string; declaration: { id: string; toolPrefix: string } }>;
}

/** What a task's conversation reports through (the work items service, given by `app.ts`). */
export interface TaskReports {
  submit(sessionId: string, input: Record<string, unknown>): WorkItem;
  ask(sessionId: string, input: Record<string, unknown>): WorkItemQuestion;
  canReadVerificationVersions?(session: Session): boolean;
  readVerificationVersion?(session: Session, name: 'changes_list' | 'changes_diff', args: Record<string, unknown>): Promise<Record<string, unknown>>;
}

/** What the 助理's tools do (the work items side, given by `app.ts`). */
export interface AssistantTools { tools: ReadonlyMap<string, BoundAssistantTool> }

/** Linked servers this server can reach over tunnels, for per-conversation `server:<id>` tool groups. */
export type { LinkedServersSource } from './remote.js';
const SERVER_GROUP_PREFIX = 'server:';

export function serverGroupIds(session: Session): string[] {
  return (session.toolGroups ?? []).filter(group => group.startsWith(SERVER_GROUP_PREFIX)).map(group => group.slice(SERVER_GROUP_PREFIX.length));
}

export interface RoomReadTools {
  readRoom(caller: Session, args: Record<string, unknown>): Promise<Record<string, unknown>>;
}

/** Questions outside a task (`ask_user`, `work-items/questions.ts`); handed in by the root. */
export interface SessionQuestionTools { ask(sessionId: string, text: unknown, options: unknown, senderName?: string): { id: string } }
export interface RiffetMcpDeps {
  workflows?: () => { tool(session: Session, name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> } | undefined;
  workItems?: () => TaskReports | undefined; agentCalls?: () => AgentCallTools | undefined; room?: () => RoomReadTools | undefined; sessionMessages?: () => SessionMessageTools | undefined; chatReading?: () => ImReadingTools | undefined; mail?: () => MailAgentTools | undefined; codeHosting?: () => CodeHostingAgentTools | undefined; assistant?: () => AssistantTools | undefined; team?: () => AgentMemberMcpTeam | undefined; links?: () => LinkedServersSource | undefined; contextReferences?: SessionReferenceService; store: Store; auth: Auth; credentials: RiffetMcpCredentials; notices: NoticeLog; questions?: () => SessionQuestionTools | undefined; orchestration: () => OrchestrationService; devices: DeviceChannel; t2?: T2Bridge; workspace: WorkspaceService; plugins?: () => PluginToolSource | undefined;
  boundWorkItem?(sessionId: string): string | undefined;
  workbenchAppearance?: Pick<WorkbenchAppearance, 'apply' | 'authorizeSetting'>;
  terminal?: () => TerminalMcpHost | undefined;
  activeWorkbenchRun?(sessionId: string): string | undefined;
  /** Whether the default conversation for a prewarmed project starts a task. */
  composerTasks?: (member: boolean) => boolean;
  /** The caller's MCP time limit and handling of multimodal results. */
  callerMcpTraits?: (backendId: NativeBackendId) => Pick<NativeBackendTraits, 'mcpToolTimeoutSeconds' | 'mcpStructuredContentHidesImages'> | undefined;
  /** Whether a session runs the direct model-chat runner, which gets no Riffet MCP server. */
  isModelChat: (backendId: NativeBackendId | undefined) => boolean;
  /** Async remote-job completion delivery (SSE watchers, foreground leases). */
  remoteDelivery?: RemoteJobDelivery }

/** Read-only snapshot of every tool group Riffet MCP can expose, for inspection in Extensions. */
export interface RiffetMcpCatalogSnapshot {
  serverName: string;
  core: readonly ToolDefinition[];
  agents: readonly ToolDefinition[];
  task: readonly ToolDefinition[];
  remote: readonly ToolDefinition[];
  device: readonly ToolDefinition[];
  screen: readonly ToolDefinition[];
  window: readonly ToolDefinition[];
  pluginCall: readonly ToolDefinition[];
  virtual: readonly ToolDefinition[];
  terminal: readonly ToolDefinition[];
  assistant: readonly ToolDefinition[];
  capabilities: ReadonlyArray<{ id: string; domain: string; description: string; inputSchema?: Record<string, unknown> }>;
  plugins: ReadonlyArray<{ id: string; owner: string; toolPrefix: string; enabled: boolean; tools: readonly ToolDefinition[] }>;
}

/**
 * The Riffet MCP server behind each conversation's stdio shim (docs/DEVICES.md §2). A request is
 * authenticated by the conversation's own credential and can only act on that conversation; the
 * tools it sees are the conversation's tool-group snapshot, never the requesting client's settings.
 */
export class RiffetMcpService implements NativeRiffetMcpHost {
  private readonly bindings = new Map<string, (metadata: Record<string, unknown>) => Promise<void>>();
  /** Provisional credentials not yet adopted, by owner: the project whose new conversation they list tools for. */
  private readonly drafts = new Map<string, string>();
  private catalog?: CapabilityCatalog;
  private t2?: T2Bridge;
  constructor(private readonly deps: RiffetMcpDeps) {}

  /** One T2 bridge for this server, lazily built so sessions without Android phones pay nothing. */
  private t2Bridge(): T2Bridge {
    if (!this.t2) this.t2 = this.deps.t2 ?? new T2Bridge({ auth: this.deps.auth, deviceChannel: this.deps.devices });
    return this.t2;
  }

  registerCapabilities(catalog: CapabilityCatalog): void {
    const reserved = new Set([...CORE_NAMES, ...TASK_NAMES, ...TERMINAL_NAMES, ...this.deps.assistant?.()?.tools.keys() ?? [],
      ...DEVICE_TOOLS.map(tool => tool.name), ...WINDOW_TOOLS.map(tool => tool.name), ...SCREEN_TOOLS.map(tool => tool.name), SCREEN_HELP_TOOL.name,
      ...PLUGIN_CALL_TOOLS.map(tool => tool.name), ...T2_TOOL_NAMES, ...REALTIME_CANVAS_TOOL_NAMES]);
    for (const name of catalog.commands.keys()) {
      if (reserved.has(name)) throw new Error(`Duplicate Riffet tool: ${name}`);
    }
    this.catalog = catalog;
  }

  /** Static and currently registered Riffet MCP tools, grouped by how a conversation receives them. */
  describeCatalog(): RiffetMcpCatalogSnapshot {
    const deviceDef = (tool: DeviceTool): ToolDefinition => ({
      name: tool.name,
      description: tool.description,
      inputSchema: object({
        ...tool.properties,
        device: { type: 'string', description: 'Target paired device id (optional when only one device is granted).' },
        timeoutSeconds: { type: 'number', description: 'How long to wait for the device, in seconds.' },
      }, tool.required ?? []),
    });
    const activeById = new Map((this.deps.plugins?.()?.agentToolGroups() ?? []).map(item => [item.declaration.id, item]));
    const plugins = (this.deps.plugins?.()?.declaredAgentTools() ?? []).map(({ owner, declaration }) => {
      const active = activeById.get(declaration.id);
      return {
        id: declaration.id,
        owner,
        toolPrefix: declaration.toolPrefix,
        enabled: Boolean(active),
        tools: active
          ? active.group.tools.filter(tool => !this.reserved(tool.name)).map(tool => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema }))
          : [],
      };
    });
    const assistantTools: ToolDefinition[] = [
      ...Array.from(this.deps.assistant?.()?.tools.values() ?? [], tool => tool.definition),
      ...WORKBENCH_TOOLS,
      deviceAppearanceTool,
      ...(this.catalog ? discoveryTools : []),
      ...Array.from(this.catalog?.commands.values() ?? [], command => command.definition),
    ];
    return {
      serverName: RIFFET_MCP_NAME,
      core: TOOLS,
      agents: [...AGENT_TOOLS, ...WORKFLOW_TOOLS, SESSION_LIST_TOOL, SESSION_SEND_TOOL],
      task: TASK_TOOLS,
      remote: REMOTE_CATALOG,
      device: [...DEVICE_TOOLS.map(deviceDef), deviceAppearanceTool],
      screen: [...SCREEN_TOOLS.map(deviceDef), SCREEN_HELP_TOOL],
      window: WINDOW_TOOLS.map(deviceDef),
      pluginCall: PLUGIN_CALL_TOOLS.map(deviceDef),
      virtual: t2ToolDefinitions([], {}),
      terminal: TERMINAL_TOOLS,
      assistant: assistantTools,
      capabilities: this.catalog?.entries().map(entry => ({
        id: entry.id,
        domain: entry.domain,
        description: entry.description,
        ...(entry.inputSchema ? { inputSchema: entry.inputSchema } : {}),
      })) ?? [],
      plugins,
    };
  }

  bind(sessionId: string, validate: (metadata: Record<string, unknown>) => Promise<void>): () => void {
    this.deps.store.getSession(sessionId);
    this.deps.store.setSetting(`riffet-mcp:binding:${sessionId}`, true);
    this.bindings.set(sessionId, validate);
    return () => { if (this.bindings.get(sessionId) === validate) this.bindings.delete(sessionId); };
  }

  server(sessionId: string): RiffetMcpServerSpec | undefined {
    return this.served(sessionId) ? { name: RIFFET_MCP_NAME, ...this.deps.credentials.command(sessionId) } : undefined;
  }

  /** The conversation, when it gets a server: not archived, not a quick chat. Issues nothing. */
  private served(sessionId: string): Session | undefined {
    let session: Session;
    try { session = this.deps.store.getSession(sessionId); } catch { return undefined; }
    return session.archivedAt || this.deps.isModelChat(session.backendId) ? undefined : session;
  }

  /** Called when a conversation is archived. */
  revoke(sessionId: string): void { this.bindings.delete(sessionId); this.deps.credentials.revoke(sessionId); }

  /**
   * The server for a CLI started ahead of a new conversation in `projectId` (a warm one). It lists the
   * tools a new conversation there has by default and runs none until `adopt` binds it to the
   * conversation that takes the CLI; `signature` tells whether that conversation's tools are the same.
   */
  provisional(projectId: string): { server: RiffetMcpServerSpec; signature: string; adopt(sessionId: string): void; revoke(): void } | undefined {
    const draft = this.draftOf(projectId);
    if (!draft) return undefined;
    const signature = this.signatureOf(draft, true);
    const { owner, ...command } = this.deps.credentials.provisional();
    this.drafts.set(owner, projectId);
    return {
      server: { name: RIFFET_MCP_NAME, ...command },
      signature,
      adopt: sessionId => {
        this.drafts.delete(owner);
        this.deps.credentials.adopt(owner, sessionId);
        this.rememberMainTools(this.deps.store.getSession(sessionId), signature);
      },
      revoke: () => { if (this.drafts.delete(owner)) this.deps.credentials.revoke(owner); },
    };
  }

  /** What a CLI's tool list is decided by, for matching it to one started ahead (`provisional`); undefined when it gets none. */
  signature(sessionId: string): string | undefined {
    const session = this.served(sessionId);
    return session ? this.signatureOf(session) : undefined;
  }

  private toolListKey(sessionId: string): string {
    return `member:last-tool-list:${sessionId}`;
  }

  private rememberMainTools(session: Session, signature: string): void {
    if (this.assistantRole(session) !== 'main') return;
    const key = this.toolListKey(session.id);
    if (this.deps.store.getSetting(key, '') !== signature) this.deps.store.setSetting(key, signature);
  }

  /** A running CLI may survive a service upgrade with an older list; low-frequency reads do not affect this signature. */
  mainNeedsToolRefresh(sessionId: string): boolean {
    const saved = this.deps.store.getSetting(this.toolListKey(sessionId), '');
    if (!saved) return false;
    return saved !== this.signature(sessionId);
  }

  private signatureOf(session: Session, draft = false): string {
    return createHash('sha256').update(JSON.stringify(this.tools(session, draft))).digest('hex');
  }

  /** A new conversation from the project's composer before anything is chosen for it: no tool groups, and a task when every such conversation gets one. */
  private draftOf(projectId: string): Session | undefined {
    let project;
    try { project = this.deps.store.getProject(projectId); } catch { return undefined; }
    if (project.archivedAt) return undefined;
    const task = project.system !== 'quick-chat' && this.deps.composerTasks?.(project.system === 'assistant');
    return { id: 'draft', projectId, kind: 'native', title: '', state: 'idle', ...(task ? { workItemId: 'draft' } : {}), createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() } as unknown as Session;
  }

  /** The snapshot's devices that are still paired; a revoked device's group is dropped. */
  private devicesOf(session: Session): string[] {
    return deviceGroupIds(session).filter(id => this.deps.auth.device(id));
  }

  private delegatedScreen(session: Session, listing = false): string | undefined {
    if (session.origin?.kind !== 'call') return;
    const id = this.deps.agentCalls?.()?.delegatedScreen?.(session, listing);
    if (!id) return;
    const device = this.deps.auth.device(id);
    return device?.platform === 'android' && device.allowControl ? id : undefined;
  }

  /** The host grants machines to the conversation, regardless of where it was opened. */
  private serversOf(session: Session): ServerInfo[] {
    const ids = serverGroupIds(session);
    if (!ids.length) return [];
    const available = this.deps.links?.()?.servers().filter(item => !item.self) ?? [];
    const byId = new Map(available.map(item => [item.id, item]));
    return ids.map(id => byId.get(id)).filter((item): item is ServerInfo => Boolean(item));
  }

  private callerMcpTraits(session: Session) {
    return session.backendId ? this.deps.callerMcpTraits?.(session.backendId) : undefined;
  }

  private remoteMaxWait(session: Session): number {
    return maxRemoteWaitSeconds(this.callerMcpTraits(session)?.mcpToolTimeoutSeconds);
  }

  private remoteTools(session: Session): ToolDefinition[] {
    return buildRemoteTools(this.serversOf(session), { maxWaitSeconds: this.remoteMaxWait(session) });
  }

  /** Whether the snapshot has a phone the screen tools (T1) can drive; by platform, so stable while a CLI runs. */
  private screenTools(session: Session): boolean {
    return this.devicesOf(session).some(id => isScreenDevice(this.deps.auth.device(id)!));
  }

  /** Whether the snapshot has a Mac (or a device reporting `window.capture`); by platform, so stable while a CLI runs. */
  private windowTools(session: Session): boolean {
    return this.devicesOf(session).some(id => isWindowDevice(this.deps.auth.device(id)!));
  }

  /** Whether the snapshot has an Android phone (or a device reporting `plugin.call`); by platform, so stable while a CLI runs. */
  private pluginCallTools(session: Session): boolean {
    return this.devicesOf(session).some(id => isPluginCallDevice(this.deps.auth.device(id)!));
  }

  /** Whether the snapshot has an Android phone the T2 adb virtual-display bridge can drive. */
  private virtualTools(session: Session): boolean {
    return this.devicesOf(session).some(id => this.deps.auth.device(id)?.platform === 'android');
  }

  /** Paired Android devices in the snapshot that explicitly report an enabled `riffet.mobile.realtime-canvas` plugin. */
  private realtimeCanvasDevices(session: Session): string[] {
    return this.devicesOf(session).filter(id => hasRealtimeCanvasDevice(this.deps.auth.device(id)));
  }

  /** The snapshot's plugin groups whose plugin is on now, in the snapshot's order. */
  private pluginGroupsOf(session: Session) {
    const selected = session.toolGroups ?? [];
    if (!selected.some(group => group.includes('/'))) return [];
    const groups = this.deps.plugins?.()?.agentToolGroups() ?? [];
    return selected.flatMap(id => groups.filter(item => item.declaration.id === id));
  }

  private reserved(name: string): boolean {
    return CORE_NAMES.has(name) || TERMINAL_NAMES.has(name) || T2_TOOL_NAMES.has(name) || REALTIME_CANVAS_TOOL_NAMES.has(name) || this.deps.assistant?.()?.tools.has(name) === true || this.catalog?.commands.has(name) === true;
  }

  pluginToolGroups(session: Session): Array<{ id: string; tools: string[] }> {
    return this.pluginGroupsOf(session).map(({ declaration, group }) => ({
      id: declaration.id,
      tools: group.tools.filter(tool => !this.reserved(tool.name)).map(tool => tool.name),
    }));
  }

  private pluginTools(session: Session): ToolDefinition[] {
    return this.pluginGroupsOf(session).flatMap(({ group }) => group.tools
      .filter(tool => !this.reserved(tool.name))
      .map(tool => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema })));
  }

  private memberOf(session: Session): AgentMember | undefined {
    try {
      const project = this.deps.store.getProject(session.projectId);
      return this.deps.team?.()?.resolveFor(project, session);
    } catch { return undefined; }
  }

  /** A member's conversation in a shared chat has no workbench admin and no task board, whatever the member is granted (docs/design/channels.md). */
  private memberAllowsTool(member: AgentMember | undefined, toolName: string, session: Session): boolean {
    if (!member) return true;
    // A member someone called works for its caller (docs/AGENT-CALLS.md §3): it plans and supervises nothing.
    const caps = isLinkedMemberSession(session) ? { ...member.capabilities, workbenchAdmin: false, orchestrate: false, delegations: false }
      : isPublicSession(session) ? { ...member.capabilities, workbenchAdmin: false, orchestrate: false }
      : (session.origin?.kind === 'call' || session.origin?.kind === 'room') ? { ...member.capabilities, orchestrate: false } : member.capabilities;
    if (toolName === 'member_memory') return isPrivateMemberInteractiveSession(session) || (session.origin?.kind === 'assistant' && session.origin.job === 'consolidate');
    if (toolName === 'run_report' || toolName === 'history_search') return true;
    if (toolName.startsWith('delegation_')) return caps.delegations;
    if (toolName === 'server_status') return caps.workbenchAdmin;
    if (toolName.startsWith('task_') || toolName === 'list_projects' || toolName === 'session_list' || toolName === 'session_read') {
      return caps.orchestrate;
    }
    return true;
  }

  private assistantRole(session: Session, draft = false): AssistantRole | undefined {
    const project = this.deps.store.getProject(session.projectId);
    const member = this.deps.team?.()?.resolveFor(project, session);
    if (!member) return undefined;
    if (project.archivedAt || session.archivedAt || session.state === 'archived' || member.archivedAt) return undefined;
    if (session.origin?.kind === 'assistant') {
      if (session.origin.job === 'supervise') return this.deps.boundWorkItem?.(session.id) ? 'supervise' : 'consolidate';
      if (session.origin.job === 'consolidate') return 'consolidate';
      return this.deps.boundWorkItem?.(session.id) ? 'task-watch' : 'run';
    }
    if (isPrivateMemberInteractiveSession(session)) return 'main';
    return 'assistant';
  }

  private canManageMember(session: Session): boolean {
    if (!this.deps.team?.()) return false;
    // A shared chat's prompts may come from people other than the owner; they do not change the team.
    if (isPublicSession(session)) return false;
    const origin = session.origin?.kind;
    // Allowlist interactive local sessions; deny sub-calls, background jobs, automations, councils, and linked-server sessions.
    return origin === undefined || origin === 'fork' || origin === 'handoff' || origin === 'attempt' || origin === 'discussion' || origin === 'channel';
  }

  tools(session: Session, draft = false): Array<Omit<ToolDefinition, 'group'>> {
    const role = this.assistantRole(session, draft);
    const assistant = Boolean(role);
    const member = assistant ? this.memberOf(session) : undefined;
    // A scheduled task opens conversations in its project. In a standing member's system project that is one nobody is shown.
    const project = this.deps.store.getProject(session.projectId);
    const linkedMember = isLinkedMemberSession(session);
    const hideScheduleTask = linkedMember || (assistant && project.system === 'assistant');
    const allowManageMember = this.canManageMember(session);
    const allowAskUser = canSessionAskUser(session);
    const baseTools = TOOLS.filter(tool => {
      if (hideScheduleTask && tool.name === 'schedule_task') return false;
      if (!allowManageMember && tool.name === 'agent_member') return false;
      if (!allowAskUser && tool.name === 'ask_user') return false;
      return true;
    });
    const assistantTools = assistant
      ? Array.from(this.deps.assistant?.()?.tools.values() ?? [])
        .filter(entry => allowsAssistantTool(role, entry.audience) && this.memberAllowsTool(member, entry.definition.name, session))
        .map(entry => entry.definition)
      : [];
    const main = role === 'main' && !isPublicSession(session) && Boolean(member && member.capabilities.workbenchAdmin);
    // Expose agent_* tools to every non-call conversation: user-explicit @mentions are always authorized
    // at call time, while autonomous calls are enforced by AgentCallService against the member's `orchestrate`.
    const allowAgents = Boolean(this.deps.agentCalls && !linkedMember && session.origin?.kind !== 'call' && session.origin?.kind !== 'room');
    const allowRoomRead = Boolean(this.deps.room && session.origin?.kind !== 'call' && session.origin?.kind !== 'council' && session.origin?.kind !== 'assistant');
    // Every non-call interactive conversation (including team members) may message referenced sessions;
    // `orchestrate` adds the full-directory `session_list` on top without stripping regular messaging.
    const allowMessages = this.deps.sessionMessages?.()?.allowed(session) === true;
    // An assistant with the board already has session_list, listing every conversation; it is not offered twice.
    const sessionTools = allowMessages ? [...(assistantTools.some(tool => tool.name === SESSION_LIST_TOOL.name) ? [] : [SESSION_LIST_TOOL]), SESSION_SEND_TOOL] : [];
    // A conversation from an IM chat reads that chat back (docs/design/channels.md「读取聊天」).
    const chat = this.deps.chatReading?.();
    const chatTools = chat?.allowed(session) ? IM_TOOLS : [];
    const mailTools = this.deps.mail?.()?.allowed(session) === true ? MAIL_TOOLS : [];
    const codeHostingTools = this.deps.codeHosting?.()?.allowed(session) === true ? CODE_HOSTING_TOOLS : [];
    const terminalTools = !project.system && this.deps.terminal?.() ? TERMINAL_TOOLS : [];
    const taskVersions = this.deps.workItems?.()?.canReadVerificationVersions?.(session) ? CHANGES_READ_TOOLS : [];
    const core = [...baseTools, ...(this.deps.workflows && (!assistant || session.origin?.kind === 'call') ? workflowTools(session) : []), ...taskVersions, ...(session.workItemId ? TASK_TOOLS : []),
      ...(allowAgents ? AGENT_TOOLS : []), ...(allowRoomRead ? [ROOM_READ_TOOL] : []), ...sessionTools, ...terminalTools, ...chatTools, ...mailTools, ...codeHostingTools, ...assistantTools,
      ...(main && this.deps.workbenchAppearance ? [...WORKBENCH_TOOLS, deviceAppearanceTool] : []), ...(main && this.catalog ? discoveryTools : []),
      ...(main ? Array.from(this.catalog?.commands.values() ?? [], command => command.definition) : []),
      ...this.pluginTools(session), ...this.remoteTools(session)];
    const devices = this.devicesOf(session);
    const delegated = !devices.length && this.delegatedScreen(session, true);
    if (delegated) devices.push(delegated);
    if (!devices.length) return core;
    const names = Object.fromEntries(devices.map(id => [id, this.deps.auth.device(id)!.name]));
    const common = {
      device: { type: 'string', enum: devices, description: `Which device: ${devices.map(id => `${id} (${names[id]})`).join(', ')}.${devices.length === 1 ? ' May be omitted.' : ''}` },
      timeoutSeconds: { type: 'number', description: 'How long to wait for the device, in seconds.' },
    };
    const screen = this.screenTools(session), windows = this.windowTools(session), pluginCalls = this.pluginCallTools(session), virtual = this.virtualTools(session);
    const realtimeDevices = this.realtimeCanvasDevices(session);
    const listed = (tool: DeviceTool, errors: string) => ({
      name: tool.name,
      description: `${tool.description} Errors: ${errors}.`,
      inputSchema: object({ ...tool.properties, ...common }, [...tool.required ?? [], ...(devices.length > 1 ? ['device'] : [])]),
    });
    if (delegated) {
      const state = this.deps.agentCalls?.()?.checkScreenProgress?.(session, {});
      const open = state?.scope?.open ? [{
        name: 'device_open', description: 'Open the caller-defined starting destination once before navigation. No arguments. Then verify the page with device_observe.', inputSchema: object({}),
      }] : [];
      return [...core, ...open, ...delegatedTools(common, state)];
    }
    return [
      ...core, ...DEVICE_TOOLS.map(tool => listed(tool, DEVICE_ERRORS)),
      ...(windows ? WINDOW_TOOLS.map(tool => listed(tool, DEVICE_ERRORS)) : []),
      ...(screen ? [...SCREEN_TOOLS.filter(tool => tool.name !== 'device_open' || virtual).map(tool => listed(tool, `${DEVICE_ERRORS}, ${SCREEN_ERRORS}`)), SCREEN_HELP_TOOL] : []),
      ...(pluginCalls ? PLUGIN_CALL_TOOLS.map(tool => listed(tool, DEVICE_ERRORS)) : []),
      ...(virtual ? t2ToolDefinitions(devices, names) : []),
      ...(realtimeDevices.length ? realtimeCanvasToolDefinitions(realtimeDevices, names) : []),
    ];
  }

  /** Verifies a conversation-bound Bearer credential and returns its owner id (session id or provisional owner). */
  authenticate(authorization: string | undefined): string {
    return this.deps.credentials.authenticate(authorization);
  }

  /** One JSON-RPC method the shim forwards, for the conversation its credential names. `signal` ends when the shim's request does. */
  async handle(authorization: string | undefined, method: unknown, params: unknown, signal?: AbortSignal): Promise<unknown> {
    const sessionId = this.deps.credentials.authenticate(authorization);
    if (isProvisionalOwner(sessionId)) {
      // Started ahead of its conversation: it may list what a new one has, and do nothing yet.
      const draft = this.drafts.has(sessionId) ? this.draftOf(this.drafts.get(sessionId)!) : undefined;
      if (method === 'tools/list' && draft) return { tools: this.tools(draft, true) };
      throw new AppError('RIFFET_MCP_NOT_BOUND', 'This conversation has not started yet', 409);
    }
    let session = this.deps.store.getSession(sessionId);
    if (session.archivedAt) throw new AppError('ARCHIVED_SESSION', 'This conversation is archived', 409);
    if (method === 'tools/list') {
      const tools = this.tools(session);
      this.rememberMainTools(session, createHash('sha256').update(JSON.stringify(tools)).digest('hex'));
      return { tools };
    }
    if (method !== 'tools/call') throw new AppError('METHOD_NOT_FOUND', 'Unknown Riffet MCP method', 404);
    const raw = (params && typeof params === 'object' ? params : {}) as { name?: unknown; arguments?: unknown; _meta?: unknown };
    if (this.deps.store.getSetting(`riffet-mcp:binding:${sessionId}`, false)) {
      const validate = this.bindings.get(sessionId);
      if (!validate) return errorResult('NATIVE_BINDING_UNAVAILABLE', 'The native conversation binding is unavailable');
      try { await validate(raw._meta && typeof raw._meta === 'object' && !Array.isArray(raw._meta) ? raw._meta as Record<string, unknown> : {}); }
      catch (error) {
        console.warn('[riffet] native MCP binding rejected tool call', {
          sessionId,
          tool: typeof raw.name === 'string' ? raw.name : undefined,
          reason: error instanceof Error ? error.message : String(error),
        });
        return errorResult('NATIVE_BINDING_MISMATCH', 'This tool call does not belong to the active native conversation');
      }
    }
    // Native validation may await process/RPC evidence; re-read revocation and tool groups before dispatch.
    session = this.deps.store.getSession(sessionId);
    if (session.archivedAt) throw new AppError('ARCHIVED_SESSION', 'This conversation is archived', 409);
    if (raw.name === 'device_open' && raw.arguments !== undefined &&
        (!raw.arguments || typeof raw.arguments !== 'object' || Array.isArray(raw.arguments))) {
      return errorResult('INVALID_ARGUMENT', 'Expected a destination object');
    }
    const args = (raw.arguments && typeof raw.arguments === 'object' && !Array.isArray(raw.arguments) ? raw.arguments : {}) as Record<string, unknown>;
    if (typeof raw.name === 'string' && TERMINAL_NAMES.has(raw.name)) {
      const terminal = this.deps.terminal?.();
      if (!terminal || this.deps.store.getProject(session.projectId).system) {
        return errorResult('TOOL_NOT_AVAILABLE', `${raw.name} is not available in this conversation`);
      }
      try {
        return textResult(await callTerminalTool(terminal, raw.name, args, {
          projectId: session.projectId,
          findTerminal: id => this.deps.store.findTerminal(id),
          callerSeconds: this.callerMcpTraits(session)?.mcpToolTimeoutSeconds,
          signal,
        }));
      } catch (error) {
        if (error instanceof AppError && error.statusCode < 500) return errorResult(error.code, error.message);
        throw error;
      }
    }
    const role = this.assistantRole(session);
    const member = role ? this.memberOf(session) : undefined;
    const mainAdmin = role === 'main' && !isPublicSession(session) && Boolean(member && member.capabilities.workbenchAdmin);
    if (discoveryTools.some(tool => tool.name === raw.name)) {
      const catalog = this.catalog;
      if (!catalog || !mainAdmin) return errorResult('TOOL_NOT_AVAILABLE', 'This conversation has no workbench catalog.');
      try { return textResult(await catalog.call(raw.name as string, args, session.id)); }
      catch (error) {
        if (error instanceof AppError) return errorResult(error.code, error.message);
        throw error;
      }
    }
    const command = typeof raw.name === 'string' ? this.catalog?.commands.get(raw.name) : undefined;
    if (command) {
      const runId = mainAdmin ? this.deps.activeWorkbenchRun?.(session.id) : undefined;
      const source = this.deps.workbenchAppearance;
      if (!runId || !source) return errorResult('TOOL_NOT_AVAILABLE', 'This setting requires an active owner request from a verified workbench.');
      try {
        return textResult(await command.call(args, () => {
          if (this.deps.activeWorkbenchRun?.(session.id) !== runId) throw new AppError('WORKBENCH_UNAVAILABLE', 'Send a new message from the Riffet workbench.');
          source.authorizeSetting(session.id, runId);
        }, () => {
          const input = this.deps.store.getRun(runId).native?.input;
          const ownerText = input && !input.attachmentIds.length && !input.context.length && !input.references?.length ? input.text : undefined;
          return { sessionId: session.id, runId, ownerText, previousRunId: this.deps.store.previousRunId(session.id, runId) };
        }));
      } catch (error) {
        if (error instanceof AppError) return errorResult(error.code, error.message);
        throw error;
      }
    }
    if (raw.name === deviceAppearanceTool.name) {
      const source = this.deps.workbenchAppearance;
      const runId = mainAdmin ? this.deps.activeWorkbenchRun?.(session.id) : undefined;
      if (!source || !runId || !this.devicesOf(session).length) return errorResult('TOOL_NOT_AVAILABLE', 'No authorized Riffet device in this owner turn.');
      try {
        return textResult(await deviceAppearance(session, args, () => source.authorizeSetting(session.id, runId), this.deps.devices, this.deps.auth, signal));
      } catch (error) {
        if (error instanceof AppError) return errorResult(error.code, error.message);
        throw error;
      }
    }
    const appearanceTool = workbenchAppearanceTools.find(tool => tool.definition.name === raw.name);
    if (appearanceTool) {
      const channel = this.deps.workbenchAppearance;
      if (!channel || !mainAdmin) return errorResult('TOOL_NOT_AVAILABLE', 'Only a workbench-admin conversation can access the Riffet Web workbench.');
      const runId = this.deps.activeWorkbenchRun?.(session.id);
      if (!runId) return errorResult('WORKBENCH_UNAVAILABLE', 'This turn has no verified Riffet Web workbench.');
      const parsed = appearanceTool.args.safeParse(args);
      if (!parsed.success) return errorResult('INVALID_ARGUMENT', 'Use only the appearance fields this tool accepts.');
      try {
        const result = await channel.apply(session.id, runId, parsed.data, signal);
        return textResult({ ...result });
      } catch (error) {
        if (error instanceof AppError) return errorResult(error.code, error.message);
        throw error;
      }
    }
    if (typeof raw.name === 'string' && T2_TOOL_NAMES.has(raw.name)) {
      const t2Devices = this.devicesOf(session);
      if (!t2Devices.some(id => this.deps.auth.device(id)?.platform === 'android')) {
        return errorResult('TOOL_NOT_AVAILABLE', `${raw.name} requires a paired Android phone in this conversation`);
      }
      try {
        return this.deviceOutput(session, await callT2Tool({ bridge: this.t2Bridge(), devices: t2Devices, name: raw.name, args, signal, sessionId: session.id }));
      } catch (error) {
        if (error instanceof AppError && error.statusCode < 500) return errorResult(error.code, error.message);
        throw error;
      }
    }
    if (typeof raw.name === 'string' && REALTIME_CANVAS_TOOL_NAMES.has(raw.name)) {
      const rtDevices = this.realtimeCanvasDevices(session);
      if (!rtDevices.length) {
        return errorResult('TOOL_NOT_AVAILABLE', `${raw.name} requires a paired Android device with ${REALTIME_CANVAS_PLUGIN_ID} enabled`);
      }
      try {
        return await callRealtimeCanvasTool({
          auth: this.deps.auth,
          devicesChannel: this.deps.devices,
          devices: rtDevices,
          sessionId: session.id,
          name: raw.name,
          args,
          signal,
        });
      } catch (error) {
        if (error instanceof AppError && error.statusCode < 500) return errorResult(error.code, error.message);
        throw error;
      }
    }
    if (typeof raw.name === 'string' && !this.reserved(raw.name)) {
      const plugin = await this.callPlugin(session, raw.name, args, signal);
      if (plugin) return plugin;
    }
    const screenTool = SCREEN_TOOLS.find(item => item.name === raw.name);
    const windowTool = WINDOW_TOOLS.find(item => item.name === raw.name);
    const pluginCallTool = PLUGIN_CALL_TOOLS.find(item => item.name === raw.name);
    const deviceTool = DEVICE_TOOLS.find(item => item.name === raw.name) ?? windowTool ?? screenTool ?? pluginCallTool;
    const tool = TOOLS.find(item => item.name === raw.name);
    if (raw.name === 'schedule_task' && isLinkedMemberSession(session)) return errorResult('TOOL_NOT_AVAILABLE', 'This conversation cannot schedule tasks on the member’s server');
    if (raw.name === 'schedule_task' && this.inAssistant(session)) return errorResult('TOOL_NOT_AVAILABLE', 'schedule_task is not available to the assistant; use schedule_wakeup');
    if (raw.name === 'agent_member' && !this.canManageMember(session)) return errorResult('TOOL_NOT_AVAILABLE', 'agent_member is only available in interactive conversations');
    const boardTool = typeof raw.name === 'string' ? this.deps.assistant?.()?.tools.get(raw.name) : undefined;
    const boardOffers = Boolean(boardTool && allowsAssistantTool(role, boardTool.audience) && this.memberAllowsTool(member, boardTool.definition.name, session));
    if (IM_TOOLS.some(item => item.name === raw.name)) {
      const chat = this.deps.chatReading?.();
      if (!chat || !chat.allowed(session)) return errorResult('TOOL_NOT_AVAILABLE', `${raw.name} is only available in a conversation from an IM chat`);
      try {
        return await chat.call(session, raw.name as string, args);
      } catch (error) {
        if (error instanceof AppError && error.statusCode < 500) return errorResult(error.code, error.message);
        throw error;
      }
    }
    if (MAIL_TOOLS.some(item => item.name === raw.name)) {
      const mail = this.deps.mail?.();
      if (!mail || !mail.allowed(session)) return errorResult('TOOL_NOT_AVAILABLE', `${raw.name} requires enabling the mail tool group and an active mail provider plugin`);
      try {
        return await mail.call(session, raw.name as string, args);
      } catch (error) {
        if (error instanceof AppError && error.statusCode < 500) return errorResult(error.code, error.message);
        throw error;
      }
    }
    if (CODE_HOSTING_TOOLS.some(item => item.name === raw.name)) {
      const codeHosting = this.deps.codeHosting?.();
      if (!codeHosting || !codeHosting.allowed(session)) return errorResult('TOOL_NOT_AVAILABLE', `${raw.name} requires enabling the code-hosting tool group and an active provider`);
      try {
        return await codeHosting.call(session, raw.name as string, args);
      } catch (error) {
        if (error instanceof AppError && error.statusCode < 500) return errorResult(error.code, error.message);
        throw error;
      }
    }
    if (raw.name === SESSION_SEND_TOOL.name || (raw.name === SESSION_LIST_TOOL.name && !boardOffers)) {
      const messages = this.deps.sessionMessages?.();
      if (!messages || !messages.allowed(session)) return errorResult('TOOL_NOT_AVAILABLE', `${raw.name} is not available in this conversation`);
      try {
        return textResult(raw.name === SESSION_SEND_TOOL.name ? await messages.send(session, args) : messages.list(session, args));
      } catch (error) {
        if (error instanceof AppError && error.statusCode < 500) return errorResult(error.code, error.message);
        throw error;
      }
    }
    if (boardTool) {
      if (!boardOffers) return errorResult('TOOL_NOT_AVAILABLE', `${raw.name} is unavailable in this member role`);
      const restricted = boardTool.audience === 'task-read' && (role === 'supervise' || role === 'task-watch');
      const taskScope = restricted ? this.deps.boundWorkItem?.(session.id) : undefined;
      if (restricted && !taskScope) return errorResult('TOOL_NOT_AVAILABLE', 'This run has no bound task.');
      const ownSessionId = session.origin?.kind === 'assistant' ? (member ? this.deps.team?.()?.latestPrivateSession?.(member.id)?.id : undefined) : session.id;
      const publicChat = isPublicSession(session);
      // A shared chat, a member called by another session, or a room guest seat do not orchestrate.
      const orchestrates = Boolean(member?.capabilities.orchestrate) && !publicChat && session.origin?.kind !== 'call' && session.origin?.kind !== 'room';
      const historyScope = !member ? { kind: 'global' as const }
        : publicChat || session.origin?.kind === 'call' || session.origin?.kind === 'room' || session.origin?.kind === 'council' || session.origin?.kind === 'link' ? { kind: 'member' as const, memberId: member.id, ownSessionId: session.id, publicOnly: true as const }
        : !orchestrates ? { kind: 'member' as const, memberId: member.id, ...(ownSessionId ? { ownSessionId } : {}) }
        : member.scope.kind === 'project' ? { kind: 'projects' as const, projectIds: member.scope.projectIds ?? [], memberId: member.id, ...(ownSessionId ? { ownSessionId } : {}) }
        : member.scope.kind === 'personal' ? { kind: 'work-and-self' as const, memberId: member.id, ...(ownSessionId ? { ownSessionId } : {}) }
        : { kind: 'global' as const };
      try {
        return textResult(await boardTool.call(args, {
          sessionId: session.id,
          taskScope,
          ...(member ? {
            memberId: member.id,
            historyScope,
            taskBoardAllowed: orchestrates,
            ...(member.scope.kind === 'project' ? { allowedProjectIds: member.scope.projectIds ?? [] } : {}),
          } : {}),
        }));
      }
      catch (error) {
        if (error instanceof AppError && error.statusCode < 500) return errorResult(error.code, error.message);
        throw error;
      }
    }
    if ((raw.name === 'changes_list' || raw.name === 'changes_diff') && session.origin?.kind === 'call' && !session.origin.groupId) {
      const workItems = this.deps.workItems?.();
      if (!workItems?.readVerificationVersion || !workItems.canReadVerificationVersions?.(session)) return errorResult('TOOL_NOT_AVAILABLE', 'No task versions are assigned to this conversation');
      try { return textResult(await workItems.readVerificationVersion(session, raw.name, args)); }
      catch (error) {
        if (error instanceof AppError) return errorResult(error.code, error.message);
        throw error;
      }
    }
    if (typeof raw.name === 'string' && WORKFLOW_TOOLS.some(tool => tool.name === raw.name)) {
      const workflows = this.deps.workflows?.();
      if (!workflows || (this.assistantRole(session) && session.origin?.kind !== 'call') || !workflowTools(session).some(tool => tool.name === raw.name)) {
        return errorResult('TOOL_NOT_AVAILABLE', 'Workflow tool not available for this conversation');
      }
      try { return textResult(await workflows.tool(session, raw.name, args, signal)); }
      catch (error) {
        if (error instanceof AppError) return errorResult(error.code, error.message);
        throw error;
      }
    }
    if (raw.name === ROOM_READ_TOOL.name) {
      const room = this.deps.room?.();
      if (!room || session.origin?.kind === 'call' || session.origin?.kind === 'council' || session.origin?.kind === 'assistant') {
        return errorResult('TOOL_NOT_AVAILABLE', 'room_read is not available in this conversation');
      }
      try {
        return textResult(await room.readRoom(session, args));
      } catch (error) {
        if (error instanceof AppError && error.statusCode < 500) return errorResult(error.code, error.message);
        throw error;
      }
    }
    if (typeof raw.name === 'string' && AGENT_NAMES.has(raw.name)) {
      const calls = this.deps.agentCalls?.();
      if (!calls || isLinkedMemberSession(session) || !calls.callsAllowed(session)) return errorResult('TOOL_NOT_AVAILABLE', `${raw.name} is not available in this conversation`);
      try {
        switch (raw.name) {
          case 'agent_list': {
            const view = await calls.agentList(session, args);
            if (args.screenCall === undefined || !view.screenProgress || typeof view.call !== 'string') return textResult(view);
            const owner = this.deps.store.getSession(session.id);
            const devices = this.devicesOf(owner).filter(id => this.deps.auth.device(id)?.allowControl &&
              calls.canDelegateScreen?.(owner, id, !!(view.screenProgress as ScreenProgress).scope?.open));
            return textResult({ ...view, ...this.deps.devices.audit.screenReport(view.call, devices) });
          }
          case 'agent_call': {
            if (args.screenDevice !== undefined) {
              const id = stringArg(args, 'screenDevice', 100, true)!;
              if (!this.devicesOf(session).includes(id) || !calls.canDelegateScreen?.(session, id)) {
                return errorResult('DEVICE_NOT_ALLOWED', 'The owner must enable screen delegation on this conversation');
              }
              const device = this.deps.auth.device(id);
              if (device?.platform !== 'android' || !device.allowControl || !this.deps.devices.online(id)) {
                return errorResult('DEVICE_UNREACHABLE', 'The selected Android control channel is not connected');
              }
              if ((args.screenScope as ScreenProgress['scope'])?.open && !device.capabilities?.includes('app.open')) {
                return errorResult('DEVICE_CAPABILITY_MISSING', 'The selected phone cannot open a fixed starting destination');
              }
              const issue = canvasIssue(device, args.screenScope !== undefined ? scopedOps : undefined);
              if (issue) return errorResult('DEVICE_CAPABILITY_MISSING', issue);
            }
            return textResult(await calls.agentCall(session, args, signal));
          }
          case 'agent_wait': return textResult(await calls.agentWait(session, args, signal));
          case 'agent_stop': return textResult(await calls.agentStop(session, args));
          case 'agent_read': return textResult(await calls.agentRead(session, args));
          default: return errorResult('TOOL_NOT_AVAILABLE', `${raw.name} is not available in this conversation`);
        }
      } catch (error) {
        if (error instanceof AppError && error.statusCode < 500) return errorResult(error.code, error.message);
        throw error;
      }
    }
    if (typeof raw.name === 'string' && TASK_NAMES.has(raw.name)) {
      try { return this.callTask(session, raw.name, args); }
      catch (error) {
        if (error instanceof AppError && error.statusCode < 500) return errorResult(error.code, error.message);
        throw error;
      }
    }
    if (typeof raw.name === 'string' && REMOTE_TOOL_NAMES.has(raw.name)) {
      let projectCwd: string | undefined;
      if (session.projectId) {
        try { projectCwd = this.deps.store.getProject(session.projectId).cwd; } catch { /* removed project */ }
      }
      try {
        return textResult(await callRemoteTool(this.deps.links?.(), this.serversOf(session), session, raw.name, args, signal, {
          maxWaitSeconds: this.remoteMaxWait(session),
          delivery: this.deps.remoteDelivery,
          ...(projectCwd ? { projectCwd } : {}),
        }));
      }
      catch (error) {
        if (error instanceof AppError) return errorResult(error.code, error.message);
        throw error;
      }
    }
    if (screenTool && !this.devicesOf(session).length) {
      const id = this.delegatedScreen(session);
      if (id) {
        if ('pageKey' in args || 'forgetRegion' in args || !['device_open', 'device_observe', 'device_act'].includes(screenTool.name)) {
          return errorResult('DEVICE_NOT_ALLOWED', 'This call only has canvas observation and guarded taps');
        }
        try {
          const calls = this.deps.agentCalls?.();
          const check = calls?.checkScreenProgress?.bind(calls, session);
          if (!check) return errorResult('DEVICE_NOT_ALLOWED', 'Cannot verify screen delegation');
          const granted = () => this.delegatedScreen(this.deps.store.getSession(session.id)) === id;
          const result = await whileDelegated(this.deps.store, session.id, granted, signal,
            stop => callDeviceTool(this.deps, session, [id], screenTool, args, stop, check, granted));
          return this.deviceOutput(session, result);
        } catch (error) {
          if (error instanceof AppError && error.statusCode < 500) return errorResult(error.code, error.message);
          throw error;
        }
      }
    }
    // A group removed from the conversation stops working at once, even in a CLI launched with it.
    const available = screenTool || raw.name === SCREEN_HELP_TOOL.name ? this.screenTools(session)
      : windowTool ? this.windowTools(session)
      : pluginCallTool ? this.pluginCallTools(session)
      : deviceTool ? this.devicesOf(session).length > 0 : Boolean(tool);
    if (!available) return errorResult('TOOL_NOT_AVAILABLE', `${String(raw.name)} is not available in this conversation`);
    try {
      if (raw.name === SCREEN_HELP_TOOL.name) return { content: [{ type: 'text', text: screenHelp(args) }] };
      if (deviceTool) return this.deviceOutput(session, await callDeviceTool(this.deps, session, this.devicesOf(session), deviceTool, args, signal));
      return await this.call(session, tool!.name, args);
    }
    catch (error) {
      if (error instanceof AppError && error.statusCode < 500) return errorResult(error.code, error.message);
      throw error;
    }
  }

  /** A tool of a plugin group, or undefined when no plugin group (selected or not, on or off) has that name's prefix. */
  private async callPlugin(session: Session, name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpToolResult | undefined> {
    const source = this.deps.plugins?.();
    const declared = source?.declaredAgentTools().find(item => name.startsWith(item.declaration.toolPrefix));
    if (!declared) return undefined;
    const owned = this.pluginGroupsOf(session).find(item => item.declaration.id === declared.declaration.id);
    // Removed from the conversation, or its plugin turned off: it stops at once, even in a CLI launched with it.
    if (!owned) {
      const selected = (session.toolGroups ?? []).includes(declared.declaration.id as never);
      return errorResult('TOOL_NOT_AVAILABLE', selected ? `${name} is unavailable: the plugin ${declared.owner} is turned off` : `${name} is not available in this conversation`);
    }
    if (!owned.group.tools.some(tool => tool.name === name)) return errorResult('TOOL_NOT_AVAILABLE', `${name} is not a tool of ${owned.declaration.id}`);
    let projectPath: string | undefined;
    if (session.projectId) { try { projectPath = this.deps.store.getProject(session.projectId).cwd; } catch { /* a removed project leaves no directory */ } }
    // Ends with the CLI's request or with the plugin.
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    owned.signal.addEventListener('abort', abort, { once: true });
    if (owned.signal.aborted) controller.abort();
    try {
      const result = await owned.group.call({ sessionId: session.id, ...(session.projectId ? { projectId: session.projectId } : {}), ...(projectPath ? { projectPath } : {}), callId: randomUUID(), signal: controller.signal }, name, args);
      return { content: result.content, ...(result.structuredContent ? { structuredContent: result.structuredContent } : {}), ...(result.isError ? { isError: true } : {}) };
    } catch (error) {
      if (error instanceof AppError && error.statusCode < 500) return errorResult(error.code, error.message);
      throw error;
    } finally { signal?.removeEventListener('abort', abort); owned.signal.removeEventListener('abort', abort); }
  }

  private inAssistant(session: Session): boolean {
    try { return this.deps.store.getProject(session.projectId).system === 'assistant'; } catch { return false; }
  }

  private callTask(session: Session, name: string, args: Record<string, unknown>): McpToolResult {
    const workItems = this.deps.workItems?.();
    if (!workItems || !session.workItemId) return errorResult('TOOL_NOT_AVAILABLE', `${name} is available only in a conversation that belongs to a task`);
    if (name === 'task_submit') {
      const item = workItems.submit(session.id, args);
      const evidence = item.submission!.evidence;
      return textResult({ submitted: { task: item.number, status: item.status, filesSeen: evidence.files.length, commandsSeen: evidence.commands.length } });
    }
    const question = workItems.ask(session.id, args);
    return textResult({ asked: { id: question.id }, next: 'End your turn now. The answer will arrive as your next message.' });
  }

  private async call(session: Session, name: string, args: Record<string, unknown>): Promise<McpToolResult> {
    const orchestration = this.deps.orchestration();
    switch (name) {
      case 'read_context': {
        if (!this.deps.contextReferences) return errorResult('TOOL_NOT_AVAILABLE', 'Session reference reading is unavailable');
        const snapshot = stringArg(args, 'snapshot', 64, true)!;
        if (!/^[a-f0-9]{64}$/.test(snapshot)) throw new AppError('INVALID_ARGUMENT', 'Invalid snapshot id');
        return textResult(this.deps.contextReferences.readForAgent(session.id, snapshot, intArg(args, 'start', 0, 20_000) ?? 0, intArg(args, 'limit', 1, 50) ?? 20, stringArg(args, 'query', 200, false), intArg(args, 'offset', 0, 1024 * 1024) ?? 0));
      }
      case 'schedule_wakeup': {
        const note = stringArg(args, 'note', 4000, true)!;
        const at = stringArg(args, 'at', 100, false);
        const minutes = args.inMinutes;
        if ((at === undefined) === (minutes === undefined || minutes === null)) throw new AppError('INVALID_ARGUMENT', 'Give exactly one of at or inMinutes');
        let dueAt: Date;
        if (at !== undefined) {
          // A bare local time would be read in the server's zone, which the agent cannot see.
          if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(at.trim())) throw new AppError('INVALID_ARGUMENT', 'at must include a time zone (Z or ±hh:mm)');
          dueAt = new Date(at);
        } else {
          if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes < 0.5 || minutes > 43_200) throw new AppError('INVALID_ARGUMENT', 'inMinutes must be a number from 0.5 to 43200');
          dueAt = new Date(Date.now() + minutes * 60_000);
        }
        if (!Number.isFinite(dueAt.getTime())) throw new AppError('INVALID_ARGUMENT', 'at is not a valid date-time');
        const wakeup = orchestration.scheduleWakeup(session.id, { dueAt, note });
        return textResult({ scheduled: wakeupView(wakeup), serverTime: new Date().toISOString() });
      }
      case 'schedule_task': {
        const at = stringArg(args, 'at', 100, false), cron = stringArg(args, 'cron', 200, false), timeZone = stringArg(args, 'timeZone', 100, false);
        if ((at === undefined) === (cron === undefined)) throw new AppError('INVALID_ARGUMENT', 'Give exactly one of at or cron');
        if (cron !== undefined && timeZone === undefined) throw new AppError('INVALID_ARGUMENT', 'timeZone is required with cron');
        if (at !== undefined && timeZone !== undefined) throw new AppError('INVALID_ARGUMENT', 'timeZone goes with cron; at carries its own offset');
        const delivery = args.delivery ?? 'new';
        if (delivery !== 'new' && delivery !== 'same') throw new AppError('INVALID_ARGUMENT', 'delivery must be new or same');
        const [trigger] = parseTriggers([at !== undefined ? { kind: 'once', at } : { kind: 'cron', cron, timeZone }]);
        const task = orchestration.scheduleTask(session.id, { name: stringArg(args, 'name', 100, true)!.trim(), prompt: stringArg(args, 'prompt', 100_000, true)!, trigger: trigger!, delivery });
        return textResult({ scheduled: { id: task.id, name: task.name, triggers: task.triggers, delivery: task.delivery, ...(task.nextRunAt ? { nextRunAt: task.nextRunAt } : {}) }, serverTime: new Date().toISOString() });
      }
      case 'cancel_wakeup':
        return textResult({ cancelled: wakeupView(orchestration.cancelWakeup(stringArg(args, 'id', 100, true)!, session.id)) });
      case 'list_wakeups':
        return textResult({ wakeups: orchestration.wakeups(session.id).map(wakeupView), serverTime: new Date().toISOString() });
      case 'notify_user': {
        const body = stringArg(args, 'body', 2000, true)!.trim();
        const title = stringArg(args, 'title', 200, false)?.trim();
        if (!body) throw new AppError('INVALID_ARGUMENT', 'body is required');
        const notice = this.deps.notices.add({ sessionId: session.id, ...(title ? { title } : {}), body, source: 'agent' });
        return textResult({ delivered: { id: notice.id, createdAt: notice.createdAt } });
      }
      case 'ask_user': {
        if (!canSessionAskUser(session)) return errorResult('TOOL_NOT_AVAILABLE', 'ask_user is not available in this conversation; report the blocker back to your caller instead');
        // A task's conversation asks on its task, so the question shows there and the answer follows the task's rules.
        if (session.workItemId && this.deps.workItems?.()) return this.callTask(session, 'task_ask', args);
        const questions = this.deps.questions?.();
        if (!questions) return errorResult('TOOL_NOT_AVAILABLE', 'ask_user is not available yet; try again shortly');
        const member = this.memberOf(session);
        const asked = questions.ask(session.id, args.question, args.options, member?.name ?? session.displayTitle ?? session.title);
        return textResult({ asked: { id: asked.id }, next: 'End your turn now. The answer will arrive as your next message.' });
      }
      case 'list_devices': {
        const usable = new Set(this.devicesOf(session));
        const delegated = !usable.size && this.delegatedScreen(session);
        return textResult({ devices: this.deps.devices.list().filter(d => usable.has(d.id) || delegated === d.id)
          .map(device => {
            const controlConnected = this.deps.devices.online(device.id);
            if (delegated) {
              const screenProgress = this.deps.agentCalls?.()?.checkScreenProgress?.(session, {});
              const tools = screenProgress?.scope?.open && !screenProgress.opening ? ['device_open', 'device_observe', 'device_act'] : ['device_observe', 'device_act'];
              return { id: device.id, name: device.name, platform: device.platform, controlConnected, scope: 'main-screen', tools, screenProgress };
            }
            const issue = canvasIssue(device);
            return { ...device, controlConnected, supportsScreenScope: !issue && !canvasIssue(device, scopedOps),
              canDelegateOpen: Boolean(controlConnected && !issue && device.capabilities.includes('app.open') &&
                this.deps.agentCalls?.()?.canDelegateScreen?.(session, device.id, true)),
              canDelegateScreen: Boolean(controlConnected && !issue && this.deps.agentCalls?.()?.canDelegateScreen?.(session, device.id)),
              ...(device.platform === 'android' && device.allowControl && issue ? { screenIssue: issue } : {}) };
          }) });
      }
      case 'agent_member': {
        const team = this.deps.team?.();
        if (!team || !this.canManageMember(session)) return errorResult('TOOL_NOT_AVAILABLE', 'agent_member is not available in this conversation');
        const currentProject = (() => { try { return this.deps.store.getProject(session.projectId); } catch { return undefined; } })();
        return textResult(await callAgentMemberTool(team, currentProject, args));
      }
      default:
        throw new AppError('TOOL_NOT_AVAILABLE', `${name} is not available`);
    }
  }

  /** Device results also carry their metadata in the text block alongside the image. */
  private deviceOutput(session: Session, result: McpToolResult): McpToolResult {
    if (!this.callerMcpTraits(session)?.mcpStructuredContentHidesImages || !result.content.some(block => block.type === 'image')) return result;
    const { structuredContent: _metadata, ...visible } = result;
    return visible;
  }
}
