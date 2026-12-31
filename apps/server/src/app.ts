import { createHash, randomUUID } from 'node:crypto';
import { awakeClock, eventLoopBusy, setCpuPressured, startLoopHealth } from './loop-health.js';
import { closeCompatSignals, configureCompatSignals } from './compat-signals.js';
import { LAUNCHED_BY, SERVER_BUILD, SERVER_VERSION } from './version.js';
import Fastify, { type FastifyRequest } from 'fastify';
import websocket from '@fastify/websocket';
import { existsSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { homedir, hostname } from 'node:os';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { encodingFor, registerWebAssets, WorkbenchDocumentProofs } from './static-assets.js';
import { registerMathAssets } from './math-assets.js';
import { createDiagramAssets, registerDiagramAssets } from './diagram-assets.js';
import { registerContentPreview } from './previews/content.js';
import { registerPluginViewFrame } from './plugins/view-frame.js';
import { applyProcessEnvironment, expandHome } from './environment.js';
import { isWithinCanonicalSync } from '@riffet/plugin-api/kit';
import { Store } from './store.js';
import { isPrivateMemberInteractiveSession } from './session-audience.js';
import { startWalCheckpoints } from './wal-checkpoint.js';
import { configureExecWorker, execWorkerStats, trimExecWorker } from './exec.js';
import { ServerCacheRegistry } from './memory/cache-registry.js';
import { SystemPressureMonitor } from './memory/pressure-monitor.js';
import { type ServerProfile } from './memory/profile.js';
import { resolveServerResourcePolicy, toResourcePolicySummary, type HostCapacity, type ServerResourcePolicy } from './memory/resource-policy.js';
import { memoryPressure } from './native/agent-processes.js';
import { configurePreviews, previewCache } from './previews/index.js';
import { startIntegrityCheck } from './storage/integrity.js';
import { Auth, FILE_SITE_ROUTE, apiRoutePath, isApiRequest, proxiedRequest } from './auth.js';
import { AppError } from './errors.js';
import { executionOfLifecycle, lifecycleOf } from './store/run-lifecycle.js';
import { ACTIVE_SESSION_STATES } from './store/shared.js';
import { createActiveWorkbenchRunResolver, createControlCapabilityTracker, createCouncilService, createNativeInputReader, createPluginAgentHostFactory, createRequestAccessHelpers, linkOrigin, runStateIs, startAppMaintenance } from './app-wiring.js';
import { clearAuxiliaryAuthCache, completeForPlugin, pluginModelTargets, resolveAuxiliaryModel, streamForPlugin, type GatewayProfiles } from './auxiliary/models.js';
import { AuxiliaryStats } from './stats/auxiliary.js';
import { PlanFileWriter } from './native/plan-files.js';
import { TerminalService } from './terminal/index.js';
import { TitleService } from './titles/service.js';
import { ConversationRulesService } from './conversation-rules/service.js';
import { backendIdOf } from './session-identity.js';
import { WorkspaceService } from './workspace/index.js';
import { GitService } from './git/index.js';
import { instanceSettingsRead, instanceSettingCommand } from './settings/assistant.js';
import { agentDefaultsRead, agentDefaultsCommand } from './settings/assistant-agent-defaults.js';
import { sharedThemeRead, sharedThemeCommand, webThemeRead } from './themes/assistant.js';
import { SettingsService } from './settings/index.js';
import { ThemeService } from './themes/index.js';
import { codexGeneratedImageHomes, migratePluginStorage } from './compat.js';
import { SessionLock } from './agent-host/session-lock.js';
import { NativeDispatcher } from './native/dispatch.js';
import { renderChannelInput } from './native/channel-input.js';
import { buildSessionControlSnapshot } from './native/control.js';
import { streamedStops } from './native/stop-receipt.js';
import { defaultBackendForClient, effectiveSettingsForClient, registerProjectVisibilityHook, registerSessionVisibilityHook } from './native/client-features.js';
import { ClientLogs } from './clientLogs.js';
import { ServiceMonitor } from './monitor.js';
import { AgentReclaimer } from './native/reclaim.js';
import { TerminalHolds } from './native/terminal-hold.js';
import { isTempStateDir, sweepOrphanMuxDaemons } from './terminal/orphans.js';
import { muxExecutable } from './terminal/mux-bin.js';
import { ExternalSessions } from './native/external-sessions.js';
import { registerExternalSessionRoutes } from './routes/external-sessions.js';
import { setAppServerOwner } from './backends/shared/codex-app-server.js';
import { CodexBackendAdapter } from './backends/codex/index.js';
import { workspaceObserver } from './backends/shared/workspace-observer.js';
import { sessionFileSnapshots } from './backends/shared/file-snapshots.js';
import { OUTPUT_BUDGET, SERVER_BUDGET, VIRTUAL_SCREEN_BUDGET } from '../../../packages/contracts/src/budgets.js';
import { traexFlavor } from './backends/codex/flavors.js';
import { ClaudeBackendAdapter } from './backends/claude/index.js';
import { DshBackendAdapter } from './backends/dsh/index.js';
import { PiBackendAdapter } from './backends/pi/index.js';
import { ChatBackendAdapter } from './backends/chat/index.js';
import { QuickChatSweeper, quickChatProject } from './chat/quick-chat.js';
import { NativeBackendRegistry } from './backends/registry.js';
import { PluginBackends } from './backends/plugin-backends.js';
import { NativeBackendService } from './backends/service.js';
import { LiveTranscriptIndex } from './search/live-index.js';
import { isNativeBackendId } from './backends/registry.js';
import { StatsBackfill } from './stats/backfill.js';
import { StatsLedger } from './stats/ledger.js';
import { registerStatsRoutes } from './stats/routes.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerBackendRoutes } from './routes/backends.js';
import { registerProjectRoutes } from './routes/projects.js';
import { patchSession, registerSessionRoutes } from './routes/sessions.js';
import { registerChatRoutes } from './routes/chat.js';
import { registerBrowserDiagnosticsRoutes } from './routes/browser-diagnostics.js';
import { registerMarkRoutes } from './routes/marks.js';
import { registerWorkItemRoutes } from './routes/work-items.js';
import { registerTeamRoutes } from './routes/team.js';
import { registerPluginApprovalRoutes } from './routes/plugin-approvals.js';
import { taskPart } from './prompts/index.js';
import { PluginApprovals } from './plugins/approvals.js';
import { AssistantBoard, Supervision, Verification, WorkItemService, type AssistantWork } from './work-items/index.js';
import { globalUserProfilePath } from './assistant/home.js';
import { AssistantStanding } from './assistant/standing.js';
import { AgentTeamService, LEGACY_DEFAULT_MEMBER_ID } from './assistant/team.js';
import { AssistantRuns } from './assistant/runs.js';
import { AssistantDelegations } from './assistant/delegations.js';
import { WEBHOOK_ROUTE, WebhookEndpoints, webhooksRead } from './assistant/webhooks.js';
import { createAssistantWorkbenchQueries, workbenchReads } from './assistant/workbench-queries.js';
import { assistantEventsRead } from './assistant/plugin-events.js';
import { syncPluginPacks } from './assistant/plugin-packs.js';
import { MemberMemoryService } from './assistant/member-memory.js';
import { Consolidation } from './assistant/consolidation.js';
import { briefLanguage } from './orchestration/brief.js';
import { nextCronTime, parseCron } from './orchestration/cron.js';
import { assistantSearch } from './search/assistant-search.js';
import { registerShareRoutes } from './routes/shares.js';
import { ShareService } from './shares/service.js';
import { SessionDeletion } from './session-deletion.js';
import { registerSessionDeletionRoutes } from './routes/session-deletion.js';
import { registerNativeRoutes } from './routes/native.js';
import { registerTerminalRoutes } from './routes/terminals.js';
import { registerDictationRoutes } from './routes/dictation.js';
import { registerVoiceRoutes } from './routes/voice.js';
import { registerChangesRoutes } from './routes/changes.js';
import { registerWorkspaceRoutes } from './routes/workspace.js';
import { registerOcrRoutes } from './routes/ocr.js';
import { registerUrlTitleRoutes } from './routes/url-title.js';
import { closeImageOcr, imageOcrCache } from './previews/image-ocr.js';
import { changesTransport } from './workspace/index-client.js';
import { ChangesClient, changesExecutable } from './changes/client.js';
import { registerGitRoutes } from './routes/git.js';
import { registerOrchestrationRoutes } from './routes/orchestration.js';
import { OrchestrationService } from './orchestration/service.js';
import { CONTEXT_LIMITS } from './context-references/input.js';
import { SessionReferenceService } from './context-references/service.js';
import { SessionCommands } from './orchestration/session-commands.js';
import { registerSettingsRoutes } from './routes/settings.js';
import { registerSecretRoutes } from './routes/secrets.js';
import { registerWebhookRoutes } from './routes/webhooks.js';
import { registerThemeRoutes } from './routes/themes.js';
import { registerExtensionRoutes } from './routes/extensions.js';
import type { Plugin } from '@riffet/plugin-api';
import { PluginRegistry } from './plugins/registry.js';
import { modelSourceRole, modelSourceSupportsProtocols, provideModelSources } from './backends/shared/model-source.js';
import { registerPluginRoutes } from './plugins/routes.js';
import { TaskService } from './tasks/service.js';
import { registerTaskRoutes } from './tasks/routes.js';
import { isOpen } from './tasks/store.js';
import { registerCommandRoutes } from './plugins/commands.js';
import { registerQueryRoutes } from './plugins/queries.js';
import { AppearanceService } from './appearance/index.js';
import { attentionRead } from './work-items/assistant-tools.js';
import { SessionQuestions } from './work-items/questions.js';
import { canSessionAskUser } from './session-audience.js';
import { CapabilityCatalog } from './riffet-mcp/capability-catalog.js';
import { WorkbenchAppearance } from './riffet-mcp/workbench-appearance.js';
import { registerWorkbenchAppearanceRoutes } from './routes/workbench-appearance.js';
import { registerAppearanceRoutes } from './appearance/routes.js';
import { OwnerService } from './owner/index.js';
import { registerOwnerRoutes } from './owner/routes.js';
import { registerUpdateRoutes } from './routes/update.js';
import { registerServiceRoutes } from './routes/service.js';
import { TimelineService } from './timeline/service.js';
import { SessionMedia } from './timeline/media.js';
import { TurnSummaryService } from './turn-summary/service.js';
import { TranscriptIngest } from './sync/ingest.js';
import { journalSentInputs } from './sync/sent-input.js';
import { JournalFeed, latestEvents } from './journal/feed.js';
import { DispatchFeed } from './backends/dispatch-feed.js';
import { SyncService } from './sync/service.js';
import { registerSyncRoutes } from './routes/sync.js';
import { registerTraceRoutes } from './routes/trace.js';
import type { RouteDeps } from './routes/deps.js';
import { AGENT_PROCESS_BUDGET, ASSISTANT_BUDGET, CODE_INDEX_BUDGET, defaultQuickChatPresets, PROTOCOL_INFO, SETTING_DEFAULTS, isAssistantBackend, memberChoice, titleTemplateKeepsTitle, workItemAgentChoice, type SecurityActor } from '../../../packages/contracts/src/index.js';
import { normalizeAppLocale, requestLocale } from './locale.js';
import { TaskWorkspaceService } from './task-workspaces/index.js';
import { RiffetMcpCredentials } from './riffet-mcp/credentials.js';
import { NoticeLog } from './riffet-mcp/notices.js';
import { openLinkedChannel } from './plugins/linked-channel.js';
import { RiffetMcpService, serverGroupIds } from './riffet-mcp/service.js';
import { RemoteJobDelivery, type RemoteJobSessionDeliveryState } from './riffet-mcp/remote-delivery.js';
import { DeviceChannel } from './riffet-mcp/devices.js';
import { T2Bridge } from './riffet-mcp/t2-bridge.js';
import { MediaHub } from './riffet-mcp/media-hub.js';
import { createPluginDevicesHost } from './riffet-mcp/plugin-devices-host.js';
import { DeviceAdb, type AdbRunner } from './riffet-mcp/adb.js';
import { registerDeviceRoutes } from './routes/devices.js';
import { registerDeviceMediaRoutes } from './routes/devices-media.js';
import { ApnsClient, type ApnsTransport } from './push/apns.js';
import { PushService, type PushTiming } from './push/service.js';
import { LINKED_PUSH_ROUTE, LinkedPush } from './push/linked.js';
import { registerPushRoutes } from './push/routes.js';
import { readServerId } from './server-id.js';
import { LinkService } from './links/service.js';
import { RemoteJobManager } from './links/remote-jobs.js';
import { RemoteShellSessionManager } from './links/remote-shell-sessions.js';
import { RemoteInfoService } from './links/remote-info.js';
import { linkPolicy, withoutSecretHints } from './links/policy.js';
import { RoutePatterns, routeAccess } from './access/capabilities.js';
import { grantsForLink } from './access/grants.js';
import { SecurityAudit } from './access/audit.js';
import { acceptTlsOnSamePort, loadServerTlsIdentity } from './access/tls.js';
import { linkOfRequest, linkWebOfRequest } from './links/socket.js';
import { LINK_TUNNEL_ROUTE, registerLinkRoutes } from './routes/links.js';
import { registerRemoteSshRoutes } from './routes/remote-ssh.js';
import { ChannelService, channelProvider } from './channels/service.js';
import type { ChannelProvider } from './channels/types.js';
import type { StartupPhase } from './server-log.js';
import { registerChannelRoutes } from './channels/routes.js';
import { registerMailRoutes } from './mail/routes.js';
import { CORE_MAIL_APPROVAL_PLUGIN_ID, MailService } from './mail/service.js';
import { createMailAgentTools } from './mail/tools.js';
import type { MailAgentTools } from './riffet-mcp/mail-tools.js';
import { registerCodeHostingRoutes } from './code-hosting/routes.js';
import { CORE_CODE_HOSTING_APPROVAL_PLUGIN_ID, CodeHostingService } from './code-hosting/service.js';
import { createCodeHostingAgentTools } from './code-hosting/tools.js';
import type { CodeHostingAgentTools } from './riffet-mcp/code-hosting-tools.js';
import { RIFFET_MCP_HTTP_ROUTE, RIFFET_MCP_ROUTE, registerRiffetMcpRoutes } from './routes/riffet-mcp.js';
import { WorkflowService } from './workflows/service.js';
import { registerWorkflowRoutes } from './routes/workflows.js';
import { resultReady, turnState } from './agent-calls/state.js';
import { AgentCallService } from './agent-calls/service.js';
import { RoomService } from './room/service.js';
import { SessionMessageService } from './session-messages/service.js';
import { registerAgentCallRoutes } from './routes/agent-calls.js';
import { registerRoomRoutes } from './routes/room.js';
import { registerCouncilRoutes } from './routes/council.js';

export interface AppOptions { stateDir?:string; cliPath?:string; host?:string; token?:string; auth?:boolean; allowedHosts?:string[]; webRoot?:string; logger?:boolean; instanceId?:string;
  /** Networks whose traffic is already encrypted (a WireGuard or corporate VPN subnet); browsers there count as on an encrypted connection (docs/TRANSPORT-SECURITY.md §4). */
  trustedNetworks?:string[];
  /** Runtime memory profile: `full` (default hub) or `lite` (low-footprint peer node). */
  profile?:ServerProfile;
  /** Overrides hardware probing for `ServerResourcePolicy`; tests only. */
  hostCapacity?:HostCapacity;
  /** Pre-resolved resource policy (`HostTier` × `ServerProfile`); tests only. */
  resourcePolicy?:ServerResourcePolicy;
  /** The trusted launcher may provide the system Documents directory; saved settings win. */
  taskWorkspaceDefaultRoot?:string;
  /** CPU-profile severe event-loop stalls into `<stateDir>/diagnostics`; only the served daemon does. */
  profileStalls?:boolean;
  /** Whether the reclaimer may inspect other instances' `riffet-mux` daemons. Isolated instances clean up their own socket directory. */
  sweepHostMux?:boolean;
  /** Defaults to the built-in list (docs/PLUGIN_ARCHITECTURE.md). */
  plugins?:readonly Plugin[];
  /** The port the server will listen on, known before it does: an installed package's process may not connect to it (docs/PLUGIN_ARCHITECTURE.md "执行位置"). */
  port?:number;
  /** Replaces the process runner behind the device adb shortcut; tests only. */
  adbRunner?:AdbRunner;
  /** Replaces the APNs connection and the push delays; tests only. */
  push?:{transport?:ApnsTransport;retryDelaysMs?:number[];timing?:PushTiming};
  /** Replaces the built-in IM providers (docs/design/channels.md); tests only. */
  channelProviders?:ChannelProvider[];
  /** Told as start-up enters each phase, so the served daemon can log where a slow start is. */
  onStartupPhase?:(phase:StartupPhase)=>void; }
export async function createApp(options: AppOptions = {}) {
  const profile:ServerProfile=options.profile??'full';
  const resourcePolicy=options.resourcePolicy??resolveServerResourcePolicy({profile,...(options.hostCapacity?{capacity:options.hostCapacity}:{})});
  const profileBudget=resourcePolicy.server;
  const lite=profile==='lite';
  configurePreviews(resourcePolicy.preview);
  const defaultStateDir=resolve(join(homedir(),'.local/share/riffet'));
  if(process.env.VITEST){
    const raw=options.stateDir?.trim();
    if(!raw||isWithinCanonicalSync(defaultStateDir,raw)){
      throw new Error('createApp requires an explicit non-default stateDir under Vitest');
    }
  }
  const stateDir=resolve(options.stateDir??defaultStateDir);
  await mkdir(stateDir,{recursive:true,mode:0o700});
  migratePluginStorage(stateDir);
  configureCompatSignals(stateDir);
  setAppServerOwner(createHash('sha256').update(stateDir).digest('hex').slice(0,12));
  // Resolve the daemon's environment before anything reads it: settings fall back to process.env,
  // and a backend CLI is resolved against PATH.
  options.onStartupPhase?.('environment');
  await applyProcessEnvironment({stateDir});
  configureExecWorker({idleMs:profileBudget.execWorkerIdleMs});
  const legacyCliPath=options.cliPath??process.env.RIFFET_CLI??'cursor-agent';
  // A config that is about to be saved is checked by the driver of the backend it belongs to.
  const settings:SettingsService=new SettingsService({cliPath:legacyCliPath,stateDir,modelSourceRole,validateGateway:config=>nativeBackends.catalog.validateGateway(config),profileRules:backendId=>nativeBackends.catalog.profileRules(backendId),validateProfileConfig:(backendId,config)=>nativeBackends.catalog.validateProfileConfig(backendId,config),consumesModelSources:(backendId,source)=>{const consumes=nativeBackends.catalog.consumesProtocols(backendId);return source?modelSourceSupportsProtocols(source,consumes):consumes.length>0;}});
  const themes=new ThemeService({stateDir});
  const owner=new OwnerService({stateDir,avatarStyles:()=>plugins});
  options.onStartupPhase?.('databases');
  const store=new Store(join(stateDir,'workbench.db'),{profile}); store.recoverInterruptedRuns();
  // 会话标题规则 (docs/SESSION-TITLES.md): read on every session write, so kept as of the last save rather than read from disk.
  const titleRuleConfig=(value:import('../../../packages/contracts/src/index.js').AppSettings)=>({rules:value.titleRules,timeZone:value.assistant?.timeZone});
  let titleRules=titleRuleConfig(settings.getSettings());
  store.configureTitleRules(()=>titleRules);
  store.refreshDisplayTitles();
  // Checkpoints of all three write-ahead logs run on one worker thread (full) or inline when idle (lite).
  const stopWalCheckpoints=startWalCheckpoints(
    store.layout
      ? [{ db: store.db, path: store.layout.control }, { db: store.journalDb, path: store.layout.journal }, { db: store.derivedDb, path: store.layout.derived }]
      : [{ db: store.db, path: store.path }],
    undefined,
    { mode: lite ? 'inline' : 'worker', idleMs: profileBudget.walWorkerIdleMs },
  );
  // The two databases that cannot be rebuilt are scanned once in a worker after start; skipped in lite mode.
  const cancelIntegrityCheck=startIntegrityCheck(stateDir,{enabled:store.layout!==undefined && !lite});
  const contextReferences:SessionReferenceService=new SessionReferenceService(store,stateDir,(id,maxBytes,signal):Promise<import('../../../packages/contracts/src/index.js').NativeWorkbenchEvent[]|undefined>=>nativeBackends.contextTranscript(id,maxBytes,signal),(id)=>nativeBackends.isModelChat(id));
  const taskWorkspaces=new TaskWorkspaceService({store,settings,stateDir,defaultRoot:options.taskWorkspaceDefaultRoot??process.env.RIFFET_TASK_WORKSPACE_ROOT,
    deniedRoots:()=>[
      ...backendRegistry.list().flatMap(driver=>nativeBackends.catalog.profileSettings(driver.id).profiles.flatMap(profile=>profile.configDir?[resolve(expandHome(profile.configDir))]:[])),
      ...['CODEX_HOME','TRAE_HOME','TRAECLI_HOME','CURSOR_CONFIG_DIR','RIFFET_CONFIG_DIR'].flatMap(key=>process.env[key]?.trim()?[resolve(expandHome(process.env[key]!.trim()))]:[]),
    ],isModelChat:id=>nativeBackends.isModelChat(id)});
  // Spaces were removed in 0.6.0; the database migration drops their tables, and these files have no reader left.
  await Promise.all([
    rm(join(stateDir,'space-assets'),{recursive:true,force:true}).catch(()=>undefined),
    rm(join(stateDir,'space-credentials'),{recursive:true,force:true}).catch(()=>undefined),
  ]);
  // What the journal's logs gain, read back as native events for the dispatcher, the index and statistics (sync v3).
  const journalFeed=new JournalFeed(store.journal);
  const stats=new StatsLedger(store);
  const auxiliaryStats=new AuxiliaryStats(store.db,{onChanged:()=>stats.notifyChanged()});
  const recordAuxiliaryCall=(entry:import('./auxiliary/telemetry.js').AuxiliaryCallRecord)=>auxiliaryStats.record(entry);
  const auth=new Auth(stateDir,options,id=>linksRef?.webLoginGrant(id));
  const securityAudit=new SecurityAudit(stateDir);
  // This server's TLS identity (docs/TRANSPORT-SECURITY.md §2); apps pin its fingerprint from the pairing code.
  const serverTls=loadServerTlsIdentity(stateDir,hostname().replace(/\.local$/i,'').slice(0,64)||'Riffet');
  // Each conversation's Riffet MCP server (docs/DEVICES.md §2): built before the backends, whose launches carry it.
  const riffetMcpCredentials=new RiffetMcpCredentials(store,stateDir);
  const notices=new NoticeLog(store);
  const ownerLocale=()=>settings.getSettings().assistant?.locale;
  // docs/TASK-BOARD.md §7: what a conversation outside a task asks the owner (`ask_user`). The answer reopens a background
  // run's archived conversation before it goes in; a run's question is its push.
  const questions=new SessionQuestions({db:store.db,
    format:(question,answer)=>taskPart(briefLanguage([question.text,answer],{ownerLocale:ownerLocale()}),'answer',{question:question.text,answer}),
    send:async(sessionId,text,commandId)=>{
      if(store.getSession(sessionId).archivedAt)await patchSession(deps,sessionId,{archived:false});
      // Reopened right before the message goes in (synchronously), so a sweep in between cannot end the run again.
      assistantRuns?.reopen(sessionId);
      orchestration.message(sessionId,text,commandId);
    },
    opened:question=>{void push.notice(question.sessionId,question.text,`question-${question.id}`).catch(()=>undefined);}});
  questions.prune(id=>{try{const session=store.getSession(id);return !session.archivedAt&&canSessionAskUser(session);}catch{return false;}});
  store.onRunChanged(run=>{if(runStateIs(run,'app.questions.queued','queued')||runStateIs(run,'app.questions.running','running'))questions.noteMessage(run.sessionId,run.commandId,Date.parse(run.createdAt));});
  riffetMcpCredentials.prune(id=>{try{return !store.getSession(id).archivedAt;}catch{return false;}});
  let orchestrationRef:OrchestrationService|undefined;
  let nativeBackendsRef:NativeBackendService|undefined;
  let dispatchRef:NativeDispatcher|undefined;
  // Remote Execution 2.0 (docs/REMOTE-EXEC.md): target-side job host and environment info, plus the entry-side
  // SSE completion delivery. `linksRef`/`orchestrationRef`/`nativeBackendsRef`/`dispatchRef` are assigned further
  // down; the closures read them lazily.
  const remoteJobs=new RemoteJobManager({stateDir, muxBin: muxExecutable()});
  const remoteShells=new RemoteShellSessionManager({stateDir, muxBin: muxExecutable()});
  const remoteInfo=new RemoteInfoService({
    capabilities: [
      'exec-jobs-v1',
      'file-transfer-v1',
      'dir-sync-v1',
      ...(remoteJobs.supportsPty() ? ['pty-jobs-v1' as const] : []),
    ],
  });
  const remoteDelivery=new RemoteJobDelivery({
    links:()=>linksRef,
    isSessionAllowed:(sessionId,serverId)=>{
      try { return (store.getSession(sessionId).toolGroups??[]).includes(`server:${serverId}`); }
      catch { return false; }
    },
    sessionState:(sessionId):RemoteJobSessionDeliveryState=>{
      let session:import('../../../packages/contracts/src/index.js').Session;
      try { session=store.getSession(sessionId); } catch { return 'unavailable'; }
      if(session.archivedAt||session.kind!=='native')return 'unavailable';
      const activeRuns=store.listActiveRuns(sessionId);
      const active=ACTIVE_SESSION_STATES.has(session.state)||activeRuns.length>0;
      if(!active)return 'idle';
      if(session.state==='waiting'||session.state==='cancelling')return 'busy';
      if(activeRuns.some(item=>lifecycleOf(item)?.ingress.kind==='unconfirmed_blocking'))return 'busy';
      const status=nativeBackendsRef?.status(sessionId);
      if(!status||status.interaction||status.phase==='attention'||!status.activeTurn)return 'busy';
      return 'steerable';
    },
    deliverSteer:async(sessionId,text,commandId)=>{
      if(!orchestrationRef)return {status:'unavailable'};
      const attempt=await orchestrationRef.steer(sessionId,text,commandId);
      if(attempt.status==='steered')return {status:'steered'};
      if(attempt.status==='queued')return {status:'queued'};
      if(attempt.status==='failed')return {status:'failed'};
      return {status:'unavailable',reason:attempt.reason};
    },
    deliver:(sessionId,text,commandId)=>{ orchestrationRef?.message(sessionId,text,commandId); },
    cancelQueued:(sessionId,commandIds)=>{
      if(!dispatchRef)return;
      for(const commandId of commandIds){
        const existing=store.findRunByCommand(sessionId,commandId);
        if(!existing)continue;
        const ingress=lifecycleOf(existing)?.ingress.kind;
        if(ingress!=='queued'&&ingress!=='preparing')continue;
        try { dispatchRef.cancel(sessionId,existing.id); }
        catch(error){
          if(error instanceof AppError&&(error.code==='RUN_ALREADY_DISPATCHED'||error.code==='RUN_NOT_FOUND'))continue;
          throw error;
        }
      }
    },
    log:(message,fields)=>console.warn(`[riffet] ${message}`,fields??{}),
  });
  const stopWatchingRemoteDeliveryRuns=store.onRunChanged(run=>{
    const life=lifecycleOf(run);
    const execution=life?executionOfLifecycle(life):undefined;
    const stoppedByUser=Boolean(
      (execution?.kind==='settled'&&execution.finality==='authoritative'&&execution.by==='user_stop')
      ||(life?.ingress.kind==='unconfirmed_released'&&life.ingress.proof==='stop_confirmed'),
    );
    if(stoppedByUser){
      const stoppedAt=execution?.kind==='settled'?execution.at:run.native?.timings?.interruptedAt;
      remoteDelivery.onUserStop(run.sessionId,run.id,stoppedAt);
    }
    remoteDelivery.onSessionChanged(run.sessionId);
  });
  const stopWatchingRemoteDeliveryState=store.onSessionState(session=>{
    remoteDelivery.onSessionChanged(session.id);
  });
  // A save from the workbench is the user's edit: a command running meanwhile does not claim the file.
  const changesBin=changesExecutable();
  const ephemeral=isTempStateDir(stateDir);
  const { idleExitMs: changesIdleExitMs, ...changesBudgets } = resourcePolicy.changes;
  const changes=changesBin?new ChangesClient(changesTransport(stateDir,changesBin,{ephemeral,idleExitMs:changesIdleExitMs,budgets:changesBudgets}),{ephemeral,maxPending:resourcePolicy.changes.maxPending}):undefined;
  const workspace=new WorkspaceService({stateDir,ephemeral,resourcePolicy,projects:()=>store.listProjects(),noteWrite:file=>workspaceObserver(stateDir).noteEdit(file)});
  void workspace.writes.prune().catch(()=>undefined);
  // Paired devices' calls and leases (docs/DEVICES.md §3); leases follow the scheduler's wake-ups.
  const devices=new DeviceChannel({store,auth,workspace,pendingWakeups:()=>orchestrationRef?.pendingWakeups()??[],tlsFingerprint:serverTls.fingerprint});
  const adb=new DeviceAdb(options.adbRunner?{runner:options.adbRunner,locate:()=>'adb'}:{});
  let workItemsRef:WorkItemService|undefined;
  let assistantRef:AssistantBoard|undefined;
  let assistantWork:AssistantWork|undefined;
  let assistantDelegationsRef:AssistantDelegations|undefined;
  // Made below the routes' dependencies, which reach them through these.
  let reclaimerRef:AgentReclaimer|undefined;
  let memberMainRef:((memberId:string)=>string|undefined)|undefined;
  const workbenchAppearance=new WorkbenchAppearance(auth);
  const documentProofs=new WorkbenchDocumentProofs(store);
  const stopWatchingAppearance=store.onRunChanged(run=>{
    // A steer introduces another message into an existing turn. Its origin cannot inherit the owner's target.
    if((lifecycleOf(run)?lifecycleOf(run)!.role==='steer':run.native?.intent==='steer') && run.native?.ownerRunId) workbenchAppearance.release(run.native.ownerRunId);
    if(runStateIs(run,'app.workbenchAppearance.ended','ended')) workbenchAppearance.release(run.id);
  });
  // Agent calls (docs/AGENT-CALLS.md) need the orchestration and the timeline made further down; the MCP tools and delivery reach them through this.
  let workflowsRef:WorkflowService|undefined;
  let agentCallsRef:AgentCallService|undefined;
  let roomRef:RoomService|undefined;
  let sessionMessagesRef:SessionMessageService|undefined;
  let channelsRef:ChannelService|undefined;
  let mailRef:MailService|undefined;
  let mailToolsRef:MailAgentTools|undefined;
  let codeHostingRef:CodeHostingService|undefined;
  let codeHostingToolsRef:CodeHostingAgentTools|undefined;
  let teamRef:AgentTeamService|undefined;
  let pluginAgentsRef:((pluginId:import('@riffet/plugin-api').PluginManifest['id'])=>import('@riffet/plugin-api').PluginAgentHost)|undefined;
  let linksRef:LinkService|undefined;
  const pendingLinkChangeListeners=new Set<{listener:()=>void;unsubscribe?:()=>void;cancelled:boolean}>();
  const requireLinks=():LinkService=>{if(!linksRef)throw new AppError('SERVICE_STARTING','Server links are starting',503);return linksRef;};
  // VS2 media hub: single-source H.264 fan-out + per-viewer backpressure + device input fast lane.
  // The start callback is the hub's onStartRequested: a viewer arrived with no live source, so ask
  // T2 to start the target stream (wireless plugin relay or local adb). The binding/control gate was
  // already enforced by createPluginDevicesHost before attachViewer.
  const mediaHub=new MediaHub({
    auth,
    onStartRequested:async(deviceId,target,hint)=>{
      await t2.startStream(deviceId,{
        target,
        ...(hint?.maxEdge!==undefined?{maxEdge:hint.maxEdge}:{}),
        ...(hint?.fps!==undefined?{fps:hint.fps}:{}),
        ...(hint?.bitrate!==undefined?{bitrate:hint.bitrate}:{}),
        ...(hint?.width!==undefined?{width:hint.width}:{}),
        ...(hint?.height!==undefined?{height:hint.height}:{}),
      },hint?.sessionId?{sessionId:hint.sessionId}:undefined).catch(error=>{
        console.warn('[riffet] vstream start requested by a viewer failed',{deviceId,target,error:error instanceof Error?error.message:error});
        throw error; // MediaHub notifies waiting viewers so their JPEG pump can resume.
      });
    },
  });
  const t2=new T2Bridge({auth,deviceChannel:devices,mediaHub});
  // A device turning control off must reclaim its media/input lanes immediately, not wait for revoke.
  const reportDevices=devices.report.bind(devices);
  devices.report=(deviceId,raw,features)=>{
    const info=reportDevices(deviceId,raw,features);
    if(info.allowControl!==true) mediaHub.teardownDevice(deviceId);
    return info;
  };
  const riffetMcp=new RiffetMcpService({workflows:()=>workflowsRef,terminal:()=>terminal,questions:()=>questions,agentCalls:()=>agentCallsRef,room:()=>roomRef,sessionMessages:()=>sessionMessagesRef,chatReading:()=>channelsRef?.chatReading,mail:()=>mailToolsRef,codeHosting:()=>codeHostingToolsRef,team:()=>teamRef,links:()=>linksRef,boundWorkItem:id=>assistantWork?.boundWorkItem?.(id),workbenchAppearance,activeWorkbenchRun:createActiveWorkbenchRunResolver({store,nativeBackends:()=>nativeBackends,team:()=>teamRef}),workItems:()=>workItemsRef,assistant:()=>assistantRef,store,auth,contextReferences,credentials:riffetMcpCredentials,notices,devices,t2,workspace,orchestration:()=>{if(!orchestrationRef)throw new AppError('SERVICE_STARTING','The workbench is starting',503);return orchestrationRef;},plugins:()=>plugins,composerTasks:member=>settings.getSettings().workItems?.[member?'memberComposerSessions':'composerSessions']===true,callerMcpTraits:backendId=>backendRegistry.get(backendId)?.traits,isModelChat:backendId=>nativeBackends.isModelChat(backendId),remoteDelivery});
  // A state directory in the system temp directory is a test's, a probe's or a demo's: its `riffet-mux` daemons go with it.
  const terminal:TerminalService=new TerminalService(store,{stateDir,ephemeral,muxLimits:resourcePolicy.mux,shellSettings:()=>settings.getSettings().terminal,
    behaviour:{resolve:target=>nativeBackends.terminalBehaviour(target),launchEnv:()=>nativeBackends.catalog.terminalLaunchEnv()},
    onTerminalNotice:({terminalId,projectId,title,body})=>{notices.add({sessionId:'',terminalId,projectId,title,body,source:'terminal'});},
  });
  // Warm CLIs a previous process reserved have no page left to renew them.
  void terminal.endPreviousWarmupsOnce().catch(error=>console.warn('[riffet] warm terminals of an earlier process were not ended',error));
  const git=new GitService({stateDir,...(workspace.hasNativeWatch()?{subscribeWorkspaceChanges:(root,listener)=>workspace.subscribeChanges(root,()=>listener()),isWorkspaceWatchActive:()=>workspace.hasNativeWatch()}:{})});
  const sessionLock=new SessionLock();
  let listening:(()=>unknown)|undefined;
  // docs/TASK-BOARD.md §7: what in-process plugins ask the owner to approve (`host.approvals`); the inbox's 要你回答 lists it.
  const pluginApprovals=new PluginApprovals({db:store.db,
    pluginName:id=>id===CORE_MAIL_APPROVAL_PLUGIN_ID?'Mail':id===CORE_CODE_HOSTING_APPROVAL_PLUGIN_ID?'Code Hosting':plugins.pluginName(id),
    pluginTitle:id=>id===CORE_MAIL_APPROVAL_PLUGIN_ID?{'zh-Hans':'邮箱',en:'Mail'}:id===CORE_CODE_HOSTING_APPROVAL_PLUGIN_ID?{'zh-Hans':'代码托管',en:'Code Hosting'}:plugins.pluginTitle(id),
    decide:async(pluginId,id,actionId)=>{if(pluginId===CORE_MAIL_APPROVAL_PLUGIN_ID){if(!mailRef)throw new AppError('SERVICE_STARTING','Mail service is starting',503);return mailRef.decideApproval(id,actionId);}if(pluginId===CORE_CODE_HOSTING_APPROVAL_PLUGIN_ID){if(!codeHostingRef)throw new AppError('SERVICE_STARTING','Code-hosting service is starting',503);return codeHostingRef.decideApproval(id,actionId);}const {handler,signal}=await plugins.approvalHandler(pluginId);return handler.decide(id,actionId,{signal});},
    opened:approval=>{void push.approval(approval).catch(()=>undefined);}});
  const plugins=new PluginRegistry({workflows:()=>workflowsRef,stateDir,serverPorts:()=>{const address=listening?.();return [...(options.port?[options.port]:[]),...(address&&typeof address==='object'&&'port' in address&&typeof address.port==='number'?[address.port]:[])];},...(options.plugins?{plugins:options.plugins}:{}),invalidateModelCatalogs:()=>{clearAuxiliaryAuthCache();nativeBackends.catalog.invalidateModelCatalogs();},savedModelSources:()=>settings.savedModelSources(),agentProfiles:backendId=>isNativeBackendId(backendId)?settings.agentProfiles(backendId):[],agentBackendProvided:(id:string):boolean=>isNativeBackendId(id)&&backendRegistry.isCore(id),versionInUse:(pluginId:string,version:string):boolean=>{try{return tasks.usesPluginVersion(pluginId,version);}catch{return true;}},runningTasks:(pluginId:string):number=>{try{return tasks.runningCount(pluginId);}catch{return 0;}},startTask:(input):ReturnType<TaskService['start']>=>tasks.start(input),
    accountUsage: [{
      pluginId: 'riffet.codex-account', backendId: 'codex',
      run: (id, ref, signal) => nativeBackends.catalog.runAccountAction('codex', id, ref, signal),
      reader: {
        targets: () => nativeBackends.catalog.accountTargets('codex'),
        read: (id, options) => nativeBackends.catalog.accountUsage('codex', id, options?.refresh),
      },
    }],
    // docs/PLUGIN_ARCHITECTURE.md「模型用途」: a completion on the model chosen for the use, else its fallback (`default` or `chat`).
    modelTargets:pluginModelTargets(backendId=>nativeBackends.catalog.gatewayProfiles(backendId),recordAuxiliaryCall,(code,message,status)=>new AppError(code,message,status)),
    completeModel:(request,uses):Promise<string>=>completeForPlugin(request,uses,{default:()=>settings.getSettings().auxiliaryModels?.default,chat:()=>settings.getSettings().auxiliaryModels?.chat,use:id=>settings.getSettings().pluginModels?.[id]},(backendId):ReturnType<GatewayProfiles>=>nativeBackends.catalog.gatewayProfiles(backendId),{error:(code,message,status,details)=>new AppError(code,message,status,details),record:recordAuxiliaryCall}),
    streamModel:(request,uses):Promise<string>=>streamForPlugin(request,uses,{default:()=>settings.getSettings().auxiliaryModels?.default,chat:()=>settings.getSettings().auxiliaryModels?.chat,use:id=>settings.getSettings().pluginModels?.[id]},(backendId):ReturnType<GatewayProfiles>=>nativeBackends.catalog.gatewayProfiles(backendId),{error:(code,message,status,details)=>new AppError(code,message,status,details),record:recordAuxiliaryCall}),
    // docs/ASSISTANT.md §7.3: an event of an in-process plugin starts the runs of the delegations subscribed to its topic.
    emitAssistantEvent:(topic,payload,key)=>{if(!assistantDelegationsRef)throw new AppError('SERVICE_STARTING','The assistant is starting; emit again after activation',503);if(!plugins.assistantEventDeclared(topic))throw new AppError('PLUGIN_ASSISTANT_EVENT_UNAVAILABLE','The plugin is off; its events go nowhere',409);assistantDelegationsRef.pluginEvent(topic,payload,key);},
    approvals:{request:(pluginId,request)=>pluginApprovals.request(pluginId,request),withdraw:(pluginId,id)=>pluginApprovals.withdraw(pluginId,id)},
    agents:pluginId=>({
      listBackends:async()=>{if(!pluginAgentsRef)throw new AppError('SERVICE_STARTING','The workbench is starting',503);return pluginAgentsRef(pluginId).listBackends();},
      listModels:async(backendId,projectId)=>{if(!pluginAgentsRef)throw new AppError('SERVICE_STARTING','The workbench is starting',503);return pluginAgentsRef(pluginId).listModels?.(backendId,projectId)??[];},
      listMembers:()=>pluginAgentsRef?pluginAgentsRef(pluginId).listMembers():[],
      listProjects:()=>pluginAgentsRef?pluginAgentsRef(pluginId).listProjects():[],
      run:request=>{if(!pluginAgentsRef)throw new AppError('SERVICE_STARTING','The workbench is starting',503);return pluginAgentsRef(pluginId).run(request);},
    }),
    links:{
      list:()=>linksRef?linksRef.list():[],
      servers:()=>linksRef?linksRef.servers():[],
      onChange:listener=>{
        if(linksRef)return linksRef.onChange(listener);
        const entry:{listener:()=>void;unsubscribe?:()=>void;cancelled:boolean}={listener,cancelled:false};
        pendingLinkChangeListeners.add(entry);
        return ()=>{entry.cancelled=true;pendingLinkChangeListeners.delete(entry);entry.unsubscribe?.();};
      },
      join:request=>requireLinks().join(request),
      update:(serverId,change)=>requireLinks().update(serverId,change),
      remove:serverId=>requireLinks().remove(serverId),
      requestJson:(serverId,method,path,body,options)=>requireLinks().requestJson(serverId,method,path,body,options),
      requestStream:(serverId,method,path,options)=>requireLinks().requestStream(serverId,method,path,options),
      openChannel:(id,channel,sessionId,receiver,signal)=>openLinkedChannel(requireLinks(),store,id,channel,sessionId,receiver,signal),
      openLoopback:(serverId,port)=>requireLinks().openLoopback(serverId,port),
    },
    // In-process mobile plugins (built-in reflex and trusted marketplace plugins such as mobile-turn-game) call the conversation's bound phones through the same gated bridge as device_* tools.
    devices: createPluginDevicesHost({ store, auth, devices, workspace, t2, mediaHub }),
    // docs/PLUGINS.md「代码导航」: read-only, through the same scoped paths the project routes use.
    code:{
      status:id=>workspace.codeIndexStatus(store.getProject(id)),
      search:(id,q,options)=>workspace.symbolSearch(store.getProject(id),q,{types:options?.types===true,limit:Math.min(CODE_INDEX_BUDGET.maxSearchResults,Math.max(1,Math.floor(options?.limit??CODE_INDEX_BUDGET.searchResults)))}),
      definition:(id,query,signal)=>workspace.definition(store.getProject(id),query,signal),
      references:(id,query,signal)=>workspace.references(store.getProject(id),query,signal),
      outline:(id,filePath)=>workspace.outline(store.getProject(id),filePath),
      findFiles:(id,q,options)=>workspace.find(store.getProject(id),{q,...(options?.path?{path:options.path}:{}),limit:Math.min(100,Math.max(1,Math.floor(options?.limit??25)))}),
      grep:(id,query,signal)=>workspace.search(store.getProject(id),{...query,limit:Math.min(100,Math.max(1,Math.floor(query.limit??40)))},signal),
    },
    git:{
      head:id=>git.head(store.getProject(id)),
      branch:id=>git.branchInfo(store.getProject(id)),
      status:id=>git.status(store.getProject(id)),
      remotes:async id=>{
        const repo=await git.repo(store.getProject(id));
        const result=await git.git(repo,['remote','-v'],{timeoutMs:10_000,maxOutputBytes:64*1024});
        if(result.code!==0)return [];
        const seen=new Map<string,string>();
        for(const line of result.stdout.split(/\r?\n/)){const m=/^(\S+)\s+(\S+)\s+\(fetch\)$/.exec(line.trim());if(m&&!seen.has(m[1]!))seen.set(m[1]!,m[2]!);}
        return [...seen.entries()].map(([name,url])=>({name,url}));
      },
      diff:async(id,filePath,options)=>{
        const project=store.getProject(id);
        if(options?.scope==='base'){const st=await git.status(project).catch(()=>undefined);return git.diff(project,filePath,{base:st?.base??'HEAD'});}
        return git.diff(project,filePath,{staged:options?.scope==='staged'});
      },
    },
    // docs/BROWSER.md §2: what a plugin with agent tools or channels may read and do in a conversation.
    sessions:{
      get:id=>{let session;try{session=store.getSession(id);}catch{return undefined;}let projectPath:string|undefined;try{projectPath=store.getProject(session.projectId).cwd;}catch{/* removed project */}return {id:session.id,serverIds:serverGroupIds(session),title:session.title,projectId:session.projectId,...(projectPath?{projectPath}:{}),archived:Boolean(session.archivedAt)};},
      wake:(id,note)=>{if(!orchestrationRef)throw new AppError('SERVICE_STARTING','The workbench is starting',503);orchestrationRef.scheduleWakeup(id,{dueAt:new Date(),note});},
      notify:(id,notice)=>{notices.add({sessionId:id,...(notice.title?{title:notice.title}:{}),body:notice.body,source:'agent'});},
      saveImage:async(id,image)=>{const attachment=await workspace.upload(store.getProject(store.getSession(id).projectId),{name:image.name,mimeType:image.mimeType,dataBase64:image.data.toString('base64')});return {id:attachment.id,path:attachment.path};},
      assistantMainSessionId:()=>memberMainRef?.(LEGACY_DEFAULT_MEMBER_ID),
      memberMainSessionId:memberId=>memberMainRef?.(memberId),
    }});
  // A plugin turned off or uninstalled takes its approvals with it.
  const diagrams=createDiagramAssets();
  const stopDiagramUpdates=plugins.onChange(()=>diagrams.update(plugins.diagramSources()));
  const stopApprovalSweep=plugins.onChange(()=>{const ids=pluginApprovals.pluginIds();if(ids.length)void plugins.offPlugins(ids).then(off=>{for(const id of off)pluginApprovals.withdrawAll(id);}).catch(()=>undefined);});
  const appearance=new AppearanceService(plugins);
  const releaseSources=provideModelSources(()=>plugins.modelSources(),source=>plugins.ensureContribution('model-source',source),source=>plugins.modelSourceRole(source),{
    declaration:source=>plugins.modelSourceDeclaration(source),
    owner:source=>plugins.modelSourceOwner(source),
    savedConfig:(backendId,id)=>settings.getNativeBackendProfileConfig(backendId,id),
    currentEndpoint:(backendId,id)=>nativeBackends.catalog.validateProfile(backendId,id).config.apiEndpoint,
    backendProtocols:id=>nativeBackends.catalog.consumesProtocols(id),
    serverPorts:plugins.serverPorts,
  });
  const claudeAdapter=new ClaudeBackendAdapter({stateDir,paneProcesses:()=>terminal.paneProcesses()});
  const chatAdapter=new ChatBackendAdapter({stateDir,get catalog(){return nativeBackends.catalog;},gatewayProfiles:backendId=>nativeBackends.catalog.gatewayProfiles(backendId),defaultModel:()=>settings.getSettings().auxiliaryModels?.chat,latestModel:except=>store.listSessions().find(session=>nativeBackends.isModelChat(session.backendId)&&session.origin?.kind!=='discussion'&&session.id!==except&&session.model)?.model,presets:locale=>{const effective=locale??normalizeAppLocale(settings.getSettings().assistant?.locale);return settings.getSettingsForLocale(effective).quickChat?.presets??defaultQuickChatPresets(effective);},recordAuxiliaryCall});
  const backendRegistry=new NativeBackendRegistry()
    .register(new CodexBackendAdapter(undefined, undefined, plugins, {stateDir}))
    .register(claudeAdapter)
    .register(new DshBackendAdapter())
    .register(new PiBackendAdapter({stateDir}))
    .register(new CodexBackendAdapter(undefined, traexFlavor, plugins))
    .register(chatAdapter);
  // Team members' background work (docs/ASSISTANT.md §7, docs/TEAM.md) is made further down; standing conversations reach it through these.
  let assistantRuns:AssistantRuns|undefined;
  let consolidation:Consolidation|undefined;
  const team=new AgentTeamService({
    store,
    stateDir,
    legacyAssistant:{read:()=>settings.readLegacyAssistant(),clear:()=>settings.clearLegacyAssistant()},
    onMemberDeleted:id=>{
      assistantDelegationsRef?.endForMember(id,'owner');
      assistantRuns?.clearPending(id);
      consolidation?.removeMember(id);
      memberMemory.clear(id);
      if(settings.getSettings().workItems?.supervisor===id)settings.setSettings({workItems:{supervisor:null}});
    },
    isDevicePaired:deviceId=>Boolean(auth.device(deviceId)),
    shouldMarkConfigPending:session=>Boolean(nativeBackendsRef?.hasLiveRuntime(session)&&backendRegistry.get(backendIdOf(session))?.traits?.relaunchesForPendingConfig),
    onSessionToolGroupsChanged:(session,markedPending)=>{
      if(markedPending)nativeBackendsRef?.notifyPendingConfig(session);
      else if(nativeBackendsRef?.hasLiveRuntime(session))reclaimerRef?.restartWhenRested(session.id);
    },
    supportsMemberBackend:id=>backendRegistry.get(id)?.traits?.startsNewTopic??isAssistantBackend(id),
    isModelChat:id=>nativeBackends.isModelChat(id),
    renderAvatar:(request,name)=>owner.renderGeneratedAvatar(request,name),
    ownerLocale,
  });
  teamRef=team;
  const memberMemory=new MemberMemoryService(store,team,stateDir);
  const assistantStanding=new AssistantStanding({store,team:()=>team,
    isGroup:sessionId=>channelsRef?.isGroup(sessionId)===true,
    compacting:sessionId=>consolidation?.compacting(sessionId)});
  const conversationRules=new ConversationRulesService({store,settings,resolveProfile:session=>{
    try{return nativeBackendsRef?.catalog.validateProfile(backendIdOf(session),session.backendProfileId);}catch{return undefined;}
  }});
  const nativeBackends:NativeBackendService=new NativeBackendService({store,terminal,workspace,runtime:sessionLock,registry:backendRegistry,stats,
    defaultProfileId:backendId=>settings.getSettings().nativeBackendDefaults?.[backendId]?.profileId,
    profiles:{get:backendId=>settings.getNativeBackendProfiles(backendId),getConfig:(backendId,profileId)=>settings.getNativeBackendProfileConfig(backendId,profileId)},
    riffetMcp, standing:assistantStanding, prepareContextInput:async run=>{
      const input=await contextReferences.render(run);
      const withCalls=agentCallsRef?await agentCallsRef.render(run,input):input;
      const withRoom=roomRef?await roomRef.renderForMain(run,withCalls):withCalls;
      return renderChannelInput(await conversationRules.render(run,withRoom),run.native!.input.text);
    }, conversationRulesText:sessionId=>conversationRules.activeBlock(sessionId),
  });
  nativeBackendsRef=nativeBackends;
  // A plugin's Agent backends are registered while it is enabled and withdrawn when it is not; evaluated by `refreshWithin` below.
  const pluginBackends=new PluginBackends({plugins,registry:backendRegistry,service:nativeBackends,workspaceObserver:workspaceObserver(stateDir)});
  pluginBackends.start();
  // Sync v3's ingest is attached before anything can open a conversation (the dispatcher resumes unfinished
  // runs at the first await below): a runtime built without it believes it writes the journal itself, and a
  // Codex one then logs its own draft chunks over the ones the transcript reads.
  const ingest=new TranscriptIngest({journal:store.journal,source:id=>nativeBackends.transcriptSource(id)});
  nativeBackends.attachIngest(ingest,journalFeed);
  // Install the wake route before yielding to startup work, when the bridge can publish its descriptor.
  claudeAdapter.setHookWake(nativeSessionId=>nativeBackends.wakeNativeSession('claude',nativeSessionId));
  // T1 (docs/TURN-LIFECYCLE.md): before the dispatcher resumes anything, so no fence is committed unrecorded.
  const stopJournalingInputs=journalSentInputs(store,ingest);
  // Evaluated only once the backends exist, since turning a plugin on refreshes their catalogs.
  options.onStartupPhase?.('plugins');
  await plugins.refreshWithin(1_500);
  // After the integrations: a task that ended while the server was down gets its diagnostics from the provider that started it.
  const tasks=new TaskService({stateDir,db:store.db,project:id=>store.getProject(id),providers:plugins});
  options.onStartupPhase?.('tasks');
  await tasks.recover();
  options.onStartupPhase?.('services');
  // A plugin turned off, or switched to another version, while it had running tasks goes ahead once the last one ends.
  tasks.subscribe((event:{state:Parameters<typeof isOpen>[0]})=>{if(!isOpen(event.state))plugins.tasksChanged();});
  const dispatchRuntime={withSession:<T>(id:string,operation:()=>Promise<T>,options?:{detached?:boolean})=>options?.detached?sessionLock.withDetachedSession(id,operation):sessionLock.withSession(id,operation),ensure:(session:import('../../../packages/contracts/src/index.js').Session,options?:{initialPrompt?:string;beforeSpawn?:()=>void|Promise<void>})=>nativeBackends.ensure(session,options)};
  // Every turn starts from a checkpoint of the project's uncommitted files, so it can be undone.
  // A project outside Git simply has none; checkpoint failure never fails the turn.
  const beforeTurn=async(session:import('../../../packages/contracts/src/index.js').Session,run:import('../../../packages/contracts/src/index.js').Run,since:number)=>
    nativeBackends.isModelChat(session.backendId)?undefined:git.createTurnCheckpoint(store.getProject(session.projectId),{sessionId:session.id,runId:run.id,title:run.prompt.trim().split('\n')[0]!.slice(0,120)||'Turn',since});
  const dispatch=new NativeDispatcher(store,{...new DispatchFeed({service:nativeBackends,feed:journalFeed,store}).backend(),supportsTargetedStop:session=>nativeBackends.supportsTargetedStop(session)},dispatchRuntime,workspace,{beforeTurn,callConcurrency:resourcePolicy.agents.callConcurrency,clock:awakeClock(),log:entry=>console.log(`[dispatch] ${JSON.stringify(entry)}`)});
  dispatchRef=dispatch;
  terminal.onSessionInputAvailable=sessionId=>{dispatch.kick(sessionId);};
  // A provider that keeps names of its own (Codex) is told whenever the workbench or the reader names a conversation.
  const renameNative=(session:import('../../../packages/contracts/src/index.js').Session)=>{void nativeBackends.rename(session).catch(()=>undefined);};
  const titles=new TitleService({store,titleModel:()=>resolveAuxiliaryModel(settings.getSettings(),'title'),replacedByRule:session=>{const rule=store.titleRuleFor(session);return Boolean(rule&&!titleTemplateKeepsTitle(rule.template));},gatewayProfiles:backendId=>nativeBackends.catalog.gatewayProfiles(backendId),onTitled:renameNative,record:recordAuxiliaryCall});
  settings.onSaved(saved=>{
    const next=titleRuleConfig(saved);
    if(JSON.stringify(next)===JSON.stringify(titleRules))return;
    titleRules=next;
    store.refreshDisplayTitles();
    // A rule that replaced titles outright may be gone: those conversations can have a model's title again.
    void titles.backfill().catch(()=>undefined);
  });
  /**
   * A plan is mirrored to Markdown beside Claude Code's own plans, so it can be read and grepped
   * without the workbench running. The transcript stays the authority; this copy is a cache that
   * nothing reads back, which is why every failure here is silent.
   */
  const planFiles=new PlanFileWriter({title:sessionId=>{try{return store.getSession(sessionId).title;}catch{return undefined;}},deleted:sessionId=>store.isSessionDeleted(sessionId)});
  /** See `LiveTranscriptIndex`. A plan mirrored late arrives with a later write; `record` writes a body only once. */
  const liveIndex=new LiveTranscriptIndex({store,onIndexed:(sessionId,events)=>{void planFiles.record(sessionId,events).catch(()=>undefined);}});
  // Every transcript the server reads is indexed as it is written, whether or not a stream relays it.
  const offIndexFeed=journalFeed.subscribe((_sessionId,lane)=>lane==='main',batch=>liveIndex.observeEntities(batch.sessionId,latestEvents(batch.items)));
  const offServiceFeed=nativeBackends.readJournal(journalFeed);
  const sessionCommands=new SessionCommands();
  const orchestration=new OrchestrationService({workflows:()=>workflowsRef,contextReferences,store,settings,nativeBackends,git,dispatch,sessionCommands,auth,team:()=>team,notices,recordAuxiliaryCall,onWakeup:wakeup=>devices.wakeupChanged(wakeup)});
  orchestrationRef=orchestration;
  const app=Fastify({logger:options.logger??false,bodyLimit:SERVER_BUDGET.httpBodyLimitBytes,requestTimeout:60_000});
  // Apps reach this port over TLS with the certificate pinned from the pairing code; browsers keep plain HTTP (docs/TRANSPORT-SECURITY.md §3).
  acceptTlsOnSamePort(app.server,serverTls);
  // Every route as registered, so `links/links.test.ts` can check that the link policy classifies each one.
  const registeredRoutes:Array<{method:string;url:string}>=[];
  // The same routes by pattern, so a request forwarded to a linked server is judged by the route it reaches there.
  const routePatterns=new RoutePatterns();
  app.addHook('onRoute',route=>{for(const method of [route.method].flat()){registeredRoutes.push({method:String(method),url:route.url});routePatterns.add(String(method),route.url);}});
  listening=()=>app.server.address();
  // VS2 H.264 IDR frames can exceed the old 256 KiB cap, so the WebSocket ceiling is video-sized.
  await app.register(websocket,{options:{maxPayload:VIRTUAL_SCREEN_BUDGET.wsMaxMessageBytes}});
  const streams:RouteDeps['streams']=new Set();
  // Exact matches on the matched route pattern, so a shaped or encoded path stays guarded.
  // WEBHOOK_ROUTE: the endpoint's signature or token is the credential (docs/WEBHOOKS.md).
  const PUBLIC_API=new Set(['/api/auth/status','/api/auth/login','/api/devices/pair','/api/devices/prove','/api/client-reports',LINK_TUNNEL_ROUTE,WEBHOOK_ROUTE]);
  // Read-only access to an explicit path outside the project (e.g. a /tmp screenshot the agent just
  // produced). Unset, it follows the binding: on for loopback, off once other machines can connect —
  // including through `tailscale serve` or a reverse proxy, which reach a loopback binding too.
  const loopbackBinding=['127.0.0.1','localhost','::1'].includes((options.host??'127.0.0.1').replace(/^\[|\]$/g,'').toLowerCase());
  const allowOutsideRead=(headers?:import('node:http').IncomingHttpHeaders)=>settings.getSettings().allowOutsideRead??(loopbackBinding&&!proxiedRequest(headers));
  const effectiveSettings=async(headers?:import('node:http').IncomingHttpHeaders)=>({...await effectiveSettingsForClient(headers,settings.getSettingsForLocale(requestLocale(headers)),nativeBackends),allowOutsideRead:allowOutsideRead(headers)});
  const {accessOf,recordSecurity,requireAccess}=createRequestAccessHelpers({auth,settings,securityAudit,routePatterns,links:()=>linksRef,...(options.trustedNetworks?{trustedNetworks:options.trustedNetworks}:{})});
  const cacheRegistry=new ServerCacheRegistry();
  const pressureMonitor=new SystemPressureMonitor({
    probeMemory:memoryPressure,
    onMemoryTrim:()=>{cacheRegistry.trim('pressure');},
    onMemoryReclaim:()=>{void reclaimerRef?.tick();},
    onCpuPressureChange:level=>{setCpuPressured(level!=='normal');},
  });
  const monitor=new ServiceMonitor({store,terminal,streams,profile,resources:toResourcePolicySummary(resourcePolicy),pressure:()=>pressureMonitor.snapshot(),agentProcesses:()=>reclaimerRef?.report(),caches:()=>cacheRegistry.report()});
  monitor.observe(app);
  app.addHook('onRequest',async(request,reply)=>{
    // A connection that came through a server link (docs/SERVER-LINKS.md §4): the tunnel authenticated it, so only
    // this server's inbound switch and the link policy decide; no Host, Origin, cookie or token applies.
    const linkedFrom=linkOfRequest(request.raw);
    if (linkedFrom) {
      request.headers['x-riffet-link']=linkedFrom;
      reply.header('X-Content-Type-Options','nosniff').header('Referrer-Policy','no-referrer').header('Cache-Control','no-store');
      const level=linksRef?.inboundLevel(linkedFrom)??'off';
      if (level==='off') throw new AppError('LINK_INBOUND_DISABLED','This server does not allow yours to operate it',403);
      const route=request.routeOptions?.url;
      if (linkPolicy(request.method,route)==='deny') throw new AppError('LINK_FORBIDDEN','This is not available through a server link',403);
      if (isApiRequest(request) && request.method!=='OPTIONS' && route!==LINKED_PUSH_ROUTE) {
        const required=routeAccess(request.method,route);
        if (required!=='public' && !grantsForLink(level).has(required)) {
          throw new AppError('CAPABILITY_REQUIRED','This link does not have permission for this operation',403,undefined,{capability:required});
        }
      }
      if (request.headers.upgrade) linksRef?.record(linkedFrom,{at:new Date().toISOString(),method:request.method,path:(request.raw.url??'').split('?')[0]!.slice(0,300),status:101,...linkOrigin(request.headers)});
      return;
    }
    delete request.headers['x-riffet-link'];
    // A browser on a linked server's machine, relayed through the link (docs/TRANSPORT-SECURITY.md §3): it signs in as
    // a remote browser does. The header makes `proxiedRequest` see it as one wherever only headers are at hand.
    const relayedWeb=linkWebOfRequest(request.raw);
    if (relayedWeb) request.headers['x-riffet-link-web']=relayedWeb;
    else delete request.headers['x-riffet-link-web'];
    auth.checkOrigin(request);
    reply.header('X-Content-Type-Options','nosniff').header('Referrer-Policy','no-referrer');
    if (isApiRequest(request)) {
      reply.header('Cache-Control','no-store');
      const route=request.routeOptions?.url ?? apiRoutePath(request.url);
      // The Riffet MCP shim or direct HTTP client presents its conversation-bound credential to its own route only.
      if (route===RIFFET_MCP_ROUTE||route===RIFFET_MCP_HTTP_ROUTE) return;
      if (auth.sharePreview(request)) return;
      // The token in the path is the credential; the route refuses a missing or stale one itself.
      if (route===FILE_SITE_ROUTE) return;
      if (!route || !PUBLIC_API.has(route)) {
        auth.require(request,!['GET','HEAD','OPTIONS'].includes(request.method));
        requireAccess(request,route);
      }
    }
  });
  // What a linked server changed here, for this server's record of it (reads and streams it opened are not kept).
  const READ_ONLY_POSTS = new Set(['/api/projects/:id/file/ocr', '/api/projects/:id/file/resolve', '/api/sessions/:id/media/ocr', '/api/attachments/:id/ocr', LINKED_PUSH_ROUTE]);
  app.addHook('onResponse',async(request,reply)=>{
    const from=linkOfRequest(request.raw);
    if(!from||['GET','HEAD','OPTIONS'].includes(request.method)||READ_ONLY_POSTS.has(request.routeOptions.url??''))return;
    linksRef?.record(from,{at:new Date().toISOString(),method:request.method,path:(request.raw.url??'').split('?')[0]!.slice(0,300),status:reply.statusCode,...linkOrigin(request.headers)});
  });
  registerProjectVisibilityHook(app,store);
  registerSessionVisibilityHook(app,id=>store.getSession(id));
  // Masked secrets stay with this server's own clients: a linked server sees only whether one is saved.
  app.addHook('preSerialization',async(request,_reply,payload)=>linkOfRequest(request.raw)?withoutSecretHints(payload):payload);
  // Static assets negotiate their own encoding; this covers the JSON a phone fetches on every visit.
  app.addHook('onSend',async(request,reply,payload)=>{
    if(typeof payload!=='string'||payload.length<1024||reply.hasHeader('content-encoding')||!String(reply.getHeader('content-type')??'').startsWith('application/json'))return payload;
    if(encodingFor(request.headers['accept-encoding'],['gzip','identity'])!=='gzip')return payload;
    reply.header('Content-Encoding','gzip').header('Vary',[reply.getHeader('Vary'),'Accept-Encoding'].filter(Boolean).join(', ')).removeHeader('content-length');
    return await gzipAsync(payload);
  });
  app.setErrorHandler((error,_request,reply)=>{
    const typed=error as AppError;
    const status=typed.statusCode??500;
    reply.code(status).send({error:{code:typed.code??'INTERNAL_ERROR',message:status<500||(error instanceof AppError&&(typed.code==='MODEL_CATALOG_UNAVAILABLE'||typed.code==='MODEL_USAGE_UNAVAILABLE'))?typed.message:'The local service could not complete this operation',...(error instanceof AppError&&typed.params?{params:typed.params}:{}),...(typed.details?{details:typed.details}:{})}});
    if (status>=500) app.log.error(error);
  });
  const readNativeInput=createNativeInputReader(workspace);
  const nativeRuns=(id:string)=>[...new Map([...store.listRecentNativeRuns(id).reverse(),...store.listActiveRuns(id),...store.listReconcilableRuns(id)].map(run=>[run.id,run])).values()].sort((a,b)=>a.createdAt.localeCompare(b.createdAt));
  const releaseSnapshots=sessionFileSnapshots(stateDir).configure({
    putBlob: (id, bytes, mime) => store.journal.putSessionBlob(id, bytes, mime),
    maxSessionBytes: lite ? OUTPUT_BUDGET.liteSessionSnapshotTotalBytes : OUTPUT_BUDGET.sessionSnapshotTotalBytes,
  });
  // Sync v3 (docs/SYNC-V3.md): the journal folded into timeline rows in L2 `derived.db`, and each backend's transcript read into L1 `journal.db`.
  const timeline=new TimelineService({db:store.derivedDb,journal:store.journal,listRuns:id=>store.listRuns(id),hasUnfinishedRuns:id=>store.hasUnfinishedRuns(id),onRunChanged:listener=>store.onRunChanged(listener),
    hotLanes:profileBudget.timelineHotLanes,summaryEntries:profileBudget.timelineSummaryEntries,
    outputDiffCacheEntries:lite?OUTPUT_BUDGET.liteDiffCacheEntries:OUTPUT_BUDGET.diffCacheEntries,
    expandedRowCacheEntries:profileBudget.expandedRowCacheEntries,expandedRowCacheBytes:profileBudget.expandedRowCacheBytes,
    listJobs:id=>nativeBackends.listJobs(id),onJobChanged:listener=>nativeBackends.onJobChanged(listener),
    activity:id=>store.sessionActivity(id),
    projectRoot:id=>{try{const session=store.getSession(id);const project=store.getProject(session.projectId);return project.system==='quick-chat'||project.system==='assistant'?undefined:project.cwd;}catch{return undefined;}},
    nativeChat:id=>{try{const {nativeSessionId,previousNativeSessionIds}=store.getSession(id);return {nativeSessionId,previousNativeSessionIds};}catch{return undefined;}},deleted:id=>store.isSessionDeleted(id)});
  pluginAgentsRef=createPluginAgentHostFactory({store,settings,nativeBackends,auth,team,memberMain:id=>memberMainRef?.(id),sessionCommands,dispatch,ingest,timeline});
  cacheRegistry.register({name:'store',stats:()=>store.cacheStats(),trim:()=>store.trimCaches()});
  cacheRegistry.register({name:'timeline',stats:()=>timeline.cacheStats(),trim:()=>timeline.trimCaches()});
  cacheRegistry.register({name:'exec-worker',stats:()=>execWorkerStats(),trim:()=>trimExecWorker()});
  cacheRegistry.register(imageOcrCache);
  cacheRegistry.register(previewCache);
  cacheRegistry.register(terminal.surfaceFrameCache);
  cacheRegistry.register(workspace.indexCache);
  // Canvas summaries are written on request, one turn at a time (docs/PLUGIN_ARCHITECTURE.md, canvas).
  const turnSummaries=new TurnSummaryService({db:store.db,deleted:id=>store.isSessionDeleted(id),summaryModel:()=>resolveAuxiliaryModel(settings.getSettings(),'summary'),gatewayProfiles:backendId=>nativeBackends.catalog.gatewayProfiles(backendId),source:async(sessionId,turn)=>{await timeline.ready(sessionId,'main');return timeline.turnText(sessionId,turn);},record:recordAuxiliaryCall});
  const sessionMedia=new SessionMedia(sessionId=>timeline.namedPaths(sessionId),sessionId=>timeline.revision(sessionId),sessionId=>timeline.ready(sessionId,'main'),
    async (sessionId,path,allowOutside)=>{
      const file=await workspace.worktreeFile(store.getProject(store.getSession(sessionId).projectId),path);
      return workspace.readPreviewImage(file.project,file.path,{allowOutside,generatedImageHomes:codexGeneratedImageHomes(nativeBackends.catalog.profileSettings('codex')?.profiles??[])});
    });
  const {capabilities:controlCapabilities,attachmentMime:controlAttachmentMime,subscribeRefresh:subscribeControlRefresh}=createControlCapabilityTracker(backendRegistry,nativeBackends,workspace);
  const sync=new SyncService({timeline,ingest,getSession:id=>store.getSession(id),getRun:id=>store.getRun(id),runs:nativeRuns,subscribe:(id,listener)=>store.subscribe(id,listener),control:(id,listener)=>nativeBackends.watchControl(id,listener),queue:(id,status)=>dispatch.queue(id,status),metrics:id=>stats.sessionMetrics(id),controlSnapshot:(sessionId,status,revision)=>{
    try{
      const session=store.getSession(sessionId);
      const binding=session.terminalId?store.findTerminal(session.terminalId):undefined;
      return buildSessionControlSnapshot({revision,session,status,queue:dispatch.queue(sessionId,status),taken:dispatch.taken(sessionId),runs:[...store.listActiveRuns(sessionId),...store.listReconcilableRuns(sessionId)],capabilities:controlCapabilities(session),attachmentMime:controlAttachmentMime,
        blockage:dispatch.blockage(session,status),stops:streamedStops(store,sessionId),terminalBinding:binding?{terminalId:binding.id,terminalEpoch:binding.epoch}:undefined});
    }catch{return undefined;}
  },subscribeControlRefresh,watchQueue:(sessionId,listener)=>dispatch.watchPhase(sessionId,listener)});
  // Needs the timeline, so it is built here rather than beside orchestration. Unfinished turn cards are taken over once connected.
  const channels=channelsRef=new ChannelService({store,lastPromptTokens:run=>stats.lastPromptTokens(run),settings,nativeBackends,dispatch,sessionCommands,sessionLock,timeline,ingest,workspace,owner,auth,team:()=>team,taskWorkspaces,stateDir,...(options.channelProviders?{providers:()=>options.channelProviders!}:{providers:()=>plugins.imChannels().map(({id,title,provider})=>channelProvider(id,provider,title)),onProvidersChanged:listener=>plugins.onChange(listener)})});
  const mail=mailRef=new MailService({providers:()=>plugins.mailProviders(),onProvidersChanged:listener=>plugins.onChange(listener),approvals:()=>({request:request=>pluginApprovals.request(CORE_MAIL_APPROVAL_PLUGIN_ID,request),withdraw:id=>pluginApprovals.withdraw(CORE_MAIL_APPROVAL_PLUGIN_ID,id)})});
  mailToolsRef=createMailAgentTools(mail);
  const codeHosting=codeHostingRef=new CodeHostingService({stateDir,providers:()=>plugins.codeHostingProviders(),onProvidersChanged:listener=>plugins.onChange(listener),approvals:()=>({request:request=>pluginApprovals.request(CORE_CODE_HOSTING_APPROVAL_PLUGIN_ID,request),withdraw:id=>pluginApprovals.withdraw(CORE_CODE_HOSTING_APPROVAL_PLUGIN_ID,id)})});
  codeHostingToolsRef=createCodeHostingAgentTools(codeHosting);
  if(!lite)void channels.start().catch(error=>console.warn('[riffet] channels failed to start',error));
  const externalSessions=new ExternalSessions({store,settings,nativeBackends,auth});
  const terminalHolds=new TerminalHolds({store,nativeBackends,runtime:sessionLock,log:(message,fields)=>console.info(`[riffet] ${message}`,fields)});
  terminalHolds.start();
  const workItems=new WorkItemService(store,()=>({
    send:(sessionId,text,commandId)=>{orchestration.message(sessionId,text,commandId);},
    open:async(target,text,attach)=>{
      // A member works the task as itself (docs/TEAM.md §4.3): its agent and model, in a project it may work in.
      if(target.agentMemberId){
        const member=team.get(target.agentMemberId);
        if(member.archivedAt)throw new AppError('TEAM_MEMBER_ARCHIVED','This member is archived',409);
        const scoped=member.scope.kind==='project'?member.scope.projectIds??[]:undefined;
        const projectId=target.projectId??(scoped?scoped[0]!:member.projectId);
        if(scoped&&!scoped.includes(projectId))throw new AppError('MEMBER_PROJECT_MISMATCH',`${member.name} works only in its own projects`,409);
        return (await orchestration.open({projectId,agentMemberId:member.id,title:target.title},text,attach)).id;
      }
      // A provider removed since the task was planned: the agent's default, and its model with it.
      const kept=!target.backendProfileId||(await nativeBackends.catalog.listBackends({installation:'cached',staleOk:true})).find(entry=>entry.backendId===target.backendId)?.profiles.some(profile=>profile.id===target.backendProfileId);
      const {backendProfileId:_profile,model:_model,...rest}=target;
      return (await orchestration.open({...(kept?target:rest),projectId:target.projectId!},text,attach)).id;
    },
  }), (id) => nativeBackends.isModelChat(id), changes, ownerLocale);
  workItemsRef=workItems;
  assistantRef=new AssistantBoard({store,workItems,member:ref=>team.list({includeArchived:true}).find(member=>member.id===ref||member.name===ref.replace(/^member\//,'')||`member/${member.id}`===ref),workItemChoice:async named=>{const saved=settings.getSettings();if(named&&named!==saved.workItems?.backendId)return undefined;return workItemAgentChoice({...saved,defaultBackendId:await defaultBackendForClient(undefined,saved.defaultBackendId,nativeBackends)},await nativeBackends.catalog.listBackends({installation:'cached',staleOk:true}));},defaultBackend:()=>defaultBackendForClient(undefined,settings.getSettings().defaultBackendId,nativeBackends),
    search:assistantSearch,transcript:id=>nativeBackends.contextTranscript(id,CONTEXT_LIMITS.bytes,AbortSignal.timeout(CONTEXT_LIMITS.timeoutMs)),
    runtimeSessionIds:()=>nativeBackends.runtimeSessionIds(),runtimeStatus:id=>nativeBackends.hasRuntime(id)?nativeBackends.status(id):undefined,backends:onAvailability=>nativeBackends.catalog.listBackends({onAvailability,installation:'cached',staleOk:true}),automations:()=>{
      if(!orchestrationRef)throw new AppError('SERVICE_STARTING','The workbench is starting',503);
      return orchestrationRef.automations();
    },work:()=>assistantWork,dispatch:memberId=>(memberId?team.find(memberId)?.dispatch:undefined)??'edits',isModelChat:id=>nativeBackends.isModelChat(id)});
  const workbenchQueries=createAssistantWorkbenchQueries({
    store,ownerName:()=>owner.get().name,timeZone:()=>settings.getSettings().assistant?.timeZone,locale:()=>settings.getSettings().assistant?.locale,
    nativeStatus:id=>nativeBackends.status(id),pluginSettings:(id,offset,limit)=>plugins.workbenchSettingFields(id,offset,limit),pluginInventory:()=>plugins.workbenchInventory(),
    pluginToolGroups:session=>riffetMcp.pluginToolGroups(session),restartability:()=>dispatch.restartability(),
    canAdministerWorkbench:(session,project)=>{const member=team.resolveFor(project,session);return Boolean(member && !member.archivedAt && member.capabilities.workbenchAdmin);},
  });
  riffetMcp.registerCapabilities(new CapabilityCatalog(
    [...workbenchReads(workbenchQueries), attentionRead(assistantRef), assistantEventsRead(()=>plugins.assistantEvents()),webhooksRead(()=>webhooks), instanceSettingsRead(settings), webThemeRead(themes,()=>appearance.catalog()), sharedThemeRead(themes),
      agentDefaultsRead(settings,nativeBackends.catalog,nativeBackends)],
    [instanceSettingCommand(settings), sharedThemeCommand(themes), agentDefaultsCommand(settings,nativeBackends.catalog,nativeBackends)],
  ));
  // Seats are Agent conversations; deleting one goes through the same path as a reader's delete, set up below.
  let deletionRef:SessionDeletion|undefined;
  const council=createCouncilService({store,stateDir,orchestration,timeline,nativeBackends,dispatch,workItems,deletion:()=>deletionRef,log:app.log});
  // docs/WEBHOOKS.md: an accepted delivery goes to the delegations naming the endpoint; they exist once the assistant does.
  const webhooks=new WebhookEndpoints({db:store.db,stateDir,deliver:(id,delivery)=>{if(!assistantDelegationsRef)throw new AppError('SERVICE_STARTING','The assistant is starting; send the delivery again',503);return assistantDelegationsRef.webhookEvent(id,delivery);}});
  const restartMemberSessions=()=>{for(const member of team.list()){for(const session of team.privateSessions(member.id)){reclaimerRef?.restartWhenRested(session.id);}}};
  const deps:RouteDeps={changes,profile,resourcePolicy,webhooks,team:()=>team,workflows:()=>workflowsRef,agentCalls:()=>agentCallsRef,links:()=>linksRef,bindWorkbench:(request,session,run)=>{
    if(!request.headers['x-riffet-workbench'] && !request.headers.authorization) return;
    if(!isPrivateMemberInteractiveSession(session)) return;
    const project=store.getProject(session.projectId);
    const member=team.resolveFor(project,session);
    const allowed=Boolean(member && !member.archivedAt && member.capabilities.workbenchAdmin);
    if(allowed) workbenchAppearance.bind(request,run);
  },assistantDelegations:()=>assistantDelegationsRef,assistantRuns:()=>assistantRuns,consolidation:()=>consolidation,memberMemory,restartMemberSessions,restartWhenRested:id=>reclaimerRef?.restartWhenRested(id),workItems,questions,pluginApprovals,council,channels,stateDir,contextReferences,store,auth,settings,taskWorkspaces,themes,owner,terminal,workspace,git,sessionLock,nativeBackends,plugins,diagrams,tasks,dispatch,orchestration,titles,riffetMcp,devices,mediaHub,adb,notices,streams,monitor,sessionCommands,allowOutsideRead,effectiveSettings,clientAccess:(request:FastifyRequest)=>{const {secure,granted}=accessOf(request);return {secure,capabilities:[...granted]};},recordSecurity,securityAudit,tlsFingerprint:serverTls.fingerprint,renameNative,readNativeInput,nativeRuns,externalSessions,terminalHolds,sweepColdTimeline:()=>timeline.sweepCold(),recordAuxiliaryCall};
  registerAuthRoutes(app,deps);
  registerBackendRoutes(app,deps);
  // `serverId` stays across restarts (pushes name it as `server`); `instanceId` is this process.
  // Unauthenticated on purpose: iOS reads it here to match a push to its server before it signs in; it is an id, not a credential.
  const serverId=readServerId(stateDir);
  app.get('/health',async()=>({ok:true,version:SERVER_VERSION,build:SERVER_BUILD,instanceId:options.instanceId,serverId,managedBy:LAUNCHED_BY,profile,protocol:PROTOCOL_INFO}));
  registerUpdateRoutes(app,stateDir);
  registerServiceRoutes(app,deps);
  registerProjectRoutes(app,deps);
  registerSessionRoutes(app,{...deps,chat:chatAdapter});
  registerChatRoutes(app,{...deps,chat:chatAdapter});
  registerExternalSessionRoutes(app,deps);
  registerMarkRoutes(app,deps);
  registerWorkItemRoutes(app,deps);
  registerTeamRoutes(app,deps);
  registerPluginApprovalRoutes(app,deps);
  registerCouncilRoutes(app,deps);
  const shares=new ShareService(deps);
  registerShareRoutes(app,deps,shares);
  const agentCalls=new AgentCallService({store,timeline,orchestration,
    team:()=>team,
    agents:()=>nativeBackends.catalog.listBackends({installation:'cached',staleOk:true}),
    capabilities:(backendId,profileId)=>nativeBackends.catalog.capabilitiesFor(backendId,profileId),
    callerMcpTimeoutSeconds:backendId=>backendRegistry.get(backendId)?.traits?.mcpToolTimeoutSeconds,
    // What the composer's model menu reads for the same project and provider: its models, and the account's quota.
    catalog:(backendId,profileId,projectId)=>nativeBackends.catalog.entry(backendId,store.getProject(projectId),profileId),
    usage:(backendId,profileId,projectId)=>nativeBackends.catalog.usage(backendId,store.getProject(projectId),profileId),
    worktree:projectId=>orchestration.callWorktree(projectId),
    cancel:(sessionId,runId)=>{dispatch.cancel(sessionId,runId);},
    interruptRun:(sessionId,runId)=>dispatch.interruptRun(sessionId,runId),
    notify:input=>{if(input.key)notices.upsert(input.key,{...input,source:'agent'});else notices.add({...input,source:'agent'});},
    resolveNotice:key=>{notices.removeByKey(key);},
    pruneNotices:predicate=>{notices.removeWhere(predicate);},
    label:backendId=>backendRegistry.get(backendId)?.label??backendId,
    isModelChat:backendId=>nativeBackends.isModelChat(backendId),
    log:(message,fields)=>app.log.warn(fields,message)});
  agentCallsRef=agentCalls;
  const workflows=new WorkflowService({
    store,resultReady,turnState,git,changes,outlineText:(path,text)=>workspace.outlineText(path,text),
    target:(projectId,step,attempt)=>agentCalls.workflowTarget(projectId,step,attempt),
    launch:(input,prompt,origin,ids,beforeLaunch)=>orchestration.start(input,prompt,origin,ids,{beforeLaunch}),
    answer:(sessionId,runId)=>agentCalls.answerOf(sessionId,runId),
    stop:(sessionId,runId)=>{dispatch.cancel(sessionId,runId);},
    worktree:projectId=>orchestration.workflowWorktree(projectId),
    workItem:id=>workItems.get(id),pinned:id=>orchestration.workflowVersionsInUse(id),
    log:error=>app.log.warn({err:error},'workflow execution'),
  });
  workflowsRef=workflows;
  workItems.connectWorkflows(workflows);
  registerWorkflowRoutes(app,workflows,deps);
  app.addHook('onReady',async()=>{workflows.recover();if(!lite)await orchestration.tick();});
  app.addHook('onClose',async()=>agentCalls.close());
  registerAgentCallRoutes(app,{store,agentCalls});
  const room=new RoomService({
    store, timeline, orchestration, summaries:turnSummaries,
    team:()=>team,
    agents:async()=>(await nativeBackends.catalog.listBackends({installation:'cached',staleOk:true})).filter(entry=>entry.backendId!==chatAdapter.id),
    capabilities:(backendId,profileId)=>nativeBackends.catalog.capabilitiesFor(backendId,profileId),
    cancel:(sessionId,runId)=>{dispatch.cancel(sessionId,runId);},
    interruptRun:(sessionId,runId)=>dispatch.interruptRun(sessionId,runId),
    label:backendId=>backendRegistry.get(backendId)?.label??backendId,
    log:(message,fields)=>app.log.warn(fields,message),
  });
  roomRef=room;
  app.addHook('onClose',async()=>room.close());
  registerRoomRoutes(app,{store,room,streams,auth});
  // One conversation's Agent messaging another that is already running (docs/SESSION-MESSAGES.md).
  sessionMessagesRef=new SessionMessageService({store,directory:()=>assistantRef,deliver:(sessionId,text,commandId)=>orchestration.deliver(sessionId,text,commandId),takesTools:async session=>Boolean((await nativeBackends.capabilities(session)).supportsRiffetTools)});
  const deletion=new SessionDeletion({store,stateDir,sessionCommands,sessionLock,dispatch,nativeBackends,terminal,ingest,liveIndex,timeline,turnSummaries,shares,orchestration,notices:{forget:ids=>{notices.forget(ids);for(const id of ids){questions.forget(id);remoteDelivery.cancelForSession(id);}}},workflows,agentCalls,room,conversationRules,riffetMcp,planFiles,
    onCleanupError:(sessionId,error)=>app.log.warn({err:error,sessionId},'deleted conversation file cleanup failed; retrying on next start')});
  deletionRef=deletion;
  // Seat conversations outlive a restart with their discussion; one no seat holds (its discussion is gone, or it was
  // created as the server stopped, before its seat recorded it) is removed.
  for(const orphan of store.listSessions().filter(item=>item.origin?.kind==='council'&&!(item.origin.groupId&&council.holds(item.origin.groupId,item.id))))void deletion.delete(orphan.id,[orphan.id]).catch(()=>undefined);
  for(const orphan of store.listSessions().filter(item=>item.origin?.kind==='room'&&!(item.origin.sessionId&&room.holdsSeat(item.origin.sessionId,item.id))))void deletion.delete(orphan.id,[orphan.id]).catch(()=>undefined);
  registerSessionDeletionRoutes(app,deletion);
  void deletion.resumeCleanup();
  const clientLogs=new ClientLogs(join(stateDir,'client-logs'));
  app.post<{Body:{name?:unknown;content?:unknown}}>('/api/client-logs',async(request)=>clientLogs.save(request.body?.name,request.body?.content));
  registerBrowserDiagnosticsRoutes(app,join(stateDir,'diagnostics','browser'));
  registerNativeRoutes(app,deps);
  registerSyncRoutes(app,{...deps,sync,timeline,turnSummaries,sessionMedia});
  registerTraceRoutes(app,deps);
  registerTerminalRoutes(app,deps);
  registerWorkspaceRoutes(app,deps);
  registerChangesRoutes(app,deps,timeline);
  registerOcrRoutes(app);
  registerUrlTitleRoutes(app,store);
  registerGitRoutes(app,deps,{
    pullRequest:(project,branch)=>codeHosting.pullRequestForProject(project,branch),
    createPullRequest:(project,branch,options)=>codeHosting.createPullRequestForProject(project,branch,options),
  },workflows);
  registerOrchestrationRoutes(app,deps);
  registerSettingsRoutes(app,deps);
  registerSecretRoutes(app,deps);
  registerWebhookRoutes(app,deps);
  registerThemeRoutes(app,deps);
  registerExtensionRoutes(app,deps);
  registerPluginRoutes(app,deps,cacheRegistry);
  registerDictationRoutes(app,deps);
  registerVoiceRoutes(app,{...deps,timeline});
  registerTaskRoutes(app,deps);
  registerCommandRoutes(app,deps);
  registerQueryRoutes(app,deps);
  registerAppearanceRoutes(app,{appearance});
  registerOwnerRoutes(app,deps);
  registerRiffetMcpRoutes(app,deps);
  registerWorkbenchAppearanceRoutes(app,{auth,workbenchAppearance,documentProofs});
  registerDeviceRoutes(app,deps);
  registerDeviceMediaRoutes(app,deps);
  registerChannelRoutes(app,deps);
  registerMailRoutes(app,{mail});
  registerCodeHostingRoutes(app,{codeHosting,getProject:id=>store.getProject(id)});
  // Links to other servers (docs/SERVER-LINKS.md). Dialing starts once the server can take forwarded connections.
  const links=new LinkService({stateDir,serverId,name:()=>hostname().replace(/\.local$/i,'').slice(0,64)||'Riffet',version:SERVER_VERSION,protocol:PROTOCOL_INFO,httpServer:()=>app.server,
    selfPorts:()=>{
      const address=app.server.address();
      const ports=new Set<number>();
      if(address&&typeof address!=='string'&&address.port>0)ports.add(address.port);
      if(options.port&&options.port>0)ports.add(options.port);
      for(const p of linksRef?.gateListenPorts()??[])ports.add(p);
      return ports;
    },
    log:message=>console.warn(message),
    onWebLoginRevoked:id=>auth.revokeWebLogin(id),
    onSecurityEvent:event=>{
      const actor:SecurityActor={kind:'link',id:event.serverId,name:event.name};
      // A pinned certificate that does not match is retried with backoff; once a minute in the record is enough.
      if(event.kind==='link-mismatch')securityAudit.recordOnce(`mismatch|${event.serverId}`,event.kind,actor,{subject:event.name,subjectId:event.serverId});
      else securityAudit.record(event.kind,actor,{subject:event.name,subjectId:event.serverId,...(event.detail?{detail:event.detail}:{})});
    }});
  linksRef=links;
  for(const entry of pendingLinkChangeListeners){if(!entry.cancelled)entry.unsubscribe=links.onChange(entry.listener);}
  pendingLinkChangeListeners.clear();
  links.onRevoke(id=>{ auth.revokeLink(id); remoteJobs.revokeLink(id); void remoteShells.revokeLink(id); remoteDelivery.cancelForServer(id); });
  registerLinkRoutes(app,{links,auth,deviceName:id=>auth.device(id)?.name,secure:request=>accessOf(request).secure,recordSecurity,remoteJobs,remoteInfo});
  registerRemoteSshRoutes(app,{links,auth,remoteShells,recordSecurity});
  app.addHook('onReady',async()=>{links.start();});
  // Background pushes to iOS devices, straight to APNs with the owner's key (docs/DEVICES.md §3「后台推送」).
  const apns=new ApnsClient({stateDir,...(options.push?.transport?{transport:options.push.transport}:{}),...(options.push?.retryDelaysMs?{retryDelaysMs:options.push.retryDelaysMs}:{})});
  const push=new PushService({serverId,store,auth,devices,apns,timing:options.push?.timing,
    interaction:session=>nativeBackends.interaction(session),
    isModelChat:id=>nativeBackends.isModelChat(id),
    latestReply:async sessionId=>{await timeline.ready(sessionId,'main');const turn=timeline.outline(sessionId,'main',1).turns.at(-1);return turn?timeline.turnText(sessionId,turn.turn)?.answer:undefined;}});
  devices.pushRoute=(deviceId,platform)=>push.route(deviceId,platform);
  // Every other device hears of a new device or linked server, so one the owner did not add is noticed (docs/TRANSPORT-SECURITY.md §7).
  const stopSecurityPush=securityAudit.subscribe(event=>{
    if(event.kind==='device-paired'||event.kind==='link-added')void push.security({kind:event.kind,name:event.subject??'',...(event.subjectId?{except:event.subjectId}:{})}).catch(()=>undefined);
  });
  app.addHook('onClose',async()=>{stopSecurityPush();});
  const linkedPush=new LinkedPush(links,push,()=>apns.configured());
  registerPushRoutes(app,{apns,push,linked:linkedPush,auth});
  // The shim reads the server's address from its credential file; it moves on every start.
  app.addHook('onListen',async()=>{
    const address=app.server.address();
    if(!address||typeof address==='string')return;
    const host=['0.0.0.0','::',''].includes(address.address)?'127.0.0.1':address.family==='IPv6'?`[${address.address}]`:address.address;
    try{riffetMcpCredentials.setUrl(`http://${host}:${address.port}`);}catch(error){app.log.warn({err:error},'Riffet MCP credential refresh failed');}
  });

  if(!lite){
    registerWebAssets(app, options.webRoot, documentProofs);
    // The math page and its KaTeX assets: the same engine the web bundle uses, for clients that have
    // no TeX renderer of their own (see `math-assets.ts`).
    registerMathAssets(app);
  }
  registerDiagramAssets(app,diagrams,!lite);
  registerContentPreview(app);
  registerPluginViewFrame(app);
  app.addHook('preClose',async()=>{for(const stream of streams){if('terminate' in stream)stream.terminate();else stream.end();}});
  registerStatsRoutes(app,{store,auth,subscribe:listener=>stats.subscribe(listener),streams,
    profileLabel:(backendId,profileId)=>isNativeBackendId(backendId)?settings.getNativeBackendProfiles(backendId).profiles.find(profile=>profile.id===profileId)?.name:undefined,
    backendLabel:backendId=>isNativeBackendId(backendId)?backendRegistry.get(backendId)?.label:undefined});
  const statsBackfill=new StatsBackfill({store,ledger:stats,backendIds:()=>nativeBackends.usageTranscriptBackendIds(),read:(sessionId,known,signal)=>nativeBackends.usageTranscript(sessionId,known,signal),busy:()=>eventLoopBusy()});
  // Not app.log: the daemon runs without a Fastify logger, and a stall nobody sees is the problem this reports.
  const loopHealthMonitor=startLoopHealth({warn:(fields,message)=>console.warn(`[riffet] ${message}`,fields)},options.profileStalls?join(stateDir,'diagnostics'):undefined);
  monitor.start();
  const reclaimer=new AgentReclaimer({store,terminal,nativeBackends,runtime:sessionLock,settings:()=>settings.getSettings(),defaults:{idleMinutes:resourcePolicy.agents.defaultIdleMinutes,memoryBytes:resourcePolicy.agents.defaultMemoryBytes},log:(message,fields)=>console.info(`[riffet] ${message}`,fields),usageFile:join(stateDir,'agent-usage.json'),sweepOrphans:options.sweepHostMux===false?undefined:table=>sweepOrphanMuxDaemons({ownSocketDir:terminal.socketDir,ownStateDir:stateDir,graceMs:AGENT_PROCESS_BUDGET.orphanGraceMinutes*60_000},table)});
  reclaimer.start();
  reclaimerRef=reclaimer;
  // Made before anyone can ask for it, so a phone opening the list sees it at once. A failure costs quick chat, not the server.
  try{quickChatProject(store,stateDir);}catch(error){console.warn('[riffet] quick chat project unavailable',error);}
  try{team.migrateLegacyAssistantOnce();}catch(error){console.warn('[riffet] team migration failed',error);}
  const stopAssistantWatch=assistantStanding.watch();
  // ---- Team members' background runs (docs/ASSISTANT.md §7, docs/TEAM.md) ----
  const ownerZone=()=>settings.getSettings().assistant?.timeZone??Intl.DateTimeFormat().resolvedOptions().timeZone;
  const memberMain=(memberId:string):string|undefined=>{
    try{
      return team.latestPrivateSession(memberId)?.id;
    }catch{return undefined;}
  };
  const memberConsolidationEnabled=(memberId:string):boolean=>{
    const member=team.find(memberId);
    if(!member||member.archivedAt)return false;
    return member.memory.consolidation;
  };
  const memberDailyLimit=(memberId:string):number=>{
    return team.find(memberId)?.budget.dailyRuns??ASSISTANT_BUDGET.dailyRuns;
  };
  // Set while a background run adds its notice: its push is the run's own.
  let addingForRun=false;
  // Made below: a queued run asks it whether it is still wanted.
  let supervision:Supervision|undefined;
  const runs=new AssistantRuns({store,settings:()=>settings.getSettings(),backends:()=>nativeBackends.catalog.listBackends({installation:'cached',staleOk:true}),
    resolveMember:(memberId,backends)=>{
      const member=team.find(memberId);
      if(!member||member.archivedAt)return undefined;
      let project;
      try{project=store.getProject(member.projectId);}catch{return undefined;}
      if(project.archivedAt)return undefined;
      const choice=memberChoice(member.target,backends);
      return {memberId:member.id,project,choice,dailyRuns:memberDailyLimit(member.id)};
    },
    noticeSessionOf:memberMain,
    waitsOnOwner:sessionId=>questions.isOpen(sessionId),
    dailyLimit:memberDailyLimit,
    totalDailyLimit:()=>team.list().reduce((sum,member)=>sum+member.budget.dailyRuns,0),
    start:(body,text,origin,ids)=>orchestration.start(body,text,origin,ids),
    archive:async sessionId=>{await patchSession(deps,sessionId,{archived:true});},
    remove:async sessionId=>{await deletion.delete(sessionId,[sessionId]);},
    markStuck:(workItemId,note)=>workItems.markStuck(workItemId,note),
    notice:(sessionId,body)=>{addingForRun=true;try{notices.add({sessionId,body,source:'agent'});}finally{addingForRun=false;}},
    push:(sessionId,body,key)=>push.notice(sessionId,body,key),
    renderMemory:batch=>{
      if(!consolidation)throw new AppError('SERVICE_STARTING','Memory consolidation is starting',503);
      return consolidation.render(batch);
    },
    completeMemory:(run,report)=>{
      const batch=run.memoryBatch;
      if(!batch||!consolidation?.validate(batch))throw new AppError('MEMORY_BATCH_STALE','Memory sources or settings changed',409);
      memberMemory.applyReport(run,report,(source,quote)=>consolidation!.quoted(source,quote));
      consolidation.confirm(batch);
    },
    wanted:run=>{
      const owner=run.memberId;
      const member=owner?team.find(owner):undefined;
      if(!member||member.archivedAt)return false;
      if(run.job==='supervise')return Boolean(run.subject&&supervision?.wanted(run.subject,run.key));
      if(run.job==='consolidate')return Boolean(run.memoryBatch&&consolidation?.validate(run.memoryBatch));
      if(!member.capabilities.delegations)return false;
      try{return Boolean(run.subject&&assistantDelegationsRef?.wantsRun(run.subject,run.key));}catch{return false;}
    }});
  memberMainRef=memberMain;
  for(const member of team.list()){
    for(const session of team.privateSessions(member.id)){
      if(riffetMcp.mainNeedsToolRefresh(session.id))reclaimer.restartWhenRested(session.id);
    }
  }
  // What an agent tells the owner with notify_user, or a wake-up's notice, reaches their phone too; a background run
  // pushes its own, and records whether it went out (docs/ASSISTANT.md §7.1).
  const stopNoticePush=notices.subscribe(notice=>{
    if(addingForRun||notice.kind==='waiting'||!notice.sessionId)return;
    void push.notice(notice.sessionId,[notice.title,notice.body].filter(Boolean).join(' · '),`notice-${notice.id}`).catch(()=>undefined);
  });
  assistantRuns=runs;
  const queue=(job:'supervise'|'delegation',key:string,brief:Record<string,string|number>,subject:string|undefined,memberId:string)=>{const before=runs.has(key);return runs.enqueue(job,key,brief,subject,memberId).state==='queued'&&!before;};
  const memberDelegationState=(memberId:string):'active'|'paused'|'deleted'=>{
    const member=team.find(memberId);
    if(!member)return 'deleted';
    if(member.archivedAt||!member.capabilities.delegations)return 'paused';
    return 'active';
  };
  const delegations=new AssistantDelegations({store,timeZone:ownerZone,locale:ownerLocale,nextCron:(cron,after,zone)=>nextCronTime(parseCron(cron),after,zone),
    taskStatuses:{
      baseline:reference=>workItems.taskStatusBaseline(reference),
      events:(id,cursor,limit)=>workItems.taskStatusEvents(id,cursor,limit),
      subscribe:listener=>workItems.onStatusChange(listener)},
    fire:({delegation,reason,payload,key,replyLanguage})=>{if(delegation.memberId)queue('delegation',key,{goal:delegation.goal,attention:delegation.attention,trigger:JSON.stringify(delegation.trigger),until:delegation.until??'until ended by the user',cursor:delegation.cursor??'(none yet)',reason,payload:payload||'(no payload)',replyLanguage},delegation.id,delegation.memberId);},
    pluginEvents:{declared:topic=>plugins.assistantEventDeclared(topic),backlog:id=>runs.pendingCount('delegation',id)},
    webhooks:{exists:id=>webhooks.exists(id)},
    memberState:memberDelegationState,
    expired:delegation=>{if(delegation.memberId&&memberDelegationState(delegation.memberId)!=='deleted')runs.addPending(undefined,`委托「${delegation.goal.slice(0,80)}」已到期结束。`,delegation.memberId);},
    changed:delegation=>{
      if(delegation.state==='ended'){
        for(const item of workItems.list()){
          if(item.watch?.delegationId!==delegation.id)continue;
          const {delegationId:_,...rest}=item.watch;
          workItems.patch(item.id,{watch:Object.keys(rest).length?rest:null});
        }
      }
      store.workItemsChanged();
    }});
  assistantDelegationsRef=delegations;
  consolidation=new Consolidation({store,
    targets:memberId=>team.list().filter(member=>!memberId||member.id===memberId).map(member=>{
      const sessionIds=team.privateSessions(member.id,'all')
        .filter(session=>{
          const project=store.findProject(session.projectId);
          return Boolean(project&&team.allowsMemoryProject(member,project)&&team.resolveFor(project,session)?.id===member.id);
        })
        .map(session=>session.id);
      return {memberId:member.id,cwd:team.memberDir(member.id),userFile:globalUserProfilePath(stateDir),sessionIds,enabled:memberConsolidationEnabled(member.id)};
    }),
    timeZone:ownerZone,
    locale:ownerLocale,
    enqueue:(batch,{messages:_messages,...brief},attempt)=>{runs.enqueue('consolidate',`consolidate:${batch.id}`,brief,undefined,batch.memberId,{batch,attempt});},
    latest:id=>runs.latestConsolidation(id),
    atLimit:id=>runs.atLimit(id),
    revision:id=>memberMemory.revision(id),
    withdrawn:(memberId,sessionId,messageId)=>memberMemory.withdrawn(memberId,{sessionId,messageId}),
    keepAlive:async sessionId=>{
      const session=store.getSession(sessionId);
      if(!session.backendProfileId)return;
      await nativeBackends.touchStored(session);
    }});
  // 核验 (docs/TASK-BOARD.md §6.1): a submission is checked read-only by the Agent set for it; 跟进 waits for the check.
  const verification=new Verification({store,workItems,
    verifier:()=>settings.getSettings().workItems?.verifier,
    consult:(caller,target,prompt,text,beforeStart)=>agentCalls.consultFor(caller,target,prompt,text,beforeStart),
    answer:(sessionId,runId)=>agentCalls.answerOf(sessionId,runId),
    checked:workItemId=>supervision?.checked(workItemId),
    log:(message,fields)=>console.warn(`[riffet] ${message}`,fields)});
  // 跟进 (docs/TASK-BOARD.md §5.2): the member that planned the task, else the board's; it has to be there and orchestrate.
  const supervisorOf=(item:{supervisorMemberId?:string}):string|undefined=>{
    const id=item.supervisorMemberId??settings.getSettings().workItems?.supervisor;
    const member=id?team.find(id):undefined;
    return member&&!member.archivedAt&&member.capabilities.orchestrate?member.id:undefined;
  };
  supervision=new Supervision({store,workItems,supervisor:supervisorOf,
    verifying:workItemId=>verification.verifying(workItemId),
    enqueue:(key,brief,workItemId,memberId)=>{queue('supervise',key,brief,workItemId,memberId);},pending:workItemId=>runs.pending('supervise',workItemId),
    agentLabel:backendId=>(backendId&&isNativeBackendId(backendId)?backendRegistry.get(backendId)?.label:undefined)??backendId??'Agent',
    locale:ownerLocale});
  assistantWork={
    report:(sessionId,outcome,text,memory)=>runs.report(sessionId,outcome,text,undefined,memory) as {outcome:string},
    memory:(sessionId,args)=>{
      const run=runs.bySession(sessionId);
      if(run?.memoryBatch&&!consolidation?.validate(run.memoryBatch))throw new AppError('MEMORY_BATCH_STALE','Memory sources or settings changed',409);
      return memberMemory.tool(sessionId,args,run);
    },
    boundWorkItem:sessionId=>{
      const run=runs.bySession(sessionId);
      if(run?.job==='supervise') return run.subject;
      if(run?.job!=='delegation' || typeof run.brief.trigger!=='string') return undefined;
      try { const trigger=JSON.parse(run.brief.trigger); return trigger?.kind==='task-status' && typeof trigger.workItemId==='string' ? trigger.workItemId : undefined; }
      catch { return undefined; }
    },
    supervised:sessionId=>{const run=runs.bySession(sessionId);return run?.job==='supervise'&&run.subject?{workItemId:run.subject,runId:run.id}:undefined;},
    delegations:{list:memberId=>delegations.list(memberId),create:(input,memberId)=>delegations.create(input,memberId),update:(id,input,memberId)=>delegations.update(id,input,memberId),end:(id,by,memberId)=>delegations.end(id,by,memberId)},
  };
  const stopAssistantWork:Array<()=>void>=lite?[]:[runs.watch(),delegations.start(),consolidation.start(),supervision.start(),verification.start()];
  // Tasks whose last prerequisite was done while the server was stopping (docs/TASK-BOARD.md §4.4).
  if(!lite){
    const resumeWaiting=setTimeout(()=>{try{workItems.resumeWaiting();}catch(error){console.warn('[riffet] waiting tasks were not started',error instanceof Error?error.message:error);}},15_000);
    resumeWaiting.unref?.();
    stopAssistantWork.push(()=>clearTimeout(resumeWaiting));
  }
  // docs/ASSISTANT.md §8.2: the capability packs of the enabled plugins are kept in `<stateDir>/team/packs/`; continuous members' CLIs restart when they change.
  let packProblemIds=new Set<string>();
  let packSync:Promise<unknown>=Promise.resolve();
  const teamPacksDir=join(stateDir,'team');
  const syncPacks=()=>{packSync=packSync.then(async()=>{
    const sources=plugins.assistantPackSources();
    if(!sources.length&&!packProblemIds.size&&!existsSync(join(teamPacksDir,'packs')))return;
    const result=await syncPluginPacks(teamPacksDir,sources);
    for(const id of packProblemIds)plugins.setAssistantPackProblem(id,undefined);
    packProblemIds=new Set(result.problems.keys());
    for(const [id,problem] of result.problems)plugins.setAssistantPackProblem(id,problem);
    if(result.changed)restartMemberSessions();
  }).catch(error=>console.warn('[riffet] plugin capability packs were not synced',error));};
  if(!lite){
    stopAssistantWork.push(plugins.onChange(syncPacks));
    syncPacks();
    workItems.retitleBriefConversations();
    workItems.dropComposerItems();
  }
  const quickChats=new QuickChatSweeper({store,settings:()=>settings.getSettings(),
    archive:sessionId=>patchSession(deps,sessionId,{archived:true}),
    log:(message,fields)=>console.info(`[riffet] ${message}`,fields),
    isModelChat:id=>nativeBackends.isModelChat(id)});
  if(!lite){
    quickChats.start();
    statsBackfill.start();
    titles.start();
  }
  const stopPressureMonitor=pressureMonitor.start();
  const stopCacheTrim=cacheRegistry.startAutoTrim({
    isBusy:()=>{
      if(streams.size>0||terminal.viewerCount()>0||monitor.inFlightRequests>0)return true;
      const sessions=store.stateCounts().sessions;
      return ['starting','running','waiting','cancelling'].some(state=>(sessions[state]??0)>0);
    },
    idleMs:profileBudget.idleTrimMs,
    managedSoftLimitBytes:profileBudget.managedSoftLimitBytes,
    pressure:()=>pressureMonitor.snapshot().memory,
  });
  const stopMaintenance=startAppMaintenance({store,workspace,deletion,contextReferences,log:app.log});
  app.addHook('onClose',async()=>{
    // Each step runs even when an earlier one throws: a failed backend shutdown must not leave the database open.
    const steps:Array<[string,()=>unknown]>=[['workflows',()=>workflows.close()],['pressure-monitor',()=>stopPressureMonitor()],['cache-trim',()=>stopCacheTrim()],['image-ocr',()=>closeImageOcr()],['remote-jobs',()=>{stopWatchingRemoteDeliveryRuns();stopWatchingRemoteDeliveryState();remoteDelivery.close();remoteJobs.close();return remoteShells.close();}],['links',()=>links.close()],['assistant',()=>{stopWatchingAppearance();stopAssistantWatch();stopNoticePush();for(const stop of stopAssistantWork)stop();}],['council',()=>council.close()],['titles',()=>titles.close()],['turn-summaries',()=>turnSummaries.close()],['stats-backfill',()=>statsBackfill.close()],['orchestration',()=>orchestration.close()],['channels',()=>channels.close()],['mail',()=>mail.stop()],['code-hosting',()=>codeHosting.stop()],['approvals',()=>{stopApprovalSweep();pluginApprovals.close();}],['push',()=>{push.close();apns.close();}],['t2',async()=>{await t2.stopAll();t2.dispose();}],['devices',()=>devices.close()],['dispatch',()=>{const workers=dispatch.close();nativeBackends.quiesce();return workers;}],['reclaim',()=>reclaimer.stop()],['terminal-holds',()=>terminalHolds.stop()],['quick-chat',()=>quickChats.stop()],['sync-ingest',()=>{stopJournalingInputs();ingest.close();}],['plugin-backends',()=>pluginBackends.close()],['native-backends',()=>nativeBackends.closeAll()],['tasks',()=>tasks.close()],['integrations',()=>{stopDiagramUpdates();diagrams.update([]);return plugins.close();}],['terminal',()=>terminal.closeAll()],['stats',()=>stats.close()],['work-items',()=>workItems.close()],['search-index',()=>{offIndexFeed();offServiceFeed();liveIndex.close();}],['loop-health',()=>loopHealthMonitor.stop()],['monitor',()=>monitor.stop()],['maintenance',()=>stopMaintenance()],['timeline',()=>timeline.close()],['journal-feed',()=>journalFeed.close()],['git',()=>git.close()],['changes',()=>changes?.close()],['code-index',()=>workspace.close()],['integrity-check',()=>cancelIntegrityCheck()],['wal-checkpoints',()=>stopWalCheckpoints()],['compat-signals',()=>closeCompatSignals(stateDir)],['model-sources',releaseSources],['file-snapshots',releaseSnapshots],['store',()=>store.close()]];
    for(const [name,step] of steps){
      try{await step();}catch(error){console.error(`[riffet] shutdown step ${name} failed:`,error);}
    }
  });
  return {app,profile,workflows,cacheRegistry,links,registeredRoutes,workItems,pluginApprovals,team,assistant:assistantRef,assistantRuns:runs,assistantDelegations:delegations,consolidation,channels,contextReferences,store,auth,riffetMcp,devices,push,notices,terminal,nativeBackends,plugins,tasks,dispatch,orchestration,workspace,git,settings,taskWorkspaces,themes,stateDir,timeline,ingest,quickChats};
}
const gzipAsync=promisify(gzip);
