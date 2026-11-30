import { useSyncExternalStore } from 'react';
import type { SessionOutput } from '../session/sessionAsideModel';

/**
 * Live per-session output & in-progress file write state published by mounted `NativeSession`
 * instances. Consumed by:
 * - Compact session header output pills when `SessionAside` is hidden (< 1088px / split panes);
 * - Follow-mode `FileDiffView` panes so they reflect outputs immediately without opening a second
 *   Sync v3 stream;
 * - Same-project concurrent overlap detection across open sessions.
 */
export interface SessionLiveOutputSnapshot {
  sessionId: string;
  projectId: string;
  root?: string;
  items: readonly SessionOutput[];
  total: number;
  /** Project-relative (or raw) file paths currently being modified by in-progress tool calls. */
  editingPaths: readonly string[];
  updatedAt: number;
}

// perf-rules: allow bounded to mounted session panes (<= WORKSPACE_PANE_BUDGET.maxPanes) and cleared on unmount
const snapshots = new Map<string, SessionLiveOutputSnapshot>();
// perf-rules: allow subscriber set cleaned up via returned unsubscribe closure
const listeners = new Set<() => void>();
let version = 0;

function emit() {
  version += 1;
  for (const listener of listeners) listener();
}

export function publishSessionLiveOutputs(snapshot: SessionLiveOutputSnapshot): void {
  const prev = snapshots.get(snapshot.sessionId);
  if (
    prev
    && prev.projectId === snapshot.projectId
    && prev.root === snapshot.root
    && prev.total === snapshot.total
    && prev.items === snapshot.items
    && prev.editingPaths.length === snapshot.editingPaths.length
    && prev.editingPaths.every((path, index) => path === snapshot.editingPaths[index])
  ) {
    return;
  }
  snapshots.set(snapshot.sessionId, snapshot);
  emit();
}

export function clearSessionLiveOutputs(sessionId: string): void {
  if (!snapshots.delete(sessionId)) return;
  emit();
}

export function getSessionLiveOutputs(sessionId: string | undefined): SessionLiveOutputSnapshot | undefined {
  return sessionId ? snapshots.get(sessionId) : undefined;
}

/**
 * Returns other active sessions in the same project that also touch `path` (either in their net
 * outputs or in-progress edits). Used to surface a subtle overlap notice for shared-directory
 * parallel runs.
 */
export function overlappingSessionsForPath(projectId: string | undefined, path: string | undefined, excludeSessionId?: string): string[] {
  if (!projectId || !path) return [];
  const hits: string[] = [];
  for (const snapshot of snapshots.values()) {
    if (snapshot.projectId !== projectId) continue;
    if (excludeSessionId && snapshot.sessionId === excludeSessionId) continue;
    if (snapshot.editingPaths.includes(path) || snapshot.items.some((item) => item.path === path)) {
      hits.push(snapshot.sessionId);
    }
  }
  return hits;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useSessionLiveOutputs(sessionId: string | undefined): SessionLiveOutputSnapshot | undefined {
  useSyncExternalStore(subscribe, () => version, () => version);
  return sessionId ? snapshots.get(sessionId) : undefined;
}

export function useOverlappingSessions(projectId: string | undefined, path: string | undefined, excludeSessionId?: string): readonly string[] {
  useSyncExternalStore(subscribe, () => version, () => version);
  return overlappingSessionsForPath(projectId, path, excludeSessionId);
}
