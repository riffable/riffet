import { AGENT_CALL_BUDGET, type RiffetNotice, type Run, type Session } from '../../../../packages/contracts/src/index.js';
import type { AgentCallDeps } from './service.js';
import type { CallResults } from './results.js';
import { deliveryText, runOf } from './results.js';
import {
  canAdoptContinuation, completedRun, deliveryCommandId, failedDelivery, isPermanentDeliveryError, isTerminalCallState, resultReady, runningRun, shouldDeliver,
  steerFallbackRun, steerRun, turnState, uncertainRun,
} from './state.js';
import type { AgentCallStore, CallTurnRow } from './store.js';

/*
 * Single writer for returning Agent call outcomes to callers (docs/AGENT-CALLS.md §4.1):
 * - Coordinates foreground waiter leases against background outbox delivery so neither races the other.
 * - Re-arms turns when a tracked run reopens (T7/T8) or when the user continues a non-abandoned stopped call
 *   in the called conversation.
 * - Retries transient background delivery failures with bounded exponential backoff and guards against
 *   timeline fold lag before sending an empty completed answer.
 */

const CALL_WAITING_PREFIX = 'call-waiting:';
export const callWaitingKey = (calleeId: string) => `${CALL_WAITING_PREFIX}${calleeId}`;
const LEGACY_WAITING_BODY = / 在等你确认$/;
const FOLD_LAG_POLL_MS = 250;

export interface ForegroundLease {
  readonly turnId: string;
  supersede(): void;
}

interface RetryEntry {
  attempts: number;
  nextAt: number;
  foldLagSince?: number;
}

export interface DeliveryCoordinatorHost {
  readonly deps: AgentCallDeps;
  readonly calls: AgentCallStore;
  readonly results: CallResults;
  isStopping(runId: string): boolean;
  isCallerActive(sessionId: string): boolean;
  callerSenderName(caller: Session): string | undefined;
  onChange?(callerSessionId: string): void;
}

export class DeliveryCoordinator {
  /** Active foreground lease (waiting or reading timeline) per call turn id (`turn.runId`). */
  private readonly foreground = new Map<string, ForegroundLease>();
  private readonly retries = new Map<string, RetryEntry>();
  private retryTimer: NodeJS.Timeout | undefined;
  private checking = false;
  private recheck = false;
  private closed = false;

  constructor(private readonly host: DeliveryCoordinatorHost) {}

  close(): void {
    this.closed = true;
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = undefined; }
    this.retries.clear();
    this.foreground.clear();
  }

  /** Acquires the sole foreground lease for `turnId`, superseding any previous waiter immediately. */
  acquireForeground(turnId: string, onSupersede: () => void): ForegroundLease {
    this.foreground.get(turnId)?.supersede();
    const lease: ForegroundLease = { turnId, supersede: onSupersede };
    this.foreground.set(turnId, lease);
    return lease;
  }

  releaseForeground(lease: ForegroundLease): void {
    if (this.foreground.get(lease.turnId) === lease) this.foreground.delete(lease.turnId);
  }

  hasForeground(turnId: string): boolean {
    return this.foreground.has(turnId);
  }

  /**
   * Reacts to run store changes:
   * 1) Re-arms a call turn whose tracked run reopened or completed after an earlier tentative failure/stop (T7/T8).
   * 2) Adopts a caller steer (`call-follow-steer-*`) that asynchronously fell back to the next queued turn (`steer_fallback`).
   * 3) Adopts a user's continuation run in a called conversation when the latest call turn ended without completing
   *    and was not explicitly abandoned via `agent_stop`.
   * 4) Clears transient backoff timers so recovery happens immediately on state changes.
   */
  onRunChanged(run: Run): void {
    if (this.closed) return;
    this.handleTrackedRunReopen(run);
    this.handleSteerFallbackAdoption(run);
    this.handleContinuationAdoption(run);
    this.clearTransientBackoff();
    this.schedule();
  }

  onSessionState(): void {
    if (this.closed) return;
    this.clearTransientBackoff();
    this.schedule();
  }

  forget(sessionIds: readonly string[]): void {
    for (const id of sessionIds) this.host.deps.resolveNotice?.(callWaitingKey(id));
    for (const [turnId] of this.retries) {
      if (!this.host.calls.get(turnId)) this.retries.delete(turnId);
    }
    this.schedule();
  }

  schedule(): void {
    if (this.closed) return;
    if (this.checking) { this.recheck = true; return; }
    this.checking = true;
    setImmediate(() => {
      void this.deliverOwed().finally(() => {
        this.checking = false;
        if (this.recheck) { this.recheck = false; this.schedule(); }
      });
    });
  }

  private clearTransientBackoff(): void {
    for (const entry of this.retries.values()) {
      if (entry.foldLagSince === undefined) entry.nextAt = 0;
    }
  }

  private handleTrackedRunReopen(run: Run): void {
    const tracked = this.host.calls.findByActiveRun(run.id);
    if (!tracked || tracked.byServer || tracked.suppressed || tracked.abandonedByStop) return;
    if (!tracked.deliveredState || tracked.deliveredState === 'completed') return;
    if ((runningRun(run, 'agent-calls/delivery.reopenRunning') || completedRun(run, 'agent-calls/delivery.reopenCompleted')) && tracked.deliveredAt !== undefined) {
      this.host.calls.rearm(tracked.runId, run.id);
      this.retries.delete(tracked.runId);
      this.host.onChange?.(tracked.callerSessionId);
    }
  }

  private handleSteerFallbackAdoption(run: Run): void {
    if (!run.commandId.startsWith('call-follow-steer-')) return;
    if (!steerFallbackRun(run, 'agent-calls/delivery.steerFallbackAdoption')) return;
    if (this.host.calls.get(run.id)) return;
    const { store } = this.host.deps;
    let session: Session;
    try { session = store.getSession(run.sessionId); } catch { return; }
    if (session.origin?.kind !== 'call' || session.archivedAt) return;
    const first = this.host.calls.turns(session.id)[0];
    if (!first || first.byServer) return;
    this.host.calls.insert({
      runId: run.id,
      callId: session.id,
      callerSessionId: first.callerSessionId,
      prompt: run.prompt,
      mode: first.mode,
      createdAt: run.createdAt,
    });
    this.host.calls.background(run.id);
    this.host.onChange?.(first.callerSessionId);
  }

  private handleContinuationAdoption(run: Run): void {
    const { store } = this.host.deps;
    let session: Session;
    try { session = store.getSession(run.sessionId); } catch { return; }
    if (session.origin?.kind !== 'call' || session.archivedAt) return;
    const latest = this.host.calls.latestForCall(session.id);
    if (!latest) return;
    const activeRun = runOf(store, latest.activeRunId);
    if (!canAdoptContinuation(latest, activeRun)) return;
    let caller: Session;
    try { caller = store.getSession(latest.callerSessionId); } catch { return; }
    if (caller.archivedAt) return;

    const knownTurnRuns = new Set<string>();
    for (const turn of this.host.calls.turns(session.id)) {
      knownTurnRuns.add(turn.runId);
      knownTurnRuns.add(turn.activeRunId);
    }
    const runs = store.listRuns(session.id);
    const activeIndex = runs.findIndex(item => item.id === latest.activeRunId);
    if (activeIndex < 0) return;

    const isAdoptableUserRun = (candidate: Run): boolean =>
      !knownTurnRuns.has(candidate.id)
      && !steerRun(candidate, 'agent-calls/delivery.isAdoptableUserRun')
      && !candidate.commandId.startsWith('call-open-')
      && !candidate.commandId.startsWith('call-follow-');

    let adopted: Run | undefined;
    const triggerIndex = runs.findIndex(item => item.id === run.id);
    if (triggerIndex > activeIndex && isAdoptableUserRun(run)) {
      // Only adopt a newer run if it is still progressing or already completed (not an older aborted run).
      if (!resultReady(run) || completedRun(run, 'agent-calls/delivery.adoptTrigger')) adopted = run;
    } else if (run.id === latest.activeRunId) {
      // Handles interrupt-and-send where the replacement run was queued before the previous run settled.
      for (let i = runs.length - 1; i > activeIndex; i--) {
        const candidate = runs[i]!;
        if (!isAdoptableUserRun(candidate)) continue;
        if (!resultReady(candidate) || completedRun(candidate, 'agent-calls/delivery.adoptCandidate')) { adopted = candidate; break; }
      }
    }
    if (!adopted) return;
    if (this.host.calls.rearm(latest.runId, adopted.id)) {
      this.retries.delete(latest.runId);
      this.host.onChange?.(latest.callerSessionId);
    }
  }

  private scheduleRetryTimer(earliestAt: number | undefined): void {
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = undefined; }
    if (this.closed || earliestAt === undefined) return;
    const delay = Math.max(10, earliestAt - Date.now());
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.schedule();
    }, delay);
    this.retryTimer.unref?.();
  }

  private reconcileWaitingNotices(waitingCallees: ReadonlySet<string>): void {
    this.host.deps.pruneNotices?.((notice: RiffetNotice) => {
      if (notice.key?.startsWith(CALL_WAITING_PREFIX)) {
        return !waitingCallees.has(notice.key.slice(CALL_WAITING_PREFIX.length));
      }
      // Clean up legacy unkeyed waiting alerts (`sessionId: caller.id`, `body: "<Agent> 在等你确认"`).
      return !notice.key && notice.source === 'agent' && LEGACY_WAITING_BODY.test(notice.body);
    });
  }

  private async deliverOwed(): Promise<void> {
    const { store } = this.host.deps;
    const { calls, results } = this.host;
    const pending = calls.pending();
    const waitingCallees = new Set<string>();
    const readyTurns: Array<{ turn: CallTurnRow; activeRun: Run; caller: Session; callee: Session }> = [];
    let earliestRetryAt: number | undefined;
    const noteRetryAt = (at: number) => {
      if (earliestRetryAt === undefined || at < earliestRetryAt) earliestRetryAt = at;
    };

    for (const turn of pending) {
      if (this.closed) return;
      if (this.host.isStopping(turn.activeRunId)) {
        try {
          const callee = store.getSession(turn.callId);
          if (!callee.archivedAt && callee.state === 'waiting') waitingCallees.add(callee.id);
        } catch { /* callee deleted */ }
        continue;
      }
      try {
        let activeRun: Run;
        try { activeRun = store.getRun(turn.activeRunId); } catch { calls.suppress(turn.runId); this.retries.delete(turn.runId); this.host.onChange?.(turn.callerSessionId); continue; }
        let caller: Session;
        try { caller = store.getSession(turn.callerSessionId); } catch { calls.suppress(turn.runId); this.retries.delete(turn.runId); this.host.onChange?.(turn.callerSessionId); continue; }
        let callee: Session;
        try { callee = store.getSession(turn.callId); } catch { calls.suppress(turn.runId); this.retries.delete(turn.runId); this.host.onChange?.(turn.callerSessionId); continue; }
        if (!resultReady(activeRun)) {
          if (callee.state === 'waiting' && !callee.archivedAt) {
            waitingCallees.add(callee.id);
            const senderName = this.host.callerSenderName(caller);
            this.host.deps.notify({
              sessionId: callee.id,
              title: callee.displayTitle ?? callee.title,
              body: `${results.agentName(callee)} 在等你确认`,
              ...(senderName ? { senderName } : {}),
              key: callWaitingKey(callee.id),
              kind: 'waiting',
            });
          }
          continue;
        }
        if (caller.archivedAt) { calls.suppress(turn.runId); this.retries.delete(turn.runId); continue; }
        const state = turnState(activeRun, callee);
        if (!shouldDeliver(turn, state)) {
          // A retried/continued turn ended in an outcome no better than what was already delivered: close the pending slot without spamming the caller.
          if (isTerminalCallState(state)) {
            calls.recordDelivery(turn.runId, {
              state: turn.deliveredState ?? state,
              deliveredRunId: activeRun.id,
              at: new Date().toISOString(),
              incrementRevision: false,
            });
          }
          this.retries.delete(turn.runId);
          continue;
        }
        const retry = this.retries.get(turn.runId);
        if (retry && retry.nextAt > Date.now()) {
          noteRetryAt(retry.nextAt);
          continue;
        }
        readyTurns.push({ turn, activeRun, caller, callee });
      } catch (error) {
        this.host.deps.log?.('agent call: could not hand back an answer', { runId: turn.activeRunId, error: error instanceof Error ? error.message : String(error) });
      }
    }
    this.reconcileWaitingNotices(waitingCallees);

    for (const { turn, activeRun, caller, callee } of readyTurns) {
      if (this.closed) return;
      const baseCommandId = deliveryCommandId(turn);
      const steerCommandId = `${baseCommandId}-steer`;
      const canAttemptSteer = (targetCaller: Session): boolean => {
        if (!this.host.deps.orchestration.steer) return false;
        if (targetCaller.state === 'waiting') return false;
        const unfinishedCaller = store.listActiveRuns(targetCaller.id);
        if (unfinishedCaller.some(item => uncertainRun(item, 'agent-calls/delivery.canAttemptSteer'))) return false;
        const priorSteer = store.findRunByCommand(targetCaller.id, steerCommandId);
        if (priorSteer && failedDelivery(priorSteer, 'agent-calls/delivery.priorSteerFailed')) return false;
        return true;
      };
      const eligible = (): { turn: CallTurnRow; caller: Session; callerActive: boolean } | undefined => {
        if (this.closed || this.host.isStopping(turn.activeRunId) || this.hasForeground(turn.runId)) return undefined;
        const current = calls.get(turn.runId);
        if (!current || current.deliveredAt || current.suppressed || current.activeRunId !== turn.activeRunId) return undefined;
        let freshCaller: Session;
        try { freshCaller = store.getSession(caller.id); } catch { return undefined; }
        if (freshCaller.archivedAt) return undefined;
        const callerActive = this.host.isCallerActive(freshCaller.id);
        return { turn: current, caller: freshCaller, callerActive };
      };
      const initial = eligible();
      if (!initial) continue;
      // Crash-recovery idempotency: if a previous attempt already submitted a non-failed run, just advance the watermark.
      const priorBase = store.findRunByCommand(initial.caller.id, baseCommandId);
      const priorSteer = store.findRunByCommand(initial.caller.id, steerCommandId);
      const alreadyAccepted = (priorBase && !failedDelivery(priorBase, 'agent-calls/delivery.priorBase'))
        || (priorSteer && !failedDelivery(priorSteer, 'agent-calls/delivery.priorSteer'));
      if (initial.callerActive && !alreadyAccepted && !canAttemptSteer(initial.caller)) continue;
      try {
        await this.host.deps.timeline.ready(callee.id, 'main');
        const ready = eligible();
        if (!ready) continue;
        const { turn: freshTurn, caller: freshCaller, callerActive } = ready;
        // Re-read the active run in case it reopened while waiting for timeline readiness.
        const latestRun = runOf(store, freshTurn.activeRunId);
        if (!latestRun || !resultReady(latestRun)) continue;
        // Guard against journal-to-timeline fold lag on freshly completed runs.
        if (completedRun(latestRun, 'agent-calls/delivery.latestCompleted') && !results.answerReady(callee.id, latestRun)) {
          const prev = this.retries.get(freshTurn.runId);
          const first = prev?.foldLagSince ?? Date.now();
          if (Date.now() - first < AGENT_CALL_BUDGET.answerSettleMs) {
            const nextAt = Date.now() + FOLD_LAG_POLL_MS;
            this.retries.set(freshTurn.runId, { attempts: prev?.attempts ?? 0, nextAt, foldLagSince: first });
            noteRetryAt(nextAt);
            continue;
          }
        }
        const result = results.result(freshTurn, callee);
        if (!result || !isTerminalCallState(result.state)) continue;
        const terminalState = result.state;
        if (!shouldDeliver(freshTurn, terminalState)) {
          this.retries.delete(freshTurn.runId);
          continue;
        }
        const markDelivered = () => {
          calls.recordDelivery(freshTurn.runId, {
            state: terminalState,
            deliveredRunId: latestRun.id,
            at: new Date().toISOString(),
            incrementRevision: true,
          });
          this.retries.delete(freshTurn.runId);
          this.host.onChange?.(freshTurn.callerSessionId);
        };
        if (alreadyAccepted) {
          markDelivered();
          continue;
        }
        const resumed = freshTurn.deliveredRevision > 0 && result.state === 'completed';
        if (!callerActive) {
          this.host.deps.orchestration.message(freshCaller.id, deliveryText(result, { resumed }), baseCommandId);
          markDelivered();
          continue;
        }
        if (!canAttemptSteer(freshCaller)) continue;
        const compact = results.result(freshTurn, callee, { maxAnswerChars: AGENT_CALL_BUDGET.steerAnswerChars });
        if (!compact || !isTerminalCallState(compact.state) || this.hasForeground(freshTurn.runId)) continue;
        const attempt = await this.host.deps.orchestration.steer!(freshCaller.id, deliveryText(compact, { resumed }), steerCommandId);
        if (attempt.status === 'steered' || attempt.status === 'queued') {
          markDelivered();
          continue;
        }
        // Steer failed or was unavailable: do not advance watermark; if caller became idle in the meantime, deliver via queue now.
        const afterSteer = eligible();
        if (afterSteer && !afterSteer.callerActive) {
          this.host.deps.orchestration.message(afterSteer.caller.id, deliveryText(result, { resumed }), baseCommandId);
          markDelivered();
        }
      } catch (error) {
        if (isPermanentDeliveryError(error)) {
          calls.suppress(turn.runId);
          this.retries.delete(turn.runId);
          this.host.onChange?.(turn.callerSessionId);
          continue;
        }
        const prev = this.retries.get(turn.runId);
        const attempts = (prev?.attempts ?? 0) + 1;
        const delay = Math.min(
          AGENT_CALL_BUDGET.deliveryRetryMaxMs,
          AGENT_CALL_BUDGET.deliveryRetryBaseMs * Math.pow(2, Math.min(attempts - 1, 6)),
        );
        const nextAt = Date.now() + delay;
        this.retries.set(turn.runId, { attempts, nextAt });
        noteRetryAt(nextAt);
        this.host.deps.log?.('agent call: could not hand back an answer', {
          runId: activeRun.id,
          attempts,
          retryInMs: delay,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    this.scheduleRetryTimer(earliestRetryAt);
  }
}
