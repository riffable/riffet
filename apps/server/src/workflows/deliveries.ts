import {
  CHANGES_BUDGET as budget, WORKFLOW_BUDGET, type GitDeliveryMerge, type GitDeliveryPreview, type GitDeliveryPreviewFileRequest, type MergeResult,
  type Project, type Session, type WorkflowAttempt, type WorkflowDelivery, type WorkflowDeliveryCapture, type WorkflowDeliveryDiff,
  type WorkflowDeliveryIdentity, type WorkflowDeliveryList,
  type WorkflowRun, type WorkflowStep,
} from '../../../../packages/contracts/src/index.js';
import { changedSymbols, type OutlineText } from '../changes/symbols.js';
import { hasChangeEvidence, type ChangesDiff, type ChangesPort, type ChangesRevision } from '../changes/client.js';
import { AppError } from '../errors.js';
import { isPublicSession } from '../session-audience.js';
import type { Store } from '../store.js';
import type { DurableExecution } from '../store/durable-execution.js';
import { lifecycleOf } from '../store/run-lifecycle.js';
import { fingerprint } from '../store/shared.js';
import { collectEvidence } from '../timeline/evidence.js';
import { current, dependencies } from './plan.js';
import { pendingDeliveryRef, workflowDeliveryRefs, type WorkflowDeliveryRef, type WorkflowStore } from './store.js';

interface ReadOptions { includeCommands?: boolean; baseVersionId?: string; path?: string; offset?: number; limit?: number }
type ReadResult<T> = T extends { path: string } ? WorkflowDeliveryDiff : WorkflowDeliveryList;
type DeliveryTool = 'changes_list' | 'changes_diff' | 'changes_compare' | 'changes_history' | 'changes_conflicts';
type DeliveryGrant = NonNullable<WorkflowAttempt['inputDeliveries']>[number];
type Hunk = NonNullable<ChangesDiff['hunks']>[number];
const notFound = () => new AppError('NOT_FOUND', 'Workflow delivery not found', 404);
const unavailable = () => new AppError('CHANGES_UNAVAILABLE', 'The file version service is unavailable', 503);
const deliveryConflict = (message: string) => new AppError('DELIVERY_STALE', message, 409);

function pageOf(args: Record<string, unknown>): { offset: number; limit: number } {
  const offset = args.offset ?? 0;
  const limit = args.limit ?? budget.pageSize;
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0
    || typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > budget.maxPageSize) {
    throw new AppError('INVALID_INPUT', 'Invalid delivery page');
  }
  return { offset, limit };
}

function toolPath(value: unknown, required: boolean): string | undefined {
  if (!required && value === undefined) return undefined;
  if (typeof value !== 'string' || !value.length || value.length > 8192) throw new AppError('INVALID_INPUT', 'Choose a version file path');
  return value;
}

function hunksOverlap(left: Hunk, right: Hunk): boolean {
  if (left.beforeStart === left.beforeEnd && right.beforeStart === right.beforeEnd) return left.beforeStart === right.beforeStart;
  return left.beforeStart < right.beforeEnd && right.beforeStart < left.beforeEnd;
}

function overlappingRanges(left: Hunk[], right: Hunk[]) {
  const leftRanges = new Set<Hunk>();
  const rightRanges = new Set<Hunk>();
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    const a = left[i]!;
    const b = right[j]!;
    if (hunksOverlap(a, b)) {
      leftRanges.add(a);
      rightRanges.add(b);
      if (leftRanges.size >= budget.maxPageSize || rightRanges.size >= budget.maxPageSize) {
        return { status: 'overlap', leftRanges: [...leftRanges], rightRanges: [...rightRanges], complete: false };
      }
    }
    if (a.beforeEnd <= b.beforeEnd) i++;
    if (b.beforeEnd <= a.beforeEnd) j++;
  }
  return { status: leftRanges.size ? 'overlap' : 'no_overlap', leftRanges: [...leftRanges], rightRanges: [...rightRanges], complete: true };
}

type MergeOptions = { strategy?: MergeResult['strategy']; commitPending?: string; message?: string; removeWorktree?: boolean };
export interface WorkflowDeliveryGit {
  captureWorkflowDelivery<T>(origin: Project, worktree: Project, base: string, publish: (
    capture: WorkflowDeliveryCapture, matches: (previous: WorkflowDeliveryIdentity) => boolean,
  ) => Promise<T>): Promise<T>;
  previewWorkflowDelivery(origin: Project, worktree: Project, version: WorkflowDelivery, strategy: MergeResult['strategy'], commitPending: boolean, file?: GitDeliveryPreviewFileRequest): Promise<GitDeliveryPreview>;
  mergeWorkflowDelivery(
    origin: Project, worktree: Project, version: WorkflowDelivery, preview: GitDeliveryPreview, requestId: string, options: MergeOptions, guard: () => void,
  ): Promise<MergeResult>;
}

export function upstreamDeliveries(run: WorkflowRun, step: WorkflowStep): NonNullable<WorkflowAttempt['inputDeliveries']> {
  if (step.mode === 'work') return [];
  const attempts = current(run);
  return dependencies(step).flatMap(id => {
    const source = attempts.get(id);
    const sessionId = source?.sourceSessionId ?? source?.sessionId;
    return source?.delivery && source.worktreeProjectId && sessionId
      ? [{ attemptId: source.id, workspaceId: source.worktreeProjectId, sessionId, delivery: source.delivery }]
      : [];
  });
}

export class WorkflowDeliveries {
  private reconcileJob?: Promise<void>;
  private closed = false;

  constructor(
    private readonly store: Store,
    private readonly execution: DurableExecution<WorkflowRun>,
    private readonly rows: WorkflowStore,
    private readonly log: (error: unknown) => void,
    private readonly git?: WorkflowDeliveryGit,
    private readonly changes?: ChangesPort,
    private readonly outlineText?: OutlineText,
  ) {}

  private refId(ref: WorkflowDeliveryRef): string { return 'workflow:' + ref.versionId; }

  async publishRef(workspaceId: string, delivery: WorkflowDelivery): Promise<void> {
    const ref = { workspaceId, versionId: delivery.versionId, requestId: delivery.captureRequestId };
    if (!this.rows.hasDeliveryReference(ref.versionId)) {
      this.rows.queueDeliveryRelease(ref);
      this.reconcileRefs();
      return;
    }
    try { await this.changes?.retain?.(ref.workspaceId, ref.versionId, this.refId(ref), ref.requestId); }
    catch (error) { this.log(error); }
  }

  reconcileRefs(recover = false): void {
    if (this.reconcileJob || this.closed || !this.changes?.release) return;
    const release = this.changes.release.bind(this.changes);
    this.reconcileJob = Promise.resolve().then(async () => {
      if (recover) {
        const seen = new Set<string>();
        for (const run of this.rows.withDeliveries()) {
          if (this.closed) return;
          for (const ref of workflowDeliveryRefs(run)) {
            if (seen.has(ref.versionId)) continue;
            seen.add(ref.versionId);
            if (!this.rows.hasDeliveryReference(ref.versionId)) continue;
            try { await this.changes?.retain?.(ref.workspaceId, ref.versionId, this.refId(ref), ref.requestId); }
            catch (error) { this.log(error); }
          }
        }
      }
      while (!this.closed) {
        const refs = this.rows.deliveryReleasePage();
        if (!refs.length) break;
        for (const ref of refs) {
          const pending = ref.versionId.startsWith(pendingDeliveryRef);
          const versionId = pending && ref.requestId
            ? (await this.changes?.lookupRequest?.(ref.workspaceId, ref.requestId))?.id
            : ref.versionId;
          if (versionId && !this.rows.hasDeliveryReference(versionId)) {
            try { await release(ref.workspaceId, versionId, this.refId({ ...ref, versionId }), ref.requestId ?? undefined); }
            catch (error) { if (!(error instanceof AppError) || !['NOT_FOUND', 'REVISION_NOT_FOUND'].includes(error.code)) throw error; }
          }
          this.rows.finishDeliveryRelease(ref);
        }
      }
    }).catch(error => this.log(error)).finally(() => { this.reconcileJob = undefined; });
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.reconcileJob;
  }

  private run(projectId: string, runId: string): WorkflowRun {
    const run = this.execution.get(runId);
    if (run.projectId !== projectId) throw notFound();
    return run;
  }

  private originSession(sessionId: string, worktreeProjectId: string): void {
    const session = this.store.findSession(sessionId);
    if (!session || this.store.isSessionDeleted(sessionId) || session.projectId !== worktreeProjectId || isPublicSession(session)) throw notFound();
  }

  private source(run: WorkflowRun, attemptId: string) {
    const attempt = run.attempts.find(a => a.id === attemptId);
    if (!attempt?.worktreeProjectId) throw notFound();
    this.originSession(attempt.sourceSessionId ?? attempt.sessionId, attempt.worktreeProjectId);
    const worktree = this.store.findProject(attempt.worktreeProjectId);
    if (worktree?.worktree?.originProjectId !== run.projectId) throw notFound();
    return { attempt, worktree };
  }

  private versions(attempt: WorkflowAttempt): WorkflowDelivery[] {
    return [...(attempt.delivery ? [attempt.delivery] : []), ...(attempt.deliveries ?? [])];
  }

  private recoveredVersion(metadata: Omit<WorkflowDelivery, 'versionId'>, captured: ChangesRevision): WorkflowDelivery {
    return { ...metadata, versionId: captured.id, createdAt: captured.createdAt ?? metadata.createdAt, complete: metadata.complete && captured.complete };
  }

  private active(run: WorkflowRun, a: WorkflowAttempt, statuses: WorkflowAttempt['status'][]): void {
    if (a.reusedFrom || current(run).get(a.stepId)?.id !== a.id || !statuses.includes(a.status) || run.status === 'cancelled') {
      throw deliveryConflict('This workflow attempt is no longer current');
    }
  }

  async capture(run: WorkflowRun, attemptId: string, automatic: boolean): Promise<WorkflowDelivery> {
    if (!this.git || !this.changes) throw unavailable();
    const { attempt, worktree } = this.source(run, attemptId);
    if (!attempt.worktreeBase || !attempt.worktreeBranch) throw new AppError('DELIVERY_NO_BASE', 'The worktree starting commit is unavailable', 409);
    const statuses: WorkflowAttempt['status'][] = automatic ? ['running'] : ['completed', 'failed'];
    this.active(run, attempt, statuses);
    const changes = this.changes;
    const git = this.git;
    const prepared = automatic ? attempt.deliveryCapture : undefined;
    if (prepared?.captureRequestId) {
      const existing = await changes.lookupRequest?.(worktree.id, prepared.captureRequestId);
      if (existing) return this.recoveredVersion(prepared, existing);
    }
    if (worktree.archivedAt) throw notFound();
    return await git.captureWorkflowDelivery(this.store.getProject(run.projectId), worktree, attempt.worktreeBase, async (capture, matches) => {
      if (capture.identity.branch !== attempt.worktreeBranch) throw deliveryConflict('The worktree is no longer on its original branch');
      const currentSource = this.source(this.run(run.projectId, run.id), attemptId);
      const liveRun = this.run(run.projectId, run.id);
      this.active(liveRun, currentSource.attempt, statuses);
      const prior = currentSource.attempt.delivery;
      if (prior && matches(prior) && prior.complete === capture.complete) return prior;
      const captureId = fingerprint(capture.identity);
      const requestId = [run.id, attemptId, automatic ? 'first' : (prior?.versionId ?? 'manual'), captureId].join(':');
      const metadata = {
        ...capture.identity, automatic, captureRequestId: requestId, createdAt: prepared?.createdAt ?? new Date().toISOString(),
        files: capture.count, complete: capture.complete,
      };
      if (automatic) this.execution.receive(run.id, attemptId, a => {
        if (a.deliveryCapture && a.deliveryCapture.captureRequestId !== requestId) {
          throw deliveryConflict('The worktree changed after the original capture was interrupted. Create a new delivery to review its current files.');
        }
        a.deliveryCapture = metadata;
      });
      const captured = await changes.freeze({
        workspaceId: worktree.id, requestId,
        meta: {
          ...capture.identity, projectId: run.projectId, worktreeProjectId: worktree.id, runId: run.id, attemptId,
          sessionId: attempt.sessionId, turnId: attempt.runId, complete: capture.complete, files: capture.count,
        },
        files: capture.files,
      });
      return this.recoveredVersion(metadata, captured);
    });
  }

  async refresh(projectId: string, runId: string, attemptId: string): Promise<{ run: WorkflowRun; delivery: WorkflowDelivery }> {
    const before = this.run(projectId, runId);
    const old = this.source(before, attemptId).attempt.delivery?.versionId;
    const delivery = await this.capture(before, attemptId, false);
    try {
      const run = this.execution.update(runId, row => {
        const { attempt } = this.source(row, attemptId);
        this.active(row, attempt, ['completed', 'failed']);
        if (attempt.delivery?.versionId === delivery.versionId) return false;
        if (attempt.delivery?.versionId !== old) throw deliveryConflict('Another delivery was generated');
        if (attempt.delivery) {
          const reviewed = new Set(row.attempts.flatMap(a => a.inputDeliveries?.map(item => item.delivery.versionId) ?? []));
          attempt.deliveries = [attempt.delivery, ...(attempt.deliveries ?? [])].filter((item, index) => index < WORKFLOW_BUDGET.keptVersions - 1 || reviewed.has(item.versionId));
        }
        attempt.delivery = delivery;
        delete attempt.deliveryError;
      });
      return { run, delivery };
    } finally {
      const workspaceId = before.attempts.find(a => a.id === attemptId)?.worktreeProjectId;
      if (workspaceId) await this.publishRef(workspaceId, delivery);
    }
  }

  private async read<T extends ReadOptions>(workspaceId: string, delivery: WorkflowDelivery, options: T, baseWorkspaceId?: string): Promise<ReadResult<T>> {
    if (!this.changes) throw unavailable();
    const { baseVersionId, path, offset, limit } = options;
    const result = await this.changes.diff(workspaceId, delivery.versionId, {
      ...(baseVersionId ? { baseId: baseVersionId } : {}),
      ...(baseWorkspaceId ? { baseWorkspaceId } : {}),
      ...(path ? { path } : { offset: offset ?? 0, limit: limit ?? budget.pageSize }),
    });
    if (path) {
      if (result.path !== path || result.before === undefined || result.after === undefined) throw notFound();
      const symbols = await changedSymbols(result, this.outlineText);
      return { path, before: result.before, after: result.after, binary: Boolean(result.binary), complete: result.complete, ...(symbols ? { symbols } : {}) } as ReadResult<T>;
    }
    return { delivery, complete: result.complete, files: result.files ?? [], total: result.total ?? 0 } as ReadResult<T>;
  }

  async diff<T extends ReadOptions>(projectId: string, runId: string, attemptId: string, versionId: string, options: T): Promise<ReadResult<T>> {
    const run = this.run(projectId, runId);
    const { attempt, worktree } = this.source(run, attemptId);
    const delivery = this.versions(attempt).find(item => item.versionId === versionId);
    if (!delivery) throw notFound();
    let baseWorkspaceId: string | undefined;
    let baseAttemptId: string | undefined;
    if (options.baseVersionId && !this.versions(attempt).some(item => item.versionId === options.baseVersionId)) {
      const previous = run.attempts.find(a => a.stepId === attempt.stepId && this.versions(a).some(item => item.versionId === options.baseVersionId));
      if (!previous) throw notFound();
      const base = this.versions(previous).find(item => item.versionId === options.baseVersionId)!;
      if (base.base !== delivery.base) throw new AppError('DELIVERY_BASE_CHANGED', 'The worktree starting commits differ. View each delivery against its own starting commit.', 409);
      baseWorkspaceId = this.source(run, previous.id).worktree.id;
      baseAttemptId = previous.id;
    }
    const result = await this.read(worktree.id, delivery, options, baseWorkspaceId);
    const latest = this.run(projectId, runId);
    const active = this.source(latest, attemptId);
    if (active.worktree.id !== worktree.id || !this.versions(active.attempt).some(item => item.versionId === versionId)) throw notFound();
    if (options.baseVersionId) {
      const previous = baseAttemptId ? this.source(latest, baseAttemptId) : active;
      if (previous.worktree.id !== (baseWorkspaceId ?? worktree.id)
          || !this.versions(previous.attempt).some(item => item.versionId === options.baseVersionId)) throw notFound();
    }
    // Manual saves can contain later edits. Only the automatic snapshot belongs to this turn.
    const { runId: producer, sessionId, createdAt } = active.attempt;
    if (options.includeCommands && !options.offset && 'files' in result && delivery.automatic && producer && sessionId) {
      const native = this.store.findRunByCommand(sessionId, active.attempt.commandId);
      const life = native?.id === producer ? lifecycleOf(native) : undefined;
      const inputId = life?.role === 'message' && life.ingress.kind === 'delivered' ? life.ingress.receipt.nativeMessageId : undefined;
      const { commands } = collectEvidence(this.store.journal, [{ id: sessionId, projectId: worktree.id, runId: producer, inputId }], createdAt);
      if (commands.length) result.commands = commands;
    }
    return result;
  }

  private async fileEvidence(grant: DeliveryGrant, path: string): Promise<ChangesDiff | 'unchanged' | 'unknown'> {
    if (!this.changes) throw unavailable();
    try { return await this.changes.diff(grant.workspaceId, grant.delivery.versionId, { path }); }
    catch (error) {
      if (error instanceof AppError && error.code === 'NOT_FOUND') return grant.delivery.complete ? 'unchanged' : 'unknown';
      if (error instanceof AppError && error.code === 'CONTENT_UNAVAILABLE') return 'unknown';
      throw error;
    }
  }

  private async conflicts(left: DeliveryGrant, right: DeliveryGrant, path: string) {
    if (left.delivery.base !== right.delivery.base) return { path, status: 'unknown', reason: 'different_starting_commits' };
    const [a, b] = await Promise.all([this.fileEvidence(left, path), this.fileEvidence(right, path)]);
    if (a === 'unknown' || b === 'unknown') return { path, status: 'unknown', reason: 'missing_content' };
    if (a === 'unchanged' || b === 'unchanged') return { path, status: 'no_overlap' };
    if (a.beforeRef?.hash !== b.beforeRef?.hash || a.beforeRef?.mode !== b.beforeRef?.mode || a.before !== b.before) {
      return { path, status: 'unknown', reason: 'different_file_baselines' };
    }
    if (a.afterRef?.hash === b.afterRef?.hash && a.afterRef?.mode === b.afterRef?.mode && a.after === b.after) return { path, status: 'same_change' };
    if (!a.beforeRef || !b.beforeRef) {
      return a.before === null && b.before === null
        ? { path, status: 'overlap', reason: 'both_created' }
        : { path, status: 'unknown', reason: 'missing_file_identity' };
    }
    if (!a.afterRef || !b.afterRef) return { path, status: 'overlap', reason: 'delete_and_edit' };
    if (a.beforeRef.mode !== a.afterRef.mode || b.beforeRef.mode !== b.afterRef.mode || a.binary || b.binary || !a.hunks || !b.hunks) {
      return { path, status: 'unknown', reason: 'missing_comparable_text_ranges' };
    }
    return { path, ...overlappingRanges(a.hunks, b.hunks) };
  }

  async tool(run: WorkflowRun, session: Session, name: DeliveryTool, args: Record<string, unknown>, checkParticipant: (currentRun: WorkflowRun) => void, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const attempt = [...current(run).values()].find(a => a.sessionId === session.id && a.status === 'running');
    const grants = attempt?.inputDeliveries ?? [];
    if (!attempt) throw new AppError('AGENT_NOT_ALLOWED', 'There is no active workflow attempt', 403);
    const get = (versionId: unknown): DeliveryGrant => {
      const source = grants.find(item => item.delivery.versionId === versionId);
      if (!source) throw new AppError('AGENT_NOT_ALLOWED', 'This version was not given to the current workflow attempt', 403);
      this.originSession(source.sessionId, source.workspaceId);
      return source;
    };
    const verify = (sources: DeliveryGrant[], record: boolean) => {
      signal?.throwIfAborted();
      const latest = this.execution.get(run.id);
      checkParticipant(latest);
      const live = current(latest).get(attempt.stepId);
      if (!live || live.id !== attempt.id || live.sessionId !== session.id || live.commandId !== attempt.commandId) throw notFound();
      this.active(latest, live, ['running']);
      const ids = sources.map(source => {
        if (!live.inputDeliveries?.some(grant => grant.delivery.versionId === source.delivery.versionId
            && grant.workspaceId === source.workspaceId && grant.sessionId === source.sessionId
            && grant.attemptId === source.attemptId)) throw notFound();
        this.originSession(source.sessionId, source.workspaceId);
        return source.delivery.versionId;
      });
      if (!record) return;
      this.execution.receive(run.id, attempt.id, a => {
        const before = a.reviewedVersionIds ?? [];
        const next = [...new Set([...before, ...ids])];
        if (next.length === before.length) return false;
        a.reviewedVersionIds = next;
      });
    };
    if (name === 'changes_history') {
      const path = toolPath(args.path, false);
      const { offset, limit } = pageOf(args);
      const versions = [];
      for (const source of grants) {
        get(source.delivery.versionId);
        const evidence = path ? await this.fileEvidence(source, path) : undefined;
        if (evidence === 'unchanged') continue;
        versions.push({ delivery: source.delivery, attemptId: source.attemptId, ...(path ? { known: evidence !== 'unknown' } : {}) });
      }
      verify(grants, false);
      return { versions: versions.slice(offset, offset + limit), total: versions.length };
    }
    if (name === 'changes_conflicts') {
      const sources = [get(args.leftId), get(args.rightId)] as const;
      const conflict = await this.conflicts(...sources, toolPath(args.path, true)!);
      verify([...sources], false);
      return conflict;
    }
    const source = get(args.versionId);
    const base = name === 'changes_compare' ? get(args.baseVersionId) : undefined;
    if (base && source.delivery.base !== base.delivery.base) {
      return { complete: false, reason: 'different_starting_commits', base: base.delivery.base, current: source.delivery.base };
    }
    const path = name === 'changes_list' ? undefined : toolPath(args.path, name === 'changes_diff');
    const compare = base ? { baseVersionId: base.delivery.versionId } : {};
    const result = path
      ? await this.read(source.workspaceId, source.delivery, { ...compare, path }, base?.workspaceId)
      : await this.read(source.workspaceId, source.delivery, { ...compare, ...pageOf(args) }, base?.workspaceId);
    verify(base ? [source, base] : [source], hasChangeEvidence(result, !base && source.delivery.files === 0));
    return result;
  }

  async preview(projectId: string, runId: string, attemptId: string, versionId: string, strategy: MergeResult['strategy'], commitPending: boolean, file?: GitDeliveryPreviewFileRequest) {
    if (!this.git) throw unavailable();
    const { origin, worktree, version } = this.currentMergeSource(projectId, runId, attemptId, versionId);
    const preview = await this.git.previewWorkflowDelivery(origin, worktree, version, strategy, commitPending, file);
    this.currentMergeSource(projectId, runId, attemptId, versionId);
    return preview;
  }

  private mergeSource(projectId: string, runId: string, attemptId: string, versionId: string) {
    const run = this.run(projectId, runId);
    const { attempt, worktree } = this.source(run, attemptId);
    const version = this.versions(attempt).find(item => item.versionId === versionId);
    if (!version) throw notFound();
    const origin = this.store.getProject(projectId);
    if (origin.archivedAt) throw notFound();
    return { run, attempt, worktree, origin, version };
  }

  private currentMergeSource(projectId: string, runId: string, attemptId: string, versionId: string) {
    const source = this.mergeSource(projectId, runId, attemptId, versionId);
    this.active(source.run, source.attempt, ['completed']);
    if (source.worktree.archivedAt || source.attempt.delivery?.versionId !== versionId) throw deliveryConflict('This is no longer the current delivery');
    return source;
  }

  async merge(worktreeProjectId: string, input: GitDeliveryMerge, options: MergeOptions): Promise<MergeResult> {
    if (!this.git) throw unavailable();
    const { targetProjectId, versionId } = input.preview;
    const { origin, worktree, version } = this.mergeSource(targetProjectId, input.runId, input.attemptId, versionId);
    if (worktree.id !== worktreeProjectId) throw notFound();
    const guard = () => { this.currentMergeSource(targetProjectId, input.runId, input.attemptId, versionId); };
    return await this.git.mergeWorkflowDelivery(origin, worktree, version, input.preview, input.requestId, options, guard);
  }
}
