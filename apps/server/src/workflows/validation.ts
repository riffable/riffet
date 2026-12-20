import { z } from 'zod/v4';
import {
  SESSION_REFERENCE_BUDGET, WORKFLOW_BUDGET as limits, workflowTopologyIssue, type WorkflowAction, type WorkflowPlan,
  type WorkflowSave, type WorkflowStart,
} from '../../../../packages/contracts/src/index.js';
import { AppError, parseInput } from '../errors.js';

const id = z.string().trim().min(1).max(limits.historyPreviewChars);
const verdict = z.enum(['pass', 'fail', 'unclear']);
const version = z.int().positive();
const coordinate = z.number().min(-limits.canvasExtent).max(limits.canvasExtent);
const attachmentSchema = z.strictObject({ id: z.string().trim().min(1).max(100) });
const contextSchema = z.strictObject({
  path: z.string().trim().min(1).max(8_192),
  line: z.int().positive().optional(),
});
const referenceSchema = z.strictObject({
  kind: z.literal('session'),
  sessionId: id,
  fromRunId: id.optional(),
});
const stepSchema = z.strictObject({
  position: z.strictObject({ x: coordinate, y: coordinate }).optional(),
  id, title: id, agent: id.optional(), model: id.optional(), mode: z.enum(['consult', 'work']).optional(),
  timeoutMs: z.int().min(limits.stepTimeoutMinMs).max(limits.stepTimeoutMaxMs).optional(),
  prompt: z.string().trim().min(1).max(limits.promptChars),
  dependsOn: z.array(id).max(limits.steps).optional(),
  when: z.strictObject({ stepId: id, verdict }).optional(),
  repeat: z.strictObject({ from: id, verdict, limit: z.int().min(1).max(limits.rounds) }).optional(),
  worktree: z.boolean().optional(), group: id.optional(), dynamic: z.boolean().optional(),
});
const steps = z.array(stepSchema).min(1).max(limits.steps);
export const planSchema = z.strictObject({
  scope: z.enum(['project', 'global']).optional(),
  name: id, steps, parallel: z.int().min(1).max(limits.parallel).optional(),
  allowedPlugins: z.array(id).max(limits.definitions).optional(),
  deliveryPlugins: z.array(id).max(limits.definitions).optional(),
});
const saveSchema = z.strictObject({
  id: id.optional(), version: version.optional(), projectId: id, plan: planSchema,
  editorSessionId: id.optional(),
  sourceDraft: z.strictObject({ sessionId: id, createdAt: z.iso.datetime() }).optional(),
});
const startSchema = z.strictObject({
  requestId: id, projectId: id, sessionId: id.optional(), workItemId: id.optional(),
  definitionId: id.optional(), version: version.optional(), plan: planSchema.optional(),
  input: z.string().max(limits.promptChars),
  attachments: z.array(attachmentSchema).max(20).optional(),
  context: z.array(contextSchema).max(20).optional(),
  references: z.array(referenceSchema).max(SESSION_REFERENCE_BUDGET.references).optional(),
});
const actionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.enum(['pause', 'resume', 'cancel']) }),
  z.strictObject({ kind: z.literal('stop'), stepId: id, attemptId: id }),
  z.strictObject({ kind: z.literal('retry'), stepId: id, attemptId: id, agent: id.optional(), model: id.optional() }),
  z.strictObject({ kind: z.literal('decide'), stepId: id, attemptId: id, verdict, output: z.string().max(limits.answerChars).optional() }),
  z.strictObject({ kind: z.literal('append'), steps }),
  z.strictObject({ kind: z.literal('fork'), stepId: id, requestId: id }),
]);

const graphErrors = {
  duplicate: 'Workflow step ids must be unique',
  reserved: 'The workflow message sender owner is reserved',
  cycle: 'Workflow dependencies must not form a cycle',
  unknown: 'Unknown workflow dependency',
  repeatSource: 'Repeat must point to this step or a dependency',
  repeatJoin: 'Join parallel work before repeating a step',
};
function checkPlan(plan: WorkflowPlan): WorkflowPlan {
  if (plan.deliveryPlugins?.some(id => !plan.allowedPlugins?.includes(id))) {
    throw new AppError('INVALID_INPUT', 'Delivery access requires permission to start the workflow');
  }
  if (plan.scope === 'global' && plan.allowedPlugins?.length) {
    throw new AppError('INVALID_INPUT', 'Grant plugins access to a project-specific copy');
  }
  const issue = workflowTopologyIssue(plan);
  if (issue) throw new AppError('INVALID_INPUT', graphErrors[issue]);
  for (const step of plan.steps) {
    if (step.agent?.startsWith('@') && step.agent !== '@current') {
      const role = /^@mention\/([1-9]\d*)$/.exec(step.agent);
      if (!role || Number(role[1]) > limits.steps) throw new AppError('INVALID_INPUT', 'Invalid participant role');
    }
    if (step.worktree && step.mode !== 'work') throw new AppError('INVALID_INPUT', 'Only work steps may use a worktree');
    if (!step.agent && (step.model || step.mode === 'work' || step.dynamic || step.group)) {
      throw new AppError('INVALID_INPUT', 'An owner decision cannot have Agent capabilities');
    }
  }
  return plan;
}

export function validatePlan(input: unknown): WorkflowPlan {
  return checkPlan(parseInput(planSchema, input, 'INVALID_INPUT'));
}

export function validateSave(input: unknown): WorkflowSave {
  const save = parseInput(saveSchema, input, 'INVALID_INPUT');
  if (save.version && !save.id) throw new AppError('INVALID_INPUT', 'An existing version needs its definition id');
  if (save.sourceDraft && save.id && !save.version) throw new AppError('INVALID_INPUT', 'An edit needs the current workflow version');
  if (save.editorSessionId && save.id) throw new AppError('INVALID_INPUT', 'Only a new flow can take over draft conversations');
  checkPlan(save.plan);
  return save;
}

export function validateStart(input: unknown): WorkflowStart {
  const start = parseInput(startSchema, input, 'INVALID_INPUT');
  if (Boolean(start.plan) === Boolean(start.definitionId) || (start.version && !start.definitionId)) {
    throw new AppError('INVALID_INPUT', 'Choose a workflow definition or a plan');
  }
  if (start.plan) checkPlan(start.plan);
  return start;
}

export function validateAction(input: unknown): WorkflowAction {
  return parseInput(actionSchema, input, 'INVALID_INPUT');
}
