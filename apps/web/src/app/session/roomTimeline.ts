import type { RoomTurn } from '@contracts';
import type { ProjectedEvent } from '../../../../../packages/timeline/src/projectEvents';
import type { TimelineItem } from './model';

/** Parsed server-injected `<room_*>` context block carried at the head of a room participant's input. */
export interface RoomEnvelopeSection {
  kind: 'brief' | 'history' | 'updates' | 'note';
  content: string;
}

const ROOM_TAG_RE = /^<(room_brief|room_history|room_updates|room_note)>([\s\S]*?)<\/\1>\s*/;

const TAG_KIND: Record<string, RoomEnvelopeSection['kind']> = {
  room_brief: 'brief',
  room_history: 'history',
  room_updates: 'updates',
  room_note: 'note',
};

/** Splits server-injected `<room_*>` blocks from the user's actual prompt text. */
export function parseRoomEnvelope(text: string): { sections: RoomEnvelopeSection[]; body: string } {
  const sections: RoomEnvelopeSection[] = [];
  let remaining = text;
  while (true) {
    const match = ROOM_TAG_RE.exec(remaining);
    if (!match) break;
    const kind = TAG_KIND[match[1]!];
    const content = match[2]!.trim();
    if (kind && content) sections.push({ kind, content });
    remaining = remaining.slice(match[0].length);
  }
  return { sections, body: remaining };
}

export function stripRoomEnvelope(text: string): string {
  return parseRoomEnvelope(text).body;
}

export function isRoomTurnItem(item: TimelineItem): boolean {
  return item.kind === 'assistant' && item.event.type === 'room_turn' && Boolean(item.event.data.roomTurn);
}

export function roomTurnOf(item: TimelineItem): RoomTurn | undefined {
  if (!isRoomTurnItem(item)) return undefined;
  return item.event.data.roomTurn as RoomTurn;
}

interface RoomMessageGroup {
  messageId: string;
  createdAt: string;
  userText: string;
  mentions: RoomTurn['mentions'];
  afterMainRunId?: string;
  turns: RoomTurn[];
}

function groupRoomTurns(turns: readonly RoomTurn[]): RoomMessageGroup[] {
  const byMessage = new Map<string, RoomMessageGroup>();
  const ordered: RoomMessageGroup[] = [];
  for (const turn of turns) {
    let group = byMessage.get(turn.messageId);
    if (!group) {
      group = {
        messageId: turn.messageId,
        createdAt: turn.createdAt,
        userText: turn.userText,
        mentions: turn.mentions,
        ...(turn.afterMainRunId ? { afterMainRunId: turn.afterMainRunId } : {}),
        turns: [],
      };
      byMessage.set(turn.messageId, group);
      ordered.push(group);
    }
    group.turns.push(turn);
  }
  return ordered;
}

function syntheticEvent(id: string, type: string, data: Record<string, unknown>, createdAt: string, lastAt = createdAt): ProjectedEvent {
  return {
    id,
    sessionId: typeof data.roomSessionId === 'string' ? data.roomSessionId : '',
    type,
    data,
    createdAt,
    lastAt,
    projectionKey: id,
    sourceEvents: [],
  } as unknown as ProjectedEvent;
}

function groupToItems(group: RoomMessageGroup, hasMainRunForSameMessage: boolean): TimelineItem[] {
  const items: TimelineItem[] = [];
  // When main was also addressed in the same multi-mention message (`room-main-<messageId>`),
  // the main conversation already renders the user's message bubble.
  if (!hasMainRunForSameMessage) {
    items.push({
      kind: 'user',
      key: `room-user:${group.messageId}`,
      text: group.userText,
      attachments: [],
      ...(group.mentions.length ? { agents: group.mentions } : {}),
      event: syntheticEvent(
        `room-user:${group.messageId}`,
        'room_user',
        { roomMessageId: group.messageId, roomSessionId: group.turns[0]?.roomSessionId },
        group.createdAt,
      ),
    });
  }
  for (const turn of group.turns) {
    const body = turn.answerText ?? turn.draftText ?? '';
    items.push({
      kind: 'assistant',
      key: `room-turn:${turn.id}`,
      text: body,
      phase: 'final_answer',
      event: syntheticEvent(
        `room-turn:${turn.id}`,
        'room_turn',
        { roomTurn: turn, roomSessionId: turn.roomSessionId },
        turn.createdAt,
        turn.completedAt ?? turn.createdAt,
      ),
    });
  }
  return items;
}

function itemTimestamp(item: TimelineItem): number {
  const at = Date.parse(item.event.createdAt);
  return Number.isFinite(at) ? at : 0;
}

/**
 * Interleaves guest room turns into the main conversation's timeline in chronological order,
 * anchoring each group after the main run that preceded it when timestamps are close.
 * Returns the original `timeline` reference unchanged when `turns` is empty.
 */
export function mergeRoomTurnsIntoTimeline(timeline: TimelineItem[], turns: readonly RoomTurn[]): TimelineItem[] {
  if (!turns.length) return timeline;

  const groups = groupRoomTurns(turns);
  const mainMessageIds = new Set<string>();
  const lastIndexByRunId = new Map<string, number>();

  for (let i = 0; i < timeline.length; i += 1) {
    const item = timeline[i]!;
    if (item.kind === 'user' && item.run?.commandId?.startsWith('room-main-')) {
      mainMessageIds.add(item.run.commandId.slice('room-main-'.length));
    }
    const runId = item.event.runId ?? (item.kind === 'user' ? item.run?.id : undefined);
    if (runId) lastIndexByRunId.set(runId, i);
  }

  // Compute an insertion index in `timeline` for each room message group.
  const insertions = new Map<number, TimelineItem[]>();
  const pushAt = (index: number, items: TimelineItem[]) => {
    const list = insertions.get(index);
    if (list) list.push(...items);
    else insertions.set(index, [...items]);
  };

  for (const group of groups) {
    const hasMainTwin = mainMessageIds.has(group.messageId);
    const groupItems = groupToItems(group, hasMainTwin);
    const groupAt = Date.parse(group.createdAt);

    if (hasMainTwin) {
      // Anchor right after the twin main turn finishes (or right after its user bubble if still running).
      const twinUserIdx = timeline.findIndex(item => item.kind === 'user' && item.run?.commandId === `room-main-${group.messageId}`);
      if (twinUserIdx >= 0) {
        let endIdx = twinUserIdx + 1;
        while (endIdx < timeline.length && timeline[endIdx]!.kind !== 'user') endIdx += 1;
        pushAt(endIdx, groupItems);
        continue;
      }
    }

    let anchorIndex = -1;
    if (group.afterMainRunId) {
      const idx = lastIndexByRunId.get(group.afterMainRunId);
      if (idx !== undefined) anchorIndex = idx + 1;
    }

    // Find the first user turn that strictly starts after `group.createdAt`, starting from anchor.
    let insertAt = timeline.length;
    const startSearch = Math.max(0, anchorIndex);
    if (Number.isFinite(groupAt)) {
      for (let i = startSearch; i < timeline.length; i += 1) {
        const item = timeline[i]!;
        if (item.kind === 'user' && itemTimestamp(item) > groupAt) {
          insertAt = i;
          break;
        }
      }
    }
    pushAt(insertAt, groupItems);
  }

  const merged: TimelineItem[] = [];
  for (let i = 0; i <= timeline.length; i += 1) {
    const before = insertions.get(i);
    if (before) merged.push(...before);
    if (i < timeline.length) merged.push(timeline[i]!);
  }
  return merged;
}
