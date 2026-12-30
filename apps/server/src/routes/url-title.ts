import type { FastifyInstance } from 'fastify';
import { resolveUrlTitle, resolveUrlTitlesBatch, type UrlTitlePersistence } from '../links/url-title.js';

/**
 * Lightweight read-only endpoints that resolve human-readable page or Lark document titles
 * for inline bare links inside messages (`docs/design/user-message-and-composer.md` §4.2).
 */
export function registerUrlTitleRoutes(app: FastifyInstance, persistence?: UrlTitlePersistence): void {
  app.get<{ Querystring: { url?: string } }>('/api/url-title', async (request, reply) => {
    const raw = typeof request.query?.url === 'string' ? request.query.url.trim() : '';
    if (!raw) return reply.code(400).send({ error: 'url is required' });
    return resolveUrlTitle(raw, { persistence });
  });

  app.post<{ Body: { urls?: unknown; cachedOnly?: unknown } }>('/api/url-title/batch', async (request, reply) => {
    const body = request.body;
    if (!body || !Array.isArray(body.urls)) return reply.code(400).send({ error: 'urls array is required' });
    const urls = body.urls.filter((item): item is string => typeof item === 'string').map(item => item.trim()).filter(Boolean);
    const cachedOnly = body.cachedOnly === true;
    const titles = await resolveUrlTitlesBatch(urls, { persistence, cachedOnly });
    return { titles };
  });
}
