import { WORKFLOW_BUDGET as limits, type WorkflowPlan, type WorkflowStep } from '@contracts';
import { downloadJson, isRecord } from '@/lib/utils';

const format = 'riffet.agent-collaboration';

/** Keep only reusable instructions. Private members become role slots. Never bind an imported member id. */
export function portablePlan(plan: WorkflowPlan): WorkflowPlan {
  const reserved = new Set(plan.steps.map(s => s.agent));
  const roles = new Map<string, string>();
  let nextRole = 1;
  const portable = (agent: string | undefined) => {
    if (!agent || agent.startsWith('@')) return agent;
    if (!agent.startsWith('member/')) return agent.split('/')[0];
    if (!roles.has(agent)) {
      while (reserved.has('@mention/' + nextRole)) nextRole++;
      roles.set(agent, '@mention/' + nextRole++);
    }
    return roles.get(agent);
  };
  return {
    name: plan.name, parallel: plan.parallel, scope: 'project',
    steps: plan.steps.map(({ id, title, prompt, position, agent, model, mode, group, dynamic, worktree, dependsOn, when, repeat }) => ({
      id, title, prompt, agent: portable(agent), model: agent?.startsWith('member/') ? undefined : model,
      position: position && { x: position.x, y: position.y },
      mode, group, dynamic, worktree, dependsOn,
      when: when && { stepId: when.stepId, verdict: when.verdict },
      repeat: repeat && { from: repeat.from, verdict: repeat.verdict, limit: repeat.limit },
    })),
  };
}

export function exportPlan(plan: WorkflowPlan) {
  downloadJson('riffet-collaboration.json', { format, version: 1, plan: portablePlan(plan) });
}

/** Only recognized fields reach the target server's plan validator. No definition is saved or started here. */
export function readPlan(value: unknown): WorkflowPlan | undefined {
  if (!isRecord(value) || value.format !== format || value.version !== 1 || !isRecord(value.plan)) return;
  const { name, parallel, steps } = value.plan;
  if (typeof name !== 'string' || (parallel !== undefined && typeof parallel !== 'number')
    || !Array.isArray(steps) || !steps.length || steps.length > limits.steps) return;
  const entries: WorkflowStep[] = [];
  for (const s of steps) {
    if (!isRecord(s) || typeof s.id !== 'string' || typeof s.title !== 'string' || typeof s.prompt !== 'string') return;
    if (s.position !== undefined && (!isRecord(s.position) || [s.position.x, s.position.y].some(n =>
      typeof n !== 'number' || !Number.isFinite(n) || Math.abs(n) > limits.canvasExtent))) return;
    if ([s.agent, s.model, s.group].some(v => v !== undefined && typeof v !== 'string')
      || [s.worktree, s.dynamic].some(v => v !== undefined && typeof v !== 'boolean')
      || (s.mode !== undefined && s.mode !== 'work' && s.mode !== 'consult')
      || (s.dependsOn !== undefined && (!Array.isArray(s.dependsOn) || s.dependsOn.some(v => typeof v !== 'string')))
      || (s.when !== undefined && (!isRecord(s.when) || typeof s.when.stepId !== 'string' || typeof s.when.verdict !== 'string'))
      || (s.repeat !== undefined && (!isRecord(s.repeat) || typeof s.repeat.from !== 'string' || typeof s.repeat.limit !== 'number' || typeof s.repeat.verdict !== 'string'))) return;
    entries.push(s as unknown as WorkflowStep);
  }
  return portablePlan({ name, parallel, steps: entries });
}
