import { WEB_NAVIGATION_BUDGET, WORKSPACE_PANE_BUDGET, type Session } from '@contracts';
import { isRecord } from '@/lib/utils';
import { sessionTabId, type CallSplit, type WorkspacePane, type WorkspaceState, type WorkspaceTab } from './types';

const limit = WEB_NAVIGATION_BUDGET.maxVisitSnapshots;

export function readCallSplits(value: unknown): CallSplit[] {
  if (!Array.isArray(value)) return [];
  const result: CallSplit[] = [];
  for (const entry of value.slice(0, limit)) {
    if (!isRecord(entry) || typeof entry.callerId !== 'string' || typeof entry.calleeId !== 'string'
      || !entry.callerId || !entry.calleeId || entry.callerId === entry.calleeId) continue;
    result.push({ callerId: entry.callerId, calleeId: entry.calleeId, active: !result.length && entry.active === true });
  }
  return result;
}

export function isScopedChild(session: Session | undefined, callerId: string): boolean {
  const origin = session?.origin;
  return (origin?.kind === 'call' || origin?.kind === 'room') && origin.sessionId === callerId;
}

export function activeCall(state: WorkspaceState) {
  const first = state.callSplits[0];
  return first?.active ? first : undefined;
}

export function forgetActiveCall(state: WorkspaceState) {
  return activeCall(state) ? state.callSplits.slice(1) : state.callSplits;
}

export function rememberCall(state: WorkspaceState, callerId: string, calleeId: string): CallSplit[] {
  return [
    { callerId, calleeId, active: true },
    ...state.callSplits.filter((call) => call.callerId !== callerId)
      .map((call) => call.active ? { ...call, active: false } : call),
  ].slice(0, limit);
}

export function showsCall(panes: WorkspacePane[], call: CallSplit) {
  return panes.some((pane) => pane.activeTabId === sessionTabId(call.callerId))
    && panes.some((pane) => pane.activeTabId === sessionTabId(call.calleeId));
}

/** Fold kept tabs back into the caller's pane. Never discard a document or overflow the tab budget. */
export function suspendCall(state: WorkspaceState, nextId: string): Partial<WorkspaceState> | undefined {
  const call = activeCall(state);
  if (!call || nextId === call.callerId || nextId === call.calleeId) return;
  const caller = state.panes.find((pane) => pane.activeTabId === sessionTabId(call.callerId));
  if (!caller) return;
  const folded = foldCall(state, caller);
  if (!folded) return { callSplits: forgetActiveCall(state) };
  return { ...folded, callSplits: [{ ...call, active: false }, ...state.callSplits.slice(1)] };
}

function foldCall(state: WorkspaceState, caller: WorkspacePane): Partial<WorkspaceState> | undefined {
  const other = state.panes.find((pane) => pane !== caller);
  if (!other) return;
  const kept = other.tabs.filter((tab) => tab.kind !== 'session' || (state.tabStyle !== 'off' && !tab.preview));
  if (caller.tabs.length + kept.length > WORKSPACE_PANE_BUDGET.maxTabsPerPane) return;
  return {
    panes: [{ ...caller, tabs: [...caller.tabs, ...kept] }],
    activePaneId: caller.id,
    activeSessionPaneId: caller.id,
  };
}

/** An explicit close also cancels suspended splits. A sibling call can still be visible in the same pane. */
export function reconcileClosedCalls(
  state: WorkspaceState,
  paneId: string,
  closing: WorkspaceTab[],
  sessionOf: (id: string) => Session | undefined,
): WorkspaceState {
  if (!state.callSplits.length) return state;
  const closed = new Set(closing.flatMap((tab) => tab.kind === 'session' ? [tab.sessionId] : []));
  const callSplits = state.callSplits.filter(({ callerId, calleeId }) => !closed.has(callerId) && !closed.has(calleeId));
  const next = { ...state, callSplits };
  const call = activeCall(state);
  const pane = state.panes.find((item) => item.id === paneId);
  if (!call || !pane?.tabs.length) return next;
  if (closed.has(call.callerId)) return { ...next, ...foldCall(next, pane) };
  const tab = pane.tabs.find((item) => item.id === pane.activeTabId);
  if (!closed.has(call.calleeId) || tab?.kind !== 'session') return next;
  return isScopedChild(sessionOf(tab.sessionId), call.callerId)
    ? { ...next, callSplits: rememberCall(next, call.callerId, tab.sessionId) }
    : next;
}

/** Restore beside the caller without navigating to the callee or taking keyboard focus. */
export function restoreCall(state: WorkspaceState, call: CallSplit, paneId: string): Partial<WorkspaceState> {
  const source = state.panes[0]!;
  const id = sessionTabId(call.calleeId);
  const tab: WorkspaceTab = source.tabs.find((item) => item.id === id)
    ?? { kind: 'session', id, sessionId: call.calleeId, preview: state.openMode !== 'keep' };
  return {
    panes: [
      { ...source, weight: 0.5, tabs: source.tabs.filter((item) => item.id !== id) },
      { id: paneId, weight: 0.5, tabs: [tab], activeTabId: id, anchorTabId: id },
    ],
    callSplits: rememberCall(state, call.callerId, call.calleeId),
  };
}
