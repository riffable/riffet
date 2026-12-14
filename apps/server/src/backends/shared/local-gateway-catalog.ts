import { AddressRefused } from './network-dial.js';
import type { GatewayProtocol } from '@riffet/plugin-api';
import { fetchConfiguredGateway, loopbackHosts } from './configured-gateway.js';
import { fetchGatewayModels, GatewayCatalogHttpError, gatewayRootUrl } from './gateway-models.js';

export { loopbackHosts };

export async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string> {
  const declared = response.headers.get('content-length');
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`Gateway response exceeds ${maxBytes} bytes`);
  }
  const reader = response.body?.getReader();
  if (!reader) return response.text();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`Gateway response exceeds ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Recognize a loopback endpoint for callers that only permit local defaults. */
export function localGatewayUrl(endpoint: string): URL | undefined {
  const url = URL.parse(endpoint);
  return url && loopbackHosts(url).length ? url : undefined;
}

/** Read only the protocol's standard directory with the credential from this same configuration. */
export async function fetchConfiguredGatewayModels(
  endpoint: URL,
  { apiKey, loadDefaultKey, protocol, reasoningLevels, signal }: {
    apiKey?: string;
    loadDefaultKey?: () => Promise<string | undefined>;
    protocol: GatewayProtocol;
    reasoningLevels?: boolean;
    signal?: AbortSignal;
  },
  serverPorts: () => readonly number[],
) {
  let deadline: AbortSignal | undefined;
  const isAuthFailure = (error: unknown) => error instanceof GatewayCatalogHttpError && (error.status === 401 || error.status === 403);
  const read = (key: string | undefined, requestSignal: AbortSignal | undefined) =>
    fetchGatewayModels({ baseUrl: gatewayRootUrl(endpoint.href), apiKey: key, protocol, reasoningLevels, signal: requestSignal }, async (url, { headers, signal }) => {
      deadline = signal;
      return await fetchConfiguredGateway(endpoint, url, headers, signal, serverPorts);
    });
  try {
    return await read(apiKey, signal).catch(async error => {
      if (apiKey || !loadDefaultKey || !isAuthFailure(error)) throw error;
      deadline?.throwIfAborted();
      const key = await loadDefaultKey().catch(() => undefined);
      if (!key) throw error;
      return await read(key, deadline);
    });
  } catch (error) {
    if (error instanceof AddressRefused) throw error;
    if (deadline?.aborted || (error instanceof Error && error.name === 'TimeoutError')) {
      throw new Error('Model catalog request timed out.');
    }
    if (isAuthFailure(error)) {
      throw new Error('Model catalog authentication failed. Check the API key.');
    }
    throw new Error('Could not read the gateway model catalog.');
  }
}
