import type { FastifyInstance } from 'fastify';
import { AppError, requireString } from '../errors.js';
import { requireProjectVisibleToClient } from '../native/client-features.js';
import type { RouteDeps } from './deps.js';

export function registerChangesProjectRoutes(app: FastifyInstance, deps: RouteDeps): void {
  app.post<{ Params: { id: string; revisionId: string }; Body: { requestId: string } }>(
    '/api/projects/:id/changes/:revisionId/project', async ({ params, body, headers }) => {
      if (!body || typeof body !== 'object' || Object.keys(body).some(key => key !== 'requestId')) {
        throw new AppError('INVALID_INPUT', 'Pass only a request ID');
      }
      const requestId = requireString(body.requestId, 'requestId', 256);
      const revisionId = requireString(params.revisionId, 'revisionId', 256);
      const source = deps.store.getProject(params.id);
      requireProjectVisibleToClient(headers, source);
      return deps.taskWorkspaces.createFromHistory(source.id, revisionId, requestId, async destination => {
        if (!deps.changes) throw new AppError('CHANGES_UNAVAILABLE', 'File history is unavailable', 503);
        const receipt = await deps.changes.request({ op: 'export_project', workspaceId: `history:${source.id}`, revisionId, destination });
        if (receipt.root !== destination || receipt.revisionId !== revisionId
          || typeof receipt.rootHash !== 'string' || !/^[a-f0-9]{64}$/.test(receipt.rootHash)) {
          throw new AppError('CHANGES_INVALID_RECEIPT', 'Invalid project export receipt', 502);
        }
      });
    },
  );
}
