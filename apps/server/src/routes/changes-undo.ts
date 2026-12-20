import { realpath, stat } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { CHANGES_BUDGET as budget, type FileVersion, type Project, type UndoGroupResult, type UndoGroupPreview, type UndoSource } from '@riffet/contracts';
import { changed, hash, planUndo } from '../changes/undo.js';
import { AppError, requireString } from '../errors.js';
import type { UndoGitGuard } from '../git/index.js';
import type { UndoFiles } from '../workspace/write.js';
import { fingerprint } from '../store/shared.js';
import type { TimelineService } from '../timeline/service.js';
import { projectRoot } from '../workspace/scope.js';
import { undoCandidates, type UndoCandidate } from './changes-sources.js';
import type { RouteDeps } from './deps.js';

type Entry = Pick<UndoGroupPreview['files'][number], 'path' | 'expectedHash' | 'resultHash' | 'mode'>;
type Pending = { checkpointId: string; rootId: string; head: string | null; files: Entry[]; started: number };
type Result = UndoGroupResult & Partial<FileVersion>;
type Receipt = { requestId: string; input: string; result: Result };
type Progress = { pending?: Pending; receipts: Receipt[] };
type Params = { id: string };
type Request = { requestId?: string; preview?: boolean; fingerprint?: string; source: UndoSource };
type Single = { path: string; expectedHash?: string; resultHash?: string; currentId?: string; hunk?: number; preview?: boolean; requestId?: string };
const field = (value: unknown, max = 256) => requireString(value, 'id', max);
const key = (id: string) => 'changes.undo:' + id;
const progress = (deps: RouteDeps, id: string) => deps.store.getSetting<Progress>(key(id), { receipts: [] });
const recoveryRequired = () => new AppError('UNDO_RECOVERY_REQUIRED', 'An interrupted undo needs review', 409);

export function interruptedUndo(deps: RouteDeps, id: string) {
  const job = progress(deps, id).pending;
  return job && { checkpointId: job.checkpointId, count: job.started };
}

export function registerUndoRoutes(app: FastifyInstance, deps: RouteDeps, timeline: TimelineService,
  project: (id: string) => Project, capture: (project: Project, requestId: string) => Promise<unknown>) {
  const { changes, git, workspace, dispatch, store } = deps;
  const base = '/api/projects/:id/changes';
  const save = (id: string, state: Progress) => store.setSetting(key(id), state);
  const locked = async <T>(p: Project, paths: string[], operation: (
    guard: UndoGitGuard,
    files: UndoFiles,
    rootId: string, verify: () => void,
  ) => Promise<T>) => {
    const release = dispatch.reserveWorkspace([p.id]);
    try {
      const verify = () => { if (project(p.id).cwd !== p.cwd) throw changed(); };
      return await git.withUndoBackup(p, paths, guard => workspace.writes.withUndoLock(p, async files => {
        verify();
        const root = await realpath(await projectRoot(p));
        const info = await stat(root, { bigint: true });
        const rootId = fingerprint([root, String(info.dev), String(info.ino)]);
        return operation(guard, files, rootId, verify);
      }));
    } finally { release(); }
  };

  const rollback = async (job: Pending, guard: UndoGitGuard,
    files: UndoFiles, verify: () => void) => {
    const skipped: string[] = [];
    for (const entry of job.files.slice(0, job.started).reverse()) {
      try {
        verify();
        const current = await files.inspect(entry.path);
        if (current.hash === entry.expectedHash) continue;
        if (current.hash !== entry.resultHash || current.mode !== entry.mode) throw changed();
        const content = await guard.original(job.checkpointId, entry.path, entry.expectedHash);
        if (hash(content) !== entry.expectedHash) throw changed();
        await guard.check(entry.path, true);
        await files.save({ path: entry.path, expectedHash: entry.resultHash, expectedMode: entry.mode, content });
      } catch { skipped.push(entry.path); }
    }
    return skipped;
  };

  app.post<{ Params: Params; Body: { checkpointId: string } }>(base + '/recover', async ({ params, body }) => {
    const p = project(params.id);
    const checkpointId = field(body?.checkpointId);
    const job = progress(deps, p.id).pending;
    if (!job || job.checkpointId !== checkpointId) throw changed();
    return locked(p, job.files.map(file => file.path), async (guard, files, rootId, verify) => {
      const state = progress(deps, p.id);
      if (state.pending?.checkpointId !== checkpointId) throw changed();
      const skipped = job.rootId === rootId && guard.head === job.head
        ? await rollback(job, guard, files, verify)
        : job.files.slice(0, job.started).map(f => f.path);
      // Never try a second rollback over a later edit. The original checkpoint stays available.
      save(p.id, { receipts: state.receipts });
      return { checkpointId, skipped };
    });
  });

  async function execute(p: Project, body: Single | Request, revisionId?: string): Promise<UndoGroupPreview | Result> {
    if (!changes) throw new AppError('CHANGES_UNAVAILABLE', 'File history unavailable', 503);
    const source = revisionId ? undefined : (body as Request)?.source;
    const workspaceId = 'history:' + p.id;
    const preview = body?.preview === true;
    const requestId = preview ? undefined : field(body?.requestId);
    const input = fingerprint([revisionId, body]);
    const replay = () => {
      const prior = progress(deps, p.id).receipts.find(r => r.requestId === requestId);
      if (prior && prior.input !== input) throw changed();
      return prior?.result;
    };
    const prior = replay();
    if (prior) return prior;
    let candidates: UndoCandidate[];
    let recheck = () => {};
    if (revisionId) {
      const single = body as Single;
      const path = field(single?.path, 4096);
      const plan = await planUndo(changes, workspaceId, revisionId, path, field(single.currentId ?? revisionId), single.hunk);
      if (!preview && (plan.expectedHash !== single.expectedHash || plan.resultHash !== single.resultHash)) throw changed();
      candidates = [{ path, ...plan }];
    } else {
      if (!source) throw changed();
      ({ candidates, recheck } = await undoCandidates(deps, timeline, changes, p, source));
    }
    const paths = candidates.map(file => file.path);
    const result = await locked(p, paths, async (guard, files, rootId, verify): Promise<UndoGroupPreview | Result> => {
      const previous = replay();
      if (previous) return previous;
      const state = progress(deps, p.id);
      if (state.pending) throw recoveryRequired();
      if (revisionId || source?.kind === 'revision') {
        await changes!.request({ op: 'workspace_identity', workspaceId, root: await realpath(await projectRoot(p)) });
      }
      const plans: UndoGroupPreview['files'] = [];
      for (const file of candidates) {
        const current = await files.inspect(file.path);
        if (file.expectedHash !== current.hash || (file.mode && file.mode !== current.mode)) throw changed();
        plans.push({ ...file, mode: current.mode });
      }
      await guard.check();
      verify();
      recheck();
      const entries = plans.map(({ path, mode, expectedHash, resultHash }) => ({ path, mode, expectedHash, resultHash }));
      const check = fingerprint([p.id, rootId, guard.head, source, entries]);
      if (!requestId) return { files: plans, fingerprint: check };
      if (!revisionId && (body as Request).fingerprint !== check) throw changed();
      const checkpointId = await guard.backup();
      const pending: Pending = { checkpointId, rootId, head: guard.head, files: entries, started: 0 };
      await guard.check();
      // All backups must match the preview before the first file is replaced.
      for (const file of plans) await guard.original(checkpointId, file.path, file.expectedHash);
      let version: FileVersion | undefined;
      try {
        for (const file of plans) {
          await guard.check(file.path);
          verify();
          recheck();
          pending.started++;
          save(p.id, { ...state, pending });
          version = await files.save({ path: file.path, content: file.after, expectedHash: file.expectedHash, expectedMode: file.mode });
          if (version.hash !== file.resultHash) throw changed();
        }
        const result: Result = { ...(revisionId ? version : {}), checkpointId, count: plans.length };
        save(p.id, { receipts: [...state.receipts, { requestId, input, result }].slice(-budget.undoReceipts) });
        return result;
      } catch (error) {
        const skipped = await rollback(pending, guard, files, verify);
        save(p.id, { receipts: state.receipts });
        if (skipped.length) throw new AppError('UNDO_PARTIAL', 'Some files could not be restored', 409, { checkpointId, skipped });
        throw error;
      }
    });
    if (requestId && 'checkpointId' in result && result.recorded === undefined && (revisionId || source?.kind === 'revision')) {
      result.recorded = await capture(p, 'undo:' + requestId).then(() => true, () => false);
      const current = progress(deps, p.id);
      const receipt = current.receipts.find(r => r.requestId === requestId && r.input === input);
      if (receipt) {
        receipt.result.recorded = result.recorded;
        save(p.id, current);
      }
    }
    return result;
  }
  app.post<{ Params: Params; Body: Request }>(base + '/undo', async ({ params, body }) => execute(project(params.id), body));
  app.post<{ Params: Params & { revisionId: string }; Body: Single }>(base + '/:revisionId/undo', async ({ params, body }) => {
    const result = await execute(project(params.id), body, field(params.revisionId));
    return 'files' in result ? result.files[0] : result;
  });
}
