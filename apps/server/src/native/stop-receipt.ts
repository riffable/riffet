import type { NativeDeliveryState, NativeStopRequest, Run, Session, TerminalInfo } from '../../../../packages/contracts/src/index.js';
import type { NativeStopState } from '../../../../packages/contracts/src/control.js';
import { WORKBENCH_APPEARANCE_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import type { NativeInterruptOutcome } from '../backends/types.js';
import type { Store } from '../store.js';
import { AppError } from '../errors.js';

/** What a targeted stop was asked to end and how far it got, kept per request id so a retry replays the same stop. */
export interface StopReceipt {
  request: NativeStopRequest; operation: string; state: 'pending' | 'completed';
  runId?: string; createdAt: string; replacementFingerprint?: string;
  runCommandId?: string;
  queueOnly?: boolean;
  /** The operation has not yet selected a provider turn or attempted a write. */
  awaitingRun?: boolean;
  streamed?: boolean;
  attempted?: boolean;
  targetRunId?: string;
  replacementRunId?: string;
  /** The accepted replacement waits for a fenced terminal steer even if the stop target has moved. */
  replacementWaitsForSteer?: boolean;
  promotedRunId?: string;
  previousStage?: string;
  result?: NativeStopState['state'];
  targets?: Array<[string, NativeDeliveryState]>; terminalId?: string; terminalEpoch?: number;
  outcome?: NativeInterruptOutcome;
  error?: { code?: string; message: string };
}

export function readStopReceipt(store: Store, sessionId: string, stop: Pick<NativeStopRequest, 'requestId'>): StopReceipt | undefined {
  const row = store.db.prepare('SELECT json FROM stop_receipts WHERE session_id=? AND request_id=?')
    .get(sessionId, stop.requestId) as { json: string } | undefined;
  return row ? JSON.parse(row.json) as StopReceipt : undefined;
}

export function listStopReceipts(store: Store, sessionId: string): StopReceipt[] {
  const rows = store.db.prepare('SELECT json FROM stop_receipts WHERE session_id=? ORDER BY updated_at ASC')
    .all(sessionId) as Array<{ json: string }>;
  return rows.map(row => JSON.parse(row.json) as StopReceipt);
}

export function saveStopReceipt(store: Store, sessionId: string, receipt: StopReceipt): void {
  // Keep the request tombstone: eviction would turn an old retry into another Stop.
  // Bumping updated_at monotonically preserves the bounded stream projection's newest-writes order, including replays.
  store.db.prepare(`INSERT INTO stop_receipts(session_id,request_id,state,streamed,result,updated_at,json)
    VALUES(?1,?2,?3,?4,?5,MAX(?6,COALESCE((SELECT MAX(updated_at)+1 FROM stop_receipts WHERE session_id=?1),0)),?7)
    ON CONFLICT(session_id,request_id) DO UPDATE SET
      state=excluded.state,
      streamed=excluded.streamed,
      result=excluded.result,
      updated_at=excluded.updated_at,
      json=excluded.json`)
    .run(
      sessionId,
      receipt.request.requestId,
      receipt.state,
      receipt.streamed ? 1 : 0,
      receipt.result ?? null,
      Date.now(),
      JSON.stringify(receipt),
    );
}

export function deleteStopReceipt(store: Store, sessionId: string, stop: Pick<NativeStopRequest, 'requestId'>): void {
  store.db.prepare('DELETE FROM stop_receipts WHERE session_id=? AND request_id=?').run(sessionId, stop.requestId);
}

function toNativeStopState(receipt: StopReceipt): NativeStopState {
  const runId = receipt.targetRunId ?? (!receipt.replacementRunId ? receipt.runId : undefined);
  const turnId = receipt.request.turnId;
  return { requestId: receipt.request.requestId, state: receipt.result ?? 'pending',
    ...(receipt.runCommandId ? { commandId: receipt.runCommandId } : {}),
    ...(runId ? { runId } : {}), ...(turnId ? { turnId } : {}),
    ...(receipt.replacementRunId ? { replacementRunId: receipt.replacementRunId } : {}),
  };
}

export function streamedStops(store: Store, sessionId: string): NativeStopState[] {
  const pending = store.db.prepare(`SELECT json FROM stop_receipts
    WHERE session_id=? AND streamed=1 AND (result IS NULL OR result='pending')
    ORDER BY updated_at ASC`)
    .all(sessionId) as Array<{ json: string }>;
  const recent = store.db.prepare(`SELECT json FROM (
    SELECT json, updated_at FROM stop_receipts
    WHERE session_id=? AND streamed=1 AND result IS NOT NULL AND result<>'pending'
    ORDER BY updated_at DESC LIMIT ?
  ) ORDER BY updated_at ASC`)
    .all(sessionId, WORKBENCH_APPEARANCE_BUDGET.receiptsPerConnection) as Array<{ json: string }>;
  return [...pending, ...recent].map(row => toNativeStopState(JSON.parse(row.json) as StopReceipt));
}

export function stopFingerprint(stop: NativeStopRequest, operation: string, replacementFingerprint?: string): string {
  return JSON.stringify([operation, stop.requestId, stop.nativeSessionId, stop.turnId ?? null,
    stop.terminalId ?? null, stop.terminalEpoch ?? null, replacementFingerprint ?? null]);
}

/**
 * Single authoritative runtime-ownership check for stop and forced-retirement paths.
 *
 * `terminalId` identifies the CLI process instance (`TerminalService.create` always allocates a new UUID).
 * `terminal.epoch` is only a short PTY write lease (bumped whenever a viewer opens/closes the terminal drawer
 * or mux reattaches) and must never invalidate stop ownership of the same running CLI process.
 */
export function runMatchesStopRuntime(
  store: Store,
  session: Session,
  run: Run,
  options: { allowExitedOriginal?: boolean } = {},
): boolean {
  const native = run.native;
  if (!native) return false;
  if ((native.nativeSessionId ?? '') !== (session.nativeSessionId ?? '')) return false;
  if (session.terminalId) {
    if (native.terminalId === session.terminalId) {
      const terminal = store.findTerminal(session.terminalId);
      return Boolean(terminal && terminal.sessionId === session.id && terminal.projectId === session.projectId);
    }
    if (!options.allowExitedOriginal) return false;
    return !native.terminalId || store.findTerminal(native.terminalId)?.state === 'exited';
  }
  if (!native.terminalId) return Boolean(native.nativeSessionId);
  return Boolean(native.nativeSessionId) && store.findTerminal(native.terminalId)?.state !== 'running';
}

export function assertStopBinding(store: Store, sessionId: string, stop: NativeStopRequest, receipt?: StopReceipt): void {
  const session = store.getSession(sessionId);
  const terminalId = receipt?.terminalId ?? stop.terminalId;
  let terminal: TerminalInfo | undefined;
  if (terminalId) { try { terminal = store.getTerminal(terminalId); } catch { /* missing identity is not a stop receipt */ } }
  if ((session.nativeSessionId ?? '') !== stop.nativeSessionId
    || (terminalId !== undefined && (session.terminalId !== terminalId || !terminal || terminal.sessionId !== sessionId || terminal.projectId !== session.projectId))
    || (receipt && session.terminalId && !terminalId)) {
    throw new AppError('NATIVE_STOP_TARGET_CHANGED', 'The original task changed; no stop was sent', 409);
  }
}


export function needsStopJournal(outcome: NativeInterruptOutcome | undefined): boolean {
  return outcome?.kind === 'interrupted' ? !outcome.journaled
    : outcome?.kind === 'already_ended' && outcome.journaled === false;
}

/** A confirmed stop holds dispatch until its durable end can be reconciled. */
export function pendingStopWrite(store: Store, sessionId: string, exceptRequestId?: string): boolean {
  const session = store.getSession(sessionId);
  const rows = store.db.prepare("SELECT json FROM stop_receipts WHERE session_id=? AND state='pending'")
    .all(sessionId) as Array<{ json: string }>;
  return rows.some(({ json }) => {
    const receipt = JSON.parse(json) as StopReceipt;
    const outcome = receipt.outcome;
    const turnId = outcome && 'turnId' in outcome ? outcome.turnId ?? receipt.request.turnId : receipt.request.turnId;
    if (receipt.state !== 'pending' || !turnId || !needsStopJournal(outcome)
      || receipt.request.requestId === exceptRequestId || receipt.request.nativeSessionId !== (session.nativeSessionId ?? '')
      || receipt.terminalId !== session.terminalId) return false;
    if (receipt.terminalId === undefined) return true;
    return store.findTerminal(receipt.terminalId) !== undefined;
  });
}

/** A replacement acquired on acceptance cannot enter the queue independently of its stop. */
export function pendingStopReplacement(store: Store, sessionId: string): boolean {
  const rows = store.db.prepare("SELECT json FROM stop_receipts WHERE session_id=? AND streamed=1 AND state='pending' AND (result IS NULL OR result='unconfirmed')")
    .all(sessionId) as Array<{ json: string }>;
  return rows.some(({ json }) => {
    const receipt = JSON.parse(json) as StopReceipt;
    return Boolean(receipt.streamed && receipt.replacementRunId && receipt.state === 'pending'
      && (receipt.result === undefined || receipt.result === 'unconfirmed' && needsStopJournal(receipt.outcome)));
  });
}

export function recoverableStreamedStops(store: Store, sessionId: string): StopReceipt[] {
  const rows = store.db.prepare("SELECT json FROM stop_receipts WHERE session_id=? AND streamed=1 AND state='pending' ORDER BY updated_at ASC")
    .all(sessionId) as Array<{ json: string }>;
  const results: StopReceipt[] = [];
  for (const row of rows) {
    const receipt = JSON.parse(row.json) as StopReceipt;
    if (!receipt.result
      || receipt.result === 'unconfirmed' && (receipt.attempted || needsStopJournal(receipt.outcome))
      || (receipt.result === 'stopped' || receipt.result === 'already_ended') && needsStopJournal(receipt.outcome)) {
      results.push(receipt);
    }
  }
  return results;
}

/** Startup only. Receipts for sessions with no unfinished Run can also need reconciliation. */
export function sessionsWithStreamedStops(store: Store): string[] {
  const rows = store.db.prepare("SELECT DISTINCT session_id FROM stop_receipts WHERE streamed=1 AND state='pending' AND (result IS NULL OR result IN ('stopped', 'already_ended'))")
    .all() as Array<{ session_id: string }>;
  return rows.map(row => row.session_id);
}
