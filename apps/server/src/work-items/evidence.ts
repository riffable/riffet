import { CHANGES_BUDGET, type WorkItemEvidence, type WorkItemOutputSnapshot, type WorkItemVersionRef } from '../../../../packages/contracts/src/index.js';
import type { ChangesFile, ChangesPort } from '../changes/client.js';
import type { Journal } from '../journal/journal.js';
import { fingerprint } from '../store/shared.js';

export async function freezeEvidence(
  changes: Pick<ChangesPort, 'freeze' | 'lookupRequest'>,
  journal: Journal,
  workItemId: string,
  submissionId: string,
  evidence: WorkItemEvidence,
  allowed: (source: WorkItemOutputSnapshot) => boolean,
  prepare: (projectId: string, requestId: string) => void,
): Promise<{ versions: WorkItemVersionRef[]; incomplete: boolean }> {
  const versions: WorkItemVersionRef[] = [];
  let incomplete = Boolean(evidence.incomplete);
  const groups = new Map<string, WorkItemOutputSnapshot[]>();
  for (const source of evidence.snapshotRefs ?? []) {
    const group = groups.get(source.projectId);
    if (group) group.push(source);
    else groups.set(source.projectId, [source]);
  }
  for (const [projectId, group] of groups) {
    let files = new Map<string, ChangesFile>();
    let references: WorkItemOutputSnapshot[] = [];
    let bytes = 0;
    let start = 0;
    const flush = async () => {
      if (!files.size) return;
      const requestId = `${submissionId}:${start}:${fingerprint(references)}`;
      const workspaceId = workItemVersionWorkspace(workItemId, projectId);
      try {
        prepare(projectId, requestId);
        const result = await changes.freeze({
          workspaceId, requestId,
          files: [...files.values()],
          meta: { workItemId, projectId, submissionId, sources: references },
        }).catch(() => changes.lookupRequest?.(workspaceId, requestId));
        if (result) versions.push({ id: result.id, projectId, requestId, sourceSessionIds: [...new Set(references.map(source => source.sessionId))] });
        incomplete ||= !result?.complete;
      } catch {
        incomplete = true;
      }
      files = new Map();
      references = [];
      bytes = 0;
    };
    for (const [index, source] of group.entries()) {
      if (!allowed(source)) { incomplete = true; continue; }
      const snapshot = (hash: string | null): Buffer | null | undefined => {
        if (hash === null) return null;
        const result = journal.sessionBlob(source.sessionId, hash);
        const content = result?.bytes();
        return content?.length === result?.size ? content : undefined;
      };
      const before = snapshot(source.preHash);
      const after = snapshot(source.postHash);
      if (before === undefined || after === undefined) { incomplete = true; continue; }
      const file: ChangesFile = {
        path: source.path, before: null, after: null,
        ...(before !== null ? { beforeBase64: before.toString('base64') } : {}),
        ...(after !== null ? { afterBase64: after.toString('base64') } : {}),
      };
      // Reserve space for the request envelope, provenance and framing alongside the file bodies.
      const size = Buffer.byteLength(JSON.stringify(file)) + Buffer.byteLength(JSON.stringify(source));
      if (files.has(source.path) || bytes + size > CHANGES_BUDGET.maxFrameBytes / 2) await flush();
      if (!files.size) start = index;
      files.set(source.path, file);
      references.push(source);
      bytes += size;
    }
    await flush();
  }
  return { versions, incomplete };
}

export function workItemVersionWorkspace(workItemId: string, projectId: string): string { return `task:${workItemId}:${projectId}`; }
