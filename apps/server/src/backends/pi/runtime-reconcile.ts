import type { NativeActivity, NativeWorkbenchEvent, Session } from '../../../../../packages/contracts/src/index.js';
import { agree, lifecycleOf } from '../../store/run-lifecycle.js';
import { activityEvent, activityId } from '../../journal/activity.js';
import { firstMessageTitlePatch, PROVIDER_TITLE_LIMIT } from '../../session-title.js';
import { piRuntimeModelValue } from './models.js';
import type { NativeBackendHost, NativeBackendProfileConfig } from '../types.js';
import { inheritedBytes } from '../shared/transcript-file.js';
import { findPiTranscript, type PiEntry } from './history.js';
import { PiTranscriptSource } from './transcript.js';
import { isPiPrompt, piTurnEndId, projectPiTurnEnd, type PiTurnOutcome } from './projection.js';
import {
  messageOf, notify, promptText, REQUEST_TIMEOUT_MS,
  record,
  str,
  wake,
  type PiConversation,
  type PiDelivery,
  type PiProcess,
  type RecordValue,
} from './runtime-shared.js';

/**
 * Restore durable links and pending terminal fences. Legacy RPC fences have no command tag in pi's
 * transcript. A TUI can type the same prompt independently, so those fences cannot claim a new row.
 */
export function restorePiDeliveries(host: NativeBackendHost, state: PiConversation): void {
  for (const run of host.listRuns?.(state.workbenchSessionId) ?? []) {
    const native = run.native;
    if (!native || native.nativeSessionId !== state.nativeSessionId) continue;
    if (native.nativeMessageId?.startsWith('msg:')) {
      state.turns.set(native.nativeMessageId.slice(4), { runId: run.id, commandId: run.commandId });
      continue;
    }
    if (!agree('pi/runtime-reconcile.restorePiDeliveries', ['dispatching', 'input_sent', 'uncertain'].includes(native.delivery),
      ['fenced', 'unconfirmed_blocking', 'unconfirmed_released'].includes(lifecycleOf(run)?.ingress.kind ?? '')) || !native.nativeInputBoundary || state.deliveries.has(run.commandId)) continue;
    try {
      const boundary = record(JSON.parse(native.nativeInputBoundary));
      if (boundary?.v !== 2 || !(boundary.lastEntryId === null || typeof boundary.lastEntryId === 'string')) continue;
      state.deliveries.set(run.commandId, {
        runId: run.id, commandId: run.commandId,
        at: new Date(native.timings?.dispatchAt ?? Date.parse(run.createdAt)).toISOString(),
        lastEntryId: boundary.lastEntryId,
        recovered: true,
      });
    } catch { /* An invalid fence cannot establish receipt ownership. */ }
  }
}

/** The bridge attests that the actual user message came from the command's input scope. */
export function bindPiReceipt(host: NativeBackendHost, state: PiConversation, frame: RecordValue): void {
  const commandId = str(frame.commandId);
  const entryId = str(frame.entryId);
  const timestamp = str(frame.timestamp);
  const delivery = commandId ? state.deliveries.get(commandId) : undefined;
  if (!entryId || !delivery || !timestamp || !Number.isFinite(Date.parse(timestamp))
    || Date.parse(timestamp) < Date.parse(delivery.at) || delivery.lastEntryId === entryId
    || delivery.entryId || state.turns.has(entryId)) return;

  clearTimeout(delivery.receiptTimer);
  delivery.entryId = entryId;
  state.turns.set(entryId, { commandId: delivery.commandId, runId: delivery.runId });
  host.emitEvent(state.workbenchSessionId, {
    sequence: 0, sessionId: state.workbenchSessionId, runId: delivery.runId,
    type: 'native_input_receipt', nativeId: `msg:${entryId}`, nativeTurnId: entryId,
    createdAt: timestamp,
    data: { commandId: delivery.commandId, nativeSessionId: state.nativeSessionId },
  });
  if (delivery.recovered) state.deliveries.delete(delivery.commandId);
}

export function reconcilePiEntries(
  host: NativeBackendHost,
  state: PiConversation,
  entries: PiEntry[],
  receipts = entries.flatMap(entry => entry.type === 'custom' && entry.customType === 'riffet-native-input' ? [entry.data] : []),
): void {
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  for (const receipt of receipts) {
    const frame = record(receipt);
    const entryId = str(frame?.entryId);
    const entry = entryId ? byId.get(entryId) : undefined;
    if (frame && entry && isPiPrompt(entry)) bindPiReceipt(host, state, { ...frame, timestamp: entry.timestamp });
  }
  for (const entry of entries) {
    const message = messageOf(entry);
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue;
    const timestamp = typeof message.timestamp === 'number' ? message.timestamp : undefined;
    if (timestamp === undefined) continue;
    for (const draft of state.drafts.values()) {
      if (draft.entryId || draft.messageTimestamp !== timestamp) continue;
      draft.entryId = entry.id;
    }
    state.metering.recordEntry(state.workbenchSessionId, entry, message, timestamp, byId, state.turns);
  }
  wake(state);
}

export function handlePiUpdate(state: PiConversation, frame: RecordValue): void {
  const update = record(frame.assistantMessageEvent);
  const kind = str(update?.type);
  if (!update || !kind) return;
  const partial = record(frame.message);
  const messageTimestamp = typeof partial?.timestamp === 'number' ? partial.timestamp : undefined;
  state.metering.update(state.assistantStep, kind, str(update.delta), messageTimestamp, state.activeTurn, state.activeRunId);
  const contentIndex = typeof update.contentIndex === 'number' && Number.isSafeInteger(update.contentIndex) && update.contentIndex >= 0 ? update.contentIndex : 0;
  const thought = kind.startsWith('thinking');
  if (!thought && !kind.startsWith('text')) return;
  if (!kind.endsWith('_start') && !kind.endsWith('_delta') && !kind.endsWith('_end')) return;
  const turn = state.activeTurn ?? 'live';
  const key = `${state.workbenchSessionId}:${state.activeRunId ?? turn}:${state.assistantStep}:${contentIndex}:${thought ? 'thinking' : 'text'}`;
  const draft = state.drafts.get(key) ?? {
    key,
    assistantStep: state.assistantStep,
    contentIndex,
    thought,
    text: '',
    at: new Date().toISOString(),
    ...(state.activeTurn ? { turnId: state.activeTurn } : {}),
    ...(state.activeRunId ? { runId: state.activeRunId } : {}),
  };
  if (kind.endsWith('_delta')) draft.text += str(update.delta) ?? '';
  if (kind.endsWith('_end')) {
    const content = str(update.content);
    if (content) draft.text = content;
  }
  if (messageTimestamp !== undefined) draft.messageTimestamp = messageTimestamp;
  state.drafts.set(key, draft);
  wake(state);
}


interface PiEntries {
  entries: PiEntry[];
}

export function patchPiSession(host: NativeBackendHost, state: PiConversation, patch: Partial<Session> | undefined): void {
  if (!patch || !Object.keys(patch).length) return;
  state.session = host.updateSession(state.workbenchSessionId, patch);
  notify(state, { type: 'session', session: state.session });
}

export function reconcilePiSession(host: NativeBackendHost, state: PiConversation, { entries }: PiEntries): void {
  reconcilePiEntries(host, state, entries);
  if (state.activeTurn) selectPiTurn(state, state.activeTurn);
  if (state.firstMessage) return;
  const first = entries.find(isPiPrompt);
  const text = first ? promptText(first) : undefined;
  if (!text) return;
  state.firstMessage = text;
  patchPiSession(host, state, firstMessageTitlePatch(host.getSession(state.workbenchSessionId), text));
}

export function selectPiTurn(state: PiConversation, entryId: string | undefined): void {
  state.activeTurn = entryId;
  state.activeRunId = entryId ? state.turns.get(entryId)?.runId : undefined;
}

export function persistPiReportedModel(host: NativeBackendHost, state: PiConversation): void {
  const { provider, modelId, thinkingLevel } = state.reported;
  if (state.configuring || state.desired || !provider || !modelId) return;
  const session = host.getSession(state.workbenchSessionId);
  const model = piRuntimeModelValue(state.profile, provider, modelId, thinkingLevel);
  if (session.model !== model) {
    state.session = host.bumpConfig(state.workbenchSessionId, { model });
    notify(state, { type: 'session', session: state.session });
  }
}

export function adoptPiName(host: NativeBackendHost, state: PiConversation, name: string | undefined): void {
  const title = name?.trim().slice(0, PROVIDER_TITLE_LIMIT);
  if (!title || title === host.getSession(state.workbenchSessionId).title) return;
  patchPiSession(host, state, { title, titleSource: 'user' });
}

export function startPiCompaction(host: NativeBackendHost, state: PiConversation, frame: RecordValue): void {
  const reason = str(frame.reason);
  const id = activityId('pi', `compaction:${Date.now().toString(36)}-${++state.compactions}`);
  const activity: NativeActivity = {
    id, kind: 'compaction', status: 'running', title: 'Context compaction',
    startedAt: new Date().toISOString(),
    compaction: { trigger: reason === 'manual' ? 'manual' : 'auto' },
  };
  state.compaction = activity;
  host.emitEvent(state.workbenchSessionId, activityEvent(state.workbenchSessionId, activity));
}

export function endPiCompaction(host: NativeBackendHost, state: PiConversation, frame: RecordValue): void {
  const id = state.compaction?.id;
  if (!id) return;
  state.compaction = undefined;
  const activity: NativeActivity = {
    id, kind: 'compaction', status: frame.aborted === true ? 'stopped' : str(frame.errorMessage) ? 'failed' : 'completed', title: 'Context compaction',
    endedAt: new Date().toISOString(), ...(str(frame.errorMessage) ? { detail: str(frame.errorMessage) } : {}),
  };
  host.emitEvent(state.workbenchSessionId, activityEvent(state.workbenchSessionId, activity));
}
export async function refreshPiContext(state: PiConversation, proc: PiProcess): Promise<void> {
  const rpc = proc.connection.rpc;
  if (!rpc || proc.exited || state.disposed) return;
  const stats = await rpc.request({ type: 'get_session_stats' }, { timeoutMs: 10_000 });
  if (proc.connection.rpc !== rpc || state.disposed) return;
  const usage = record(stats.contextUsage);
  const window = typeof usage?.contextWindow === 'number' ? usage.contextWindow : undefined;
  const tokens = typeof usage?.tokens === 'number' ? usage.tokens : undefined;
  state.context = window !== undefined && tokens !== undefined
    ? { used: tokens, size: window, breakdown: [] }
    : undefined;
  notify(state, { type: 'context', context: state.context });
}

/** Ends one delivery: on the journal when its native entry is known, else as a run-scoped row. */
export async function finishPiDelivery(host: NativeBackendHost, state: PiConversation, delivery: PiDelivery, status: 'completed' | 'failed' | 'cancelled' | 'interrupted', at: string, error?: string): Promise<void> {
  clearTimeout(delivery.receiptTimer);
  state.deliveries.delete(delivery.commandId);
  if (state.proc?.pendingCommandId === delivery.commandId) state.proc.pendingCommandId = undefined;
  if (delivery.entryId) {
    await host.transcript?.endTurn(state.workbenchSessionId, delivery.entryId, status, at, error).catch(() => undefined);
    return;
  }
  const outcome: PiTurnOutcome = { turnId: delivery.commandId, status, at, ...(error ? { error } : {}) };
  const event: NativeWorkbenchEvent = projectPiTurnEnd(outcome, {
    sessionId: state.workbenchSessionId,
    commandId: delivery.commandId,
    runId: delivery.runId,
  });
  host.emitEvent(state.workbenchSessionId, { ...event, nativeId: piTurnEndId(delivery.commandId) });
}

export function piRuntimeTranscript(
  host: NativeBackendHost,
  sessionId: string,
  profile: NativeBackendProfileConfig,
  getState: () => PiConversation | undefined,
  watch: (wake: () => void) => () => void,
): PiTranscriptSource {
  const current = () => { try { return host.getSession(sessionId); } catch { return undefined; } };
  return new PiTranscriptSource({
    sessionId,
    nativeSessionId: () => current()?.nativeSessionId,
    locate: async nativeSessionId => {
      const latest = current();
      return latest ? await findPiTranscript(nativeSessionId, host.getProject(latest.projectId).cwd, str(profile.config.configDir)) : undefined;
    },
    inheritedBytes: nativeSessionId => { const latest = current(); return latest ? inheritedBytes(latest, nativeSessionId) : 0; },
    live: {
      watch,
      streaming: () => [...getState()?.drafts.values() ?? []],
      branch: () => getState()?.branch,
      active: turnId => {
        const state = getState();
        return Boolean(state && (state.settlingTurns.has(turnId)
          || (state.nativeActive && (!state.activeTurn || state.activeTurn === turnId))
          || (state.proc && !state.proc.ready && !state.proc.exited)
          || (state.observing && state.session.terminalId)));
      },
      command: entryId => {
        const known = getState()?.turns.get(entryId);
        if (known) return known;
        // After a restart only the run the dispatcher bound to the echoed entry knows it.
        const runId = host.findRunIdByNativeMessage(sessionId, `msg:${entryId}`);
        const run = runId ? host.listRuns?.(sessionId).find(item => item.id === runId) : undefined;
        return run ? { runId: run.id, commandId: run.commandId } : runId ? { runId } : undefined;
      },
      superseded: entryId => {
        const state = getState();
        if (!state) return [];
        const retired: string[] = [];
        for (const [key, draft] of state.drafts) {
          if (draft.entryId !== entryId) continue;
          retired.push(`draft:${draft.key}`);
          state.drafts.delete(key);
        }
        return retired;
      },
    },
  });
}
