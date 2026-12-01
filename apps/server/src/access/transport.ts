import type { IncomingHttpHeaders } from 'node:http';
import { BlockList, isIPv4, type Socket } from 'node:net';
import os from 'node:os';
import type { TLSSocket } from 'node:tls';
import { TRANSPORT_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import { runProcess } from '../../../../packages/plugin-api/src/kit/exec.js';
import { linkWebOfRequest } from '../links/socket.js';

/**
 * Whether the connection a request came on is encrypted end to end (docs/TRANSPORT-SECURITY.md §4). A browser on a
 * connection that is not gets only what `access/grants.ts` allows an unencrypted browser.
 *
 * - TLS terminated by this server.
 * - A loopback peer: this machine itself, or a front door on it that served the client over HTTPS (`X-Forwarded-Proto:
 *   https`) or is `tailscale serve`. Only a loopback peer is believed about this: from anyone else the header is the
 *   client's own claim, and a man in the middle could add it.
 * - A peer inside an encrypted overlay: a confirmed Tailscale socket, or a network the operator names (`--trust-network`).
 * - A browser a linked server relayed from a loopback port on its machine: loopback there, the link's TLS after.
 */
export function secureTransport(request: { ip: string; headers: IncomingHttpHeaders; raw: { socket?: unknown } }, trusted: BlockList | undefined): boolean {
  const socket = request.raw.socket as TLSSocket | undefined;
  if (socket?.encrypted) return true;
  // No socket at all is an in-process injection (`app.injectWS`); a connection from the network always has one. A
  // stream this server hands its HTTP server itself (a link's tunnel) has a socket without an address, and is marked.
  if (!socket) return true;
  if (linkWebOfRequest(request.raw)) return true;
  if (!request.ip) return false;
  const peer = unmap(request.ip);
  if (peer === '127.0.0.1' || peer === '::1') {
    const { headers } = request;
    const relayed = headers['x-forwarded-for'] || headers.forwarded || headers['x-real-ip'] || headers['x-forwarded-proto'];
    if (!relayed) return true;
    // A front door on this machine: encrypted only when it says it served HTTPS, or it is Tailscale's.
    const proto = String(headers['x-forwarded-proto'] ?? '').split(',')[0]!.trim().toLowerCase();
    return proto === 'https' || Boolean(headers['tailscale-user-login']);
  }
  const family = isIPv4(peer) ? 'ipv4' : 'ipv6';
  return confirmedTailscale.has(socket) || Boolean(trusted?.check(peer, family));
}

/** Candidate endpoint ranges. An address in either range alone says nothing about its transport. */
const OVERLAY = new BlockList();
OVERLAY.addSubnet('100.64.0.0', 10, 'ipv4'); // privacy: allow Tailscale's published range
OVERLAY.addSubnet('fd7a:115c:a1e0::', 48, 'ipv6');

const confirmedTailscale = new WeakSet<object>();

function unmap(address: string): string {
  return address.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, '');
}

function overlayAddress(address: string): boolean {
  return OVERLAY.check(address, isIPv4(address) ? 'ipv4' : 'ipv6');
}

// A utun name is shared by unrelated macOS VPNs. Ask the local Tailscale client for its own
// addresses. The app bundle includes the CLI even when the user never installed it on PATH.
async function macTailscaleIPs(): Promise<string[]> {
  const args = ['status', '--json', '--peers=false'];
  const options = {
    cwd: '/', timeoutMs: TRANSPORT_BUDGET.handshakeMs, maxOutputBytes: 64 * 1024,
    env: { ...process.env, TAILSCALE_BE_CLI: '1' },
  };
  let result = await runProcess('tailscale', args, options);
  if (result.spawnErrorCode === 'ENOENT') {
    result = await runProcess('/Applications/Tailscale.app/Contents/MacOS/Tailscale', args, options);
  }
  if (result.code !== 0 || result.timedOut || result.truncated) return [];
  const status = JSON.parse(result.stdout);
  return status?.BackendState === 'Running' && Array.isArray(status.TailscaleIPs)
    ? status.TailscaleIPs.filter((ip: unknown) => typeof ip === 'string') : [];
}

type Interfaces = ReturnType<typeof os.networkInterfaces>;

function ownerOf(local: string, interfaces: Interfaces): string | undefined {
  const owners = Object.entries(interfaces).filter(([, addresses]) => addresses?.some(item => unmap(item.address) === local));
  return owners.length === 1 ? owners[0]![0] : undefined;
}

// Share one lookup per handshake window. Bind each answer to the interface that owned the
// address at lookup time, so moving the same IP to another utun cannot reuse its confirmation.
let macLookup: Promise<Map<string, string | undefined>> | undefined;
function recentMacInterfaces(interfaces: Interfaces): Promise<Map<string, string | undefined>> {
  if (!macLookup) {
    macLookup = macTailscaleIPs().catch(() => []).then(ips => {
      setTimeout(() => { macLookup = undefined; }, TRANSPORT_BUDGET.handshakeMs).unref();
      return new Map(ips.map(ip => [ip, ownerOf(ip, interfaces)]));
    });
  }
  return macLookup;
}

/** Called once at TCP admission. HTTP, upgrades and cookie issuance only read the socket mark. */
export async function confirmTailscaleSocket(socket: Pick<Socket, 'remoteAddress' | 'localAddress'>): Promise<void> {
  const peer = unmap(socket.remoteAddress ?? '');
  const local = unmap(socket.localAddress ?? '');
  if (!peer || !local || !overlayAddress(peer) || !overlayAddress(local)) return;
  let interfaces: Interfaces;
  try { interfaces = os.networkInterfaces(); } catch { return; }
  const name = ownerOf(local, interfaces);
  if (!name) return;
  const platform = os.platform();
  if ((platform === 'linux' && name === 'tailscale0') || (platform === 'win32' && name === 'Tailscale')) {
    confirmedTailscale.add(socket);
  } else if (platform === 'darwin' && /^utun\d+$/.test(name) && (await recentMacInterfaces(interfaces)).get(local) === name) {
    confirmedTailscale.add(socket);
  }
}

/** Parses `--trust-network` values (`10.8.0.0/24`, `fd00::/8`, or a single address; privacy: allow example). Throws on anything else. */
export function trustedNetworks(values: readonly string[] | undefined): BlockList | undefined {
  if (!values?.length) return undefined;
  const list = new BlockList();
  for (const value of values) {
    const [address, bits] = value.trim().split('/');
    if (!address) throw new Error(`Invalid network: ${value}`);
    const family = isIPv4(address) ? 'ipv4' : 'ipv6';
    if (bits === undefined) { list.addAddress(address, family); continue; }
    const prefix = Number(bits);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > (family === 'ipv4' ? 32 : 128)) throw new Error(`Invalid network: ${value}`);
    list.addSubnet(address, prefix, family);
  }
  return list;
}
