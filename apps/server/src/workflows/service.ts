import type { StatementSync } from 'node:sqlite';
import { z } from 'zod/v4';
import {
  WORKFLOW_BUDGET as limits, type AgentCallState, type NativeRunInput, type Project, type Run, type Session, type SessionOrigin,
  type WorkflowAction, type WorkflowAttempt, type WorkflowEvent, type WorkflowRun, type WorkflowSave,
  type WorkflowStart, type WorkflowStep,
} from '../../../../packages/contracts/src/index.js';
import type { OutlineText } from '../changes/symbols.js';
import type { ChangesPort } from '../changes/client.js';
import { AppError, parseInput } from '../errors.js';
import { settleTurnAnswer } from '../native/run-settlement.js';
import type { NativeSessionRequest } from '../native/session-input.js';
import { isPublicSession } from '../session-audience.js';
import type { Store } from '../store.js';
import { WorkflowBoard } from './collaboration.js';
import { conditionError, needsVerdict, reviewBlocker, stepPrompt, verdictOf } from './context.js';
import { WorkflowEngine } from './engine.js';
import { WorkflowDeliveries, upstreamDeliveries, type WorkflowDeliveryGit } from './deliveries.js';
import { current, dependencies, writing } from './plan.js';
import { validatePlan, validateStart } from './validation.js';

interface WorkflowDeps {
  store: Store;
  resultReady(run: Run): boolean;
  turnState(run: Run, session: Session): AgentCallState;
  target(projectId: string, step: WorkflowStep, attempt: WorkflowAttempt): Promise<NativeSessionRequest>;
  launch(input: NativeSessionRequest, prompt: string | NativeRunInput, origin: SessionOrigin, ids: { sessionId: string; commandId: string }, guard: () => void): Promise<unknown>;
  answer(sessionId: string, runId: string): Promise<string>;
  stop(sessionId: string, runId: string): void;
  worktree(projectId: string): Promise<Project | { project: Project; head: string }>;
  git?: WorkflowDeliveryGit;
  changes?: ChangesPort;
  outlineText?: OutlineText;
  workItem(id: string): { projectId?: string };
  pinned(id: string): number[];
  log(error: unknown): void;
}

const invalid = (message: string) => new AppError('INVALID_INPUT', message, 409);
const reportSchema = z.strictObject({
  verdict: z.enum(['pass', 'fail', 'unclear']),
  summary: z.string().max(limits.answerChars).optional(),
});

/** One lifecycle owner per server. Native dispatch, receipts and approvals stay with the original session. */
export class WorkflowService {
  private readonly engine: WorkflowEngine;
  readonly board: WorkflowBoard;
  readonly deliveries: WorkflowDeliveries;
  private readonly listeners = new Set<(run: WorkflowRun) => void>();
  private readonly eventListeners = new Set<(event: WorkflowEvent) => void>();
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly timeoutTimers = new Map<string, NodeJS.Timeout>();
  private readonly unsubscribe: () => void;
  private hasRunFacts: boolean | undefined;
  private tokensStmt: StatementSync | undefined;
  private scheduled = false;
  private closed = false;

  constructor(private readonly deps: WorkflowDeps) {
    this.engine = new WorkflowEngine(deps.store, deps.pinned);
    this.board = new WorkflowBoard(deps.store, event => this.emitEvent(event));
    this.deliveries = new WorkflowDeliveries(deps.store, this.engine.execution, this.engine.rows, deps.log, deps.git, deps.changes, deps.outlineText);
    this.unsubscribe = deps.store.onRunChanged(r => {
      if (r.commandId.startsWith('workflow-') && this.deps.resultReady(r)) this.schedule();
    });
  }

  forget(ids: readonly string[]): void {
    this.engine.forgetSessions([...ids]);
    this.board.forget(ids);
    this.deps.store.afterTransaction(ok => {
      if (!ok) return;
      this.deliveries.reconcileRefs();
      this.schedule();
    });
  }

  recover(): void {
    this.deliveries.reconcileRefs(true);
    this.schedule();
  }
  async close(): Promise<void> {
    this.closed = true;
    this.unsubscribe();
    for (const timer of this.timeoutTimers.values()) clearTimeout(timer);
    this.timeoutTimers.clear();
    this.listeners.clear();
    this.eventListeners.clear();
    this.board.close();
    await Promise.allSettled(this.inFlight.values());
    await this.deliveries.close();
  }
  onChange(listener: (run: WorkflowRun) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  onWorkflowEvent(listener: (event: WorkflowEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => { this.eventListeners.delete(listener); };
  }
  private emitEvent(event: WorkflowEvent): void {
    for (const listen of this.eventListeners) {
      try { listen(event); } catch (e) { this.deps.log(e); }
    }
  }
  private changed(run: WorkflowRun): void {
    this.deps.store.afterTransaction(ok => { if (ok) this.deliveries.reconcileRefs(); });
    this.board.wake(run);
    for (const listen of this.listeners) {
      try { listen(run); } catch (e) { this.deps.log(e); }
    }
    this.emitEvent({
      projectId: run.projectId,
      runId: run.id,
      ...(run.sessionId ? { sessionId: run.sessionId } : {}),
      kind: 'run',
    });
  }

  availableDefinitions(projects: string[], projectId: string) { return this.engine.availableDefinitions(projects, projectId); }
  library(projects: string[]) {
    return { ...this.engine.library(projects), drafts: this.board.allDrafts(projects) };
  }
  sessionRuns(sessionId: string) { return this.engine.sessionRuns(sessionId); }
  definitions(projectId: string) { return this.engine.definitions(projectId); }
  versions(id: string) { return this.engine.versions(id); }
  definition(id: string, version?: number) { return this.engine.definition(id, version); }
  save(input: WorkflowSave) {
    const source = input.sourceDraft;
    const saved = (!source && !input.editorSessionId)
      ? this.engine.save(input)
      : (() => {
        const { store } = this.deps;
        return store.transaction(() => {
          if (source) this.board.consumeDraft(input.projectId, source.sessionId, source.createdAt);
          const next = this.engine.save(input);
          if (!input.editorSessionId) return next;
          const editor = store.getSession(input.editorSessionId);
          const owner = editor.origin?.workflowEditorId;
          if (editor.projectId !== input.projectId || !owner || owner.startsWith('saved:')) throw invalid('This editing session no longer belongs to the draft');
          for (const session of store.listSessions()) {
            if (session.projectId !== next.projectId || session.origin?.workflowEditorId !== owner) continue;
            store.updateSession(session.id, { origin: { ...session.origin, workflowEditorId: 'saved:' + next.id } });
          }
          return next;
        });
      })();
    this.deps.store.afterTransaction(ok => {
      if (ok) this.emitEvent({ projectId: saved.projectId, kind: 'definition' });
    });
    return saved;
  }
  remove(id: string) {
    const def = this.engine.definition(id);
    this.engine.remove(id);
    this.emitEvent({ projectId: def.projectId, kind: 'definition' });
  }
  list(projectId: string) { return this.engine.list(projectId); }

  async refreshDelivery(projectId: string, runId: string, attemptId: string) {
    const { run, delivery } = await this.deliveries.refresh(projectId, runId, attemptId);
    this.changed(run);
    return { delivery };
  }

  *getWorkItemRuns(): Iterable<Pick<WorkflowRun, 'id' | 'projectId' | 'workItemId' | 'status' | 'sessionId' | 'updatedAt'> & { name: string }> {
    for (const row of this.deps.store.db.prepare(`SELECT json FROM workflow_runs WHERE json_extract(json,'$.workItemId') IS NOT NULL ORDER BY updated_at`).iterate()) {
      const { id, projectId, workItemId, sessionId, status, updatedAt, plan } = JSON.parse(row.json as string) as WorkflowRun;
      yield { id, projectId, workItemId, sessionId, status, updatedAt, name: plan.name };
    }
  }

  get(id: string): WorkflowRun {
    const run = this.engine.get(id);
    for (const a of run.attempts) {
      if (!a.sessionId || a.reusedFrom) continue;
      if (this.deps.store.isSessionDeleted(a.sessionId)) {
        delete a.output;
        delete a.reportedSummary;
        delete a.reportedVerdict;
        continue;
      }
      if (a.runId) a.tokens = this.tokens(a.runId) ?? a.tokens;
      if (a.status === 'running' && a.runId) a.inputRequired = this.deps.store.getSession(a.sessionId).state === 'waiting';
      if (a.status === 'failed' || a.status === 'cancelled') {
        const native = this.native(a);
        if (native && !this.deps.resultReady(native)) a.pendingStop = true;
      }
    }
    return run;
  }

  private tokens(runId: string): number | undefined {
    if (this.hasRunFacts === undefined) {
      this.hasRunFacts = Boolean(
        this.deps.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='run_facts'").get(),
      );
      if (this.hasRunFacts) {
        this.tokensStmt = this.deps.store.db.prepare(`SELECT coalesce(input_tokens,0)+coalesce(cache_read_tokens,0)+coalesce(cache_write_tokens,0)+coalesce(output_tokens,0) AS n
          FROM run_facts WHERE run_id=? AND coalesce(input_tokens,cache_read_tokens,cache_write_tokens,output_tokens) IS NOT NULL`);
      }
    }
    if (!this.hasRunFacts || !this.tokensStmt) return undefined;
    try {
      const row = this.tokensStmt.get(runId);
      return row ? Number(row.n) : undefined;
    } catch {
      this.hasRunFacts = false;
      this.tokensStmt = undefined;
      return undefined;
    }
  }

  start(input: WorkflowStart): WorkflowRun {
    const spec = validateStart(input);
    const { store } = this.deps;
    const project = store.getProject(spec.projectId);
    if (project.archivedAt || project.system === 'quick-chat') throw invalid('Choose an active project');
    const session = spec.sessionId ? store.getSession(spec.sessionId) : undefined;
    if (session && (session.projectId !== project.id || isPublicSession(session) || session.archivedAt || session.origin?.kind === 'call')) {
      throw invalid('Choose an active source conversation in this project');
    }
    if (spec.workItemId && (this.deps.workItem(spec.workItemId).projectId !== project.id || (session && session.workItemId !== spec.workItemId))) {
      throw invalid('The task and conversation must belong to the selected project and each other');
    }
    const run = this.engine.start(spec);
    store.afterTransaction(ok => {
      if (!ok) return;
      this.changed(run);
      this.schedule();
    });
    return run;
  }

  act(id: string, action: WorkflowAction): WorkflowRun {
    const before = this.engine.get(id);
    const run = this.engine.act(id, action);
    if (action.kind === 'stop' || action.kind === 'cancel') {
      for (const a of current(before).values()) {
        if (a.status !== 'running' || (action.kind === 'stop' && action.attemptId !== a.id)) continue;
        this.clearTimeoutTimer(a.id);
        const native = this.native(a);
        if (native && !this.deps.resultReady(native)) {
          try { this.deps.stop(a.sessionId, native.id); } catch (e) { this.deps.log(e); }
        }
      }
    }
    this.changed(run);
    this.schedule();
    return this.get(run.id);
  }

  /** A model may draft, never approve a workflow. An opted-in coordinator can add read-only checks on itself. */
  async tool(session: Session, name: string, args: Record<string, unknown>, signal?: AbortSignal) {
    if (name === 'workflow_draft') return this.board.draft(session, args);
    const id = session.origin?.groupId;
    if (!id || session.origin?.kind !== 'call') throw new AppError('AGENT_NOT_ALLOWED', 'No workflow participant', 403);
    if (name === 'workflow_message') return this.board.exchange(() => this.engine.get(id), session, args, signal);
    const run = this.engine.get(id);
    const parent = this.board.participant(run, session);
    if (name === 'changes_list' || name === 'changes_diff' || name === 'changes_compare' || name === 'changes_history' || name === 'changes_conflicts') {
      return { ...await this.deliveries.tool(run, session, name, args, latest => {
        this.board.participant(latest, this.deps.store.getSession(session.id));
      }, signal) };
    }
    if (name === 'workflow_report') {
      const { verdict, summary } = parseInput(reportSchema, args, 'INVALID_INPUT');
      const attempt = [...current(run).values()].find(a => a.sessionId === session.id && a.status === 'running');
      if (!attempt) throw new AppError('AGENT_NOT_ALLOWED', 'No active workflow attempt', 403);
      const blocked = verdict === 'pass' && reviewBlocker(run, parent, attempt);
      if (blocked) throw new AppError('INVALID_INPUT', blocked);
      const next = this.engine.report(run.id, attempt.id, verdict, summary);
      this.changed(next);
      return { recorded: true, verdict };
    }
    if (name !== 'workflow_expand' || !parent.dynamic || !Array.isArray(args.steps) || args.steps.length > limits.steps || args.steps.some(s => !s || typeof s !== 'object')) {
      throw new AppError('AGENT_NOT_ALLOWED', 'This step cannot expand the plan', 403);
    }
    const steps = args.steps.map(({ id, title, prompt }) => ({
      id, title, prompt, agent: parent.agent, model: parent.model, mode: 'consult' as const, dependsOn: [parent.id],
    }));
    // Work discovered by a coordinator belongs to that branch. Its original consumers must
    // join the new results too, otherwise a synthesis may run before its evidence exists.
    const next = this.engine.execution.update(run.id, latest => {
      const prior = latest.plan.steps.map(step => dependencies(step).includes(parent.id)
        ? { ...step, dependsOn: [...(step.dependsOn ?? []), ...steps.map(s => s.id)] }
        : step);
      if (!steps.length) throw invalid('Provide at least one follow-up');
      latest.plan = validatePlan({ ...latest.plan, steps: [...prior, ...steps] });
    });
    this.changed(next);
    this.schedule();
    return { steps: next.plan.steps.length };
  }

  private schedule(): void {
    if (this.scheduled || this.closed) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      if (this.closed) return;
      for (const run of this.engine.active()) {
        try { this.reconcile(run); } catch (error) { this.deps.log(error); }
      }
      const liveAttemptIds = new Set<string>();
      for (const run of this.engine.active()) {
        for (const a of current(run).values()) {
          if (a.status !== 'running') continue;
          if (run.status === 'paused' && !this.native(a)) continue;
          liveAttemptIds.add(a.id);
        }
      }
      for (const attemptId of [...this.timeoutTimers.keys()]) {
        if (!liveAttemptIds.has(attemptId)) this.clearTimeoutTimer(attemptId);
      }
    });
  }

  private clearTimeoutTimer(attemptId: string): void {
    const timer = this.timeoutTimers.get(attemptId);
    if (!timer) return;
    clearTimeout(timer);
    this.timeoutTimers.delete(attemptId);
  }

  private ensureTimeoutTimer(run: WorkflowRun, a: WorkflowAttempt, step: WorkflowStep): void {
    if (this.closed || this.timeoutTimers.has(a.id) || a.status !== 'running') return;
    const timeoutMs = step.timeoutMs ?? limits.stepTimeoutDefaultMs;
    const elapsed = Math.max(0, Date.now() - Date.parse(a.createdAt));
    const remaining = Math.max(0, timeoutMs - elapsed);
    const timer = setTimeout(() => {
      this.timeoutTimers.delete(a.id);
      if (this.closed) return;
      try { this.handleAttemptTimeout(run.id, a.id, timeoutMs); } catch (error) { this.deps.log(error); }
    }, remaining);
    timer.unref?.();
    this.timeoutTimers.set(a.id, timer);
  }

  private handleAttemptTimeout(runId: string, attemptId: string, timeoutMs: number): void {
    const live = this.engine.get(runId);
    const attempt = live.attempts.find(item => item.id === attemptId);
    if (!attempt || attempt.supersededAt || attempt.status !== 'running') return;
    const native = this.native(attempt);
    if (native && !this.deps.resultReady(native)) {
      try { this.deps.stop(attempt.sessionId, native.id); } catch (error) { this.deps.log(error); }
    }
    const seconds = Math.round(timeoutMs / 1000);
    const message = `Step timed out after ${seconds}s`;
    const settled = this.engine.settle(runId, attemptId, {
      status: 'failed',
      error: message,
      timedOut: true,
      tokens: native ? this.tokens(native.id) : attempt.tokens,
    });
    this.changed(settled);
    this.schedule();
  }

  private native(a: WorkflowAttempt): Run | undefined {
    return this.deps.store.findRunByCommand(a.sessionId, a.commandId);
  }

  private reconcile(snapshot: WorkflowRun): void {
    const { id } = snapshot;
    this.engine.claim(id);
    const run = this.engine.get(id);
    if (snapshot.attempts.length !== run.attempts.length || snapshot.status !== run.status) this.changed(run);
    for (const a of current(run).values()) {
      if (a.status !== 'running') {
        this.clearTimeoutTimer(a.id);
        continue;
      }
      const native = this.native(a);
      if (run.status === 'paused' && !native) {
        this.clearTimeoutTimer(a.id);
        continue;
      }
      const step = run.plan.steps.find(s => s.id === a.stepId);
      if (step && !a.capturingDelivery) this.ensureTimeoutTimer(run, a, step);
      if (this.inFlight.has(a.id)) continue;
      if (a.runId && native && !this.deps.resultReady(native)) continue;
      const job = this.drive(run, a, native).catch(error => {
        if (this.closed) return;
        const live = this.engine.get(id);
        if (live.status === 'paused' && !this.native(a)) return;
        const existing = this.native(a);
        if (existing && !this.deps.resultReady(existing)) return;
        this.clearTimeoutTimer(a.id);
        this.changed(this.engine.settle(id, a.id, {
          status: 'failed', error: error instanceof Error ? error.message : String(error),
        }));
      }).catch(error => this.deps.log(error)).finally(() => {
        this.inFlight.delete(a.id);
        this.schedule();
      });
      this.inFlight.set(a.id, job);
    }
  }

  private launchInput(run: WorkflowRun, step: WorkflowStep, prompt: string): string | NativeRunInput {
    const isEntry = dependencies(step).length === 0;
    const hasExtras = isEntry && Boolean(run.attachments?.length || run.context?.length || run.references?.length);
    if (!hasExtras) return prompt;
    return {
      text: prompt,
      attachmentIds: run.attachments?.map(item => item.id) ?? [],
      context: run.context ?? [],
      ...(run.references?.length ? { references: run.references } : {}),
    };
  }

  private async drive(run: WorkflowRun, a: WorkflowAttempt, native?: Run): Promise<void> {
    const { store } = this.deps;
    const step = run.plan.steps.find(s => s.id === a.stepId)!;
    const guard = () => {
      if (this.closed) throw invalid('The service is closing');
      const latest = this.engine.get(run.id);
      const attempts = current(latest);
      const active = attempts.get(step.id);
      if (latest.status !== 'running' || active?.id !== a.id || active.status !== 'running') throw invalid('This attempt is no longer active');
      const blocked = step.when && conditionError(latest, attempts.get(step.when.stepId));
      if (blocked) throw invalid(blocked);
      if (writing(step) && store.listActiveRuns().some(r => r.sessionId !== a.sessionId && r.commandId.startsWith('workflow-')
        && store.getSession(r.sessionId).projectId === run.projectId && !this.isCurrentConsult(r))) {
        throw invalid('A previous workflow writer is still active in this project');
      }
    };
    if (!native) {
      if (a.runId || store.isSessionDeleted(a.sessionId)) throw invalid('The original workflow conversation is no longer available');
      guard();
      const body = await this.deps.target(run.projectId, step, a);
      const topic = run.input.trim().split('\n', 1)[0]?.trim() || run.plan.name;
      body.title = topic === step.title ? step.title : step.title + ' · ' + topic;
      guard();
      if (step.worktree) {
        if (a.preparingWorktree) throw invalid('Worktree creation was interrupted. Check the project before retrying.');
        if (!a.worktreeProjectId) {
          this.engine.execution.receive(run.id, a.id, attempt => { attempt.preparingWorktree = true; });
          const created = await this.deps.worktree(run.projectId);
          const { project, head } = 'project' in created ? created : { project: created, head: undefined };
          if (this.closed) return;
          const worktreeBranch = project.worktree?.branch;
          this.engine.execution.update(run.id, r => {
            const attempt = r.attempts.find(item => item.id === a.id)!;
            attempt.worktreeProjectId = project.id;
            if (worktreeBranch) attempt.worktreeBranch = worktreeBranch;
            if (head) attempt.worktreeBase = head;
            delete attempt.preparingWorktree;
          });
          a.worktreeProjectId = project.id;
          if (worktreeBranch) a.worktreeBranch = worktreeBranch;
          if (head) a.worktreeBase = head;
        }
        body.projectId = a.worktreeProjectId;
      }
      guard();
      const prepared = this.engine.execution.receive(run.id, a.id, (attempt, row) => {
        if (attempt.inputDeliveries) return false;
        attempt.inputDeliveries = upstreamDeliveries(row, step);
      });
      const inputs = prepared.attempts.find(item => item.id === a.id)?.inputDeliveries;
      await this.deps.launch(body, this.launchInput(prepared, step, stepPrompt(prepared, step, inputs)), {
        kind: 'call', sessionId: run.sessionId, groupId: run.id, workflowProjectId: run.projectId,
      }, { sessionId: a.sessionId, commandId: a.commandId }, guard);
      if (this.closed) return;
      native = this.native(a);
      if (!native) throw invalid('No native turn was accepted');
    }
    if (native.sessionId !== a.sessionId || (a.runId && a.runId !== native.id)) throw invalid('Workflow turn identity mismatch');
    if (!a.runId) this.engine.bind(run.id, a.id, native.id);
    if (!this.deps.resultReady(native)) return;
    const session = store.getSession(a.sessionId);
    const status = this.deps.turnState(native, session);
    if (status === 'working' || status === 'input-required') return;
    const read = () => this.deps.answer(session.id, native.id);
    const rawOutput = status === 'completed'
      ? await settleTurnAnswer(read, { settleMs: limits.answerSettleMs, intervalMs: limits.answerSettleIntervalMs })
      : await read();
    if (this.closed) return;
    const latest = this.native(a);
    if (!latest || !this.deps.resultReady(latest) || this.deps.turnState(latest, session) !== status) return;
    const latestRun = this.engine.get(run.id);
    const latestAttempt = latestRun.attempts.find(item => item.id === a.id);
    if (!latestAttempt || latestAttempt.status !== 'running') return;
    const output = rawOutput.trim() ? rawOutput : (latestAttempt.reportedSummary ?? rawOutput);
    const verdict = latestAttempt.reportedVerdict ?? verdictOf(rawOutput);
    const reviewError = status === 'completed' && verdict === 'pass' ? reviewBlocker(latestRun, step, latestAttempt) : undefined;
    const missing = status === 'completed' && (!output.trim() || (needsVerdict(latestRun, step) && !verdict));
    this.clearTimeoutTimer(a.id);
    let delivery: WorkflowAttempt['delivery'];
    let deliveryError: string | undefined;
    if (latestAttempt.worktreeProjectId && status !== 'cancelled') {
      const capturing = this.engine.execution.receive(run.id, a.id, attempt => {
        if (attempt.capturingDelivery) return false;
        attempt.capturingDelivery = true;
      });
      this.changed(capturing);
      try { delivery = await this.deliveries.capture(capturing, a.id, true); }
      catch (error) { deliveryError = (error instanceof Error ? error.message : String(error)).slice(0, limits.historyPreviewChars); }
      if (this.closed) return;
    }
    const settled = this.engine.settle(run.id, a.id, {
      status: missing || reviewError ? 'failed' : status, output, tokens: this.tokens(native.id), verdict: reviewError ? undefined : verdict,
      error: reviewError ?? (missing ? 'Missing required workflow answer or verdict' : native.error),
      delivery, deliveryError,
    });
    this.changed(settled);
    if (delivery && latestAttempt.worktreeProjectId) await this.deliveries.publishRef(latestAttempt.worktreeProjectId, delivery);
  }

  private isCurrentConsult(native: Run): boolean {
    const session = this.deps.store.getSession(native.sessionId);
    if (session.origin?.kind !== 'call' || !session.origin.groupId) return false;
    const run = this.engine.get(session.origin.groupId);
    const attempt = run.attempts.find(a => a.commandId === native.commandId);
    return run.plan.steps.some(step => step.id === attempt?.stepId && step.mode !== 'work');
  }
}
