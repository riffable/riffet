import type { LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { addAbortListener } from 'node:events';
import { BlockList, isIP } from 'node:net';
import { PLUGIN_EGRESS_BUDGET as budget } from '@riffet/contracts';
import type { PluginManifest, SourceOverrides } from '@riffet/plugin-api';
import { gatewayRootUrl } from '../backends/shared/gateway-models.js';
import { localGatewayUrl, loopbackHosts } from '../backends/shared/local-gateway-catalog.js';
import { normalizeConnectionHost } from '../connection-addresses.js';
import { hostMatchesDeclared } from '../plugins/declarations.js';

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

export class AddressRefused extends Error {}
export class AddressLookupBusy extends Error {}

let runningLookups = 0;
const queuedLookups = new Set<() => Promise<void>>();

async function lookupHost(name: string, signal: AbortSignal): Promise<LookupAddress[]> {
  signal.throwIfAborted();
  if (queuedLookups.size >= budget.dnsQueue) throw new AddressLookupBusy('Too many plugin DNS requests');
  return new Promise((resolve, reject) => {
    const abort = addAbortListener(signal, () => {
      queuedLookups.delete(start);
      abort[Symbol.dispose]();
      reject(signal.reason);
    });
    async function start() {
      queuedLookups.delete(start);
      runningLookups++;
      try {
        resolve(await lookup(name, { all: true }));
      } catch (error) {
        reject(error);
      } finally {
        // getaddrinfo can outlive an aborted caller. Keep its slot until it actually completes.
        abort[Symbol.dispose]();
        runningLookups--;
        void queuedLookups.values().next().value?.();
      }
    }
    if (runningLookups < budget.dnsLookups) void start();
    else queuedLookups.add(start);
  });
}

export class SourceAddresses {
  /** Endpoints of the profile overrides of the calls now running: the user's choice, which a catalog fetch made for that call may follow. */
  private readonly active = new Map<string, { holders: number; connections?: AbortController }>();
  /** Loopback gateway roots authorized only for host-mediated read-only calls (`host.gateway.fetchText`) during `duringLocal`. */
  private readonly localActive = new Map<string, number>();
  private localSettingsGrants = 0;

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
    const values = this.settings();
    const typed = (this.manifest.settings ?? []).filter(field => field.kind === 'text').map(field => values[field.key]);
    // `active` already holds `host:port`; the rest are addresses as the user typed them.
    return [...this.active.keys(), ...[...(overrides ? [overrides.apiEndpoint] : []), ...typed].flatMap(value => { const url = httpUrl(value); return url ? [endpointOf(url)] : []; })];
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

  /** Runs a host-controlled `usage` call, authorizing only the user-configured loopback gateway root (never `egress`). */
  async duringLocal<T>(overrides: SourceOverrides, run: () => Promise<T>): Promise<T> {
    const raw = overrides.apiEndpoint?.trim();
    if (!raw) {
      this.localSettingsGrants++;
      try { return await run(); } finally { this.localSettingsGrants--; }
    }
    const url = localGatewayUrl(raw);
    if (!url || url.username || url.password || url.href.includes('?') || url.href.includes('#')) return run();
    const root = gatewayRootUrl(url.href);
    this.localActive.set(root, (this.localActive.get(root) ?? 0) + 1);
    try { return await run(); } finally {
      const remaining = (this.localActive.get(root) ?? 1) - 1;
      if (remaining <= 0) this.localActive.delete(root);
      else this.localActive.set(root, remaining);
    }
  }

  /**
   * Returns numeric loopback targets when `url` is a loopback address authorized for `host.gateway.fetchText`,
   * throws `AddressRefused` if it is a loopback address without a grant or targets this server, or returns `undefined`
   * when `url` is not a loopback address (so callers fall through to `resolveEgress`).
   */
  resolveLocalFetch(url: URL): readonly string[] | undefined {
    const local = localGatewayUrl(url.href);
    if (!local) return undefined;
    const port = Number(url.port || DEFAULT_PORT[url.protocol]);
    if (!port || !DEFAULT_PORT[url.protocol]) throw new AddressRefused('the address must use HTTP or HTTPS and a nonzero port');
    if (url.username || url.password || url.hash) throw new AddressRefused('a gateway URL cannot contain credentials or fragment');
    if (this.serverPorts().includes(port)) throw new AddressRefused('the port belongs to this server');

    const candidates = [...this.localActive.keys()];
    if (this.localSettingsGrants > 0) {
      const values = this.settings();
      for (const field of this.manifest.settings ?? []) {
        if (field.kind !== 'text') continue;
        const settingUrl = localGatewayUrl((values[field.key] ?? '').trim());
        if (settingUrl && !settingUrl.username && !settingUrl.password && !settingUrl.href.includes('?') && !settingUrl.href.includes('#')) {
          candidates.push(gatewayRootUrl(settingUrl.href));
        }
      }
    }
    const targetHost = normalizeConnectionHost(url.hostname);
    const allowed = candidates.some(root => {
      const granted = URL.parse(root);
      if (!granted) return false;
      const grantedPort = Number(granted.port || DEFAULT_PORT[granted.protocol]);
      const rootPath = granted.pathname.replace(/\/+$/, '');
      return url.protocol === granted.protocol
        && targetHost === normalizeConnectionHost(granted.hostname)
        && port === grantedPort
        && (url.pathname === rootPath || url.pathname.startsWith(`${rootPath}/`));
    });
    if (!allowed) throw new AddressRefused('the address is not public');
    return loopbackHosts(url);
  }

  /** Connections opened under a profile grant stop when its last caller leaves, unless a persistent grant covers the endpoint. */
  temporaryGrant(url: URL): AbortSignal | undefined {
    const grant = this.active.get(endpointOf(url));
    if (grant) return (grant.connections ??= new AbortController()).signal;
    return undefined;
  }

  /** Check the destination before resolving it, including public address policy for IP literals. */
  checkFetch(url: URL): void {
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

  /** Resolve once and return the numeric addresses to dial. Every answer must be public. */
  async resolveEgress(url: URL, signal: AbortSignal): Promise<readonly string[]> {
    signal.throwIfAborted();
    this.checkFetch(url);
    const name = url.hostname.replace(/^\[|\]$/g, '');
    if (isIP(name)) return [name];
    const records = await lookupHost(name, signal);
    signal.throwIfAborted();
    this.checkFetch(url);
    if (!records.length || records.some(record => !publiclyRoutable(record.address))) throw new AddressRefused('the address is not public');
    return [...new Set(records.map(record => record.address))];
  }
}
