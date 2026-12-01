import { randomUUID } from 'node:crypto';
import { STREAM_QUEUE_BYTES, STREAM_QUEUE_FRAMES } from '../../../../../packages/contracts/src/budgets.js';
import type { NativeStatus } from '../../../../../packages/contracts/src/index.js';
import { withActivity } from '../../journal/activity.js';
import type { NativeBackendHost } from '../types.js';
import { piRuntimeModelValue } from './models.js';
import {
  adoptPiName, bindPiReceipt, endPiCompaction, handlePiUpdate, persistPiReportedModel,
  restorePiDeliveries, selectPiTurn, startPiCompaction,
} from './runtime-reconcile.js';
import { piTurns, readReported, record, str, wake, type PiConversation, type PiDelivery, type PiProcess, type RecordValue } from './runtime-shared.js';

export function handlePiEvent(
  host: NativeBackendHost,
  state: PiConversation,
  proc: PiProcess,
  frame: RecordValue,
  actions: {
    onStatus(): void;
    onSettled(): void;
    onUnconfirmed(delivery: PiDelivery, reason: string | undefined, outcome?: 'failed' | 'cancelled'): void;
    onInteractionEnd(): void;
    canPersistModel(): boolean;
  },
): void {
  const { onStatus, onSettled, onUnconfirmed, onInteractionEnd, canPersistModel } = actions;
  switch (frame.type) {
    case 'before_agent_start':
      selectPiTurn(state, undefined);
      proc.lastAssistant = undefined;
      // Pi may already be waiting inside a before_agent_start extension.
      state.nativeActive = true;
      state.failure = undefined;
      onStatus();
      return;
    case 'agent_start':
      state.nativeActive = true;
      onStatus();
      return;
    case 'riffet_input_receipt':
      if (proc.pendingCommandId === frame.commandId) proc.pendingCommandId = undefined;
      if (typeof frame.commandId === 'string' && !state.deliveries.has(frame.commandId)) restorePiDeliveries(host, state);
      bindPiReceipt(host, state, frame);
      if (state.activeTurn) selectPiTurn(state, state.activeTurn);
      wake(state);
      onStatus();
      return;
    case 'riffet_input_unresolved': {
      const id = str(frame.commandId);
      if (proc.pendingCommandId === id) proc.pendingCommandId = undefined;
      const delivery = id ? state.deliveries.get(id) : undefined;
      if (delivery) onUnconfirmed(delivery, str(frame.reason), frame.cancelled === true ? 'cancelled' : frame.failed === true ? 'failed' : undefined);
      else onStatus();
      return;
    }
    case 'riffet_active_entry': {
      const entryId = str(frame.entryId);
      // A TUI steer or follow-up writes its own user entry. Its assistant output and outcome
      // belong to that entry while the transcript closes the preceding one from its own rows.
      if (state.activeTurn && entryId && entryId !== state.activeTurn) {
        const previous = state.turns.get(state.activeTurn);
        if (previous) state.deliveries.delete(previous.commandId);
      }
      selectPiTurn(state, entryId);
      onStatus();
      return;
    }
    case 'message_start': {
      const message = record(frame.message);
      if (message?.role === 'assistant') {
        state.assistantStep++;
        state.metering.start(state.assistantStep, state.activeTurn, state.activeRunId);
      }
      return;
    }
    case 'message_update':
      handlePiUpdate(state, frame);
      return;
    case 'message_end':
      handlePiMessageEnd(state, proc, frame);
      return;
    case 'session_tree':
      observePiBranch(state, frame.newLeafId, frame.entryCount);
      wake(state);
      return;
    case 'turn_end':
    case 'tool_execution_end':
    case 'entry_appended':
      wake(state);
      return;
    case 'agent_settled':
      onSettled();
      return;
    case 'compaction_start':
      startPiCompaction(host, state, frame);
      onStatus();
      return;
    case 'compaction_end':
      endPiCompaction(host, state, frame);
      onStatus();
      return;
    case 'model_select':
      state.reported = { ...state.reported, ...readReported(frame) };
      if (canPersistModel()) persistPiReportedModel(host, state);
      onStatus();
      return;
    case 'thinking_level_changed':
    case 'thinking_level_select': {
      const level = str(frame.level);
      if (level) state.reported.thinkingLevel = level;
      if (canPersistModel()) persistPiReportedModel(host, state);
      onStatus();
      return;
    }
    case 'session_info_changed':
      adoptPiName(host, state, str(frame.name));
      return;
    case 'project_trust':
    case 'ui_prompt_start':
      state.terminalAttention = frame;
      onStatus();
      return;
    case 'ui_prompt_end':
      state.terminalAttention = undefined;
      onStatus();
      onInteractionEnd();
      return;
    default:
  }
}

function handlePiMessageEnd(state: PiConversation, proc: PiProcess, frame: RecordValue): void {
  const message = record(frame.message);
  if (message?.role === 'assistant') {
    proc.lastAssistant = { stopReason: message.stopReason, errorMessage: message.errorMessage };
    state.metering.finish(state.assistantStep, message, state.activeTurn, state.activeRunId);
    for (const draft of state.drafts.values()) {
      if (draft.assistantStep !== state.assistantStep) continue;
      if (typeof message.timestamp === 'number') draft.messageTimestamp = message.timestamp;
      const block = Array.isArray(message.content) ? record(message.content[draft.contentIndex]) : undefined;
      const finalText = draft.thought ? block?.thinking : block?.text;
      if (typeof finalText === 'string') draft.text = finalText;
    }
  }
  wake(state);
}

export function observePiBranch(state: PiConversation, leaf: unknown, count: unknown): void {
  if (leaf !== null && typeof leaf !== 'string') return;
  const entryCount = typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count : undefined;
  if (state.branch?.leaf !== leaf || state.branch.entryCount !== entryCount) {
    state.branch = { id: randomUUID(), leaf, entryCount };
  }
}

export function bufferPiSnapshotEvent(proc: PiProcess, frame: RecordValue): boolean {
  const events = proc.snapshotEvents;
  if (!events) return false;
  events.bytes += Buffer.byteLength(JSON.stringify(frame));
  if (events.frames.length >= STREAM_QUEUE_FRAMES || events.bytes > STREAM_QUEUE_BYTES) {
    proc.connection.rpc?.close(new Error('Pi sent too many events before its state snapshot'));
    return true;
  }
  events.frames.push(frame);
  return true;
}

export function isPiBusy(state: PiConversation): boolean {
  return state.nativeActive || Boolean(state.compaction || state.proc?.settling || state.proc?.pendingCommandId)
    || [...state.deliveries.values()].some(delivery => !delivery.recovered);
}

export function piStatus(state: PiConversation): NativeStatus {
  const proc = state.proc;
  const notice = state.failure ?? (proc?.ready ? state.connectionFailure : undefined);
  const phase = piTurns.report(state, state.terminalAttention
    ? 'attention'
    : isPiBusy(state) ? 'busy'
    : proc && !proc.ready ? 'starting'
    : !proc && (state.failure || state.connectionFailure) ? 'offline' : 'idle', 'protocol');
  const model = state.reported.provider && state.reported.modelId
    ? piRuntimeModelValue(state.profile, state.reported.provider, state.reported.modelId, state.reported.thinkingLevel)
    : str(state.session.model);
  const activeTurn = state.nativeSessionId && state.activeTurn ? {
    nativeSessionId: state.nativeSessionId, turnId: state.activeTurn,
    ...(state.activeRunId ? { ownerRunId: state.activeRunId } : {}),
  } : undefined;
  const pendingRun = proc?.pendingCommandId ? state.deliveries.get(proc.pendingCommandId)?.runId : undefined;
  const activeTurnId = activeTurn ? state.activeRunId ?? activeTurn.turnId : pendingRun;
  return withActivity({
    phase,
    ...(state.terminalAttention ? {
      requiredAction: { reason: state.terminalAttention.type === 'project_trust' ? 'trust' as const : 'terminal' as const, target: 'terminal' as const },
    } : {}),
    ...(model ? { model } : {}),
    ...(activeTurn ? { activeTurn } : {}),
    ...(activeTurnId ? { activeTurnId } : {}),
    ...(state.connectionFailure && !proc?.ready ? { connection: { state: 'failed' as const, message: state.connectionFailure } }
      : proc && !proc.ready && !proc.connection.rpc ? { connection: { state: 'reconnecting' as const } } : {}),
    ...(notice ? { notice, noticeLevel: 'error' as const } : {}),
  }, state.compaction ? [state.compaction] : []);
}
