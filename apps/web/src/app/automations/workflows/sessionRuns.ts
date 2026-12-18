import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { WORKFLOW_BUDGET, type WorkflowRun } from '@contracts';
import { api } from '@/lib/api';
import { useVisibleInterval } from '@/lib/use-visible-interval';
import { timelineItemTime, type TimelineItem } from '../../session/model';

const changes = new EventTarget();
type Feed = Awaited<ReturnType<typeof api.sessionWorkflows>>;
export type SessionCollaboration = WorkflowRun | NonNullable<Feed['draft']>;

/** Hint only. A mounted conversation re-reads its own persisted runs and draft. */
export function refreshCollaborations(sessionId: string) {
  changes.dispatchEvent(new Event(sessionId));
}

export function rememberRun(run: WorkflowRun) {
  if (run.sessionId) refreshCollaborations(run.sessionId);
}

export function useSessionCollaborations(sessionId: string, enabled: boolean, timeline: TimelineItem[], working: boolean) {
  const empty = useMemo(() => new Map<string, SessionCollaboration[]>(), []);
  const [snapshot, setSnapshot] = useState<Feed & { id: string }>();
  const pending = useRef(false);
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision(v => v + 1), []);
  const feed = snapshot?.id === sessionId ? snapshot : undefined;
  // The Agent can replace its draft during a turn. Read the stored result once the turn settles.
  const active = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (enabled && !working && active.current === sessionId) refresh();
    active.current = working && enabled ? sessionId : undefined;
  }, [enabled, sessionId, working, refresh]);
  useEffect(() => {
    if (!enabled) return;
    changes.addEventListener(sessionId, refresh);
    return () => changes.removeEventListener(sessionId, refresh);
  }, [enabled, sessionId, refresh]);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    pending.current = true;
    void api.sessionWorkflows(sessionId, controller.signal).then(({ runs, draft }) => {
      if (!controller.signal.aborted) setSnapshot({ id: sessionId, runs, draft });
    }).catch(() => { /* Older peers have no collaboration feed. Preserve the last known data offline. */ })
      .finally(() => { if (!controller.signal.aborted) pending.current = false; });
    return () => controller.abort();
  }, [sessionId, enabled, revision]);
  useVisibleInterval(() => { if (!pending.current) refresh(); }, WORKFLOW_BUDGET.pollMs, Boolean(enabled && feed?.runs.some(r => ['running', 'waiting', 'paused'].includes(r.status))));
  return useMemo(() => {
    if (!enabled || !feed || (!feed.runs.length && !feed.draft)) return empty;
    const byNextUser = new Map<string, SessionCollaboration[]>();
    const prompts = timeline.filter(item => item.kind === 'user');
    const entries: SessionCollaboration[] = [...feed.runs];
    if (feed.draft) entries.push(feed.draft);
    let next = 0;
    for (const entry of entries.sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      while (next < prompts.length && timelineItemTime(prompts[next]!) <= entry.createdAt) next++;
      const key = prompts[next]?.key ?? '';
      const items = byNextUser.get(key) ?? [];
      items.push(entry);
      byNextUser.set(key, items);
    }
    return byNextUser;
  }, [enabled, feed, timeline, empty]);
}
