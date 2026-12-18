import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentMention, RoomParticipant, RoomSnapshot, RoomStreamEvent, RoomTurn } from '@contracts';
import { api } from '@/lib/api';
import { newId, reconnectDelay } from '@/lib/utils';

const EMPTY: RoomSnapshot = { participants: [], turns: [] };

function upsertById<T extends { id: string }>(items: readonly T[], next: T): T[] {
  const index = items.findIndex(item => item.id === next.id);
  if (index < 0) return [...items, next];
  const copy = items.slice();
  copy[index] = next;
  return copy;
}

/**
 * Loads and streams multi-participant room state for one conversation.
 * Ordinary conversations with no room participants open no EventSource.
 */
export function useSessionRoom(sessionId: string, enabled: boolean) {
  const [snapshot, setSnapshot] = useState<RoomSnapshot>(EMPTY);
  const [sending, setSending] = useState(false);
  const [streamActive, setStreamActive] = useState(false);
  const sessionRef = useRef(sessionId);
  sessionRef.current = sessionId;

  useEffect(() => {
    setSnapshot(EMPTY);
    setStreamActive(false);
    if (!enabled) return;
    const controller = new AbortController();
    void api.sessionRoom(sessionId, controller.signal)
      .then(data => {
        if (controller.signal.aborted || sessionRef.current !== sessionId) return;
        setSnapshot(data);
        if (data.participants.length > 0 || data.turns.length > 0) setStreamActive(true);
      })
      .catch(() => { /* Older servers or offline sessions degrade silently to ordinary chat. */ });
    return () => controller.abort();
  }, [sessionId, enabled]);

  useEffect(() => {
    if (!enabled || !streamActive) return;
    let source: EventSource | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    let disposed = false;

    const handleEvent = (raw: MessageEvent) => {
      if (disposed || sessionRef.current !== sessionId) return;
      try {
        const parsed = JSON.parse(String(raw.data)) as RoomStreamEvent;
        if (parsed.type === 'snapshot') {
          setSnapshot(parsed.snapshot);
        } else if (parsed.type === 'turn') {
          setSnapshot(prev => ({ ...prev, turns: upsertById(prev.turns, parsed.turn) }));
        } else if (parsed.type === 'participant') {
          setSnapshot(prev => ({ ...prev, participants: upsertById(prev.participants, parsed.participant) }));
        }
      } catch { /* ignore malformed frame */ }
    };

    const connect = () => {
      if (disposed) return;
      source = api.openRoomStream(sessionId);
      source.onopen = () => { attempt = 0; };
      source.addEventListener('snapshot', handleEvent);
      source.addEventListener('turn', handleEvent);
      source.addEventListener('participant', handleEvent);
      source.onerror = () => {
        source?.close();
        source = undefined;
        if (disposed) return;
        const delay = reconnectDelay(attempt);
        attempt += 1;
        retryTimer = setTimeout(connect, delay);
      };
    };

    connect();
    return () => {
      disposed = true;
      if (retryTimer) clearTimeout(retryTimer);
      source?.close();
    };
  }, [sessionId, enabled, streamActive]);

  const send = useCallback(async (input: {
    commandId?: string;
    text: string;
    targets: AgentMention[];
    agents?: AgentMention[];
    includeMain?: boolean;
  }) => {
    const currentId = sessionRef.current;
    setSending(true);
    try {
      const response = await api.sendRoomMessage(currentId, {
        commandId: input.commandId ?? newId(),
        text: input.text,
        targets: input.targets,
        ...(input.agents?.length ? { agents: input.agents } : {}),
        ...(input.includeMain ? { includeMain: true } : {}),
      });
      if (sessionRef.current === currentId) {
        setStreamActive(true);
        setSnapshot(prev => {
          let turns = prev.turns;
          for (const turn of response.turns) turns = upsertById(turns, turn);
          return { ...prev, turns };
        });
      }
      return response;
    } finally {
      if (sessionRef.current === currentId) setSending(false);
    }
  }, []);

  const cancelTurn = useCallback(async (turnId: string) => {
    const currentId = sessionRef.current;
    const { turn } = await api.cancelRoomTurn(currentId, turnId);
    if (sessionRef.current === currentId) {
      setSnapshot(prev => ({ ...prev, turns: upsertById(prev.turns, turn) }));
    }
    return turn;
  }, []);

  const runningCount = snapshot.turns.filter(t => t.status === 'running' || t.status === 'waiting').length;

  return {
    participants: snapshot.participants as readonly RoomParticipant[],
    turns: snapshot.turns as readonly RoomTurn[],
    sending,
    runningCount,
    send,
    cancelTurn,
  };
}
