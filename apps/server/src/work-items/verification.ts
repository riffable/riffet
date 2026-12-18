import { AGENT_CALL_BUDGET, type NativeBackendId, type Run, type Session, type WorkItem, type WorkItemVerification } from '../../../../packages/contracts/src/index.js';
import { completedRun, endedRun, settleTurnAnswer } from '../native/run-settlement.js';
import { taskVerifyBrief } from '../prompts/index.js';
import type { Store } from '../store.js';
import type { WorkItemService } from './service.js';

/*
 * 核验 (docs/TASK-BOARD.md §6.1): when a task's conversation submits, the Agent set as 核验 checks the work read-only,
 * as a call made on behalf of that conversation. Its answer goes on the task for the owner (and for 跟进), never back
 * to the conversation that submitted.
 */

const STOPPED: ReadonlySet<Session['state']> = new Set(['idle', 'failed', 'interrupted']);
const STARTUP_LOOK_MS = 15_000;
const LISTED = 40;

export interface VerifierChoice { backendId: NativeBackendId; profileId?: string; model?: string }

export interface VerificationDeps {
  store: Store;
  workItems: WorkItemService;
  /** `AppSettings.workItems.verifier`; unset, nothing is checked. */
  verifier(): VerifierChoice | undefined;
  /** Opens the read-only call on behalf of [callerSessionId] (`AgentCallService.consultFor`). */
  consult(callerSessionId: string, target: VerifierChoice, prompt: string, text: string, beforeStart: (sessionId: string) => void): Promise<{ sessionId: string; runId: string }>;
  answer(sessionId: string, runId: string): Promise<string>;
  /** A check ended, or could not start: 跟进 may look at the task now. */
  checked?(workItemId: string): void;
  log?(message: string, fields: Record<string, unknown>): void;
}

/** The verdict on the first line of the answer: `Verdict: pass` / `Verdict: fail` / `Verdict: unclear` (plus legacy Chinese lines). */
export function verdictOf(answer: string): NonNullable<WorkItemVerification['verdict']> {
  const first = answer.split('\n').map(line => line.trim()).find(Boolean) ?? '';
  const explicit = /^[*_`#\s]*verdict\s*[:：]\s*(pass|fail|unclear)\b/i.exec(first);
  if (explicit) return explicit[1]!.toLowerCase() as NonNullable<WorkItemVerification['verdict']>;
  if (/不通过|未通过|\bfail/i.test(first)) return 'fail';
  if (/无法判断|unclear|cannot tell/i.test(first)) return 'unclear';
  if (/通过|\bpass/i.test(first)) return 'pass';
  return 'unclear';
}

export class Verification {
  /** Tasks whose check is being opened. */
  private readonly opening = new Set<string>();
  /** Tasks submitted again while their check was being opened: checked again once it is. */
  private readonly again = new Set<string>();
  /** Running checks: their conversation to the task. Rebuilt from the tasks at start. */
  private readonly running = new Map<string, string>();
  private readonly settling = new Set<string>();

  constructor(private readonly deps: VerificationDeps) {}

  start(): () => void {
    const offSubmit = this.deps.workItems.onSubmit(id => { void this.begin(id); });
    // Whichever of the run's end and the conversation's stop is written last finds both.
    const offState = this.deps.store.onSessionState(session => {
      if (session.origin?.kind !== 'call') return;
      if (STOPPED.has(session.state)) void this.settle(session.id);
      // Stopped on an approval: the owner has it, and 跟进 need not wait for it.
      const itemId = session.state === 'waiting' ? this.running.get(session.id) : undefined;
      if (itemId) setImmediate(() => this.deps.checked?.(itemId));
    });
    const offRun = this.deps.store.onRunChanged(run => { if (endedRun(run, 'work-items/verification.onRunChanged')) void this.settle(run.sessionId); });
    // Checks whose conversation ended while the server was stopped.
    for (const item of this.deps.workItems.list()) {
      const check = item.verification;
      if (check?.state !== 'running' || !check.sessionId || check.submittedAt !== item.submission?.at || check.submissionId !== item.submission?.id) continue;
      try {
        this.deps.store.getSession(check.sessionId);
        this.running.set(check.sessionId, item.id);
      } catch {
        this.deps.workItems.finishVerification(item.id, check.sessionId, { state: 'failed', text: 'Verification session is unavailable' });
      }
    }
    const first = setTimeout(() => { for (const sessionId of [...this.running.keys()]) void this.settle(sessionId); }, STARTUP_LOOK_MS);
    first.unref?.();
    return () => { offSubmit(); offState(); offRun(); clearTimeout(first); };
  }

  /** The latest submission of [id] is being checked. */
  verifying(id: string): boolean {
    if (this.opening.has(id)) return true;
    let item: WorkItem;
    try { item = this.deps.workItems.get(id); } catch { return false; }
    if (item.status === 'review' && item.submission?.snapshotState === 'pending' && this.deps.verifier()) return true;
    const check = item.verification;
    if (check?.state !== 'running' || check.submittedAt !== item.submission?.at || check.submissionId !== item.submission?.id) return false;
    try { return !check.sessionId || this.deps.store.getSession(check.sessionId).state !== 'waiting'; } catch { return false; }
  }

  private async begin(id: string): Promise<void> {
    const target = this.deps.verifier();
    if (!target) return;
    if (this.opening.has(id)) { this.again.add(id); return; }
    let item: WorkItem;
    try { item = this.deps.workItems.get(id); } catch { return; }
    const submission = item.submission;
    if (!submission || item.status !== 'review') return;
    this.opening.add(id);
    const at = new Date().toISOString();
    const base = { submittedAt: submission.at, submissionId: submission.id, backendId: target.backendId, ...(target.model ? { model: target.model } : {}), at };
    try {
      const { sessionId } = await this.deps.consult(submission.sessionId, target, `Verify task #${item.number}: ${item.title}`, this.brief(item), sessionId => {
        if (!this.deps.workItems.beginVerification(id, { ...base, sessionId, state: 'running' })) {
          throw new Error('The submission changed before verification started');
        }
      });
      this.running.set(sessionId, id);
      // A turn that ended while this was being recorded.
      void this.settle(sessionId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.deps.log?.('task check: could not start', { workItemId: id, error: message });
      this.deps.workItems.beginVerification(id, { ...base, state: 'failed', text: `Could not start verification: ${message}`, endedAt: at });
      this.deps.checked?.(id);
    } finally {
      this.opening.delete(id);
      if (this.again.delete(id)) {
        let latest: WorkItem | undefined;
        try { latest = this.deps.workItems.get(id); } catch { /* removed */ }
        if (latest?.submission && (latest.submission.id !== submission.id || latest.submission.at !== submission.at)) void this.begin(id);
      }
    }
  }

  /** A called conversation stopped: when it is a running check, its first turn's answer goes on the task. */
  private async settle(sessionId: string): Promise<void> {
    if (!this.running.size) return;
    const itemId = this.running.get(sessionId);
    if (!itemId || this.settling.has(sessionId)) return;
    const run = this.deps.store.listRuns(sessionId)[0];
    if (!run || !endedRun(run, 'work-items/verification.settle')) return;
    this.settling.add(sessionId);
    try { await this.finish(itemId, sessionId, run); } finally { this.settling.delete(sessionId); }
  }

  private async finish(itemId: string, sessionId: string, run: Run): Promise<void> {
    const completed = completedRun(run, 'work-items/verification.finish');
    let text = '';
    try {
      const read = () => this.deps.answer(sessionId, run.id);
      text = completed
        ? await settleTurnAnswer(read, { settleMs: AGENT_CALL_BUDGET.answerSettleMs })
        : await read();
    } catch (error) { this.deps.log?.('task check: could not read the answer', { sessionId, error: error instanceof Error ? error.message : String(error) }); }
    const done = completed && Boolean(text);
    this.running.delete(sessionId);
    const finished = this.deps.workItems.finishVerification(itemId, sessionId, {
      state: done ? 'done' : 'failed', ...(done ? { verdict: verdictOf(text) } : {}), ...(text ? { text } : {}),
    });
    if (finished) this.deps.checked?.(itemId);
  }

  private brief(item: WorkItem): string {
    const submission = item.submission!;
    const criteria = item.criteria ?? [];
    return taskVerifyBrief({
      number: item.number,
      title: item.title,
      description: item.description?.trim() || '(no description)',
      criteria: criteria.length ? criteria.map((line, index) => `${index + 1}. ${line}`).join('\n') : '(no acceptance criteria specified; judge against the task description)',
      summary: submission.summary,
      claims: submission.criteria.length
        ? submission.criteria.map((entry, index) => `${index + 1}. ${entry.met === true ? 'met' : entry.met === false ? 'not met' : 'unstated'}${entry.note ? `: ${entry.note}` : ''}`).join('\n')
        : '(no per-criterion notes provided)',
      files: submission.evidence.fileGroups?.length
        ? submission.evidence.fileGroups.flatMap(group => group.files.map(file => `- ${group.projectId}/${file.path}${file.observed ? ' (observed in terminal window)' : ''}`)).slice(0, LISTED).join('\n')
        : submission.evidence.files.length ? submission.evidence.files.slice(0, LISTED).map(file => `- ${file}`).join('\n') : '(none recorded)',
      versions: this.deps.workItems.verificationVersions(item).map(version => `- ${version.id} (project ${version.projectId})`).slice(0, LISTED).join('\n') || '(no readable versions)',
      coverage: submission.snapshotState === 'complete' ? 'Recorded snapshots are pinned.' : 'Some changes are missing pinned snapshots. If required verification evidence is missing, reply with "Verdict: unclear".',
      commands: submission.evidence.commands.length
        ? submission.evidence.commands.slice(-LISTED).map(command => `- ${command.command} → ${command.exitCode !== undefined ? `exit code ${command.exitCode}` : command.result}`).join('\n')
        : '(none recorded)',
    });
  }
}
