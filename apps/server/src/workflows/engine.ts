import { randomUUID } from 'node:crypto';
import {
  WORKFLOW_BUDGET as limits, type WorkflowAction, type WorkflowAttempt, type WorkflowDefinition, type WorkflowPlan,
  type WorkflowRun, type WorkflowSave, type WorkflowStart, type WorkflowStep,
} from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import type { Store } from '../store.js';
import { DurableExecution } from '../store/durable-execution.js';
import { applyRepeat, current, downstream, invalidate, ownsWorkspace, ready, state, usable, writing } from './plan.js';
import { WorkflowStore } from './store.js';
import { validateAction, validatePlan, validateSave, validateStart } from './validation.js';

type EngineStore = Pick<Store, 'db' | 'transaction'>;
type AttemptResult = Pick<WorkflowAttempt, 'output' | 'error' | 'tokens' | 'verdict' | 'timedOut' | 'delivery' | 'deliveryError'> & { status: 'completed' | 'failed' | 'cancelled' };

const now = () => new Date().toISOString();
const active = (run: WorkflowRun) => run.status === 'running' || run.status === 'paused' || run.status === 'waiting';
const conflict = (message: string) => new AppError('INVALID_INPUT', message, 409);

function findStep(plan: WorkflowPlan, id: string): WorkflowStep {
  const step = plan.steps.find(s => s.id === id);
  if (!step) throw new AppError('NOT_FOUND', 'Unknown workflow step', 404);
  return step;
}

/** All decisions are synchronous over one SQLite transaction. No model call is made until claim has committed. */
export class WorkflowEngine {
  readonly rows: WorkflowStore;
  readonly execution: DurableExecution<WorkflowRun>;

  constructor(private readonly store: EngineStore, private readonly pinnedVersions: (id: string) => number[] = () => []) {
    this.rows = new WorkflowStore(store.db);
    this.execution = new DurableExecution<WorkflowRun>(store, this.rows, {
      active, maxActive: limits.active, advance: run => { run.status = state(run); },
    });
  }

  definitions(projectId: string): WorkflowDefinition[] { return this.rows.definitions(projectId); }
  availableDefinitions(projects: string[], projectId: string) { return this.rows.availableDefinitions(projects, projectId); }
  library(projects: string[]) { return this.rows.library(projects); }
  sessionRuns(sessionId: string) { return this.rows.sessionRuns(sessionId); }
  versions(id: string): WorkflowDefinition[] { return this.rows.versions(id); }
  definition(id: string, version?: number): WorkflowDefinition {
    const def = this.rows.definition(id, version);
    if (!def) throw new AppError('NOT_FOUND', 'Workflow definition not found', 404);
    return def;
  }

  save(input: WorkflowSave): WorkflowDefinition {
    const { id, projectId, plan, version } = validateSave(input);
    return this.store.transaction(() => {
      const previous = id ? this.definition(id) : undefined;
      if (previous && previous.projectId !== projectId) throw new AppError('NOT_FOUND', 'Workflow definition not found', 404);
      if (version !== undefined && version !== previous?.version) throw conflict('Workflow definition changed');
      if (!id && this.rows.definitionCount(projectId) >= limits.definitions) throw new AppError('INVALID_INPUT', 'Too many saved workflows');
      const def = { id: id ?? randomUUID(), projectId, plan, version: (previous?.version ?? 0) + 1, createdAt: now() };
      this.rows.insertDefinition(def, id ? this.pinnedVersions(id) : []);
      return def;
    });
  }

  remove(id: string): void {
    this.store.transaction(() => {
      if (this.pinnedVersions(id).length) throw conflict('Another automation uses this workflow');
      if (!this.rows.remove(id)) throw new AppError('NOT_FOUND', 'Workflow definition not found', 404);
    });
  }

  get(id: string): WorkflowRun { return this.execution.get(id); }
  list(projectId: string): WorkflowRun[] { return this.rows.list(projectId); }
  active(): WorkflowRun[] { return this.execution.active(); }

  /** Called by session deletion in its transaction. Remove reused copies even when an intermediate branch was pruned. */
  forgetSessions(sessionIds: string[]): void {
    if (!sessionIds.length) return;
    const deleted = new Set(sessionIds);
    this.store.transaction(() => {
      for (const run of this.rows.usingSessions(sessionIds)) {
        if (run.sessionId && deleted.has(run.sessionId)) delete run.sessionId;
        for (const a of run.attempts) {
          const revoked = a.inputDeliveries?.filter(item => deleted.has(item.sessionId)).map(item => item.delivery.versionId);
          if (revoked?.length) {
            a.inputDeliveries = a.inputDeliveries?.filter(item => !deleted.has(item.sessionId));
            a.reviewedVersionIds = a.reviewedVersionIds?.filter(id => !revoked.includes(id));
          }
          if (!deleted.has(a.sourceSessionId ?? a.sessionId)) continue;
          delete a.output;
          delete a.error;
          delete a.verdict;
          delete a.reportedSummary;
          delete a.reportedVerdict;
          delete a.outputTruncated;
          delete a.delivery;
          delete a.deliveries;
          delete a.capturingDelivery;
          delete a.deliveryCapture;
          delete a.deliveryError;
          if (!a.supersededAt && active(run)) {
            a.status = 'failed';
            a.finishedAt ??= now();
            a.error = 'The source conversation was deleted';
          }
        }
        if (active(run)) run.status = state(run);
        this.rows.update(run, active(run));
      }
    });
  }

  start(input: WorkflowStart): WorkflowRun {
    const spec = validateStart(input);
    return this.execution.create(spec.requestId, spec, () => {
      const def = spec.definitionId ? this.definition(spec.definitionId, spec.version) : undefined;
      if (def && def.projectId !== spec.projectId) throw new AppError('NOT_FOUND', 'Workflow definition not found', 404);
      const plan = def?.plan ?? spec.plan!;
      if (plan.steps.some(s => s.agent?.startsWith('@'))) throw new AppError('INVALID_INPUT', 'Assign all roles before starting');
      const at = now();
      return {
        ...spec, ...(def ? { version: def.version } : {}), plan,
        id: randomUUID(), status: 'running', attempts: [], createdAt: at, updatedAt: at,
      };
    });
  }

  /** Never copy authorization or an in-flight attempt into a branch. Reused evidence has provenance, not a new native binding. */
  private fork(id: string, action: Extract<WorkflowAction, { kind: 'fork' }>): WorkflowRun {
    return this.execution.create(action.requestId, { id, action }, () => {
      const source = this.get(id);
      findStep(source.plan, action.stepId);
      const invalid = downstream(source.plan, action.stepId);
      // Owner decisions apply only to the original execution. A branch needs its own decision before consuming it.
      for (const step of source.plan.steps) {
        if (!step.agent) for (const affected of downstream(source.plan, step.id)) invalid.add(affected);
      }
      const at = now();
      const attempts: WorkflowAttempt[] = [];
      for (const a of current(source).values()) {
        if (!usable(a) || invalid.has(a.stepId)) continue;
        attempts.push({
          id: randomUUID(), stepId: a.stepId, reusedFrom: source.id, status: a.status, output: a.output, verdict: a.verdict,
          sourceSessionId: a.sourceSessionId ?? (a.sessionId || undefined), outputTruncated: a.outputTruncated,
          agent: a.agent, model: a.model, sessionId: '', commandId: '', createdAt: at, finishedAt: at,
          worktreeProjectId: a.worktreeProjectId, worktreeBranch: a.worktreeBranch, worktreeBase: a.worktreeBase,
          delivery: a.delivery, deliveries: a.deliveries, deliveryError: a.deliveryError,
          inputDeliveries: a.inputDeliveries, reviewedVersionIds: a.reviewedVersionIds,
        });
      }
      return {
        id: randomUUID(), forkedFrom: id, requestId: action.requestId, status: 'running', createdAt: at, updatedAt: at,
        projectId: source.projectId, sessionId: source.sessionId, plan: source.plan, input: source.input, attempts,
        definitionId: source.definitionId, version: source.version,
        ...(source.attachments?.length ? { attachments: source.attachments } : {}),
        ...(source.context?.length ? { context: source.context } : {}),
        ...(source.references?.length ? { references: source.references } : {}),
      };
    });
  }

  act(id: string, input: WorkflowAction): WorkflowRun {
    const action = validateAction(input);
    if ((action.kind === 'retry' && action.agent?.startsWith('@')) || (action.kind === 'append' && action.steps.some(s => s.agent?.startsWith('@')))) {
      throw new AppError('INVALID_INPUT', 'Assign all roles before starting');
    }
    if (action.kind === 'fork') return this.fork(id, action);
    return this.execution.update(id, run => {
      const at = now();
      if (action.kind === 'retry') {
        if (run.status === 'cancelled') throw conflict('Fork the cancelled run to resume it');
        const step = findStep(run.plan, action.stepId);
        const previous = current(run).get(step.id);
        if (previous?.id !== action.attemptId) throw conflict('This step has changed. Refresh before retrying.');
        if (!['failed', 'completed', 'cancelled'].includes(previous.status)) throw conflict('This step cannot be retried');
        const affected = downstream(run.plan, step.id);
        if (run.attempts.some(a => !a.supersededAt && affected.has(a.stepId) && a.status === 'running')) {
          throw conflict('Stop dependent work before retrying this step');
        }
        if (run.attempts.length >= limits.attempts) throw conflict('Fork the run to continue past the attempt limit');
        if (action.agent || action.model) {
          if (!step.agent) throw new AppError('INVALID_INPUT', 'An owner decision needs the owner');
          step.agent = action.agent ?? step.agent;
          step.model = action.model;
        }
        invalidate(run, step.id, at);
        return;
      }
      if (!active(run)) throw conflict('The workflow is no longer active');
      switch (action.kind) {
        case 'pause':
          run.status = 'paused';
          break;
        case 'resume':
          if (run.status !== 'paused') throw conflict('The workflow is not paused');
          run.status = 'running';
          break;
        case 'cancel':
          run.status = 'cancelled';
          for (const a of run.attempts) {
            if (a.status !== 'running' && a.status !== 'waiting') continue;
            a.status = 'cancelled';
            a.finishedAt = at;
          }
          break;
        case 'append':
          run.plan = validatePlan({ ...run.plan, steps: [...run.plan.steps, ...action.steps] });
          break;
        case 'stop':
        case 'decide': {
          const a = current(run).get(action.stepId);
          if (!a || a.id !== action.attemptId || (a.status !== 'waiting' && a.status !== 'running')) throw conflict('This attempt is no longer active');
          if (action.kind === 'stop') {
            a.status = 'failed';
            a.error = 'Stopped by owner';
          } else {
            if (a.status !== 'waiting') throw conflict('This attempt is not waiting for a decision');
            a.status = 'completed';
            a.verdict = action.verdict;
            a.output = action.output;
            applyRepeat(run, a, at);
          }
          a.finishedAt = at;
          break;
        }
      }
    });
  }

  /** Promote owner decisions and skipped branches without allocating an Agent slot. Only newly claimed calls are returned. */
  claim(id: string): WorkflowAttempt[] {
    const claimed: WorkflowAttempt[] = [];
    this.execution.update(id, run => {
      if (run.status !== 'running') return false;
      const attempts = current(run);
      const before = run.attempts.length;
      let slots = (run.plan.parallel ?? limits.parallel) - [...attempts.values()].filter(a => a.status === 'running').length;
      let busy = run.plan.steps.some(writing) && this.rows.active(run.projectId).some(ownsWorkspace);
      // The plan editor need not present steps in topological order. Skipping a step can unblock another one immediately.
      let advanced = true;
      while (advanced && run.attempts.length < limits.attempts) {
        advanced = false;
        for (const step of run.plan.steps) {
          if (run.attempts.length >= limits.attempts) break;
          if (!ready(step, attempts)) continue;
          const source = step.when && attempts.get(step.when.stepId);
          // A condition appended after the source ran can require a verdict it never requested.
          const missingVerdict = source?.status === 'completed' && !source.verdict;
          const skip = step.when && source?.verdict !== step.when.verdict;
          const status = missingVerdict ? 'failed' : skip ? 'skipped' : step.agent ? 'running' : 'waiting';
          if (status === 'running' && (slots <= 0 || (busy && writing(step)))) continue;
          const at = now();
          const attempt: WorkflowAttempt = {
            id: randomUUID(), stepId: step.id, agent: step.agent, model: step.model, status, createdAt: at,
            sessionId: status === 'running' ? randomUUID() : '',
            commandId: status === 'running' ? `workflow-${randomUUID()}` : '',
            ...(skip ? { finishedAt: at } : {}),
            ...(missingVerdict ? { error: 'Retry the prerequisite to obtain the required verdict' } : {}),
          };
          attempts.set(step.id, attempt);
          run.attempts.push(attempt);
          advanced = true;
          if (status === 'running') {
            claimed.push(attempt);
            slots--;
            if (writing(step)) busy = true;
          }
        }
      }
      if (run.attempts.length === before) return false;
    });
    return claimed;
  }

  bind(id: string, attemptId: string, nativeRunId: string): WorkflowRun {
    return this.execution.receive(id, attemptId, a => {
      if (a.runId === nativeRunId) return false;
      if (a.runId) throw conflict('Workflow attempt already bound to another native run');
      a.runId = nativeRunId;
    });
  }

  report(id: string, attemptId: string, verdict: NonNullable<WorkflowAttempt['reportedVerdict']>, summary?: string): WorkflowRun {
    return this.execution.receive(id, attemptId, a => {
      a.reportedVerdict = verdict;
      if (summary !== undefined) a.reportedSummary = summary.slice(0, limits.answerChars);
    });
  }

  settle(id: string, attemptId: string, result: AttemptResult): WorkflowRun {
    return this.execution.receive(id, attemptId, (a, run) => {
      a.status = result.status;
      a.output = result.output?.slice(0, limits.answerChars);
      if (result.output && result.output.length > limits.answerChars) a.outputTruncated = true;
      a.error = result.error?.slice(0, limits.answerChars);
      a.tokens = result.tokens;
      a.verdict = result.verdict;
      a.delivery = result.delivery;
      a.deliveryError = result.deliveryError;
      delete a.capturingDelivery;
      delete a.deliveryCapture;
      if (result.timedOut) a.timedOut = true;
      a.finishedAt = now();
      applyRepeat(run, a, a.finishedAt);
    });
  }
}
