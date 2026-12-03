import { useEffect, useMemo, useRef } from 'react';
import type { SessionOutputsSummary } from '@contracts';
import type { TimelineItem } from '../session/model';
import { sessionOutputs, type EditCacheEntry, type SessionOutput } from '../session/sessionAsideModel';
import { clearSessionLiveOutputs, publishSessionLiveOutputs } from '../workspace/sessionLiveOutputs';

/** Project-relative paths a write tool still in flight is editing, in the order they first appear. */
export function liveEditingPaths(timeline: readonly TimelineItem[], root: string | undefined): string[] {
  const base = root ? `${root.replace(/\\/g, '/').replace(/\/+$/, '')}/` : '';
  const seen = new Set<string>();
  const paths: string[] = [];
  const pushRaw = (raw: unknown) => {
    if (typeof raw !== 'string' || !raw.trim()) return;
    const normalized = raw.replace(/\\/g, '/').trim();
    const rel = base && normalized.startsWith(base) ? normalized.slice(base.length) : normalized;
    if (rel && !seen.has(rel)) {
      seen.add(rel);
      paths.push(rel);
    }
  };
  const isWriteTool = (data: Record<string, unknown>) => {
    const kind = typeof data.kind === 'string' ? data.kind.toLowerCase() : '';
    if (kind === 'edit' || kind === 'write' || kind === 'delete') return true;
    const name = String(data.toolName ?? data.name ?? data.title ?? '').toLowerCase();
    return /\b(edit|multiedit|write|notebookedit|str_replace|apply_patch|patch|delete_file|remove_file)\b/.test(name);
  };
  for (const item of timeline) {
    if (item.kind !== 'tool') continue;
    const data = item.event.data && typeof item.event.data === 'object' ? (item.event.data as Record<string, unknown>) : undefined;
    if (!data) continue;
    const status = data.status;
    if (status !== 'pending' && status !== 'in_progress' && status !== 'running') continue;
    const writeTool = isWriteTool(data);
    const content = Array.isArray(data.content) ? data.content : [];
    let foundDiffBlock = false;
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      const entry = block as Record<string, unknown>;
      if (entry.type === 'diff' && typeof entry.path === 'string') {
        foundDiffBlock = true;
        pushRaw(entry.path);
      }
    }
    if (!writeTool && !foundDiffBlock) continue;
    pushRaw(data.path ?? data.file_path ?? data.filePath ?? data.notebook_path);
    const rawInput = data.rawInput && typeof data.rawInput === 'object' ? (data.rawInput as Record<string, unknown>) : undefined;
    if (rawInput) {
      pushRaw(rawInput.path ?? rawInput.file_path ?? rawInput.filePath ?? rawInput.notebook_path ?? rawInput.target_file);
      if (Array.isArray(rawInput.edits)) {
        for (const edit of rawInput.edits) {
          if (edit && typeof edit === 'object') pushRaw((edit as Record<string, unknown>).path ?? (edit as Record<string, unknown>).file_path);
        }
      }
    }
    if (Array.isArray(data.locations)) {
      for (const loc of data.locations) {
        if (loc && typeof loc === 'object') pushRaw((loc as Record<string, unknown>).path);
      }
    }
  }
  return paths;
}

/**
 * The conversation's net file outputs and the paths being edited right now, published to the
 * workspace for the panes outside this session; withdrawn when the session goes away. The assistant's
 * conversation works on no project, so it publishes nothing.
 */
export function useNativeLiveOutputs({ sessionId, projectId, root, assistant, outputs, timeline, timelineVersion }: {
  sessionId: string;
  projectId: string;
  root: string | undefined;
  assistant: boolean;
  /** The server's aggregate; undefined on older servers, which leaves the client to derive it. */
  outputs: SessionOutputsSummary | undefined;
  timeline: readonly TimelineItem[];
  timelineVersion: number;
}) {
  const liveOutputCache = useRef(new WeakMap<object, EditCacheEntry>());
  const liveOutputItems = useMemo<readonly SessionOutput[]>(() => (
    outputs !== undefined ? outputs.items : sessionOutputs(timeline, root, liveOutputCache.current)
  ), [outputs, timeline, timelineVersion, root]);
  const liveOutputTotal = outputs !== undefined ? outputs.total : liveOutputItems.length;
  const editingPaths = useMemo<readonly string[]>(() => assistant ? [] : liveEditingPaths(timeline, root), [assistant, root, timeline, timelineVersion]);
  useEffect(() => {
    if (assistant) {
      clearSessionLiveOutputs(sessionId);
      return;
    }
    publishSessionLiveOutputs({
      sessionId,
      projectId,
      ...(root ? { root } : {}),
      items: liveOutputItems,
      total: liveOutputTotal,
      editingPaths,
      updatedAt: Date.now(),
    });
  }, [assistant, sessionId, projectId, root, liveOutputItems, liveOutputTotal, editingPaths]);
  useEffect(() => () => clearSessionLiveOutputs(sessionId), [sessionId]);
  return { liveOutputItems, editingPaths };
}
