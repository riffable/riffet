import type { IncomingHttpHeaders } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger, FastifyRequest } from 'fastify';
import type { PluginAgentHost, PluginAgentRunProgress, PluginAgentRunRequest, PluginAgentRunResult, PluginManifest } from '@riffet/plugin-api';
import { executionOfLifecycle, lifecycleOf } from './store/run-lifecycle.js';
import { SERVER_BUDGET, STORAGE_BUDGET, type NativeBackendCapabilities, type NativeRunInput, type NativeStatus, type Run, type SecurityActor, type SecurityEventKind } from '../../../packages/contracts/src/index.js';
import type { SecurityAudit } from './access/audit.js';
import { RoutePatterns, routeAccess, type Capability } from './access/capabilities.js';
import { grantsFor } from './access/grants.js';
import { secureTransport, trustedNetworks } from './access/transport.js';
import type { AgentTeamService } from './assistant/team.js';
import { isPrivateMemberInteractiveSession } from './session-audience.js';
import type { Auth, AuthContext } from './auth.js';
import { complete, GatewayHttpError, type CompletionMetrics } from './auxiliary/gateway.js';
import { auxiliaryEndpoint, type GatewayProfiles } from './auxiliary/models.js';
import type { AuxiliaryCallRecorder } from './auxiliary/telemetry.js';
import { SCREEN_TASK_SYSTEM_PROMPT, type ScreenTaskDecider } from './riffet-mcp/screen-task-runner.js';
import { isNativeBackendId, type NativeBackendRegistry } from './backends/registry.js';
import type { NativeBackendService } from './backends/service.js';
import { quickChatProject } from './chat/quick-chat.js';
import { sessionReferenceInputs } from './context-references/input.js';
import type { SessionReferenceService } from './context-references/service.js';
import { AgentSeats, councilProject } from './council/seats.js';
import { CouncilService } from './council/service.js';
import { AppError, requireString } from './errors.js';
import { peerPath } from './links/forward.js';
import type { LinkService } from './links/service.js';
import { linkWebOfRequest } from './links/socket.js';
import { agentMentionInputs } from './native/agent-mentions.js';
import type { NativeDispatcher } from './native/dispatch.js';
import { resolveNativeSessionInput } from './native/session-input.js';
import type { OrchestrationService } from './orchestration/service.js';
import type { SessionCommands } from './orchestration/session-commands.js';
import type { NativeMessageBody } from './routes/deps.js';
import { SERVER_FORWARD_ROUTE } from './routes/links.js';
import type { SessionDeletion } from './session-deletion.js';
import type { SettingsService } from './settings/index.js';
import { measuredRun } from './stats/query.js';
import type { Store } from './store.js';
import type { TranscriptIngest } from './sync/ingest.js';
import type { TimelineService } from './timeline/service.js';
import type { WorkItemService } from './work-items/index.js';
import type { WorkspaceService } from './workspace/index.js';

export function createActiveWorkbenchRunResolver(deps: {
  store: Store;
  nativeBackends: () => NativeBackendService;
  team: () => AgentTeamService | undefined;
}): (sessionId: string) => string | undefined {
  return (sessionId) => {
    const session = deps.store.getSession(sessionId);
    if (!isPrivateMemberInteractiveSession(session)) return undefined;
    const project = deps.store.getProject(session.projectId);
    if (project.archivedAt) return undefined;
    const member = deps.team()?.resolveFor(project, session);
    if (!member || member.archivedAt || !member.capabilities.workbenchAdmin) return undefined;
    const turn = deps.nativeBackends().ownedForegroundTurn(sessionId);
    if (!turn) return undefined;
    const run = deps.store.getRun(turn.ownerRunId);
    if (
      run.sessionId !== sessionId
      || !runStateIs(run, 'app-wiring.createActiveWorkbenchRunResolver', 'running')
      || !run.native
      || (lifecycleOf(run) ? lifecycleOf(run)!.role === 'steer' : Boolean(run.native.intent))
      || run.native.nativeSessionId !== turn.nativeSessionId
      || (run.native.nativeTurnId && run.native.nativeTurnId !== turn.turnId)
    ) return undefined;
    return run.id;
  };
}

export function createNativeInputReader(workspace: WorkspaceService) {
  return async (body: NativeMessageBody, options: { validateAttachments?: boolean } = {}): Promise<NativeRunInput> => {
    const text = requireString(body?.text, 'text', 100_000).trim();
    if (!text) throw new AppError('INVALID_PROMPT', 'Enter a message');
    if (body.attachments !== undefined && (!Array.isArray(body.attachments) || body.attachments.length > 20)) {
      throw new AppError('INVALID_ATTACHMENTS', 'Use at most 20 attachments');
    }
    const attachmentIds = (body.attachments ?? []).map((item) => requireString(item?.id, 'attachment.id', 100));
    // Metadata and a stat prove the file is there and intact; the bytes are read at delivery.
    if (options.validateAttachments !== false) {
      for (const id of attachmentIds) await workspace.readAttachmentMetadata(id);
    }
    if (body.context !== undefined && (!Array.isArray(body.context) || body.context.length > 20)) {
      throw new AppError('INVALID_CONTEXT', 'Use at most 20 file references');
    }
    const context = (body.context ?? []).map((item) => {
      const path = requireString(item?.path, 'context.path', 8192);
      if (item.line !== undefined && (!Number.isSafeInteger(item.line) || item.line < 1)) {
        throw new AppError('INVALID_LINE', 'Reference line must be a positive integer');
      }
      return { path, ...(item.line !== undefined ? { line: item.line } : {}) };
    });
    if (body.expectedConfigRevision !== undefined && (!Number.isSafeInteger(body.expectedConfigRevision) || body.expectedConfigRevision < 0)) {
      throw new AppError('INVALID_CONFIG_REVISION', 'Configuration revision must be a non-negative integer');
    }
    const references = sessionReferenceInputs(body.references);
    const agents = agentMentionInputs(body.agents);
    return { text, attachmentIds, context, ...(references ? { references } : {}), ...(agents ? { agents } : {}) };
  };
}

/** What the older `run.state` said of a native run, read from its lifecycle (a run without `native` keeps the older value). */
export function runStateIs(run: Run, label: string, state: 'queued' | 'running' | 'ended'): boolean {
  const legacy = state === 'ended' ? run.state !== 'queued' && run.state !== 'running' : run.state === state;
  const life = lifecycleOf(run);
  if (!life) return legacy;
  const execution = executionOfLifecycle(life);
  const queued = ['queued', 'preparing', 'fenced'].includes(life.ingress.kind);
  const running = life.role === 'steer' ? Boolean(life.target.open) : execution?.kind === 'running';
  return state === 'queued' ? queued : state === 'running' ? running : !(queued || running);
}

/** `run.native?.delivery === 'observed'`, read from the lifecycle. */
function observedRun(run: Run, label: string): boolean {
  const legacy = run.native?.delivery === 'observed';
  const life = lifecycleOf(run);
  return life ? life.ingress.kind === 'delivered' : legacy;
}

function isWaitingPluginRun(run: Run, status: NativeStatus | undefined, observedAtStatus: boolean): boolean {
  if (!runStateIs(run, 'app-wiring.isWaitingPluginRun', 'running') || status?.phase !== 'attention') return false;
  const owner = run.native?.ownerRunId ?? run.id;
  const turn = status.activeTurn;
  if (turn?.ownerRunId) return turn.ownerRunId === owner;
  if (turn) return turn.turnId === run.native?.nativeTurnId
    && (!run.native.nativeSessionId || run.native.nativeSessionId === turn.nativeSessionId);
  if (status.activeTurnId) return status.activeTurnId === owner || status.activeTurnId === run.native?.nativeTurnId;
  // Older backends can signal attention without a turn id. Use a status seen after this run's receipt.
  return observedAtStatus && observedRun(run, 'app-wiring.isWaitingPluginRun.observed');
}

/** Wait for a submitted run and hold the live readers for as long as the plugin is observing it. */
async function awaitPluginAgentRun(
  { store, timeline, ingest, dispatch, nativeBackends }: {
    store: Store; timeline: TimelineService; ingest: TranscriptIngest;
    dispatch: NativeDispatcher; nativeBackends: NativeBackendService;
  },
  run: Run,
  request: PluginAgentRunRequest,
): Promise<PluginAgentRunResult> {
  const { sessionId } = run;
  const timeoutMs = Math.min(15 * 60_000, Math.max(5_000, Math.floor(request.timeoutMs ?? 5 * 60_000)));
  const { onProgress, signal } = request;
  type SettledRun = Run & { state: PluginAgentRunResult['status'] };
  const terminal = (run: Run): run is SettledRun => runStateIs(run, 'app-wiring.awaitPluginAgentRun.terminal', 'ended');
  let previous: PluginAgentRunProgress | undefined;
  const report = (progress: PluginAgentRunProgress) => {
    if (!onProgress || signal?.aborted) return;
    if (previous?.status === progress.status && previous.answer === progress.answer
      && previous.activeTool === progress.activeTool && previous.stepCount === progress.stepCount) return;
    previous = progress;
    try { void Promise.resolve(onProgress({ ...progress })).catch(() => undefined); }
    catch { /* A plugin observer cannot fail the run. */ }
  };
  const settled = await new Promise<SettledRun>((resolve, reject) => {
    let current = run;
    let nativeStatus: NativeStatus | undefined;
    let observedAtStatus = false;
    let closed = false;
    let scheduled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let offRun: (() => void) | undefined;
    let offTimeline: (() => void) | undefined;
    let control: ReturnType<NativeBackendService['watchControl']> | undefined;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      offRun?.();
      offTimeline?.();
      signal?.removeEventListener('abort', onAbort);
      try { control?.close(); } catch { /* The wait has already released its subscriptions. */ }
    };
    const finish = (current: SettledRun) => { cleanup(); resolve(current); };
    const fail = (error: Error) => { cleanup(); reject(error); };
    const onAbort = () => fail(new AppError('PLUGIN_AGENT_ABORTED', 'Agent run wait aborted', 499));
    const waiting = () => isWaitingPluginRun(current, nativeStatus, observedAtStatus);
    const publish = () => {
      if (closed) return;
      try {
        report({ sessionId, runId: current.id, status: waiting() ? 'waiting' : current.state, ...timeline.turnProgress(sessionId, timeline.runTurn(current)) });
      } catch { /* A progress read does not affect the run or the final answer. */ }
    };
    const schedule = () => {
      if (!onProgress || scheduled || closed) return;
      scheduled = true;
      // Read once per fold and keep plugin callbacks off the store's write stack.
      queueMicrotask(() => { scheduled = false; publish(); });
    };
    const updateStatus = (status: NativeStatus) => {
      const wasWaiting = waiting();
      nativeStatus = status;
      observedAtStatus = runStateIs(current, 'app-wiring.awaitPluginAgentRun.running', 'running') && observedRun(current, 'app-wiring.awaitPluginAgentRun.observed');
      if (wasWaiting !== waiting()) schedule();
    };
    try {
      if (signal?.aborted) onAbort();
      else {
        signal?.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(() => fail(new AppError('PLUGIN_AGENT_TIMEOUT', `Agent run did not settle within ${Math.round(timeoutMs / 1000)}s`, 504)), timeoutMs);
        timer.unref?.();
        offRun = store.onRunChanged(changed => {
          if (changed.id !== run.id) return;
          current = changed;
          if (terminal(changed)) finish(changed);
          else schedule();
        });
        current = store.getRun(run.id);
        if (terminal(current)) finish(current);
        else if (onProgress) {
          offTimeline = timeline.subscribe(sessionId, 'main', change => {
            const owner = current.native?.ownerRunId ?? current.id;
            const belongs = (row: { turn: string; runId?: string }) => row.runId === owner || row.turn === `run:${owner}`
              || (current.native?.nativeTurnId && row.turn === `native:${sessionId}:${current.native.nativeTurnId}`);
            if (change.type === 'reset'
              || (change.type === 'outline' && change.turns.some(belongs))
              || (change.type === 'rows' && (change.deletes.length || change.upserts.some(belongs)))) schedule();
          });
          publish();
        }
      }
      dispatch.kick();
      if (onProgress && !closed) {
        // The dispatcher already holds the transcript reader, including in a conversation without a client.
        try {
          const watch = nativeBackends.watchControl(sessionId, message => { if (message.type === 'status') updateStatus(message.status); });
          if (closed) watch.close();
          else { control = watch; updateStatus(watch.status()); }
        } catch { /* Status may be unavailable while the provider starts. */ }
      }
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
  await ingest.read(sessionId)?.catch(() => undefined);
  await timeline.ready(sessionId, 'main').catch(() => undefined);
  const turn = timeline.runTurn(settled) ?? timeline.outline(sessionId, 'main', 20).turns.find((item) => item.runId === settled.id);
  const final = timeline.turnProgress(sessionId, turn);
  const settledAnswer = settled.state === 'completed' && turn ? timeline.turnText(sessionId, turn.turn)?.answer : undefined;
  const answer = (settledAnswer ?? final.answer).trim();
  const result: PluginAgentRunResult = {
    sessionId,
    runId: settled.id,
    status: settled.state,
    answer,
    ...(settled.error ? { error: settled.error } : {}),
    ...(settled.native?.resolvedConfig?.model ? { model: settled.native.resolvedConfig.model } : {}),
  };
  try { Object.assign(result, measuredRun(store.db, sessionId, run.id)); } catch { /* Metrics are optional. */ }
  report({ sessionId, runId: settled.id, status: result.status, answer, stepCount: final.stepCount });
  return result;
}

export function createPluginAgentHostFactory(deps: {
  store: Store;
  settings: SettingsService;
  nativeBackends: NativeBackendService;
  auth?: { device(id: string): unknown };
  team: AgentTeamService;
  memberMain: (memberId: string) => string | undefined;
  sessionCommands: SessionCommands;
  dispatch: NativeDispatcher;
  ingest: TranscriptIngest;
  timeline: TimelineService;
}): (pluginId: PluginManifest['id']) => PluginAgentHost {
  const { store, settings, nativeBackends, auth, team, memberMain, sessionCommands } = deps;
  return (pluginId) => ({
    listBackends: async () => (await nativeBackends.catalog.listBackends({ installation: 'cached', staleOk: true })).map((entry) => ({
      id: entry.backendId,
      label: entry.label,
      available: entry.available,
      ...(entry.capabilities.consultPermission ? { consultPermission: entry.capabilities.consultPermission } : {}),
      supportsStopOnAbort: entry.capabilities.supportsInterrupt,
      ...(entry.defaultModel ? { defaultModel: entry.defaultModel } : {}),
    })),
    listModels: async (backendId, projectId) => {
      const project = projectId ? store.getProject(projectId) : undefined;
      if (project?.system || project?.archivedAt) throw new AppError('PROJECT_NOT_FOUND', 'Choose an active project', 404);
      return (await nativeBackends.catalog.entry(backendId, project)).models;
    },
    listMembers: () => team.list().map((member) => {
      const mainSessionId = memberMain(member.id);
      return {
        id: member.id,
        name: member.name,
        ...(member.description ? { description: member.description } : {}),
        scope: member.scope.kind,
        ...(member.scope.projectIds?.length ? { projectIds: member.scope.projectIds } : {}),
        ...(mainSessionId ? { mainSessionId } : {}),
        ...(member.target?.backendId ? { backendId: member.target.backendId } : {}),
        ...(member.target?.model ? { model: member.target.model } : {}),
      };
    }),
    listProjects: () => store.listProjects().filter((project) => !project.archivedAt && !project.system).map((project) => ({
      id: project.id,
      name: project.name,
      cwd: project.cwd,
    })),
    run: async (request) => {
      const prompt = typeof request.prompt === 'string' ? request.prompt.trim() : '';
      if (!prompt) throw new AppError('INVALID_INPUT', 'prompt is required');
      const target = request.target ?? {};
      const stopOnAbort = request.stopOnAbort === true;
      if (stopOnAbort && target.sessionId) throw new AppError('INVALID_INPUT', 'stopOnAbort requires a new conversation');
      if (request.signal?.aborted) throw new AppError('PLUGIN_AGENT_ABORTED', 'Agent run wait aborted', 499);
      const commandId = request.commandId?.trim() || randomUUID();
      const input = { text: prompt, attachmentIds: [], context: [] };
      let run: Run;
      if (target.sessionId) {
        const session = store.getSession(target.sessionId);
        if (session.archivedAt) throw new AppError('SESSION_ARCHIVED', 'Restore this conversation before continuing it', 409);
        if (session.kind !== 'native') throw new AppError('NOT_NATIVE', 'Only native conversations accept text input', 409);
        const existing = store.findRunByCommand(session.id, commandId);
        if (existing) {
          run = store.acceptNativeRun(session.id, commandId, input, existing.native!.config);
        } else {
          sessionCommands.admit(session);
          nativeBackends.assertAvailable(session);
          run = store.acceptNativeRun(session.id, commandId, input, { model: session.model, mode: session.mode, approval: session.approval });
        }
      } else {
        const sessionInput = await resolveNativeSessionInput({ store, settings, nativeBackends, auth, team: () => team }, {
          ...(target.memberId ? { agentMemberId: target.memberId } : { agentMemberId: null }),
          ...(target.projectId ? { projectId: target.projectId } : {}),
          ...(target.backendId ? { backendId: target.backendId } : {}),
          ...(target.profileId ? { backendProfileId: target.profileId } : {}),
          ...(target.model ? { model: target.model } : {}),
          ...(target.approval ? { approval: target.approval } : {}),
          ...(target.title ? { title: target.title } : {}),
        });
        if (request.signal?.aborted) throw new AppError('PLUGIN_AGENT_ABORTED', 'Agent run wait aborted', 499);
        const created = store.createNativeSubmission(randomUUID(), { ...sessionInput, origin: { kind: 'plugin', pluginId }, ...(request.listed === false ? { listed: false } : {}) }, commandId, input);
        run = created.run;
      }

      try {
        return await awaitPluginAgentRun(deps, run, request);
      } catch (error) {
        if (stopOnAbort && error instanceof AppError && (error.code === 'PLUGIN_AGENT_ABORTED' || error.code === 'PLUGIN_AGENT_TIMEOUT')) {
          // Never issue a session-wide stop: another input can have started while the observer was detaching.
          const stopped = await deps.dispatch.interrupt(run.sessionId, { requestId: randomUUID(), commandId }).catch(() => undefined);
          if (stopped?.id !== run.id || store.listActiveRuns(run.sessionId).some(active => active.id === run.id)) {
            throw new AppError('PLUGIN_AGENT_STOP_UNCONFIRMED', 'Check the original conversation before retrying', 409, { sessionId: run.sessionId, runId: run.id });
          }
        }
        throw error;
      }
    },
  });
}

export type ControlCapabilityEntry = {
  supportsInterrupt: boolean;
  supportsTargetedStop: boolean;
  supportsSteer?: boolean;
  steerCapabilities?: NativeBackendCapabilities['steerCapabilities'];
  slashCommands?: NativeBackendCapabilities['slashCommands'];
  compactCommand?: NativeBackendCapabilities['compactCommand'];
};

export function createControlCapabilityTracker(
  backendRegistry: NativeBackendRegistry,
  nativeBackends: NativeBackendService,
  workspace?: Pick<WorkspaceService, 'peekAttachmentMime' | 'readAttachmentMetadata'>,
) {
  // Read on the sync tick, which cannot await. A known backend defaults to interrupt and targeted stop until `capabilitiesFor` fills this cache; when it resolves, active sync streams refresh `control`.
  const cache = new Map<string, ControlCapabilityEntry>();
  const pending = new Set<string>();
  const pendingAttachments = new Set<string>();
  const failedAttachments = new Set<string>();
  const refreshListeners = new Set<() => void>();
  const notifyRefresh = () => {
    for (const listener of refreshListeners) {
      try { listener(); } catch { /* each stream is independent */ }
    }
  };
  const capabilities = (session: { backendId?: string; backendProfileId?: string }) => {
    const backendId = session.backendId;
    if (!backendId || !isNativeBackendId(backendId)) return undefined;
    if (!backendRegistry.get(backendId)) return undefined;
    const key = `${backendId}\n${session.backendProfileId ?? ''}`;
    const cached = cache.get(key);
    if (!cached && !pending.has(key)) {
      pending.add(key);
      // A profile that no longer resolves (deleted, renamed) falls back to the backend's default one, so steering is not lost with it.
      void nativeBackends.catalog.capabilitiesFor(backendId, session.backendProfileId)
        .catch(() => nativeBackends.catalog.capabilitiesFor(backendId))
        .then((caps) => {
          cache.set(key, {
            supportsInterrupt: caps.supportsInterrupt,
            supportsTargetedStop: caps.supportsTargetedStop !== false,
            supportsSteer: caps.supportsSteer === true,
            ...(caps.steerCapabilities ? { steerCapabilities: caps.steerCapabilities } : {}),
            ...(caps.slashCommands ? { slashCommands: caps.slashCommands } : {}),
            ...(caps.compactCommand ? { compactCommand: caps.compactCommand } : {}),
          });
          notifyRefresh();
        })
        .catch(() => undefined)
        .finally(() => { pending.delete(key); });
    }
    return cached ?? { supportsInterrupt: true, supportsTargetedStop: true };
  };
  const attachmentMime = (id: string): string | undefined => {
    if (!workspace) return undefined;
    const cached = workspace.peekAttachmentMime(id);
    if (cached !== undefined) return cached;
    if (!pendingAttachments.has(id) && !failedAttachments.has(id)) {
      pendingAttachments.add(id);
      void workspace.readAttachmentMetadata(id)
        .then(() => { notifyRefresh(); })
        .catch(() => {
          failedAttachments.add(id);
          if (failedAttachments.size > 512) failedAttachments.clear();
        })
        .finally(() => { pendingAttachments.delete(id); });
    }
    return undefined;
  };
  const subscribeRefresh = (listener: () => void) => {
    refreshListeners.add(listener);
    return () => { refreshListeners.delete(listener); };
  };
  return { capabilities, attachmentMime, subscribeRefresh };
}

/** The client of the other server that sent a linked request, as that server reported it (`links/forward.ts`). */
export function linkOrigin(headers: IncomingHttpHeaders): { origin?: string } {
  const value = headers['x-riffet-link-origin'];
  return typeof value === 'string' && value ? { origin: value.slice(0, 120) } : {};
}

export function createRequestAccessHelpers(deps: {
  auth: Auth;
  settings: SettingsService;
  securityAudit: SecurityAudit;
  routePatterns: RoutePatterns;
  links: () => LinkService | undefined;
  trustedNetworks?: string[];
}) {
  const { auth, settings, securityAudit, routePatterns, links } = deps;
  const trusted = trustedNetworks(deps.trustedNetworks);
  /** What the caller may do over the connection it came on (docs/TRANSPORT-SECURITY.md §4, §6). */
  const accessOf = (request: FastifyRequest) => {
    const context = auth.authenticate(request);
    // A linked server's tunnel is TLS with pinned certificates (docs/SERVER-LINKS.md §6).
    const secure = context.kind === 'link' || secureTransport(request, trusted);
    return { secure, granted: grantsFor(context, secure, { allowInsecureChat: settings.getSettings().allowInsecureChat }) };
  };
  /** Who a request is, for the security record: the signed-in kind and name, and the address it came from. */
  const securityActor = (request: FastifyRequest): SecurityActor => {
    let context: AuthContext | undefined;
    try { context = auth.authenticate(request); } catch { /* not signed in */ }
    const loopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.ip);
    const relayed = loopback ? String(request.headers['x-forwarded-for'] ?? '').split(',').at(-1)?.trim() : undefined;
    // A browser a linked server relayed from its own machine has no address here; the link names where it is.
    const relayedWeb = linkWebOfRequest(request.raw);
    const address = relayed || request.ip || (relayedWeb ? `link:${relayedWeb}` : undefined);
    const id = context?.linkServerId ?? context?.deviceId;
    const name = context?.linkServerId
      ? links()?.list().find((link) => link.serverId === context.linkServerId)?.name
      : context?.deviceId ? auth.device(context.deviceId)?.name : undefined;
    return { ...(context ? { kind: context.kind } : {}), ...(id ? { id } : {}), ...(name ? { name } : {}), ...(address ? { address } : {}), secure: context?.kind === 'link' || secureTransport(request, trusted) };
  };
  /** [once] keys an event that repeats (a reconnecting terminal): it is recorded once per `SECURITY_AUDIT_BUDGET.repeatWindowMs`. */
  const recordSecurity = (request: FastifyRequest, kind: SecurityEventKind, { once, ...fields }: { subject?: string; subjectId?: string; detail?: string; once?: string } = {}) => {
    const actor = securityActor(request);
    if (once) securityAudit.recordOnce(`${kind}|${actor.id ?? actor.address ?? ''}|${once}`, kind, actor, fields);
    else securityAudit.record(kind, actor, fields);
  };
  /** A forwarded request needs what its target route needs on the linked server, which runs the same table. */
  const requiredAccess = (request: FastifyRequest, route: string | undefined): Capability | 'public' => {
    if (request.method === 'OPTIONS') return 'read';
    if (route !== SERVER_FORWARD_ROUTE) return routeAccess(request.method, route);
    const serverId = (request.params as { serverId?: string } | undefined)?.serverId;
    const path = serverId ? peerPath(request.raw.url ?? '', serverId) : undefined;
    return routeAccess(request.method, path ? routePatterns.match(request.method, path) : undefined);
  };
  const requireAccess = (request: FastifyRequest, route: string | undefined) => {
    const required = requiredAccess(request, route);
    if (required === 'public') return;
    const { secure, granted } = accessOf(request);
    if (granted.has(required)) return;
    const actor = securityActor(request);
    securityAudit.recordOnce(`${actor.address}|${actor.id ?? ''}|${request.method} ${route}`, 'access-denied', actor, { subject: `${request.method} ${route ?? request.url}`, detail: required });
    if (!secure) throw new AppError('INSECURE_CONNECTION_READ_ONLY', 'This connection is not encrypted; on it this browser can only read', 403, undefined, { capability: required });
    throw new AppError('CAPABILITY_REQUIRED', 'This device is not allowed to do this', 403, undefined, { capability: required });
  };
  return { accessOf, recordSecurity, requireAccess };
}

export function createCouncilService(deps: {
  store: Store;
  stateDir: string;
  orchestration: OrchestrationService;
  timeline: TimelineService;
  nativeBackends: NativeBackendService;
  dispatch: NativeDispatcher;
  workItems: WorkItemService;
  deletion: () => SessionDeletion | undefined;
  log: FastifyBaseLogger;
}): CouncilService {
  const { store, stateDir, orchestration, timeline, nativeBackends, dispatch, workItems, deletion, log } = deps;
  return new CouncilService({
    db: store.db,
    seats: new AgentSeats({
      store,
      orchestration,
      timeline,
      // A quick chat runs only in its own project; every other seat in the empty council one.
      project: (backendId) => (nativeBackends.isModelChat(backendId) ? quickChatProject(store, stateDir) : councilProject(store, stateDir)),
      // A seat speaks with nobody to answer it: what would need asking is refused, and it starts in the backend's
      // plain mode, never the owner's saved one (a plan mode stops for approval, a quick-chat preset rewrites the brief).
      launch: async (backendId, profileId) => {
        const capabilities = await nativeBackends.catalog.capabilitiesFor(backendId, profileId).catch(() => undefined);
        if (!capabilities) return {};
        const approval = capabilities.supportsPermissionSelection && capabilities.permissions.some((item) => item.id === 'dontAsk') ? 'dontAsk' : undefined;
        const mode = capabilities.supportsModeSelection ? capabilities.modes.find((item) => item.id === 'agent')?.id ?? capabilities.modes[0]?.id : undefined;
        return { ...(approval ? { approval } : {}), ...(mode ? { mode } : {}) };
      },
      cancel: (sessionId, runId) => { dispatch.cancel(sessionId, runId); },
      delete: async (sessionId) => {
        const remover = deletion();
        if (!remover) throw new AppError('SERVICE_STARTING', 'The workbench is starting', 503);
        return await remover.delete(sessionId, [sessionId]);
      },
    }),
    profileName: (backendId, profileId) => {
      try { return nativeBackends.catalog.validateProfile(backendId, profileId).name; } catch { return undefined; }
    },
    log: (message, fields) => log.warn(fields, message),
    exports: {
      createWorkItem: (input) => {
        const item = workItems.create({ title: input.title, description: input.body, ...(input.projectId ? { projectId: input.projectId } : {}) });
        return item.id;
      },
      openSession: async (input) => {
        const fallbackProject = input.projectId ?? store.listProjects().find((p) => !p.archivedAt && !p.system)?.id;
        if (!fallbackProject) throw new AppError('PROJECT_NOT_FOUND', 'Add a project before opening a conversation', 409);
        const created = await orchestration.open({ projectId: fallbackProject, ...(input.backendId ? { backendId: input.backendId } : {}), ...(input.model ? { model: input.model } : {}), title: input.title }, input.prompt, () => {});
        return created.id;
      },
    },
  });
}

/** How often the journal drops superseded draft chunks and unreferenced blobs. */
const JOURNAL_SWEEP_MS = 6 * 60 * 60_000;
/** Attachments and exited terminals older than this, and unreferenced, are removed. */
const RETENTION_MS = 30 * 24 * 60 * 60_000;
const MAINTENANCE_DELAY_MS = 60_000;

export function startAppMaintenance(deps: {
  store: Store;
  workspace: WorkspaceService;
  deletion: SessionDeletion;
  contextReferences: SessionReferenceService;
  log: FastifyBaseLogger;
}): () => void {
  const { store, workspace, deletion, contextReferences, log } = deps;
  const pruneOldExitedTerminals = () => {
    const terminalCutoff = new Date(Date.now() - SERVER_BUDGET.exitedTerminalRetentionDays * 86_400_000).toISOString();
    try { store.pruneExitedTerminals(terminalCutoff); } catch (error) { log.warn({ err: error }, 'terminal pruning failed'); }
  };
  // Low-priority housekeeping, once the server is up: old attachments nothing recent refers to,
  // and exited terminal records nothing points at. Failures wait for the next start.
  const maintenance = setTimeout(() => {
    pruneOldExitedTerminals();
    const cutoff = new Date(Date.now() - RETENTION_MS).toISOString();
    let keep: Set<string>;
    try { keep = store.referencedAttachmentIds(cutoff); } catch (error) { log.warn({ err: error }, 'attachment pruning failed'); return; }
    void workspace.pruneAttachments({ olderThan: Date.now() - RETENTION_MS, keep }).catch((error) => log.warn({ err: error }, 'attachment pruning failed'));
  }, MAINTENANCE_DELAY_MS);
  maintenance.unref();
  // The log's own housekeeping (superseded revisions, unreferenced blobs, cold archived trimming & incremental vacuum): once after start-up, then now and then.
  const sweepJournal = () => {
    pruneOldExitedTerminals();
    void deletion.resumeCleanup();
    void contextReferences.sweep().catch((error) => log.warn({ err: error }, 'context file pruning failed'));
    try {
      if (STORAGE_BUDGET.archivedTrimDays > 0) {
        const archivedBefore = new Date(Date.now() - STORAGE_BUDGET.archivedTrimDays * 86_400_000).toISOString();
        const archivedIds = store.archivedSessionsBefore(archivedBefore);
        if (archivedIds.length) store.journal.trimArchivedToolBlobs(archivedIds);
      }
      for (const memberCold of store.memberMainsForTrimming()) {
        store.journal.trimArchivedToolBlobs([memberCold.sessionId], { beforeAt: memberCold.beforeAt });
      }
      store.journal.maintainAll();
      store.reclaimSpace();
    } catch (error) { log.warn({ err: error }, 'journal maintenance failed'); }
  };
  const journalSweep = setTimeout(sweepJournal, MAINTENANCE_DELAY_MS * 2);
  journalSweep.unref();
  const journalSweepEvery = setInterval(sweepJournal, JOURNAL_SWEEP_MS);
  journalSweepEvery.unref();
  return () => {
    clearTimeout(maintenance);
    clearTimeout(journalSweep);
    clearInterval(journalSweepEvery);
  };
}

const SCREEN_TASK_MAX_OUTPUT_TOKENS = 1_024;
const SCREEN_TASK_TIMEOUT_MS = 30_000;

/** Auxiliary-gateway decider for `device_run_task` (`RiffetMcpDeps.screenTaskDecide`). */
export function createScreenTaskDecider(deps: {
  settings: SettingsService;
  gatewayProfiles: GatewayProfiles;
  record?: AuxiliaryCallRecorder;
}): ScreenTaskDecider {
  return async (prompt, signal) => {
    const ref = deps.settings.getSettings().auxiliaryModels?.default
      ?? deps.settings.getSettings().auxiliaryModels?.chat;
    if (!ref) {
      throw new AppError('TOOL_NOT_AVAILABLE', 'No auxiliary model is configured for device_run_task; fall back to direct device_observe and device_act.', 409);
    }
    const started = Date.now();
    let endpoint = await auxiliaryEndpoint(ref, deps.gatewayProfiles, signal);
    let authMs = Math.max(0, Date.now() - started);
    let metrics: CompletionMetrics | undefined;
    const emit = (ok: boolean, durationMs: number, errorCode?: string) => {
      if (!deps.record || signal?.aborted) return;
      deps.record({
        kind: 'plugin', preset: 'stream', source: 'live', detail: 'screen-task',
        backendId: ref.backendId, profileId: ref.profileId, model: ref.model,
        transport: (endpoint.executeComplete || endpoint.executeStreamChat) ? 'cli-process' : 'http',
        protocol: endpoint.protocol,
        ok: metrics?.ok ?? ok, authMs, ttftMs: metrics?.ttftMs ?? null, durationMs: metrics?.durationMs ?? durationMs,
        inputTokens: metrics?.inputTokens ?? null, outputTokens: metrics?.outputTokens ?? null,
        reasoningTokens: metrics?.reasoningTokens ?? null, reasoningChars: metrics?.reasoningChars ?? 0,
        thinkingDetected: metrics?.thinkingDetected ?? false, streaming: metrics?.streaming ?? false,
        ...(metrics?.errorCode || errorCode ? { errorCode: metrics?.errorCode ?? errorCode } : {}),
      });
    };
    const callComplete = async () => await complete({
      ...endpoint,
      system: SCREEN_TASK_SYSTEM_PROMPT,
      content: prompt,
      maxOutputTokens: SCREEN_TASK_MAX_OUTPUT_TOKENS,
      timeoutMs: SCREEN_TASK_TIMEOUT_MS,
      onMetrics: m => { metrics = m; },
      ...(signal ? { signal } : {}),
    });
    const runAt = Date.now();
    try {
      const text = await callComplete();
      emit(true, Math.max(0, Date.now() - runAt));
      return text;
    } catch (error) {
      if (!signal?.aborted && error instanceof GatewayHttpError && (error.status === 401 || error.status === 403)) {
        const retryAuth = Date.now();
        endpoint = await auxiliaryEndpoint(ref, deps.gatewayProfiles, signal, { bypassAuthCache: true });
        authMs += Math.max(0, Date.now() - retryAuth);
        metrics = undefined;
        const retryAt = Date.now();
        try {
          const text = await callComplete();
          emit(true, Math.max(0, Date.now() - retryAt));
          return text;
        } catch (retryError) {
          emit(false, Math.max(0, Date.now() - retryAt), retryError instanceof GatewayHttpError ? `HTTP_${retryError.status}` : 'ERROR');
          throw retryError;
        }
      }
      emit(false, Math.max(0, Date.now() - runAt), error instanceof GatewayHttpError ? `HTTP_${error.status}` : 'ERROR');
      throw error;
    }
  };
}
