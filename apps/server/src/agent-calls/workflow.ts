import { isStandingMemberBackend, parseSelection, type WorkflowAttempt, type WorkflowStep } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import type { NativeSessionRequest } from '../native/session-input.js';
import { bounded, modelSelection, parseMemberValue, type AgentDirectory } from './directory.js';
import type { AgentCallDeps } from './service.js';

/** The owner named the participant in a plan. No authority is inherited from the originating chat. */
export async function workflowTarget(deps: AgentCallDeps, directory: AgentDirectory, projectId: string, step: WorkflowStep, attempt: WorkflowAttempt): Promise<NativeSessionRequest> {
  const agent = attempt.agent ?? step.agent!;
  const memberId = parseMemberValue(agent);
  const member = memberId ? deps.team?.()?.find(memberId) : undefined;
  if (memberId && (!member || member.archivedAt)) throw new AppError('MEMBER_NOT_FOUND', 'Workflow member is unavailable', 404);
  if (member) {
    const allowed = member.scope.kind === 'project' ? member.scope.projectIds ?? [] : [member.projectId];
    if (!allowed.includes(projectId) && !deps.store.originChain(projectId).some(id => allowed.includes(id))) {
      throw new AppError('INVALID_PROJECT', 'Workflow member is outside this project', 403);
    }
    if (step.mode === 'work' && !member.capabilities.workspace) throw new AppError('WORKSPACE_DISABLED', 'This member cannot edit the workspace', 403);
    if (step.worktree && member.scope.kind !== 'project') throw new AppError('INVALID_PROJECT', 'Only project members can work in a worktree', 403);
  }
  const catalog = await deps.agents();
  const [backend, ...profileParts] = agent.split('/');
  const chosen = member ? directory.resolveMemberTarget(member, catalog) : undefined;
  const entry = member ? chosen?.entry : catalog.find(item => item.backendId === backend && item.available);
  if (!entry || deps.isModelChat(entry.backendId)) throw new AppError('AGENT_UNAVAILABLE', 'The selected workflow Agent is unavailable', 409);
  const profile = chosen?.profile ?? (profileParts.length ? entry.profiles.find(p => p.id === profileParts.join('/')) : entry.profiles.find(p => p.isDefault) ?? entry.profiles[0]);
  if (!profile || (member?.target?.backendId && entry.backendId !== member.target.backendId)
    || (member?.target?.profileId && profile.id !== member.target.profileId)) throw new AppError('AGENT_UNAVAILABLE', 'The selected workflow provider is unavailable', 409);
  const capabilities = await deps.capabilities(entry.backendId, profile.id);
  if (!capabilities || (member && !isStandingMemberBackend({ backendId: entry.backendId, capabilities }))) {
    throw new AppError('AGENT_UNAVAILABLE', 'The selected workflow Agent cannot run this step', 409);
  }
  if ((step.group || step.dynamic) && !capabilities.supportsRiffetTools) {
    throw new AppError('AGENT_UNAVAILABLE', 'Group messaging and dynamic steps require Riffet tools', 409);
  }
  const approval = step.mode === 'work' ? member?.target?.permissionMode : capabilities.consultPermission;
  if (step.mode !== 'work' && !approval) throw new AppError('CONSULT_UNAVAILABLE', 'This Agent does not offer a consultation permission mode', 409);
  const asked = attempt.model ?? step.model;
  const model = member ? chosen?.model : asked
    ? modelSelection(parseSelection(asked), entry, await bounded(deps.catalog(entry.backendId, profile.id, projectId)), undefined).model
    : undefined;
  return { projectId, backendId: entry.backendId, backendProfileId: profile.id, agentMemberId: member?.id ?? null,
    ...(model ? { model } : {}), ...(approval ? { approval } : {}) };
}
