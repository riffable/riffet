import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  CHANGES_BUDGET,
  WORKFLOW_BUDGET as limits,
  type GitDeliveryPreviewFileRequest,
  type WorkflowPlan,
  type WorkflowWorktreeCleanupItem,
  type WorkflowWorktreeCleanupResult,
  type WorkflowWorktreeEntry,
} from '../../../../packages/contracts/src/index.js';
import type { RouteDeps } from './deps.js';
import { projectVisibleToClient } from '../native/client-features.js';
import { AppError } from '../errors.js';
import { current } from '../workflows/plan.js';
import type { WorkflowService } from '../workflows/service.js';
import { validateAction, validatePlan, validateSave, validateStart } from '../workflows/validation.js';

type ProjectParams = { id: string };
type RunParams = ProjectParams & { runId: string };
type AttemptParams = RunParams & { attemptId: string };
type DeliveryParams = AttemptParams & { versionId: string };
type DeliveryQuery = { baseVersionId?: string; path?: string; offset?: string; limit?: string };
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
export function registerWorkflowRoutes(app: FastifyInstance, service: WorkflowService, deps: Pick<RouteDeps, 'store' | 'clientAccess' | 'git' | 'workspace' | 'contextReferences'>): void {
  const base = '/api/projects/:id/workflows';
  const detail = base + '/runs/:runId';
  const worktree = detail + '/worktrees/:attemptId';
  const version = worktree + '/deliveries/:versionId';
  const authorizeDelivery = (request: FastifyRequest<{ Params: AttemptParams }>) => {
    const { id, runId, attemptId } = request.params;
    const run = scope(service.get(runId), id);
    checkLocal(request.headers['x-riffet-link'], run.plan);
    const projectId = run.attempts.find(item => item.id === attemptId)?.worktreeProjectId;
    const project = projectId ? deps.store.findProject(projectId) : undefined;
    if (!project || !projectVisibleToClient(request.headers, project)) throw new AppError('NOT_FOUND', 'Workflow delivery not found', 404);
  };
  const canManagePlugins = (request: FastifyRequest) => deps.clientAccess(request).capabilities.includes('admin');
  const visible = (request: FastifyRequest) => deps.store.listProjects().filter(p =>
    !p.archivedAt && !p.system && projectVisibleToClient(request.headers, p)).map(p => p.id);
  const summaries = (runs: ReturnType<WorkflowService['list']>) => {
    for (const run of runs) {
      for (const a of run.attempts) {
        delete a.output;
        delete a.reportedSummary;
        delete a.reportedVerdict;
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
  app.post<{ Params: ProjectParams; Body: Record<string, unknown> }>(base + '/runs', async request => {
    const input = validateStart({ ...request.body, projectId: request.params.id });
    const plan = input.plan ?? scope(service.definition(input.definitionId!, input.version), input.projectId).plan;
    checkLocal(request.headers['x-riffet-link'], plan);
    if (input.requestId.includes(':')) throw new AppError('INVALID_INPUT', 'Reserved request id');
    if (input.attachments?.length) {
      for (const att of input.attachments) await deps.workspace.readAttachmentMetadata(att.id);
    }
    if (input.references?.length) {
      const refInput = { text: input.input, attachmentIds: [], context: [], references: input.references };
      deps.contextReferences.requireFeature(request.headers, refInput);
      deps.contextReferences.validateSources(input.sessionId ?? '', refInput, request.headers);
    }
    return service.start(input);
  });
  app.get<{ Params: RunParams }>(detail, request => {
    const { id, runId } = request.params;
    return { run: scope(service.get(runId), id), messages: service.board.messages(runId) };
  });
  app.get<{ Params: RunParams }>(detail + '/worktrees', async request => {
    const { id, runId } = request.params;
    const run = scope(service.get(runId), id);
    checkLocal(request.headers['x-riffet-link'], run.plan);
    const worktrees: WorkflowWorktreeEntry[] = [];
    const active = current(run);
    for (const attempt of run.attempts) {
      if (!attempt.worktreeProjectId) continue;
      const wt = deps.store.findProject(attempt.worktreeProjectId);
      if (!wt || !projectVisibleToClient(request.headers, wt) || (wt.archivedAt && !attempt.delivery)) continue;
      const branch = attempt.worktreeBranch ?? wt.worktree?.branch;
      let dirty: boolean | undefined;
      let commits: number | undefined;
      let error: string | undefined;
      if (!wt.archivedAt) try {
        const [status, comparison] = await Promise.all([
          deps.git.status(wt).catch(() => undefined),
          attempt.worktreeBase ? deps.git.compare(wt, attempt.worktreeBase).catch(() => undefined) : undefined,
        ]);
        if (status) dirty = status.entries.length > 0;
        if (comparison) commits = comparison.commits;
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
      worktrees.push({
        attemptId: attempt.id,
        stepId: attempt.stepId,
        worktreeProjectId: wt.id,
        ...(branch ? { branch } : {}),
        path: wt.cwd,
        status: attempt.status,
        worktreeBase: attempt.worktreeBase,
        delivery: attempt.delivery,
        deliveries: attempt.deliveries,
        deliveryError: attempt.deliveryError,
        active: !attempt.reusedFrom && active.get(attempt.stepId)?.id === attempt.id && run.status !== 'cancelled',
        archived: Boolean(wt.archivedAt),
        ...(dirty !== undefined ? { dirty } : {}),
        ...(commits !== undefined ? { commits } : {}),
        ...(error ? { error } : {}),
      });
    }
    return { worktrees };
  });
  app.post<{ Params: AttemptParams }>(worktree + '/delivery', request => {
    authorizeDelivery(request);
    const { id, runId, attemptId } = request.params;
    return service.refreshDelivery(id, runId, attemptId);
  });
  app.get<{ Params: DeliveryParams; Querystring: DeliveryQuery }>(version, request => {
    authorizeDelivery(request);
    const { id, runId, attemptId, versionId } = request.params;
    const { baseVersionId } = request.query;
    const limit = Number(request.query.limit ?? CHANGES_BUDGET.pageSize);
    const offset = Number(request.query.offset ?? 0);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > CHANGES_BUDGET.maxPageSize || !Number.isSafeInteger(offset) || offset < 0) {
      throw new AppError('INVALID_INPUT', 'Invalid delivery page');
    }
    return service.deliveries.diff(id, runId, attemptId, versionId, { baseVersionId, offset, limit, includeCommands: true });
  });
  app.get<{ Params: DeliveryParams; Querystring: DeliveryQuery }>(version + '/diff', request => {
    authorizeDelivery(request);
    const { id, runId, attemptId, versionId } = request.params;
    const { baseVersionId, path } = request.query;
    if (typeof path !== 'string' || !path.length || path.length > 8192) throw new AppError('INVALID_INPUT', 'Choose a version file path');
    return service.deliveries.diff(id, runId, attemptId, versionId, { baseVersionId, path });
  });
  app.post<{ Params: DeliveryParams; Body: { strategy?: 'merge' | 'squash'; commitPending?: boolean; file?: GitDeliveryPreviewFileRequest } }>(version + '/merge-preview', request => {
    authorizeDelivery(request);
    const { id, runId, attemptId, versionId } = request.params;
    const strategy = request.body?.strategy ?? 'merge';
    if (strategy !== 'merge' && strategy !== 'squash') throw new AppError('INVALID_MERGE_STRATEGY', 'Choose merge or squash');
    const file = request.body?.file;
    const objectId = /^[a-f0-9]{40,64}$/;
    if (file !== undefined && (!file || typeof file.path !== 'string' || !file.path.length || file.path.length > 8192 || file.path.includes('\0')
      || typeof file.targetBranch !== 'string' || !file.targetBranch.length || file.targetBranch.length > 255
      || typeof file.targetHead !== 'string' || !objectId.test(file.targetHead)
      || typeof file.resultTree !== 'string' || !objectId.test(file.resultTree))) {
      throw new AppError('INVALID_INPUT', 'Choose a file from the current merge preview');
    }
    return service.deliveries.preview(id, runId, attemptId, versionId, strategy, request.body?.commitPending === true, file);
  });
  app.post<{ Params: RunParams }>(detail + '/worktrees/cleanup', async request => {
    const { id, runId } = request.params;
    const run = scope(service.get(runId), id);
    checkLocal(request.headers['x-riffet-link'], run.plan);
    const origin = deps.store.getProject(run.projectId);
    const removed: WorkflowWorktreeCleanupItem[] = [];
    const skipped: WorkflowWorktreeCleanupItem[] = [];
    const activeProjectIds = new Set<string>();
    for (const activeRun of deps.store.listActiveRuns()) {
      const session = deps.store.findSession(activeRun.sessionId);
      if (session) activeProjectIds.add(session.projectId);
    }
    const seen = new Set<string>();
    for (const attempt of run.attempts) {
      if (attempt.reusedFrom || !attempt.worktreeProjectId || seen.has(attempt.worktreeProjectId)) continue;
      seen.add(attempt.worktreeProjectId);
      const wt = deps.store.findProject(attempt.worktreeProjectId);
      if (!wt || wt.archivedAt) continue;
      const branch = attempt.worktreeBranch ?? wt.worktree?.branch;
      const itemBase = {
        attemptId: attempt.id,
        stepId: attempt.stepId,
        worktreeProjectId: wt.id,
        ...(branch ? { branch } : {}),
        path: wt.cwd,
      };
      const hasActiveAttempt = run.attempts.some(
        other => other.worktreeProjectId === wt.id && (other.status === 'running' || other.status === 'waiting'),
      );
      if (hasActiveAttempt || activeProjectIds.has(wt.id)) {
        skipped.push({
          ...itemBase,
          removed: false,
          reason: hasActiveAttempt
            ? 'Worktree belongs to an active attempt'
            : 'Worktree has an active native run',
        });
        continue;
      }
      try {
        await deps.git.removeWorktree(origin, wt.cwd, { shadow: true });
        deps.store.updateProject(wt.id, { archivedAt: new Date().toISOString() });
        removed.push({ ...itemBase, removed: true });
      } catch (error) {
        skipped.push({
          ...itemBase,
          removed: false,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return { removed, skipped } satisfies WorkflowWorktreeCleanupResult;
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
