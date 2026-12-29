import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { BrowserLinkApprove, BrowserLinkChallenge, BrowserLinkFinish, BrowserLinkStart } from '../../../../packages/contracts/src/servers.js';
import { localRequest, type Auth } from '../auth.js';
import { AppError } from '../errors.js';
import { BrowserLinkPairing } from '../links/browser-pair.js';
import type { LinkService } from '../links/service.js';
import type { RouteDeps } from './deps.js';

export function registerBrowserLinkRoutes(app: FastifyInstance, deps: {
  links: LinkService;
  auth: Auth;
  secure: (request: FastifyRequest) => boolean;
  recordSecurity: RouteDeps['recordSecurity'];
}) {
  const pairing = new BrowserLinkPairing(deps.links);
  const browserOf = (request: FastifyRequest) => {
    if (!deps.secure(request)) throw new AppError('LINK_INSECURE_TRANSPORT', 'Browser authorization requires an encrypted connection', 403);
    const { kind, cookie } = deps.auth.authenticate(request, true);
    if (kind !== 'cookie' || !cookie) throw new AppError('UNAUTHENTICATED', 'Sign in to Riffet in this browser', 401);
    const origin = request.headers.origin;
    if (!origin) throw new AppError('INVALID_ORIGIN', 'This action requires a browser origin', 403);
    // The request hook has already checked the Origin against Host.
    return { origin, cookie, local: localRequest(request) };
  };

  app.post<{ Body: Partial<BrowserLinkStart> }>('/api/links/browser/start', async request => pairing.start(browserOf(request), request.body ?? {}));
  app.post<{ Body: Partial<BrowserLinkChallenge> }>('/api/links/browser/challenge', async request => pairing.challenge(browserOf(request), request.body ?? {}));
  app.post<{ Body: Partial<BrowserLinkApprove> }>('/api/links/browser/approve', async request => pairing.approve(browserOf(request), request.body ?? {}));
  app.post<{ Body: Partial<BrowserLinkFinish> }>('/api/links/browser/finish', async request => {
    const link = await pairing.finish(browserOf(request), request.body ?? {});
    deps.recordSecurity(request, 'link-added', { subject: link.name, subjectId: link.serverId, detail: link.inbound ? 'inbound' : 'no-inbound' });
    return { link };
  });
}
