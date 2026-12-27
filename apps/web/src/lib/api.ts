import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { withShownTitle } from './shown-title';
import type {
  SessionOutputsSummary, FileHistorySettings, SyncLane, GitDeliveryMerge, WorkflowPlan, WorkflowDefinition, WorkflowSave, WorkflowStart, WorkflowRun, WorkflowMessage, WorkflowAction, WorkflowEvent, WorkflowWorktreeEntry, WorkflowWorktreeCleanupResult,
  WebhookDeliveryList, WebhookEndpoint, WebhookEndpointInput, WebhookEndpointList, WebhookEndpointSecret,
  ImageOcrCapabilities, ImageOcrDraftInput, ImageOcrFileInput, ImageOcrMediaInput, ImageOcrResult, ListRevisions, SessionListDelta,
  AgentMember, AgentMemberCreate, AgentMemberList, LinkedTeamMember, MemberExportPreview, MemberExportRequest, MemberImportPreview, MemberImportRequest, MemberImportResult, AgentMemberUpdate, AgentMemberUserProfile, AssistantDelegation, AssistantDelegationTrigger,
  AssistantFile, AssistantPack, AssistantRunSummary, AssistantRunUsage, AssistantInstructions, AssistantMemory, MemberMemoryChangeDetail, MemberMemoryEdit, MemberMemoryStatus, InboxNoticeList, SessionQuestion, SessionQuestionList,
  NorthStarReport, PluginApprovalDecision, PluginApprovalList, PluginApprovalResult, RiffetNotice, WorkItem, WorkItemAnswer, WorkItemBrief,
  WorkItemCreate, WorkItemEvent, WorkItemList, WorkItemPatch, WorkItemRework, WorkItemStartResult, WorkItemSummary, SessionWorkItemRequest,
  CommandObservation, ActionStep, BuildInfo, DeviceInfo, PushKeyInput, PushKeyStatus, LinkAuditEntry, LinkInfo, LinkInviteRequest,
  LinkInviteResult, LinkJoinRequest, LinkSelfInfo, LinkUpdateRequest, ServerInfo, SecurityEventsResponse, SecretRef, SecretRevealResponse,
  CouncilContinueRequest, CouncilCreateRequest, CouncilDiscussion, CouncilExportRequest, CouncilExportResult, CouncilPatchRequest,
  CouncilPrompts, CouncilSpeechRows, CouncilSummary, CouncilSupplementRequest, ChannelAccountInfo, ChannelAccountInput, ChannelBindCandidateDecision, ChannelBindCode,
  ChannelAccessDecision, ChannelChat, ChannelChatInput, ChannelHealth, ChannelRegistration, ChannelRegistrationInput, ChannelRegistrationState, ChannelsState, UpdateCheck,
  MailDraft, MailDraftInput, MailFolder, MailLabel, MailListPage, MailListQuery, MailMessage, MailModifyInput, MailSendResult, MailState, MailThread,
  ExtensionContext, ExtensionInventory, ExtensionDetail, ExtensionDocument, ExtensionManagementCapabilities, ExtensionActionRequest,
  ExtensionActionResult, ExtensionRuntimeReport, NativeBackendUsage, OwnerAvatarGenerateRequest, OwnerAvatarStyle, OwnerAvatarUpload,
  OwnerInfo, OwnerUpdate, NativeRuntimeActionRequest, NativeTurnTarget, SessionOutputDiff, NativeStopRequest, NativeRunStopRequest, NativeRunRecovery, AgentCall,
  NativeSlashCatalog, ApprovalMode, AppSettings, AppSettingsUpdate, AuxiliaryModelOption, AuxiliaryModelPurpose, AuxiliaryModelRef,
  HandoffDraft, DiscussionCreateRequest, Attachment, AttemptComparison, AttemptGroup, BranchInfo, Checkpoint, CheckpointChange, ConfigFile,
  FileEntry, FilePreview, FileVersion, FileDeletion, FolderFavorite, FolderFavoritesResponse, PluginDefaultsUpdate, PluginDescriptor,
  PluginsResponse, PluginMarketList, PluginUpdatesResponse, PluginUpdate, GitCommitDetail, GitDiff, GitDiscardResult, GitLineChange, GitLog, GitRefs, GitStatus,
  LaunchTarget, Mark, MarkCreateRequest, MarkFacets, MarkListPage, MarkListQuery, MarkLocation, MarkPrompt, MarkUpdateRequest, MergeResult,
  MachineReport, ModelInfo, NativeBackendId, ServiceMonitorSnapshot, StorageReport, StatsDashboard, StatsGranularity, StatsLatency,
  StatsRunsPage, StatsSeries, StatsSeriesMetric, StatsSplit, AuxiliaryInspectResponse, ModelLeaderboardCategory, ModelLeaderboardResponse,
  ModelLeaderboardSource, ModelProbePreset, ModelProbeResult, LoadedExtensions, NativeBackendCatalogEntry, NativeBackendProfilesResponse,
  NativeBackendProfileSettings, NativeBackendProfileSettingsUpdate, NativeModelSource, NativeModelApiProtocol,
  NativeInteraction as ContractNativeInteraction, NativeInteractionResponse as ContractNativeInteractionResponse,
  NativeInteractionResult as ContractNativeInteractionResult, NativeHistoryState as ContractNativeHistoryState, PullRequestStatus, Automation,
  AutomationRun, AutomationTrigger, PushResult, ReviewComment, Run, SearchHit, CodeDefinitions, CodeReferences, Session,
  ExternalSessionDirectory, ExternalSessionPage, SessionDeletionPreview, SessionDeletionReceipt, ToolGroupId, TerminalGridDiagnostics,
  TerminalInfo, TerminalAppearance, TerminalAttachmentPaste, TerminalPasteResult, AppearanceCatalog, ThemeLibrary, ThemeLibraryUpdate,
  TerminalPatchInput, TerminalCommandBlock, TerminalProcessSummary, TerminalSignalName, TerminalSignalTarget,
  TerminalRecordingStatus, TerminalSnapshotInfo,
  WorkbenchEvent, WorktreeComparison, WorktreeInfo, ReleaseNotes, ClientAccess, ClientMetricsReport, ModelChatConfigPatch, ModelChatSendRequest,
  ModelChatTreeSnapshot, ModelChatWireRecord, RoomSendRequest, RoomSendResponse, RoomSnapshot, RoomTurn,
} from '@contracts';
import { boundedCache } from './bounded-cache';
import { registerBounded } from './cache-registry';
import { API, IMAGE_DISPLAY_EDGE_PX, IMAGE_OCR_BUDGET, CLIENT_FEATURES_HEADER, PLUGIN_CAPABILITIES_HEADER, PLUGIN_CHANNEL_ROUTE, PLUGIN_CLIENT_CAPABILITIES, pageCapabilitiesOf, pluginCapabilitiesValue, type PluginClientName, PLUGIN_PAGE_EXTRA_KINDS, PLUGIN_PAGE_KINDS_PARAM, PLUGIN_PAGE_PATH_PARAM, TERMINAL_NO_REPLIES_PROTOCOL } from '@contracts';
import { HttpError } from './errors';
import { newId } from './utils';
import { currentServer, linkedReferenceSupport, linkedSupports, locate, serverOfObject, serverPath, withServer } from './server-routing';
import { CLIENT_FEATURES, json, queryString, readSseStream, request, requestList, requestResponse, routedServerId, setCsrfToken, timeout, withClientFeatures } from './api/transport';
import { changesApi } from './api/changes';
import { codeHostingApi } from './api/code-hosting';
import { browserLinkApi } from './api/link-browser-pair';
import { uploadChunks, type Upload } from './api/attachment-upload';
import type { PromptContextReference } from './api/context-references';
import { createNativeSendApi, isSteerEntry, nativeOutboxFailure, nativeSteerInput, type NativeMessageInput, type NativeSendOutboxEntry } from './api/native-outbox';

// The request layer's protocol subdomains; callers keep importing them from here.
export { CLIENT_FEATURES, etagRevision, onSessionDeletedResponse, onUnauthenticated, readSseStream, request, requestResponse, setCsrfToken, withClientFeatures, type ConditionalList } from './api/transport';
export { isUnreachable, SERVER_UNAVAILABLE_CODES, subscribeServerReachability, type ServerReachabilityEvent } from './api/reachability';
export { linkedTeamAvatarUrl, readLinkedTeamMembers } from './api/linked-team';
export {
  isAgentReference, isFileReference, isSessionReference, mergeRestoredReferences, messageContext, restoreContext, restoreNewSessionContext, sameContextReference,
  type AgentContextReference, type FileContextReference, type PromptContextReference, type SessionContextReference,
} from './api/context-references';
export {
  listNativeCreateRequests, listNativeSendRequests, nativeSteerInput, removeNativeCreateRequest, removeNativeSendRequest, saveNativeCreateRequest, saveNativeSendRequest,
  nativeOutboxFailure, nativeOutboxUncertainReason, nativeSubmissionFailure,
  type NativeMessageInput, type NativeSendOutboxEntry, type NativeSessionCreateInput, type NativeSteerInput,
} from './api/native-outbox';
export { HttpError };

/** The plugin page's item kinds this client draws beyond the base six (`PluginPageView`). */
const PAGE_KINDS = `${PLUGIN_PAGE_KINDS_PARAM}=${PLUGIN_PAGE_EXTRA_KINDS.join(',')}`;

const IMAGE_DISPLAY_ROUTE = /^(\/api\/(?:servers\/[^/?#]+\/)?(?:projects\/[^/?#]+\/file\/image|sessions\/[^/?#]+\/media|attachments\/[^/?#]+))(\?[^#]*)?(#.*)?$/;

function withImageMaxEdge(src: string, maxEdge?: number): string {
  const origin = typeof window !== 'undefined' ? window.location?.origin : undefined;
  const prefix = origin && src.startsWith(`${origin}/api/`) ? origin : '';
  const match = IMAGE_DISPLAY_ROUTE.exec(src.slice(prefix.length));
  if (!match) return src;
  const [, pathname, query, hash] = match;
  const params = new URLSearchParams(query);
  if (params.has('render')) return src;
  if (maxEdge !== undefined) {
    params.set('maxEdge', String(maxEdge));
  } else {
    if (!params.has('maxEdge')) return src;
    params.delete('maxEdge');
  }
  const search = params.toString();
  return `${prefix}${pathname}${search ? `?${search}` : ''}${hash ?? ''}`;
}

/** Server-served images use a capped URL inline. External and frozen share images keep their URL. */
export const imageDisplayUrl = (src: string): string => withImageMaxEdge(src, IMAGE_DISPLAY_EDGE_PX.web);

/** Opening or downloading a server-served image uses its original bytes. */
export const imageOriginalUrl = (src: string): string => withImageMaxEdge(src);

/** A project image decoded for display (`/file/image`); `version` is the preview's hash, so a changed file is fetched again. */
export function projectImageUrl(projectId: string, path: string, version?: string): string {
  return withClientFeatures(`/api/projects/${encodeURIComponent(projectId)}/file/image?path=${encodeURIComponent(path)}${version !== undefined ? `&version=${version}` : ''}`);
}

/** A project file's raw bytes (`/file/raw`); `download` forces the browser to save it, `render` selects a server rendering mode. */
export function projectFileRawUrl(projectId: string, path: string, options: { download?: boolean; render?: string } = {}): string {
  return withClientFeatures(`/api/projects/${encodeURIComponent(projectId)}/file/raw?path=${encodeURIComponent(path)}${options.download ? '&download=1' : ''}${options.render ? `&render=${encodeURIComponent(options.render)}` : ''}`);
}

/** A project folder packaged as an archive download. */
export function projectArchiveUrl(projectId: string, path: string): string {
  return withClientFeatures(`/api/projects/${encodeURIComponent(projectId)}/archive?path=${encodeURIComponent(path)}`);
}

/** A tool result image served by the server that owns the conversation. */
export function sessionImageSnapshotUrl(sessionId: string, snapshot: string): string {
  return withClientFeatures(`/api/sessions/${encodeURIComponent(sessionId)}/media?snapshot=${encodeURIComponent(snapshot)}`);
}

export interface ProjectRecord {
  id: string;
  name: string;
  cwd: string;
  createdAt: string;
  updatedAt: string;
  tags?: string[];
  pinnedAt?: string;
  archivedAt?: string;
  /** Present when this directory is a git worktree cut from another project. */
  worktree?: { originProjectId: string; branch: string };
  /** The workbench's own project, e.g. the one holding every quick chat; never listed as a project. */
  system?: 'quick-chat' | 'task-workspace' | 'assistant';
  /** The 助理's one standing conversation, on its project only (docs/ASSISTANT.md §3). */
  mainSessionId?: string;
  /** The team member that owns this dedicated assistant project (docs/TEAM.md). */
  agentMemberId?: string;
}

/** Shared diagram frame URLs also work over the owning server's authenticated link. */
export function diagramFrameUrl(language: string, revision: string, serverId?: string): string {
  return serverPath(`/api/diagram?${new URLSearchParams({ engine: language, v: revision })}`, serverId);
}

export interface Bootstrap {
  diagrams?: import('@contracts').DiagramAvailability;
  projects: ProjectRecord[];
  sessions: Session[];
  terminals: TerminalInfo[];
  /** Lightweight shell summary of work items; absent from an older server. */
  workItemSummaries?: WorkItemSummary[];
  /** Team members on this server (docs/TEAM.md); absent from an older server or a linked server. */
  teamMembers?: AgentMember[];
  /** Display summaries carried by a linked server that supports `linked-team-v1`. */
  linkedTeamMembers?: LinkedTeamMember[];
  /** Where each list stood when read (`list-delta`); absent from an older server. */
  revisions?: ListRevisions;
  settings: AppSettings;
  /** Absent from a server that predates personal info. */
  owner?: OwnerInfo;
  /** Whether this browser's connection is encrypted and what it may do over it; absent from an older server. */
  access?: ClientAccess;
  csrfToken: string;
  protocol?: { version: number; features: string[] };
  /** This server's id and the servers linked with it (`server-links-v1`); absent from a linked server's answer. */
  serverId?: string;
  servers?: ServerInfo[];
}

/** One conversation search result. `snippet` is a window of the matched text, not the whole message. */
export interface MessageSearchHit {
  sessionId: string;
  projectId: string;
  sessionTitle: string;
  archived: boolean;
  backendId: NativeBackendId;
  messageId: string;
  kind: 'user' | 'assistant' | 'tool';
  at: string;
  snippet: string;
  /** Present for a question: the client turns it into that turn's timeline row key. */
  runId?: string;
}

export interface MessageSearchResult { query: string; hits: MessageSearchHit[]; pending: number }

export interface FileSearchResult {
  entries?: FileEntry[];
  hits?: SearchHit[];
}

export interface TerminalScrollbackOptions {
  startRow?: number;
  rowCount?: number;
  mode?: 'vt' | 'plain';
  screen?: 'primary' | 'alternate';
  unwrap?: boolean;
  trim?: boolean;
}

export interface TerminalScrollbackResult {
  screen: string;
  startRow: number;
  returnedRows: number;
  totalScrollbackRows: number;
  data: string;
}

export interface TerminalSearchResult {
  needle: string;
  totalMatches: number;
  activeScreen: string;
  truncated: boolean;
  matches: Array<{
    startRow: number;
    startCol: number;
    endRow: number;
    endCol: number;
    viewportStartRow?: number | null;
    viewportEndRow?: number | null;
  }>;
}

export type NativeHistoryState = ContractNativeHistoryState;
export type NativeInteraction = ContractNativeInteraction;
export type NativeInteractionResponse = ContractNativeInteractionResponse;
export type NativeInteractionResult = ContractNativeInteractionResult;

/** `favoriteId` is set when the folder is a (host-level) folder favorite. */
export interface BrowseEntry { name: string; kind: 'directory'; hidden: boolean; favoriteId?: string; }
export interface BrowseResult { path: string; parent?: string; home: string; entries: BrowseEntry[]; favoriteId?: string; }
/**
 * Result of asking the server host to show its native folder chooser.
 * `supported: false` means the host has no usable chooser and the caller should fall
 * back to the in-app directory browser; `cancelled: true` means the user dismissed it.
 */
export interface PickDirectoryResult { supported: boolean; cancelled: boolean; path?: string; }

export interface NativeSessionCreateResult { session: Session; run: Run; project?: ProjectRecord; }
export interface ForkSessionResult { session: Session; run?: Run; project?: ProjectRecord; }

let entryFeatures: readonly string[] | undefined;

/** Replays the persisted action exactly, including after a reload or a lost HTTP response. */
export function submitNativeSendRequest(entry: NativeSendOutboxEntry, workbenchConnectionId?: string, streamedStop = false): Promise<Run> {
  const failure = nativeOutboxFailure(entry);
  if (failure) return Promise.reject(new Error(failure.error));
  if (isSteerEntry(entry)) {
    const input = nativeSteerInput(entry);
    return entry.sourceRunId ? api.steerQueuedNativeRun(entry.sessionId, entry.sourceRunId, { commandId: input.commandId, target: input.target }) : api.nativeSteer(entry.sessionId, input);
  }
  return entry.mode === 'interrupt' ? api.nativeInterruptAndSend(entry.sessionId, entry.body, streamedStop) : api.nativeSend(entry.sessionId, entry.body, workbenchConnectionId);
}

type OutputScope = { lane?: SyncLane; turn?: string };
function outputQuery(scope?: OutputScope, path?: string) {
  const params = new URLSearchParams();
  if (path) params.set('path', path);
  if (scope?.lane) params.set('lane', scope.lane);
  if (scope?.turn) params.set('turn', scope.turn);
  return params.size ? '?' + params.toString() : '';
}

export interface MergeOptions { delivery?: GitDeliveryMerge; strategy?: 'merge' | 'squash'; message?: string; commitPending?: string; removeWorktree?: boolean; cleanup?: 'keep' | 'archive' | 'remove' }
export interface LaunchIds { clientSessionId: string; commandId: string }
/** What a new automation is made of; the server fills the rest (delivery `new`, catch-up `latest`, enabled). */
export type AutomationInput = {
  workflow?: Automation['workflow'] | null;
  name: string; prompt: string; target?: LaunchTarget; projectId?: string | null; isolate?: boolean;
  triggers?: AutomationTrigger[]; delivery?: Automation['delivery']; catchUp?: Automation['catchUp']; enabled?: boolean;
  /** A follow-up of one conversation instead of a standalone task. */
  followUp?: { sessionId: string };
  /** A follow-up's id, chosen by the client so a retried request finds the first one. */
  id?: string;
} & Pick<NativeMessageInput, 'attachments' | 'context' | 'references'>;

export interface AuthStatus { authenticated: boolean; tokenRequired: boolean; csrfToken?: string; }
export type AuthLogin = { code: string; name?: string } | { token: string } | { webLogin: string };

const OCR_NEGATIVE_TTL_MS = 60_000;
const ocrServers = boundedCache<string, { promise: Promise<ImageOcrCapabilities>; expiresAt?: number }>({ limit: IMAGE_OCR_BUDGET.cacheEntries });
registerBounded('image-ocr-capabilities', ocrServers, IMAGE_OCR_BUDGET.cacheEntries);

/** A missing endpoint is an older server. Retry transport failures immediately and negative probes after a short TTL. */
export function ocrCapabilities(serverId?: string): Promise<ImageOcrCapabilities> {
  const key = serverId ?? '';
  const known = ocrServers.get(key);
  if (known && (known.expiresAt === undefined || Date.now() < known.expiresAt)) return known.promise;
  const entry: { promise: Promise<ImageOcrCapabilities>; expiresAt?: number } = {
    promise: request<ImageOcrCapabilities>(serverPath('/api/ocr/capabilities', serverId))
      .then((result) => {
        if (!result.available) entry.expiresAt = Date.now() + OCR_NEGATIVE_TTL_MS;
        return result;
      })
      .catch((error: unknown) => {
        if (error instanceof HttpError && (error.status === 404 || error.code === 'LINK_FORBIDDEN')) {
          entry.expiresAt = Date.now() + OCR_NEGATIVE_TTL_MS;
          return { available: false } as const;
        }
        if (ocrServers.get(key) === entry) ocrServers.delete(key);
        throw error;
      }),
  };
  ocrServers.set(key, entry);
  return entry.promise;
}

export const api = {
  projectImageOcr: (id: string, body: ImageOcrFileInput, signal: AbortSignal, serverId?: string) =>
    request<ImageOcrResult>(serverPath(`/api/projects/${encodeURIComponent(id)}/file/ocr`, serverId), { ...json('POST', body), signal }),
  sessionImageOcr: (id: string, body: ImageOcrMediaInput, signal: AbortSignal, serverId?: string) =>
    request<ImageOcrResult>(serverPath(`/api/sessions/${encodeURIComponent(id)}/media/ocr`, serverId), { ...json('POST', body), signal }),
  attachmentOcr: (id: string, signal: AbortSignal, serverId?: string) =>
    request<ImageOcrResult>(serverPath(`/api/attachments/${encodeURIComponent(id)}/ocr`, serverId), { method: 'POST', signal }),
  draftImageOcr: (body: ImageOcrDraftInput, signal: AbortSignal) =>
    request<ImageOcrResult>('/api/ocr/image', { ...json('POST', body), signal }),
  contextSnapshot: async (sessionId: string, hash: string, signal?: AbortSignal): Promise<{ version: number; messages: Array<{ role: string; text: string; at?: string; id?: string }> }> => {
    const response = await requestResponse(`/api/sessions/${encodeURIComponent(sessionId)}/blobs/${encodeURIComponent(hash)}`, { signal });
    return response.json();
  },
  health: () => request<{ ok: boolean; version: string; build?: BuildInfo; managedBy?: 'cli' | 'launchd' | 'app'; instanceId?: string }>('/health'),
  uploadClientLog: (name: string, content: string) => request<{ path: string; bytes: number }>('/api/client-logs', json('POST', { name, content })),
  /** `keepalive` lets the batch leave while the page is being hidden or closed; the browser caps such a body at 64 KB. */
  uploadJankReport: (report: unknown, keepalive = false) => request<void>('/api/client-jank', { ...json('POST', report), keepalive }),
  /** The tab's own performance figures for the service monitor; best effort and entry-server local. */
  uploadClientMetrics: (body: ClientMetricsReport, keepalive = false) => request<void>('/api/system/client-metrics', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), keepalive }),
  checkForUpdates: () => request<UpdateCheck>('/api/update'),
  /** The server's last check, without waiting for the network; `null` before any check. */
  updateStatus: () => request<UpdateCheck | null>('/api/update/status'),
  releaseNotes: (language: string) => request<ReleaseNotes>(`/api/update/notes?language=${encodeURIComponent(language)}`),
  authStatus: async () => {
    const status = await request<AuthStatus>('/api/auth/status', { signal: timeout() });
    setCsrfToken(status.csrfToken);
    return status;
  },
  login: async (credential: string | AuthLogin) => {
    const result = await request<AuthStatus & { csrfToken: string }>('/api/auth/login', json('POST', typeof credential==='string'?{token:credential}:credential));
    setCsrfToken(result.csrfToken);
    return result;
  },
  /** A one-use code for pairing another device with this server; `qr` is server-made SVG and `localOnly` means no other device can reach it. */
  pairingCode: () => request<{ code: string; expiresAt: number; qr: string; baseUrl: string; localOnly: boolean }>('/api/pairing/code', json('POST', {})),
  logout: () => { entryFeatures = undefined; return request<void>('/api/auth/logout', json('POST')); },
  bootstrap: async () => {
    const linked = currentServer();
    // Longer than a poll: it carries every list in full.
    const data = await request<Bootstrap>('/api/bootstrap', { signal: timeout(30_000) });
    // A linked server's answer carries no sign-in of this browser's, and its features are its own.
    if (linked) return data;
    setCsrfToken(data.csrfToken);
    entryFeatures = data.protocol?.features ?? [];
    return data;
  },
  projects: () => request<ProjectRecord[]>('/api/projects', { signal: timeout() }),
  taskWorkspaceLocation: () => request<{ path: string; source: 'custom' | 'default'; available: boolean; error?: string }>('/api/task-workspaces/location'),
  promoteProject: (id: string, name: string) => request<ProjectRecord>(`/api/projects/${encodeURIComponent(id)}/promote`, json('POST', { name })),
  createProject: (body: { cwd: string; name?: string }) => request<ProjectRecord>('/api/projects', json('POST', body)),
  updateProject: (id: string, body: { name?: string; tags?: string[]; archived?: boolean; pinned?: boolean }) => request<ProjectRecord>(`/api/projects/${encodeURIComponent(id)}`, json('PATCH', body)),
  deleteProject: (id: string) => request<void>(`/api/projects/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  browse: (path?: string) => request<BrowseResult>('/api/browse', json('POST', path ? { path } : {})),
  /** Ask the server host to open its native folder chooser (Finder/Explorer equivalent). */
  pickDirectory: (body?: { prompt?: string; defaultPath?: string }) => request<PickDirectoryResult>('/api/pick-directory', json('POST', body ?? {})),
  /** Host-level favorites without `projectId`, else that project's files-panel favorites; in their order. */
  folderFavorites: (projectId?: string) => request<FolderFavoritesResponse>(`/api/folder-favorites${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`),
  /** Idempotent: favoriting a folder twice answers with the existing favorite. */
  createFolderFavorite: (body: { path: string; label?: string; projectId?: string }) => request<FolderFavorite>('/api/folder-favorites', json('POST', body)),
  updateFolderFavorite: (id: string, body: { label?: string | null; used?: true }) => request<FolderFavorite>(`/api/folder-favorites/${encodeURIComponent(id)}`, json('PATCH', body)),
  reorderFolderFavorites: (ids: string[], projectId?: string) => request<FolderFavoritesResponse>('/api/folder-favorites/order', json('PUT', { ids, ...(projectId ? { projectId } : {}) })),
  deleteFolderFavorite: (id: string) => request<{ ok: true }>(`/api/folder-favorites/${encodeURIComponent(id)}`, json('DELETE')),
  createSession: (body: { clientSessionId?: string; agentMemberId?: string | null; toolGroups?: string[]; extensionsOff?: string[]; projectId: string; kind: 'native'; backendId?: NativeBackendId; backendProfileId?: string; nativeSessionId?: string; title?: string; model?: string; mode?: string; approval?: string; resumePicker?: boolean }) => request<Session>(serverPath('/api/sessions', currentServer() ?? serverOfObject(body.projectId)), json('POST', body)),
  sessionDeletion: (id: string) => request<SessionDeletionPreview>(`/api/sessions/${encodeURIComponent(id)}/deletion`),
  deleteSession: (id: string, sessionIds: string[]) => request<SessionDeletionReceipt>(`/api/sessions/${encodeURIComponent(id)}`, json('DELETE', { sessionIds })),
  updateSession: (id: string, body: { readingTurn?: string; title?: string; tags?: string[]; archived?: boolean; pinned?: boolean; listed?: boolean; toolGroups?: ToolGroupId[]; extensionsOff?: string[] }) => request<Session>(`/api/sessions/${encodeURIComponent(id)}`, json('PATCH', body)),
  /** The conversation was on screen up to `activityAt`; the server keeps the latest such time for every device. */
  markSessionSeen: (id: string, activityAt: string) => request<Session>(`/api/sessions/${encodeURIComponent(id)}/seen`, json('POST', { activityAt })),
  markAllSessionsSeen: () => request<{ sessionIds: string[] }>('/api/sessions/seen', json('POST', { all: true })),
  markSessionsSeen: async (sessionIds: readonly string[]) => {
    const path = serverPath('/api/sessions/seen');
    const batchSize = 5000; // The endpoint's limit for explicit ids.
    for (let offset = 0; offset < sessionIds.length; offset += batchSize) {
      await request(path, json('POST', { sessionIds: sessionIds.slice(offset, offset + batchSize) }));
    }
  },
  setPinOrder: async (sessionIds: string[]) => (await request<{ sessions: Session[] }>('/api/sessions/pin-order', json('PUT', { sessionIds }))).sessions,
  /** Provider conversations on the server's machine (docs/TERMINAL-SESSIONS.md). */
  externalSessions: (params: { scope: 'project' | 'directory' | 'all'; projectId?: string; cwd?: string; backendId?: string; q?: string; cursor?: string; limit?: number; nonInteractive?: boolean; refresh?: boolean }, signal?: AbortSignal) => request<ExternalSessionPage>(`/api/external-sessions${queryString(params)}`, { signal }),
  externalSessionDirectories: (params: { backendId?: string; nonInteractive?: boolean; refresh?: boolean } = {}, signal?: AbortSignal) => request<{ directories: ExternalSessionDirectory[]; backends?: NativeBackendId[] }>(`/api/external-sessions/directories${queryString(params)}`, { signal }),
  importExternalSession: (body: { backendId: NativeBackendId; backendProfileId?: string; nativeSessionId: string }) => request<{ session: Session; created: boolean }>('/api/external-sessions/import', json('POST', body)),
  /** Takes the conversation back from a terminal; `force` first stops the CLI still running there. */
  releaseTerminalHold: async (sessionId: string, force = false, releaseToken?: string) => (await request<{ session: Session }>(`/api/sessions/${encodeURIComponent(sessionId)}/terminal-hold${queryString({ force: force ? '1' : undefined, releaseToken })}`, json('DELETE'))).session,
  sessions: () => request<Session[]>('/api/sessions'),
  sessionsIfChanged: (etag?: string, signal?: AbortSignal) => requestList<Session[]>('/api/sessions', etag, timeout(undefined, signal)),
  /** Only the sessions changed after [since] (docs/LIST-SYNC.md); [etag] still turns an unchanged list into a 304. */
  sessionsSince: (since: number, etag?: string, signal?: AbortSignal) => requestList<SessionListDelta>(`/api/sessions?since=${since}`, etag, timeout(undefined, signal)),
  startSession: <T = unknown>(id: string) => request<T>(`/api/sessions/${encodeURIComponent(id)}/start`, json('POST')),
  restartSession: <T = unknown>(id: string, restartFingerprint: string, restartAddress: string) => request<T>(`/api/sessions/${encodeURIComponent(id)}/start`, json('POST', { restartFingerprint, restartAddress })),
  steerQueuedNativeRun: (id: string, sourceRunId: string, body: { commandId: string; target: NativeTurnTarget }) => request<Run>(`/api/sessions/${encodeURIComponent(id)}/native/runs/${encodeURIComponent(sourceRunId)}/steer`, json('POST', body)),
  /** Asks the CLI to stop a background task. The activity's own later states say whether it did. */
  /** The command that continues the conversation in a terminal (docs/TERMINAL-SESSIONS.md). */
  resumeCommand: (id: string) => request<{ nativeSessionId: string; command: string; credentialsOmitted: boolean }>(`/api/sessions/${encodeURIComponent(id)}/resume-command`),
  /** Stops the conversation's CLI so a terminal can take over. */
  releaseSessionCli: (id: string) => request<{ session: Session }>(`/api/sessions/${encodeURIComponent(id)}/release-cli`, json('POST')),
  stopNativeActivity: (id: string, activityId: string) => request<unknown>(`/api/sessions/${encodeURIComponent(id)}/native/activities/${encodeURIComponent(activityId)}/stop`, json('POST')),
  /** The full text behind an activity's preview, fetched only when the reader asks for it. */
  sessionBlob: async (id: string, blobRef: string, signal?: AbortSignal): Promise<string> => {
    const body = await request<unknown>(`/api/sessions/${encodeURIComponent(id)}/blobs/${encodeURIComponent(blobRef)}`, { signal });
    return typeof body === 'string' ? body : JSON.stringify(body, null, 2);
  },
  ...createNativeSendApi('/api/sessions', requireReferenceProtocol),
  sendQueuedNativeRunNow: (id: string, runId: string, stop: NativeStopRequest, streamed = false) => request<Run>(`/api/sessions/${encodeURIComponent(id)}/native/runs/${encodeURIComponent(runId)}/send-now${streamed ? '?delivery=stream' : ''}`, json('POST', { stop })),
  nativePrewarm: (body: { projectId: string; backendId?: NativeBackendId; backendProfileId?: string; model?: string; mode?: string; approval?: string; claimId?: string }) => request<{ state: string; reason?: string; claimId?: string }>(serverPath('/api/native/prewarm', serverOfObject(body.projectId)), json('POST', body)).then((answer) => { if (answer.claimId) locate([answer.claimId], serverOfObject(body.projectId)); return answer; }),
  // `keepalive` lets it leave with a closing page.
  nativePrewarmRelease: (body: { backendId?: NativeBackendId; claimId: string }) => request<void>(serverPath('/api/native/prewarm/release', serverOfObject(body.claimId)), { ...json('POST', body), keepalive: true }),
  cancelNativeRun: (id: string, runId: string, requestId?: string) => request<Run>(`/api/sessions/${encodeURIComponent(id)}/native/runs/${encodeURIComponent(runId)}/cancel${requestId ? '?delivery=stream' : ''}`, json('POST', requestId ? { requestId } : undefined)),
  checkNativeRun: (id: string, runId: string) => request<NativeRunRecovery>(`/api/sessions/${encodeURIComponent(id)}/native/runs/${encodeURIComponent(runId)}/check`, json('POST')),
  resolveNativeRun: (id: string, runId: string, queuedRunIds: string[]) => request<Run>(`/api/sessions/${encodeURIComponent(id)}/native/runs/${encodeURIComponent(runId)}/resolve`, json('POST', { outcome: 'continue', queuedRunIds })),
  endNativeRuntimeForRelease: (id: string, runId: string, token: string) => request<Run>(`/api/sessions/${encodeURIComponent(id)}/native/runs/${encodeURIComponent(runId)}/resolve`, json('POST', { outcome: 'end-runtime', token })),
  /** Conversation search: questions from the stored runs, answers from the server's message index. */
  searchMessages: (q: string, signal?: AbortSignal, sessionId?: string) => {
    const params = new URLSearchParams({ q });
    if (sessionId) params.set('sessionId', sessionId);
    return request<MessageSearchResult>(`/api/search/messages?${params.toString()}`, { signal });
  },
  nativeInteraction: (id: string, response: NativeInteractionResponse) => request<NativeInteractionResult>(`/api/sessions/${encodeURIComponent(id)}/native/interaction`, json('POST', response)),
  /** Pushes the auto-deny back; the stream then delivers the interaction with its new `expiresAt`. */
  extendNativeInteraction: (id: string, interactionId: string) => request<NativeInteraction>(`/api/sessions/${encodeURIComponent(id)}/native/interaction/extend`, json('POST', { interactionId })),
  nativeCurrentInteraction: (id: string) => request<NativeInteraction | null>(`/api/sessions/${encodeURIComponent(id)}/native/interaction`),
  nativeKeys: (id: string, keys: string[]) => request<{ ok: true }>(`/api/sessions/${encodeURIComponent(id)}/native/keys`, json('POST', { keys })),
  /** Restarts the CLI with another approval mode (`--force` / `--auto-review`), resuming the chat. */
  nativeSetApproval: (id: string, approval: string) => request<Session>(`/api/sessions/${encodeURIComponent(id)}/native/approval`, json('POST', { approval })),
  nativeRuntimeAction: (id: string, body: NativeRuntimeActionRequest) => request<{ ok: true; session?: Session }>(`/api/sessions/${encodeURIComponent(id)}/native/runtime-control`, json('POST', body)),
  nativeSetMode: (id: string, mode: string) => request<Session>(`/api/sessions/${encodeURIComponent(id)}/native/mode`, json('POST', { mode })),
  /** The CLI's own model list (from `--list-models`), so the picker needs no terminal interaction. */
  nativeModels: (id: string) => request<Array<{ value: string; name: string }>>(`/api/sessions/${encodeURIComponent(id)}/native/models`),
  /** Switches the CLI's model by restarting the terminal with `--model`, resuming the same chat. */
  nativeSetModel: (id: string, model: string) => request<Session>(`/api/sessions/${encodeURIComponent(id)}/native/model`, json('POST', { model })),
  /** Continues the conversation on another provider that shares its native session (`continuations`), with one of its models. */
  nativeSwitchProfile: (id: string, backendProfileId: string, model: string) => request<Session>(`/api/sessions/${encodeURIComponent(id)}/native/configure`, json('POST', { backendProfileId, model })),
  cancelSession: (id: string, body?: NativeStopRequest | NativeRunStopRequest, streamed = false) => request<{ interrupted?: boolean; accepted?: boolean; run?: Run }>(`/api/sessions/${encodeURIComponent(id)}/cancel${streamed ? '?delivery=stream' : ''}`, json('POST', body)),
  deleteRun: (id: string, runId: string) => request<void>(`/api/sessions/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}`, { method: 'DELETE' }),
  events: (id: string, after = 0) => request<WorkbenchEvent[]>(`/api/sessions/${encodeURIComponent(id)}/events?after=${after}`),
  runs: (id: string, commandId?: string) => request<Run[]>(`/api/sessions/${encodeURIComponent(id)}/runs${commandId ? `?commandId=${encodeURIComponent(commandId)}` : ''}`),
  exportSession: (id: string) => request<unknown>(`/api/sessions/${encodeURIComponent(id)}/export`),
  createTerminal: (body: { projectId: string; sessionId?: string; kind?: 'shell' | 'login'; title?: string; args?: string[]; profileId?: string; cwd?: string }) => request<TerminalInfo>(serverPath('/api/terminals', serverOfObject(body.projectId)), json('POST', body)),
  terminals: () => request<TerminalInfo[]>('/api/terminals'),
  terminalsIfChanged: (etag?: string, signal?: AbortSignal) => requestList<TerminalInfo[]>('/api/terminals', etag, timeout(undefined, signal)),
  getTerminal: (id: string) => request<TerminalInfo>(`/api/terminals/${encodeURIComponent(id)}`),
  patchTerminal: (id: string, input: TerminalPatchInput) => request<TerminalInfo>(`/api/terminals/${encodeURIComponent(id)}`, json('PATCH', input)),
  searchTerminal: (id: string, q: string, maxMatches?: number, signal?: AbortSignal) =>
    request<TerminalSearchResult>(`/api/terminals/${encodeURIComponent(id)}/search${queryString({ q, maxMatches })}`, { signal }),
  readTerminalScrollback: (id: string, options: TerminalScrollbackOptions = {}, signal?: AbortSignal) =>
    request<TerminalScrollbackResult>(`/api/terminals/${encodeURIComponent(id)}/scrollback${queryString({
      ...options, unwrap: options.unwrap?.toString(), trim: options.trim?.toString(),
    })}`, { signal }),
  listTerminalCommands: (id: string, limit?: number) =>
    request<{ blocks: TerminalCommandBlock[] }>(`/api/terminals/${encodeURIComponent(id)}/commands${queryString({ limit })}`),
  getTerminalProcesses: (id: string, signal: AbortSignal = timeout()) =>
    request<TerminalProcessSummary>(`/api/terminals/${encodeURIComponent(id)}/processes`, { signal }),
  signalTerminal: (id: string, input: { signal: TerminalSignalName; target: TerminalSignalTarget }) =>
    request<{ signaled: number; failed: number; targetPids: number[] }>(`/api/terminals/${encodeURIComponent(id)}/signal`, json('POST', input)),
  getTerminalRecording: (id: string, signal?: AbortSignal) =>
    request<TerminalRecordingStatus>(`/api/terminals/${encodeURIComponent(id)}/recording`, { signal }),
  startTerminalRecording: (id: string) =>
    request<TerminalRecordingStatus>(`/api/terminals/${encodeURIComponent(id)}/recording`, json('POST')),
  stopTerminalRecording: (id: string) =>
    request<TerminalRecordingStatus>(`/api/terminals/${encodeURIComponent(id)}/recording`, json('DELETE')),
  terminalRecordingDownloadUrl: (id: string) => serverPath(`/api/terminals/${encodeURIComponent(id)}/recording/download`),
  saveTerminalSnapshot: (id: string) =>
    request<TerminalSnapshotInfo>(`/api/terminals/${encodeURIComponent(id)}/snapshot`, json('POST')),
  getTerminalSnapshot: (id: string) =>
    request<TerminalSnapshotInfo>(`/api/terminals/${encodeURIComponent(id)}/snapshot`),
  terminalGridDiagnostics: (id: string) => request<TerminalGridDiagnostics>(`/api/terminals/${encodeURIComponent(id)}/diagnostics`, { cache: 'no-store', signal: timeout() }),
  claimTerminal: (id: string, body: { clientId: string; takeover?: boolean }) => request<TerminalInfo>(`/api/terminals/${encodeURIComponent(id)}/claim`, json('POST', body)),
  pasteTerminalAttachments: (id: string, body: TerminalAttachmentPaste) => request<TerminalPasteResult>(`/api/terminals/${encodeURIComponent(id)}/paste-attachments`, json('POST', body)),
  setTerminalAppearance: (id: string, body: TerminalAppearance) => request<TerminalInfo>(`/api/terminals/${encodeURIComponent(id)}/appearance`, json('POST', body)),
  interruptTerminal: (id: string) => request<void>(`/api/terminals/${encodeURIComponent(id)}/interrupt`, json('POST')),
  deleteTerminal: (id: string) => request<void>(`/api/terminals/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  files: (projectId: string, path = '', limit?: number, offset?: number, signal?: AbortSignal) => {
    const params = new URLSearchParams({ path });
    if (limit !== undefined) params.set('limit', String(limit));
    if (offset !== undefined) params.set('offset', String(offset));
    return request<FileEntry[]>(`/api/projects/${encodeURIComponent(projectId)}/files?${params.toString()}`, signal ? { signal } : {});
  },
  find: (projectId: string, query: string, signal?: AbortSignal) => request<FileSearchResult | FileEntry[]>(`/api/projects/${encodeURIComponent(projectId)}/find?q=${encodeURIComponent(query)}`, signal ? { signal } : {}),
  search: (projectId: string, query: string, signal?: AbortSignal) => request<SearchHit[]>(`/api/projects/${encodeURIComponent(projectId)}/search?q=${encodeURIComponent(query)}`, signal ? { signal } : {}),
  definition: (projectId: string, at: { path: string; line: number; column: number; word: string }, signal?: AbortSignal) => request<CodeDefinitions>(`/api/projects/${encodeURIComponent(projectId)}/code/definition?${new URLSearchParams({ path: at.path, line: String(at.line), column: String(at.column), word: at.word }).toString()}`, signal ? { signal } : {}),
  references: (projectId: string, at: { path: string; word: string; scope: 'module' | 'project' }, signal?: AbortSignal) => request<CodeReferences>(`/api/projects/${encodeURIComponent(projectId)}/code/references?${new URLSearchParams(at).toString()}`, signal ? { signal } : {}),
  preview: (projectId: string, path: string) => request<FilePreview>(`/api/projects/${encodeURIComponent(projectId)}/file?path=${encodeURIComponent(path)}`),
  saveFile: (projectId: string, path: string, content: string, expectedHash: string) => request<FileVersion>(`/api/projects/${encodeURIComponent(projectId)}/file`, { method: 'PUT', body: JSON.stringify({ path, content, expectedHash }) }),
  createFile: (projectId: string, path: string, kind: 'file' | 'directory') => request<FileVersion>(`/api/projects/${encodeURIComponent(projectId)}/file/create`, { method: 'POST', body: JSON.stringify({ path, kind }) }),
  moveFile: (projectId: string, from: string, to: string) => request<{ path: string }>(`/api/projects/${encodeURIComponent(projectId)}/file/move`, { method: 'POST', body: JSON.stringify({ from, to }) }),
  deleteFile: (projectId: string, path: string, permanent = false) => request<FileDeletion>(`/api/projects/${encodeURIComponent(projectId)}/file/delete`, { method: 'POST', body: JSON.stringify({ path, permanent }) }),
  restoreFile: (projectId: string, restoreId: string) => request<{ path: string }>(`/api/projects/${encodeURIComponent(projectId)}/file/restore`, { method: 'POST', body: JSON.stringify({ restoreId }) }),
  archiveInfo: (projectId: string, path: string) => request<{ name: string; files: number; bytes: number }>(`/api/projects/${encodeURIComponent(projectId)}/archive?path=${encodeURIComponent(path)}&check=1`),
  openInEditor: (projectId: string, path: string, line?: number) => request<void>(`/api/projects/${encodeURIComponent(projectId)}/open`, json('POST', { path, ...(line === undefined ? {} : { line }) })),
  revealInFinder: (projectId: string, path: string) => request<{ opened: true }>(`/api/projects/${encodeURIComponent(projectId)}/reveal`, json('POST', { path })),
  finderSupport: (projectId: string) => request<{ supported: boolean }>(`/api/projects/${encodeURIComponent(projectId)}/reveal`),
  upload: (projectId: string, body: Upload, signal?: AbortSignal) => {
    // Capture apiFor's synchronous scope before awaiting the first request, including for cleanup.
    const server = currentServer() ?? serverOfObject(projectId);
    const path = serverPath(projectId ? `/api/projects/${encodeURIComponent(projectId)}/attachments` : '/api/attachments', server);
    const result = 'file' in body ? uploadChunks(path, body, signal) : request<Attachment>(path, { ...json('POST', body), signal });
    return result.then((attachment) => { locate([attachment.id], server); return attachment; });
  },
  attachmentMetadata: (id: string, ownerId?: string, signal?: AbortSignal) => located(id, ownerId, request<Attachment>(`${attachmentPath(id, ownerId)}/metadata`, { signal })),
  attachment: (id: string, ownerId?: string) => located(id, ownerId, request<Attachment>(attachmentPath(id, ownerId))),
  /** `fresh` reads again even when the server is following the project and knows of no change. */
  gitStatus: (projectId: string, fresh = false) => request<GitStatus>(`/api/projects/${encodeURIComponent(projectId)}/git/status${fresh ? '?fresh=true' : ''}`),
  /** `base` compares the working tree with `checkpoint:<id>` or a commit instead of what is staged. */
  gitDiff: (projectId: string, path: string, options: { staged?: boolean; base?: string; commit?: string; from?: string } = {}) => request<GitDiff>(`/api/projects/${encodeURIComponent(projectId)}/git/diff?path=${encodeURIComponent(path)}${options.staged === undefined ? '' : `&staged=${options.staged}`}${options.base ? `&base=${encodeURIComponent(options.base)}` : ''}${options.commit ? `&commit=${encodeURIComponent(options.commit)}` : ''}${options.from ? `&from=${encodeURIComponent(options.from)}` : ''}`),
  sessionOutputs: (sessionId: string, scope?: OutputScope, signal?: AbortSignal) => request<SessionOutputsSummary & { scope?: OutputScope }>(`/api/v3/sessions/${encodeURIComponent(sessionId)}/outputs${outputQuery(scope)}`, { signal }),
  sessionOutputDiff: (sessionId: string, path: string, signal?: AbortSignal, scope?: OutputScope) => request<SessionOutputDiff>(`/api/v3/sessions/${encodeURIComponent(sessionId)}/outputs/diff${outputQuery(scope, path)}`, { signal }),
  /** A page of history, newest first; `all` walks every branch and tag. */
  gitLog: (projectId: string, options: { all?: boolean; skip?: number } = {}) => request<GitLog>(`/api/projects/${encodeURIComponent(projectId)}/git/log?all=${options.all === true}&skip=${options.skip ?? 0}`),
  gitCommit: (projectId: string, hash: string) => request<GitCommitDetail>(`/api/projects/${encodeURIComponent(projectId)}/git/commits/${encodeURIComponent(hash)}`),
  gitRefs: (projectId: string) => request<GitRefs>(`/api/projects/${encodeURIComponent(projectId)}/git/refs`),
  gitFetch: (projectId: string) => request<GitRefs>(`/api/projects/${encodeURIComponent(projectId)}/git/fetch`, json('POST')),
  /** Fast-forward only; a branch that has diverged is refused with `GIT_PULL_DIVERGED`. */
  gitPull: (projectId: string) => request<{ branch: BranchInfo; status: GitStatus }>(`/api/projects/${encodeURIComponent(projectId)}/git/pull`, json('POST')),
  /** `remote` (as in `origin/topic`) checks out a local branch tracking it; `create` cuts a new one from `base` or the current commit. */
  gitSwitch: (projectId: string, body: { branch?: string; create?: boolean; base?: string; remote?: string }) => request<GitRefs>(`/api/projects/${encodeURIComponent(projectId)}/git/switch`, json('POST', body)),
  /** What the branch changed since it left the main line. */
  gitCompare: (projectId: string) => request<WorktreeComparison>(`/api/projects/${encodeURIComponent(projectId)}/git/compare`),
  /** `permanent` accepts that a file too large to save first cannot be brought back. */
  gitDiscard: (projectId: string, paths: string[], permanent = false) => request<GitDiscardResult>(`/api/projects/${encodeURIComponent(projectId)}/git/discard`, json('POST', { paths, ...(permanent ? { permanent } : {}) })),
  gitLines: (projectId: string, body: { path: string; action: 'stage' | 'unstage' | 'discard'; changes: GitLineChange[]; version: string; base?: string }) => request<GitDiscardResult>(`/api/projects/${encodeURIComponent(projectId)}/git/lines`, json('POST', body)),
  stage: (projectId: string, paths: string[]) => request<void>(`/api/projects/${encodeURIComponent(projectId)}/git/stage`, json('POST', { paths })),
  unstage: (projectId: string, paths: string[]) => request<void>(`/api/projects/${encodeURIComponent(projectId)}/git/unstage`, json('POST', { paths })),
  commit: (projectId: string, message: string) => request<unknown>(`/api/projects/${encodeURIComponent(projectId)}/git/commit`, json('POST', { message })),
  checkpoints: (projectId: string) => request<Checkpoint[]>(`/api/projects/${encodeURIComponent(projectId)}/checkpoints`),
  createCheckpoint: (projectId: string, body: { sessionId?: string; title?: string }) => request<Checkpoint>(`/api/projects/${encodeURIComponent(projectId)}/checkpoints`, json('POST', body)),
  checkpointChanges: (projectId: string, checkpointId: string) => request<CheckpointChange[]>(`/api/projects/${encodeURIComponent(projectId)}/checkpoints/${encodeURIComponent(checkpointId)}/changes`),
  restoreCheckpoint: (projectId: string, checkpointId: string, expectedChanges: CheckpointChange[]) => request<unknown>(`/api/projects/${encodeURIComponent(projectId)}/checkpoints/${encodeURIComponent(checkpointId)}/restore`, json('POST', { expectedChanges })),
  gitBranch: (projectId: string) => request<BranchInfo>(`/api/projects/${encodeURIComponent(projectId)}/git/branch`),
  gitPush: (projectId: string, remote?: string) => request<PushResult>(`/api/projects/${encodeURIComponent(projectId)}/git/push`, json('POST', remote ? { remote } : {})),
  pullRequest: (projectId: string) => request<PullRequestStatus>(`/api/projects/${encodeURIComponent(projectId)}/git/pull-request`),
  createPullRequest: (projectId: string, body: { title?: string; body?: string; base?: string; draft?: boolean; remote?: string }) => request<PullRequestStatus>(`/api/projects/${encodeURIComponent(projectId)}/git/pull-request`, json('POST', body)),
  /** Merges a worktree project's branch back into the project it was cut from. */
  mergeWorktree: (projectId: string, body: MergeOptions) => request<MergeResult>(`/api/projects/${encodeURIComponent(projectId)}/worktree/merge`, json('POST', body)),
  sendReview: (sessionId: string, body: { commandId: string; comments: ReviewComment[]; note?: string }) => request<Run>(`/api/sessions/${encodeURIComponent(sessionId)}/review`, json('POST', body)),
  /** The checkpoints taken before each turn of this conversation, newest first. */
  sessionCheckpoints: (sessionId: string) => request<Checkpoint[]>(`/api/sessions/${encodeURIComponent(sessionId)}/checkpoints`),
  forkSession: (sessionId: string, body: LaunchIds & { runId?: string; target?: LaunchTarget; isolate?: boolean; note?: string }) => request<ForkSessionResult>(`/api/sessions/${encodeURIComponent(sessionId)}/fork`, json('POST', body)),
  /** The Agent calls a conversation made (docs/AGENT-CALLS.md). */
  agentCalls: (sessionId: string, etag?: string, signal?: AbortSignal) =>
    requestList<{ calls: AgentCall[] }>(`/api/sessions/${encodeURIComponent(sessionId)}/calls`, etag, signal),
  discussions: async (sessionId: string, signal?: AbortSignal) => (await request<Session[]>(`/api/sessions/${encodeURIComponent(sessionId)}/discussions`, { signal })).map(withShownTitle),
  discussionModels: (sessionId: string, signal?: AbortSignal) => request<{ model: string; models: import('@contracts').ModelInfo[]; providerName: string }>(`/api/sessions/${encodeURIComponent(sessionId)}/discussions/models`, { signal }),
  createDiscussion: (sessionId: string, body: DiscussionCreateRequest) => request<NativeSessionCreateResult>(`/api/sessions/${encodeURIComponent(sessionId)}/discussions`, json('POST', body)),
  handoffSession: (sessionId: string, body: LaunchIds & { target: LaunchTarget; note?: string; text?: string }) => request<NativeSessionCreateResult>(`/api/sessions/${encodeURIComponent(sessionId)}/handoff`, json('POST', body)),
  handoffDraft: (sessionId: string, body: { target: LaunchTarget; goal?: string }, signal?: AbortSignal) => request<HandoffDraft>(`/api/sessions/${encodeURIComponent(sessionId)}/handoff/draft`, { ...json('POST', body), signal }),
  attemptGroups: (projectId: string) => request<AttemptGroup[]>(`/api/projects/${encodeURIComponent(projectId)}/attempts`),
  createAttempts: (projectId: string, body: { prompt: string; targets: LaunchTarget[]; base?: string; requestId?: string; attachments?: Attachment[]; context?: PromptContextReference[] }) => request<{ group: AttemptGroup; warnings: string[] }>(`/api/projects/${encodeURIComponent(projectId)}/attempts`, json('POST', body)),
  compareAttempts: (groupId: string) => request<{ group: AttemptGroup; attempts: AttemptComparison[] }>(`/api/attempts/${encodeURIComponent(groupId)}`),
  adoptAttempt: (groupId: string, body: MergeOptions & { sessionId: string }) => request<{ group: AttemptGroup; merge: MergeResult; warnings: string[] }>(`/api/attempts/${encodeURIComponent(groupId)}/adopt`, json('POST', body)),
  addAttempt: (groupId: string, target: LaunchTarget) => request<{ group: AttemptGroup }>(`/api/attempts/${encodeURIComponent(groupId)}/attempts`, json('POST', { target })),
  discardAttempt: (groupId: string, sessionId: string, removeWorktree = false) => request<{ group: AttemptGroup; warnings: string[] }>(`/api/attempts/${encodeURIComponent(groupId)}/discard`, json('POST', { sessionId, removeWorktree })),
  workflowLibrary: (signal: AbortSignal) => request<{ definitions: WorkflowDefinition[]; runs: WorkflowRun[]; drafts: { projectId: string; sessionId: string; plan: WorkflowPlan; input: string; createdAt: string }[] }>('/api/workflows', { signal }),
  validateWorkflow: (projectId: string, plan: WorkflowPlan, signal?: AbortSignal) =>
    request<WorkflowPlan>(`/api/projects/${encodeURIComponent(projectId)}/workflows/validate`, { ...json('POST', plan), signal }),
  sessionWorkflows: (sessionId: string, signal?: AbortSignal) =>
    request<{ runs: WorkflowRun[]; draft?: { projectId: string; sessionId: string; plan: WorkflowPlan; input: string; createdAt: string } }>(`/api/sessions/${encodeURIComponent(sessionId)}/workflows`, { signal }),
  workflowChoices: (projectId: string, signal: AbortSignal) =>
    request<{ definitions: WorkflowDefinition[] }>(`/api/projects/${encodeURIComponent(projectId)}/workflows?plans=1`, { signal }),
  workflows: (projectId: string, signal?: AbortSignal) => request<{ definitions: WorkflowDefinition[]; runs: WorkflowRun[]; drafts?: { sessionId: string; plan: WorkflowPlan; input: string; createdAt: string }[] }>(`/api/projects/${encodeURIComponent(projectId)}/workflows`, { signal }),
  saveWorkflow: (body: WorkflowSave) => request<WorkflowDefinition>(`/api/projects/${encodeURIComponent(body.projectId)}/workflows`, json('POST', body)),
  workflowVersions: (projectId: string, id: string, signal?: AbortSignal) => request<{ versions: WorkflowDefinition[] }>(`/api/projects/${encodeURIComponent(projectId)}/workflows/${encodeURIComponent(id)}/versions`, { signal }),
  deleteWorkflow: (projectId: string, id: string) => request<{ ok: true }>(`/api/projects/${encodeURIComponent(projectId)}/workflows/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  startWorkflow: (body: WorkflowStart) => request<WorkflowRun>(`/api/projects/${encodeURIComponent(body.projectId)}/workflows/runs`, json('POST', body)),
  workflowRun: (projectId: string, id: string, signal?: AbortSignal) => request<{ run: WorkflowRun; messages: WorkflowMessage[] }>(`/api/projects/${encodeURIComponent(projectId)}/workflows/runs/${encodeURIComponent(id)}`, { signal }),
  ...changesApi(projectId => `/api/projects/${encodeURIComponent(projectId)}`),
  workflowWorktrees: (projectId: string, runId: string, signal?: AbortSignal) => request<{ worktrees: WorkflowWorktreeEntry[] }>(`/api/projects/${encodeURIComponent(projectId)}/workflows/runs/${encodeURIComponent(runId)}/worktrees`, { signal }),
  cleanupWorkflowWorktrees: (projectId: string, runId: string) => request<WorkflowWorktreeCleanupResult>(`/api/projects/${encodeURIComponent(projectId)}/workflows/runs/${encodeURIComponent(runId)}/worktrees/cleanup`, json('POST', {})),
  workflowAction: (projectId: string, id: string, action: WorkflowAction) => request<WorkflowRun>(`/api/projects/${encodeURIComponent(projectId)}/workflows/runs/${encodeURIComponent(id)}/actions`, json('POST', action)),
  workflowMessage: (projectId: string, id: string, body: { text: string; to?: string }) => request<WorkflowMessage>(`/api/projects/${encodeURIComponent(projectId)}/workflows/runs/${encodeURIComponent(id)}/messages`, json('POST', body)),
  automations: () => request<Automation[]>('/api/automations'),
  createAutomation: (body: AutomationInput) => request<Automation>('/api/automations', json('POST', body)),
  updateAutomation: (id: string, body: Partial<AutomationInput>) => request<Automation>(`/api/automations/${encodeURIComponent(id)}`, json('PATCH', body)),
  deleteAutomation: (id: string) => request<void>(`/api/automations/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  runAutomation: (id: string, body: Partial<LaunchIds> & { projectId?: string } = {}) => request<AutomationRun>(`/api/automations/${encodeURIComponent(id)}/run`, json('POST', body)),
  automationRuns: (limit = 20) => request<AutomationRun[]>(`/api/automation-runs?limit=${limit}`),
  worktrees: (projectId: string) => request<WorktreeInfo[]>(`/api/projects/${encodeURIComponent(projectId)}/worktrees`),
  createWorktree: (projectId: string, body: { branch: string; path?: string; base?: string }) => request<WorktreeInfo>(`/api/projects/${encodeURIComponent(projectId)}/worktrees`, json('POST', body)),
  removeWorktree: (projectId: string, path: string) => request<void>(`/api/projects/${encodeURIComponent(projectId)}/worktrees`, json('DELETE', { path })),
  /** Gives a worktree a project so conversations can run in it. Omit `path` to cut a fresh one. */
  createWorktreeProject: (projectId: string, body: { name?: string; path?: string; branch?: string; base?: string } = {}) =>
    request<ProjectRecord>(`/api/projects/${encodeURIComponent(projectId)}/worktree-projects`, json('POST', body)),
  machine: () => request<MachineReport>('/api/system/machine'),
  backends: (recheckMissing = false) => request<NativeBackendCatalogEntry[]>(recheckMissing ? '/api/backends?recheckMissing=1' : '/api/backends'),
  commandObservation: (id: NativeBackendId, signal?: AbortSignal) => request<CommandObservation>(`/api/backends/${encodeURIComponent(id)}/command-observation`, { signal }),
  trustCommandObservation: (id: NativeBackendId) => request<CommandObservation>(`/api/backends/${encodeURIComponent(id)}/command-observation/trust`, { method: 'POST' }),
  backendProfiles: (id: NativeBackendId, signal?: AbortSignal) => request<NativeBackendProfilesResponse>(`/api/backends/${id}/profiles`, { signal }),
  createBackendProfile: async (id: NativeBackendId, body: NativeBackendProfileSettingsUpdate): Promise<NativeBackendProfileSettings> => {
    const profileId = newId();
    const result = await request<NativeBackendProfilesResponse>(`/api/backends/${id}/profiles`, json('POST', { ...body, id: profileId }));
    const saved = result.profiles.find((profile) => profile.id === profileId);
    if (!saved) throw new Error(i18n._(msg`配置已提交，但无法确认保存结果`));
    return saved;
  },
  updateBackendProfile: async (id: NativeBackendId, profileId: string, body: NativeBackendProfileSettingsUpdate): Promise<NativeBackendProfileSettings> => {
    const result = await request<NativeBackendProfilesResponse>(`/api/backends/${id}/profiles/${encodeURIComponent(profileId)}`, json('PATCH', body));
    const saved = result.profiles.find((profile) => profile.id === profileId);
    if (!saved) throw new Error(i18n._(msg`配置已提交，但无法确认保存结果`));
    return saved;
  },
  deleteBackendProfile: (id: NativeBackendId, profileId: string) =>
    request<NativeBackendProfilesResponse>(`/api/backends/${id}/profiles/${encodeURIComponent(profileId)}`, { method: 'DELETE' }),
  /**
   * Asks a gateway what it serves using unsaved form values. Nothing is persisted.
   *
   * `apiEndpoint` is required only for a manual gateway: a named source carries its own address.
   */
  probeBackendModels: (id: NativeBackendId, body: { apiEndpoint?: string; apiKey?: string; profileId?: string; modelSource?: NativeModelSource; apiProtocol?: NativeModelApiProtocol }, signal?: AbortSignal) =>
    request<{ models: ModelInfo[] }>(`/api/backends/${id}/model-probe`, { ...json('POST', body), signal }),
  /** Built-in plugins in precedence order (docs/PLUGIN_ARCHITECTURE.md), as last detected. */
  pluginLogs: (id: string, signal?: AbortSignal) => request<{ logs: import('@contracts').PluginLogEntry[] }>('/api/integrations/' + encodeURIComponent(id) + '/logs', { signal }),
  activatePluginView: (id: string, view: string, signal?: AbortSignal) => request<PluginDescriptor>('/api/integrations/' + encodeURIComponent(id) + '/activate', { ...json('POST', { kind: 'view', id: view }), signal }),
  pluginDiagnostics: (id: string) => request<import('@contracts').PluginDiagnostic[]>('/api/integrations/' + encodeURIComponent(id) + '/diagnostics', json('POST', {})),
  reloadPlugin: (id: string) => request<PluginDescriptor>('/api/integrations/' + encodeURIComponent(id) + '/reload', json('POST', {})),
  setPluginRecovery: (enabled: boolean) => request<PluginsResponse>('/api/integrations/recovery', json('POST', { enabled })),
  plugins: (signal?: AbortSignal) => request<PluginsResponse>('/api/integrations', { signal }),
  /** The plugin list as another client would read it (plugin management's preview): filtered by that client's capabilities. */
  pluginsAs: (as: PluginClientName, signal?: AbortSignal) => request<PluginsResponse>('/api/integrations', { signal, headers: { [PLUGIN_CAPABILITIES_HEADER]: pluginCapabilitiesValue(as) } }),
  /** Detects again, then lists. Only the plugins settings page asks for this. */
  refreshPlugins: (signal?: AbortSignal) => request<PluginsResponse>('/api/integrations/refresh', { ...json('POST', {}), signal }),
  /** Where new shares go; `null` leaves it to the first enabled publisher. */
  setPluginDefaults: (update: PluginDefaultsUpdate) => request<PluginsResponse>('/api/integrations', json('PATCH', update)),
  updatePlugin: (id: string, update: PluginUpdate) => request<PluginDescriptor>(`/api/integrations/${encodeURIComponent(id)}`, json('PATCH', update)),
  /** The plugin's own page (docs/PLUGIN_ARCHITECTURE.md「插件页」), in `locale`. */
  /** `path` is a subpage the page linked to; absent is the page itself. */
  /** `as` reads the page the way another client would (plugin management's preview): that client's capabilities, not this one's. */
  pluginPage: (id: string, locale: string, signal?: AbortSignal, path?: string, as?: PluginClientName) => {
    const caps = as ? new Set(PLUGIN_CLIENT_CAPABILITIES[as]) : undefined;
    const kinds = caps ? `${PLUGIN_PAGE_KINDS_PARAM}=${pageCapabilitiesOf(caps).kinds.join(',')}` : PAGE_KINDS;
    return request<import('@contracts').PluginPageResponse>(`/api/integrations/${encodeURIComponent(id)}/page?locale=${encodeURIComponent(locale)}&${kinds}${path ? `&${PLUGIN_PAGE_PATH_PARAM}=${encodeURIComponent(path)}` : ''}`,
      { signal, ...(as ? { headers: { [PLUGIN_CAPABILITIES_HEADER]: pluginCapabilitiesValue(as) } } : {}) });
  },
  changePluginPage: (id: string, change: import('@contracts').PluginPageChange) =>
    request<import('@contracts').PluginPageResponse>(`/api/integrations/${encodeURIComponent(id)}/page?${PAGE_KINDS}`, json('POST', change)),
  pluginReadme: (id: string, locale: string, signal?: AbortSignal) =>
    request<import('@contracts').PluginReadmeResponse>(`/api/integrations/${encodeURIComponent(id)}/readme?locale=${encodeURIComponent(locale)}`, { signal }),
  /** A device flow answers `show-code`; its device code stays on the server behind `flowId`. */
  runPluginAction: (id: string, action: string, signal?: AbortSignal) =>
    request<ActionStep>(`/api/integrations/${encodeURIComponent(id)}/actions/${encodeURIComponent(action)}`, { ...json('POST', {}), signal }),
  pollPluginFlow: (id: string, flowId: string, signal?: AbortSignal) =>
    request<ActionStep>(`/api/integrations/${encodeURIComponent(id)}/flows/${encodeURIComponent(flowId)}/poll`, { ...json('POST', {}), signal }),
  /** Grants and execution trust are explicitly confirmed per version; trusted uploads require an encrypted administrator session. */
  installPlugin: (file: File, grant: string[] = [], trusted = false) => {
    const body = new FormData();
    body.set('package', file);
    body.set('grant', JSON.stringify(grant));
    if (trusted) body.set('trusted', 'true');
    return request<PluginDescriptor>('/api/integrations/install', { method: 'POST', body });
  },
  /** The plugin index as the server reads it (docs/PLUGINS.md「插件市场」); `refresh` skips its cache. */
  pluginUpdates: (signal?: AbortSignal) => request<PluginUpdatesResponse>('/api/integrations/updates', { signal }),
  marketPlugins: (refresh = false, signal?: AbortSignal, locale?: string) => {
    const query = new URLSearchParams();
    if (refresh) query.set('refresh', '1');
    if (locale) query.set('locale', locale);
    const suffix = query.toString();
    return request<PluginMarketList>(`/api/integrations/market${suffix ? `?${suffix}` : ''}`, { signal });
  },
  installMarketPlugin: (source: string, id: string, version: string, grant: string[], trusted = false) =>
    request<PluginDescriptor>('/api/integrations/install', json('POST', { market: { source, id, version }, grant, ...(trusted ? { trusted: true } : {}) })),
  addPluginSource: (url: string) => request<PluginMarketList>('/api/integrations/sources', json('POST', { url })),
  setPluginSourceEnabled: (id: string, enabled: boolean) => request<PluginMarketList>(`/api/integrations/sources/${encodeURIComponent(id)}`, json('PATCH', { enabled })),
  removePluginSource: (id: string) => request<PluginMarketList>(`/api/integrations/sources/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  selectPluginVersion: (id: string, version: string) =>
    request<PluginDescriptor>(`/api/integrations/${encodeURIComponent(id)}/versions/${encodeURIComponent(version)}/select`, json('POST', {})),
  uninstallPluginVersion: (id: string, version: string) =>
    request<PluginsResponse>(`/api/integrations/${encodeURIComponent(id)}/versions/${encodeURIComponent(version)}`, json('DELETE')),
  /** Removes an installed package or development registration while preserving settings, data and development sources. */
  uninstallPlugin: (id: string, source?: 'installed' | 'development', path?: string) => {
    const query = new URLSearchParams();
    if (source) query.set('source', source);
    if (path) query.set('path', path);
    return request<PluginsResponse>(`/api/integrations/${encodeURIComponent(id)}${query.size ? `?${query}` : ''}`, json('DELETE'));
  },
  unlinkDevelopmentPlugin: (id: string) => request<PluginsResponse>(`/api/integrations/development/${encodeURIComponent(id)}`, json('DELETE')),
  /** Irreversible: removes the plugin's data directory and its backups. */
  deletePluginData: (id: string) => request<PluginsResponse>(`/api/integrations/${encodeURIComponent(id)}/data`, json('DELETE')),
  /** `allModels` bypasses the profile's curated list; only the settings page needs it. */
  backendCatalog: (backendId: NativeBackendId, profileId?: string, projectId?: string, signal?: AbortSignal, allModels?: boolean) => {
    const query = new URLSearchParams();
    if (profileId) query.set('profileId', profileId);
    if (projectId) query.set('projectId', projectId);
    else query.set('scope', 'global');
    if (allModels) query.set('allModels', '1');
    return request<NativeBackendCatalogEntry>(`/api/backends/${encodeURIComponent(backendId)}/catalog?${query}`, { signal });
  },
  sessionCatalog: (id: string, signal?: AbortSignal) => request<NativeBackendCatalogEntry>(`/api/sessions/${encodeURIComponent(id)}/native/catalog`, { signal }),
  /** Devices that have paired with this server; only those with a `platform` have ever reported themselves. */
  /** `currentId` is this browser's own record, when it paired rather than signed in with the access token. */
  devices: (signal?: AbortSignal) => request<{ devices: DeviceInfo[]; currentId?: string }>('/api/devices', { signal }),
  /** The device must pair again to come back. */
  revokeDevice: (id: string) => request<void>(`/api/devices/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  /** This server first, then the servers linked with it (`server-links-v1`). */
  servers: (signal?: AbortSignal) => request<{ servers: ServerInfo[] }>('/api/servers', { signal: signal ?? timeout() }),
  links: (signal?: AbortSignal) => request<{ links: LinkInfo[]; self?: LinkSelfInfo }>('/api/links', { signal }),
  updateSelfLinkName: (name: string) => request<{ self: LinkSelfInfo }>('/api/links/self', json('PATCH', { name })),
  createLinkInvite: (input: LinkInviteRequest) => request<LinkInviteResult>('/api/links/invites', json('POST', input)),
  joinLink: (input: LinkJoinRequest) => request<{ link: LinkInfo }>('/api/links/join', json('POST', input)),
  ...browserLinkApi('/api/links/browser'),
  linkWebLogin: (serverId: string) => request<{ code?: string }>(`/api/links/${encodeURIComponent(serverId)}/web-login`, json('POST', {})),
  updateLink: (serverId: string, change: LinkUpdateRequest) => request<{ link: LinkInfo }>(`/api/links/${encodeURIComponent(serverId)}`, json('PATCH', change)),
  /** Ends the link on both servers. */
  removeLink: (serverId: string) => request<{ removed: true }>(`/api/links/${encodeURIComponent(serverId)}`, { method: 'DELETE' }),
  linkAudit: (serverId: string, signal?: AbortSignal) => request<{ entries: LinkAuditEntry[] }>(`/api/links/${encodeURIComponent(serverId)}/audit`, { signal }),
  /** The security record (docs/TRANSPORT-SECURITY.md §7), newest first. */
  securityEvents: (signal?: AbortSignal) => request<SecurityEventsResponse>('/api/security/events', { signal }),
  /** The APNs key this server pushes to iPhones with; the key text is accepted, never returned. */
  pushKey: (signal?: AbortSignal) => request<PushKeyStatus>('/api/settings/push', { signal }),
  savePushKey: (input: PushKeyInput) => request<PushKeyStatus>('/api/settings/push', json('PUT', input)),
  removePushKey: () => request<PushKeyStatus>('/api/settings/push', { method: 'DELETE' }),
  channels: (signal?: AbortSignal) => request<ChannelsState>('/api/channels', { signal }),
  createChannelAccount: (input: ChannelAccountInput) => request<ChannelAccountInfo>('/api/channels/accounts', { method: 'POST', body: JSON.stringify(input) }),
  /** Omitting `appSecret` keeps the stored one. */
  updateChannelAccount: (id: string, input: Partial<ChannelAccountInput>) => request<ChannelAccountInfo>(`/api/channels/accounts/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(input) }),
  deleteChannelAccount: (id: string) => request<{ ok: true }>(`/api/channels/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  channelBindCode: (accountId: string) => request<ChannelBindCode>(`/api/channels/accounts/${encodeURIComponent(accountId)}/bind-code`, { method: 'POST' }),
  decideChannelBindCandidate: (id: string, decision: ChannelBindCandidateDecision) => request<{ ok: true }>(`/api/channels/bind-candidates/${encodeURIComponent(id)}`, { method: 'POST', body: JSON.stringify(decision) }),
  deleteChannelIdentity: (id: string) => request<{ ok: true }>(`/api/channels/identities/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  updateChannelChat: (key: string, patch: ChannelChatInput) => request<ChannelChat>(`/api/channels/chats/${encodeURIComponent(key)}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  deleteChannelGrant: (id: string) => request<{ ok: true }>(`/api/channels/grants/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  decideChannelRequest: (id: string, decision: ChannelAccessDecision) => request<{ ok: true }>(`/api/channels/requests/${encodeURIComponent(id)}`, { method: 'POST', body: JSON.stringify(decision) }),
  /** `refresh` skips the server's cached checks. */
  channelHealth: (accountId: string, refresh = false, signal?: AbortSignal) => request<ChannelHealth>(`/api/channels/accounts/${encodeURIComponent(accountId)}/health${refresh ? '?refresh=1' : ''}`, { signal }),
  createChannelRegistration: (input: ChannelRegistrationInput) => request<ChannelRegistration>('/api/channels/registrations', { method: 'POST', body: JSON.stringify(input) }),
  channelRegistration: (id: string, signal?: AbortSignal) => request<ChannelRegistrationState>(`/api/channels/registrations/${encodeURIComponent(id)}`, { signal }),
  deleteChannelRegistration: (id: string) => request<{ ok: true }>(`/api/channels/registrations/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  /** Forgets the chat and its conversation bindings. */
  deleteChannelChat: (key: string) => request<{ ok: true }>(`/api/channels/chats/${encodeURIComponent(key)}`, { method: 'DELETE' }),
  mailState: (signal?: AbortSignal) => request<MailState>('/api/mail', { signal }),
  mailFolders: (accountId: string, signal?: AbortSignal) => request<{ folders: MailFolder[] }>(`/api/mail/accounts/${encodeURIComponent(accountId)}/folders`, { signal }),
  mailLabels: (accountId: string, signal?: AbortSignal) => request<{ labels: MailLabel[] }>(`/api/mail/accounts/${encodeURIComponent(accountId)}/labels`, { signal }),
  mailMessages: (accountId: string, query: MailListQuery, signal?: AbortSignal) => {
    const params = new URLSearchParams();
    if (query.folderId) params.set('folderId', query.folderId);
    if (query.labelId) params.set('labelId', query.labelId);
    if (query.query) params.set('query', query.query);
    if (query.from?.length) params.set('from', query.from.join(','));
    if (query.unreadOnly) params.set('unreadOnly', '1');
    if (query.flaggedOnly) params.set('flaggedOnly', '1');
    if (query.limit) params.set('limit', String(query.limit));
    if (query.pageToken) params.set('pageToken', query.pageToken);
    const qs = params.toString();
    return request<MailListPage>(`/api/mail/accounts/${encodeURIComponent(accountId)}/messages${qs ? `?${qs}` : ''}`, { signal });
  },
  mailMessage: (accountId: string, messageId: string, html = true, signal?: AbortSignal) =>
    request<MailMessage>(`/api/mail/accounts/${encodeURIComponent(accountId)}/messages/${encodeURIComponent(messageId)}?html=${html ? '1' : '0'}`, { signal }),
  mailThread: (accountId: string, threadId: string, html = true, signal?: AbortSignal) =>
    request<MailThread>(`/api/mail/accounts/${encodeURIComponent(accountId)}/threads/${encodeURIComponent(threadId)}?html=${html ? '1' : '0'}`, { signal }),
  mailDrafts: (accountId: string, signal?: AbortSignal) =>
    request<{ drafts: MailDraft[]; nextPageToken?: string; hasMore: boolean }>(`/api/mail/accounts/${encodeURIComponent(accountId)}/drafts`, { signal }),
  createMailDraft: (accountId: string, input: MailDraftInput) =>
    request<MailDraft>(`/api/mail/accounts/${encodeURIComponent(accountId)}/drafts`, json('POST', input)),
  updateMailDraft: (accountId: string, draftId: string, input: MailDraftInput) =>
    request<MailDraft>(`/api/mail/accounts/${encodeURIComponent(accountId)}/drafts/${encodeURIComponent(draftId)}`, json('PATCH', input)),
  deleteMailDraft: (accountId: string, draftId: string) =>
    request<{ ok: true }>(`/api/mail/accounts/${encodeURIComponent(accountId)}/drafts/${encodeURIComponent(draftId)}`, { method: 'DELETE' }),
  modifyMailMessages: (accountId: string, input: MailModifyInput) =>
    request<{ ok: true }>(`/api/mail/accounts/${encodeURIComponent(accountId)}/messages/modify`, json('POST', input)),
  trashMailMessages: (accountId: string, messageIds: string[]) =>
    request<{ ok: true }>(`/api/mail/accounts/${encodeURIComponent(accountId)}/messages/trash`, json('POST', { messageIds, confirmed: true })),
  sendMailDraft: (accountId: string, draftId: string, sendTime?: string) =>
    request<MailSendResult>(`/api/mail/accounts/${encodeURIComponent(accountId)}/drafts/${encodeURIComponent(draftId)}/send`, json('POST', { confirmed: true, ...(sendTime ? { sendTime } : {}) })),
  respondMailReceipt: (accountId: string, messageId: string, action: 'send' | 'decline') =>
    request<{ ok: true }>(`/api/mail/accounts/${encodeURIComponent(accountId)}/messages/${encodeURIComponent(messageId)}/receipt`, json('POST', { action, confirmed: true })),
  ...codeHostingApi,
  /** Account quota and per-model load, read live; a session pins the profile and project it runs on. */
  backendUsage: (backendId: NativeBackendId, scope: { projectId?: string; profileId?: string; sessionId?: string; scope?: 'global'; refresh?: boolean; wait?: boolean }, signal?: AbortSignal) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(scope)) {
      if (key === 'refresh' || key === 'wait') { if (value === true) query.set(key, '1'); }
      else if (typeof value === 'string' && value) query.set(key, value);
    }
    return request<NativeBackendUsage>(`/api/backends/${encodeURIComponent(backendId)}/usage?${query}`, { signal });
  },
  /** Built-in commands plus the skills the backend discovers in the project, for the `/` menu. */
  slashCatalog: (backendId: NativeBackendId, scope: { projectId?: string; profileId?: string; sessionId?: string; scope?: 'global' }, options: { refresh?: boolean; signal?: AbortSignal } = {}) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(scope)) if (value) query.set(key, value);
    if (options.refresh) query.set('refresh', '1');
    return request<NativeSlashCatalog>(`/api/backends/${encodeURIComponent(backendId)}/slash?${query}`, { signal: options.signal });
  },
  /** The MCP servers and skills a launch of this backend profile in the project loads; probes the CLI, so it can take seconds. */
  loadedExtensions: (backendId: NativeBackendId, profileId: string | undefined, target: string | { sessionId: string; view?: 'launch' }, signal?: AbortSignal) => {
    const query = new URLSearchParams(typeof target === 'string' ? { projectId: target } : target);
    if (profileId) query.set('profileId', profileId);
    return request<LoadedExtensions>(`/api/backends/${encodeURIComponent(backendId)}/loaded-extensions?${query}`, { signal });
  },
  extensionCapabilities: (scope: ExtensionContext, signal?: AbortSignal) => request<ExtensionManagementCapabilities>(extensionUrl(scope, '/capabilities'), { signal }),
  extensionRuntime: (scope: ExtensionContext, signal?: AbortSignal) => request<ExtensionRuntimeReport>(extensionUrl(scope, '/runtime'), { signal }),
  extensionAction: (scope: ExtensionContext, body: ExtensionActionRequest) => request<ExtensionActionResult>(extensionUrl(scope, '/actions'), json('POST', body)),
  riffetExtensions: (signal?: AbortSignal) => request<{ items: Array<ExtensionInventory['items'][number] & { activation?: 'auto' | 'opt-in' | 'assistant' | 'task' | 'pack' | 'readonly' }>; diagnostics: string[]; checkedAt: string }>('/api/extensions/riffet', { signal }),
  riffetExtension: (id: string, signal?: AbortSignal) => request<ExtensionDetail>(`/api/extensions/riffet/${encodeURIComponent(id)}`, { signal }),
  riffetExtensionDocument: (id: string, signal?: AbortSignal) => request<ExtensionDocument>(`/api/extensions/riffet/documents/${encodeURIComponent(id)}`, { signal }),
  extensions: (scope: ExtensionContext, signal?: AbortSignal) => request<ExtensionInventory>(extensionUrl(scope), { signal }),
  extension: (scope: ExtensionContext, id: string, signal?: AbortSignal) => request<ExtensionDetail>(extensionUrl(scope, `/${encodeURIComponent(id)}`), { signal }),
  extensionDocument: (scope: ExtensionContext, id: string, signal?: AbortSignal) => request<ExtensionDocument>(extensionUrl(scope, `/documents/${encodeURIComponent(id)}`), { signal }),
  saveExtensionDocument: (scope: ExtensionContext, id: string, content: string, expectedHash: string) => request<ExtensionDocument>(extensionUrl(scope, `/documents/${encodeURIComponent(id)}`), json('PUT', { content, expectedHash })),
  createExtensionDocument: (scope: ExtensionContext, body: { targetId: string; path: string; content: string }) => request<ExtensionDocument>(extensionUrl(scope, '/documents'), json('POST', body)),
  configs: (projectId: string) => request<ConfigFile[]>(`/api/projects/${encodeURIComponent(projectId)}/configs`),
  createConfig: (projectId: string, body: { kind: 'rules' | 'skills' | 'commands'; path: string; content: string }) => request<ConfigFile>(`/api/projects/${encodeURIComponent(projectId)}/configs`, json('POST', body)),
  config: (projectId: string, configId: string) => request<ConfigFile>(`/api/projects/${encodeURIComponent(projectId)}/configs/${encodeURIComponent(configId)}`),
  saveConfig: (projectId: string, configId: string, content: string, expectedHash: string) => request<ConfigFile>(`/api/projects/${encodeURIComponent(projectId)}/configs/${encodeURIComponent(configId)}`, json('PUT', { content, expectedHash })),
  owner: () => request<OwnerInfo>('/api/owner'),
  updateOwner: (body: OwnerUpdate) => request<OwnerInfo>('/api/owner', json('PATCH', body)),
  uploadOwnerAvatar: (body: OwnerAvatarUpload) => request<OwnerInfo>('/api/owner/avatar', json('PUT', body)),
  ownerAvatarStyles: () => request<{ styles: OwnerAvatarStyle[] }>('/api/owner/avatar-styles'),
  generateOwnerAvatar: (body: OwnerAvatarGenerateRequest) => request<OwnerInfo>('/api/owner/avatar/generate', json('POST', body)),
  removeOwnerAvatar: () => request<OwnerInfo>('/api/owner/avatar', { method: 'DELETE' }),
  restoreOwnerAvatar: (sha256: string) => request<OwnerInfo>('/api/owner/avatar/restore', json('POST', { sha256 })),
  deleteOwnerAvatarHistory: (sha256: string) => request<OwnerInfo>(`/api/owner/avatar/history/${encodeURIComponent(sha256)}`, { method: 'DELETE' }),
  settings: () => request<AppSettings>('/api/settings'),
  fileHistorySettings: (signal?: AbortSignal) =>
    request<FileHistorySettings>('/api/settings/file-history', { signal }),
  updateFileHistorySettings: (value: FileHistorySettings) =>
    request<FileHistorySettings>('/api/settings/file-history', json('PATCH', value)),
  updateSettings: (body: AppSettingsUpdate) => request<AppSettings>('/api/settings', json('PATCH', body)),
  revealSecret: (ref: SecretRef) => request<SecretRevealResponse>('/api/settings/secrets/reveal', json('POST', ref)),
  /** Inbound webhooks (docs/WEBHOOKS.md); configuration of this server, so never through a link. */
  webhooks: (signal?: AbortSignal) => request<WebhookEndpointList>('/api/webhooks', { signal }),
  createWebhook: (body: WebhookEndpointInput) => request<WebhookEndpointSecret>('/api/webhooks', json('POST', body)),
  updateWebhook: (id: string, body: WebhookEndpointInput) => request<WebhookEndpoint>(`/api/webhooks/${encodeURIComponent(id)}`, json('PATCH', body)),
  deleteWebhook: (id: string) => request<void>(`/api/webhooks/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  rotateWebhookSecret: (id: string) => request<WebhookEndpointSecret>(`/api/webhooks/${encodeURIComponent(id)}/secret`, json('POST', {})),
  webhookDeliveries: (id: string, signal?: AbortSignal) => request<WebhookDeliveryList>(`/api/webhooks/${encodeURIComponent(id)}/deliveries`, { signal }),
  /** The shared custom-theme library, not this device's selection. */
  themes: () => request<ThemeLibrary>(API.themes),
  updateThemes: (body: ThemeLibraryUpdate) => request<ThemeLibrary>(API.themes, json('PUT', body)),
  /** What the enabled plugins contribute to appearance; the device's selection is local. */
  appearance: () => request<AppearanceCatalog>('/api/appearance'),
  auxiliaryModels: (signal?: AbortSignal) => request<{ models: AuxiliaryModelOption[] }>('/api/auxiliary-models', { signal }),
  inspectAuxiliaryModels: (signal?: AbortSignal) => request<AuxiliaryInspectResponse>('/api/auxiliary-models/inspect', { signal }),
  probeAuxiliaryModel: (body: AuxiliaryModelRef & { preset: ModelProbePreset }, signal?: AbortSignal) => request<ModelProbeResult>('/api/auxiliary-models/probe', { ...json('POST', body), signal }),
  modelLeaderboard: (params: { category: ModelLeaderboardCategory; source?: ModelLeaderboardSource; days?: number }, signal?: AbortSignal) => {
    const query = new URLSearchParams({ category: params.category });
    if (params.source) query.set('source', params.source);
    if (params.days !== undefined) query.set('days', String(params.days));
    return request<ModelLeaderboardResponse>(`/api/stats/leaderboard?${query}`, { signal });
  },
  /** Runs one auxiliary job without saving settings or creating a session. */
  previewAuxiliaryModel: (body: AuxiliaryModelRef & { purpose: AuxiliaryModelPurpose; message: string }, signal?: AbortSignal) => request<{ text: string }>('/api/auxiliary-models/preview', { ...json('POST', body), signal }),
  previewAuxiliaryModelStream: async (
    body: AuxiliaryModelRef & { purpose: AuxiliaryModelPurpose; message: string },
    options: { onDelta(delta: string): void; signal?: AbortSignal },
  ): Promise<{ text: string }> => {
    const init = json('POST', body);
    const headers = new Headers(init.headers);
    headers.set('Accept', 'text/event-stream, application/json');
    const response = await requestResponse('/api/auxiliary-models/preview', { ...init, headers, ...(options.signal ? { signal: options.signal } : {}) });
    if (!response.headers.get('content-type')?.includes('text/event-stream')) {
      return await response.json() as { text: string };
    }
    let result: { text: string } | undefined;
    let streamError: HttpError | undefined;
    await readSseStream(response, (event, data) => {
      let parsed: Record<string, unknown>;
      try { parsed = JSON.parse(data) as Record<string, unknown>; } catch { return; }
      if (event === 'delta' && typeof parsed.delta === 'string') {
        options.onDelta(parsed.delta);
      } else if (event === 'result' && typeof parsed.text === 'string') {
        result = { text: parsed.text };
      } else if (event === 'error') {
        const err = parsed.error as { code?: string; message?: string; details?: unknown; params?: Record<string, string | number> } | undefined;
        const status = typeof parsed.status === 'number' ? parsed.status : 400;
        streamError = new HttpError(status, err?.message ?? 'Auxiliary model failed', err?.code, err?.details, err?.params);
      }
    });
    if (streamError) throw streamError;
    if (!result) throw new HttpError(502, 'Auxiliary preview stream ended without a result');
    return result;
  },
  backup: () => request<unknown>('/api/system/backup', json('POST')),
  serviceMonitor: (signal?: AbortSignal) => request<ServiceMonitorSnapshot>('/api/system/monitor', { signal }),
  storage: (signal?: AbortSignal) => request<StorageReport>('/api/system/storage', { signal }),
  scanStorage: () => request<StorageReport>('/api/system/storage/scan', json('POST')),
  maintainStorage: () => request<StorageReport>('/api/system/storage/maintain', json('POST')),
  scheduleCompaction: (scheduled: boolean) => request<StorageReport>('/api/system/storage/compaction', json('PUT', { scheduled })),
  /** SIGTERM to a process in the service's own tree; the server refuses anything without `canTerminate`. */
  terminateServiceProcess: (pid: number, instance: string) => request<{ ok: true }>(`/api/system/processes/${pid}/terminate`, json('POST', { instance })),
  /** 收藏, newest first. Read conditionally: a list push re-reads it, and an unchanged one costs a 304. */
  marks: (query: MarkListQuery, etag?: string, signal?: AbortSignal) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (Array.isArray(value)) for (const item of value) params.append(key, String(item));
      else if (value !== undefined && value !== '') params.set(key, String(value));
    }
    return requestList<MarkListPage>(`${API.marks}?${params}`, etag, signal);
  },
  markFacets: (etag?: string, signal?: AbortSignal) => requestList<MarkFacets>(`${API.marks}/facets`, etag, signal),
  /** 任务 (docs/TASK-BOARD.md). Read conditionally under the work items revision, like 收藏. */
  workItems: (etag?: string, signal?: AbortSignal) => requestList<WorkItemList>('/api/work-items', etag, signal),
  /** What plugins ask the owner to approve (docs/TASK-BOARD.md §7); deciding runs the plugin's write. */
  pluginApprovals: (signal?: AbortSignal) => request<PluginApprovalList>('/api/plugin-approvals', { signal }),
  decidePluginApproval: (pluginId: string, id: string, body: PluginApprovalDecision) => request<PluginApprovalResult>(`/api/plugin-approvals/${encodeURIComponent(pluginId)}/${encodeURIComponent(id)}/decide`, json('POST', body)),
  /** Explicit messages sent to the owner's Inbox (e.g. from team members via `notify_user`). */
  inboxNotices: (signal?: AbortSignal) => request<InboxNoticeList>('/api/inbox/notices', { signal }),
  /** Questions conversations outside a task ask the owner (`ask_user`); the answer goes into the asking conversation. */
  inboxQuestions: (signal?: AbortSignal) => request<SessionQuestionList>('/api/inbox/questions', { signal }),
  answerInboxQuestion: (id: string, body: { text: string; commandId: string }) => request<{ question: SessionQuestion }>(`/api/inbox/questions/${encodeURIComponent(id)}/answer`, json('POST', body)),
  dismissInboxQuestion: (id: string) => request<{ ok: true }>(`/api/inbox/questions/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  dismissWorkItemQuestion: (id: string, questionId: string) => request<WorkItem>(`/api/work-items/${encodeURIComponent(id)}/questions/${encodeURIComponent(questionId)}`, { method: 'DELETE' }),
  markInboxNoticeRead: (id: string) => request<{ notice: RiffetNotice }>(`/api/inbox/notices/${encodeURIComponent(id)}/read`, { method: 'POST' }),
  markAllInboxNoticesRead: () => request<{ count: number }>('/api/inbox/notices/read-all', { method: 'POST' }),
  markSessionInboxNoticesRead: (sessionId: string, includeWaiting = false) => request<{ count: number }>('/api/inbox/notices/read-session', json('POST', { sessionId, ...(includeWaiting ? { includeWaiting: true } : {}) })),
  deleteInboxNotice: (id: string) => request<{ ok: true }>(`/api/inbox/notices/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  /** Idempotent on the client-generated `id`. */
  createWorkItem: (body: WorkItemCreate) => request<WorkItem>('/api/work-items', json('POST', body)),
  updateWorkItem: (id: string, body: WorkItemPatch) => request<WorkItem>(`/api/work-items/${encodeURIComponent(id)}`, json('PATCH', body)),
  deleteWorkItem: (id: string) => request<void>(`/api/work-items/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  workItemEvents: (id: string, signal?: AbortSignal) => request<WorkItemEvent[]>(`/api/work-items/${encodeURIComponent(id)}/events`, { signal }),
  northStar: (params: { from: string; to: string; tz: string }, signal?: AbortSignal) => request<NorthStarReport>(`/api/work-items/north-star?${new URLSearchParams(params)}`, { signal }),
  workItemBrief: (id: string) => request<WorkItemBrief>(`/api/work-items/${encodeURIComponent(id)}/brief`),
  teamDelegations: () => request<{ delegations: AssistantDelegation[] }>('/api/team/delegations'),
  endTeamDelegation: (id: string) => request<AssistantDelegation>(`/api/team/delegations/${encodeURIComponent(id)}/end`, json('POST', {})),
  teamPacks: () => request<{ packs: AssistantPack[] }>('/api/team/packs'),
  addTeamPack: (id: string) => request<{ packs: AssistantPack[] }>(`/api/team/packs/${encodeURIComponent(id)}`, { method: 'PUT' }),
  removeTeamPack: (id: string) => request<{ packs: AssistantPack[] }>(`/api/team/packs/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  teamRunUsage: () => request<AssistantRunUsage>('/api/team/runs/usage'),
  watchWorkItemDelegation: (id: string, body: { goal?: string; attention: string; trigger: AssistantDelegationTrigger; until?: string; note?: string }) =>
    request<{ item: WorkItem; delegation: AssistantDelegation }>(`/api/work-items/${encodeURIComponent(id)}/watch-delegation`, json('POST', body)),
  teamMembers: () => request<AgentMemberList>('/api/team/members'),
  createTeamMember: (body: AgentMemberCreate) => request<AgentMember>('/api/team/members', json('POST', body)),
  updateTeamMember: (id: string, body: AgentMemberUpdate) => request<AgentMember>(`/api/team/members/${encodeURIComponent(id)}`, json('PATCH', body)),
  deleteTeamMember: (id: string) => request<void>(`/api/team/members/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  teamUserProfile: () => request<AgentMemberUserProfile>('/api/team/user-profile'),
  saveTeamUserProfile: (text: string) => request<AgentMemberUserProfile>('/api/team/user-profile', json('PUT', { text })),
  teamMemberInstructions: (id: string) => request<AssistantInstructions>(`/api/team/members/${encodeURIComponent(id)}/instructions`),
  saveTeamMemberInstructions: (id: string, text: string | null) => request<AssistantInstructions>(`/api/team/members/${encodeURIComponent(id)}/instructions`, json('PUT', { text })),
  teamMemberMemory: (id: string, options?: { managed?: boolean; signal?: AbortSignal }) =>
    request<AssistantMemory>(`/api/team/members/${encodeURIComponent(id)}/memory${queryString({ managed: options?.managed ? '1' : undefined })}`, { signal: options?.signal }),
  teamMemberMemoryStatus: (id: string, signal?: AbortSignal) => request<MemberMemoryStatus>(`/api/team/members/${encodeURIComponent(id)}/memory/status`, { signal }),
  teamMemberMemoryChange: (id: string, changeId: string, signal?: AbortSignal) =>
    request<MemberMemoryChangeDetail>(`/api/team/members/${encodeURIComponent(id)}/memory/changes/${encodeURIComponent(changeId)}`, { signal }),
  consolidateTeamMemberMemory: (id: string) =>
    request<MemberMemoryStatus>(`/api/team/members/${encodeURIComponent(id)}/memory/consolidate`, { method: 'POST' }),
  editTeamMemberMemory: (id: string, body: MemberMemoryEdit) =>
    request<AssistantMemory>(`/api/team/members/${encodeURIComponent(id)}/memory/edit`, json('POST', body)),
  undoTeamMemberMemoryChange: (id: string, changeId: string, revision: string) =>
    request<AssistantMemory>(`/api/team/members/${encodeURIComponent(id)}/memory/changes/${encodeURIComponent(changeId)}/undo`, json('POST', { revision })),
  undoTeamMemberMemoryRun: (id: string, runId: string, revision: string) =>
    request<AssistantMemory>(`/api/team/members/${encodeURIComponent(id)}/memory/runs/${encodeURIComponent(runId)}/undo`, json('POST', { revision })),
  /** Member packages (docs/MEMBER-PACKAGES.md): the file travels as base64 in JSON. */
  previewMemberExport: (id: string, signal: AbortSignal) => request<MemberExportPreview>(`/api/team/members/${encodeURIComponent(id)}/export/preview`, { method: 'POST', signal }),
  previewMemberImport: (pkg: string) => request<MemberImportPreview>('/api/team/import/preview', json('POST', { package: pkg })),
  importMember: (body: MemberImportRequest) => request<MemberImportResult>('/api/team/import', json('POST', body)),
  forgetTeamMemberMemory: (id: string, name: string) => request<void>(`/api/team/members/${encodeURIComponent(id)}/memory/${encodeURIComponent(name)}`, { method: 'DELETE' }),
  teamMemberFiles: (id: string) => request<{ files: AssistantFile[] }>(`/api/team/members/${encodeURIComponent(id)}/files`),
  teamMemberFileUrl: (id: string, path: string) => `/api/team/members/${encodeURIComponent(id)}/file?${new URLSearchParams({ path })}`,
  revealTeamMemberFile: (id: string, path: string) => request<{ opened: true }>(`/api/team/members/${encodeURIComponent(id)}/files/reveal`, json('POST', { path })),
  teamMemberSessions: (id: string) => request<{ sessions: Session[] }>(`/api/team/members/${encodeURIComponent(id)}/sessions`),
  teamMemberDelegations: (id: string) => request<{ delegations: AssistantDelegation[] }>(`/api/team/members/${encodeURIComponent(id)}/delegations`),
  teamMemberRuns: (id: string, limit = 20, signal?: AbortSignal) => request<{ runs: AssistantRunSummary[] }>(`/api/team/members/${encodeURIComponent(id)}/runs?limit=${encodeURIComponent(String(limit))}`, { signal }),
  startWorkItem: (id: string) => request<WorkItemStartResult>(`/api/work-items/${encodeURIComponent(id)}/start`, json('POST', {})),
  answerWorkItem: (id: string, questionId: string, body: WorkItemAnswer) => request<WorkItem>(`/api/work-items/${encodeURIComponent(id)}/questions/${encodeURIComponent(questionId)}/answer`, json('POST', body)),
  reworkWorkItem: (id: string, body: WorkItemRework) => request<WorkItem>(`/api/work-items/${encodeURIComponent(id)}/rework`, json('POST', body)),
  commentWorkItem: (id: string, body: { id: string; text: string }) => request<WorkItemEvent>(`/api/work-items/${encodeURIComponent(id)}/comments`, json('POST', body)),
  setSessionWorkItem: (sessionId: string, body: SessionWorkItemRequest) => request<{ session: Session; workItem?: WorkItem }>(`/api/sessions/${encodeURIComponent(sessionId)}/work-item`, json('POST', body)),
  /** Idempotent on the client-generated `id`; the same message again answers with the existing mark. */
  createMark: (body: MarkCreateRequest) => request<Mark>(API.marks, json('POST', body)),
  updateMark: (id: string, body: MarkUpdateRequest) => request<Mark>(`${API.marks}/${encodeURIComponent(id)}`, json('PATCH', body)),
  /** `keepalive` lets a delete sent while the page unloads outlive it. */
  deleteMarks: (ids: string[], { keepalive = false }: { keepalive?: boolean } = {}) => ids.length === 1
    ? request<void>(`${API.marks}/${encodeURIComponent(ids[0]!)}`, { method: 'DELETE', keepalive })
    : request<void>(`${API.marks}/delete`, { ...json('POST', { ids }), keepalive }),
  locateMark: (id: string, signal?: AbortSignal) => request<MarkLocation>(`${API.marks}/${encodeURIComponent(id)}/locate`, { signal }),
  markPrompt: (id: string) => request<MarkPrompt>(`${API.marks}/${encodeURIComponent(id)}/prompt`),
  statsDashboard: (query: string, signal?: AbortSignal) => request<StatsDashboard>(`${API.stats}/dashboard?${query}`, { signal }),
  statsSeries: (query: string, metric: StatsSeriesMetric, granularity: StatsGranularity, split: StatsSplit, signal?: AbortSignal) => {
    const params = new URLSearchParams(query);
    params.set('metric', metric);
    params.set('granularity', granularity);
    params.set('split', split);
    return request<StatsSeries>(`${API.stats}/series?${params}`, { signal });
  },
  statsLatency: (query: string, dimension: 'model' | 'backend', signal?: AbortSignal) => {
    const params = new URLSearchParams(query);
    params.set('dimension', dimension);
    return request<StatsLatency>(`${API.stats}/latency?${params}`, { signal });
  },
  statsRuns: (query: string, cursor: string | undefined, limit: number, signal?: AbortSignal) => {
    const params = new URLSearchParams(query);
    if (cursor) params.set('cursor', cursor);
    params.set('limit', String(limit));
    return request<StatsRunsPage>(`${API.stats}/runs?${params}`, { signal });
  },

  councilList: (signal?: AbortSignal) => request<{ items: CouncilSummary[] }>('/api/council', { signal }),
  councilGet: (id: string, signal?: AbortSignal) => request<CouncilDiscussion>(`/api/council/${encodeURIComponent(id)}`, { signal }),
  councilCreate: (body: CouncilCreateRequest) => request<CouncilDiscussion>('/api/council', { method: 'POST', body: JSON.stringify(body) }),
  councilPatch: (id: string, body: CouncilPatchRequest) => request<CouncilDiscussion>(`/api/council/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(body) }),
  councilContinue: (id: string, body?: CouncilContinueRequest) => request<CouncilDiscussion>(`/api/council/${encodeURIComponent(id)}/continue`, { method: 'POST', body: JSON.stringify(body ?? {}) }),
  councilSupplement: (id: string, body: CouncilSupplementRequest) => request<CouncilDiscussion>(`/api/council/${encodeURIComponent(id)}/supplement`, { method: 'POST', body: JSON.stringify(body) }),
  councilStop: (id: string) => request<CouncilDiscussion>(`/api/council/${encodeURIComponent(id)}/stop`, { method: 'POST', body: '{}' }),
  councilDelete: (id: string) => request<void>(`/api/council/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  councilAgents: (signal?: AbortSignal) => request<NativeBackendCatalogEntry[]>('/api/council/agents', { signal }),
  councilPrompts: (id: string, seatId: string, speechId: string | undefined, signal?: AbortSignal) => {
    const query = speechId ? `?speechId=${encodeURIComponent(speechId)}` : '';
    return request<CouncilPrompts>(`/api/council/${encodeURIComponent(id)}/seats/${encodeURIComponent(seatId)}/prompts${query}`, { signal });
  },
  councilSpeechRows: (id: string, speechId: string, signal?: AbortSignal) => request<CouncilSpeechRows>(`/api/council/${encodeURIComponent(id)}/speeches/${encodeURIComponent(speechId)}/rows`, { signal }),
  councilExport: (id: string, body: CouncilExportRequest) => request<CouncilExportResult>(`/api/council/${encodeURIComponent(id)}/export`, { method: 'POST', body: JSON.stringify(body) }),

  modelChatTree: (sessionId: string, signal?: AbortSignal) =>
    request<ModelChatTreeSnapshot>(`/api/sessions/${encodeURIComponent(sessionId)}/chat/tree`, { signal }),
  updateModelChatConfig: (sessionId: string, patch: ModelChatConfigPatch) =>
    request<ModelChatTreeSnapshot>(`/api/sessions/${encodeURIComponent(sessionId)}/chat/config`, json('PATCH', patch)),
  sendModelChat: (sessionId: string, body: ModelChatSendRequest) =>
    request<{ snapshot: ModelChatTreeSnapshot; assistantIds: string[] }>(`/api/sessions/${encodeURIComponent(sessionId)}/chat/send`, json('POST', body)),
  stopModelChat: (sessionId: string, assistantId?: string) =>
    request<{ snapshot: ModelChatTreeSnapshot }>(`/api/sessions/${encodeURIComponent(sessionId)}/chat/stop`, json('POST', { ...(assistantId ? { assistantId } : {}) })),
  selectModelChatBranch: (sessionId: string, leafId: string) =>
    request<ModelChatTreeSnapshot>(`/api/sessions/${encodeURIComponent(sessionId)}/chat/branch`, json('POST', { leafId })),
  setModelChatTurnFlags: (sessionId: string, userId: string, flags: { pinned?: boolean; muted?: boolean }) =>
    request<ModelChatTreeSnapshot>(`/api/sessions/${encodeURIComponent(sessionId)}/chat/turns/${encodeURIComponent(userId)}`, json('PATCH', flags)),
  editModelChatAssistant: (sessionId: string, assistantId: string, text: string) =>
    request<ModelChatTreeSnapshot>(`/api/sessions/${encodeURIComponent(sessionId)}/chat/messages/${encodeURIComponent(assistantId)}`, json('PATCH', { text })),
  modelChatWire: (sessionId: string, assistantId: string, signal?: AbortSignal) =>
    request<ModelChatWireRecord>(`/api/sessions/${encodeURIComponent(sessionId)}/chat/wire/${encodeURIComponent(assistantId)}`, { signal }),
  modelChatStreamUrl: (sessionId: string): string =>
    withClientFeatures(`/api/sessions/${encodeURIComponent(sessionId)}/chat/stream`),
  openModelChatStream: (sessionId: string): EventSource =>
    new EventSource(withClientFeatures(`/api/sessions/${encodeURIComponent(sessionId)}/chat/stream`)),
  sessionRoom: (sessionId: string, signal?: AbortSignal) =>
    request<RoomSnapshot>(serverPath(`/api/sessions/${encodeURIComponent(sessionId)}/room`, serverOfObject(sessionId)), { signal }),
  sendRoomMessage: (sessionId: string, body: RoomSendRequest) =>
    request<RoomSendResponse>(serverPath(`/api/sessions/${encodeURIComponent(sessionId)}/room/send`, serverOfObject(sessionId)), json('POST', body)),
  cancelRoomTurn: (sessionId: string, turnId: string) =>
    request<{ turn: RoomTurn }>(serverPath(`/api/sessions/${encodeURIComponent(sessionId)}/room/turns/${encodeURIComponent(turnId)}/cancel`, serverOfObject(sessionId)), json('POST', {})),
  openRoomStream: (sessionId: string): EventSource =>
    new EventSource(withClientFeatures(serverPath(`/api/sessions/${encodeURIComponent(sessionId)}/room/stream`, serverOfObject(sessionId)))),
};

/** `GET /api/stats/export`. The body is a file, so this does not go through `request()`. */
export async function exportStats(query: string, format: 'csv' | 'json'): Promise<void> {
  const params = new URLSearchParams(query);
  params.set('format', format);
  const response = await fetch(`${API.stats}/export?${params}`, { credentials: 'same-origin', headers: { [CLIENT_FEATURES_HEADER]: CLIENT_FEATURES } });
  if (!response.ok) {
    let message = i18n._(msg`导出失败`);
    try {
      const payload = await response.json() as { error?: { message?: string } };
      if (payload.error?.message) message = payload.error.message;
    } catch { /* a non-JSON error body still fails the export */ }
    throw new Error(message);
  }
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  const named = /filename="?([^"]+)"?/.exec(response.headers.get('content-disposition') ?? '')?.[1];
  link.href = url;
  link.download = named || `riffet-stats.${format}`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

/** `POST /api/team/members/:id/export`: downloads the `.riffet-member` file; the result is how many credentials its memory lost. */
export async function exportTeamMember(id: string, body: Required<MemberExportRequest>): Promise<{ redactions: number }> {
  const response = await requestResponse(`/api/team/members/${encodeURIComponent(id)}/export`, json('POST', body));
  const blob = await response.blob();
  const disposition = response.headers.get('content-disposition') ?? '';
  const encoded = /filename\*=UTF-8''([^;]+)/.exec(disposition)?.[1];
  const named = encoded ? decodeURIComponent(encoded) : /filename="?([^";]+)"?/.exec(disposition)?.[1];
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = named || 'member.riffet-member';
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
  return { redactions: Number(response.headers.get('x-riffet-redactions')) || 0 };
}

export function statsStreamUrl(): string {
  return withClientFeatures(`${API.stats}/stream`);
}

export function councilStreamUrl(id: string): string {
  return withClientFeatures(`/api/council/${encodeURIComponent(id)}/stream`);
}

/** The lists stream of `serverId`, or of the entry server. */
export function listsStreamUrl(serverId?: string): string {
  return withClientFeatures(serverPath('/api/lists/stream', serverId));
}

/**
 * An attachment's address. Attachment ids are not in the lists, so one this browser did not upload is found through
 * the conversation or project it belongs to (`ownerId`).
 */
export function attachmentPath(id: string, ownerId?: string): string {
  return serverPath(`/api/attachments/${encodeURIComponent(id)}`, currentServer() ?? serverOfObject(id) ?? serverOfObject(ownerId));
}

/** Remembers where an attachment found through its owner lives, for the image loads that follow without one. */
function located<T>(id: string, ownerId: string | undefined, read: Promise<T>): Promise<T> {
  const server = currentServer() ?? serverOfObject(id) ?? serverOfObject(ownerId);
  return server ? read.then((value) => { locate([id], server); return value; }) : read;
}

/**
 * `api` with every call sent to `serverId` (docs/guide/multi-server.md §3.2); the entry server's own when absent.
 * For requests that name no object, such as a server's lists or a new conversation there; a request about a known
 * conversation, project or terminal finds its server by itself.
 */
export function apiFor(serverId: string | undefined): typeof api {
  if (!serverId) return api;
  return new Proxy(api, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === 'function' ? (...args: unknown[]) => withServer(serverId, () => (value as (...rest: unknown[]) => unknown).apply(target, args)) : value;
    },
  });
}

/** The project's Git status as a stream: one `status` event now and one each time it changes. */
export function gitStatusStreamUrl(projectId: string): string {
  return withClientFeatures(`/api/projects/${encodeURIComponent(projectId)}/git/stream`);
}

export function terminalSocketUrl(id: string): string {
  const url = new URL(serverPath(`/api/terminals/${encodeURIComponent(id)}/ws`), window.location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('features', CLIENT_FEATURES);
  url.searchParams.set('protocol', String(TERMINAL_NO_REPLIES_PROTOCOL));
  url.searchParams.set('streamMode', 'sync_paced');
  url.searchParams.set('initialClaim', '1');
  return url.toString();
}

/* URL builders for feature modules: the `/api/` literals stay here, routing is applied by `request`/`withClientFeatures`. */

export const markAssetUrl = (id: string): string => `${API.marks}/${encodeURIComponent(id)}/asset`;

/** Entry-server avatar style preview; styles are C-class appearance and stay on the entry. */
export function avatarStylePreviewUrl(style: string, seed: string, colors: { ink?: string; paper?: string }, previewName?: string): string {
  const query = new URLSearchParams({ seed });
  if (colors.ink) query.set('ink', colors.ink);
  if (colors.paper) query.set('paper', colors.paper);
  if (previewName?.trim()) query.set('name', previewName.trim());
  return `/api/owner/avatar-styles/${style.split('/').map(encodeURIComponent).join('/')}/preview?${query}`;
}

export const pluginCommandUrl = (pluginId: string, name: string): string =>
  `/api/integrations/${encodeURIComponent(pluginId)}/commands/${encodeURIComponent(name)}`;

/** A plugin package's bundled entry file; `version` is the integrity digest or recorded version pin. */
export function pluginEntryFileUrl(pluginId: string, path: string, version?: string): string {
  const encodedPath = path.split('/').map(encodeURIComponent).join('/');
  return `/api/integrations/${encodeURIComponent(pluginId)}/files/${encodedPath}${version ? `?v=${encodeURIComponent(version)}` : ''}`;
}

export const sessionShareUrl = (sessionId: string): string => `/api/sessions/${encodeURIComponent(sessionId)}/share`;
export const shareRecordUrl = (id: string): string => `/api/shares/${encodeURIComponent(id)}`;
export function shareCapabilityUrl(fresh = false, publisher?: string): string {
  const query = new URLSearchParams();
  if (fresh) query.set('fresh', 'true');
  if (publisher) query.set('publisher', publisher);
  return `/api/shares/capability${query.size ? `?${query}` : ''}`;
}
export const sharesListUrl = (): string => '/api/shares';

export const tasksListUrl = (projectId: string, limit: number): string =>
  `/api/tasks?projectId=${encodeURIComponent(projectId)}&limit=${limit}`;
export const tasksListByPluginUrl = (pluginId: string, limit: number): string =>
  `/api/tasks?pluginId=${encodeURIComponent(pluginId)}&limit=${limit}`;
// `/api/tasks` is outside the object-path table, so id routes pin the task's own server explicitly.
export const taskUrl = (id: string): string => serverPath(`/api/tasks/${encodeURIComponent(id)}`, serverOfObject(id));
export const taskCreateUrl = (projectId: string): string => serverPath('/api/tasks', serverOfObject(projectId));
export const taskCancelUrl = (id: string): string => serverPath(`/api/tasks/${encodeURIComponent(id)}/cancel`, serverOfObject(id));
export const taskLogUrl = (id: string, from: number, limit: number): string =>
  serverPath(`/api/tasks/${encodeURIComponent(id)}/log?from=${from}&limit=${limit}`, serverOfObject(id));
export const taskArtifactUrl = (id: string, artifactId: string): string =>
  serverPath(`/api/tasks/${encodeURIComponent(id)}/artifacts/${encodeURIComponent(artifactId)}`, serverOfObject(id));
export const projectTaskActionsUrl = (projectId: string): string =>
  `/api/projects/${encodeURIComponent(projectId)}/task-actions`;

export const sessionOutlineUrl = (id: string, lane: string): string =>
  `/api/v3/sessions/${encodeURIComponent(id)}/outline?lane=${encodeURIComponent(lane)}`;
export const sessionRunsUrl = (id: string): string => `/api/sessions/${encodeURIComponent(id)}/runs`;
export function sessionTimelineUrl(id: string, query: { lane: string; from: number; rows: number; budget: number }): string {
  const params = new URLSearchParams({ lane: query.lane, from: String(query.from), rows: String(query.rows), budget: String(query.budget) });
  return `/api/v3/sessions/${encodeURIComponent(id)}/timeline?${params}`;
}
export const sessionTurnSummaryUrl = (id: string, turn: string): string =>
  `/api/sessions/${encodeURIComponent(id)}/turns/${encodeURIComponent(turn)}/summary`;
export const sessionMediaUrl = (id: string, path: string): string =>
  withClientFeatures(`/api/sessions/${encodeURIComponent(id)}/media?path=${encodeURIComponent(path)}`);

/** The same routed stream over a WebSocket. A cached workbench can open before fresh negotiation. */
export function streamSocketUrl(path: string, feature: 'sync-v3-ws' | 'git-status-ws'): string | undefined {
  const server = routedServerId(path);
  const supported = server ? linkedSupports(server, feature) : entryFeatures?.includes(feature);
  if (supported === false) return undefined;
  return socketUrl(path);
}

function socketUrl(path: string): string {
  const url = new URL(path, window.location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

/** The lists stream over WebSocket, the upgrade form of `listsStreamUrl`. */
export function listsSocketUrl(serverId?: string): string {
  return socketUrl(listsStreamUrl(serverId));
}

/** The entry workbench appearance command channel (C-class, entry-local). */
export function workbenchAppearanceSocketUrl(): string {
  const url = new URL('/api/workbench/appearance', window.location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

/** WebSocket URL for a plugin's per-session channel, routed to the session's server with client capabilities. */
export function pluginChannelSocketUrl(pluginId: string, name: string, sessionId: string): string {
  const route = `${PLUGIN_CHANNEL_ROUTE(pluginId, name)}?sessionId=${encodeURIComponent(sessionId)}`;
  const url = new URL(withClientFeatures(serverPath(route, serverOfObject(sessionId))), window.location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

/** Opens an EventSource through the request layer; the global is read at call time so tests can stub it. */
export function openEventSource(url: string, options?: EventSourceInit): EventSource {
  return options === undefined ? new EventSource(url) : new EventSource(url, options);
}

/** Opens a WebSocket through the request layer; `protocols` is passed through unchanged. */
export function openWebSocket(url: string | URL, protocols?: string | string[]): WebSocket {
  return protocols === undefined ? new WebSocket(url) : new WebSocket(url, protocols);
}

async function requireReferenceProtocol(input: Pick<NativeMessageInput, 'references'>, server?: string): Promise<void> {
  if (!input.references?.length) return;
  let supported = server ? linkedReferenceSupport(server) : entryFeatures?.includes('session-references-v1');
  if (supported === undefined) {
    try {
      const data = await apiFor(server).bootstrap();
      supported = data.protocol?.features.includes('session-references-v1') ?? false;
    }
    catch (error) {
      // Only negotiation was read: no submission crossed the transport boundary.
      throw new HttpError(409, error instanceof Error ? error.message : i18n._(msg`服务器版本过旧，请更新后重试`), 'REFERENCE_PREFLIGHT_FAILED', { accepted: false });
    }
  }
  if (!supported) throw new HttpError(409, i18n._(msg`服务器版本过旧，请更新后重试`), 'FEATURE_REQUIRED', { accepted: false });
}

function extensionUrl(scope: ExtensionContext, suffix = ''): string {
  const params = new URLSearchParams({ profileId: scope.profileId });
  if (scope.projectId) params.set('projectId', scope.projectId);
  return `/api/backends/${encodeURIComponent(scope.backendId)}/extensions${suffix}?${params}`;
}
