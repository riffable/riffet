import type { NativeDeliveryState, NativeStopRequest, TerminalInfo } from '../../../../packages/contracts/src/index.js';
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
  return stopReceipts(store, sessionId)[JSON.stringify(stop.requestId)];
}

const stopReceipts = (store: Store, sessionId: string) =>
  store.getSetting<Record<string, StopReceipt>>(`native-stops:${sessionId}`, {});

export function saveStopReceipt(store: Store, sessionId: string, receipt: StopReceipt): void {
  const key = `native-stops:${sessionId}`;
  // Keep the request tombstone: eviction would turn an old retry into another Stop.
  const receipts = stopReceipts(store, sessionId);
  const requestKey = JSON.stringify(receipt.request.requestId);
  // The bounded stream projection uses the newest writes, including deliberate replays.
  delete receipts[requestKey];
  receipts[requestKey] = receipt;
  store.setSetting(key, receipts);
  stopProjections.get(store)?.delete(sessionId);
}

interface StopProjection {
  visible: NativeStopState[];
  holdsDispatch: StopReceipt[];
}

// Control streams can keep reading after their actor has gone idle. Cache just the projection,
// using the same per-connection receipt and connection caps as the other workbench receipts.
const stopProjections = new WeakMap<Store, Map<string, StopProjection>>();

function stopProjection(store: Store, sessionId: string): StopProjection {
  let cache = stopProjections.get(store);
  if (!cache) stopProjections.set(store, cache = new Map());
  const cached = cache.get(sessionId);
  if (cached) {
    cache.delete(sessionId);
    cache.set(sessionId, cached);
    return cached;
  }
  const receipts = Object.values(stopReceipts(store, sessionId));
  const streamed = receipts.filter(receipt => receipt.streamed);
  const pending = streamed.filter(receipt => receipt.result === undefined || receipt.result === 'pending');
  const recent = streamed.filter(receipt => receipt.result && receipt.result !== 'pending')
    .slice(-WORKBENCH_APPEARANCE_BUDGET.receiptsPerConnection);
  const visible = [...pending, ...recent].map((receipt): NativeStopState => {
    const runId = receipt.targetRunId ?? (!receipt.replacementRunId ? receipt.runId : undefined);
    const turnId = receipt.request.turnId;
    return { requestId: receipt.request.requestId, state: receipt.result ?? 'pending',
      ...(receipt.runCommandId ? { commandId: receipt.runCommandId } : {}),
      ...(runId ? { runId } : {}), ...(turnId ? { turnId } : {}),
      ...(receipt.replacementRunId ? { replacementRunId: receipt.replacementRunId } : {}),
    };
  });
  const projection = { visible, holdsDispatch: receipts.filter(receipt => receipt.state === 'pending'
    && (needsStopJournal(receipt.outcome) || receipt.streamed && receipt.replacementRunId && receipt.result === undefined)) };
  cache.set(sessionId, projection);
  if (cache.size > WORKBENCH_APPEARANCE_BUDGET.connections) cache.delete(cache.keys().next().value!);
  return projection;
}

export function streamedStops(store: Store, sessionId: string): NativeStopState[] {
  return stopProjection(store, sessionId).visible;
}

export function stopFingerprint(stop: NativeStopRequest, operation: string, replacementFingerprint?: string): string {
  return JSON.stringify([operation, stop.requestId, stop.nativeSessionId, stop.turnId ?? null,
    stop.terminalId ?? null, stop.terminalEpoch ?? null, replacementFingerprint ?? null]);
}

export function assertStopBinding(store: Store, sessionId: string, stop: NativeStopRequest, receipt?: StopReceipt): void {
  const session = store.getSession(sessionId);
  const terminalId = receipt?.terminalId ?? stop.terminalId;
  const epoch = receipt?.terminalEpoch ?? stop.terminalEpoch;
  let terminal: TerminalInfo | undefined;
  if (terminalId) { try { terminal = store.getTerminal(terminalId); } catch { /* missing identity is not a stop receipt */ } }
  if ((session.nativeSessionId ?? '') !== stop.nativeSessionId
    || (terminalId !== undefined && (session.terminalId !== terminalId || !terminal || terminal.sessionId !== sessionId || terminal.projectId !== session.projectId))
    || (epoch !== undefined && terminal?.epoch !== epoch)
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
  return stopProjection(store, sessionId).holdsDispatch.some(receipt => {
    const outcome = receipt.outcome;
    const turnId = outcome && 'turnId' in outcome ? outcome.turnId ?? receipt.request.turnId : receipt.request.turnId;
    if (receipt.state !== 'pending' || !turnId || !needsStopJournal(outcome)
      || receipt.request.requestId === exceptRequestId || receipt.request.nativeSessionId !== (session.nativeSessionId ?? '')
      || receipt.terminalId !== session.terminalId) return false;
    if (receipt.terminalId === undefined || receipt.terminalEpoch === undefined) return true;
    try { return store.getTerminal(receipt.terminalId).epoch === receipt.terminalEpoch; }
    catch { return false; }
  });
}

/** A replacement acquired on acceptance cannot enter the queue independently of its stop. */
export function pendingStopReplacement(store: Store, sessionId: string): boolean {
  return stopProjection(store, sessionId).holdsDispatch.some(receipt =>
    receipt.streamed && receipt.replacementRunId && receipt.state === 'pending'
    && (receipt.result === undefined || receipt.result === 'unconfirmed' && needsStopJournal(receipt.outcome)));
}

export function recoverableStreamedStops(store: Store, sessionId: string): StopReceipt[] {
  return Object.values(stopReceipts(store, sessionId)).filter(receipt =>
    receipt.streamed && receipt.state === 'pending'
    && (!receipt.result || receipt.result === 'unconfirmed' && (receipt.attempted || needsStopJournal(receipt.outcome))));
}

/** Startup only. Receipts for sessions with no unfinished Run can also need reconciliation. */
export function sessionsWithStreamedStops(store: Store): string[] {
  const prefix = 'native-stops:';
  const rows = store.db.prepare(`SELECT key FROM settings WHERE key GLOB ?
    AND EXISTS (SELECT 1 FROM json_each(settings.json) AS receipt
      WHERE json_extract(receipt.value, '$.streamed') = 1 AND json_extract(receipt.value, '$.state') = 'pending'
        AND json_extract(receipt.value, '$.result') IS NULL)`).all(`${prefix}*`) as { key: string }[];
  return rows.map(({ key }) => key.slice(prefix.length));
}
