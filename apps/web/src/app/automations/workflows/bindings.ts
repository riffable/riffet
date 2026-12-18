import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import type { WorkflowParticipant, WorkflowPlan } from '@contracts';

export function bindRoles(plan: WorkflowPlan, participants: WorkflowParticipant[]): WorkflowPlan {
  return { ...plan, steps: plan.steps.map(step => {
    if (!step.agent?.startsWith('@')) return step;
    const match = /^@mention\/([1-9]\d*)$/.exec(step.agent);
    const index = step.agent === '@current' ? 0 : match ? Number(match[1]) : -1;
    const target = participants[index];
    if (!target?.agent || target.agent.startsWith('@')) throw new Error(i18n._(msg`请为「${step.title}」指定参与者`));
    return { ...step, agent: target.agent, model: target.model ?? step.model };
  }) };
}
