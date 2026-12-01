import { randomUUID } from 'node:crypto';
import { MODEL_CHAT_DEFAULT_CONFIG } from '../../../../../packages/contracts/src/index.js';
import type { LaneWriter, TranscriptSource } from '../../journal/ingest.js';
import {
  activePathOf,
  answerEvent,
  appendRecord,
  buildChatTree,
  readRecordsAsync,
  recordEvents,
  type ChatRecord,
  type TurnRecord,
} from './history.js';

/** One answer being written (up to `MODEL_CHAT_BUDGET.maxCompareModels` concurrently per session). */
export interface LiveStream {
  turnId: string;
  runId: string;
  assistantId: string;
  parentId: string;
  modelSelection: string;
  model?: string;
  compareGroupId?: string;
  text: string;
  reasoning: string;
  startedAt: string;
  abort: AbortController;
  done: Promise<void>;
}

function parseChatCursor(cursor: string | null): { count: number; lastId?: string; editCount?: number } {
  if (!cursor) return { count: 0 };
  if (/^\d+$/.test(cursor)) {
    const n = Number(cursor);
    return { count: Number.isSafeInteger(n) ? n : 0 };
  }
  const match = /^(\d+):([^:]*):(\d+)$/.exec(cursor);
  if (!match) return { count: 0 };
  const count = Number(match[1]);
  const editCount = Number(match[3]);
  if (!Number.isSafeInteger(count) || !Number.isSafeInteger(editCount)) return { count: 0 };
  return { count, lastId: match[2] || undefined, editCount };
}

/**
 * The chat file as the journal reads it. Projects only the active branch linearly into the journal;
 * when a branch switch or assistant edit diverges from what was already ingested, rebuilds the lane
 * under a fresh generation so timeline, search, and older clients stay consistent.
 */
export class ChatTranscriptSource implements TranscriptSource {
  constructor(
    private readonly sessionId: string,
    private readonly nativeSessionId: () => string,
    private readonly file: string,
    private readonly live: ReadonlyMap<string, ReadonlyMap<string, LiveStream>>,
  ) {}

  identity(): string { return this.nativeSessionId(); }

  async pull(w: LaneWriter, signal: AbortSignal): Promise<{ caughtUp: boolean }> {
    await this.read(w, signal);
    return { caughtUp: !signal.aborted };
  }

  async drain(w: LaneWriter): Promise<void> { await this.read(w.scratch ?? w); }

  private async read(w: LaneWriter, signal?: AbortSignal): Promise<void> {
    const records = await readRecordsAsync(this.file, signal);
    if (signal?.aborted) return;
    const sessionLive = this.live.get(this.sessionId);
    const liveTurnIds = new Set<string>();
    const liveParentIds = new Set<string>();
    if (sessionLive) {
      for (const item of sessionLive.values()) {
        liveTurnIds.add(item.turnId);
        liveParentIds.add(item.parentId);
      }
    }
    // A question this process is not answering was cut off by a restart (or a write that failed); each is closed where it stopped.
    const unanswered: Array<Extract<ChatRecord, { kind: 'user' }>> = [];
    const answeredTurns = new Set<string>(), answeredParents = new Set<string>();
    for (let index = records.length - 1; index >= 0; index--) {
      const record = records[index]!;
      if (record.kind === 'assistant') {
        answeredTurns.add(record.turnId);
        if (record.parentId) answeredParents.add(record.parentId);
      } else if (record.kind === 'user' && !liveTurnIds.has(record.turnId) && !liveParentIds.has(record.id)
        && !answeredTurns.has(record.turnId) && !answeredParents.has(record.id)) {
        unanswered.push(record);
      }
    }
    unanswered.reverse();
    for (const open of unanswered) {
      const closed: ChatRecord = {
        kind: 'assistant', id: randomUUID(), parentId: open.id, turnId: open.turnId,
        ...(open.runId ? { runId: open.runId } : {}),
        at: new Date().toISOString(), text: '', status: 'interrupted',
        error: 'Riffet restarted while the answer was being written',
      };
      appendRecord(this.file, closed);
      records.push(closed);
    }

    const tree = buildChatTree(records, MODEL_CHAT_DEFAULT_CONFIG);
    const active: TurnRecord[] = activePathOf(tree.nodes, tree.activeLeafId).map(node => {
      if (node.kind === 'user') {
        return {
          kind: 'user', id: node.id, ...(node.parentId !== undefined ? { parentId: node.parentId } : {}),
          turnId: node.turnId, ...(node.runId !== undefined ? { runId: node.runId } : {}),
          at: node.at, text: node.text, commandId: node.commandId,
          ...(node.attachments?.length ? { attachments: node.attachments } : {}),
          ...(node.editedFrom !== undefined ? { editedFrom: node.editedFrom } : {}),
        };
      }
      if (node.kind === 'clear') {
        return {
          kind: 'clear', id: node.id, ...(node.parentId !== undefined ? { parentId: node.parentId } : {}),
          turnId: node.turnId, ...(node.runId !== undefined ? { runId: node.runId } : {}),
          at: node.at, commandId: node.commandId,
        };
      }
      return {
        kind: 'assistant', id: node.id, ...(node.parentId !== undefined ? { parentId: node.parentId } : {}),
        turnId: node.turnId, ...(node.runId !== undefined ? { runId: node.runId } : {}),
        at: node.at, text: node.text, ...(node.reasoning !== undefined ? { reasoning: node.reasoning } : {}),
        status: node.status, ...(node.error !== undefined ? { error: node.error } : {}),
        ...(node.model !== undefined ? { model: node.model } : {}),
        ...(node.dropped !== undefined ? { dropped: node.dropped } : {}),
      };
    });

    const parsed = parseChatCursor(w.cursor);
    let next = parsed.count;
    const diverged = next > active.length
      || (next > 0 && parsed.lastId !== undefined && active[next - 1]?.id !== parsed.lastId)
      || (next > 0 && parsed.editCount !== undefined && parsed.editCount !== tree.editCount);
    if (diverged) {
      w.rebuild('identity-changed');
      next = 0;
    }

    const formatCursor = (count: number) => `${count}:${count > 0 ? active[count - 1]!.id : ''}:${tree.editCount}`;
    // A mark follows the rows it closes and precedes the cursor that passes it, so a read cut short redoes it.
    for (; next < active.length; next += 1) {
      const raw = active[next]!;
      const prev = next > 0 ? active[next - 1] : undefined;
      // When an assistant reply came from a `rerunUserId`, unify its turnId onto the paired user turn
      // so the original user turnId is always settled and never left hanging open in the journal.
      const record = raw.kind === 'assistant' && prev?.kind === 'user' && raw.turnId !== prev.turnId
        ? { ...raw, turnId: prev.turnId }
        : raw;
      w.turnStarted(record.turnId, record.at, record.runId);
      w.commit({ events: recordEvents(this.sessionId, record), cursor: formatCursor(next) });
      if (record.kind !== 'user') w.turnEnded(record.turnId, record.kind === 'clear' ? 'completed' : record.status, record.at, record.kind === 'clear' ? undefined : record.error);
      w.commit({ events: [], cursor: formatCursor(next + 1) });
    }

    const activeTail = active.at(-1);
    const activeTailId = activeTail?.id;
    let primaryLive: LiveStream | undefined;
    if (sessionLive && sessionLive.size > 0) {
      for (const item of sessionLive.values()) {
        if (item.parentId === activeTailId) { primaryLive = item; break; }
      }
      primaryLive ??= sessionLive.values().next().value;
    }
    const draftTurnId = primaryLive && activeTail?.kind === 'user' && primaryLive.parentId === activeTail.id
      ? activeTail.turnId
      : primaryLive?.turnId;
    if (primaryLive && draftTurnId && (primaryLive.text || primaryLive.reasoning) && w.turnEndStatus(draftTurnId) === undefined) {
      const base = { sequence: 0, sessionId: this.sessionId, runId: primaryLive.runId, nativeTurnId: draftTurnId, createdAt: new Date().toISOString() };
      const drafts = [
        ...(primaryLive.reasoning ? [answerEvent(base, primaryLive.assistantId, 'reasoning', primaryLive.reasoning)] : []),
        ...(primaryLive.text ? [answerEvent(base, primaryLive.assistantId, 'text', primaryLive.text)] : []),
      ].map(event => ({ finalId: event.nativeId, event }));
      w.commit({ events: [], drafts, cursor: formatCursor(next) });
    }
  }
}
