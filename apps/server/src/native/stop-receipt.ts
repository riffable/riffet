import type { NativeDeliveryState, NativeStopRequest, TerminalInfo } from '../../../../packages/contracts/src/index.js';
import type { NativeInterruptOutcome } from '../backends/types.js';
import type { Store } from '../store.js';
import { AppError } from '../errors.js';

/** What a targeted stop was asked to end and how far it got, kept per request id so a retry replays the same stop. */
export interface StopReceipt {
  request: NativeStopRequest; operation: string; state: 'pending' | 'completed';
  runId?: string; createdAt: string; replacementFingerprint?: string;
  targets?: Array<[string, NativeDeliveryState]>; terminalId?: string; terminalEpoch?: number;
  outcome?: NativeInterruptOutcome;
  error?: { code?: string; message: string };
}

export function readStopReceipt(store: Store, sessionId: string, stop: NativeStopRequest): StopReceipt | undefined {
  return store.getSetting<Record<string, StopReceipt>>(`native-stops:${sessionId}`, {})[JSON.stringify(stop.requestId)];
}

export function saveStopReceipt(store: Store, sessionId: string, receipt: StopReceipt): void {
  const key = `native-stops:${sessionId}`;
  // Keep the request tombstone: eviction would turn an old retry into another Stop.
  store.setSetting(key, { ...store.getSetting<Record<string, StopReceipt>>(key, {}), [JSON.stringify(receipt.request.requestId)]: receipt });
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
  const receipts = store.getSetting<Record<string, StopReceipt>>(`native-stops:${sessionId}`, {});
  return Object.values(receipts).some(receipt => {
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
