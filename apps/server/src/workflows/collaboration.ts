import { randomUUID } from 'node:crypto';
import { z } from 'zod/v4';
import { WORKFLOW_BUDGET as limits, type Session, type WorkflowEvent, type WorkflowMessage, type WorkflowPlan, type WorkflowRun, type WorkflowStep } from '../../../../packages/contracts/src/index.js';
import { AppError, parseInput } from '../errors.js';
import { isPublicSession } from '../session-audience.js';
import type { Store } from '../store.js';
import { current } from './plan.js';
import { validatePlan } from './validation.js';

const text = z.string().trim().min(1).max(limits.messageChars);
const post = z.strictObject({ text, to: z.string().min(1).max(limits.historyPreviewChars).optional() });
const read = z.strictObject({ after: z.string().optional(), wait: z.int().min(0).max(30).optional() });
const denied = () => new AppError('AGENT_NOT_ALLOWED', 'This conversation is not an active participant in this workflow group', 403);
const owner = 'owner';

export class WorkflowBoard {
  private readonly waits = new Map<string, () => void>();
  constructor(private readonly store: Store, private readonly onChange?: (event: WorkflowEvent) => void) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS workflow_messages(
      id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
      audience TEXT NOT NULL, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS workflow_messages_run ON workflow_messages(workflow_id);
      CREATE TABLE IF NOT EXISTS workflow_drafts(
        session_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, created_at TEXT NOT NULL, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS workflow_drafts_project ON workflow_drafts(project_id,created_at);`);
  }

  close(): void { for (const wake of [...this.waits.values()]) wake(); }
  wake(run: WorkflowRun): void {
    for (const a of run.attempts) if (a.status !== 'running' || run.status !== 'running') this.waits.get(a.sessionId)?.();
  }

  draft(session: Session, args: Record<string, unknown>) {
    if (isPublicSession(session) || (session.origin && session.origin.kind !== 'flow-edit') || session.agentMemberId || session.archivedAt) throw denied();
    const plan = validatePlan(args.plan);
    if (plan.allowedPlugins?.length || plan.deliveryPlugins?.length) throw denied();
    const input = parseInput(z.string().max(limits.promptChars), args.input ?? '', 'INVALID_INPUT');
    const createdAt = new Date().toISOString();
    this.store.transaction(() => {
      this.store.db.prepare('INSERT OR REPLACE INTO workflow_drafts VALUES(?,?,?,?)')
        .run(session.id, session.projectId, createdAt, JSON.stringify({ sessionId: session.id, plan, input, createdAt }));
      this.store.db.prepare('DELETE FROM workflow_drafts WHERE session_id IN (SELECT session_id FROM workflow_drafts WHERE project_id=? ORDER BY created_at DESC,rowid DESC LIMIT -1 OFFSET ?)')
        .run(session.projectId, limits.steps);
    });
    this.onChange?.({ projectId: session.projectId, sessionId: session.id, kind: 'draft' });
    return { saved: true, started: false, name: plan.name };
  }

  consumeDraft(projectId: string, sessionId: string, createdAt: string): void {
    const result = this.store.db.prepare('DELETE FROM workflow_drafts WHERE project_id=? AND session_id=? AND created_at=?')
      .run(projectId, sessionId, createdAt);
    if (!result.changes) throw new AppError('INVALID_INPUT', 'This draft was already saved or replaced', 409);
    this.store.afterTransaction(ok => {
      if (ok) this.onChange?.({ projectId, sessionId, kind: 'draft' });
    });
  }

  forget(ids: readonly string[]): void {
    const deleted = JSON.stringify(ids);
    this.store.db.prepare('DELETE FROM workflow_drafts WHERE session_id IN (SELECT value FROM json_each(?))').run(deleted);
    this.store.db.prepare(`DELETE FROM workflow_messages WHERE EXISTS(
      SELECT 1 FROM json_each(audience) WHERE value IN (SELECT value FROM json_each(?)))`).run(deleted);
  }

  allDrafts(projects: string[]) {
    return this.store.db.prepare(`SELECT project_id, json FROM workflow_drafts
      WHERE project_id IN (SELECT value FROM json_each(?)) ORDER BY created_at DESC LIMIT ?`)
      .all(JSON.stringify(projects), limits.definitions)
      .map(row => ({ ...JSON.parse(row.json as string), projectId: row.project_id }));
  }

  drafts(projectId: string) {
    return this.store.db.prepare('SELECT json FROM workflow_drafts WHERE project_id=? ORDER BY created_at DESC').all(projectId)
      .map(row => JSON.parse(row.json as string) as { sessionId: string; plan: WorkflowPlan; input: string; createdAt: string })
      .filter(item => !this.store.isSessionDeleted(item.sessionId));
  }

  sessionDraft({ id, projectId }: Session) {
    const row = this.store.db.prepare('SELECT json FROM workflow_drafts WHERE session_id=? AND project_id=?').get(id, projectId);
    if (!row) return;
    const draft = JSON.parse(row.json as string) as { sessionId: string; plan: WorkflowPlan; input: string; createdAt: string };
    return { ...draft, projectId };
  }

  participant(run: WorkflowRun, session: Session): WorkflowStep {
    if (session.origin?.kind !== 'call' || session.origin.groupId !== run.id || run.status !== 'running' || session.archivedAt) throw denied();
    const attempt = [...current(run).values()].find(a => a.sessionId === session.id && a.status === 'running');
    const step = run.plan.steps.find(s => s.id === attempt?.stepId);
    if (!attempt || !step || !this.store.listActiveRuns(session.id).some(r => r.commandId === attempt.commandId)) throw denied();
    return step;
  }

  messages(id: string, sessionId?: string): WorkflowMessage[] {
    return this.store.db.prepare(`SELECT json FROM workflow_messages WHERE workflow_id=?
      AND (? IS NULL OR EXISTS(SELECT 1 FROM json_each(audience) WHERE value=?)) ORDER BY rowid`)
      .all(id, sessionId ?? null, sessionId ?? null).map(row => JSON.parse(row.json as string) as WorkflowMessage);
  }

  send(run: WorkflowRun, data: unknown, sender?: WorkflowStep): WorkflowMessage {
    const { text, to } = parseInput(post, data, 'INVALID_INPUT');
    if (run.status !== 'running' || (sender && !sender.group)) throw denied();
    // The audience is fixed when sent. A replacement participant cannot inherit an earlier private message.
    const live = current(run);
    const targets = run.plan.steps.filter(step => step.group && (!to || step.id === to) && (!sender || step.group === sender.group));
    const recipients = targets.map(s => live.get(s.id)).filter(a => a?.status === 'running').map(a => a!.sessionId);
    if (!recipients.length) throw new AppError('INVALID_INPUT', 'No active workflow recipient in scope', 409);
    const message: WorkflowMessage = { id: randomUUID(), text, from: sender?.id ?? owner, to, createdAt: new Date().toISOString() };
    if (sender) recipients.push(live.get(sender.id)!.sessionId);
    if (this.messages(run.id).length >= limits.messages) throw new AppError('CALL_LIMIT', 'Workflow message budget reached', 429);
    this.store.db.prepare('INSERT INTO workflow_messages VALUES(?,?,?,?)').run(message.id, run.id, JSON.stringify(recipients), JSON.stringify(message));
    for (const id of recipients) this.waits.get(id)?.();
    this.onChange?.({ projectId: run.projectId, runId: run.id, ...(run.sessionId ? { sessionId: run.sessionId } : {}), kind: 'message' });
    return message;
  }

  async exchange(get: () => WorkflowRun, session: Session, data: Record<string, unknown>, signal?: AbortSignal) {
    const run = get();
    const sender = this.participant(run, session);
    if (!sender.group) throw denied();
    if (data.text !== undefined) return { message: this.send(run, data, sender) };
    const { after, wait } = parseInput(read, data, 'INVALID_INPUT');
    const page = () => {
      const all = this.messages(run.id, session.id);
      return after ? all.slice(all.findIndex(m => m.id === after) + 1) : all;
    };
    if (wait && !page().length && !signal?.aborted) {
      if (this.waits.has(session.id)) throw new AppError('CALL_BUSY', 'Already waiting for a message', 409);
      await new Promise<void>(resolve => {
        const finish = () => {
          this.waits.delete(session.id);
          clearTimeout(timer);
          signal?.removeEventListener('abort', finish);
          resolve();
        };
        const timer = setTimeout(finish, wait * 1000);
        this.waits.set(session.id, finish);
        signal?.addEventListener('abort', finish, { once: true });
      });
      this.participant(get(), session);
    }
    return { messages: page() };
  }
}
