import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { SERVER_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import { SESSION_BLOCKAGE_REASON, type SessionBlockage } from '../../../../packages/contracts/src/control.js';
import { errorRecoveryTarget } from '../../../../packages/contracts/src/error-codes.generated.js';
import { APPLY_CONFIG_ACTION, DISCARD_PENDING_CONFIG_ACTION } from '../../../../packages/contracts/src/native.js';
import type { NativeStatus, Run, Session } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import type { Store } from '../store.js';
import type { NativeDispatcherBackend } from './dispatch.js';
import type { ExecutionAdapter } from './execution-adapter.js';
import { executionOfLifecycle, lifecycleOf } from '../store/run-lifecycle.js';
import { holdsUnconfirmed, turnEndEvidence, type Admission } from './lane.js';
import { recoverableStreamedStops } from './stop-receipt.js';
import { withinStopStage } from './actor-interrupt.js';

const now = () => Date.now();

/** Its stop did not confirm: the input is still unconfirmed under it, or the turn is left unresolved. */
const stopUnconfirmedOf = (run: Run): boolean => {
  const life = lifecycleOf(run);
  const execution = life && executionOfLifecycle(life);
  return life?.ingress.kind === 'unconfirmed_blocking' && life.ingress.cause === 'stop_unconfirmed'
    || execution?.kind === 'unresolved' && execution.cause === 'stop_unconfirmed';
};

export interface ActorBlockageDeps {
  readonly sessionId: string;
  readonly store: Store;
  readonly native: NativeDispatcherBackend;
  readonly adapter: ExecutionAdapter;
  readonly runtime: { withSession<T>(sessionId: string, operation: () => Promise<T>, options?: { detached?: boolean }): Promise<T> };
  isBusyForRelease(): boolean;
  setRecoveryActive(value: boolean): void;
  workspaceReserved(session: Session): boolean;
  workspaceBusy(): AppError;
  readStatus(sessionId: string): NativeStatus | undefined;
  admission(sessionId: string, runs: readonly Run[], status?: NativeStatus): Admission;
  getConfigBlockageIdentity(): Pick<SessionBlockage, 'id' | 'since'> | undefined;
  setConfigBlockageIdentity(identity: Pick<SessionBlockage, 'id' | 'since'> | undefined): void;
  getAttentionBlockageIdentity(): Pick<SessionBlockage, 'id' | 'since'> | undefined;
  setAttentionBlockageIdentity(identity: Pick<SessionBlockage, 'id' | 'since'> | undefined): void;
  phaseChanged(): void;
  step(): void;
}

/** Bounded stop wait published while a streamed stop receipt is still pending its CLI outcome. */
export function buildStopBlockage(deps: ActorBlockageDeps, session: Session): SessionBlockage | null {
  if (session.id !== deps.sessionId || session.archivedAt) return null;
  const pending = recoverableStreamedStops(deps.store, deps.sessionId).find(receipt => !receipt.result);
  if (!pending) return null;
  const boundBudgetMs = SERVER_BUDGET.nativeStopLockMs + SERVER_BUDGET.nativeStopTargetCheckMs
    + SERVER_BUDGET.nativeStopRuntimeMs + SERVER_BUDGET.nativeStopJournalMs;
  const budgetMs = (pending.awaitingRun || pending.runCommandId ? SERVER_BUDGET.nativeStopBindMs : 0) + boundBudgetMs;
  const createdMs = Date.parse(pending.createdAt);
  const deadline = new Date((Number.isFinite(createdMs) ? createdMs : now()) + budgetMs).toISOString();
  return {
    id: `${session.id}:stop:${pending.request.requestId}`,
    operation: 'stop',
    reason: SESSION_BLOCKAGE_REASON.stopWaitingForCli,
    since: pending.createdAt,
    deadline,
    target: {
      stopRequestId: pending.request.requestId,
      ...(pending.targetRunId ? { runId: pending.targetRunId } : {}),
      ...(pending.request.turnId ? { nativeTurnId: pending.request.turnId } : {}),
    },
    actions: [],
  };
}

/**
 * Unbounded input-release wait: terminal holds, unconfirmed stops, and any queue-holding uncertain delivery.
 * Offers `end-runtime` when a live or unresponsive runtime blocks release, and `check-status` when the message
 * itself carries recovery.
 */
export function buildInputReleaseBlockage(
  deps: ActorBlockageDeps,
  session: Session,
  status = deps.readStatus(session.id),
): SessionBlockage | null {
  if (session.id !== deps.sessionId || session.archivedAt || session.kind !== 'native') return null;
  const hold = session.terminalHold;
  const unfinished = hold ? [] : deps.store.listActiveRuns(session.id);
  const stopUnconfirmed = hold ? undefined : unfinished.find(run => stopUnconfirmedOf(run));
  const providerHold = status?.phase === 'idle' && unfinished.length ? deps.native.dispatchHold?.(session) : undefined;
  const unconfirmed = hold || stopUnconfirmed ? undefined : unfinished.find(run =>
    holdsUnconfirmed(run, turnEndEvidence(status, providerHold), item => deps.store.isSteerTargetTurnEnded(item)));
  const run = hold
    ? deps.store.listRecentNativeRuns(session.id).find(item => item.native?.diagnostic?.code === 'SESSION_IN_TERMINAL'
      && item.native.diagnostic.at >= hold.since)
    : stopUnconfirmed ?? unconfirmed;
  const since = hold?.since ?? run?.native?.diagnostic?.at ?? (unconfirmed ? unconfirmed.updatedAt : undefined);
  if (!since) return null;
  const terminal = session.terminalId && deps.store.findTerminal(session.terminalId);
  const token = createHash('sha256').update(JSON.stringify([session.id, run?.id, since,
    run?.native?.nativeTurnId, session.nativeSessionId, session.nativeRuntime, session.terminalId,
    terminal ? terminal.epoch : undefined, hold?.since, hold?.pid])).digest('base64url');
  const canRetire = !hold && run?.native && deps.native.terminateRuntime && run.native.nativeSessionId === session.nativeSessionId
    && (!run.native.terminalId || run.native.terminalId === session.terminalId
      || deps.store.findTerminal(run.native.terminalId)?.state === 'exited');
  const liveTerminal = terminal && terminal.state !== 'exited' ? terminal : undefined;
  const terminalDraft = !hold && !stopUnconfirmed && run?.native?.diagnostic?.code === 'NATIVE_INPUT_PARTIAL';
  const terminalAttention = liveTerminal && status?.phase === 'idle' && !status.interaction && !status.requiredAction
    && providerHold === 'attention';
  const needsRuntimeEnd = Boolean(canRetire && (stopUnconfirmed || terminalDraft
    || status?.phase === 'busy' || status?.phase === 'attention' || status?.phase === 'starting'
    || (status?.phase === 'offline' && Boolean(session.nativeRuntime))));
  const actions: SessionBlockage['actions'] = [
    { kind: hold ? 'return-after-terminal-exit' : needsRuntimeEnd ? 'end-runtime' : 'check-status', token },
  ];
  // The paste receipt can survive a restart even when the screen has not been read yet.
  // It warrants inspection of the same pane, not a claim that the draft is still there.
  const input = unconfirmed?.native;
  const stage = input?.stage === 'confirmation' ? input.diagnostic?.stage : input?.stage;
  const inspectInput = input && input.terminalId === session.terminalId && input.nativeSessionId === session.nativeSessionId
    && (stage === 'pasted' || (stage === 'input' && input.diagnostic?.code && errorRecoveryTarget(input.diagnostic.code) === 'terminal'));
  if (liveTerminal && (inspectInput || terminalDraft || terminalAttention || (!hold && !stopUnconfirmed && status?.phase === 'attention'))) {
    actions.push({ kind: 'open-terminal', token: `${liveTerminal.id}:${liveTerminal.epoch}` });
  }
  return {
    id: `${session.id}:release-input:${hold?.since ?? run?.id}`,
    since,
    operation: 'release_input',
    reason: hold ? SESSION_BLOCKAGE_REASON.stopHeldByTerminal
      : stopUnconfirmed ? SESSION_BLOCKAGE_REASON.stopReleaseUnconfirmed
      : SESSION_BLOCKAGE_REASON.inputUnconfirmed,
    ...(run ? { target: { runId: run.id, ...(run.native?.nativeTurnId ? { nativeTurnId: run.native.nativeTurnId } : {}) } } : {}),
    ...(terminalDraft ? { context: { cause: 'composer_draft' } } : {}),
    actions,
  };
}

export function assertInputReleaseAction(
  deps: ActorBlockageDeps,
  session: Session,
  runId: string | undefined,
  kind: string,
  token: string,
): SessionBlockage {
  const blockage = buildInputReleaseBlockage(deps, session);
  if (!blockage || (runId !== undefined && blockage.target?.runId !== runId)
    || !blockage.actions.some(action => action.kind === kind && action.token === token)) {
    throw new AppError('NATIVE_INPUT_RELEASE_CHANGED', 'The conversation changed. Review the current release action.', 409);
  }
  return blockage;
}

export async function endRuntimeForRelease(deps: ActorBlockageDeps, runId: string, token: string): Promise<Run> {
  if (deps.isBusyForRelease()) throw new AppError('NATIVE_RECOVERY_BUSY', 'Wait for the current action before releasing input', 409);
  deps.setRecoveryActive(true);
  try {
    return await deps.runtime.withSession(deps.sessionId, async () => {
      const session = deps.store.getSession(deps.sessionId);
      assertInputReleaseAction(deps, session, runId, 'end-runtime', token);
      if (deps.workspaceReserved(session)) throw deps.workspaceBusy();
      await deps.native.terminateRuntime!(session);
      const run = deps.store.getRun(runId);
      const message = 'Ending the CLI also ended its background tasks and subagents.';
      const released = deps.store.transaction(() => {
        const at = new Date().toISOString();
        const updated = deps.store.applyRunEvent(runId, { type: 'released', at, proof: 'runtime_ended' }, {
          queueReleasedAt: at,
          diagnostic: { code: 'NATIVE_STOP_FORCED', message, at: new Date().toISOString() },
          timings: { ...run.native?.timings, interruptedAt: run.native?.timings?.interruptedAt ?? now() },
        }, { error: message, errorRef: undefined });
        deps.store.updateSession(session.id, { terminalId: undefined, nativeRuntime: undefined, state: 'idle' });
        return updated ?? run;
      });
      await withinStopStage(deps.adapter.endInterruptedTurns(session.id, new Map([[runId, run.native!.delivery]]), undefined, run.native?.nativeTurnId, message), SERVER_BUDGET.nativeStopJournalMs).catch(() => undefined);
      return released;
    });
  } finally {
    deps.setRecoveryActive(false);
    deps.phaseChanged();
    deps.step();
  }
}

export function buildConfigBlockage(deps: ActorBlockageDeps, session: Session, status: NativeStatus): SessionBlockage | null {
  if (session.id !== deps.sessionId || (!session.configPending && !status.profilePending) || session.archivedAt || session.terminalHold) {
    deps.setConfigBlockageIdentity(undefined);
    return null;
  }
  const configRevision = String(session.configRevision ?? 0);
  const wait = deps.native.configWait?.(session);
  const actions: SessionBlockage['actions'] = [];
  if (wait?.apply) actions.push({ kind: APPLY_CONFIG_ACTION, token: wait.apply.token });
  if (wait?.restart) actions.push({ kind: 'restart-backend', token: wait.restart.token });
  if (deps.store.pendingNativeConfigBase(session)) actions.push({ kind: DISCARD_PENDING_CONFIG_ACTION.id, token: configRevision });
  if (session.terminalId && (wait?.needsTerminal || !actions.length)) {
    const terminal = deps.store.findTerminal(session.terminalId);
    if (terminal && terminal.state !== 'exited') actions.push({ kind: 'open-terminal', token: `${terminal.id}:${terminal.epoch}` });
  }
  if (!actions.length) {
    deps.setConfigBlockageIdentity(undefined);
    return null;
  }
  const id = `${session.id}:config:${configRevision}`;
  const existing = deps.getConfigBlockageIdentity();
  const identity = existing?.id === id ? existing : { id, since: new Date().toISOString() };
  deps.setConfigBlockageIdentity(identity);
  const admitted = deps.admission(session.id, deps.store.listActiveRuns(session.id), status);
  const runId = admitted.waitsForConfig ? admitted.next?.id : undefined;
  const cause = wait?.cause ?? (status.profilePending ? 'profile_pending' : undefined);
  const blockage: SessionBlockage = {
    ...identity,
    operation: runId ? 'send' : 'reconfigure',
    reason: runId ? SESSION_BLOCKAGE_REASON.sendWaitingForConfig : SESSION_BLOCKAGE_REASON.pendingConfig,
    target: { configRevision, ...(runId ? { runId } : {}) },
    ...(cause ? { context: { cause, ...(wait?.apply ? { backgroundTasks: wait.apply.backgroundTasks, taskNames: wait.apply.taskNames } : {}) } } : {}),
    actions,
  };
  assert(blockage.deadline || blockage.actions.length, 'An unbounded blockage must offer an action');
  return blockage;
}

/** Terminal-owned attention wait (unrecognized screen or terminal-only dialog) with an open-terminal exit. */
export function buildAttentionBlockage(deps: ActorBlockageDeps, session: Session, status: NativeStatus): SessionBlockage | null {
  if (session.id !== deps.sessionId || session.archivedAt || session.terminalHold || session.kind !== 'native'
    || status.interaction || !session.terminalId) {
    deps.setAttentionBlockageIdentity(undefined);
    return null;
  }
  const admitted = deps.admission(session.id, deps.store.listActiveRuns(session.id), status);
  const runId = admitted.next?.id;
  const terminalRequired = status.requiredAction?.reason === 'terminal'
    && (status.phase === 'attention' || Boolean(runId));
  // An unreadable prompt holds writes, including during startup. Only the send actually
  // waiting on that hold needs help. Use the admission above, without probing the driver twice.
  const queuedAttention = (status.phase === 'idle' || status.phase === 'starting') && Boolean(runId)
    && !status.requiredAction && admitted.held?.reason === 'attention';
  if (!terminalRequired && !queuedAttention) {
    deps.setAttentionBlockageIdentity(undefined);
    return null;
  }
  const terminal = deps.store.findTerminal(session.terminalId);
  if (!terminal || terminal.state === 'exited') {
    deps.setAttentionBlockageIdentity(undefined);
    return null;
  }
  const id = `${session.id}:terminal:${terminal.id}:${terminal.epoch}`;
  const existing = deps.getAttentionBlockageIdentity();
  const identity = existing?.id === id ? existing : { id, since: new Date().toISOString() };
  deps.setAttentionBlockageIdentity(identity);
  return {
    ...identity,
    operation: 'send',
    reason: SESSION_BLOCKAGE_REASON.sendWaitingForTerminal,
    ...(runId ? { target: { runId } } : {}),
    actions: [{ kind: 'open-terminal', token: `${terminal.id}:${terminal.epoch}` }],
  };
}
