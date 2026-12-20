import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { WORKFLOW_BUDGET, type WorkflowDefinition, type WorkflowDeliveryList, type WorkflowDeliveryDiff, type WorkflowRun, type WorkflowStart } from '@riffet/contracts';
import type { PluginWorkflowHost, PluginWorkflowResult } from '@riffet/plugin-api';
import { AppError, requireString } from '../errors.js';

export type WorkflowAccess = () => {
  definitions(projectId: string): WorkflowDefinition[];
  get(id: string): WorkflowRun;
  start(request: WorkflowStart): WorkflowRun;
  deliveries?: {
    diff(projectId: string, runId: string, attemptId: string, versionId: string, options: { offset: number } | { path: string }):
      Promise<WorkflowDeliveryList | WorkflowDeliveryDiff>;
  };
} | undefined;

const denied = () => new AppError('NOT_FOUND', 'Workflow is unavailable to this plugin', 404);

function result(run: WorkflowRun, definition: WorkflowDefinition, pluginId: string): PluginWorkflowResult {
  // Partial reviews, private prompts and superseded answers must stay inside the workflow.
  const unchanged = run.version === definition.version && isDeepStrictEqual(run.plan, definition.plan)
    && !run.attempts.some(a => a.reusedFrom || a.supersededAt);
  return {
    id: run.id, status: run.status,
    outputs: unchanged && run.status === 'completed' ? run.attempts.flatMap(a =>
      a.agent && a.status === 'completed' && a.output !== undefined ? [{
        stepId: a.stepId, text: a.output,
        ...(definition.plan.deliveryPlugins?.includes(pluginId) && a.delivery?.automatic && a.delivery.complete
          ? { deliveryVersionId: a.delivery.versionId } : {}),
      }] : []) : [],
  };
}

/** Authorization follows the current definition. A stale plugin handle loses access at deactivation. */
export function workflowHost(access: WorkflowAccess, pluginId: string, signal: AbortSignal): PluginWorkflowHost {
  const namespace = `plugin:${pluginId}:`;
  const service = () => {
    signal.throwIfAborted();
    const workflows = access();
    if (!workflows) throw new AppError('SERVICE_STARTING', 'Workflows are not available', 503);
    return workflows;
  };
  const allowed = (projectId: string) => service().definitions(requireString(projectId, 'projectId', WORKFLOW_BUDGET.historyPreviewChars))
    .filter(d => d.plan.allowedPlugins?.includes(pluginId));
  function owned(id: string) {
    const run = service().get(requireString(id, 'id', WORKFLOW_BUDGET.historyPreviewChars));
    if (!run.requestId.startsWith(namespace) || !run.plan.allowedPlugins?.includes(pluginId)) throw denied();
    const def = allowed(run.projectId).find(d => d.id === run.definitionId);
    if (!def) throw denied();
    return { run, view: result(run, def, pluginId) };
  }
  function grant(id: string, versionId: string) {
    const { run, view } = owned(id);
    requireString(versionId, 'versionId', 256);
    const output = view.outputs.find(item => item.deliveryVersionId === versionId);
    const attempt = run.attempts.find(item => item.stepId === output?.stepId && item.delivery?.versionId === versionId);
    const deliveries = service().deliveries;
    if (!output || !attempt || !deliveries) throw denied();
    return { deliveries, projectId: run.projectId, attemptId: attempt.id };
  }
  return {
    list: projectId => allowed(projectId).map(d => ({ id: d.id, version: d.version, name: d.plan.name })),
    start({ projectId, definitionId, version, input, requestId }) {
      const request = requireString(requestId, 'requestId', WORKFLOW_BUDGET.historyPreviewChars);
      const def = allowed(projectId).find(d => d.id === definitionId && d.version === version);
      if (!def) throw denied();
      const key = namespace + createHash('sha256').update(request).digest('hex');
      const workflows = service();
      const run = workflows.start({ projectId, definitionId, version, input, requestId: key });
      // Replaying start must apply the same deleted-session filtering as an explicit read.
      return owned(run.id).view;
    },
    get: id => owned(id).view,
    async deliveryFiles(id, versionId, offset = 0) {
      if (!Number.isSafeInteger(offset) || offset < 0) throw denied();
      const { deliveries, projectId, attemptId } = grant(id, versionId);
      const page = await deliveries.diff(projectId, id, attemptId, versionId, { offset });
      grant(id, versionId);
      if (!('files' in page)) throw denied();
      return { files: page.files, total: page.total };
    },
    async deliveryDiff(id, versionId, path) {
      const { deliveries, projectId, attemptId } = grant(id, versionId);
      const file = await deliveries.diff(projectId, id, attemptId, versionId, { path: requireString(path, 'path', 4096) });
      grant(id, versionId);
      if (!('path' in file) || file.path !== path) throw denied();
      return { path: file.path, before: file.before, after: file.after, binary: file.binary, complete: file.complete };
    },
  };
}
