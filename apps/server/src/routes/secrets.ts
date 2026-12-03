import type { FastifyInstance } from 'fastify';
import type { SecretRef, SecretRevealResponse } from '../../../../packages/contracts/src/index.js';
import { AppError, requireString } from '../errors.js';
import { isNativeBackendId } from '../backends/registry.js';
import { requireBackendVisibleToClient } from '../native/client-features.js';
import type { RouteDeps } from './deps.js';

/**
 * A saved secret's value, one per request (docs/TRANSPORT-SECURITY.md §7). The route needs `admin`
 * (`access/capabilities.ts`), so a browser on an unencrypted connection is refused; the link policy denies it, so a
 * linked server never reads one; each answer is written to the security record.
 */
export function registerSecretRoutes(app: FastifyInstance, deps: RouteDeps): void {
  app.post<{ Body: SecretRef }>('/api/settings/secrets/reveal', async (request): Promise<SecretRevealResponse> => {
    const ref = request.body as Partial<Record<string, unknown>> | undefined;
    const { value, subject } = read(ref, request.headers);
    if (!value) throw new AppError('SECRET_NOT_SET', 'No secret is saved here', 404);
    deps.recordSecurity(request, 'secret-revealed', { subject });
    return { value };
  });

  function read(ref: Partial<Record<string, unknown>> | undefined, headers: import('node:http').IncomingHttpHeaders): { value?: string; subject: string } {
    switch (ref?.kind) {
      case 'provider': {
        const backendId = requireString(ref.backendId, 'backendId', 100);
        const profileId = requireString(ref.profileId, 'profileId', 200);
        if (!isNativeBackendId(backendId)) throw new AppError('INVALID_BACKEND', 'Unknown backend', 404);
        requireBackendVisibleToClient(headers, backendId);
        const apiKey = deps.settings.getNativeBackendProfileConfig(backendId, profileId)?.apiKey;
        return { value: typeof apiKey === 'string' ? apiKey : undefined, subject: `provider ${backendId}/${profileId}` };
      }
      case 'voice':
        return { value: deps.settings.remoteSpeech().apiKey, subject: 'voice input' };
      case 'plugin': {
        const pluginId = requireString(ref.pluginId, 'pluginId', 200);
        const key = requireString(ref.key, 'key', 64);
        return { value: deps.plugins.secret(pluginId, key), subject: `plugin ${pluginId} ${key}` };
      }
      case 'channel': {
        const accountId = requireString(ref.accountId, 'accountId', 200);
        const key = requireString(ref.key, 'key', 64);
        return { value: deps.channels.secret(accountId, key), subject: `channel ${accountId} ${key}` };
      }
      case 'webhook': {
        const endpointId = requireString(ref.endpointId, 'endpointId', 64);
        return { value: deps.webhooks.secret(endpointId), subject: `webhook ${endpointId}` };
      }
      default:
        throw new AppError('INVALID_SECRET_REF', 'kind must be provider, voice, plugin, channel or webhook');
    }
  }
}
