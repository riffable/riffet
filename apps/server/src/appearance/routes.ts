import { createReadStream } from 'node:fs';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { PluginIconPaths } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import type { AppearanceService } from './index.js';

/** The catalog of enabled plugins' appearance and the files behind it. Authentication is the global `onRequest` hook's job. */
export function registerAppearanceRoutes(app: FastifyInstance, deps: { appearance: AppearanceService }): void {
  app.get('/api/appearance', async () => deps.appearance.catalog());
  // The hash is in the address, so the bytes at it never change: clients may keep them for good.
  app.get<{ Params: { pluginId: string; sha256: string } }>('/api/appearance/assets/:pluginId/:sha256', async (request, reply) => {
    const { file, type, size, sha256 } = await deps.appearance.asset(request.params.pluginId, request.params.sha256);
    reply.header('ETag', `"${sha256}"`).header('Cache-Control', 'private, max-age=31536000, immutable').header('X-Content-Type-Options', 'nosniff');
    if (type === 'image/svg+xml') reply.header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    if (request.headers['if-none-match']?.split(',').some(value => value.trim() === `"${sha256}"`)) return reply.code(304).send();
    return reply.type(type).header('Content-Length', size).send(createReadStream(file));
  });
  // Not content-addressed (the file behind an id may be replaced), so keep a short TTL with ETag revalidation
  // instead of forcing a blocking round-trip on every popover mount.
  const icon = (find: (id: string) => ReturnType<AppearanceService['agentIcon']>) => async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const { file, type, size, sha256 } = await find(request.params.id);
    // Drawn as an image; if the address is opened as a document instead, nothing in the file may run.
    reply.header('ETag', `"${sha256}"`).header('Cache-Control', 'private, max-age=300, stale-while-revalidate=86400').header('X-Content-Type-Options', 'nosniff').header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    if (request.headers['if-none-match']?.split(',').some(value => value.trim() === `"${sha256}"`)) return reply.code(304).send();
    return reply.type(type).header('Content-Length', size).send(createReadStream(file));
  };
  // `?format=paths` answers the outline as JSON path data for clients with no SVG renderer (`PluginIconPaths`); the digest is its cache key.
  const withPaths = (find: (id: string) => ReturnType<AppearanceService['agentIcon']>, paths: (id: string) => Promise<PluginIconPaths>) => {
    const file = icon(find);
    return async (request: FastifyRequest<{ Params: { id: string }; Querystring: { format?: string } }>, reply: FastifyReply) => {
      if (request.query.format === undefined) return file(request, reply);
      if (request.query.format !== 'paths') throw new AppError('INVALID_INPUT', 'format must be paths');
      const found = await paths(request.params.id);
      reply.header('ETag', `"${found.digest}"`).header('Cache-Control', 'private, max-age=300, stale-while-revalidate=86400');
      if (request.headers['if-none-match']?.split(',').some(value => value.trim() === `"${found.digest}"`)) return reply.code(304).send();
      return found;
    };
  };
  app.get<{ Params: { id: string } }>('/api/plugin-icons/:id', icon(id => deps.appearance.pluginIcon(id)));
  app.get<{ Params: { id: string }; Querystring: { format?: string } }>('/api/agent-icons/:id', withPaths(id => deps.appearance.agentIcon(id), id => deps.appearance.agentIconPaths(id)));
  app.get<{ Params: { id: string }; Querystring: { format?: string } }>('/api/view-icons/:id', withPaths(id => deps.appearance.viewIcon(id), id => deps.appearance.viewIconPaths(id)));
}
