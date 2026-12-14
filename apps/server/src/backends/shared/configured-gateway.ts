import { BlockList, isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { PLUGIN_EGRESS_BUDGET as budget } from '@riffet/contracts';
import { isLoopbackHost, normalizeConnectionHost } from '../../connection-addresses.js';
import { gatewayRootUrl } from './gateway-models.js';
import { AddressRefused, getPinnedCatalog, lookupHost } from './network-dial.js';

export function configuredGatewayUrl(raw: string): URL | undefined {
  const url = URL.parse(raw);
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
      url.port === '0' || url.href.includes('?') || url.href.includes('#')) return undefined;
  return url;
}

export function matchesConfiguredGateway(endpoint: URL, target: URL): boolean {
  if (endpoint.origin !== target.origin || target.username || target.password || target.href.includes('#')) return false;
  const root = new URL(gatewayRootUrl(endpoint.href)).pathname.replace(/\/$/, '');
  // Reverse proxies may decode encoded separators or a second layer of escaping before routing.
  if (root && /%(?:2f|5c|25)/i.test(target.pathname)) return false;
  return target.pathname === root || target.pathname.startsWith(`${root}/`);
}

export function loopbackHosts(url: URL): readonly string[] {
  if (!isLoopbackHost(url.hostname)) return [];
  const host = normalizeConnectionHost(url.hostname);
  return host === 'localhost' ? ['127.0.0.1', '::1'] : [host];
}

// These targets have special meaning on the machine making the request (including cloud
// instance metadata). Private LANs, VPN networks, and explicitly configured loopback are usable.
const specialTargets = new BlockList();
specialTargets.addSubnet('0.0.0.0', 8, 'ipv4');
specialTargets.addSubnet('169.254.0.0', 16, 'ipv4');
specialTargets.addSubnet('224.0.0.0', 3, 'ipv4');
specialTargets.addAddress('::', 'ipv6');
specialTargets.addSubnet('fe80::', 10, 'ipv6');
specialTargets.addSubnet('ff00::', 8, 'ipv6');

function targetsThisServer(addresses: readonly string[]): boolean {
  const local = new BlockList();
  local.addSubnet('127.0.0.0', 8, 'ipv4');
  local.addAddress('::1', 'ipv6');
  for (const entry of Object.values(networkInterfaces()).flatMap(entries => entries ?? [])) {
    local.addAddress(entry.address, entry.family === 'IPv6' ? 'ipv6' : 'ipv4');
  }
  return addresses.some(address => local.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4'));
}

/** Resolve a user-configured service once. Both the proxy and host HTTP client dial these IPs. */
export async function resolveConfiguredHosts(
  target: URL, connectSignal: AbortSignal, serverPorts: () => readonly number[],
): Promise<readonly string[]> {
  connectSignal.throwIfAborted();
  const name = normalizeConnectionHost(target.hostname);
  let hosts = loopbackHosts(target);
  if (!hosts.length) hosts = isIP(name) ? [name] : (await lookupHost(name, connectSignal)).map(record => record.address);
  connectSignal.throwIfAborted();
  if (hosts.some(host => specialTargets.check(host, isIP(host) === 6 ? 'ipv6' : 'ipv4'))) {
    throw new AddressRefused('Gateway address resolves to a reserved or link-local address');
  }
  const port = Number(target.port || (target.protocol === 'https:' ? 443 : 80));
  if (serverPorts().includes(port) && targetsThisServer(hosts)) {
    throw new AddressRefused('Gateway address rejected. This port belongs to Riffet.');
  }
  return hosts;
}

/** One host-mediated GET for the endpoint in this provider configuration. */
export async function fetchConfiguredGateway(
  endpoint: URL, target: URL, headers: Record<string, string>, signal: AbortSignal, serverPorts: () => readonly number[],
): Promise<Response> {
  if (!matchesConfiguredGateway(endpoint, target)) {
    throw new AddressRefused('Gateway request is outside the configured provider address');
  }
  const connectSignal = AbortSignal.any([signal, AbortSignal.timeout(budget.connectMs)]);
  const hosts = await resolveConfiguredHosts(target, connectSignal, serverPorts);
  return await getPinnedCatalog(target, hosts, headers, signal, connectSignal);
}
