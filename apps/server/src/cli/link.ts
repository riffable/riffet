import { spawn, spawnSync } from 'node:child_process';
import WebSocket, { createWebSocketStream } from 'ws';
import type { LinkGateMode, LinkGateStatus, LinkInfo, LinkInviteResult, LinkSelfInfo, LinkTransportId, LinkUpdateRequest } from '../../../../packages/contracts/src/index.js';
import { decodeInvite } from '../links/invite.js';
import { gateExecutable } from '../links/transport-gate.js';
import { Api } from './api.js';
import { accessToken, requireActive, serverUrl, stateDir } from './context.js';
import { CliError, UsageError, ago, columns, note, out, printJson, printLines, spinning, success } from './ui.js';

/**
 * `riffet link` (docs/SERVER-LINKS.md §7). `--allow-in` always means the same thing: the other server may operate
 * this one. It is off unless given, on every subcommand, because it hands the other machine this user's shell.
 * `riffet link ssh` turns it on for the remote side only: whoever runs it already has a shell there over SSH.
 */
interface Common { stateDir: string; json?: boolean }

async function api(dir: string): Promise<Api> {
  const resolved = stateDir(dir);
  return Api.login(await requireActive(resolved), accessToken(resolved));
}

export async function linkInvite(options: Common & { url?: string; allowIn?: boolean; gate?: string; gateMode?: string }) {
  if (options.gateMode && !['udp', 'stealth', 'relay'].includes(options.gateMode)) {
    throw new UsageError('--gate-mode must be udp, stealth, or relay');
  }
  if (options.gate && !options.url?.trim()) {
    throw new UsageError('Pass --url alongside --gate for initial pairing; once paired, the link upgrades to gate automatically');
  }
  const client = await api(options.stateDir);
  const invite = await client.call<LinkInviteResult>('POST', '/api/links/invites', {
    inbound: Boolean(options.allowIn),
    ...(options.url ? { url: options.url } : {}),
    ...(options.gate ? { gateEndpoint: options.gate } : {}),
    ...(options.gateMode ? { gateMode: options.gateMode as LinkGateMode } : {}),
  });
  if (options.json) { printJson(invite); return; }
  printLines([invite.link, '']);
  note(`On the other server: riffet link join '<this string>'. It works once, for ${Math.round((invite.expiresAt - Date.now()) / 60_000)} minutes.`);
  if (!options.url) note('It has no address, so only `riffet link ssh` can use it; pass --url (optionally with --gate) to join directly');
  note(options.allowIn ? 'The other server will be able to operate this one' : 'The other server will not be able to operate this one; pass --allow-in to let it');
  note('After it joins, `riffet link list` shows a code on each server; the two must match');
}

export async function linkJoin(options: Common & { link: string; allowIn?: boolean; transport?: string }) {
  if (options.transport && options.transport !== 'direct' && options.transport !== 'gate') {
    throw new UsageError('--transport must be direct or gate');
  }
  const client = await api(options.stateDir);
  let transport = options.transport as LinkTransportId | undefined;
  if (!transport) {
    try {
      const parsed = decodeInvite(options.link);
      if (parsed.gate) {
        const status = await client.call<LinkGateStatus>('GET', '/api/links/gate').catch(() => undefined);
        const canGate = parsed.gate.mode === 'udp' ? Boolean(status?.available) : true;
        transport = canGate || !parsed.url ? 'gate' : 'direct';
      }
    } catch {
      /* let the server validate and surface its error */
    }
  }
  const { link } = await spinning('Connecting to the other server', () => client.call<{ link: LinkInfo }>('POST', '/api/links/join', {
    link: options.link,
    inbound: Boolean(options.allowIn),
    ...(transport ? { transport } : {}),
  }, 30_000));
  if (options.json) { printJson(link); return; }
  success(`Linked with ${link.name}`);
  printLines(describe([link]));
  note(`${link.name} should show the same code ${link.verificationCode} for this server; if it does not, remove the link`);
}

/** Gets a link string from the other machine over SSH, then joins it with the tunnel running over SSH too. */
export async function linkSsh(options: Common & { host: string; allowIn?: boolean; remoteCommand?: string }) {
  const remote = options.remoteCommand?.trim() || 'riffet';
  if (options.host.startsWith('-')) throw new CliError('Give one SSH destination, such as devbox or me@devbox');
  // An interactive SSH login is fine here: only the daemon's later tunnels must run without prompts.
  const result = spawnSync('ssh', ['-T', '--', options.host, `${remote} link invite --json --allow-in`], { encoding: 'utf8', stdio: ['inherit', 'pipe', 'inherit'], timeout: 120_000 });
  if (result.error) throw new CliError(`Could not run ssh: ${result.error.message}`);
  if (result.status !== 0) throw new CliError(`ssh ${options.host} exited with ${result.status}`, [`ssh ${options.host} ${remote} status`, 'Pass --remote-command with the path of riffet there if it is not on PATH']);
  let invite: LinkInviteResult;
  try { invite = JSON.parse(result.stdout) as LinkInviteResult; } catch { throw new CliError(`${options.host} did not answer with a link string`); }
  const client = await api(options.stateDir);
  const { link } = await spinning(`Connecting to ${options.host} over SSH`, () => client.call<{ link: LinkInfo }>('POST', '/api/links/join', {
    link: invite.link, inbound: Boolean(options.allowIn), transport: 'ssh', sshHost: options.host,
    ...(options.remoteCommand ? { remoteCommand: remote } : {}),
  }, 60_000));
  if (options.json) { printJson(link); return; }
  success(`Linked with ${link.name} over SSH`);
  printLines(describe([link]));
  note('The tunnel reconnects without prompts, so SSH must log in with a key or agent the Riffet service can use');
}

export async function linkList(options: Common) {
  const client = await api(options.stateDir);
  const { links } = await client.call<{ links: LinkInfo[] }>('GET', '/api/links');
  if (options.json) { printJson(links); return; }
  if (!links.length) { note('No linked servers. Make a link string with `riffet link invite`, or `riffet link ssh <host>`'); return; }
  printLines(describe(links));
}

export async function linkRemove(options: Common & { server: string }) {
  const client = await api(options.stateDir);
  const { links } = await client.call<{ links: LinkInfo[] }>('GET', '/api/links');
  const target = links.find(link => link.serverId === options.server)
    ?? links.find(link => link.alias.toLowerCase() === options.server.toLowerCase())
    ?? links.filter(link => link.name === options.server).at(0);
  if (!target) throw new CliError(`No linked server named ${options.server}`, ['riffet link list']);
  await client.call('DELETE', `/api/links/${encodeURIComponent(target.serverId)}`);
  success(`Ended the link with ${target.name} on both servers`);
}

export async function linkRename(options: Common & { server: string; name?: string; alias?: string; note?: string }) {
  const client = await api(options.stateDir);
  const { links } = await client.call<{ links: LinkInfo[] }>('GET', '/api/links');
  const target = links.find(link => link.serverId === options.server)
    ?? links.find(link => link.alias.toLowerCase() === options.server.toLowerCase())
    ?? links.filter(link => link.name === options.server).at(0);
  if (!target) throw new CliError(`No linked server matching ${options.server}`, ['riffet link list']);
  const change: LinkUpdateRequest = {
    ...(options.name !== undefined ? { name: options.name } : {}),
    ...(options.alias !== undefined ? { alias: options.alias } : {}),
    ...(options.note !== undefined ? { note: options.note } : {}),
  };
  const { link } = await client.call<{ link: LinkInfo }>('PATCH', `/api/links/${encodeURIComponent(target.serverId)}`, change);
  if (options.json) { printJson(link); return; }
  success(`Updated ${link.name} (${link.alias})`);
}

export async function linkSelfName(options: Common & { name: string }) {
  const client = await api(options.stateDir);
  const { self } = await client.call<{ self: LinkSelfInfo }>('PATCH', '/api/links/self', { name: options.name });
  if (options.json) { printJson(self); return; }
  success(`This server is now named ${self.name}`);
}

/**
 * Run by the other server over SSH: relays the tunnel between standard input and output and this machine's own
 * server, over loopback. Nothing else may be written to standard output.
 */
export async function linkStdio(options: { stateDir: string; role?: string; join?: string }) {
  const record = await requireActive(stateDir(options.stateDir));
  const url = new URL('/api/links/tunnel', serverUrl(record));
  url.protocol = 'ws:';
  url.searchParams.set('role', options.role === 'reverse' ? 'reverse' : 'primary');
  if (options.join) url.searchParams.set('join', options.join);
  const socket = new WebSocket(url);
  await new Promise<void>((resolve, reject) => { socket.once('open', () => resolve()); socket.once('error', reject); });
  const stream = createWebSocketStream(socket);
  process.stdin.pipe(stream).pipe(process.stdout);
  await new Promise<void>(resolve => {
    stream.once('close', () => resolve());
    process.stdin.once('end', () => { stream.end(); });
  });
}

export async function linkGateStatus(options: Common) {
  const client = await api(options.stateDir);
  const status = await client.call<LinkGateStatus>('GET', '/api/links/gate');
  if (options.json) { printJson(status); return; }
  printLines(describeGate(status));
}

export async function linkGateStart(options: Common & { mode?: string; listen: string; fallback?: string }) {
  const mode = options.mode ?? 'udp';
  if (mode !== 'udp' && mode !== 'stealth') throw new UsageError('--mode must be udp or stealth');
  if (!options.listen?.trim()) throw new UsageError('--listen <host:port> is required');
  if (mode === 'stealth' && !options.fallback?.trim()) throw new UsageError('--fallback <host:port> is required for stealth mode');
  const client = await api(options.stateDir);
  const status = await client.call<LinkGateStatus>('POST', '/api/links/gate', {
    action: 'start',
    mode,
    listenAddr: options.listen.trim(),
    ...(options.fallback?.trim() ? { fallbackAddr: options.fallback.trim() } : {}),
  });
  if (options.json) { printJson(status); return; }
  success(`Started riffet-gate ${status.runningMode ?? mode} listener on ${status.listenAddr ?? options.listen}`);
  printLines(describeGate(status));
}

export async function linkGateStop(options: Common) {
  const client = await api(options.stateDir);
  const status = await client.call<LinkGateStatus>('POST', '/api/links/gate', { action: 'stop' });
  if (options.json) { printJson(status); return; }
  success('Stopped riffet-gate listener');
  printLines(describeGate(status));
}

/** Runs a foreground blind ciphertext relay (`riffet-gate relay --listen <addr>`). */
export async function linkGateRelay(options: { listen: string }) {
  if (!options.listen?.trim()) throw new UsageError('--listen <host:port> is required');
  const bin = gateExecutable();
  if (!bin) throw new CliError('riffet-gate binary not found', ['Build crates/riffet-gate or set RIFFET_GATE_BIN']);
  const child = spawn(bin, ['relay', '--listen', options.listen.trim()], { stdio: 'inherit' });
  await new Promise<void>((resolve, reject) => {
    const forward = (signal: NodeJS.Signals) => {
      if (child.exitCode === null && child.signalCode === null) child.kill(signal);
    };
    const onSigint = () => forward('SIGINT');
    const onSigterm = () => forward('SIGTERM');
    process.once('SIGINT', onSigint);
    process.once('SIGTERM', onSigterm);
    const cleanup = () => {
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onSigterm);
    };
    child.once('error', err => { cleanup(); reject(new CliError(`Could not run riffet-gate: ${err.message}`)); });
    child.once('exit', code => {
      cleanup();
      if (code && code !== 0 && code !== 130 && code !== 143) {
        reject(new CliError(`riffet-gate relay exited with ${code}`));
        return;
      }
      resolve();
    });
  });
}

function describeGate(status: LinkGateStatus): string[] {
  return columns([
    [out.dim('binary'), status.available ? out.ok(status.binaryPath ?? 'available') : out.warn('not installed')],
    [out.dim('static pub'), status.staticPub ?? out.dim('none')],
    [out.dim('listener'), status.runningMode && status.listenAddr
      ? `${out.ok(status.runningMode)} ${status.listenAddr}${status.fallbackAddr ? out.dim(` (fallback ${status.fallbackAddr})`) : ''}`
      : out.dim('stopped')],
    [out.dim('peers'), String(status.peers)],
  ], { gap: 3 });
}

function describe(links: LinkInfo[]): string[] {
  const state = (link: LinkInfo) => link.state === 'online' ? out.ok('online') : link.state === 'removed' ? out.warn('ended by the other server') : out.dim(link.state);
  const direction = (link: LinkInfo) => [link.outbound ? 'you operate it' : '', link.inbound ? 'it operates you' : ''].filter(Boolean).join(', ') || out.dim('neither direction allowed');
  const transportLabel = (link: LinkInfo) => link.transport === 'gate' && link.gate
    ? `gate ${link.gate.mode}${link.gate.endpoint ? ` ${link.gate.endpoint}` : ''}`
    : (link.address ? `${link.transport} ${link.address}` : link.transport);
  return columns(links.map(link => [
    out.bold(link.name),
    out.dim(link.alias),
    link.verificationCode,
    state(link),
    direction(link),
    out.dim(transportLabel(link)),
    out.dim(link.lastConnectedAt ? ago(link.lastConnectedAt) : ''),
  ]), { gap: 3 });
}
