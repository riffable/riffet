import {
  WORKFLOW_BUDGET as limits, type WorkflowAttempt, type WorkflowRun,
  workflowDependencies as dependencies, workflowDownstream as downstream,
  type WorkflowStatus, type WorkflowStep,
} from '../../../../packages/contracts/src/index.js';

export { dependencies, downstream };

export function current(run: WorkflowRun): Map<string, WorkflowAttempt> {
  return new Map(run.attempts.filter(a => !a.supersededAt).map(a => [a.stepId, a]));
}

export function usable(a?: WorkflowAttempt): boolean {
  return a?.status === 'completed' || a?.status === 'skipped';
}

export function writing(step: WorkflowStep): boolean {
  return step.mode === 'work' && !step.worktree;
}

export function ownsWorkspace(run: WorkflowRun): boolean {
  const attempts = current(run);
  return run.plan.steps.some(step => writing(step) && attempts.get(step.id)?.status === 'running');
}

export function ready(step: WorkflowStep, attempts: Map<string, WorkflowAttempt>): boolean {
  return !attempts.has(step.id) && dependencies(step).every(id => usable(attempts.get(id)));
}

/** Always wait for independent branches to settle, even after another branch failed. */
export function state(run: WorkflowRun): WorkflowStatus {
  if (run.status === 'cancelled' || run.status === 'paused') return run.status;
  const attempts = current(run);
  if (run.plan.steps.every(step => usable(attempts.get(step.id)))) return 'completed';
  if (Array.from(attempts.values()).some(a => a.status === 'running')) return 'running';
  if (run.attempts.length < limits.attempts && run.plan.steps.some(step => ready(step, attempts))) return 'running';
  if (Array.from(attempts.values()).some(a => a.status === 'waiting')) return 'waiting';
  return 'failed';
}

/** Invalidate only this branch and its consumers. Historical results remain visible with their original identities. */
export function invalidate(run: WorkflowRun, from: string, at: string): void {
  const affected = downstream(run.plan, from);
  for (const attempt of run.attempts) {
    if (attempt.supersededAt || !affected.has(attempt.stepId)) continue;
    attempt.supersededAt = at;
    if (attempt.status === 'waiting') {
      attempt.status = 'cancelled';
      attempt.finishedAt = at;
    }
  }
}

/** Never treat a repeat limit as a positive verdict. A new, explicit retry can reopen the review. */
export function applyRepeat(run: WorkflowRun, attempt: WorkflowAttempt, at: string): void {
  const step = run.plan.steps.find(s => s.id === attempt.stepId);
  const repeat = step?.repeat;
  if (!repeat || attempt.status !== 'completed' || attempt.verdict !== repeat.verdict) return;
  let rounds = 0;
  for (const previous of run.attempts.slice(0, run.attempts.indexOf(attempt)).reverse()) {
    if (previous.stepId !== attempt.stepId) continue;
    if (previous.status !== 'completed' || previous.verdict !== repeat.verdict) break;
    rounds++;
  }
  if (rounds >= repeat.limit || run.attempts.length >= limits.attempts) {
    attempt.status = 'failed';
    attempt.error = 'The workflow repeat limit was reached';
  } else {
    invalidate(run, repeat.from, at);
  }
}
