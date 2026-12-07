import { BlockList, isIP } from 'node:net';
import type { PluginManifest, SourceOverrides } from '@riffet/plugin-api';
import { configuredGatewayUrl, fetchConfiguredGateway, resolveConfiguredHosts } from '../backends/shared/configured-gateway.js';
import { AddressRefused, lookupHost } from '../backends/shared/network-dial.js';
import { hostMatchesDeclared } from '../plugins/declarations.js';

export { AddressLookupBusy, AddressRefused } from '../backends/shared/network-dial.js';

// Where an installed package's model traffic may go. A source that declares `contributes.modelSources[].hosts`
// reaches those hosts and the addresses the user typed: the profile's own endpoint for the call, and the package's
// `text` settings (a package cannot write its settings). The egress proxy also checks the resolved addresses.

const DEFAULT_PORT: Record<string, number> = { 'http:': 80, 'https:': 443 };

/** `host:port` with the port always spelled out, in the form `hostMatchesDeclared` reads. */
const endpointOf = (url: URL): string => `${url.hostname}:${url.port || DEFAULT_PORT[url.protocol] || ''}`;

function httpUrl(value: unknown): URL | undefined {
  if (typeof value !== 'string' || value.length > 2048) return undefined;
  try { const url = new URL(value); return url.protocol === 'http:' || url.protocol === 'https:' ? url : undefined; } catch { return undefined; }
}

/** The IPv4 address inside an IPv4-mapped IPv6 literal, which `URL` writes in hexadecimal. */
function dotted(hostname: string): string {
  const bare = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(bare);
  if (!mapped) return bare;
  const high = parseInt(mapped[1]!, 16), low = parseInt(mapped[2]!, 16);
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
}

export const isLoopbackOrUnspecified = (hostname: string): boolean => {
  const bare = dotted(hostname);
  return bare === 'localhost' || bare.endsWith('.localhost') || bare === '::1' || bare === '::' || bare === '0.0.0.0' || bare.startsWith('127.');
};

const nonPublic = new BlockList();
// Special-purpose IPv4 ranges, including scoped, shared, test, multicast and reserved space.
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], // privacy: allow standard special-purpose ranges blocked by egress
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], // privacy: allow standard special-purpose ranges blocked by egress
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) nonPublic.addSubnet(address, prefix, 'ipv4');
// Only global unicast IPv6. Exclude special allocations within it, including 6to4.
const ipv6Unicast = new BlockList();
ipv6Unicast.addSubnet('2000::', 3, 'ipv6');
for (const [address, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
] as const) nonPublic.addSubnet(address, prefix, 'ipv6');
const mappedIpv4 = new BlockList();
mappedIpv4.addSubnet('::ffff:0:0', 96, 'ipv6');

function publiclyRoutable(address: string): boolean {
  switch (isIP(address)) {
    case 4: return !nonPublic.check(address, 'ipv4');
    case 6: return (mappedIpv4.check(address, 'ipv6') || ipv6Unicast.check(address, 'ipv6')) && !nonPublic.check(address, 'ipv6');
    default: return false;
  }
}

export class SourceAddresses {
  /** Endpoints of the profile overrides of the calls now running: the user's choice, which a catalog fetch made for that call may follow. */
  private readonly active = new Map<string, { holders: number; connections?: AbortController }>();

  constructor(
    private readonly manifest: Pick<PluginManifest, 'contributes' | 'settings'>,
    private readonly settings: () => Readonly<Record<string, string>>,
    private readonly serverPorts: () => readonly number[] = () => [],
  ) {}

  /** What one source declares; undefined when it declares none (not limited). */
  declaredFor(sourceId: string): readonly string[] | undefined {
    return this.manifest.contributes?.modelSources?.find(source => source.id === sourceId)?.hosts;
  }

  /** Everything every source declares; undefined when none does. */
  private declaredAny(): readonly string[] | undefined {
    const hosts = (this.manifest.contributes?.modelSources ?? []).flatMap(source => source.hosts ?? []);
    return (this.manifest.contributes?.modelSources ?? []).some(source => source.hosts) ? hosts : undefined;
  }

  /** `host:port` of what the user typed: this call's profile endpoint, and the package's own text settings that are addresses. */
  private entered(overrides?: SourceOverrides): string[] {
    const override = httpUrl(overrides?.apiEndpoint);
    return [...this.active.keys(), ...this.settingUrls().map(endpointOf), ...(override ? [endpointOf(override)] : [])];
  }

  private permitted(url: URL, declared: readonly string[], overrides?: SourceOverrides): boolean {
    const endpoint = endpointOf(url);
    return hostMatchesDeclared(endpoint, declared) || this.entered(overrides).some(item => item === endpoint);
  }

  /** Whether an address a source resolved to may be used. A source that declares no hosts is not limited. */
  allows(sourceId: string, address: string, overrides: SourceOverrides): boolean {
    const declared = this.declaredFor(sourceId);
    if (!declared) return true;
    const url = httpUrl(address);
    return Boolean(url) && this.permitted(url!, declared, overrides);
  }

  /** Runs a call to the child made for these overrides, so a catalog fetch it makes may reach the endpoint the profile names. */
  async during<T>(overrides: SourceOverrides, run: () => Promise<T>): Promise<T> {
    const url = httpUrl(overrides.apiEndpoint);
    if (!url) return run();
    const endpoint = endpointOf(url);
    const grant = this.active.get(endpoint) ?? { holders: 0 };
    grant.holders++;
    this.active.set(endpoint, grant);
    try { return await run(); } finally {
      if (--grant.holders === 0) {
        this.active.delete(endpoint);
        if (grant.connections) {
          let permitted = false;
          try { permitted = this.permitted(url, this.declaredAny() ?? []); }
          finally { if (!permitted) grant.connections.abort(); }
        }
      }
    }
  }

  /** User-entered plugin defaults. A package cannot edit its own text settings. */
  private settingUrls(): URL[] {
    const values = this.settings();
    return (this.manifest.settings ?? []).flatMap(field => {
      const url = field.kind === 'text' ? httpUrl(values[field.key]) : undefined;
      return url && !url.username && !url.password && url.port !== '0' ? [url] : [];
    });
  }

  configuredSettings(): URL[] {
    return this.settingUrls().filter(url => configuredGatewayUrl(url.href));
  }

  private hasConfiguredService(url: URL): boolean {
    // An HTTP proxy can check the authority of CONNECT, including for clients tunnelling plain HTTP.
    return this.settingUrls().some(saved => endpointOf(saved) === endpointOf(url));
  }

  fetchConfigured(endpoint: URL, url: URL, headers: Record<string, string>, signal: AbortSignal): Promise<Response> {
    return fetchConfiguredGateway(endpoint, url, headers, signal, this.serverPorts);
  }

  /** Connections opened under a profile grant stop when its last caller leaves, unless a persistent grant covers the endpoint. */
  temporaryGrant(url: URL): AbortSignal | undefined {
    const grant = this.active.get(endpointOf(url));
    if (grant) return (grant.connections ??= new AbortController()).signal;
    return undefined;
  }

  /** Check the destination before resolving it, including public address policy for IP literals. */
  private checkPublicFetch(url: URL): void {
    const port = Number(url.port || DEFAULT_PORT[url.protocol]);
    if (!port || !DEFAULT_PORT[url.protocol]) throw new AddressRefused('the address must use HTTP or HTTPS and a nonzero port');
    if (this.serverPorts().includes(port)) throw new AddressRefused('the port belongs to this server');
    const name = url.hostname.replace(/^\[|\]$|\.+$/g, '');
    if (name === 'localhost' || name.endsWith('.localhost') || (isIP(name) && !publiclyRoutable(name))) {
      throw new AddressRefused('the address is not public');
    }
    const declared = this.declaredAny();
    const entered = this.entered();
    const endpoint = endpointOf(url);
    if ((declared || entered.length) && !hostMatchesDeclared(endpoint, declared ?? []) && !entered.includes(endpoint)) {
      throw new AddressRefused(`${url.host} is not among the package's declared or configured hosts`);
    }
  }

  /** A saved plugin setting grants this service. Other destinations follow the public egress policy. */
  async resolveProxyTarget(url: URL, signal: AbortSignal): Promise<readonly string[]> {
    if (!this.hasConfiguredService(url)) return this.resolveEgress(url, signal);
    const hosts = await resolveConfiguredHosts(url, signal, this.serverPorts);
    if (!this.hasConfiguredService(url)) throw new AddressRefused('the configured service address changed');
    return hosts;
  }

  /** Resolve a plugin-selected destination once and dial only its verified public IPs. */
  async resolveEgress(url: URL, signal: AbortSignal): Promise<readonly string[]> {
    signal.throwIfAborted();
    this.checkPublicFetch(url);
    const name = url.hostname.replace(/^\[|\]$/g, '');
    if (isIP(name)) return [name];
    const records = await lookupHost(name, signal);
    signal.throwIfAborted();
    this.checkPublicFetch(url);
    if (!records.length || records.some(record => !publiclyRoutable(record.address))) throw new AddressRefused('the address is not public');
    return [...new Set(records.map(record => record.address))];
  }
}
