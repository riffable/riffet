import type { FastifyInstance, FastifyRequest } from 'fastify';
import { LINK_BUDGET } from '../../../../packages/contracts/src/index.js';
import type { Auth } from '../auth.js';
import { AppError } from '../errors.js';
import { linkOfRequest } from '../links/socket.js';
import type { ApnsClient } from './apns.js';
import { alertClaimSchema, LINKED_PUSH_ROUTE, type LinkedPush } from './linked.js';
import type { PushService } from './service.js';

/** The APNs auth key this server pushes with (docs/DEVICES.md §3「后台推送」). The key is accepted, never returned. */
export function registerPushRoutes(app: FastifyInstance, deps: { apns: ApnsClient; push: PushService; linked: LinkedPush; auth: Auth }): void {
  app.get('/api/settings/push', async () => deps.apns.status());
  app.put('/api/settings/push', async request => {
    const status = deps.apns.save(request.body);
    deps.push.keyChanged();
    deps.linked.sync();
    return status;
  });
  app.delete('/api/settings/push', async () => {
    const status = deps.apns.remove();
    deps.push.keyChanged();
    deps.linked.sync();
    return status;
  });

  const peerFor = (request: FastifyRequest): string => {
    const id = linkOfRequest(request.raw);
    // Client requests forwarded by /api/servers always carry an origin; only a peer service may claim.
    if (!id || request.headers['x-riffet-link-origin'] !== undefined) {
      throw new AppError('LINK_FORBIDDEN', 'This is only available to linked servers', 403);
    }
    return id;
  };
  app.get(LINKED_PUSH_ROUTE, { exposeHeadRoute: false }, async (request, reply) => {
    const peer = peerFor(request);
    const response = reply.raw;
    const unwatch = deps.auth.onRevoke(request, () => response.destroy());
    response.once('close', unwatch);
    reply.hijack();
    response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    deps.linked.subscribe(peer, response);
    response.flushHeaders();
  });
  app.post(LINKED_PUSH_ROUTE, { bodyLimit: LINK_BUDGET.controlBytes }, async request => {
    const peer = peerFor(request);
    const claim = alertClaimSchema.safeParse(request.body);
    if (!claim.success) throw new AppError('INVALID_INPUT', 'Invalid linked push claim', 400);
    return deps.linked.claim(peer, claim.data);
  });
  app.addHook('preClose', async () => { deps.linked.close(); });
}
