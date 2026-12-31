import type { EditorState } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { FILE_BUDGET, TEXT_CACHE_BYTES } from '@contracts';
import { registerCache } from '@/lib/cache-registry';
import type { WorkbenchStores } from '../state/stores';

/**
 * Bounded LRU of serialized CodeMirror sessions. Only document, undo/redo, folds, selection and
 * scroll position survive. The mounted view owns its extensions, decorations and callbacks.
 * Unsaved edits live in `fileDrafts`.
 * Bounded by both `FILE_BUDGET.draftsKept` and a share of `TEXT_CACHE_BYTES.web`.
 */
interface CachedEditorSession {
  serialized: string;
  scrollTop: number;
  scrollLeft: number;
  bytes: number;
}

interface EditorSessionHandle {
  readonly key: string;
  /** True once `drop` or `dropUnder` invalidated this key while the view was mounted. */
  readonly dropped: boolean;
  release(): void;
}

const MAX_SESSION_BYTES = Math.floor(TEXT_CACHE_BYTES.web / 4);

// perf-rules: allow bounded LRU capped by FILE_BUDGET.draftsKept and MAX_SESSION_BYTES in touch()
const sessions = new Map<string, CachedEditorSession>();
// perf-rules: allow active mounted CodeView handles removed on unmount
const activeHandles = new Set<{ key: string; dropped: boolean }>();
const watchedWorkspaces = new WeakSet<WorkbenchStores['workspace']>();
let totalBytes = 0;

function removeKey(key: string): void {
  const existing = sessions.get(key);
  if (!existing) return;
  sessions.delete(key);
  totalBytes -= existing.bytes;
}

function touch(key: string, entry: CachedEditorSession): void {
  removeKey(key);
  if (entry.bytes > MAX_SESSION_BYTES) return;
  sessions.set(key, entry);
  totalBytes += entry.bytes;
  while (sessions.size > FILE_BUDGET.draftsKept || totalBytes > MAX_SESSION_BYTES) {
    const oldest = sessions.entries().next().value;
    if (!oldest) break;
    sessions.delete(oldest[0]);
    totalBytes -= oldest[1].bytes;
  }
}

function clearAll(): void {
  sessions.clear();
  totalBytes = 0;
}

registerCache('editor-sessions', {
  size: () => sessions.size,
  limit: FILE_BUDGET.draftsKept,
  weight: () => totalBytes,
  maxWeight: MAX_SESSION_BYTES,
  clear: () => {
    clearAll();
    // Sign-out clears caches before unmounting the workbench.
    for (const handle of activeHandles) handle.dropped = true;
  },
  trim: clearAll,
});

function splitProjectKey(key: string, projectId: string): { prefix: string; rel: string } | undefined {
  const workspacePrefix = `workspace:${projectId}:`;
  if (key.startsWith(workspacePrefix)) return { prefix: workspacePrefix, rel: key.slice(workspacePrefix.length) };
  const start = key.indexOf('\0') + 1;
  const end = start + projectId.length + 1;
  if (!start || key.slice(start, end) !== `${projectId}\0`) return undefined;
  return { prefix: key.slice(0, end), rel: key.slice(end) };
}

function renameKey(key: string, projectId: string, from: string, to: string): string | undefined {
  const parts = splitProjectKey(key, projectId);
  if (!parts) return undefined;
  if (parts.rel === from) return `${parts.prefix}${to}`;
  if (parts.rel.startsWith(`${from}/`)) return `${parts.prefix}${to}${parts.rel.slice(from.length)}`;
  return undefined;
}

function matchesUnder(key: string, projectId: string, path: string): boolean {
  const parts = splitProjectKey(key, projectId);
  if (!parts) return false;
  return parts.rel === path || parts.rel.startsWith(`${path}/`);
}

export const editorSessions = {
  /** A closed workspace tab can have either a mounted view or a detached session. Release both. */
  watchWorkspace({ workspace, lists }: WorkbenchStores): void {
    if (watchedWorkspaces.has(workspace)) return;
    watchedWorkspaces.add(workspace);
    let previous = workspace.get().panes;
    workspace.subscribe(() => {
      const current = workspace.get().panes;
      if (current === previous) return;
      const before = previous;
      previous = current;
      const open = new Set(current.flatMap((pane) => pane.tabs.map((tab) => tab.id)));
      for (const pane of before) {
        for (const tab of pane.tabs) {
          if (tab.kind !== 'file' || open.has(tab.id)) continue;
          editorSessions.drop(`workspace:${tab.projectId}:${tab.path}`);
          // The preview responds with a relative path for a file reached by absolute path.
          if (!tab.path.startsWith('/')) continue;
          const cwd = lists.get().projects.find((project) => project.id === tab.projectId)?.cwd;
          const root = cwd && `${cwd.replace(/\/+$/, '')}/`;
          if (root && tab.path.startsWith(root)) editorSessions.drop(`workspace:${tab.projectId}:${tab.path.slice(root.length)}`);
        }
      }
    });
  },
  /** Tracks a mounted view so an explicit `drop` / `dropUnder` prevents its unmount from re-saving. */
  attach(key: string): EditorSessionHandle {
    const record = { key, dropped: false };
    activeHandles.add(record);
    return {
      get key() { return record.key; },
      get dropped() { return record.dropped; },
      release() { activeHandles.delete(record); },
    };
  },
  /** Saves just the state needed when returning to the tab. */
  save(
    key: string,
    view: EditorView,
    fields: NonNullable<Parameters<EditorState['toJSON']>[0]>,
    scroll?: { scrollTop: number; scrollLeft: number },
  ): void {
    if ((key.length + view.state.doc.length) * 2 > MAX_SESSION_BYTES) return;
    const serialized = JSON.stringify(view.state.toJSON(fields));
    touch(key, {
      serialized,
      bytes: (key.length + serialized.length) * 2,
      scrollTop: scroll?.scrollTop ?? view.scrollDOM.scrollTop,
      scrollLeft: scroll?.scrollLeft ?? view.scrollDOM.scrollLeft,
    });
  },
  /** Restores a cached session when its text still matches `expectedDoc`; drops stale entries. */
  take(key: string, expectedDoc: string) {
    const entry = sessions.get(key);
    if (!entry) return undefined;
    removeKey(key);
    const state = JSON.parse(entry.serialized);
    if (state.doc !== expectedDoc) return undefined;
    return {
      state,
      scrollTop: entry.scrollTop,
      scrollLeft: entry.scrollLeft,
    };
  },
  drop(key: string): void {
    removeKey(key);
    for (const handle of activeHandles) if (handle.key === key) handle.dropped = true;
  },
  clear(): void {
    clearAll();
  },
  /** Re-keys cached sessions after a file or directory rename/move inside `projectId`. */
  move(projectId: string, from: string, to: string): void {
    const entries = [...sessions.entries()];
    for (const [key, value] of entries) {
      const nextKey = renameKey(key, projectId, from, to);
      if (!nextKey) continue;
      removeKey(key);
      touch(nextKey, { ...value, bytes: (nextKey.length + value.serialized.length) * 2 });
    }
    for (const handle of activeHandles) {
      const nextKey = renameKey(handle.key, projectId, from, to);
      if (nextKey) handle.key = nextKey;
    }
  },
  /** Drops cached sessions for a deleted file or directory inside `projectId`. */
  dropUnder(projectId: string, path: string): void {
    for (const key of [...sessions.keys()]) {
      if (matchesUnder(key, projectId, path)) removeKey(key);
    }
    for (const handle of activeHandles) {
      if (matchesUnder(handle.key, projectId, path)) handle.dropped = true;
    }
  },
};
