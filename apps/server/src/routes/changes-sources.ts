import { CHANGES_BUDGET as budget, type Project, type RevisionPaths, type UndoPreview, type UndoSource,
  type WorkItemOutputSnapshot } from '@riffet/contracts';
import { changed, planUndo, reverseText } from '../changes/undo.js';
import type { ChangesClient } from '../changes/client.js';
import { AppError, requireString } from '../errors.js';
import { isPublicSession } from '../session-audience.js';
import type { TimelineService } from '../timeline/service.js';
import { workItemVersionWorkspace } from '../work-items/evidence.js';
import type { RouteDeps } from './deps.js';

export type UndoCandidate = Omit<UndoPreview, 'mode'> & { path: string; mode?: string };
const invalid = () => new AppError('UNDO_INCOMPLETE', 'One or more changes cannot be reversed safely', 409);
const field = (s: unknown) => requireString(s, 'id', 300);

export async function undoCandidates(
  { store, workItems }: RouteDeps, timeline: TimelineService, changes: ChangesClient, p: Project, source: UndoSource,
) {
  const files = new Map<string, UndoCandidate>();
  let bytes = 0;
  let recheck = () => {};
  const add = (file: UndoCandidate) => {
    bytes += Buffer.byteLength(file.before) + Buffer.byteLength(file.after);
    if (files.size >= budget.undoFiles || bytes > budget.undoBytes || files.has(file.path)
        || Buffer.byteLength(file.after) > budget.diffTextBytes || Buffer.byteLength(file.before) > budget.diffTextBytes) throw invalid();
    files.set(file.path, file);
  };
  if (source?.kind === 'revision') {
    const workspaceId = 'history:' + p.id;
    const revisionId = field(source.revisionId);
    const currentId = field(source.currentId);
    let paths = source.paths;
    if (paths === undefined) {
      const result = await changes.request({ op: 'diff', workspaceId, revisionId, limit: budget.undoFiles }) as unknown as RevisionPaths;
      if (!result.complete || result.nextCursor || result.files.length !== result.total) throw invalid();
      paths = result.files.map(file => file.path);
    }
    if (!Array.isArray(paths) || paths.length > budget.undoFiles) throw invalid();
    for (const path of paths) {
      requireString(path, 'path', 4096);
      add({ path, ...await planUndo(changes, workspaceId, revisionId, path, currentId) });
    }
  } else if (source?.kind === 'turn') {
    const sessionId = field(source.sessionId);
    const lane = source.lane;
    if (lane !== 'main' && (typeof lane !== 'string' || !lane.startsWith('sub:') || lane.length <= 4 || lane.length > 204)) throw invalid();
    const scope = { turn: field(source.turn), lane };
    recheck = () => {
      const session = store.getSession(sessionId);
      if (session.projectId !== p.id || isPublicSession(session) || session.archivedAt || store.listActiveRuns(sessionId).length) throw invalid();
    };
    recheck();
    const { items, total } = await timeline.queryOutputs(sessionId, p.cwd, scope);
    if (items.length !== total || total > budget.undoFiles) throw invalid();
    for (const item of items) {
      if (!item.hasSnapshotDiff || item.accuracy !== 'exact' || item.outsideProject || item.observed || item.binary) throw invalid();
      const diff = await timeline.queryOutputDiff(sessionId, item.path, p.cwd, scope);
      if (!diff || diff.path !== item.path || diff.scope?.turn !== scope.turn || diff.scope.lane !== lane
          || diff.externalEdits || diff.truncated || diff.incomplete || diff.segments || diff.status !== 'modified' || diff.binary) throw invalid();
      add({ path: item.path, ...reverseText(diff.before, diff.after) });
    }
  } else if (source?.kind === 'submission') {
    const itemId = field(source.workItemId);
    const submissionId = field(source.submissionId);
    const item = workItems.get(itemId);
    const submission = item.submission;
    if (!submission || submission.id !== submissionId || submission.snapshotState !== 'complete' || submission.evidence.incomplete) throw invalid();
    const group = submission.evidence.fileGroups?.find(g => g.projectId === p.id);
    const versions = submission.versions?.filter(v => v.projectId === p.id);
    if (!group || group.files.some(f => f.observed) || !versions?.length || group.files.length > budget.undoFiles) throw invalid();
    recheck = () => {
      const latest = workItems.get(itemId);
      const valid = new Set(workItems.verificationVersions(latest).map(v => v.id));
      if (latest.submission?.id !== submissionId || latest.submission.snapshotState !== 'complete'
          || versions.some(v => !valid.has(v.id))) throw invalid();
    };
    recheck();
    const workspaceId = workItemVersionWorkspace(itemId, p.id);
    const edits = new Map<string, { from: string; to: string; source: WorkItemOutputSnapshot }>();
    for (const version of versions) {
      const receipt = await changes.request({ op: 'lookup_request', workspaceId, requestId: version.requestId });
      const revision = receipt.revision as { id: string; meta: { submissionId: string; sources: WorkItemOutputSnapshot[] } };
      if (revision?.id !== version.id || revision.meta.submissionId !== submissionId) throw invalid();
      for (const s of revision.meta.sources) {
        if (s.projectId !== p.id || s.observed || !s.preHash || !s.postHash || !version.sourceSessionIds.includes(s.sessionId)) throw invalid();
        const diff = await changes.diff(workspaceId, version.id, { path: s.path });
        if (!diff.complete || diff.binary || diff.status !== 'modified' || typeof diff.before !== 'string' || typeof diff.after !== 'string') throw invalid();
        const prior = edits.get(s.path);
        if (prior && (prior.source.sessionId !== s.sessionId || prior.source.lane !== s.lane || prior.source.generation !== s.generation
            || prior.source.seq >= s.seq || prior.source.postHash !== s.preHash || prior.to !== diff.before)) throw invalid();
        bytes += Buffer.byteLength(diff.before) + Buffer.byteLength(diff.after);
        if (bytes > budget.undoBytes) throw invalid();
        edits.set(s.path, { from: prior?.from ?? diff.before, to: diff.after, source: s });
      }
    }
    bytes = 0;
    if (edits.size !== group.files.length) throw invalid();
    for (const { path } of group.files) {
      const edit = edits.get(path);
      if (!edit) throw invalid();
      if (edit.from !== edit.to) add({ path, ...reverseText(edit.from, edit.to) });
    }
  } else throw new AppError('INVALID_INPUT', 'Specify a revision, turn or submission');
  if (!files.size) throw changed();
  recheck();
  return { candidates: [...files.values()], recheck };
}
