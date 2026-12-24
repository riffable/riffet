import type { FastifyInstance } from 'fastify';
import type { AgentMember, SessionWorkItemRequest, WorkItemAnswer, WorkItemBrief, WorkItem, WorkItemCreate, WorkItemList, WorkItemPatch, WorkItemRework } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import { isPublicSession } from '../session-audience.js';
import { projectVisibleToClient, requireSessionVisibleToClient } from '../native/client-features.js';
import { revisionedList } from './params.js';
import type { RouteDeps } from './deps.js';

/** Tasks (docs/TASK-BOARD.md). The list is served under the work items revision; `/api/lists/stream` carries it as `workItems`. */
export function registerWorkItemRoutes(app: FastifyInstance, deps: RouteDeps): void {
  const {store,workItems}=deps;
  const langOptions=(request:{headers:import('node:http').IncomingHttpHeaders})=>({
    headers:request.headers,
    ...(deps.settings?.getSettings().assistant?.locale?{ownerLocale:deps.settings.getSettings().assistant!.locale}:{}),
  });
  const endLinkedDelegation = (delegationId: string | undefined) => {
    if (!delegationId) return;
    try { deps.assistantDelegations?.()?.end(delegationId, 'owner'); } catch { /* absent, already ended, or starting */ }
  };
  app.get('/api/work-items',async(request,reply)=>revisionedList<WorkItemList>(request,reply,store.workItemsRevision,()=>{
    const projects=new Map(store.listProjects().map(project=>[project.id,project]));
    return {items:workItems.list().filter(item=>{const project=item.projectId?projects.get(item.projectId):undefined;return !project||projectVisibleToClient(request.headers,project);})};
  }));
  // Team members are local to their server (docs/guide/multi-server.md): a linked one neither assigns nor starts work as one.
  const memberLocal=(headers:Record<string,unknown>,body:Partial<WorkItemCreate>|undefined,startsAs?:WorkItem['assignee'])=>{
    if(!headers['x-riffet-link'])return;
    if(body?.assignee?.kind==='member'||body?.supervisorMemberId!==undefined||startsAs?.kind==='member')throw new AppError('LINK_FORBIDDEN','Team members are local to their server',403);
  };
  app.post<{Body:WorkItemCreate}>('/api/work-items',async(request)=>{memberLocal(request.headers,request.body);return workItems.create(request.body,langOptions(request));});
  app.patch<{Params:{id:string};Body:WorkItemPatch}>('/api/work-items/:id',async(request)=>{
    memberLocal(request.headers,request.body as Partial<WorkItemCreate>);
    const before=workItems.get(request.params.id);
    const updated=workItems.patch(request.params.id,request.body);
    if(before.watch?.delegationId&&before.watch.delegationId!==updated.watch?.delegationId)endLinkedDelegation(before.watch.delegationId);
    return updated;
  });
  app.delete<{Params:{id:string}}>('/api/work-items/:id',async(request,reply)=>{
    const before=workItems.get(request.params.id);
    workItems.delete(request.params.id);
    endLinkedDelegation(before.watch?.delegationId);
    reply.code(204);
  });
  app.get<{Params:{id:string}}>('/api/work-items/:id/events',async(request)=>workItems.events(request.params.id));
  app.post<{Params:{id:string};Body:{text?:unknown;id?:unknown}}>('/api/work-items/:id/comments',async(request)=>workItems.addComment(request.params.id,request.body?.text,request.body?.id));
  app.get<{Querystring:{from?:string;to?:string;tz?:string}}>('/api/work-items/north-star',async(request)=>{
    const to=Date.parse(request.query.to??'')||Date.now();
    const from=Date.parse(request.query.from??'')||to-14*86_400_000;
    if(from>=to)throw new AppError('INVALID_RANGE','from must be before to');
    return workItems.northStar(from,to,typeof request.query.tz==='string'&&request.query.tz.length<=64?request.query.tz:'UTC');
  });
  app.get<{Params:{id:string}}>('/api/work-items/:id/brief',async(request):Promise<WorkItemBrief>=>({text:workItems.brief(request.params.id,langOptions(request))}));
  app.post<{Params:{id:string;questionId:string};Body:Partial<WorkItemAnswer>}>('/api/work-items/:id/questions/:questionId/answer',async(request)=>workItems.answer(request.params.id,request.params.questionId,request.body?.text,request.body?.commandId,undefined,langOptions(request)));
  app.delete<{Params:{id:string;questionId:string}}>('/api/work-items/:id/questions/:questionId',async(request)=>workItems.dismissQuestion(request.params.id,request.params.questionId));
  /** 开始 done by the server, as the 助理 does it; the board starts a task from the client (docs/TASK-BOARD.md §5). */
  app.post<{Params:{id:string}}>('/api/work-items/:id/start',async(request)=>{memberLocal(request.headers,undefined,workItems.get(request.params.id).assignee);return workItems.start(request.params.id,langOptions(request));});
  const delegations=()=>deps.assistantDelegations?.()??(()=>{throw new AppError('SERVICE_STARTING','The workbench is starting',503);})();
  app.post<{Params:{id:string};Body:{goal?:unknown;attention?:unknown;trigger?:unknown;until?:unknown;note?:unknown;memberId?:unknown}}>('/api/work-items/:id/watch-delegation',async(request)=>{
    const item=workItems.get(request.params.id);
    const body=request.body??{};
    const team=deps.team?.();
    if(!team)throw new AppError('SERVICE_STARTING','The workbench is starting',503);
    const trigger=body.trigger as {kind?:unknown;task?:unknown}|undefined;
    const taskStatus=trigger?.kind==='task-status';
    const reference=trigger?.task;
    const target=taskStatus&&(typeof reference==='number'||typeof reference==='string')
      ?workItems.get(workItems.taskStatusBaseline(typeof reference==='string'?reference.trim():reference).workItemId)
      :undefined;
    const eligible=(member:AgentMember)=>{
      if(member.archivedAt||!member.capabilities.delegations||(taskStatus&&!member.capabilities.orchestrate))return false;
      if(member.scope.kind!=='project')return true;
      const allowed=(task:WorkItem)=>Boolean(task.projectId&&member.scope.projectIds?.includes(task.projectId));
      return allowed(item)&&(!target||allowed(target));
    };
    let owner;
    if(body.memberId!==undefined){
      if(typeof body.memberId!=='string'||!body.memberId.trim())throw new AppError('INVALID_ARGUMENT','memberId must be a non-empty string');
      const explicit=team.get(body.memberId.trim());
      if(explicit.archivedAt)throw new AppError('TEAM_MEMBER_ARCHIVED','Restore this team member before starting tracking',409);
      if(!eligible(explicit))throw new AppError('NO_DELEGATION_MEMBER','Add a team member with delegations enabled before starting tracking',409);
      owner=explicit;
    }else{
      const candidates=team.list().filter(eligible);
      const supervisor=deps.settings.getSettings().workItems?.supervisor;
      owner=candidates.find(member=>member.id===item.supervisorMemberId)
        ??candidates.find(member=>member.id===supervisor)
        ??candidates[0];
      if(!owner)throw new AppError('NO_DELEGATION_MEMBER','Add a team member with delegations enabled before starting tracking',409);
    }
    const attention=typeof body.attention==='string'&&body.attention.trim()?body.attention.trim():item.watch?.note??item.title;
    const goal=typeof body.goal==='string'&&body.goal.trim()?body.goal.trim():`#${item.number} ${item.title}`;
    return store.transaction(()=>{
      const delegation=delegations().create({goal,attention,trigger:body.trigger,...(body.until!==undefined?{until:body.until}:{})},owner.id);
      const prevDelegation=item.watch?.delegationId;
      const note=typeof body.note==='string'&&body.note.trim()?body.note.trim():item.watch?.note??attention;
      const updated=workItems.patch(item.id,{
        status:'watching',
        watch:{...(item.watch?.until?{until:item.watch.until}:{}),note,delegationId:delegation.id},
      });
      if(prevDelegation&&prevDelegation!==delegation.id)endLinkedDelegation(prevDelegation);
      return {item:updated,delegation};
    });
  });
  app.post<{Params:{id:string};Body:Partial<WorkItemRework>}>('/api/work-items/:id/rework',async(request)=>workItems.rework(request.params.id,request.body?.text,request.body?.commandId,undefined,langOptions(request)));
  app.post<{Params:{id:string};Body:SessionWorkItemRequest}>('/api/sessions/:id/work-item',async(request)=>store.transaction(()=>{
    const session=store.getSession(request.params.id);
    requireSessionVisibleToClient(request.headers,session,id=>store.getProject(id));
    const project=store.findProject(session.projectId);
    if(project?.system==='quick-chat'||deps.nativeBackends.isModelChat(session.backendId))throw new AppError('WORK_ITEM_UNSUPPORTED','A quick chat cannot belong to a task',409);
    const target=request.body?.workItemId;
    const memberId=session.agentMemberId??project?.agentMemberId;
    if(memberId)memberLocal(request.headers,undefined,{kind:'member',memberId});
    if((project?.system==='assistant'&&!memberId)||session.origin?.kind==='assistant'||isPublicSession(session))
      throw new AppError('WORK_ITEM_UNSUPPORTED','This conversation cannot belong to a task',409);
    if(target!==null&&(typeof target!=='string'||!target||target.length>100))throw new AppError('INVALID_WORK_ITEM','workItemId must be a task id, "new" or null');
    if(target==='new'&&session.workItemId)return {session,workItem:workItems.get(session.workItemId)};
    const workItem=target==='new'
      ?workItems.createFromSession({...session,agentMemberId:memberId},project&&!project.system?project.id:undefined,langOptions(request))
      :workItems.attachSession(session.id,target??undefined);
    return {session:store.getSession(session.id),...(workItem?{workItem}:{})};
  }));
}
