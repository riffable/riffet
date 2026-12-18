import type { FastifyInstance, FastifyRequest } from 'fastify';
import { WORKFLOW_BUDGET as limits, type WorkflowPlan } from '../../../../packages/contracts/src/index.js';
import type { RouteDeps } from './deps.js';
import { projectVisibleToClient } from '../native/client-features.js';
import { AppError } from '../errors.js';
import type { WorkflowService } from '../workflows/service.js';
import { validateAction, validatePlan, validateSave, validateStart } from '../workflows/validation.js';

type ProjectParams = { id: string };
type RunParams = ProjectParams & { runId: string };
type DefinitionParams = ProjectParams & { definitionId: string };

function scope<T extends { projectId: string }>(item: T, projectId: string): T {
  if (item.projectId !== projectId) throw new AppError('NOT_FOUND', 'Workflow not found', 404);
  return item;
}
export function checkLocal(linked: unknown, plan: WorkflowPlan): void {
  if (linked && (plan.allowedPlugins?.length || plan.steps.some(s => s.agent?.startsWith('member/')))) {
    throw new AppError('LINK_FORBIDDEN', 'Members and plugin grants are local to their server', 403);
  }
}

/** The projects prefix applies both the visibility hook and the single-hop server routing policy. */
export function registerWorkflowRoutes(app: FastifyInstance, service: WorkflowService, deps: Pick<RouteDeps, 'store' | 'clientAccess'>): void {
  const base = '/api/projects/:id/workflows';
  const detail = base + '/runs/:runId';
  const canManagePlugins = (request: FastifyRequest) => deps.clientAccess(request).capabilities.includes('admin');
  const visible = (request: FastifyRequest) => deps.store.listProjects().filter(p =>
    !p.archivedAt && !p.system && projectVisibleToClient(request.headers, p)).map(p => p.id);
  const summaries = (runs: ReturnType<WorkflowService['list']>) => {
    for (const run of runs) {
      for (const a of run.attempts) {
        delete a.output;
        a.error = a.error?.slice(0, limits.historyPreviewChars);
      }
    }
    return runs;
  };
  app.get('/api/workflows', request => {
    const library = service.library(visible(request));
    return { ...library, runs: summaries(library.runs) };
  });
  app.get<{ Params: ProjectParams }>('/api/sessions/:id/workflows', request => ({
    draft: service.board.sessionDraft(deps.store.getSession(request.params.id)),
    runs: service.sessionRuns(request.params.id).map(run => {
      const last = run.attempts.findLast(a => !a.supersededAt && a.output);
      for (const attempt of run.attempts) if (attempt !== last) delete attempt.output;
      for (const step of run.plan.steps) step.prompt = '';
      return run;
    }),
  }));
  app.get<{ Params: ProjectParams; Querystring: { plans?: string } }>(base, request => {
    const { id } = request.params;
    const definitions = service.availableDefinitions(visible(request), id);
    if (request.query.plans === '1') return { definitions };
    return { definitions, runs: summaries(service.list(id)), drafts: service.board.drafts(id) };
  });
  app.post(base + '/validate', request => validatePlan(request.body));
  app.post<{ Params: ProjectParams; Body: Record<string, unknown> }>(base, request => {
    const body = validateSave({ ...request.body, projectId: request.params.id });
    const previous = body.id ? scope(service.definition(body.id), body.projectId).plan : undefined;
    if (previous) checkLocal(request.headers['x-riffet-link'], previous);
    if ((body.plan.allowedPlugins?.length || previous?.allowedPlugins?.length) && !canManagePlugins(request)) {
      throw new AppError('CAPABILITY_REQUIRED', 'Only an administrator can change a workflow granted to plugins', 403);
    }
    checkLocal(request.headers['x-riffet-link'], body.plan);
    return service.save(body);
  });
  app.get<{ Params: DefinitionParams }>(base + '/:definitionId/versions', request => {
    const { id, definitionId } = request.params;
    scope(service.definition(definitionId), id);
    return { versions: service.versions(definitionId) };
  });
  app.delete<{ Params: DefinitionParams }>(base + '/:definitionId', request => {
    const { id, definitionId } = request.params;
    const def = scope(service.definition(definitionId), id);
    checkLocal(request.headers['x-riffet-link'], def.plan);
    if (def.plan.allowedPlugins?.length && !canManagePlugins(request)) {
      throw new AppError('CAPABILITY_REQUIRED', 'Only an administrator can remove a workflow granted to plugins', 403);
    }
    service.remove(definitionId);
    return { ok: true };
  });
  app.post<{ Params: ProjectParams; Body: Record<string, unknown> }>(base + '/runs', request => {
    const input = validateStart({ ...request.body, projectId: request.params.id });
    const plan = input.plan ?? scope(service.definition(input.definitionId!, input.version), input.projectId).plan;
    checkLocal(request.headers['x-riffet-link'], plan);
    if (input.requestId.includes(':')) throw new AppError('INVALID_INPUT', 'Reserved request id');
    return service.start(input);
  });
  app.get<{ Params: RunParams }>(detail, request => {
    const { id, runId } = request.params;
    return { run: scope(service.get(runId), id), messages: service.board.messages(runId) };
  });
  app.post<{ Params: RunParams }>(detail + '/actions', request => {
    const { id, runId } = request.params;
    const source = scope(service.get(runId), id);
    const action = validateAction(request.body);
    const linked = request.headers['x-riffet-link'];
    checkLocal(linked, source.plan);
    if (action.kind === 'append') checkLocal(linked, { name: source.plan.name, steps: action.steps });
    if (linked && action.kind === 'retry' && action.agent?.startsWith('member/')) throw new AppError('LINK_FORBIDDEN', 'Team members are local to their server', 403);
    if (action.kind === 'fork' && action.requestId.includes(':')) throw new AppError('INVALID_INPUT', 'Reserved request id');
    return service.act(runId, action);
  });
  app.post<{ Params: RunParams }>(detail + '/messages', request => {
    const { id, runId } = request.params;
    const run = scope(service.get(runId), id);
    checkLocal(request.headers['x-riffet-link'], run.plan);
    return service.board.send(run, request.body);
  });
}
