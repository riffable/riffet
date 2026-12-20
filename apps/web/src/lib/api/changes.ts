import type {
  Project, FileHistory, RevisionDiff, RevisionPaths, UndoPreview, UndoSource, UndoGroupResult, UndoGroupPreview, GitDeliveryPreview, GitDeliveryPreviewFileRequest, WorkflowDelivery, WorkflowDeliveryList, WorkflowDeliveryDiff,
} from '@contracts';
import { json, request } from './transport';

export function changesApi(project: (id: string) => string) {
  function worktreePath(projectId: string, runId: string, attemptId: string) {
    return `${project(projectId)}/workflows/runs/${encodeURIComponent(runId)}/worktrees/${encodeURIComponent(attemptId)}`;
  }

  return {
    fileHistory: (projectId: string, cursor?: string, signal?: AbortSignal, path?: string) =>
      request<FileHistory>(`${project(projectId)}/changes?${new URLSearchParams({ ...(cursor ? { cursor } : {}), ...(path ? { path } : {}) })}`, { signal }),
    createHistoryProject: (projectId: string, revisionId: string, requestId: string) =>
      request<Omit<Project, 'system'>>(`${project(projectId)}/changes/${encodeURIComponent(revisionId)}/project`, json('POST', { requestId })),
    captureFiles: (projectId: string, requestId: string) =>
      request<{ revision: { id: string } }>(`${project(projectId)}/changes/capture`, json('POST', { requestId })),
    revisionPaths: (projectId: string, revisionId: string, cursor?: string, signal?: AbortSignal, baseId?: string) =>
      request<RevisionPaths>(`${project(projectId)}/changes/${encodeURIComponent(revisionId)}/diff?${new URLSearchParams({ ...(cursor ? { cursor } : {}), ...(baseId ? { baseId } : {}) })}`, { signal }),
    revisionDiff: (projectId: string, revisionId: string, path: string, signal?: AbortSignal, baseId?: string) =>
      request<RevisionDiff>(`${project(projectId)}/changes/${encodeURIComponent(revisionId)}/diff?${new URLSearchParams({ path, ...(baseId ? { baseId } : {}) })}`, { signal }),
    previewUndoGroup: (projectId: string, source: UndoSource) =>
      request<UndoGroupPreview>(`${project(projectId)}/changes/undo`, json('POST', { source, preview: true })),
    undoGroup: (projectId: string, source: UndoSource, fingerprint: string, requestId: string) =>
      request<UndoGroupResult>(`${project(projectId)}/changes/undo`, json('POST', { source, fingerprint, requestId })),
    recoverUndo: (projectId: string, checkpointId: string) =>
      request<{ checkpointId: string; skipped: string[] }>(`${project(projectId)}/changes/recover`, json('POST', { checkpointId })),
    previewFileUndo: (projectId: string, revisionId: string, path: string, currentId: string, hunk?: number) =>
      request<UndoPreview>(`${project(projectId)}/changes/${encodeURIComponent(revisionId)}/undo`, json('POST', { path, currentId, hunk, preview: true })),
    undoFileRevision: (projectId: string, revisionId: string, input: { path: string; currentId: string; hunk?: number; expectedHash: string; resultHash: string; requestId: string }) =>
      request<{ recorded: boolean }>(`${project(projectId)}/changes/${encodeURIComponent(revisionId)}/undo`, json('POST', input)),
    freezeWorkflowDelivery: (projectId: string, runId: string, attemptId: string) =>
      request<{ delivery: WorkflowDelivery }>(worktreePath(projectId, runId, attemptId) + '/delivery', json('POST', {})),
    workflowDelivery: (projectId: string, runId: string, attemptId: string, versionId: string, offset: number, baseVersionId?: string, signal?: AbortSignal) =>
      request<WorkflowDeliveryList>(worktreePath(projectId, runId, attemptId) + '/deliveries/' + encodeURIComponent(versionId)
        + '?' + new URLSearchParams({ offset: String(offset), ...(baseVersionId ? { baseVersionId } : {}) }), { signal }),
    workflowDeliveryDiff: (projectId: string, runId: string, attemptId: string, versionId: string, path: string, baseVersionId?: string, signal?: AbortSignal) =>
      request<WorkflowDeliveryDiff>(worktreePath(projectId, runId, attemptId) + '/deliveries/' + encodeURIComponent(versionId)
        + '/diff?' + new URLSearchParams({ path, ...(baseVersionId ? { baseVersionId } : {}) }), { signal }),
    workflowMergePreview: (projectId: string, runId: string, attemptId: string, versionId: string, strategy: 'merge' | 'squash', commitPending: boolean, signal?: AbortSignal, file?: GitDeliveryPreviewFileRequest) =>
      request<GitDeliveryPreview>(worktreePath(projectId, runId, attemptId) + '/deliveries/' + encodeURIComponent(versionId)
        + '/merge-preview', { ...json('POST', { strategy, commitPending, file }), signal }),
  };
}
