import type { FastifyInstance } from 'fastify';
import { WEBHOOK_BUDGET, type WebhookDeliveryList, type WebhookEndpoint, type WebhookEndpointInput, type WebhookEndpointList, type WebhookEndpointSecret } from '../../../../packages/contracts/src/index.js';
import { WEBHOOK_ROUTE } from '../assistant/webhooks.js';
import type { RouteDeps } from './deps.js';

/**
 * Inbound webhooks (docs/WEBHOOKS.md). Managing endpoints needs `admin` and is refused through a server link (configuration
 * of this server). `WEBHOOK_ROUTE` is public: its endpoint's signature or token is the credential, checked on the raw
 * body, so the route reads the body as bytes in its own scope.
 */
export function registerWebhookRoutes(app: FastifyInstance, deps: RouteDeps): void {
  const webhooks = deps.webhooks;
  app.get('/api/webhooks', async (): Promise<WebhookEndpointList> => ({ endpoints: webhooks.list() }));
  app.post<{ Body: WebhookEndpointInput }>('/api/webhooks', async (request, reply): Promise<WebhookEndpointSecret> => {
    const created = webhooks.create(request.body);
    deps.recordSecurity(request, 'webhook-changed', { subject: created.endpoint.name, subjectId: created.endpoint.id, detail: 'created' });
    reply.code(201);
    return created;
  });
  app.patch<{ Params: { id: string }; Body: WebhookEndpointInput }>('/api/webhooks/:id', async (request): Promise<WebhookEndpoint> => webhooks.update(request.params.id, request.body));
  app.delete<{ Params: { id: string } }>('/api/webhooks/:id', async (request, reply) => {
    const { name } = webhooks.get(request.params.id);
    webhooks.remove(request.params.id);
    deps.recordSecurity(request, 'webhook-changed', { subject: name, subjectId: request.params.id, detail: 'deleted' });
    reply.code(204);
  });
  app.post<{ Params: { id: string } }>('/api/webhooks/:id/secret', async (request): Promise<WebhookEndpointSecret> => {
    const rotated = webhooks.rotate(request.params.id);
    deps.recordSecurity(request, 'webhook-changed', { subject: rotated.endpoint.name, subjectId: request.params.id, detail: 'secret-rotated' });
    return rotated;
  });
  app.get<{ Params: { id: string } }>('/api/webhooks/:id/deliveries', async (request): Promise<WebhookDeliveryList> => ({ deliveries: webhooks.deliveries(request.params.id) }));

  void app.register(async scope => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: WEBHOOK_BUDGET.bodyBytes }, (_request, body, done) => done(null, body));
    scope.post<{ Params: { id: string } }>(WEBHOOK_ROUTE, { bodyLimit: WEBHOOK_BUDGET.bodyBytes }, async (request, reply) => {
      const result = webhooks.receive(request.params.id, {
        headers: request.headers,
        body: Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0),
        ...(request.headers['content-type'] ? { contentType: request.headers['content-type'] } : {}),
      });
      reply.code(result.status);
      return result.body;
    });
  });
}
