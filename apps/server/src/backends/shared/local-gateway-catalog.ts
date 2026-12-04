import { PLUGIN_EGRESS_BUDGET } from '@riffet/contracts';
import type { GatewayProtocol } from '@riffet/plugin-api';
import { isLoopbackHost, normalizeConnectionHost } from '../../connection-addresses.js';
import { fetchGatewayModels, GatewayCatalogHttpError, gatewayRootUrl } from './gateway-models.js';
import { getPinnedCatalog } from './network-dial.js';

export function loopbackHosts(url: URL): readonly string[] {
  if (!isLoopbackHost(url.hostname)) return [];
  const host = normalizeConnectionHost(url.hostname);
  // Use only numeric loopback addresses, independent of DNS or hosts files.
  return host === 'localhost' ? ['127.0.0.1', '::1'] : [host];
}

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

/** Select the local catalog path only for a loopback endpoint explicitly supplied by the user. */
export function localGatewayUrl(endpoint: string): URL | undefined {
  const url = URL.parse(endpoint);
  return url && loopbackHosts(url).length ? url : undefined;
}

class LocalAddressRefused extends Error {}

/** Read only the protocol's standard directory with the credential from this same configuration. */
export async function fetchLocalGatewayModels(
  endpoint: URL,
  { apiKey, protocol, reasoningLevels, signal }: { apiKey?: string; protocol: GatewayProtocol; reasoningLevels?: boolean; signal?: AbortSignal },
  serverPorts: () => readonly number[],
) {
  const hosts = loopbackHosts(endpoint);
  const port = Number(endpoint.port || (endpoint.protocol === 'https:' ? 443 : 80));
  if (!hosts.length || !port || (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') ||
      endpoint.username || endpoint.password || endpoint.href.includes('?') || endpoint.href.includes('#')) {
    throw new LocalAddressRefused('Local model catalog address rejected. Use a loopback HTTP or HTTPS address without credentials, query, or fragment.');
  }
  let deadline: AbortSignal | undefined;
  try {
    return await fetchGatewayModels({ baseUrl: gatewayRootUrl(endpoint.href), apiKey, protocol, reasoningLevels, signal }, async (url, { headers, signal }) => {
      deadline = signal;
      if (serverPorts().includes(port)) throw new LocalAddressRefused('Local model catalog address rejected. This port belongs to Riffet.');
      const connectSignal = AbortSignal.any([signal, AbortSignal.timeout(PLUGIN_EGRESS_BUDGET.connectMs)]);
      const response = await getPinnedCatalog(url, hosts, headers, signal, connectSignal);
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined);
        throw new LocalAddressRefused('Local model catalog address rejected. Redirects are forbidden.');
      }
      return response;
    });
  } catch (error) {
    if (error instanceof LocalAddressRefused) throw error;
    if (deadline?.aborted || (error instanceof Error && error.name === 'TimeoutError')) {
      throw new Error('Local model catalog request timed out.');
    }
    if (error instanceof GatewayCatalogHttpError && (error.status === 401 || error.status === 403)) {
      throw new Error('Local model catalog authentication failed. Check the API key.');
    }
    throw new Error('Could not read the local gateway model catalog.');
  }
}
