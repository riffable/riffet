import { join } from 'node:path';
import type { NativeWorkbenchEvent } from '@contracts';
import type { AgentSessionView } from '@riffet/plugin-api/experimental/agent';
import { parentBatchCurrent } from './jobs.js';
import { Transcript, visible } from './transcript.js';
import { SUBAGENT_IDLE_MS, SUBAGENT_POLL_MS, subagentWorking, type ParentTranscriptBatch, type SubagentWatch, type Watch, type WatchMessage } from './watch.js';

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const str = (value: unknown) => (typeof value === 'string' ? value : undefined);

/** What a watch announces about one subagent; `running` only when it is part of the news. */
export function subagentMessage(item: SubagentWatch, events: NativeWorkbenchEvent[], running?: boolean): WatchMessage {
  return { type: 'subagent', toolCallId: item.toolCallId, agentId: item.transcript.chatId, ...(item.subagentType ? { subagentType: item.subagentType } : {}), events, ...(running !== undefined ? { running } : {}) };
}

export function subagentRunning(watch: Watch, item: SubagentWatch): boolean {
  return subagentWorking(item.toolCallId, item.lastChangeAt, watch.openStoresKnown ? watch.openSubagentCalls : undefined);
}

/** Following another conversation invalidates every association derived from the old one. */
export function clearDerivedState(watch: Watch): void {
  watch.idleTurn = undefined;
  for (const item of watch.subagents.values()) item.transcript.close();
  watch.subagents.clear();
  watch.jobs.clear();
  watch.subagentByToolCallId.clear();
  watch.agentCalls.clear();
  watch.subagentDescriptors.clear();
}

/**
 * Re-reads the stores of the subagents this watch follows, as part of reading `batch` of the parent chat.
 * Returns their new events, or `undefined` when the parent moved on to another reading meanwhile.
 */
export async function refreshSubagents(watch: Watch, batch: ParentTranscriptBatch, dir: string, sessionId: string): Promise<NativeWorkbenchEvent[] | undefined> {
  const events: NativeWorkbenchEvent[] = [];
  for (const item of [...watch.subagents.values()]) {
    let update: ReturnType<Transcript['refresh']>;
    if (!item.lastCheckedAt || Date.now() - item.lastCheckedAt >= SUBAGENT_POLL_MS) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (!parentBatchCurrent(watch, batch)) return undefined;
      item.lastCheckedAt = Date.now();
      item.closed = false;
      update = item.transcript.refresh();
    }
    if (update) {
      item.lastChangeAt = Date.now();
      item.closed = false;
      rememberSubagent(watch, item);
    }
    // Whether it is still working is what its own store says, not what the launching tool call
    // said: a backgrounded Task answers immediately and carries on.
    const running = subagentRunning(watch, item);
    if (running !== item.running) {
      item.running = running;
      watch.emit(subagentMessage(item, [], running));
    }
    // Quiet stores still receive periodic root checks in case a long-running shell writes later.
    // Drop the reader after a minute, while keeping its bounded event cache and generation.
    if (Date.now() - item.lastChangeAt > SUBAGENT_IDLE_MS) {
      if (!item.closed) item.transcript.releaseReader();
      item.closed = true;
      continue;
    }
    if (!update) continue;
    events.push(...update.events);
    discoverSubagents(watch, update.events, dir, sessionId);
    if (update.reset || update.events.length) watch.emit(subagentMessage(item, visible(update.events)));
  }
  return events;
}

function rememberSubagent(watch: Watch, item: SubagentWatch): void {
  watch.subagentDescriptors.delete(item.toolCallId);
  watch.subagentDescriptors.set(item.toolCallId, {
    toolCallId: item.toolCallId,
    agentId: item.transcript.chatId,
    ...(item.subagentType ? { subagentType: item.subagentType } : {}),
    lastUsedAt: Date.now(),
  });
  while (watch.subagentDescriptors.size > 512) watch.subagentDescriptors.delete(watch.subagentDescriptors.keys().next().value!);
}

function rehydrateSubagent(watch: Watch, toolCallId: string, session: AgentSessionView, dir: string): SubagentWatch | undefined {
  const descriptor = watch.subagentDescriptors.get(toolCallId);
  let agentId: string;
  let subagentType: string | undefined;
  if (descriptor) {
    agentId = descriptor.agentId;
    subagentType = descriptor.subagentType;
    descriptor.lastUsedAt = Date.now();
    watch.subagentDescriptors.delete(toolCallId);
    watch.subagentDescriptors.set(toolCallId, descriptor);
  } else {
    const mappedId = watch.subagentByToolCallId.get(toolCallId);
    const meta = mappedId ? watch.metas.get(mappedId) : undefined;
    const info = meta?.subagentInfo;
    const rootId = session.nativeSessionId ?? watch.chat?.chatId;
    const parentIds = new Set([
      rootId,
      ...[...watch.subagents.values()].map((item) => item.transcript.chatId),
      ...[...watch.subagentDescriptors.values()].map((item) => item.agentId),
    ].filter((id): id is string => Boolean(id)));
    const related = info?.toolCallId === toolCallId && (
      Boolean(info.parentAgentId && parentIds.has(info.parentAgentId)) ||
      Boolean(info.rootParentAgentId && parentIds.has(info.rootParentAgentId))
    );
    if (!mappedId || !related || !info) return undefined;
    agentId = mappedId;
    subagentType = watch.agentCalls.get(toolCallId);
  }
  if (!/^[0-9a-f-]{36}$/i.test(agentId) || !makeSubagentRoom(watch)) return undefined;
  const transcript = new Transcript(agentId, join(dir, agentId, 'store.db'), session.id);
  const item: SubagentWatch = { toolCallId, ...(subagentType ? { subagentType } : {}), transcript, lastChangeAt: Date.now() };
  watch.subagents.set(toolCallId, item);
  rememberSubagent(watch, item);
  return item;
}

/**
 * Follows the subagents the CLI is working in before the parent transcript names them. Cursor
 * records a Task call's agent id only with its result, which a foreground Task returns when the
 * subagent is done; until then the open store is the only sign the subagent exists.
 * Returns what the adopted subagents did before, for the job follower.
 */
export function adoptOpenSubagents(watch: Watch, session: AgentSessionView, dir: string): NativeWorkbenchEvent[] {
  const events: NativeWorkbenchEvent[] = [];
  for (const toolCallId of watch.openSubagentCalls) {
    if (watch.subagents.has(toolCallId)) continue;
    const item = rehydrateSubagent(watch, toolCallId, session, dir);
    if (!item) continue;
    item.closed = false;
    item.lastCheckedAt = Date.now();
    const update = item.transcript.refresh();
    if (update) {
      item.lastChangeAt = Date.now();
      rememberSubagent(watch, item);
      // What it did before being adopted, like any later batch, may have started nested
      // subagents or background shells.
      events.push(...update.events);
      discoverSubagents(watch, update.events, dir, session.id);
    }
    item.running = subagentRunning(watch, item);
    watch.emit(subagentMessage(item, visible(update?.events ?? []), item.running));
  }
  return events;
}

function makeSubagentRoom(watch: Watch): boolean {
  if (watch.subagents.size < 32) return true;
  const candidates = [...watch.subagents.values()].sort((a, b) => {
    const aIdle = a.closed || !subagentRunning(watch, a);
    const bIdle = b.closed || !subagentRunning(watch, b);
    if (aIdle !== bIdle) return aIdle ? -1 : 1;
    return a.lastChangeAt - b.lastChangeAt;
  });
  const oldest = candidates[0];
  if (!oldest) return false;
  rememberSubagent(watch, oldest);
  oldest.transcript.close();
  watch.subagents.delete(oldest.toolCallId);
  return true;
}

/** Discover child stores only from newly mapped events; old transcript history is not rescanned. */
export function discoverSubagents(watch: Watch, events: NativeWorkbenchEvent[], dir: string, sessionId: string): string[] {
  const created: string[] = [];
  for (const event of events) {
    if (event.type !== 'tool_call' || event.data.kind !== 'agent') continue;
    const toolCallId = String(event.data.toolCallId ?? '');
    if (!toolCallId) continue;
    const subagent = event.data.subagent as { type?: string } | undefined;
    watch.agentCalls.set(toolCallId, subagent?.type);
    while (watch.agentCalls.size > 2048) watch.agentCalls.delete(watch.agentCalls.keys().next().value!);
    // A subagent adopted from its open store was followed before this call reached the transcript.
    const adopted = watch.subagents.get(toolCallId);
    if (adopted && !adopted.subagentType && subagent?.type) adopted.subagentType = subagent.type;
  }
  for (const event of events) {
    if (event.type !== 'tool_call_update') continue;
    const toolCallId = String(event.data.toolCallId ?? '');
    const result = isRecord(event.data.subagentResult) ? event.data.subagentResult : undefined;
    const agentId = str(result?.agentId) ?? watch.subagentByToolCallId.get(toolCallId);
    if (!toolCallId || !agentId || watch.subagents.has(toolCallId)) continue;
    if (!/^[0-9a-f-]{36}$/i.test(agentId)) continue;
    if (!makeSubagentRoom(watch)) continue;
    const subagentType = watch.agentCalls.get(toolCallId);
    watch.subagents.set(toolCallId, { toolCallId, ...(subagentType ? { subagentType } : {}), transcript: new Transcript(agentId, join(dir, agentId, 'store.db'), sessionId), lastChangeAt: Date.now() });
    created.push(toolCallId);
  }
  return created;
}
