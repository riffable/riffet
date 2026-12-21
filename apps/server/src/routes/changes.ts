import { changedSymbols } from '../changes/symbols.js';
import { createFileRecorder } from '../workspace/recording.js';
import { registerChangesProjectRoutes } from './changes-project.js';
import { interruptedUndo, registerUndoRoutes } from './changes-undo.js';
import type { TimelineService } from '../timeline/service.js';
import { realpath } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import type { FileHistorySettings, Project } from '@riffet/contracts';
import { AppError, requireString } from '../errors.js';
import { projectRoot } from '../workspace/scope.js';
import type { RouteDeps } from './deps.js';

type ProjectParams = { id: string };
type RevisionParams = ProjectParams & { revisionId: string };
type Page = { path?: string; cursor?: string; baseId?: string };
const workspaceId = (id: string) => 'history:' + id;
const field = (input: unknown, max = 256) => requireString(input, 'value', max);

export function registerChangesRoutes(app: FastifyInstance, deps: RouteDeps, timeline: TimelineService) {
  const { changes, store, workspace } = deps;
  const recording = createFileRecorder({
    store,
    changes,
    workspace,
    ...(deps.resourcePolicy ? { maxWatches: deps.resourcePolicy.changes.maxWatches } : {}),
  }, err => app.log.warn({ err }, 'File history recording update failed'));
  app.addHook('onReady', recording.start);
  app.addHook('preClose', recording.close);
  app.get('/api/settings/file-history', async () => recording.settings());
  app.patch<{ Body: FileHistorySettings }>('/api/settings/file-history', request => recording.update(request.body));
  app.addHook('onResponse', async (request, reply) => {
    if (reply.statusCode >= 400) return;
    switch (request.routeOptions.url) {
      case '/api/projects/:id/files':
      case '/api/projects/:id/file':
      case '/api/projects/:id/changes':
      case '/api/projects/:id/git/status':
        recording.markActive((request.params as { id: string }).id);
    }
  });

  const engine = () => {
    if (!changes) throw new AppError('CHANGES_UNAVAILABLE', 'File history is unavailable', 503);
    return changes;
  };
  const project = (id: string) => {
    const p = store.getProject(id);
    if (p.system || p.archivedAt) throw new AppError('NOT_FOUND', 'Project unavailable', 404);
    return p;
  };
  const base = '/api/projects/:id/changes';
  app.get<{ Params: ProjectParams; Querystring: Page }>(base, async ({ params, query }) => {
    const { id } = project(params.id);
    const page = await engine().request({ op: 'history', workspaceId: workspaceId(id),
      cursor: query.cursor && field(query.cursor, 1024), path: query.path && field(query.path, 8192) });
    const lease = recording.status(id);
    return { ...page, interruptedUndo: interruptedUndo(deps, id), watching: !!lease?.token, degraded: !!lease && (page.watchDegraded === true || lease.degraded) };
  });
  const capture = async (p: Project, requestId: string) => engine().request({
    op: 'capture', workspaceId: workspaceId(p.id), root: await realpath(await projectRoot(p)), requestId,
  });
  app.post<{ Params: ProjectParams; Body: {requestId: string} }>(base + '/capture', async ({ params, body }) =>
    capture(project(params.id), field(body?.requestId)));
  app.get<{ Params: RevisionParams; Querystring: Page }>(base + '/:revisionId/diff', async ({ params, query }) => {
    const result = await engine().request({ op: 'diff', workspaceId: workspaceId(project(params.id).id), revisionId: field(params.revisionId),
      baseId: query.baseId && field(query.baseId), cursor: query.cursor && field(query.cursor, 1024), path: query.path && field(query.path, 8192) })
      .catch((error: unknown) => {
        if (query.path && query.baseId && error instanceof AppError && error.code === 'NOT_FOUND') {
          throw new AppError('CHANGES_IDENTICAL', 'The versions match at this path', 409);
        }
        throw error;
      });
    if (query.path) result.symbols = await changedSymbols(result, (path, text) => workspace.outlineText(path, text));
    project(params.id);
    return result;
  });
  registerUndoRoutes(app, deps, timeline, project, capture);
  registerChangesProjectRoutes(app, deps);
}
