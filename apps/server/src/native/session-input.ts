import type { IncomingHttpHeaders } from 'node:http';
import { defaultBackendMode, defaultBackendPermission, isStandingMemberBackend, memberChoice, type AgentMember, type NativeBackendId, type NativeSessionInput, type Project } from '../../../../packages/contracts/src/index.js';
import { isNativeBackendId } from '../backends/registry.js';
import type { NativeBackendService } from '../backends/service.js';
import { AppError, requireString } from '../errors.js';
import { clientSupportsFeature, defaultBackendForClient, requireBackendVisibleToClient, visibleBackendsForClient } from './client-features.js';
import { legacyDefaults, requestedNativeSessionId, sessionModelLimit, type RequestedNativeSession } from '../session-identity.js';
import type { SettingsService } from '../settings/index.js';
import type { Store } from '../store.js';
import { readTerminalAppearance, resolveTerminalAppearance } from '../terminal/appearance.js';
import { applicableExtensionsOff, extensionsOffList } from '../extension-toggles.js';
import { isPairedGroup, linkedToolGroups, toolGroupList, validateScreenGroups } from '../riffet-mcp/groups.js';

const LINKED_MEMBER_CREATION_FIELDS = new Set(['kind', 'projectId', 'agentMemberId', 'clientSessionId', 'title', 'initialMessage']);

export function requireSessionModel(value: unknown, discussion = false): string {
  return requireString(value, 'model', sessionModelLimit(value, discussion));
}

/** What a caller may ask of a new native conversation; anything left out falls back to the backend's saved defaults. */
export interface NativeSessionRequest extends RequestedNativeSession {
  clientSessionId?: string;
  projectId?: string; projectless?: boolean; title?: string; backendId?: string; backendProfileId?: string;
  model?: string; mode?: string; approval?: string; resumePicker?: boolean;
  workflowEditorId?: string;
  /** Team member id launching this conversation (docs/TEAM.md). `null` opts out of project-level member fallback. */
  agentMemberId?: string | null;
  /** The composer's pick; absent or empty means none. */
  toolGroups?: unknown;
  /** `mcp:<name>` / `skill:<name>` switched off for this conversation (docs/EXTENSIONS.md). */
  extensionsOff?: unknown;
}

/** A linked member launch takes its identity from the caller and its settings from the hosting server. */
export function linkedMemberCreationId(body: NativeSessionRequest | undefined, headers?: IncomingHttpHeaders): string | undefined {
  if(!body||!linkedFrom(headers))return undefined;
  const id=body.agentMemberId;
  if(id===undefined||id===null||id==='')return undefined;
  if(!clientSupportsFeature(headers,'linked-team-v1')||Object.keys(body).some(key=>!LINKED_MEMBER_CREATION_FIELDS.has(key)))
    throw new AppError('LINK_FORBIDDEN','Linked member conversations use the server’s launch settings',403);
  requireString(body.clientSessionId,'clientSessionId',100);
  return requireString(id,'agentMemberId',100);
}

/**
 * Turns a request into the session input `Store` records, applying saved backend defaults and
 * refusing a mode or permission the backend does not offer. Shared by the composer and by every
 * path that opens a conversation on someone's behalf — an attempt, a handoff, a schedule — so all of
 * them start a backend the way a person picking it in the composer would.
 */
export async function resolveNativeSessionInput(deps: { store: Store; settings: SettingsService; nativeBackends: NativeBackendService; auth?: { device(id: string): unknown }; team?: () => { get(id: string): AgentMember; resolveFor(project: Project): AgentMember | undefined } | undefined }, body: NativeSessionRequest, headers?: IncomingHttpHeaders, reservedProject?: Project, purpose?: 'discussion'): Promise<NativeSessionInput & { backendId: NativeBackendId; backendProfileId: string; mode: string }> {
  const {store,settings,nativeBackends}=deps;
  const savedSettings=settings.getSettings();
  const team=deps.team?.();
  const linkedServer=linkedFrom(headers);
  const linkedMember=linkedMemberCreationId(body,headers);
  const editor=body.workflowEditorId===undefined?undefined:requireString(body.workflowEditorId,'workflowEditorId',200);
  const optOutMember=Boolean(editor)||body.agentMemberId===null||Boolean(linkedServer&&!linkedMember);
  const requestedMember=!optOutMember&&body.agentMemberId!==undefined&&body.agentMemberId!==''?team?.get(requireString(body.agentMemberId,'agentMemberId',100)):undefined;
  if(linkedMember&&!requestedMember)throw new AppError('TEAM_MEMBER_NOT_FOUND','Team member does not exist',404);
  if(requestedMember?.archivedAt)throw new AppError('TEAM_MEMBER_ARCHIVED','Restore this team member before opening a conversation',409);
  const useRequestedProject=linkedMember?body.projectId!==undefined:requestedMember?.scope.kind==='project'&&Boolean(body.projectId);
  const project=reservedProject??store.getProject(requestedMember&&!useRequestedProject?requestedMember.projectId:requireString(body.projectId,'projectId',100));
  if(!reservedProject&&!linkedMember&&useRequestedProject&&requestedMember&&!memberBindsProject(store,requestedMember,project.id))
    throw new AppError('INVALID_PROJECT','Project is outside this team member’s scope',409);
  if(project.archivedAt)throw new AppError('ARCHIVED_PROJECT','Restore this project before opening a conversation',409);
  const member=optOutMember?undefined:(requestedMember??team?.resolveFor(project));
  if(member?.archivedAt)throw new AppError('TEAM_MEMBER_ARCHIVED','Restore this team member before opening a conversation',409);
  if(linkedServer){
    if(member)assertLinkedMemberProject(store,member,project);
    else if(project.system==='assistant'||project.agentMemberId)throw new AppError('LINK_FORBIDDEN','Choose a team member explicitly to open a linked conversation',403);
  }
  // Quick chats and their project belong to each other: nothing else runs there, and they run nowhere else.
  const quickChat=project.system==='quick-chat';
  if(headers!==undefined&&body.backendId!==undefined)requireBackendVisibleToClient(headers,body.backendId);
  // An older client reads the saved default through its own enum. A default it cannot decode, or whose
  // plugin is off, falls back here, before the profile and defaults of that backend are read. No headers
  // means an internal caller, which sees every backend.
  let memberBackendId: NativeBackendId | undefined;
  if(linkedMember){
    const saved=member?.target?.backendId;
    if(saved){
      requireBackendVisibleToClient(headers,saved);
      memberBackendId=saved;
    }else{
      const catalog=await nativeBackends.catalog.listBackends({installation:'cached',staleOk:true});
      memberBackendId=memberChoice(undefined,visibleBackendsForClient(headers,catalog))?.backendId;
      if(!memberBackendId)throw new AppError('NATIVE_BACKEND_UNAVAILABLE','No standing member Agent is available on this server',409);
    }
  }
  const defaultBackendId=quickChat?'chat':memberBackendId??await defaultBackendForClient(headers,member?.target?.backendId??savedSettings.defaultBackendId,nativeBackends);
  const backendId:NativeBackendId=body.backendId===undefined?defaultBackendId as NativeBackendId:isNativeBackendId(body.backendId)?body.backendId:(()=>{throw new AppError('INVALID_BACKEND','Choose a supported native backend');})();
  if(quickChat!==nativeBackends.isModelChat(backendId))throw new AppError('INVALID_BACKEND',quickChat?'Only a quick chat runs here':'A quick chat has no project');
  const memberUsesBackend=Boolean(member?.target?.backendId&&member.target.backendId===backendId);
  const defaults=savedSettings.nativeBackendDefaults?.[backendId];
  const requestedProfileId=body.backendProfileId===undefined?(memberUsesBackend&&member?.target?.profileId?member.target.profileId:defaults?.profileId):requireString(body.backendProfileId,'backendProfileId',200);
  const selectedProfile=nativeBackends.catalog.validateProfile(backendId,requestedProfileId);
  const applyBackendDefaults=defaults?.profileId?defaults.profileId===selectedProfile.id:(!body.backendProfileId||selectedProfile.isDefault===true);
  const capabilities=await nativeBackends.catalog.capabilitiesFor(backendId,selectedProfile.id);
  // Check the selected profile: its CLI may predate this driver's member isolation.
  const standing=Boolean(member||(!optOutMember&&project.system==='assistant'));
  if(standing&&!isStandingMemberBackend({backendId,capabilities}))throw new AppError('ASSISTANT_BACKEND_UNSUPPORTED','This Agent backend does not support team member isolation');
  if(linkedMember)await nativeBackends.catalog.assertProfileAvailable(backendId,selectedProfile,capabilities);
  const profileModel=typeof selectedProfile.config.defaultModel==='string'?selectedProfile.config.defaultModel:undefined;
  const nativeSessionIdValue=requestedNativeSessionId(body);
  const nativeSessionId=nativeSessionIdValue===undefined?undefined:requireString(nativeSessionIdValue,'nativeSessionId',200);
  if(nativeSessionId!==undefined&&/[\0\r\n]/.test(nativeSessionId))throw new AppError('INVALID_NATIVE_SESSION_ID','Native session id contains invalid characters');
  if(nativeSessionId!==undefined)nativeBackends.catalog.validateNativeSessionId(backendId,nativeSessionId);
  const requestedModel=body.model===undefined?((memberUsesBackend?member?.target?.model:undefined)||(applyBackendDefaults?defaults?.model:undefined)||profileModel||legacyDefaults(backendId,savedSettings).model||undefined):requireSessionModel(body.model,purpose==='discussion');
  const model=requestedModel===undefined?undefined:nativeBackends.catalog.normalizeModel(backendId,selectedProfile.id,requestedModel);
  // A backend whose modes declare a default starts there; otherwise fall back to `agent` or its first mode.
  const fallbackMode=defaultBackendMode(capabilities);
  const mode=body.mode===undefined?(applyBackendDefaults?defaults?.mode:undefined)??legacyDefaults(backendId,savedSettings).mode??fallbackMode:requireString(body.mode,'mode',100);
  // The conversation's tool groups: an explicit pick from the caller, or the team member's default
  // grants so every member session (continuous, fresh, @call, background run, channel) inherits them.
  // A device no longer paired is dropped, since a remembered pick or member grant may name one revoked since.
  const explicitGroups=body.toolGroups!==undefined?toolGroupList(body.toolGroups):undefined;
  const picked=linkedMember?[]:explicitGroups??(member?.toolGroups?.length?toolGroupList(member.toolGroups):[]);
  if(quickChat&&picked.length)throw new AppError('INVALID_TOOL_GROUPS','A quick chat has no Riffet tools');
  validateScreenGroups(picked,[],Boolean(member));
  const allowed=linkedServer?linkedToolGroups(picked):picked;
  const toolGroups=allowed.filter(group=>isPairedGroup(group,id=>Boolean(deps.auth?.device(id))));
  const requestedOff=headers!==undefined&&body.extensionsOff!==undefined?extensionsOffList(body.extensionsOff):[];
  if(quickChat&&requestedOff.length)throw new AppError('INVALID_EXTENSIONS_OFF','A quick chat has no extensions to switch off');
  // Kinds this backend cannot switch off are dropped, so the stored list is what a launch applies.
  const extensionsOff=applicableExtensionsOff(requestedOff,capabilities.extensionToggles);
  if(capabilities.supportsModeSelection){
    if(!capabilities.modes.some(item=>item.id===mode))throw new AppError('INVALID_MODE','Choose a mode supported by this backend');
  }else if(mode!=='agent')throw new AppError('NATIVE_MODE_UNSUPPORTED','This backend does not support the requested mode');
  const memberApproval=member?.target?.permissionMode;
  const fallbackApproval=memberApproval&&capabilities.supportsPermissionSelection&&capabilities.permissions.some(item=>item.id===memberApproval)?memberApproval:undefined;
  const savedApproval=defaults?.approval&&capabilities.supportsPermissionSelection&&capabilities.permissions.some(item=>item.id===defaults.approval)?defaults.approval:undefined;
  const approval=body.approval===undefined?(fallbackApproval??savedApproval??defaultBackendPermission(capabilities)):requireString(body.approval,'approval',100);
  // Internal background runs for standing team members launch with `dontAsk`; drivers that
  // support that internal mode can omit it from the interactive composer picker.
  const standingBackgroundApproval=headers===undefined&&approval==='dontAsk'&&standing;
  if(approval!==undefined&&!standingBackgroundApproval&&(!capabilities.supportsPermissionSelection||!capabilities.permissions.some(item=>item.id===approval)))throw new AppError('INVALID_APPROVAL_MODE','Choose a permission setting supported by this backend');
  if(editor && (project.system || member || body.agentMemberId || nativeSessionId || body.resumePicker ||
      !capabilities.consultPermission || approval!==capabilities.consultPermission ||
      !(editor.startsWith('saved:') || editor.startsWith('draft:') || editor.startsWith('preset:'))))
    throw new AppError('INVALID_INPUT','Choose a project and a read-only Agent for flow editing');
  return {
    projectId:project.id,title:body.title?.slice(0,200),backendId,
    terminalAppearance:resolveTerminalAppearance(readTerminalAppearance(headers)),
    backendProfileId:selectedProfile.id,
    model,
    mode,
    ...(approval!==undefined?{approval}:{}),
    ...(nativeSessionId?{nativeSessionId}:{}),
    resumePicker:Boolean(body.resumePicker),
    ...(toolGroups.length&&!quickChat?{toolGroups}:{}),
    ...(extensionsOff.length?{extensionsOff}:{}),
    ...(member?{agentMemberId:member.id}:{}),
    // Opened from a linked server's workbench (docs/SERVER-LINKS.md §4): the lists mark it.
    ...(linkedServer ? {origin:{kind:'link' as const,serverId:linkedServer,...(editor?{workflowEditorId:editor}:{})}}
      : editor ? {origin:{kind:'flow-edit' as const,workflowEditorId:editor}} : {}),
  };
}

/** Recheck current ownership when a linked guest opens or sends to a member's conversation. */
export function assertLinkedMemberProject(store: Store, member: AgentMember, project: Project): void {
  if(member.archivedAt)throw new AppError('TEAM_MEMBER_ARCHIVED','Restore this team member before opening a conversation',409);
  if(project.archivedAt)throw new AppError('ARCHIVED_PROJECT','Restore this project before opening a conversation',409);
  const valid=member.scope.kind==='project'
    ? !project.system&&memberBindsProject(store,member,project.id)
    : project.id===member.projectId&&project.system==='assistant'&&(!project.agentMemberId||project.agentMemberId===member.id);
  if(!valid)throw new AppError('INVALID_PROJECT','Project is outside this team member’s scope',409);
}

function memberBindsProject(store: Store, member: AgentMember, projectId: string): boolean {
  const bound=member.scope.projectIds??[];
  return bound.includes(projectId)||store.originChain(projectId).some(id=>bound.includes(id));
}

/** The linked server a request came through; the server sets this header itself (`app.ts`), so it cannot be forged. */
function linkedFrom(headers: IncomingHttpHeaders | undefined): string | undefined {
  const value=headers?.['x-riffet-link'];
  return typeof value==='string'&&value?value:undefined;
}
