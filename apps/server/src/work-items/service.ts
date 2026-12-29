import { randomUUID } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import {
  CHANGES_BUDGET, WORK_ITEM_LIMITS, WORK_ITEM_STATUSES,
  type NativeBackendId, type Session, type WorkItem, type WorkItemAssignee, type WorkItemCreate, type WorkItemEvent, type WorkItemPatch, type WorkItemQuestion,
  type WorkItemStatus, type WorkItemSubmission, type WorkItemVerification, type WorkItemVersionRef, type WorkItemWatch, type WorkflowRun,
} from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import { hasChangeEvidence, type ChangesPort } from '../changes/client.js';
import { normalizeAppLocale, requestLocale, resolvePromptLanguage } from '../locale.js';
import { taskPart, type BriefLanguage } from '../prompts/index.js';
import { isPublicSession } from '../session-audience.js';
import type { Store } from '../store.js';
import { AttentionLog } from './attention.js';
import { collectEvidence } from '../timeline/evidence.js';
import { freezeEvidence, workItemVersionWorkspace } from './evidence.js';
import { WorkItemStore } from './store.js';

type LinkedWorkflow = Pick<WorkflowRun, 'id' | 'projectId' | 'workItemId' | 'sessionId' | 'status' | 'updatedAt'> & { name?: string; plan?: WorkflowRun['plan'] };
type SubmissionEvent = Extract<WorkItemEvent, { kind: 'submit' }>;
type VersionRelease = { workItemId: string; submissionId: string; version: Pick<WorkItemVersionRef, 'projectId' | 'requestId'> & { id?: string } };
const VERSION_RELEASE_PREFIX = 'work-item-version-release:';
const versionReleaseKey = (version: VersionRelease['version']): string => `${VERSION_RELEASE_PREFIX}${version.projectId}:${version.requestId}`;
const sameSubmission = (current: WorkItemSubmission | undefined, expected: WorkItemSubmission): boolean =>
  expected.id ? current?.id === expected.id : current?.at === expected.at && current.sessionId === expected.sessionId;

const invalid = (message: string) => new AppError('INVALID_WORK_ITEM', message);
const notFound = () => new AppError('WORK_ITEM_NOT_FOUND', 'This task does not exist', 404);
const now = () => new Date().toISOString();
/** Pushes in a row supervision may make before the task goes to the owner (docs/TASK-BOARD.md §3). */
const SUPERVISION_PUSHES = 2;
/** Turns the server sends on someone's behalf: wake-ups, follow-ups, supervision, background runs, peer messages and workflow steps. */
export const isSystemCommand = (commandId: string) => /^(?:wakeup-|follow-up-|supervise-|assistant-run-|peer-|workflow-)/.test(commandId);

function title(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw invalid('title must not be empty');
  const text = value.trim();
  if (text.length > WORK_ITEM_LIMITS.title) throw invalid(`title must be at most ${WORK_ITEM_LIMITS.title} characters`);
  return text;
}
function description(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || value.length > WORK_ITEM_LIMITS.description) throw invalid(`description must be at most ${WORK_ITEM_LIMITS.description} characters`);
  return value;
}
function labels(value: unknown): string[] {
  if (!Array.isArray(value)) throw invalid('labels must be a list');
  const result: string[] = [];
  for (const label of value) {
    if (typeof label !== 'string' || !label.trim() || label.trim().length > WORK_ITEM_LIMITS.label) throw invalid(`each label must be 1 to ${WORK_ITEM_LIMITS.label} characters`);
    if (!result.includes(label.trim())) result.push(label.trim());
  }
  if (result.length > WORK_ITEM_LIMITS.labels) throw invalid(`at most ${WORK_ITEM_LIMITS.labels} labels`);
  return result;
}
function lines(value: unknown, name: string, count: number, chars: number): string[] {
  if (!Array.isArray(value)) throw invalid(`${name} must be a list`);
  const result = value.map(line => {
    if (typeof line !== 'string' || !line.trim() || line.trim().length > chars) throw invalid(`each of ${name} must be 1 to ${chars} characters`);
    return line.trim();
  });
  if (result.length > count) throw invalid(`at most ${count} ${name}`);
  return result;
}
const criteriaOf = (value: unknown) => lines(value, 'criteria', WORK_ITEM_LIMITS.criteria, WORK_ITEM_LIMITS.criterion);
function text(value: unknown, name: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw invalid(`${name} must be 1 to ${max} characters`);
  return value.trim();
}
function status(value: unknown, allowed: readonly WorkItemStatus[] = WORK_ITEM_STATUSES): WorkItemStatus {
  if (typeof value !== 'string' || !allowed.includes(value as WorkItemStatus)) throw invalid(`status must be one of ${allowed.join(', ')}`);
  return value as WorkItemStatus;
}
/** A team member id (`AgentMember.id`); whether that member exists and may supervise is the caller's to check. */
function memberId(value: unknown): string {
  if (typeof value !== 'string' || !/^[\w-]{1,64}$/.test(value)) throw invalid('supervisorMemberId is not a member id');
  return value;
}

function assignee(value: unknown): WorkItemAssignee {
  const item = value as { kind?: unknown; backendId?: unknown; profileId?: unknown; model?: unknown } | null;
  if (item?.kind === 'owner') return { kind: 'owner' };
  const member = value as { kind?: unknown; memberId?: unknown } | null;
  if (member?.kind === 'member') return { kind: 'member', memberId: memberId(member.memberId) };
  if (item?.kind === 'agent' && typeof item.backendId === 'string' && item.backendId && item.backendId.length <= 100) {
    const pick = (key: 'profileId' | 'model') => {
      const given = item[key];
      if (given === undefined || given === null) return {};
      if (typeof given !== 'string' || !given || given.length > 200 || /[\0\r\n]/.test(given)) throw invalid(`assignee.${key} must be 1 to 200 characters`);
      return { [key]: given };
    };
    return { kind: 'agent', backendId: item.backendId as NativeBackendId, ...pick('profileId'), ...pick('model') };
  }
  throw invalid('assignee must be the owner, an agent with a backendId, or a member with a memberId');
}
function clientId(value: unknown, name = 'id'): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value || value.length > 100) throw invalid(`${name} must be a string of 1 to 100 characters`);
  return value;
}
function watchOf(value: unknown): WorkItemWatch | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid('watch must be an object');
  const raw = value as { until?: unknown; note?: unknown; delegationId?: unknown };
  const result: WorkItemWatch = {};
  if (raw.until !== undefined && raw.until !== null && raw.until !== '') {
    if (typeof raw.until !== 'string' || !Number.isFinite(Date.parse(raw.until))) throw invalid('watch.until must be an ISO timestamp');
    result.until = new Date(Date.parse(raw.until)).toISOString();
  }
  if (raw.note !== undefined && raw.note !== null && raw.note !== '') {
    if (typeof raw.note !== 'string' || raw.note.trim().length > WORK_ITEM_LIMITS.watchNote) throw invalid(`watch.note must be at most ${WORK_ITEM_LIMITS.watchNote} characters`);
    if (raw.note.trim()) result.note = raw.note.trim();
  }
  if (raw.delegationId !== undefined && raw.delegationId !== null && raw.delegationId !== '') {
    result.delegationId = clientId(raw.delegationId, 'watch.delegationId')!;
  }
  return Object.keys(result).length ? result : undefined;
}

/** The conversations side, given by `app.ts`: sending and opening are orchestration's. */
export interface WorkItemMessenger {
  /** Sends a message into a conversation; a retried `commandId` sends nothing new. */
  send(sessionId: string, text: string, commandId: string): void;
  /** Opens a conversation with [text]; [attach] runs in the write that creates it. Returns its id. */
  /**
   * `title` names the conversation after the task, rather than after the brief's first line. With `agentMemberId` the
   * conversation is that member's, on its own agent and model; without `projectId`, in the member's own project.
   */
  open(target: { projectId?: string; backendId?: NativeBackendId; backendProfileId?: string; model?: string; agentMemberId?: string; title: string }, text: string, attach: (sessionId: string) => void): Promise<string>;
}

const COMPOSER_DROPPED_KEY = 'work-items:composer-dropped';
/** When composer conversations stopped opening tasks by themselves. */
const COMPOSER_CUTOFF = '2026-11-16';
const ITEM_LOCALE_PREFIX = 'work-items:locale:';

export interface WorkItemLanguageOptions {
  headers?: IncomingHttpHeaders;
  ownerLocale?: string;
}

export interface SessionTaskSource {
  agentMemberId?: string;
  id: string;
  title: string;
  backendId?: string;
  backendProfileId?: string;
  model?: string;
  projectId?: string;
}

function sessionAssignee(session: SessionTaskSource): WorkItemAssignee {
  if (session.agentMemberId) return { kind: 'member', memberId: session.agentMemberId };
  if (!session.backendId) return { kind: 'owner' };
  return {
    kind: 'agent', backendId: session.backendId as NativeBackendId,
    ...(session.backendProfileId ? { profileId: session.backendProfileId } : {}),
    ...(session.model ? { model: session.model } : {}),
  };
}

/**
 * Work items (docs/TASK-BOARD.md §4): validation, numbering, activity records and the link to
 * conversations (`Session.workItemId`). Every write is one transaction and moves the work items revision.
 */
export class WorkItemService {
  private readonly items: WorkItemStore;
  private readonly statusListeners = new Set<(workItemId: string) => void>();
  private readonly submitListeners = new Set<(workItemId: string) => void>();
  private evidenceQueue = Promise.resolve();
  private closed = false;
  private readonly evidenceSessions = new Map<string, { off: () => void; eventIds: Set<string> }>();

  private offWorkflows?: () => void;
  private readonly attention: AttentionLog;
  readonly close: () => void;

  constructor(
    private readonly store: Store,
    private readonly messenger?: () => WorkItemMessenger,
    isModelChat?: (backendId: NativeBackendId | undefined) => boolean,
    private readonly changes?: Pick<ChangesPort, 'freeze' | 'lookupRequest' | 'retain' | 'release'> & Partial<Pick<ChangesPort, 'diff'>>,
    private readonly ownerLocale?: () => string | undefined,
  ) {
    this.items = new WorkItemStore(store.db);
    this.attention = new AttentionLog(store, isModelChat);
    const stopAttention = this.attention.start();
    const offRelease = this.onStatusChange(id => { void this.releaseDependents(id); });
    this.close = () => {
      this.closed = true;
      for (const source of this.evidenceSessions.values()) source.off();
      this.evidenceSessions.clear();
      this.offWorkflows?.(); offRelease(); stopAttention();
    };
    for (const pending of this.items.pendingSubmissions()) this.queueEvidence(pending.id);
    if (changes) this.enqueueEvidence(async () => {
      this.revokeSources(this.items.versionedSubmissions());
      for (const event of this.items.versionedSubmissions()) await this.confirmVersions(event);
      const releases = store.db.prepare("SELECT key FROM settings WHERE key GLOB ?").all(`${VERSION_RELEASE_PREFIX}*`) as Array<{ key: string }>;
      for (const { key } of releases) await this.releaseVersion(key);
    });
  }

  /** The board owns a reference to the result. Completion neither submits nor accepts the task. */
  connectWorkflows(workflows: {
    onChange(listener: (run: WorkflowRun) => void): () => void;
    getWorkItemRuns(): Iterable<LinkedWorkflow>;
  }): void {
    this.offWorkflows?.();
    const completed = (run: LinkedWorkflow) => {
      if (run.status !== 'completed' || !run.workItemId) return;
      const item = this.items.get(run.workItemId);
      if (!item || item.projectId !== run.projectId || item.createdAt > run.updatedAt) return;
      if (run.sessionId) {
        const session = this.store.findSession(run.sessionId);
        if (session?.workItemId !== item.id || session.projectId !== item.projectId) return;
      }
      if (this.items.hasWorkflowRun(item.id, run.id)) return;
      this.write(() => {
        this.record(item.id, { kind: 'comment', workflowRunId: run.id, workflowProjectId: run.projectId,
          text: `工作流已完成 · ${run.plan?.name ?? run.name ?? run.id}`, at: run.updatedAt });
        this.touch(item.id);
      });
    };
    this.offWorkflows = workflows.onChange(completed);
    for (const run of workflows.getWorkItemRuns()) completed(run);
  }

  /** The north star over [from, to) in `timeZone` (docs/TASK-BOARD.md §1). */
  northStar(from: number, to: number, timeZone: string) { return this.attention.report(from, to, timeZone); }

  attentionCandidates(): Iterable<WorkItem> { return this.items.attentionCandidates(); }
  list(): WorkItem[] { return this.items.all(); }
  get(id: string): WorkItem { return this.items.get(id) ?? (() => { throw notFound(); })(); }
  events(id: string): WorkItemEvent[] { this.get(id); return this.items.events(id); }

  /** The task and the boundary after which a new status subscription starts. */
  taskStatusBaseline(reference: string | number): { workItemId: string; taskNumber: number; cursor: string } {
    let item: WorkItem | undefined;
    if (typeof reference === 'number') item = this.items.byNumber(reference);
    else if (/^#?\d+$/.test(reference)) item = this.items.byNumber(Number(reference.replace(/^#/, '')));
    else item = this.items.get(reference);
    const cursor = item && this.items.latestEventId(item.id);
    if (!item || !cursor) throw notFound();
    return { workItemId: item.id, taskNumber: item.number, cursor };
  }

  taskStatusEvents(workItemId: string, cursor: string, limit: number) {
    return this.items.statusEventsAfter(workItemId, cursor, limit);
  }

  onStatusChange(listener: (workItemId: string) => void): () => void {
    this.statusListeners.add(listener);
    return () => { this.statusListeners.delete(listener); };
  }

  /** A conversation submitted work on the item (`task_submit`), after the write commits. */
  onSubmit(listener: (workItemId: string) => void): () => void {
    this.submitListeners.add(listener);
    return () => { this.submitListeners.delete(listener); };
  }

  private notifyStatusChange(workItemId: string): void {
    if (!this.statusListeners.size) return;
    this.store.afterTransaction(committed => {
      if (!committed) return;
      for (const listener of this.statusListeners) {
        try { listener(workItemId); } catch { /* the task is already committed */ }
      }
    });
  }

  private write<T>(fn: () => T): T {
    return this.store.transaction(() => { const result = fn(); this.store.workItemsChanged(); return result; });
  }
  private record(workItemId: string, body: Record<string, unknown>, id: string = randomUUID()): WorkItemEvent {
    const event = { id, workItemId, at: now(), ...body } as unknown as WorkItemEvent;
    this.items.addEvent(event);
    return event;
  }
  private requireProject(projectId: unknown): string {
    if (typeof projectId !== 'string' || !projectId) throw invalid('projectId must be a string');
    this.store.getProject(projectId);
    return projectId;
  }
  /** `parentId` must name an existing top-level item other than `id`, and `id` must not have children of its own. */
  private requireParent(parentId: unknown, id: string): string {
    if (typeof parentId !== 'string' || !parentId) throw invalid('parentId must be a string');
    if (parentId === id) throw invalid('A task cannot be its own parent');
    const parent = this.items.get(parentId);
    if (!parent) throw new AppError('INVALID_WORK_ITEM', 'The parent task does not exist', 400);
    if (parent.parentId) throw invalid('A parent task cannot itself have a parent');
    if (this.items.hasChildren(id)) throw invalid('A task with sub-tasks cannot become a sub-task');
    return parentId;
  }

  /**
   * `blockedBy`: existing items other than `id`, each once, and no chain of them leading back to `id`
   * (docs/TASK-BOARD.md §4.4).
   */
  private requireBlockers(value: unknown, id: string): string[] {
    if (!Array.isArray(value)) throw invalid('blockedBy must be a list');
    if (value.length > WORK_ITEM_LIMITS.blockedBy) throw invalid(`A task waits on at most ${WORK_ITEM_LIMITS.blockedBy} others`);
    const result: string[] = [];
    for (const entry of value) {
      if (typeof entry !== 'string' || !entry) throw invalid('blockedBy must list task ids');
      if (entry === id) throw invalid('A task cannot wait on itself');
      if (!this.items.get(entry)) throw new AppError('INVALID_WORK_ITEM', 'A task it waits on does not exist', 400);
      if (!result.includes(entry)) result.push(entry);
    }
    // A cycle through `id`: walk what the new prerequisites wait on.
    const seen = new Set<string>();
    const stack = [...result];
    while (stack.length) {
      const next = stack.pop()!;
      if (next === id) throw invalid('These tasks would wait on each other');
      if (seen.has(next)) continue;
      seen.add(next);
      stack.push(...this.items.get(next)?.blockedBy ?? []);
    }
    return result;
  }

  /** The prerequisites of [item] not done yet. */
  private openPrerequisites(item: WorkItem): WorkItem[] {
    return (item.blockedBy ?? []).flatMap(id => { const other = this.items.get(id); return other && other.status !== 'done' ? [other] : []; });
  }

  private resolveLanguage(texts: readonly string[], itemId?: string, options?: WorkItemLanguageOptions): BriefLanguage {
    const ownerLocale = options?.ownerLocale
      ?? (itemId ? this.store.getSetting<string | undefined>(`${ITEM_LOCALE_PREFIX}${itemId}`, undefined) : undefined)
      ?? this.ownerLocale?.();
    return resolvePromptLanguage({
      ...(options?.headers ? { headers: options.headers } : {}),
      text: texts.filter(Boolean).join('\n'),
      ...(ownerLocale ? { ownerLocale } : {}),
    });
  }

  create(
    input: WorkItemCreate,
    extra: {
      source?: WorkItem['source'];
      titleSessionId?: string;
      originSessionId?: string;
      sourceSessionId?: string;
      headers?: IncomingHttpHeaders;
      ownerLocale?: string;
    } = {},
  ): WorkItem {
    if (!input || typeof input !== 'object') throw invalid('A task is required');
    const id = clientId(input.id) ?? randomUUID();
    const initial = input.status === undefined ? 'todo' : status(input.status, ['todo', 'doing', 'watching']);
    return this.write(() => {
      const existing = this.items.get(id);
      if (existing) return existing;
      const stamp = now();
      const text = description(input.description);
      const criteria = input.criteria === undefined ? [] : criteriaOf(input.criteria);
      const watch = initial === 'watching' && input.watch !== undefined ? watchOf(input.watch) : undefined;
      const item: WorkItem = {
        id,
        number: this.items.nextNumber(),
        title: title(input.title),
        ...(text ? { description: text } : {}),
        ...(criteria.length ? { criteria } : {}),
        status: initial,
        assignee: input.assignee === undefined ? { kind: 'owner' } : assignee(input.assignee),
        ...(input.projectId !== undefined ? { projectId: this.requireProject(input.projectId) } : {}),
        ...(input.parentId !== undefined ? { parentId: this.requireParent(input.parentId, id) } : {}),
        ...(() => { const blockedBy = input.blockedBy === undefined ? [] : this.requireBlockers(input.blockedBy, id); return blockedBy.length ? { blockedBy } : {}; })(),
        labels: input.labels === undefined ? [] : labels(input.labels),
        ...(watch ? { watch } : {}),
        ...(extra.titleSessionId ? { titleSessionId: extra.titleSessionId } : {}),
        ...(extra.sourceSessionId ? { sourceSessionId: extra.sourceSessionId } : {}),
        ...(input.supervisorMemberId !== undefined ? { supervisorMemberId: memberId(input.supervisorMemberId) } : {}),
        source: extra.source ?? 'board',
        statusAt: stamp, createdAt: stamp, updatedAt: stamp,
      };
      this.items.insert(item, extra.originSessionId);
      const createdLocale = requestLocale(extra.headers) ?? normalizeAppLocale(extra.ownerLocale);
      if (createdLocale) this.store.setSetting(`${ITEM_LOCALE_PREFIX}${id}`, createdLocale);
      this.record(id, { kind: 'created', source: item.source });
      return item;
    });
  }

  patch(id: string, patch: WorkItemPatch): WorkItem {
    if (!patch || typeof patch !== 'object') throw invalid('A change is required');
    return this.write(() => {
      const current = this.get(id);
      const next: WorkItem = { ...current };
      if (patch.title !== undefined) { next.title = title(patch.title); delete next.titleSessionId; }
      if (patch.description !== undefined) { const text = description(patch.description); if (text) next.description = text; else delete next.description; }
      if (patch.criteria !== undefined) { const criteria = criteriaOf(patch.criteria); if (criteria.length) next.criteria = criteria; else delete next.criteria; }
      if (patch.assignee !== undefined) next.assignee = assignee(patch.assignee);
      if (patch.supervisorMemberId === null) delete next.supervisorMemberId;
      else if (patch.supervisorMemberId !== undefined) next.supervisorMemberId = memberId(patch.supervisorMemberId);
      if (patch.projectId !== undefined) { if (patch.projectId === null) delete next.projectId; else next.projectId = this.requireProject(patch.projectId); }
      if (patch.parentId !== undefined) { if (patch.parentId === null) delete next.parentId; else next.parentId = this.requireParent(patch.parentId, id); }
      if (patch.blockedBy !== undefined) {
        const blockedBy = patch.blockedBy === null ? [] : this.requireBlockers(patch.blockedBy, id);
        if (blockedBy.length) next.blockedBy = blockedBy; else delete next.blockedBy;
      }
      // A waiting item edited (fewer prerequisites, or 推不动 cleared below) is looked at again.
      if (current.startQueued) this.store.afterTransaction(committed => { if (committed) void this.startIfReady(id); });
      if (patch.labels !== undefined) next.labels = labels(patch.labels);
      const stamp = now();
      if (patch.status !== undefined && status(patch.status) !== current.status) this.changeStatus(next, patch.status, stamp);
      if (patch.watch === null) delete next.watch;
      else if (patch.watch !== undefined) {
        if (next.status !== 'watching') throw invalid('watch only applies when status is watching');
        const parsed = watchOf(patch.watch);
        if (parsed) next.watch = parsed; else delete next.watch;
      }
      next.updatedAt = stamp;
      delete next.stuck;
      this.items.update(next);
      return next;
    });
  }

  private changeStatus(item: WorkItem, to: WorkItemStatus, stamp: string): void {
    this.record(item.id, { kind: 'status', from: item.status, to });
    this.notifyStatusChange(item.id);
    item.status = to;
    item.statusAt = stamp;
    if (to !== 'watching') delete item.watch;
    if (to !== 'doing') delete item.startQueued;
    // Done, closed or intentionally parked in watching means its conversations are no longer waiting on the owner.
    if (to === 'done' || to === 'cancelled') delete item.questions;
    if (to === 'done' || to === 'cancelled' || to === 'watching') this.attention.settle(this.sessionsOf(item.id), Date.parse(stamp));
  }

  delete(id: string): void {
    this.write(() => {
      this.get(id);
      const stamp = now();
      for (const child of this.items.children(id)) { const { parentId: _parent, ...rest } = child; this.items.update({ ...rest, updatedAt: stamp }); }
      // Items waiting on it lose the prerequisite; one that waited and now has none left starts.
      const freed: string[] = [];
      for (const other of this.items.all()) {
        if (!other.blockedBy?.includes(id)) continue;
        if (this.waiting(other)) freed.push(other.id);
        const { blockedBy: _blockedBy, ...rest } = other;
        const blockedBy = other.blockedBy.filter(entry => entry !== id);
        this.items.update({ ...rest, ...(blockedBy.length ? { blockedBy } : {}), updatedAt: stamp });
      }
      if (freed.length) this.store.afterTransaction(committed => { if (committed) for (const other of freed) void this.startIfReady(other); });
      for (const row of this.store.db.prepare("SELECT id FROM sessions WHERE json_extract(json,'$.workItemId')=?").all(id) as { id: string }[]) {
        this.store.updateSession(row.id, { workItemId: undefined });
      }
      for (const event of this.items.events(id)) {
        if (event.kind !== 'submit') continue;
        this.scheduleVersionReleases(event, event.submission.versions ?? []);
        this.store.afterTransaction(committed => { if (committed) this.forgetEvidenceSources(event); });
      }
      this.items.remove(id);
      this.store.deleteSetting(`${ITEM_LOCALE_PREFIX}${id}`);
      this.notifyStatusChange(id);
    });
  }

  addComment(id: string, text: unknown, eventId?: unknown): WorkItemEvent {
    const commentId = clientId(eventId);
    if (typeof text !== 'string' || !text.trim() || text.length > WORK_ITEM_LIMITS.comment) throw invalid(`text must be 1 to ${WORK_ITEM_LIMITS.comment} characters`);
    return this.write(() => {
      this.get(id);
      const existing = commentId && this.items.event(commentId);
      if (existing) {
        if (existing.workItemId !== id || existing.kind !== 'comment') throw new AppError('COMMENT_ID_CONFLICT', 'This comment id belongs to another request', 409);
        return existing;
      }
      return this.record(id, { kind: 'comment', text: text.trim() }, commentId);
    });
  }

  private readonly starting = new Set<string>();

  /**
   * 开始 from the server, for the 助理 (docs/TASK-BOARD.md §5): the item's first conversation, on its
   * agent with the owner's defaults, opened with the brief. An item that already has a conversation
   * is refused; another one is the owner's call (再开一个会话).
   */
  async start(id: string, options?: WorkItemLanguageOptions): Promise<{ item: WorkItem; sessionId?: string }> {
    const item = this.get(id);
    if (item.assignee.kind === 'owner') throw new AppError('WORK_ITEM_NO_AGENT', 'This task is assigned to the owner', 409);
    // A member without a project works in its own (a personal or global member's directory).
    if (!item.projectId && item.assignee.kind === 'agent') throw new AppError('WORK_ITEM_NO_PROJECT', 'Choose a project for this task first', 409);
    if (item.status === 'done') throw new AppError('WORK_ITEM_DONE', 'This task is done', 409);
    if (item.status === 'cancelled') throw new AppError('WORK_ITEM_CANCELLED', 'This task is closed', 409);
    if (this.starting.has(id) || this.sessionsOf(id).length) throw new AppError('WORK_ITEM_STARTED', 'This task already has a conversation', 409);
    if (!this.messenger) throw new AppError('SERVICE_STARTING', 'The workbench is starting', 503);
    // Waits for its prerequisites (§4.4): 进行中 with no conversation, opened when the last one is done.
    if (this.openPrerequisites(item).length) return { item: this.queue(id) };
    return this.open(item, options);
  }

  /** 开始 on an item whose prerequisites are still open: it moves to `doing` and waits, marked as asked to start. */
  private queue(id: string): WorkItem {
    const queued = this.write(() => {
      const current = this.get(id);
      const next: WorkItem = { ...current, startQueued: current.startQueued ?? now(), updatedAt: now() };
      delete next.stuck;
      if (current.status !== 'doing') this.changeStatus(next, 'doing', next.updatedAt);
      this.items.update(next);
      return next;
    });
    // A prerequisite already cancelled would hold it forever: that is the owner's call now.
    this.holdIfDropped(queued);
    return this.get(id);
  }

  private async open(item: WorkItem, options?: WorkItemLanguageOptions): Promise<{ item: WorkItem; sessionId: string }> {
    const id = item.id;
    const { assignee } = item;
    if (assignee.kind === 'owner' || (assignee.kind === 'agent' && !item.projectId) || !this.messenger) throw new AppError('WORK_ITEM_STARTED', 'This task cannot start', 409);
    this.starting.add(id);
    try {
      const target = assignee.kind === 'member'
        ? { ...(item.projectId ? { projectId: item.projectId } : {}), agentMemberId: assignee.memberId }
        : { projectId: item.projectId!, backendId: assignee.backendId, ...(assignee.profileId ? { backendProfileId: assignee.profileId } : {}), ...(assignee.model ? { model: assignee.model } : {}) };
      const sessionId = await this.messenger().open({ ...target, title: item.title }, this.brief(id, options), session => { this.attachSession(session, id); });
      return { item: this.get(id), sessionId };
    } finally { this.starting.delete(id); }
  }

  /** Whether [item] waits to start (§4.4): asked to start while a prerequisite was open, still in progress with no conversation. */
  private waiting(item: WorkItem): boolean {
    return Boolean(item.startQueued) && item.status === 'doing' && item.assignee.kind !== 'owner' && !this.starting.has(item.id) && !this.sessionsOf(item.id).length;
  }

  /** A waiting item with a prerequisite cancelled goes to the inbox once. */
  private holdIfDropped(item: WorkItem): boolean {
    const dropped = this.openPrerequisites(item).find(other => other.status === 'cancelled');
    if (!dropped) return false;
    if (!item.stuck) this.markStuck(item.id, `前置任务 #${dropped.number} 已取消，这个任务没有开始。`);
    return true;
  }

  /**
   * [id] changed status. Done: each item waiting on it whose prerequisites are now all done starts. Cancelled:
   * each item waiting on it goes to the inbox as 推不动, since whether to go on without it is the owner's call.
   */
  private async releaseDependents(id: string): Promise<void> {
    const prerequisite = this.items.get(id);
    if (!prerequisite || (prerequisite.status !== 'done' && prerequisite.status !== 'cancelled')) return;
    for (const item of this.items.all()) {
      if (!item.blockedBy?.includes(id) || !this.waiting(item)) continue;
      await this.startIfReady(item.id);
    }
  }

  /** Opens the first conversation of a waiting item whose prerequisites are all done; a failure goes to the inbox. */
  private async startIfReady(id: string): Promise<void> {
    const item = this.items.get(id);
    if (!item || !this.waiting(item) || this.holdIfDropped(item) || this.openPrerequisites(item).length) return;
    try { await this.open(item); }
    catch (error) { this.markStuck(id, `前置任务都已完成，但没能开始：${error instanceof Error ? error.message : String(error)}`); }
  }

  /** After a start of the server: items whose last prerequisite was done while it was stopping or stopped. */
  resumeWaiting(): void {
    for (const item of this.items.all()) if (!item.stuck && this.waiting(item)) void this.startIfReady(item.id);
  }

  /** Points a conversation at an item (or, with `undefined`, away from it). A `todo` item that gains one moves to `doing`. */
  attachSession(sessionId: string, workItemId: string | undefined): WorkItem | undefined {
    return this.write(() => {
      const session = this.store.getSession(sessionId);
      const previous = session.workItemId;
      if (previous === workItemId) return workItemId ? this.get(workItemId) : undefined;
      const target = workItemId === undefined ? undefined : this.get(workItemId);
      if (previous && this.items.get(previous)) { this.record(previous, { kind: 'session', sessionId, detached: true }); this.touch(previous); }
      this.store.updateSession(sessionId, { workItemId });
      if (!target) return undefined;
      this.record(target.id, { kind: 'session', sessionId });
      const next: WorkItem = { ...target, updatedAt: now() };
      delete next.startQueued;
      if (target.status === 'todo' || target.status === 'watching') this.changeStatus(next, 'doing', next.updatedAt);
      this.items.update(next);
      return next;
    });
  }
  private touch(id: string): void {
    const item = this.items.get(id);
    if (item) this.items.update({ ...item, updatedAt: now() });
  }

  // ---- What its conversations report, and the owner's replies (docs/TASK-BOARD.md §6) -------------

  /** The item a conversation works on, for its `task_*` tools. */
  private ofSession(sessionId: string): WorkItem {
    const id = this.store.getSession(sessionId).workItemId;
    const item = id ? this.items.get(id) : undefined;
    if (!item) throw new AppError('NOT_IN_TASK', 'This conversation belongs to no task');
    return item;
  }
  /**
   * A task's conversation opened before it was named after the task took the brief's first line,
   * `任务 #N：…`, as its title; the prefix goes. A title the owner gave is left as it is.
   */
  retitleBriefConversations(): void {
    const rows = this.store.db.prepare("SELECT id FROM sessions WHERE json_extract(json,'$.workItemId') IS NOT NULL AND (json_extract(json,'$.title') LIKE '任务 #%' OR json_extract(json,'$.title') LIKE 'Task #%')").all() as { id: string }[];
    for (const { id } of rows) {
      const session = this.store.getSession(id);
      const title = session.title.replace(/^(?:任务|Task) #\d+[：:]\s*/, '');
      if (session.titleSource !== 'user' && title && title !== session.title) this.store.updateSession(id, { title });
    }
  }
  private sessionsOf(id: string): string[] {
    return (this.store.db.prepare("SELECT id FROM sessions WHERE json_extract(json,'$.workItemId')=? ORDER BY json_extract(json,'$.createdAt')").all(id) as { id: string }[]).map(row => row.id);
  }

  /**
   * `task_submit`: the agent's account, with evidence the server reads from the conversations' own
   * tool events since the previous submission. Work in progress moves to `review`; a submission to
   * an item already closed is recorded and moves nothing.
   */
  submit(sessionId: string, input: Record<string, unknown>): WorkItem {
    const summary = text(input.summary, 'summary', WORK_ITEM_LIMITS.summary);
    const given = input.criteria === undefined ? [] : input.criteria;
    if (!Array.isArray(given)) throw invalid('criteria must be a list');
    return this.write(() => {
      const item = this.ofSession(sessionId);
      const wanted = item.criteria ?? [];
      if (given.length > wanted.length) throw invalid(`this task has ${wanted.length} criteria`);
      const criteria = wanted.map((criterion, index) => {
        const entry = (given[index] && typeof given[index] === 'object' ? given[index] : {}) as { met?: unknown; note?: unknown };
        if (entry.met !== undefined && typeof entry.met !== 'boolean') throw invalid('met must be true or false');
        const note = entry.note === undefined || entry.note === '' ? undefined : text(entry.note, 'note', WORK_ITEM_LIMITS.note);
        return { text: criterion, ...(typeof entry.met === 'boolean' ? { met: entry.met } : {}), ...(note ? { note } : {}) };
      });
      const stamp = now();
      const submissionId = randomUUID();
      const workflowRunIds = item.projectId ? this.items.workflowRunsSinceSubmit(item.id, item.projectId) : [];
      const sessions = this.sessionsOf(item.id).map(id => {
        const session = this.store.getSession(id);
        let cwd: string | undefined;
        try { cwd = this.store.getProject(session.projectId).cwd; } catch { /* a removed project leaves paths absolute */ }
        return { id, projectId: session.projectId, cwd };
      });
      const evidence = collectEvidence(this.store.journal, sessions, item.submission?.at ?? item.createdAt, item.submission?.evidence, Boolean(this.changes));
      const submission: WorkItemSubmission = {
        ...(workflowRunIds.length ? { workflowRunIds } : {}),
        id: submissionId, sessionId, at: stamp, summary, criteria,
        evidence,
        ...(evidence.snapshotRefs?.length ? { snapshotState: 'pending' } : evidence.incomplete ? { snapshotState: 'partial' } : {}),
      };
      const next: WorkItem = { ...item, submission, updatedAt: stamp };
      const event = this.record(item.id, { kind: 'submit', submission }, submissionId);
      this.store.afterTransaction(committed => {
        if (!committed) return;
        if (submission.snapshotState === 'pending') this.queueEvidence(event.id);
        else this.notifySubmitted(item.id);
      });
      if (item.status === 'todo' || item.status === 'doing' || item.status === 'watching') this.changeStatus(next, 'review', stamp);
      this.items.update(next);
      return next;
    });
  }

  private notifySubmitted(id: string): void {
    for (const listener of this.submitListeners) {
      try { listener(id); } catch { /* the submission is already committed */ }
    }
  }

  private queueEvidence(eventId: string): void {
    this.enqueueEvidence(async () => {
      const event = this.items.event(eventId);
      if (event?.kind !== 'submit' || event.submission.snapshotState !== 'pending') return;
      const requests = new Set<string>();
      const result = this.changes ? await freezeEvidence(
        this.changes, this.store.journal, event.workItemId, event.id, event.submission.evidence,
        source => {
          if (this.closed) return false;
          try {
            const session = this.store.getSession(source.sessionId);
            this.store.getProject(source.projectId);
            return session.workItemId === event.workItemId && session.projectId === source.projectId && !isPublicSession(session);
          } catch { return false; }
        },
        (projectId, requestId) => {
          const version = { projectId, requestId };
          const key = versionReleaseKey(version);
          this.store.setSetting(key, { workItemId: event.workItemId, submissionId: event.id, version } satisfies VersionRelease);
          requests.add(key);
        },
      ) : { versions: [], incomplete: true };
      if (this.closed) return;
      if (!this.items.event(eventId)) {
        this.store.transaction(() => this.scheduleVersionReleases(event, result.versions));
        for (const key of requests) await this.releaseVersion(key);
        return;
      }
      const versions = result.versions.filter(version => !version.sourceSessionIds.some(id => this.store.isSessionDeleted(id)));
      const { snapshotRefs: _references, ...evidence } = event.submission.evidence;
      const submission: WorkItemSubmission = {
        ...event.submission, evidence, versions,
        snapshotState: result.incomplete || versions.length !== result.versions.length ? 'partial' : 'complete',
      };
      this.write(() => {
        this.items.updateSubmission({ ...event, submission });
        for (const version of versions) this.store.deleteSetting(versionReleaseKey(version));
        this.scheduleVersionReleases(event, result.versions.filter(version => !versions.includes(version)));
        const item = this.items.get(event.workItemId);
        if (!item || !sameSubmission(item.submission, event.submission)) return;
        this.items.update({ ...item, submission });
        this.store.afterTransaction(committed => { if (committed) this.notifySubmitted(item.id); });
      });
      for (const key of requests) await this.releaseVersion(key);
      await this.confirmVersions({ ...event, submission });
    });
  }

  private enqueueEvidence(action: () => Promise<void>): void {
    this.evidenceQueue = this.evidenceQueue.then(async () => {
      if (!this.closed) await action();
    }).catch(error => { console.warn('[riffet] task snapshots could not be saved', error); });
  }

  private async confirmVersions(event: SubmissionEvent): Promise<void> {
    for (const version of event.submission.versions ?? []) {
      if (this.closed) return;
      const current = this.items.event(event.id);
      if (current?.kind !== 'submit' || !current.submission.versions?.some(ref => ref.id === version.id)) continue;
      if (version.sourceSessionIds.some(id => this.store.isSessionDeleted(id))) {
        this.dropVersions(event.id, [version.id]);
        continue;
      }
      for (const id of version.sourceSessionIds) {
        const existing = this.evidenceSessions.get(id);
        if (existing) { existing.eventIds.add(event.id); continue; }
        const eventIds = new Set([event.id]);
        const off = this.store.onSessionDeleted(id, () => {
          const submissions = [...eventIds].map(key => this.items.event(key)).filter((entry): entry is SubmissionEvent => entry?.kind === 'submit');
          this.revokeSources(submissions);
        });
        this.evidenceSessions.set(id, { off, eventIds });
      }
      try {
        await this.changes?.retain?.(workItemVersionWorkspace(event.workItemId, version.projectId), version.id, event.id, version.requestId);
      } catch (error) {
        if (!this.closed && versionGone(error)) this.dropVersions(event.id, [version.id]);
        // The native pending reference protects other failed confirmations until startup recovery.
      }
    }
  }

  private forgetEvidenceSources(event: SubmissionEvent): void {
    for (const version of event.submission.versions ?? []) {
      for (const id of version.sourceSessionIds) {
        const watched = this.evidenceSessions.get(id);
        watched?.eventIds.delete(event.id);
        if (watched && !watched.eventIds.size) { watched.off(); this.evidenceSessions.delete(id); }
      }
    }
  }

  private revokeSources(events: readonly SubmissionEvent[]): void {
    for (const event of events) {
      const removed = (event.submission.versions ?? []).filter(version => version.sourceSessionIds.some(id => this.store.isSessionDeleted(id)));
      if (removed.length) this.dropVersions(event.id, removed.map(version => version.id));
    }
  }

  private dropVersions(eventId: string, versionIds: readonly string[]): void {
    const event = this.items.event(eventId);
    if (event?.kind !== 'submit') return;
    const removed = (event.submission.versions ?? []).filter(version => versionIds.includes(version.id));
    if (!removed.length) return;
    const versions = event.submission.versions?.filter(version => !removed.includes(version));
    const evidence = event.submission.evidence;
    const submission: WorkItemSubmission = {
      ...event.submission, versions, snapshotState: 'partial',
      evidence: {
        ...evidence, incomplete: true,
        commands: evidence.commands.filter(command => !this.store.isSessionDeleted(command.sessionId)),
        cursors: evidence.cursors?.filter(cursor => !this.store.isSessionDeleted(cursor.sessionId)),
      },
    };
    this.write(() => {
      this.items.updateSubmission({ ...event, submission });
      this.scheduleVersionReleases(event, removed);
      const item = this.items.get(event.workItemId);
      if (item && sameSubmission(item.submission, submission)) this.items.update({ ...item, submission });
    });
    this.forgetEvidenceSources(event);
    this.enqueueEvidence(() => this.confirmVersions({ ...event, submission }));
  }

  private scheduleVersionReleases(event: SubmissionEvent, versions: readonly WorkItemVersionRef[]): void {
    for (const version of versions) {
      const key = versionReleaseKey(version);
      this.store.setSetting(key, { workItemId: event.workItemId, submissionId: event.id, version } satisfies VersionRelease);
      this.store.afterTransaction(committed => {
        if (committed) this.enqueueEvidence(() => this.releaseVersion(key));
      });
    }
  }

  private async releaseVersion(key: string): Promise<void> {
    if (this.closed || !this.changes?.release) return;
    const release = this.store.getSetting<VersionRelease | undefined>(key, undefined);
    if (!release) return;
    const { workItemId, submissionId, version } = release;
    try {
      const workspaceId = workItemVersionWorkspace(workItemId, version.projectId);
      if (!version.id && !this.changes.lookupRequest) return;
      const id = version.id ?? (await this.changes.lookupRequest?.(workspaceId, version.requestId))?.id;
      if (id && !this.closed) await this.changes.release(workspaceId, id, submissionId, version.requestId);
    } catch (error) {
      if (!versionGone(error)) return; // keep the release request for startup recovery
    }
    if (!this.closed) this.store.deleteSetting(key);
  }

  /** `task_ask`: a question for the owner, kept on the item until answered. */
  ask(sessionId: string, input: Record<string, unknown>): WorkItemQuestion {
    const question = text(input.question, 'question', WORK_ITEM_LIMITS.question);
    const options = input.options === undefined ? [] : lines(input.options, 'options', WORK_ITEM_LIMITS.options, WORK_ITEM_LIMITS.option);
    return this.write(() => {
      const item = this.ofSession(sessionId);
      const asked: WorkItemQuestion = { id: randomUUID(), sessionId, text: question, ...(options.length ? { options } : {}), at: now() };
      this.record(item.id, { kind: 'question', question: asked });
      this.items.update({ ...item, questions: [...item.questions ?? [], asked], updatedAt: asked.at });
      return asked;
    });
  }

  /**
   * The owner's answer, or the supervisor's (`by`, docs/TASK-BOARD.md §5.2): sent to the conversation that asked, then
   * the question leaves the item.
   */
  answer(id: string, questionId: string, answer: unknown, commandId: unknown, by?: 'assistant', options?: WorkItemLanguageOptions): WorkItem {
    const reply = text(answer, 'text', WORK_ITEM_LIMITS.comment);
    const command = clientId(commandId, 'commandId') ?? (() => { throw invalid('commandId is required'); })();
    const item = this.get(id);
    const question = item.questions?.find(entry => entry.id === questionId);
    if (by && this.items.event(command)) return item;
    if (!question) {
      if (this.items.events(id).some(event => event.kind === 'answer' && event.questionId === questionId)) return item;
      throw new AppError('QUESTION_NOT_FOUND', 'This question does not exist', 404);
    }
    this.sendTo(question.sessionId, taskPart(this.resolveLanguage([question.text, reply], id, options), 'answer', { question: question.text, answer: reply }), command);
    return this.write(() => {
      const current = this.get(id);
      const questions = (current.questions ?? []).filter(entry => entry.id !== questionId);
      if (by) this.record(id, { kind: 'answer', questionId, text: reply, by }, command);
      else this.record(id, { kind: 'answer', questionId, text: reply });
      const next: WorkItem = { ...current, updatedAt: now() };
      if (!by) delete next.stuck;
      if (questions.length) next.questions = questions; else delete next.questions;
      this.items.update(next);
      return next;
    });
  }

  /** Dismisses an open task question without sending a message to its conversation. */
  dismissQuestion(id: string, questionId: string): WorkItem {
    return this.write(() => {
      const current = this.get(id);
      const existing = current.questions ?? [];
      if (!existing.some(entry => entry.id === questionId)) throw new AppError('QUESTION_NOT_FOUND', 'This question does not exist', 404);
      const questions = existing.filter(entry => entry.id !== questionId);
      const next: WorkItem = { ...current, updatedAt: now() };
      if (questions.length) next.questions = questions; else delete next.questions;
      this.items.update(next);
      return next;
    });
  }

  /**
   * Not accepted: the reasons go to the conversation that submitted (else the latest), and the item is back in
   * progress. The owner's, or the 助理's supervision (`by`), which the owner's clears from the inbox.
   */
  rework(id: string, reason: unknown, commandId: unknown, by?: 'assistant', options?: WorkItemLanguageOptions): WorkItem {
    const why = text(reason, 'text', WORK_ITEM_LIMITS.comment);
    const command = clientId(commandId, 'commandId') ?? (() => { throw invalid('commandId is required'); })();
    const item = this.get(id);
    const sessionId = item.submission?.sessionId ?? this.sessionsOf(id).at(-1);
    if (!sessionId) throw new AppError('NO_SESSION', 'This task has no conversation to send it to', 409);
    this.sendTo(sessionId, taskPart(this.resolveLanguage([item.title, why], id, options), 'rework', { text: why }), command);
    return this.write(() => {
      const current = this.get(id);
      if (this.items.event(command)) return current;
      const next: WorkItem = { ...current, updatedAt: now() };
      if (!by) delete next.stuck;
      this.record(id, { kind: 'rework', sessionId, text: why, ...(by ? { by } : {}) }, command);
      if (current.status !== 'doing') this.changeStatus(next, 'doing', next.updatedAt);
      this.items.update(next);
      return next;
    });
  }

  // ---- The 助理's supervision (docs/TASK-BOARD.md §3, docs/ASSISTANT.md §7.2) -------------------

  /** The conversation supervision talks to: the one that submitted, else the latest. */
  latestSession(id: string): string | undefined { return this.get(id).submission?.sessionId ?? this.sessionsOf(id).at(-1); }
  /** The task's conversations, oldest first. */
  sessions(id: string): string[] { return this.sessionsOf(id); }

  /**
   * How many times in a row supervision has pushed this task (「继续」, an answer, a rework) with nothing since: no
   * delivery, no word from the owner on the task or in its conversations. Two is the most (§3).
   */
  pushesWithoutProgress(id: string): number {
    const events = this.items.events(id);
    let count = 0, since: string | undefined;
    for (let index = events.length - 1; index >= 0; index--) {
      const event = events[index]!;
      if (event.kind === 'nudge' || ((event.kind === 'rework' || event.kind === 'answer') && event.by === 'assistant')) { count++; since = event.at; continue; }
      if (event.kind === 'submit' || event.kind === 'answer' || (event.kind === 'rework' && !event.by) || event.kind === 'status') break;
    }
    if (!count || !since) return count;
    // The owner said something in one of its conversations after the first of those pushes.
    const placeholders = this.sessionsOf(id).map(() => '?').join(',');
    if (!placeholders) return count;
    const typed = this.store.db.prepare(`SELECT command_id AS commandId FROM runs WHERE session_id IN (${placeholders}) AND json_extract(json,'$.createdAt')>?`).all(...this.sessionsOf(id), since) as Array<{ commandId: string }>;
    return typed.some(row => !isSystemCommand(row.commandId)) ? 0 : count;
  }

  /** Supervision's 「继续」 or answer, sent once per [commandId]. Refused after two pushes without progress. */
  nudge(id: string, message: unknown, commandId: string): WorkItem {
    const body = text(message, 'text', WORK_ITEM_LIMITS.comment);
    const item = this.get(id);
    if (this.items.event(commandId)) return item;
    if (this.pushesWithoutProgress(id) >= SUPERVISION_PUSHES) throw new AppError('SUPERVISION_LIMIT', 'This task was pushed twice without progress; report it to the owner instead', 409);
    const sessionId = this.latestSession(id);
    if (!sessionId) throw new AppError('NO_SESSION', 'This task has no conversation to send it to', 409);
    this.sendTo(sessionId, body, commandId);
    return this.write(() => {
      const current = this.get(id);
      if (!this.items.event(commandId)) this.record(id, { kind: 'nudge', sessionId, text: body }, commandId);
      return current;
    });
  }

  /** Supervision's answer to the conversation's question, refused like a nudge after two pushes without progress. */
  superviseAnswer(id: string, questionId: string, reply: unknown, commandId: string): WorkItem {
    if (!this.items.event(commandId) && this.pushesWithoutProgress(id) >= SUPERVISION_PUSHES) throw new AppError('SUPERVISION_LIMIT', 'This task was pushed twice without progress; report it to the owner instead', 409);
    return this.answer(id, questionId, reply, commandId, 'assistant');
  }

  /** Supervision's rework, refused like a nudge after two pushes without progress. */
  superviseRework(id: string, reason: unknown, commandId: string): WorkItem {
    if (!this.items.event(commandId) && this.pushesWithoutProgress(id) >= SUPERVISION_PUSHES) throw new AppError('SUPERVISION_LIMIT', 'This task was pushed twice without progress; report it to the owner instead', 409);
    return this.rework(id, reason, commandId, 'assistant');
  }

  /**
   * Supervision's word for the owner. A delivery it checked is already waiting for 验收, so the check goes on the
   * task as a comment; anything else is 推不动: the task goes to the inbox with the judgment.
   */
  markStuck(id: string, note: string): void {
    this.write(() => {
      const current = this.items.get(id);
      if (!current || current.status === 'done' || current.status === 'cancelled') return;
      if (current.status === 'review') { this.record(id, { kind: 'comment', text: note }); this.items.update({ ...current, updatedAt: now() }); return; }
      const at = now();
      this.record(id, { kind: 'stuck', note });
      this.items.update({ ...current, stuck: { note, at }, updatedAt: at });
    });
  }

  /** Its conversation moved again: the task is no longer stuck. */
  clearStuck(id: string): void {
    const current = this.items.get(id);
    if (!current?.stuck) return;
    this.write(() => {
      const latest = this.items.get(id);
      if (!latest?.stuck) return;
      const { stuck: _stuck, ...rest } = latest;
      this.items.update({ ...rest, updatedAt: now() });
    });
  }

  private sendTo(sessionId: string, message: string, commandId: string): void {
    const messenger = this.messenger?.();
    if (!messenger) throw new AppError('SERVICE_STARTING', 'The workbench is starting', 503);
    messenger.send(sessionId, message, commandId);
  }

  // ---- 核验 (docs/TASK-BOARD.md §6.1) -----------------------------------------------------------

  /** A check of the latest submission began; a later one replaces an earlier. */
  beginVerification(id: string, verification: WorkItemVerification): boolean {
    return this.write(() => {
      const current = this.items.get(id);
      if (!current || current.status !== 'review' || current.submission?.at !== verification.submittedAt
        || (verification.submissionId !== undefined && current.submission.id !== verification.submissionId)) return false;
      this.items.update({ ...current, verification, updatedAt: now() });
      return true;
    });
  }

  /** Source check used both before opening a verifier and before serving its read-only tools. */
  verificationVersions(item: WorkItem): WorkItemVersionRef[] {
    const submitter = item.submission?.sessionId;
    if (!submitter) return [];
    try {
      const caller = this.store.getSession(submitter);
      const project = this.store.getProject(caller.projectId);
      const root = project.worktree?.originProjectId ?? project.id;
      if (project.system || isPublicSession(caller)) return [];
      return (item.submission?.versions ?? []).filter(version => {
        try {
          const sourceProject = this.store.getProject(version.projectId);
          return !sourceProject.system && (sourceProject.worktree?.originProjectId ?? sourceProject.id) === root
            && version.sourceSessionIds.every(id => {
              const source = this.store.getSession(id);
              return source.projectId === version.projectId && !isPublicSession(source);
            });
        } catch { return false; }
      });
    } catch { return []; }
  }

  private verificationItem(session: Session): WorkItem | undefined {
    if (!this.changes?.diff || session.origin?.kind !== 'call' || session.origin.groupId || session.archivedAt) return undefined;
    const item = this.items.checking(session.id);
    if (item?.status !== 'review' || !item.submission || item.submission.sessionId !== session.origin.sessionId) return undefined;
    try { if (this.store.getSession(item.submission.sessionId).projectId !== session.projectId) return undefined; }
    catch { return undefined; }
    return item.submission.at === item.verification?.submittedAt
      && item.submission?.id === item.verification?.submissionId ? item : undefined;
  }

  canReadVerificationVersions(session: Session): boolean {
    const item = this.verificationItem(session);
    return Boolean(item && this.verificationVersions(item).length);
  }

  async readVerificationVersion(session: Session, tool: 'changes_list' | 'changes_diff', args: Record<string, unknown>) {
    const item = this.verificationItem(session);
    const version = item && this.verificationVersions(item).find(entry => entry.id === args.versionId);
    if (!item || !version || !this.changes?.diff) {
      throw new AppError('AGENT_NOT_ALLOWED', 'This version was not assigned to this task verifier', 403);
    }
    const path = args.path;
    const offset = args.offset ?? 0;
    const limit = args.limit ?? CHANGES_BUDGET.pageSize;
    if (tool === 'changes_diff' ? typeof path !== 'string' || !path || path.length > 8192 : (
      typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 ||
      typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > CHANGES_BUDGET.maxPageSize
    )) throw invalid('Invalid version path or page');
    const result = await this.changes.diff(workItemVersionWorkspace(item.id, version.projectId), version.id,
      tool === 'changes_diff' ? { path: path as string } : { offset: offset as number, limit: limit as number });
    const latest = this.verificationItem(this.store.getSession(session.id));
    if (!latest?.verification || !this.verificationVersions(latest).some(entry => entry.id === version.id)) {
      throw new AppError('AGENT_NOT_ALLOWED', 'This version was revoked from this task verifier', 403);
    }
    const verification = latest.verification;
    if (hasChangeEvidence(result, false) && !verification.reviewedVersionIds?.includes(version.id)) this.write(() => {
      this.items.update({ ...latest, verification: {
        ...verification, reviewedVersionIds: [...verification.reviewedVersionIds ?? [], version.id],
      } });
    });
    return { ...result };
  }

  private missingVerificationEvidence(item: WorkItem): boolean {
    const submission = item.submission!;
    const versions = submission.versions ?? [];
    if (!versions.length && !submission.evidence.files.length) return false;
    // Sessions and legacy submissions without snapshot support have no version contract.
    if (!submission.snapshotState && !versions.length) return false;
    if (submission.snapshotState !== 'complete' || !versions.length) return true;
    const read = new Set(item.verification?.reviewedVersionIds);
    return versions.some(version => !read.has(version.id)) || this.verificationVersions(item).length !== versions.length;
  }

  /** The check in [sessionId] ended. One already replaced by a newer check is dropped. */
  finishVerification(id: string, sessionId: string, result: Pick<WorkItemVerification, 'state' | 'verdict' | 'text'>): WorkItem | undefined {
    return this.write(() => {
      const current = this.items.get(id);
      if (!current?.verification || current.verification.sessionId !== sessionId || current.verification.state !== 'running') return undefined;
      if (!current.submission || current.submission.at !== current.verification.submittedAt || current.submission.id !== current.verification.submissionId) return undefined;
      if (result.verdict === 'pass' && this.missingVerificationEvidence(current)) {
        const language = this.resolveLanguage([current.title, current.description ?? ''], id);
        result = { state: result.state, verdict: 'unclear', text: taskPart(language, 'unverified') };
      }
      const stamp = now();
      const verification: WorkItemVerification = { ...current.verification, state: result.state, ...(result.verdict ? { verdict: result.verdict } : {}), ...(result.text ? { text: result.text.slice(0, WORK_ITEM_LIMITS.summary) } : {}), endedAt: stamp };
      this.record(id, { kind: 'verify', verification });
      const next = { ...current, verification, updatedAt: stamp };
      this.items.update(next);
      return next;
    });
  }

  /**
   * The first message of a conversation that starts this item: what it is, what done means, what
   * earlier conversations delivered and were told, and how to report.
   */
  brief(id: string, options?: WorkItemLanguageOptions): string {
    const item = this.get(id);
    const events = this.items.events(id);
    const language = this.resolveLanguage([item.title, item.description ?? '', ...item.criteria ?? []], id, options);
    const parts = [taskPart(language, 'head', { number: item.number, title: item.title })];
    if (item.description?.trim()) parts.push(taskPart(language, 'description', { text: item.description.trim() }));
    if (item.criteria?.length) parts.push(taskPart(language, 'criteria', { list: item.criteria.map((line, index) => `${index + 1}. ${line}`).join('\n') }));
    const prerequisites = (item.blockedBy ?? []).flatMap(other => { const found = this.items.get(other); return found ? [found] : []; });
    if (prerequisites.length) {
      parts.push(taskPart(language, 'prerequisites', { text: prerequisites.map(other => {
        const done = other.submission;
        const files = done?.evidence.files.length ? `\n${done.evidence.files.slice(0, 30).map(file => `  - ${file}`).join('\n')}` : '';
        const summary = done ? `\n  ${(done.summary.length > 1500 ? `${done.summary.slice(0, 1500)}…` : done.summary).replace(/\n/g, '\n  ')}` : '';
        return `- #${other.number} ${other.title}${summary}${files}`;
      }).join('\n') }));
    }
    const submissions = events.flatMap(event => event.kind === 'submit' ? [event.submission] : []);
    if (submissions.length) {
      parts.push(taskPart(language, 'previous', { text: submissions.slice(-3).map(entry => {
        const files = entry.evidence.files.length ? `\n${entry.evidence.files.slice(0, 30).map(file => `  - ${file}`).join('\n')}` : '';
        return `- ${entry.at.slice(0, 16).replace('T', ' ')}: ${entry.summary.length > 1500 ? `${entry.summary.slice(0, 1500)}…` : entry.summary}${files}`;
      }).join('\n') }));
    }
    const asked = new Map(events.flatMap(event => event.kind === 'question' ? [[event.question.id, event.question.text] as const] : []));
    const answers = events.flatMap(event => event.kind === 'answer' && asked.has(event.questionId) ? [`- ${asked.get(event.questionId)}\n  ${event.text}`] : []);
    if (answers.length) parts.push(taskPart(language, 'answered', { text: answers.slice(-10).join('\n') }));
    const comments = events.flatMap(event => event.kind === 'comment' ? [`- ${event.text}`] : []);
    if (comments.length) parts.push(taskPart(language, 'comments', { text: comments.slice(-10).join('\n') }));
    parts.push(taskPart(language, 'tools'));
    return parts.join('\n\n');
  }

  /** A task made from a conversation that exists already, following that conversation's title. */
  createFromSession(session: SessionTaskSource, projectId: string | undefined, options?: WorkItemLanguageOptions): WorkItem {
    return this.write(() => {
      const item = this.create({
        title: session.title.trim().slice(0, WORK_ITEM_LIMITS.title) || 'New task', status: 'doing',
        assignee: sessionAssignee(session),
        ...(projectId ? { projectId } : {}),
      }, { source: 'session', titleSessionId: session.id, originSessionId: session.id, ...options });
      this.attachSession(session.id, item.id);
      return this.get(item.id);
    });
  }

  /**
   * Before 2026-11-16 every composer conversation opened a task (docs/TASK-BOARD.md §4.3). Those go, once,
   * unless the owner or the agent did something with them: a comment, a question, an answer, a submission,
   * a rework, or a sub-task. Their conversations stay as they are, without a task. Composer tasks made since,
   * with `workItems.composerSessions` on, are the owner's choice and stay.
   */
  dropComposerItems(): void {
    if (this.store.getSetting<boolean>(COMPOSER_DROPPED_KEY, false)) return;
    this.write(() => {
      const kept = new Set(['comment', 'question', 'answer', 'submit', 'rework']);
      const stale = this.items.all().filter(item => item.source === 'composer' && item.createdAt < COMPOSER_CUTOFF
        && !this.items.hasChildren(item.id) && !this.items.events(item.id).some(event => kept.has(event.kind)));
      for (const item of stale) this.delete(item.id);
      this.store.setSetting(COMPOSER_DROPPED_KEY, true);
    });
  }

  /**
   * The task opened with the first message of a composer conversation when the owner has that on
   * (docs/TASK-BOARD.md §4.3): the one already made for `sessionId` (a retried creation), or a new one in
   * `doing` that follows the conversation's title. Called in the creation's transaction.
   */
  ensureForComposerSession(session: SessionTaskSource, text: string, projectId?: string): WorkItem {
    return this.write(() => {
      const existing = this.items.byOrigin(session.id);
      if (existing) return existing;
      const first = text.split('\n').map(line => line.trim()).find(Boolean) ?? '';
      return this.create({
        title: first.slice(0, 80).trim() || 'New task', status: 'doing',
        assignee: sessionAssignee(session),
        ...(projectId ? { projectId } : {}),
      }, { source: 'composer', titleSessionId: session.id, originSessionId: session.id });
    });
  }
}

function versionGone(error: unknown): boolean {
  return error instanceof AppError && (error.code === 'REVISION_NOT_FOUND' || error.code === 'REVISION_EXPIRED');
}
