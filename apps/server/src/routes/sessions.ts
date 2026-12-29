import { submissionFingerprint } from '../orchestration/session-commands.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AppError, requireString } from '../errors.js';
import { isNativeBackendId } from '../backends/registry.js';
import type { ModelChatConfigPatch, Project, Session, SessionKind, SessionListDelta, WorkbenchEvent } from '../../../../packages/contracts/src/index.js';
import { SYNC_BUDGET } from '../../../../packages/contracts/src/sync.js';
import { SERVER_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import { recordTerminalAppearance } from '../terminal/appearance.js';
import { assertLinkedMemberProject, linkedMemberCreationId, resolveNativeSessionInput } from '../native/session-input.js';
import { backendIdOf, requestedNativeSessionId, startsWithBareTerminal, type IdentifiedSession, type RequestedNativeSession } from '../session-identity.js';
import { revisionedList, sequence, tags } from './params.js';
import type { RouteDeps, NativeMessageBody } from './deps.js';
import { withoutQuickChats } from '../chat/quick-chat.js';
import { clientSupportsFeature, requireBackendVisibleToClient, projectVisibleToClient, requireSessionVisibleToClient, sessionVisibleToClient, visibleSessionsForClient } from '../native/client-features.js';
import { assertTaskWorkspaceAvailable, taskWorkspaceRequestDigest } from '../task-workspaces/index.js';
import { linkOfRequest } from '../links/socket.js';
import { linkedToolGroups, requirePairedDevices, toolGroupList } from '../riffet-mcp/groups.js';
import { launchExtensionsOff } from '../../../../packages/contracts/src/index.js';
import { applicableExtensionsOff, extensionsOffList } from '../extensions/toggles.js';
import type { PreparedSessionReference } from '../context-references/service.js';
import { registerDiscussionRoutes } from '../chat/discussions.js';
import { guardWebSocket } from '../safe-boundary.js';

/** `toolGroups` overrides the conversation's snapshot; a running CLI keeps the tools it was launched with until its next launch. */
type SessionRouteDeps = RouteDeps & { timeline?: Pick<import('../timeline/service.js').TimelineService, 'hasMainTurn'> };
export interface SessionPatch { readingTurn?: string; title?: string; tags?: string[]; archived?: boolean; pinned?: boolean; listed?: boolean; toolGroups?: unknown; extensionsOff?: unknown }

/** The inbound grant authorizes follow-ups. Origin describes how the session was created, not who can continue it. */
export function guardLinkedMemberTurn(deps: RouteDeps, request: FastifyRequest, target: Session | string): boolean {
  if(!linkOfRequest(request.raw))return false;
  const session=typeof target==='string'?deps.store.getSession(target):target;
  const project=deps.store.getProject(session.projectId);
  if(!session.agentMemberId&&project.system!=='assistant'&&!project.agentMemberId)return false;
  const member=deps.team?.()?.resolveFor(project,session);
  if(!member)throw new AppError('TEAM_MEMBER_NOT_FOUND','Team member does not exist',404);
  assertLinkedMemberProject(deps.store,member,project);
  return true;
}

/** A durable creation receipt is the only authority for releasing a pending submission. */
function creationRejection(error: unknown, store: RouteDeps['store'], clientSessionId: unknown): unknown {
  if(!(error instanceof AppError)||error.statusCode>=500||['SESSION_ID_CONFLICT','TASK_WORKSPACE_CONFLICT','COMMAND_ID_CONFLICT'].includes(error.code))return error;
  if(typeof clientSessionId==='string') {
    try { store.getSession(clientSessionId); return error; }
    catch(lookup) { if(!(lookup instanceof AppError)||lookup.code!=='SESSION_NOT_FOUND')return lookup; }
  }
  return new AppError(error.code,error.message,error.statusCode,{...(error.details&&typeof error.details==='object'?error.details:{}),accepted:false},error.params);
}

function requestedWorkItemId(value: unknown): string|undefined {
  if(value===undefined)return undefined;
  if(typeof value!=='string'||!value||value.length>100)throw new AppError('INVALID_WORK_ITEM','workItemId must be a string of 1 to 100 characters');
  return value;
}

export function registerSessionRoutes(app: FastifyInstance, deps: SessionRouteDeps): void {
  registerDiscussionRoutes(app, deps);
  const {store,workItems,auth,settings,terminal,sessionLock,nativeBackends,dispatch,streams,sessionCommands,renameNative,readNativeInput,nativeRuns,contextReferences}=deps;
  // Only the first submission from a composer uses these preferences. Background jobs and calls create their own sessions.
  const attachComposerTask=(requested:unknown,session:Session,project:Project,text:string)=>{
    if(session.origin?.workflowEditorId||project.system==='quick-chat'||(project.system==='assistant'&&!session.agentMemberId))return session;
    if(session.origin?.kind==='link'&&session.agentMemberId)return session;
    const named=requestedWorkItemId(requested);
    const preference=session.agentMemberId?'memberComposerSessions':'composerSessions';
    if(!named&&!settings.getSettings().workItems?.[preference])return session;
    const id=named??workItems.ensureForComposerSession(session,text,project.system?undefined:project.id).id;
    workItems.attachSession(session.id,id);
    return store.getSession(session.id);
  };
  /** With `since`, only what changed after that revision (docs/LIST-SYNC.md). */
  app.get<{Querystring:{since?:string}}>('/api/sessions',async(request,reply)=>{
    const listed=(items:readonly IdentifiedSession[])=>visibleSessionsForClient(request.headers,withoutQuickChats(items,request,id=>nativeBackends.isModelChat(id)),id=>store.findProject(id));
    if(request.query.since===undefined)return revisionedList(request,reply,store.listRevision,()=>listed(store.listSessions()));
    return revisionedList(request,reply,store.listRevision,():SessionListDelta=>{
      const changed=store.sessionsChangedSince(Number(request.query.since));
      if(!changed)return {revision:store.listRevision,full:true,sessions:listed(store.listSessions())};
      const found=changed.flatMap(id=>{const session=store.findSession(id);return session?[session]:[];});
      const sessions=listed(found),shown=new Set(sessions.map(session=>session.id));
      const removed=changed.filter(id=>!shown.has(id));
      return {revision:store.listRevision,sessions,...(removed.length?{removed}:{})};
    });
  });
  app.post<{Body:{projectId?:string;projectless?:boolean;kind:SessionKind;title?:string;backendId?:string;backendProfileId?:string;model?:string;mode?:string;approval?:string;resumePicker?:boolean;clientSessionId?:string;workItemId?:string;agentMemberId?:string|null;chatConfig?:ModelChatConfigPatch;initialMessage?:NativeMessageBody;workflowEditorId?:string}&RequestedNativeSession}>('/api/sessions',async(request,reply)=>{
    const body=request.body;
    const linkedFrom=linkOfRequest(request.raw);
    let linkedMember: string | undefined;
    try { linkedMember=linkedMemberCreationId(body,request.headers); }
    catch(error) { throw creationRejection(error,store,body?.clientSessionId); }
    const checkMemberBinding=(input: { agentMemberId?: string; projectId: string })=>{
      if(linkedMember===undefined)return;
      const member=input.agentMemberId?deps.team?.()?.find(input.agentMemberId):undefined;
      if(!member)throw new AppError('TEAM_MEMBER_NOT_FOUND','Team member does not exist',404);
      assertLinkedMemberProject(store,member,store.getProject(input.projectId));
    };
    const create=async()=>{
    try {
    if (!body||body.kind!=='native') throw new AppError('INVALID_SESSION_KIND','Choose a native conversation');
    if(body.projectless!==undefined&&typeof body.projectless!=='boolean')throw new AppError('INVALID_SUBMISSION','projectless must be a boolean');
    if(body.workflowEditorId!==undefined && (!body.initialMessage || body.projectless || body.workItemId))
      throw new AppError('INVALID_INPUT','Flow editing needs an initial message in a project');
    if(body.projectless===true){
      if(!clientSupportsFeature(request.headers,'projectless-tasks'))throw new AppError('FEATURE_REQUIRED','Update the client to create a task without a project',409);
      if(body.projectId!==undefined||body.agentMemberId||(isNativeBackendId(body.backendId)&&nativeBackends.isModelChat(body.backendId))||requestedNativeSessionId(body)!==undefined||body.resumePicker)throw new AppError('INVALID_SUBMISSION','A projectless task must start a new agent conversation without a project');
      const clientSessionId=requireString(body.clientSessionId,'clientSessionId',100),commandId=requireString(body.initialMessage?.commandId,'commandId',100);
      const input=await readNativeInput(body.initialMessage!,{validateAttachments:false});
      contextReferences.requireFeature(request.headers,input);
      let prepared:PreparedSessionReference[]=[];
      if(input.context.length)throw new AppError('INVALID_CONTEXT','A projectless draft has no project file references');
      const result=await deps.taskWorkspaces.create({clientSessionId,commandId,text:input.text,requestDigest:taskWorkspaceRequestDigest(body)},async project=>{const sessionInput=await resolveNativeSessionInput(deps,body,request.headers,project);if(input.references?.length)await nativeBackends.assertSessionReferences(sessionInput);return sessionInput;},async()=>{const message=await readNativeInput(body.initialMessage!);prepared=await contextReferences.prepare(clientSessionId,message,request.headers);return message;},async sessionInput=>{
        if(input.references?.length)await nativeBackends.assertSessionReferences(sessionInput);
        // Validate the saved provider while keeping every resolved option pinned to the receipt.
        const backendId=sessionInput.backendId!;
        requireBackendVisibleToClient(request.headers,backendId);
        const profile=nativeBackends.catalog.validateProfile(backendId,sessionInput.backendProfileId);
        const capabilities=await nativeBackends.catalog.capabilitiesFor(backendId,profile.id);
        if(capabilities.supportsModeSelection?!capabilities.modes.some(item=>item.id===sessionInput.mode):sessionInput.mode!=='agent')throw new AppError('INVALID_MODE','The saved task mode is no longer available');
        if(sessionInput.approval!==undefined&&(!capabilities.supportsPermissionSelection||!capabilities.permissions.some(item=>item.id===sessionInput.approval)))throw new AppError('INVALID_APPROVAL_MODE','The saved task permission is no longer available');
      },(project,sessionInput,message)=>contextReferences.commit(clientSessionId,prepared,snapshots=>{contextReferences.validateSources(clientSessionId,message,request.headers);
        const accepted=store.createTaskWorkspaceSubmission(project,clientSessionId,sessionInput,commandId,message,snapshots,{replaceInput:true});
        return {...accepted,session:attachComposerTask(body.workItemId,accepted.session,project,message.text)};}));
      requireSessionVisibleToClient(request.headers,result.session,id=>store.getProject(id));
      reply.code(202);dispatch.kick(result.session.id);return {...result,run:store.getRun(result.run.id)};
    }
    if(body.initialMessage!==undefined){
      if(body.resumePicker)throw new AppError('INVALID_SUBMISSION','Only a new Native conversation accepts an initial message');
      const clientSessionId=requireString(body.clientSessionId,'clientSessionId',100),commandId=requireString(body.initialMessage?.commandId,'commandId',100);
      const existing=store.findRunByCommand(clientSessionId,commandId);
      const message=await readNativeInput(body.initialMessage,{validateAttachments:!existing});
      contextReferences.requireFeature(request.headers,message);
      if(existing&&!linkedMember&&!message.references?.length){const resolved=await resolveNativeSessionInput(deps,body,request.headers);reply.code(202);return store.createNativeSubmission(clientSessionId,resolved,commandId,message);}
      if(existing){
        const receipt=store.getSession(clientSessionId);
        requireSessionVisibleToClient(request.headers,receipt,id=>store.getProject(id));
        if(linkedMember!==undefined&&(receipt.origin?.kind!=='link'||receipt.origin.serverId!==linkedFrom||receipt.agentMemberId!==linkedMember))
          throw new AppError('SESSION_ID_CONFLICT','This creation ID belongs to another request',409);
        const fingerprint=submissionFingerprint(body);
        const identity=store.getSetting<string|undefined>(`session-reference-creation:${clientSessionId}`,undefined);
        if(identity!==fingerprint)throw new AppError('SESSION_ID_CONFLICT','This creation ID belongs to another request',409);
        const run=store.acceptNativeRun(clientSessionId,commandId,message,existing.native!.config);
        reply.code(202);return {session:receipt,run};
      }
      const input=await resolveNativeSessionInput(deps,body,request.headers);
      if(body.chatConfig!==undefined&&((isNativeBackendId(body.backendId)&&nativeBackends.isModelChat(body.backendId))||nativeBackends.isModelChat(input.backendId)))deps.chat?.validateConfigPatch(body.chatConfig);
      if(message.references?.length)await nativeBackends.assertSessionReferences(input);
      const prepared=await contextReferences.prepare(clientSessionId,message,request.headers);
      const result=contextReferences.commit(clientSessionId,prepared,snapshots=>{contextReferences.validateSources(clientSessionId,message,request.headers);
        checkMemberBinding(input);
        const project=store.getProject(input.projectId);
        const teamService=deps.team?.();
        const member=input.agentMemberId?teamService?.find(input.agentMemberId):teamService?.resolveFor(project);
        if(project.system==='assistant'&&!member)throw new AppError('TEAM_MEMBER_NOT_FOUND','Team member does not exist',404);
        if(member&&teamService)teamService.assertCanStartConversation(member);
        const accepted=store.createNativeSubmission(clientSessionId,input,commandId,message,snapshots,{replaceInput:true});
        if(linkedMember||message.references?.length)store.setSetting(`session-reference-creation:${clientSessionId}`,submissionFingerprint(body));
        return {...accepted,session:attachComposerTask(body.workItemId,accepted.session,project,message.text)};});
      if(body.chatConfig!==undefined&&nativeBackends.isModelChat(result.session.backendId)&&deps.chat){
        deps.chat.updateConfig(result.session.id,body.chatConfig,result.session);
      }
      deps.bindWorkbench?.(request,result.session,result.run);
      reply.code(202);dispatch.kick(result.session.id);return {...result,run:store.getRun(result.run.id)};
    }
    // A lost response must replay against the original request, even if the member's defaults changed.
    const linkedFingerprint=linkedMember ? submissionFingerprint({operation:'idle',body,linkedFrom}) : undefined;
    if(linkedFingerprint&&body.clientSessionId){
      const receipt=store.findSession(body.clientSessionId);
      if(receipt){
        requireSessionVisibleToClient(request.headers,receipt,id=>store.getProject(id));
        if(receipt.creationFingerprint!==linkedFingerprint||receipt.origin?.kind!=='link'||receipt.origin.serverId!==linkedFrom||receipt.agentMemberId!==linkedMember)
          throw new AppError('SESSION_ID_CONFLICT','This creation ID belongs to another request',409);
        return receipt;
      }
    }
    const input=await resolveNativeSessionInput(deps,body,request.headers);
    checkMemberBinding(input);
    if(body.chatConfig!==undefined&&((isNativeBackendId(body.backendId)&&nativeBackends.isModelChat(body.backendId))||nativeBackends.isModelChat(input.backendId)))deps.chat?.validateConfigPatch(body.chatConfig);
    const created = body.clientSessionId && body.kind === 'native' && !body.chatConfig && !body.resumePicker && !input.nativeSessionId
      ? store.createIdleNativeSession(requireString(body.clientSessionId,'clientSessionId',100),input,linkedFingerprint??submissionFingerprint({operation:'idle',body,input})).session
      : store.createSession({...input,kind:body.kind});
    if(body.chatConfig!==undefined&&nativeBackends.isModelChat(created.backendId)&&deps.chat){
      deps.chat.updateConfig(created.id,body.chatConfig,created);
    }
    return created;
    } catch(error) { throw creationRejection(error,store,body?.clientSessionId); }
    };
    const pending=request.body;
    if(pending?.initialMessage!==undefined){
      reply.code(202);
      try {
        return await sessionCommands.submit(store,requireString(pending.clientSessionId,'clientSessionId',100),requireString(pending.initialMessage?.commandId,'commandId',100),{operation:'create',body:pending,...(linkedMember!==undefined?{linkedFrom}:{})},create);
      } catch(error) { throw creationRejection(error,store,pending.clientSessionId); }
    }
    return create();
  });
  app.patch<{Params:{id:string};Body:SessionPatch}>('/api/sessions/:id',async(request)=>patchSession(deps,request.params.id,request.body??{},linkOfRequest(request.raw)));
  app.put<{Body:{sessionIds?:unknown}}>('/api/sessions/pin-order',async(request)=>setPinOrder(deps,request.body?.sessionIds));
  /** The conversation was shown in the foreground up to `activityAt` on some device; see `Store.markSessionSeen`. */
  app.post<{Params:{id:string};Body:{activityAt?:unknown}}>('/api/sessions/:id/seen',async(request)=>{
    const session=store.getSession(request.params.id);
    requireSessionVisibleToClient(request.headers,session,id=>store.getProject(id));
    const activityAt=request.body?.activityAt;
    if(activityAt!==undefined&&(typeof activityAt!=='string'||!Number.isFinite(Date.parse(activityAt))))throw new AppError('INVALID_SEEN','activityAt must be a timestamp');
    return store.markSessionSeen(session.id,activityAt)??store.getSession(session.id);
  });
  /** Mark all as seen: `{all:true}` for every conversation this client lists, or `{sessionIds}`. Answers with the ids that changed. */
  app.post<{Body:{all?:unknown;sessionIds?:unknown}}>('/api/sessions/seen',async(request)=>{
    const {all,sessionIds}=request.body??{};
    if(all!==true&&(!Array.isArray(sessionIds)||sessionIds.length>5000||sessionIds.some(id=>typeof id!=='string')))throw new AppError('INVALID_SEEN','Send all: true or a list of sessionIds');
    const listed=visibleSessionsForClient(request.headers,withoutQuickChats(store.listSessions(),request,id=>nativeBackends.isModelChat(id)),id=>store.findProject(id));
    const wanted=all===true?undefined:new Set(sessionIds as string[]);
    return {sessionIds:store.transaction(()=>listed.filter(session=>(!wanted||wanted.has(session.id))&&store.markSessionSeen(session.id)).map(session=>session.id))};
  });
  app.get<{Params:{id:string};Querystring:{after?:string}}>('/api/sessions/:id/events',async(request)=>{store.getSession(request.params.id);return store.getEvents(request.params.id,sequence(request.query.after));});
  app.get<{Params:{id:string};Querystring:{after?:string}}>('/api/sessions/:id/stream',async(request,reply)=>{
    const id=request.params.id;store.getSession(id);
    let last=Math.max(sequence(request.query.after),sequence(request.headers['last-event-id']));
    const unwatch=auth.onRevoke(request,()=>reply.raw.destroy());
    reply.raw.once('close',unwatch);
    // A deleted conversation's stream ends; reconnecting answers 410.
    reply.raw.once('close',store.onSessionDeleted(id,()=>reply.raw.destroy()));
    reply.hijack(); streams.add(reply.raw);
    reply.raw.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache, no-transform','Connection':'keep-alive','X-Accel-Buffering':'no'});
    reply.raw.write(': connected\n\n');
    const write=(event:WorkbenchEvent)=>{
      if(event.sequence<=last||reply.raw.destroyed||reply.raw.writableEnded)return;
      if(reply.raw.writableLength>SERVER_BUDGET.eventStreamBackpressureBytes){reply.raw.end();return;}
      last=event.sequence;reply.raw.write(`id: ${event.sequence}\ndata: ${JSON.stringify(event)}\n\n`);
    };
    // Subscribe before replay. SQLite reads are synchronous; sequence dedup handles overlap.
    const unsubscribe=store.subscribe(id,write);
    while(!reply.raw.destroyed&&!reply.raw.writableEnded){const page=store.getEvents(id,last);for(const event of page)write(event);if(page.length<5000)break;}
    const heartbeat=setInterval(()=>{if(!reply.raw.destroyed&&!reply.raw.writableEnded)reply.raw.write(': heartbeat\n\n');},15_000);
    reply.raw.on('close',()=>{clearInterval(heartbeat);unsubscribe();streams.delete(reply.raw);});
  });
  /**
   * Tells open workbenches the session, terminal or project lists moved so they re-read them. Carries
   * separate project, marks and folder-favorites revisions; a client re-reads only the data that moved.
   */
  app.route({
    method: 'GET',
    url: '/api/lists/stream',
    handler: async (request, reply) => {
      const response = reply.raw;
      const unwatch = auth.onRevoke(request, () => response.destroy());
      const write = (frame: string) => {
        if (response.destroyed || response.writableEnded) return;
        if (response.writableLength + Buffer.byteLength(frame) > SYNC_BUDGET.frameBytes) { response.destroy(); return; }
        response.write(frame);
      };
      reply.hijack();
      streams.add(response);
      response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
      write(': connected\n\n');
      const unsubscribe = subscribeLists(deps, request, unwatch, (event, json) => write(`event: ${event}\ndata: ${json}\n\n`));
      const heartbeat = setInterval(() => write(': heartbeat\n\n'), SYNC_BUDGET.pingMs);
      response.once('close', () => {
        clearInterval(heartbeat);
        unsubscribe();
        streams.delete(response);
      });
    },
    wsHandler: guardWebSocket('lists-ws', (socket, request) => {
      const unwatch = auth.onRevoke(request, () => socket.terminate());
      const unsubscribe = subscribeLists(deps, request, unwatch, (event, json) => {
        if (socket.readyState !== socket.OPEN) return;
        const frame = `{"event":"${event}","data":${json}}`;
        if (socket.bufferedAmount + Buffer.byteLength(frame) > SYNC_BUDGET.frameBytes) { socket.terminate(); return; }
        socket.send(frame);
      });
      let awaitingPong = false;
      const heartbeat = setInterval(() => {
        if (socket.readyState !== socket.OPEN) return;
        if (awaitingPong) { socket.terminate(); return; }
        awaitingPong = true;
        socket.ping();
      }, SYNC_BUDGET.pingMs);
      socket.on('pong', () => { awaitingPong = false; });
      socket.on('error', () => socket.terminate());
      socket.once('close', () => {
        clearInterval(heartbeat);
        unsubscribe();
      });
    }),
  });
  app.get<{Params:{id:string};Querystring:{commandId?:string}}>('/api/sessions/:id/runs',async(request)=>{
    const session=store.getSession(request.params.id);
    if(session.kind!=='native')throw new AppError('NOT_NATIVE','Only native conversations have runs',409);
    if(request.query.commandId!==undefined){
      const commandId=requireString(request.query.commandId,'commandId',100);
      const run=store.findRunByCommand(session.id,commandId);
      if(run)return [run];
      const rejection=sessionCommands.findRejection(store,session.id,commandId);
      if(rejection)throw new AppError(rejection.code,rejection.message,rejection.status,{accepted:false,rejectedCommandId:commandId},rejection.params);
      return [];
    }
    return nativeRuns(request.params.id);
  });
  app.post<{Params:{id:string};Body:{restartFingerprint?:string;restartAddress?:string}}>('/api/sessions/:id/start',async(request)=>{
    const id=request.params.id;
    const linkedMember=guardLinkedMemberTurn(deps,request,id);
    const restartFingerprint=request.body?.restartFingerprint;
    const restartAddress=request.body?.restartAddress;
    if(restartFingerprint!==undefined||restartAddress!==undefined){
      if(linkedMember)throw new AppError('LINK_FORBIDDEN','Linked member conversations use the server’s launch settings',403);
      if(typeof restartFingerprint!=='string'||!/^[a-f0-9]{64}$/.test(restartFingerprint)||typeof restartAddress!=='string'||!restartAddress||restartAddress.length>8192)throw new AppError('INVALID_SUBMISSION','Invalid backend launch binding');
    }
    const releaseSessionStart=dispatch.reserveSessionStart(id);
    try{return await sessionLock.withSession(id,async()=>{
      const session=recordTerminalAppearance(store,id,request.headers),project=store.getProject(session.projectId);
      await assertTaskWorkspaceAvailable(project);
      if(session.archivedAt)throw new AppError('ARCHIVED_SESSION','Restore this conversation before running it',409);
      if(restartFingerprint&&!nativeBackends.catalog.traits(backendIdOf(session)).appliesLaunchBinding)throw new AppError('NATIVE_LAUNCH_ABORTED','This backend does not support applying launch settings',409);
      const hadLiveTerminal=Boolean(session.terminalId&&store.findTerminal(session.terminalId)?.state!=='exited');
      const opened=await nativeBackends.ensure(session,{restartFingerprint,restartAddress,attachTerminal:!restartFingerprint||hadLiveTerminal});
      if(startsWithBareTerminal(session.backendId)&&opened.terminal)return opened.terminal;
      return {session:opened.session,status:opened.status,...(opened.nativeSessionId?{nativeSessionId:opened.nativeSessionId}:{}),...(opened.terminal?{terminal:opened.terminal}:{})};
    });}finally{releaseSessionStart();}
  });
}

const LIST_CHANGE_DEBOUNCE_MS = 250;
type ListEvent = 'changed' | 'notice' | 'inbox' | 'task' | 'integrations' | 'plugin-data' | 'owner' | 'devices' | 'channels' | 'plugin-approvals' | 'servers' | 'council' | 'team' | 'security' | 'workflows' | 'agent-calls';

/** Both transports notify clients of the same revisions and changes. */
function subscribeLists({ auth, store, settings, notices, questions, tasks, plugins, diagrams, owner, devices, channels, pluginApprovals, links, council, team, securityAudit, workflows, agentCalls }: RouteDeps, request: FastifyRequest, unwatch: () => void, write: (event: ListEvent, json: string) => void): () => void {
  const emit = (event: ListEvent, data: unknown) => write(event, JSON.stringify(data));
  // A connected client compares these revisions with its own and reads only what moved.
  const changed = (initial = false) => emit('changed', {
    ...(initial ? { diagrams: diagrams.availability() } : {}),
    revision: store.listRevision, terminals: store.terminalsRevision, projects: store.projectRevision,
    marks: store.marksRevision, workItems: store.workItemsRevision, favorites: store.favoritesRevision,
  });
  changed(true);
  const linked=Boolean(request.headers['x-riffet-link']);
  const teamService=team?.();
  const teamSubscriptions: Array<() => void> = [];
  if (!linked && teamService) {
    teamSubscriptions.push(teamService.onChange(() => emit('team', { members: teamService.list() })));
  } else if (linked && clientSupportsFeature(request.headers, 'linked-team-v1')) {
    let last: string | undefined;
    const emitLinkedTeam = () => {
      const snapshot = JSON.stringify({ linkedTeamMembers: teamService?.linkedMembers(settings.getSettings().teamMemberOrder) ?? [] });
      if (snapshot === last) return;
      last = snapshot;
      write('team', snapshot);
    };
    emitLinkedTeam();
    teamSubscriptions.push(settings.onSaved(emitLinkedTeam));
    if (teamService) teamSubscriptions.push(teamService.onChange(emitLinkedTeam));
  }
  let pending: NodeJS.Timeout | undefined;
  // A paired app or browser holding its lists open is online, whether or not it takes device calls.
  const deviceId = auth.authenticate(request).deviceId;
  const unsubscribe = [
    unwatch,
    ...(deviceId ? [devices.attend(deviceId)] : []),
    store.onListsChanged(() => {
      if (pending) return;
      pending = setTimeout(() => { pending = undefined; changed(); }, LIST_CHANGE_DEBOUNCE_MS);
    }),
    notices.subscribe(notice => {
      try {
        if (notice.source === 'terminal' && notice.projectId) {
          if (!projectVisibleToClient(request.headers, store.getProject(notice.projectId))) return;
        } else if (!sessionVisibleToClient(request.headers, store.getSession(notice.sessionId), id => store.findProject(id))) return;
      } catch { return; }
      emit('notice', notice);
    }),
    tasks.subscribe(task => {
      try {
        if (!projectVisibleToClient(request.headers, store.getProject(task.projectId))) return;
      } catch { return; }
      emit('task', task);
    }),
    plugins.onChange(() => emit('integrations', { diagrams: diagrams.availability() })),
    plugins.onViewData(event => emit('plugin-data', event)),
    owner.subscribe(record => emit('owner', record)),
    devices.onChange(() => emit('devices', {})),
    channels.onChange(() => emit('channels', {})),
    pluginApprovals.onChange(() => emit('plugin-approvals', { revision: pluginApprovals.revision })),
    notices.onChange(() => emit('inbox', {})),
    questions.onChange(() => emit('inbox', {})),
    // A linked server is added, removed, or comes up or down (docs/SERVER-LINKS.md §5); a peer is never told this server's links.
    ...(request.headers['x-riffet-link'] ? [] : [links?.()?.onChange(() => emit('servers', {})) ?? (() => {})]),
    // Discussions in the sidebar (created, deleted, settled, opened); council is `deny` over links, so a peer is not told.
    ...(request.headers['x-riffet-link'] ? [] : [council.onChange(() => emit('council', {}))]),
    // A new device or linked server, so an open workbench can say so (docs/TRANSPORT-SECURITY.md §7); never to a peer.
    ...(request.headers['x-riffet-link'] ? [] : [securityAudit.subscribe(event => { if (event.kind === 'device-paired' || event.kind === 'link-added') emit('security', event); })]),
    ...teamSubscriptions,
    workflows?.()?.onWorkflowEvent(event => {
      try {
        const project = store.findProject(event.projectId);
        if (!project || !projectVisibleToClient(request.headers, project)) return;
      } catch { return; }
      emit('workflows', event);
    }) ?? (() => {}),
    agentCalls?.()?.onChange(callerSessionId => {
      try {
        const session = store.findSession(callerSessionId);
        if (!session || !sessionVisibleToClient(request.headers, session, id => store.findProject(id))) return;
      } catch { return; }
      emit('agent-calls', { callerSessionId });
    }) ?? (() => {}),
  ];
  return () => {
    clearTimeout(pending);
    for (const stop of unsubscribe) stop();
  };
}

type PinStore = Pick<RouteDeps['store'], 'listSessions'>;

/** Pinned, unarchived conversations in display order: ranked ones by rank, an unranked one before them, equal ranks by newest pin. */
function pinnedSessions(store: PinStore) {
  return store.listSessions().filter(item=>item.pinnedAt&&!item.archivedAt).sort((a,b)=>{
    if((a.pinRank===undefined)!==(b.pinRank===undefined))return a.pinRank===undefined?-1:1;
    if(a.pinRank!==undefined&&b.pinRank!==undefined&&a.pinRank!==b.pinRank)return a.pinRank-b.pinRank;
    return (b.pinnedAt??'').localeCompare(a.pinnedAt??'');
  });
}

/** `PUT /api/sessions/pin-order`: ranks the listed pinned conversations 0..n-1 in the given order; a rank that does not change writes nothing. */
export function setPinOrder(deps: RouteDeps, sessionIds: unknown): { sessions: ReturnType<typeof pinnedSessions> } {
  const {store}=deps;
  if(!Array.isArray(sessionIds)||sessionIds.some(id=>typeof id!=='string'))throw new AppError('INVALID_PIN_ORDER','sessionIds must be an array of session ids');
  const ids=sessionIds as string[];
  if(new Set(ids).size!==ids.length)throw new AppError('INVALID_PIN_ORDER','sessionIds must not repeat a conversation');
  const pinned=new Map(pinnedSessions(store).map(item=>[item.id,item]));
  const stray=ids.find(id=>!pinned.has(id));
  if(stray!==undefined)throw new AppError('INVALID_PIN_ORDER','Only pinned conversations can be ordered',400,{sessionId:stray});
  ids.forEach((id,rank)=>{
    if(pinned.get(id)!.pinRank===rank)return;
    const session=store.updateSession(id,{pinRank:rank});store.appendEvent(id,'session',{session});
  });
  return {sessions:pinnedSessions(store)};
}

/** `PATCH /api/sessions/:id`; also how the workbench archives a quick chat nobody kept. */
export async function patchSession(deps: SessionRouteDeps, id: string, body: SessionPatch, linkedFrom?: string) {
  const {store,terminal,sessionLock,nativeBackends,dispatch,sessionCommands,renameNative}=deps;
  const patch:Record<string,unknown>={};
  const session=store.getSession(id);
  if(linkedFrom&&(session.agentMemberId||store.getProject(session.projectId).system==='assistant')&&(body.toolGroups!==undefined||body.extensionsOff!==undefined))
    throw new AppError('LINK_FORBIDDEN','Linked member conversations use the server’s launch settings',403);
  if(body.readingTurn!==undefined){
    const turn=body.readingTurn;
    if(typeof turn!=='string'||turn.length>300||(turn&&!deps.timeline?.hasMainTurn(id,turn)))throw new AppError('INVALID_TURN','Unknown conversation turn');
    patch.readingTurn=turn||undefined;
  }
  if(body.archived!==undefined&&typeof body.archived!=='boolean')throw new AppError('INVALID_ARCHIVED','archived must be a boolean');
  if(body.pinned!==undefined&&typeof body.pinned!=='boolean')throw new AppError('INVALID_PINNED','pinned must be a boolean');
  if(body.listed!==undefined&&typeof body.listed!=='boolean')throw new AppError('INVALID_LISTED','listed must be a boolean');
  if(body.listed!==undefined)patch.listed=session.origin?.kind==='plugin'?body.listed:body.listed||undefined;
  if(body.title!==undefined){patch.title=requireString(body.title,'title',200);patch.titleSource='user';}
  if(body.tags!==undefined)patch.tags=tags(body.tags);
  const groups=body.toolGroups===undefined?undefined:toolGroupList(body.toolGroups);
  if(groups){
    requirePairedDevices(groups,deviceId=>Boolean(deps.auth.device(deviceId)));
    if(groups.length&&nativeBackends.isModelChat(session.backendId))throw new AppError('INVALID_TOOL_GROUPS','A quick chat has no Riffet tools');
    // Reject a combined archive and invalid pick before cancelling any queued input.
    if(linkedFrom&&body.archived)linkedToolGroups(groups,session.toolGroups);
  }
  if(body.extensionsOff!==undefined){
    const off=extensionsOffList(body.extensionsOff);
    const target=store.getSession(id);
    if(off.length&&nativeBackends.isModelChat(target.backendId))throw new AppError('INVALID_EXTENSIONS_OFF','A quick chat has no extensions to switch off');
    // Kinds the backend cannot switch off are dropped, so the stored list is what a launch applies.
    const applicable=off.length?applicableExtensionsOff(off,(await nativeBackends.catalog.capabilitiesFor(backendIdOf(target),target.backendProfileId)).extensionToggles):[];
    patch.extensionsOff=applicable.length?applicable:undefined;
  }
  // Fence new submissions and cancel uncommitted inputs before waiting for a startup worker.
  const archived=body.archived?sessionCommands.beginArchive(id):undefined;
  try{
  if(body.archived){
    for(const run of store.listActiveRuns(id))if(['queued','preparing'].includes(run.native!.delivery))dispatch.cancel(id,run.id);
  }
  return await sessionLock.withSession(id,async()=>{
    const current=store.getSession(id);
    if(body.pinned!==undefined){
      if(body.pinned&&!current.pinnedAt){
        patch.pinnedAt=new Date().toISOString();
        // The new pin lands before every ranked one; with none ranked it stays unranked and sorts by pin time.
        const ranks=pinnedSessions(store).flatMap(item=>item.pinRank===undefined?[]:[item.pinRank]);
        patch.pinRank=ranks.length?Math.min(...ranks)-1:undefined;
      }else if(!body.pinned&&current.pinnedAt){patch.pinnedAt=undefined;patch.pinRank=undefined;}
    }
    if(body.archived!==undefined){
      if(body.archived){
        const activeRuns=store.listActiveRuns(id).some(run=>!['queued','preparing'].includes(run.native!.delivery));
        if(activeRuns)await dispatch.interrupt(id);
        await nativeBackends.dispose(id);
        if(current.terminalId)await terminal.stop(current.terminalId);
        patch.archivedAt=new Date().toISOString();patch.state='archived';
        // A restored pin is unranked, so it sorts first rather than into a slot that has since been taken.
        patch.pinRank=undefined;
      }else{patch.archivedAt=undefined;patch.state='idle';}
    }
    if(groups){
      // Merge against the latest grants under the session lock, after any asynchronous teardown.
      const allowed=linkedFrom?linkedToolGroups(groups,store.getSession(id).toolGroups):groups;
      patch.toolGroups=allowed.length?allowed:undefined;
    }
    // The tools and extensions of a conversation are read when its CLI launches. A backend that relaunches an idle CLI for a
    // pending launch change (as for a model switch) is told there is one; any other backend keeps its running CLI or
    // app-server loaded with the old tools, so it is stopped once it rests and the next message starts it again.
    const launchChanged=['toolGroups','extensionsOff'].some(key=>{
      const nextValue=key==='extensionsOff'?launchExtensionsOff(patch.extensionsOff as readonly string[]|undefined):patch[key];
      const prevValue=key==='extensionsOff'?launchExtensionsOff(current.extensionsOff):current[key as 'toolGroups'|'extensionsOff'];
      return key in patch&&JSON.stringify(nextValue??[])!==JSON.stringify(prevValue??[]);
    });
    const willArchive=body.archived===true||Boolean(current.archivedAt&&body.archived!==false);
    const liveLaunchChange=launchChanged&&!willArchive&&nativeBackends.hasLiveRuntime(current);
    const relaunchesItself=liveLaunchChange&&Boolean(nativeBackends.registry.require(backendIdOf(current)).traits?.relaunchesForPendingConfig);
    const markPending=liveLaunchChange&&relaunchesItself;
    const restartAfterPatch=liveLaunchChange&&!relaunchesItself;
    if(markPending)patch.configPending=true;
    const session=markPending?store.bumpConfig(id,patch):store.updateSession(id,patch);
    store.appendEvent(id,'session',{session});
    // An archived conversation keeps no Riffet MCP credential and no open inbox question.
    if(session.archivedAt){deps.riffetMcp.revoke(id);deps.questions.withdraw(id);}
    if(body.title!==undefined&&!session.archivedAt)renameNative(session);
    if(markPending&&!session.archivedAt)nativeBackends.notifyPendingConfig(session);
    if(restartAfterPatch&&!session.archivedAt)deps.restartWhenRested?.(id);
    return session;
  });}finally{archived?.();}
}
