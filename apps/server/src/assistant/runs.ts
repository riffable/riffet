import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { ASSISTANT_BUDGET, TEAM_BUDGET, type MemoryReport, type AppSettings, type AssistantChoice, type AssistantJob, type AssistantRunSummary, type AssistantRunUsage, type NativeBackendCatalogEntry, type Project, type Session, type SessionOrigin } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import { assistantRunBrief } from '../prompts/index.js';
import type { Store } from '../store.js';
import { LEGACY_DEFAULT_MEMBER_ID } from './team.js';
import type { ConsolidationBatch } from './consolidation.js';
import { executionOfLifecycle, lifecycleOf } from '../store/run-lifecycle.js';

/*
 * The team members' background runs (docs/ASSISTANT.md §7.1, docs/TEAM.md): short conversations in a member's
 * project that do one piece of work while the owner is away and end with `run_report`. What a run found and
 * where it goes are written together, so a restart can at most repeat a push, never a run or a note.
 */

export type RunOutcome = 'silent' | 'tell' | 'ask';
type RunState = 'queued' | 'running' | 'done' | 'failed';

export interface AssistantRun {
  id: string;
  /** Owning team member id (`default` when omitted on legacy records). */
  memberId?: string;
  job: AssistantJob;
  /** One run per key: the same stop of a task, change of a delegation or night's consolidation starts nothing new. */
  key: string;
  state: RunState;
  /** The task (`supervise`) or delegation (`delegation`) it is about. */
  subject?: string;
  /** The brief's values; the text is rendered at launch. */
  brief: Record<string, string | number>;
  memoryBatch?: ConsolidationBatch;
  memoryAttempt?: number;
  memoryResult?: MemoryReport['result'];
  sessionId?: string;
  /** Conversation where a `tell`/`ask` notice and push were delivered; when equal to `sessionId`, the run stays unarchived. */
  noticeSessionId?: string;
  outcome?: RunOutcome;
  text?: string;
  /** An `ask` that reached a device, or found none to reach. */
  pushed?: boolean;
  error?: string;
  createdAt: string;
  /** When its conversation was opened: what the daily limit counts. */
  startedAt?: string;
  endedAt?: string;
  /** Time spent waiting for the owner to finish starting the Agent does not consume its run budget. */
  setupWaitAt?: number;
  setupWaitMs?: number;
  /** When the owner's answer to its question reopened it; its time limit counts from here. */
  reopenedAt?: string;
}

export interface AssistantRunMemberTarget {
  memberId: string;
  project: Project;
  choice: AssistantChoice | undefined;
  dailyRuns: number;
}

export interface AssistantRunsDeps {
  store: Store;
  settings(): AppSettings;
  backends(): Promise<NativeBackendCatalogEntry[]>;
  /** Resolves per-member execution context (project, backend/model, daily budget). */
  resolveMember(memberId: string, backends: readonly NativeBackendCatalogEntry[]): AssistantRunMemberTarget | undefined;
  /** Resolves the preferred active private conversation of [memberId] for notices and pushes, if any. */
  noticeSessionOf?(memberId: string): string | undefined;
  /** Daily background run budget for [memberId]. */
  dailyLimit?(memberId: string): number;
  /** Sum of daily background run budgets across active members (0 when team is empty). */
  totalDailyLimit?(): number;
  /** Opens the run's conversation; the same ids return the one an earlier try made. */
  start(body: { projectId: string; agentMemberId?: string; backendId: string; backendProfileId?: string; model?: string; approval: string; title: string }, text: string, origin: SessionOrigin, ids: { sessionId: string; commandId: string }): Promise<Session>;
  archive(sessionId: string): Promise<void> | void;
  remove(sessionId: string): Promise<void> | void;
  /** In the report's write: the supervised task goes to the inbox's 推不动. */
  markStuck(workItemId: string, note: string): void;
  /** In the report's write: a notice in the main conversation's list, which clients show. */
  notice(sessionId: string, body: string): void;
  /** After the write: an alert on the owner's phone; true when a device took it or none could. */
  push(sessionId: string, body: string, key: string): Promise<boolean>;
  /** Asked as a queued run's turn comes: false when its switch went off or what it was for has moved on, and it ends unstarted. */
  wanted?(run: AssistantRun): boolean;
  /** Applies a checked report and confirms its source progress in the receipt transaction. */
  completeMemory?(run: AssistantRun, report: MemoryReport): void;
  renderMemory?(batch: ConsolidationBatch): string;
  /**
   * The run's conversation asked the owner with `ask_user` and waits for the answer (docs/TASK-BOARD.md §7): it is not
   * archived when the run ends, and an `ask` report adds no notice or push of its own, the question being both.
   */
  waitsOnOwner?(sessionId: string): boolean;
}

const ACTIVE: ReadonlySet<Session['state']> = new Set(['starting', 'running', 'cancelling']);
/** A run that failed may be tried again under the same key after this long. */
const RETRY_AFTER_MS = 60 * 60_000;
/** A run still going after this long is stopped: nobody is waiting on it, and it must not hold a slot forever. */
const RUN_LIMIT_MS = 30 * 60_000;
/** Background runs never stop to ask: a tool that would need a permission is refused instead. */
const RUN_APPROVAL = 'dontAsk';
const STARTUP_SWEEP_MS = 10_000;
const DAY_MS = 24 * 60 * 60_000;
/** The window `usage` reports. */
const USAGE_DAYS = 7;
const TITLES: Record<AssistantJob, string> = { supervise: '跟进', consolidate: '记忆整理', delegation: '委托' };

/** Compact, safe summary of a background run for the workbench UI (no raw payloads or prompt templates). */
export function summarizeAssistantRun(run: AssistantRun, hasSession?: (sessionId: string) => boolean): AssistantRunSummary {
  const goal = typeof run.brief.goal === 'string' ? run.brief.goal.trim() : '';
  const firstSentence = goal.split(/[。\n!?！？]/, 1)[0]?.trim() ?? '';
  const fallback = run.job === 'consolidate'
    ? '记忆整理'
    : run.job === 'supervise'
      ? (typeof run.brief.title === 'string' && run.brief.title.trim() ? run.brief.title.trim() : '任务跟进')
      : '后台委托';
  const title = (firstSentence || fallback).slice(0, 64);
  const sessionId = run.sessionId && (!hasSession || hasSession(run.sessionId)) ? run.sessionId : undefined;
  return {
    id: run.id,
    ...(run.memberId ? { memberId: run.memberId } : {}),
    job: run.job,
    state: run.state,
    ...(run.outcome ? { outcome: run.outcome } : {}),
    title,
    ...(run.text ? { text: run.text } : {}),
    ...(run.error ? { error: run.error } : {}),
    ...(sessionId ? { sessionId } : {}),
    createdAt: run.createdAt,
    ...(run.startedAt ? { startedAt: run.startedAt } : {}),
    ...(run.endedAt ? { endedAt: run.endedAt } : {}),
  };
}

export class AssistantRuns {
  private readonly db: DatabaseSync;
  private pumping = false;
  private sweepTimer?: NodeJS.Timeout;
  private readonly finishing = new Set<string>();

  constructor(private readonly deps: AssistantRunsDeps) {
    this.db = deps.store.db;
    this.db.exec(`CREATE TABLE IF NOT EXISTS assistant_runs (
        id TEXT PRIMARY KEY, key TEXT NOT NULL UNIQUE, state TEXT NOT NULL, session_id TEXT, created_at INTEGER NOT NULL, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS assistant_runs_state ON assistant_runs(state, created_at);
      CREATE INDEX IF NOT EXISTS assistant_runs_session ON assistant_runs(session_id);
      CREATE INDEX IF NOT EXISTS assistant_runs_memory ON assistant_runs(json_extract(json,'$.memberId'),created_at)
        WHERE json_extract(json,'$.job')='consolidate';
      CREATE TABLE IF NOT EXISTS assistant_pending (
        id INTEGER PRIMARY KEY, run_id TEXT, member_id TEXT NOT NULL DEFAULT 'default', text TEXT NOT NULL, created_at INTEGER NOT NULL, offered_at INTEGER);`);
    const columns = this.db.prepare('PRAGMA table_info(assistant_pending)').all() as Array<{ name: string }>;
    if (!columns.some(column => column.name === 'member_id')) {
      this.db.exec(`ALTER TABLE assistant_pending ADD COLUMN member_id TEXT NOT NULL DEFAULT '${LEGACY_DEFAULT_MEMBER_ID}'`);
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS assistant_pending_member ON assistant_pending(member_id, id);');
  }

  // ---- Records ---------------------------------------------------------------------------------

  private write(run: AssistantRun): void {
    this.db.prepare('INSERT INTO assistant_runs(id,key,state,session_id,created_at,json) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET key=excluded.key,state=excluded.state,session_id=excluded.session_id,json=excluded.json')
      .run(run.id, run.key, run.state, run.sessionId ?? null, Date.parse(run.createdAt), JSON.stringify(run));
  }
  private parse(row: unknown): AssistantRun | undefined {
    if (!row) return undefined;
    const parsed = JSON.parse((row as { json: string }).json) as AssistantRun;
    return { memberId: LEGACY_DEFAULT_MEMBER_ID, ...parsed };
  }
  private ownerOf(run: Pick<AssistantRun, 'memberId'>): string {
    return run.memberId || LEGACY_DEFAULT_MEMBER_ID;
  }
  get(id: string): AssistantRun | undefined { return this.parse(this.db.prepare('SELECT json FROM assistant_runs WHERE id=?').get(id)); }
  private byKey(key: string): AssistantRun | undefined { return this.parse(this.db.prepare('SELECT json FROM assistant_runs WHERE key=?').get(key)); }
  /**
   * The owner answered the question the run's conversation asked: the run goes on in that conversation, reporting
   * again, and ends (and is archived) as any run does when it stops. Its slot counts against nothing new.
   */
  reopen(sessionId: string): void {
    const run = this.bySession(sessionId);
    if (!run || run.job === 'consolidate' || run.state === 'running' || run.state === 'queued') return;
    const { outcome: _outcome, text: _text, pushed: _pushed, error: _error, endedAt: _endedAt, noticeSessionId: _noticeSessionId, ...rest } = run;
    this.write({ ...rest, state: 'running', reopenedAt: new Date().toISOString() });
  }

  bySession(sessionId: string): AssistantRun | undefined { return this.parse(this.db.prepare('SELECT json FROM assistant_runs WHERE session_id=?').get(sessionId)); }
  private inState(state: RunState): AssistantRun[] { return this.db.prepare('SELECT json FROM assistant_runs WHERE state=? ORDER BY created_at').all(state).map(row => this.parse(row)!); }
  /** The latest runs, newest first. */
  recent(limit = 20, memberId?: string): AssistantRun[] {
    if (!memberId) {
      return this.db.prepare('SELECT json FROM assistant_runs ORDER BY created_at DESC LIMIT ?').all(limit).map(row => this.parse(row)!);
    }
    return this.db.prepare("SELECT json FROM assistant_runs WHERE COALESCE(json_extract(json,'$.memberId'), ?) = ? ORDER BY created_at DESC LIMIT ?").all(LEGACY_DEFAULT_MEMBER_ID, memberId, limit).map(row => this.parse(row)!);
  }

  private hasSession(sessionId: string | undefined): boolean {
    return Boolean(sessionId && this.deps.store.findSession(sessionId));
  }

  /** Latest runs summarized for the UI, omitting any `sessionId` whose conversation does not exist. */
  recentSummaries(limit = 20, memberId?: string): AssistantRunSummary[] {
    return this.recent(limit, memberId).map(run => this.summary(run));
  }

  latestConsolidation(memberId: string) {
    const run = this.parse(this.db.prepare(`SELECT json FROM assistant_runs
      WHERE (json_extract(json,'$.memberId')=? OR (?='default' AND json_extract(json,'$.memberId') IS NULL))
        AND json_extract(json,'$.job')='consolidate' ORDER BY created_at DESC,rowid DESC LIMIT 1`).get(memberId, memberId));
    return run ? { ...this.summary(run), attempt: run.memoryAttempt } : undefined;
  }

  private summary(run: AssistantRun): AssistantRunSummary {
    const summary = summarizeAssistantRun(run, id => this.hasSession(id));
    const sources = run.memoryBatch?.sources;
    if (!sources) return summary;
    const session = run.sessionId ? this.deps.store.findSession(run.sessionId) : undefined;
    const usage = session ? this.db.prepare(`SELECT SUM(COALESCE(input_tokens,0)+COALESCE(cache_read_tokens,0)+COALESCE(cache_write_tokens,0)+COALESCE(output_tokens,0)) AS tokens
      FROM usage_steps WHERE session_id=? AND suppressed_by IS NULL`).get(session.id) as { tokens: number | null } : undefined;
    return { ...summary, memory: {
      ...(run.memoryResult ? { result: run.memoryResult } : {}),
      messages: new Set(sources.map(source => JSON.stringify([source.sessionId, source.messageId]))).size,
      sessions: new Set(sources.map(source => source.sessionId)).size,
      ...(session?.model ? { model: session.model } : {}),
      ...(usage?.tokens != null ? { tokens: usage.tokens } : {}),
    } };
  }

  atLimit(memberId: string): boolean { return this.startedSince(Date.now() - DAY_MS, memberId) >= this.limit(memberId); }

  /** Whether [session] is one of these runs: it is not the main conversation, and nothing is pushed for it. */
  static isRun(session: Pick<Session, 'origin'>): boolean { return session.origin?.kind === 'assistant'; }

  // ---- Starting --------------------------------------------------------------------------------

  /**
   * Queues a run unless one already has [key]. A failed one is tried again after an hour; anything else under
   * the key means this piece of work is done or under way. Returns the run, new or not.
   */
  enqueue(job: AssistantJob, key: string, brief: Record<string, string | number>, subject: string | undefined, memberId: string, memory?: { batch: ConsolidationBatch; attempt: number }): AssistantRun {
    if (!memberId) throw new AppError('INVALID_ARGUMENT', 'memberId is required');
    const existing = this.byKey(key);
    if (existing && !(existing.state === 'failed' && Date.now() - Date.parse(existing.endedAt ?? existing.createdAt) > RETRY_AFTER_MS)) return existing;
    const run: AssistantRun = { id: existing?.id ?? randomUUID(), memberId, job, key, state: 'queued', brief, ...(memory ? { memoryBatch: memory.batch, memoryAttempt: memory.attempt } : {}), ...(subject ? { subject } : {}), createdAt: new Date().toISOString() };
    // A retry keeps the id but not the old conversation: it starts a new one.
    this.write(run);
    this.deps.store.afterTransaction(committed => { if (committed) void this.pump(); });
    return run;
  }

  /** Whether a run was ever queued under [key]. */
  has(key: string): boolean { return Boolean(this.byKey(key)); }

  /** Whether a run of [job] about [subject] is waiting or going. */
  pending(job: AssistantJob, subject: string): boolean {
    return [...this.inState('queued'), ...this.inState('running')].some(run => run.job === job && run.subject === subject);
  }

  /** How many runs of [job] about [subject] are waiting or going. */
  pendingCount(job: AssistantJob, subject: string): number {
    return [...this.inState('queued'), ...this.inState('running')].filter(run => run.job === job && run.subject === subject).length;
  }

  /** Starts queued runs while there is global and per-member concurrency/daily-budget room. */
  async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (true) {
        const running = this.inState('running');
        if (running.length >= TEAM_BUDGET.concurrentRuns) break;
        const queued = this.inState('queued');
        if (!queued.length) break;
        const runningByMember = new Map<string, number>();
        for (const active of running) {
          if (active.outcome) continue;
          const owner = this.ownerOf(active);
          runningByMember.set(owner, (runningByMember.get(owner) ?? 0) + 1);
        }
        const since = Date.now() - DAY_MS;
        let launched = false;
        for (const next of queued) {
          if (this.deps.wanted && !this.deps.wanted(next)) {
            this.write({ ...next, state: 'done', ...(next.memoryBatch ? {} : { outcome: 'silent' as const }), error: 'No longer needed', endedAt: new Date().toISOString() });
            launched = true;
            break;
          }
          const owner = this.ownerOf(next);
          if ((runningByMember.get(owner) ?? 0) >= TEAM_BUDGET.memberConcurrentRuns) continue;
          if (this.startedSince(since, owner) >= this.limit(owner)) continue;
          await this.launch(next);
          launched = true;
          break;
        }
        if (!launched) break;
      }
    } finally { this.pumping = false; }
  }

  private limit(memberId: string): number {
    return this.deps.dailyLimit?.(memberId) ?? ASSISTANT_BUDGET.dailyRuns;
  }

  private startedSince(at: number, memberId?: string): number {
    const iso = new Date(at).toISOString();
    if (!memberId) {
      return (this.db.prepare("SELECT COUNT(*) AS n FROM assistant_runs WHERE json_extract(json,'$.startedAt') >= ?").get(iso) as { n: number }).n;
    }
    return (this.db.prepare("SELECT COUNT(*) AS n FROM assistant_runs WHERE json_extract(json,'$.startedAt') >= ? AND COALESCE(json_extract(json,'$.memberId'), ?) = ?").get(iso, LEGACY_DEFAULT_MEMBER_ID, memberId) as { n: number }).n;
  }

  /** What the background runs cost lately, for the settings or member page. Tokens are what their conversations reported. */
  usage(memberId?: string): AssistantRunUsage {
    const since = new Date(Date.now() - USAGE_DAYS * DAY_MS).toISOString();
    const filter = memberId ? " AND COALESCE(json_extract(r.json,'$.memberId'), ?) = ?" : '';
    const params = memberId ? [since, LEGACY_DEFAULT_MEMBER_ID, memberId] : [since];
    const rows = this.db.prepare(`SELECT job, COUNT(*) AS runs, COALESCE(SUM(tokens),0) AS tokens FROM (
        SELECT json_extract(r.json,'$.job') AS job, (SELECT SUM(COALESCE(u.input_tokens,0)+COALESCE(u.cache_read_tokens,0)+COALESCE(u.cache_write_tokens,0)+COALESCE(u.output_tokens,0))
          FROM usage_steps u WHERE u.session_id = r.session_id AND u.suppressed_by IS NULL) AS tokens
        FROM assistant_runs r WHERE json_extract(r.json,'$.startedAt') >= ?${filter}) GROUP BY job`).all(...params) as Array<{ job: AssistantJob; runs: number; tokens: number }>;
    const waiting = memberId ? this.inState('queued').filter(run => this.ownerOf(run) === memberId).length : this.inState('queued').length;
    const limit = memberId ? this.limit(memberId) : (this.deps.totalDailyLimit?.() ?? 0);
    return { days: USAGE_DAYS, jobs: rows, started: this.startedSince(Date.now() - DAY_MS, memberId), limit, waiting };
  }

  private resolveNoticeSession(memberId: string, override?: string): string | undefined {
    return override ?? this.deps.noticeSessionOf?.(memberId);
  }

  private async launch(run: AssistantRun): Promise<void> {
    const ids = { sessionId: run.sessionId ?? `assistant-run-${run.id}-${randomUUID().slice(0, 8)}`, commandId: `assistant-run-${run.id}` };
    // The conversation's id is written first, so a restart during the launch finds the same one.
    this.write({ ...run, state: 'running', sessionId: ids.sessionId, ...(!run.memoryBatch ? { startedAt: run.startedAt ?? new Date().toISOString() } : {}) });
    try {
      const owner = this.ownerOf(run);
      const backends = await this.deps.backends();
      if (run.memoryBatch && this.deps.wanted && !this.deps.wanted(run)) {
        this.fail(run.id, 'Memory sources or settings changed before launch');
        return;
      }
      const target = this.deps.resolveMember(owner, backends);
      if (!target) throw new AppError('TEAM_MEMBER_NOT_FOUND', `Team member ${owner} is unavailable`);
      const choice = target.choice;
      if (!choice) throw new AppError('ASSISTANT_UNAVAILABLE', 'No agent can run this member');
      const project = target.project;
      const brief = run.memoryBatch && this.deps.renderMemory
        ? { ...run.brief, messages: this.deps.renderMemory(run.memoryBatch) }
        : run.brief;
      if (run.memoryBatch) this.write({ ...run, state: 'running', sessionId: ids.sessionId, startedAt: run.startedAt ?? new Date().toISOString() });
      await this.deps.start(
        { projectId: project.id, agentMemberId: owner, backendId: choice.backendId, ...(choice.profileId ? { backendProfileId: choice.profileId } : {}), ...(choice.model ? { model: choice.model } : {}), approval: RUN_APPROVAL, title: TITLES[run.job] },
        assistantRunBrief(run.job, brief),
        { kind: 'assistant', job: run.job, assistantRunId: run.id },
        ids,
      );
    } catch (error) {
      this.fail(run.id, error instanceof Error ? error.message : String(error));
    }
  }

  private fail(id: string, error: string): void {
    const run = this.get(id);
    if (!run || run.state === 'done' || run.state === 'failed') return;
    // Drop a pre-allocated sessionId if launch failed before the conversation was persisted.
    const sessionId = this.hasSession(run.sessionId) ? run.sessionId : undefined;
    const { sessionId: _dropped, ...rest } = run;
    this.write({ ...rest, ...(sessionId ? { sessionId } : {}), state: 'failed', error: error.slice(0, 2000), endedAt: new Date().toISOString() });
  }

  // ---- Reporting -------------------------------------------------------------------------------

  /**
   * `run_report` from the run's conversation. The outcome and where it goes are one write; a second report of
   * the same run returns the first. The push, for `ask`, follows the write.
   */
  report(sessionId: string, outcome: RunOutcome, text: string | undefined, targetSessionOverride?: string, memory?: MemoryReport): AssistantRun {
    const run = this.bySession(sessionId);
    if (!run) throw new AppError('NOT_A_RUN', 'run_report is for background runs');
    if (run.memoryResult || (run.job !== 'consolidate' && run.outcome)) return run;
    if (run.job === 'consolidate') {
      if (outcome !== 'silent') throw new AppError('INVALID_ARGUMENT', 'Memory consolidation reports use silent');
      if (!run.memoryBatch || !this.deps.completeMemory || !memory || !['updated', 'unchanged'].includes(memory.result)) {
        throw new AppError('INVALID_ARGUMENT', 'A memory batch requires an explicit result');
      }
      const session = this.deps.store.findSession(sessionId);
      const command = this.deps.store.findRunByCommand(sessionId, `assistant-run-${run.id}`);
      const life = command && lifecycleOf(command);
      const execution = life && executionOfLifecycle(life);
      if (run.state !== 'running' || !session || session.archivedAt || ['cancelling', 'archived'].includes(session.state)
        || !command || ['cancelled', 'failed', 'interrupted'].includes(command.state)
        || execution?.kind === 'unresolved' || (execution?.kind === 'running' && execution.stopUnconfirmed)
        || (execution?.kind === 'settled' && execution.outcome !== 'completed')) {
        throw new AppError('MEMORY_BATCH_CLOSED', 'This memory batch can no longer report', 409);
      }
    } else if (memory) throw new AppError('INVALID_ARGUMENT', 'A memory result requires a consolidation run');
    if (outcome !== 'silent' && !text?.trim()) throw new AppError('INVALID_ARGUMENT', 'text is required unless the outcome is silent');
    const clean = memory ? undefined : text?.trim().slice(0, 2000);
    const owner = this.ownerOf(run);
    // Asked with `ask_user`: the question in the inbox is the notice and the push.
    const asked = outcome === 'ask' && Boolean(this.deps.waitsOnOwner?.(sessionId));
    const needsTargetSession = Boolean(clean) && (outcome === 'tell' || (outcome === 'ask' && !asked));
    const noticeSessionId = needsTargetSession ? (this.resolveNoticeSession(owner, targetSessionOverride) ?? sessionId) : undefined;
    const reported: AssistantRun = {
      ...run,
      outcome,
      ...(memory ? { memoryResult: memory.result } : {}),
      ...(clean ? { text: clean } : {}),
      ...(noticeSessionId ? { noticeSessionId } : {}),
      ...(outcome === 'ask' && !asked ? { pushed: false } : {}),
    };
    this.deps.store.transaction(() => {
      if (memory) this.deps.completeMemory!(run, memory);
      this.write(reported);
      if (outcome === 'silent' || !clean) return;
      if (outcome === 'ask' && run.job === 'supervise' && run.subject) { this.deps.markStuck(run.subject, clean); return; }
      if (outcome === 'ask' && asked) return;
      this.addPending(run.id, clean, owner);
      if (noticeSessionId) this.deps.notice(noticeSessionId, clean);
    });
    if (outcome === 'ask' && !asked && noticeSessionId) void this.deliverPush(reported, noticeSessionId);
    return reported;
  }

  private async deliverPush(run: AssistantRun, targetSessionId: string | undefined): Promise<void> {
    if (!targetSessionId || !run.text) return;
    let pushed = false;
    try { pushed = await this.deps.push(targetSessionId, run.text, `assistant-run-${run.id}`); } catch { pushed = false; }
    // The server may have closed while the push was out; the next start pushes it again.
    try {
      const current = this.get(run.id);
      if (current && pushed) this.write({ ...current, pushed: true });
    } catch { /* closed */ }
  }

  // ---- Ending ----------------------------------------------------------------------------------

  /** Follows the runs' conversations: one that stops ends its run. Returns the way to stop. */
  watch(): () => void {
    const off = this.deps.store.onSessionState((session, from) => {
      if (!AssistantRuns.isRun(session) || (ACTIVE.has(session.state) && from !== 'waiting')) return;
      if (!ACTIVE.has(from) && from !== 'waiting' && session.state !== 'waiting') return;
      // Never inside the write that made the change: ending a run archives its conversation.
      setImmediate(() => { void this.finish(session.id); });
    });
    this.sweepTimer = setInterval(() => { void this.sweep(); }, 60_000);
    this.sweepTimer.unref?.();
    // The first look waits for the rest of the server to come up: backends, pushes, the conversations' own recovery.
    const first = setTimeout(() => { void this.sweep(); }, STARTUP_SWEEP_MS);
    first.unref?.();
    return () => { off(); clearTimeout(first); if (this.sweepTimer) clearInterval(this.sweepTimer); };
  }

  private async finish(sessionId: string): Promise<void> {
    let run = this.bySession(sessionId);
    if (!run || run.state !== 'running' || this.finishing.has(run.id)) return;
    let session: Session | undefined;
    try { session = this.deps.store.getSession(sessionId); } catch { session = undefined; }
    if (session) {
      run = this.trackSetupWait(run, session);
      if (run.setupWaitAt !== undefined || !this.settled(session)) return;
    }
    this.finishing.add(run.id);
    try {
      // A run that never reported has nothing to say; one that stopped on a question it may not ask, or on an
      // error, failed.
      const failed = !run.outcome && (!session || session.state === 'failed' || session.state === 'waiting' || Boolean(run.memoryBatch));
      const error = failed
        ? session?.error ?? (session?.state === 'waiting' ? 'Stopped on a prompt nobody answers'
          : run.memoryBatch ? 'Memory batch ended without a report' : 'Its conversation is gone')
        : undefined;
      this.write({ ...run, state: failed ? 'failed' : 'done', ...(run.outcome || run.memoryBatch ? {} : { outcome: 'silent' as const }),
        ...(error ? { error } : {}), endedAt: new Date().toISOString() });
      const keepForNotice = run.noticeSessionId === sessionId;
      if (session && !session.archivedAt && !keepForNotice && !this.deps.waitsOnOwner?.(sessionId)) { try { await this.deps.archive(sessionId); } catch { /* the next sweep */ } }
    } finally { this.finishing.delete(run.id); }
    await this.prune();
    void this.pump();
  }

  /** Retain the same conversation and queued input across a setup prompt, including after a restart. */
  private trackSetupWait(run: AssistantRun, session: Session): AssistantRun {
    // The background task's first input is still on our side of the send fence. Its CLI
    // therefore needs the owner before the job can run. Both facts survive a server restart.
    const first = session.state === 'waiting' ? this.deps.store.findRunByCommand(session.id, `assistant-run-${run.id}`) : undefined;
    const delivery = first?.native?.delivery;
    const life = first && lifecycleOf(first);
    const waiting = life ? life.ingress.kind === 'queued' || life.ingress.kind === 'preparing' : delivery === 'queued' || delivery === 'preparing';
    if (waiting === (run.setupWaitAt !== undefined)) return run;
    const now = Date.now();
    const updated = waiting ? { ...run, setupWaitAt: now } : {
      ...run, setupWaitAt: undefined, setupWaitMs: (run.setupWaitMs ?? 0) + Math.max(0, now - run.setupWaitAt!),
    };
    this.deps.store.transaction(() => {
      this.write(updated);
      if (waiting) this.deps.notice(session.id, '后台任务正在等待你处理 Agent 的启动设置。');
    });
    return updated;
  }

  /**
   * The run's work is over: its turns all ended, not just the conversation's state, which passes through `idle` while
   * its CLI starts. One that stopped on a prompt nobody answers is over too.
   */
  private settled(session: Session): boolean {
    if (session.state === 'waiting') return true;
    if (ACTIVE.has(session.state)) return false;
    const runs = this.deps.store.listRuns(session.id);
    return runs.length > 0 && this.deps.store.listActiveRuns(session.id).length === 0 && runs.every(run => {
      const legacy = ['completed', 'failed', 'cancelled', 'interrupted'].includes(run.state);
      const life = lifecycleOf(run);
      const execution = life && executionOfLifecycle(life);
      return life ? !(['queued', 'preparing', 'fenced'].includes(life.ingress.kind) || execution?.kind === 'running' || (life.role === 'steer' && Boolean(life.target.open))) : legacy;
    });
  }

  /**
   * After a restart and once a minute: runs whose conversation stopped while nobody watched end now, an `ask`
   * whose push did not go out is pushed, and a run going far too long is ended.
   */
  async sweep(): Promise<void> {
    for (const { id } of this.inState('running')) {
      // Finishing an earlier conversation yields; the next job may have reported or ended since.
      const run = this.get(id);
      if (run?.state !== 'running') continue;
      if (!run.sessionId) { this.fail(run.id, 'Never started'); continue; }
      let session: Session | undefined;
      try { session = this.deps.store.getSession(run.sessionId); } catch { session = undefined; }
      if (!session) {
        // Written as running before its conversation was made: the launch did not finish.
        if (run.memoryBatch && this.deps.store.deletedSession(run.sessionId)) { this.fail(run.id, 'Its conversation was deleted'); }
        else if (Date.now() - Date.parse(run.createdAt) > 60_000) { this.write({ ...run, state: 'queued' }); }
        continue;
      }
      const current = this.trackSetupWait(run, session);
      if (current.setupWaitAt !== undefined) continue;
      if (this.settled(session)) await this.finish(run.sessionId);
      else if (Date.now() - Date.parse(current.reopenedAt ?? session.createdAt) - (current.setupWaitMs ?? 0) > RUN_LIMIT_MS) {
        this.fail(run.id, 'Took too long');
        const keepForNotice = current.noticeSessionId === run.sessionId;
        if (!keepForNotice && !this.deps.waitsOnOwner?.(run.sessionId)) {
          try { await this.deps.archive(run.sessionId); } catch { /* the next sweep */ }
        }
      }
    }
    for (const run of this.db.prepare("SELECT json FROM assistant_runs WHERE json LIKE '%\"pushed\":false%'").all().map(row => this.parse(row)!)) {
      if (run.outcome !== 'ask' || run.pushed !== false) continue;
      if (Date.now() - Date.parse(run.createdAt) > USAGE_DAYS * DAY_MS) {
        this.write({ ...run, pushed: true });
        continue;
      }
      await this.deliverPush(run, run.noticeSessionId ?? this.resolveNoticeSession(this.ownerOf(run)) ?? run.sessionId);
    }
    void this.pump();
  }

  /** Keeps the newest finished records; the rest go with their conversations. */
  private async prune(): Promise<void> {
    const old = this.db.prepare("SELECT json FROM assistant_runs WHERE state IN ('done','failed') ORDER BY created_at DESC LIMIT -1 OFFSET ?").all(ASSISTANT_BUDGET.keptRuns).map(row => this.parse(row)!);
    for (const run of old) {
      if (run.sessionId) { try { await this.deps.remove(run.sessionId); } catch { continue; } }
      this.db.prepare('DELETE FROM assistant_runs WHERE id=?').run(run.id);
    }
  }

  // ---- Pending notes per member's main conversation (§7.1) -------------------------------------

  /** A note the member's main conversation is told at the owner's next message. Past the budget the oldest goes. */
  addPending(runId: string | undefined, text: string, memberId: string): void {
    if (!memberId) throw new AppError('INVALID_ARGUMENT', 'memberId is required');
    this.db.prepare('INSERT INTO assistant_pending(run_id,member_id,text,created_at) VALUES(?,?,?,?)').run(runId ?? null, memberId, text, Date.now());
    this.db.prepare('DELETE FROM assistant_pending WHERE member_id=? AND id NOT IN (SELECT id FROM assistant_pending WHERE member_id=? ORDER BY id DESC LIMIT ?)').run(memberId, memberId, ASSISTANT_BUDGET.pendingNotices);
  }

  /** The notes not yet carried by a turn that ended well for [memberId], oldest first; they are marked as offered. */
  offerPending(memberId: string): Array<{ text: string; at: number }> {
    if (!memberId) throw new AppError('INVALID_ARGUMENT', 'memberId is required');
    const rows = this.db.prepare('SELECT id, text, created_at AS at FROM assistant_pending WHERE member_id=? ORDER BY id').all(memberId) as Array<{ id: number; text: string; at: number }>;
    if (rows.length) this.db.prepare('UPDATE assistant_pending SET offered_at=? WHERE member_id=? AND offered_at IS NULL').run(Date.now(), memberId);
    return rows.map(({ text, at }) => ({ text, at }));
  }

  /** The turn that carried the offered notes ended: well, and they are gone; otherwise the next message carries them again. */
  settlePending(delivered: boolean, memberId: string): void {
    if (!memberId) throw new AppError('INVALID_ARGUMENT', 'memberId is required');
    if (delivered) this.db.prepare('DELETE FROM assistant_pending WHERE member_id=? AND offered_at IS NOT NULL').run(memberId);
    else this.db.prepare('UPDATE assistant_pending SET offered_at=NULL WHERE member_id=?').run(memberId);
  }

  /** Drops any queued pending notes for a deleted member. */
  clearPending(memberId: string): void {
    this.db.prepare('DELETE FROM assistant_pending WHERE member_id=?').run(memberId);
  }
}
