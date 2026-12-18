import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { WORKFLOW_BUDGET, type WorkflowDefinition, type WorkflowRun, type WorkflowStart } from '@riffet/contracts';
import type { PluginWorkflowHost, PluginWorkflowResult } from '@riffet/plugin-api';
import { AppError, requireString } from '../errors.js';

export type WorkflowAccess = () => {
  definitions(projectId: string): WorkflowDefinition[];
  get(id: string): WorkflowRun;
  start(request: WorkflowStart): WorkflowRun;
} | undefined;

const denied = () => new AppError('NOT_FOUND', 'Workflow is unavailable to this plugin', 404);

function result(run: WorkflowRun, definition: WorkflowDefinition): PluginWorkflowResult {
  // Partial reviews, private prompts and superseded answers must stay inside the workflow.
  const unchanged = run.version === definition.version && isDeepStrictEqual(run.plan, definition.plan)
    && !run.attempts.some(a => a.reusedFrom || a.supersededAt);
  return {
    id: run.id, status: run.status,
    outputs: unchanged && run.status === 'completed' ? run.attempts.flatMap(a =>
      a.agent && a.status === 'completed' && a.output !== undefined ? [{ stepId: a.stepId, text: a.output }] : []) : [],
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
      return result(workflows.get(run.id), def);
    },
    get(id) {
      const run = service().get(requireString(id, 'id', WORKFLOW_BUDGET.historyPreviewChars));
      if (!run.requestId.startsWith(namespace) || !run.plan.allowedPlugins?.includes(pluginId)) throw denied();
      const def = allowed(run.projectId).find(d => d.id === run.definitionId);
      if (!def) throw denied();
      return result(run, def);
    },
  };
}
