import WebSocket from 'ws';
import {
  LINK_BUDGET,
  type RemoteExecResult,
  type RemoteJobStartResult,
  type RemoteShellListResult,
  type RemoteShellSessionInfo,
  type ServerInfo,
} from '../../../../packages/contracts/src/index.js';
import { padShellMessage, parseShellMessage } from '../links/shell-padding.js';
import { Api } from './api.js';
import { accessToken, requireActive, stateDir } from './context.js';
import {
  parseLocalForward,
  parseSocksForward,
  startLocalForward,
  startSocksForward,
  type ForwardHandle,
} from './remote-forward.js';
import { CliError, UsageError, ago, columns, note, out, printJson, printLines } from './ui.js';

interface Common {
  stateDir: string;
  json?: boolean;
}

export interface SshRunOptions extends Common {
  target: string;
  command: string[];
  cwd?: string;
  timeout?: string;
  localForward?: string[];
  dynamicForward?: string[];
  noCommand?: boolean;
  attach?: boolean | string;
  shells?: boolean;
  ephemeral?: boolean;
  detach?: boolean;
}

export interface ShellIo {
  stdin: NodeJS.ReadableStream & { isTTY?: boolean; isRaw?: boolean; setRawMode?(mode: boolean): void };
  stdout: NodeJS.WritableStream & { columns?: number; rows?: number };
  stderr: NodeJS.WritableStream;
  reconnectBaseMs?: number;
  maxReconnectAttempts?: number;
}

const DEFAULT_RECONNECT_BASE_MS = 500;
const DEFAULT_MAX_RECONNECT_ATTEMPTS = 5;
const CTRL_RIGHT_BRACKET = 0x1d;
const CTRL_C = 0x03;

const SSH_VALUE_OPTIONS = new Set([
  '--state-dir',
  '--cwd',
  '--timeout',
  '-L',
  '--local-forward',
  '-D',
  '--dynamic-forward',
]);

const SSH_BOOL_OPTIONS = new Set([
  '-N',
  '--no-command',
  '--shells',
  '--ephemeral',
  '--detach',
  '--json',
  '--no-color',
  '-h',
  '--help',
]);

/**
 * Inserts `--` before the remote command in `riffet ssh ...` invocations so commands with flags
 * like `riffet ssh mac uname -a` or `riffet ssh mac ls -la -h` pass through without requiring `--`,
 * while still allowing `riffet ssh mac --shells` / `--attach` and preserving global `--state-dir`
 * after every other subcommand (`riffet serve --state-dir ...`).
 */
export function normalizeSshArgv(argv: readonly string[], from: 'node' | 'user' = 'node'): string[] {
  const start = from === 'node' ? 2 : 0;
  let i = start;

  // Skip leading global options before the subcommand name.
  while (i < argv.length) {
    const token = argv[i]!;
    if (token === '--state-dir') { i += 2; continue; }
    if (token.startsWith('--state-dir=') || token === '--no-color') { i += 1; continue; }
    break;
  }

  if (argv[i] !== 'ssh') return [...argv];
  i += 1;

  let seenTarget = false;
  while (i < argv.length) {
    const token = argv[i]!;
    if (token === '--') return [...argv];

    if (SSH_VALUE_OPTIONS.has(token)) {
      i += 2;
      continue;
    }
    if (
      token.startsWith('--state-dir=')
      || token.startsWith('--cwd=')
      || token.startsWith('--timeout=')
      || token.startsWith('--local-forward=')
      || token.startsWith('--dynamic-forward=')
      || (token.startsWith('-L') && token.length > 2)
      || (token.startsWith('-D') && token.length > 2)
    ) {
      i += 1;
      continue;
    }
    if (token === '--attach') {
      const next = argv[i + 1];
      i += next && !next.startsWith('-') ? 2 : 1;
      continue;
    }
    if (token.startsWith('--attach=')) {
      i += 1;
      continue;
    }
    if (SSH_BOOL_OPTIONS.has(token)) {
      i += 1;
      continue;
    }

    if (!seenTarget) {
      if (token.startsWith('-')) return [...argv];
      seenTarget = true;
      i += 1;
      continue;
    }

    // Do not turn an unknown/mistyped option after `<target>` (e.g. `--list-shells`) into a remote command.
    if (token.startsWith('-')) return [...argv];

    // First remote command token reached after `<target>` and any ssh flags: pass everything after verbatim.
    return [...argv.slice(0, i), '--', ...argv.slice(i)];
  }

  return [...argv];
}

async function api(dir: string): Promise<Api> {
  const resolved = stateDir(dir);
  return Api.login(await requireActive(resolved), accessToken(resolved));
}

function formatPlatform(platform?: { os: string; arch: string }): string {
  if (!platform) return '';
  const os = platform.os === 'darwin' ? 'macOS' : platform.os === 'linux' ? 'Linux' : platform.os === 'win32' ? 'Windows' : platform.os;
  return platform.arch ? `${os}/${platform.arch}` : os;
}

/**
 * Resolves a human target string (`alias`, `serverId` or unique prefix, or exact display name)
 * to one linked server, failing with actionable candidates on ambiguity.
 */
export function resolveLinkedServer(servers: readonly ServerInfo[], target: string): ServerInfo {
  const peers = servers.filter(item => !item.self);
  const needle = target.trim();
  const lower = needle.toLowerCase();
  const byAlias = peers.find(item => item.alias?.toLowerCase() === lower);
  if (byAlias) return byAlias;
  const byId = peers.find(item => item.id.toLowerCase() === lower);
  if (byId) return byId;
  const byPrefix = peers.filter(item => item.id.toLowerCase().startsWith(lower));
  if (byPrefix.length === 1) return byPrefix[0]!;
  if (byPrefix.length > 1) {
    throw new CliError(`Ambiguous server prefix "${target}"`, byPrefix.map(item => `${item.alias ?? item.id.slice(0, 8)} (${item.name})`));
  }
  const byName = peers.filter(item => item.name.toLowerCase() === lower);
  if (byName.length === 1) return byName[0]!;
  if (byName.length > 1) {
    throw new CliError(`Multiple linked servers are named "${target}"; use its alias instead`, byName.map(item => `riffet ssh ${item.alias ?? item.id}`));
  }
  const hints = peers.length
    ? ['Available servers:', ...peers.map(item => `  ${item.alias ?? item.id.slice(0, 8)}  ${item.name}`)]
    : ['riffet link list'];
  throw new CliError(`No linked server matching "${target}"`, hints);
}

/** Selects one persistent remote shell for `--attach [id]`. */
export function selectAttachShell(
  shells: readonly RemoteShellSessionInfo[],
  requested: boolean | string,
  targetLabel: string,
): RemoteShellSessionInfo {
  const running = shells.filter(item => item.status === 'running');
  if (typeof requested !== 'string' || !requested.trim()) {
    if (!running.length) {
      throw new CliError(`No running persistent shells on ${targetLabel}`, [`riffet ssh ${targetLabel}`]);
    }
    return [...running].sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt))[0]!;
  }
  const needle = requested.trim();
  const exact = shells.find(item => item.id === needle);
  if (exact) return exact;
  const matches = shells.filter(item => item.id.startsWith(needle));
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    throw new CliError(
      `Ambiguous shell prefix "${needle}" on ${targetLabel}`,
      matches.map(item => `riffet ssh ${targetLabel} --attach ${item.id}`),
    );
  }
  throw new CliError(`No persistent shell matching "${needle}" on ${targetLabel}`, [`riffet ssh ${targetLabel} --shells`]);
}

function parseTimeoutMs(raw: string | undefined, maxMs: number, defaultMs: number): number {
  if (raw === undefined) return defaultMs;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new UsageError('--timeout must be a positive number of seconds');
  }
  return Math.min(maxMs, Math.max(1_000, Math.round(parsed * 1_000)));
}

function peerSupportsPersistentShell(server: ServerInfo): boolean {
  return server.protocol?.features?.includes('remote-shell-mux-v1') === true;
}

export async function sshList(options: Common): Promise<void> {
  const client = await api(options.stateDir);
  const { servers } = await client.call<{ servers: ServerInfo[] }>('GET', '/api/servers');
  const peers = servers.filter(item => !item.self);
  if (options.json) { printJson(peers); return; }
  if (!peers.length) { note('No linked servers. Link one with `riffet link ssh <host>` or `riffet link invite`'); return; }
  printLines(columns(peers.map(server => [
    out.bold(server.alias ?? server.id.slice(0, 8)),
    server.name,
    server.online ? out.ok('online') : out.dim('offline'),
    server.outbound ? out.ok('allowed') : out.warn('not allowed'),
    out.dim(formatPlatform(server.platform)),
    out.dim(server.note ?? ''),
  ]), { gap: 3 }));
}

async function listRemoteShells(client: Api, server: ServerInfo, json?: boolean): Promise<number> {
  const reply = await client.request<RemoteShellListResult>('GET', `/api/servers/${encodeURIComponent(server.id)}/remote/shells`);
  if (reply.status === 404 || reply.status === 501) {
    throw new CliError(`${server.name} does not support persistent remote shells (remote-shell-mux-v1)`);
  }
  if (reply.status < 200 || reply.status >= 300) {
    throw new CliError(reply.body.error?.message ?? `The server answered HTTP ${reply.status}`);
  }
  const shells = reply.body.shells ?? [];
  if (json) { printJson(shells); return 0; }
  const targetLabel = server.alias ?? server.id.slice(0, 8);
  if (!shells.length) {
    note(`No persistent shells on ${server.name}. Start one with \`riffet ssh ${targetLabel}\``);
    return 0;
  }
  printLines(columns(shells.map(shell => [
    out.bold(shell.id),
    shell.status === 'running' ? out.ok('running') : out.dim(`exited(${shell.exitCode ?? '?'})`),
    out.dim(`${shell.attachedClients} attached`),
    out.dim(`${shell.cols}x${shell.rows}`),
    shell.cwd,
    out.dim(ago(shell.lastActivityAt)),
    out.dim(shell.label ?? ''),
  ]), { gap: 2 }));
  return 0;
}

export async function sshRun(options: SshRunOptions): Promise<number> {
  const localSpecs = (options.localForward ?? []).map(parseLocalForward);
  const socksSpecs = (options.dynamicForward ?? []).map(parseSocksForward);
  const command = options.command.join(' ').trim();

  if (options.noCommand && command) {
    throw new UsageError('Cannot combine -N/--no-command with a remote command');
  }
  if (options.noCommand && !localSpecs.length && !socksSpecs.length) {
    throw new UsageError('-N/--no-command requires at least one -L or -D port forward');
  }
  if (options.detach && !command) {
    throw new UsageError('--detach requires a remote command to run in the background');
  }

  const client = await api(options.stateDir);
  const { servers } = await client.call<{ servers: ServerInfo[] }>('GET', '/api/servers');
  const server = resolveLinkedServer(servers, options.target);
  if (!server.online) throw new CliError(`${server.name} (${server.alias ?? server.id}) is offline`, ['riffet link list']);
  if (!server.outbound) {
    throw new CliError(`${server.name} does not allow this server to operate it`, [
      `Enable inbound permission on ${server.name} in Settings -> Links`,
    ]);
  }

  if (options.shells) {
    return listRemoteShells(client, server, options.json);
  }

  const forwards: ForwardHandle[] = [];
  const closeForwards = async () => {
    const active = forwards.splice(0, forwards.length);
    await Promise.allSettled(active.map(handle => handle.close()));
  };

  try {
    for (const spec of localSpecs) {
      const handle = await startLocalForward(client, server.id, spec);
      forwards.push(handle);
      if (!options.json) note(`Forwarding ${handle.label}`);
    }
    for (const spec of socksSpecs) {
      const handle = await startSocksForward(client, server.id, spec);
      forwards.push(handle);
      if (!options.json) note(`Forwarding ${handle.label}`);
    }

    if (options.noCommand) {
      if (!options.json) note(`Connected to ${server.name}; press Ctrl+C to stop forwarding`);
      await waitForInterrupt();
      return 0;
    }

    if (command) {
      if (options.detach) {
        const timeoutMs = parseTimeoutMs(options.timeout, LINK_BUDGET.execTimeoutMaxMs, LINK_BUDGET.execJobTimeoutDefaultMs);
        const job = await client.call<RemoteJobStartResult>(
          'POST',
          `/api/servers/${encodeURIComponent(server.id)}/remote/jobs`,
          { command, ...(options.cwd ? { cwd: options.cwd } : {}), timeoutMs, waitMs: 0 },
          30_000,
        );
        if (options.json) { printJson(job); return 0; }
        process.stdout.write(`${job.jobId}\n`);
        note(`Started detached remote job ${job.jobId} on ${server.alias ?? server.name}`);
        return 0;
      }

      const timeoutMs = parseTimeoutMs(options.timeout, LINK_BUDGET.execLegacyTimeoutMaxMs, LINK_BUDGET.execTimeoutDefaultMs);
      const result = await client.call<RemoteExecResult>(
        'POST',
        `/api/servers/${encodeURIComponent(server.id)}/remote/exec`,
        { command, ...(options.cwd ? { cwd: options.cwd } : {}), timeoutMs },
        timeoutMs + 10_000,
      );
      if (options.json) { printJson(result); return result.exitCode ?? (result.timedOut ? 124 : 1); }
      if (result.stdout) process.stdout.write(result.stdout);
      if (result.stderr) process.stderr.write(result.stderr);
      if (result.truncated) process.stderr.write(`\n${out.warn('[riffet ssh] Output truncated at limit')}\n`);
      if (result.timedOut) process.stderr.write(`\n${out.warn('[riffet ssh] Command timed out')}\n`);
      return result.exitCode ?? (result.timedOut ? 124 : 1);
    }

    return await openInteractiveShell(client, server, {
      cwd: options.cwd,
      attach: options.attach,
      ephemeral: options.ephemeral,
      targetLabel: server.alias ?? options.target,
    });
  } finally {
    await closeForwards();
  }
}

function waitForInterrupt(): Promise<void> {
  return new Promise<void>(resolveWait => {
    const done = () => {
      process.off('SIGINT', done);
      process.off('SIGTERM', done);
      resolveWait();
    };
    process.once('SIGINT', done);
    process.once('SIGTERM', done);
  });
}

function defaultShellIo(): ShellIo {
  return {
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
  };
}

function rawToBuffer(raw: WebSocket.RawData): Buffer {
  if (Buffer.isBuffer(raw)) return raw;
  if (Array.isArray(raw)) return Buffer.concat(raw);
  return Buffer.from(raw);
}

/**
 * Opens an interactive remote shell, preferring persistent `riffet-mux` sessions
 * (`/api/servers/:id/remote/shells`) with transparent fallback to legacy `/api/remote/shell`.
 */
export async function openInteractiveShell(
  client: Api,
  server: ServerInfo,
  options: { cwd?: string; attach?: boolean | string; ephemeral?: boolean; targetLabel?: string },
  io: ShellIo = defaultShellIo(),
): Promise<number> {
  const targetLabel = options.targetLabel ?? server.alias ?? server.id.slice(0, 8);
  const cols = io.stdout.columns || 120;
  const rows = io.stdout.rows || 36;

  if (options.attach !== undefined && options.ephemeral) {
    throw new UsageError('Cannot combine --attach with --ephemeral');
  }

  const wantsPersistent = !options.ephemeral && (options.attach !== undefined || peerSupportsPersistentShell(server));
  if (wantsPersistent) {
    const serverPrefix = `/api/servers/${encodeURIComponent(server.id)}`;
    let shellId: string | undefined;

    if (options.attach !== undefined) {
      const listReply = await client.request<RemoteShellListResult>('GET', `${serverPrefix}/remote/shells`);
      if (listReply.status === 404 || listReply.status === 501) {
        throw new CliError(`${server.name} does not support persistent remote shells (remote-shell-mux-v1)`);
      }
      if (listReply.status < 200 || listReply.status >= 300) {
        throw new CliError(listReply.body.error?.message ?? `The server answered HTTP ${listReply.status}`);
      }
      const selected = selectAttachShell(listReply.body.shells ?? [], options.attach, targetLabel);
      shellId = selected.id;
    } else {
      const created = await client.request<RemoteShellSessionInfo>('POST', `${serverPrefix}/remote/shells`, {
        ...(options.cwd ? { cwd: options.cwd } : {}),
        cols,
        rows,
      });
      if (created.status === 404 || created.status === 501) {
        // Seamless fallback when peer predates remote-shell-mux-v1 or runs without riffet-mux (e.g. Windows).
        return interactiveLegacyShell(client, server, options.cwd, io);
      }
      if (created.status < 200 || created.status >= 300 || !created.body.id) {
        throw new CliError(created.body.error?.message ?? `Could not create persistent shell (HTTP ${created.status})`);
      }
      shellId = created.body.id;
    }

    return interactivePersistentShell(client, server, shellId, targetLabel, io);
  }

  return interactiveLegacyShell(client, server, options.cwd, io);
}

/**
 * Interactive persistent shell over `/api/servers/:id/remote/shells/:shellId/ws` with:
 * - Zero-latency bucketed frame padding (`padShellMessage`)
 * - `Ctrl-]` (`0x1d`) clean local detach
 * - Transparent exponential-backoff reconnect on unexpected socket drops
 */
export async function interactivePersistentShell(
  client: Api,
  server: ServerInfo,
  shellId: string,
  targetLabel: string,
  io: ShellIo = defaultShellIo(),
): Promise<number> {
  const baseMs = io.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
  const maxAttempts = io.maxReconnectAttempts ?? DEFAULT_MAX_RECONNECT_ATTEMPTS;
  const tty = Boolean(io.stdin.isTTY);

  const buildUrl = () => {
    const url = new URL(`/api/servers/${encodeURIComponent(server.id)}/remote/shells/${encodeURIComponent(shellId)}/ws`, client.base);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('cols', String(io.stdout.columns || 120));
    url.searchParams.set('rows', String(io.stdout.rows || 36));
    return url;
  };

  return new Promise<number>((resolveCode, reject) => {
    let settled = false;
    let socket: WebSocket | undefined;
    let reconnectTimer: NodeJS.Timeout | undefined;
    let attempt = 0;
    let everOpened = false;
    let exitReceived = false;
    let exitCode = 1;
    let detachedByUser = false;
    let stdinBound = false;
    let rawModeEnabled = false;

    const restore = () => {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
      if (stdinBound) {
        stdinBound = false;
        if (tty && (rawModeEnabled || io.stdin.isRaw)) {
          rawModeEnabled = false;
          try { io.stdin.setRawMode?.(false); } catch { /* Ignore. */ }
        }
        io.stdin.pause();
        io.stdin.off('data', onStdin);
        io.stdout.off('resize', onResize);
      }
      process.off('SIGINT', onSignal);
      process.off('SIGHUP', onSignal);
      process.off('SIGTERM', onSignal);
    };

    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      restore();
      resolveCode(code);
    };

    const sendJson = (payload: Record<string, unknown>) => {
      if (socket && socket.readyState === WebSocket.OPEN) {
        socket.send(padShellMessage(payload));
      }
    };

    const triggerDetach = () => {
      if (detachedByUser || settled) return;
      detachedByUser = true;
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
      const active = socket;
      socket = undefined;
      if (active && (active.readyState === WebSocket.OPEN || active.readyState === WebSocket.CONNECTING)) {
        try { active.close(1000, 'Detached'); } catch { /* ignore */ }
      }
      restore();
      io.stderr.write(`\n[riffet ssh] Detached from shell ${shellId}. Reattach with: riffet ssh ${targetLabel} --attach ${shellId}\n`);
      finish(0);
    };

    const onSignal = () => triggerDetach();

    const onStdin = (chunk: Buffer) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const detachAt = buf.indexOf(CTRL_RIGHT_BRACKET);
      if (detachAt >= 0) {
        if (detachAt > 0) sendJson({ type: 'input', data: buf.subarray(0, detachAt).toString('utf8') });
        triggerDetach();
        return;
      }
      // Allow Ctrl-C to abort while waiting between reconnect attempts.
      if (reconnectTimer && buf.includes(CTRL_C)) {
        triggerDetach();
        return;
      }
      if (buf.length > 0) {
        sendJson({ type: 'input', data: buf.toString('utf8') });
      }
    };

    const onResize = () => {
      sendJson({ type: 'resize', cols: io.stdout.columns || 120, rows: io.stdout.rows || 36 });
    };

    const bindStdin = () => {
      if (stdinBound) return;
      stdinBound = true;
      if (tty) {
        try {
          io.stdin.setRawMode?.(true);
          rawModeEnabled = true;
        } catch { /* Ignore. */ }
      }
      io.stdin.resume();
      io.stdin.on('data', onStdin);
      io.stdout.on('resize', onResize);
    };

    process.once('SIGINT', onSignal);
    process.once('SIGHUP', onSignal);
    process.once('SIGTERM', onSignal);

    const scheduleReconnect = () => {
      if (settled || detachedByUser || exitReceived) return;
      if (attempt >= maxAttempts) {
        io.stderr.write(`\r\n[riffet ssh] Reconnect failed. Shell ${shellId} may still be running; reattach with: riffet ssh ${targetLabel} --attach ${shellId}\r\n`);
        finish(1);
        return;
      }
      const delayMs = baseMs * (2 ** attempt);
      attempt += 1;
      io.stderr.write(`\r\n[riffet ssh] Connection lost; reconnecting (${attempt}/${maxAttempts})...\r\n`);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined;
        connect(true);
      }, delayMs);
    };

    const connect = (isReconnect: boolean) => {
      if (settled || detachedByUser) return;
      const ws = new WebSocket(buildUrl(), { headers: { ...client.authHeaders(), origin: client.base } });
      ws.on('error', () => undefined);
      socket = ws;
      let openedThisAttempt = false;

      ws.once('open', () => {
        if (settled || detachedByUser || socket !== ws) {
          try { ws.close(1000); } catch { /* ignore */ }
          return;
        }
        openedThisAttempt = true;
        const wasReconnect = isReconnect && everOpened;
        everOpened = true;
        attempt = 0;
        bindStdin();
        if (wasReconnect) {
          io.stderr.write(`\r\n[riffet ssh] Reconnected to shell ${shellId}.\r\n`);
          onResize();
        }
      });

      ws.on('message', raw => {
        if (settled || detachedByUser) return;
        const msg = parseShellMessage(rawToBuffer(raw));
        if (!msg) return;
        if (msg.type === 'output' && typeof msg.data === 'string') {
          io.stdout.write(msg.data);
        } else if (msg.type === 'error' && typeof msg.message === 'string') {
          io.stderr.write(`${msg.message}\n`);
        } else if (msg.type === 'exit' && typeof msg.exitCode === 'number') {
          exitReceived = true;
          exitCode = msg.exitCode;
        }
      });

      ws.once('close', code => {
        if (settled || detachedByUser || socket !== ws) return;
        socket = undefined;
        if (exitReceived) {
          finish(exitCode);
          return;
        }
        // Terminal rejections (not found / link revoked / clean close without exit): stop reconnecting.
        if (code === 1008 || code === 4003) {
          finish(1);
          return;
        }
        if (everOpened) {
          scheduleReconnect();
          return;
        }
        if (!openedThisAttempt && isReconnect) {
          scheduleReconnect();
          return;
        }
        finish(exitCode);
      });

      ws.once('error', error => {
        if (settled || detachedByUser || socket !== ws) return;
        if (!everOpened) {
          settled = true;
          restore();
          reject(new CliError(`Could not open shell on ${server.name}: ${error.message}`));
        }
        // When `everOpened` is true, the subsequent `close` event triggers `scheduleReconnect()`.
      });
    };

    connect(false);
  });
}

async function interactiveLegacyShell(
  client: Api,
  server: ServerInfo,
  cwd: string | undefined,
  io: ShellIo = defaultShellIo(),
): Promise<number> {
  const url = new URL(`/api/servers/${encodeURIComponent(server.id)}/remote/shell`, client.base);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  if (cwd) url.searchParams.set('cwd', cwd);
  const cols = io.stdout.columns || 120;
  const rows = io.stdout.rows || 36;
  url.searchParams.set('cols', String(cols));
  url.searchParams.set('rows', String(rows));

  const socket = new WebSocket(url, { headers: { ...client.authHeaders(), origin: client.base } });
  socket.on('error', () => undefined);
  const tty = Boolean(io.stdin.isTTY);
  // Only an explicit exit frame can report a successful login shell.
  let exitCode = 1;

  return new Promise<number>((resolveCode, reject) => {
    let settled = false;
    let rawModeEnabled = false;
    const restore = () => {
      if (tty && (rawModeEnabled || io.stdin.isRaw)) {
        rawModeEnabled = false;
        try { io.stdin.setRawMode?.(false); } catch { /* Ignore. */ }
      }
      io.stdin.pause();
      io.stdin.off('data', onStdin);
      io.stdout.off('resize', onResize);
      process.off('SIGINT', onSignal);
      process.off('SIGHUP', onSignal);
      process.off('SIGTERM', onSignal);
    };
    const done = (code: number) => {
      if (settled) return;
      settled = true;
      restore();
      resolveCode(code);
    };
    const onSignal = (signal: NodeJS.Signals) => {
      if (settled) return;
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
        try { socket.close(1000); } catch { /* ignore */ }
      }
      done(signal === 'SIGINT' ? 130 : signal === 'SIGHUP' ? 129 : 143);
    };
    const onStdin = (chunk: Buffer) => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(padShellMessage({ type: 'input', data: chunk.toString('utf8') }));
      }
    };
    const onResize = () => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(padShellMessage({ type: 'resize', cols: io.stdout.columns || 120, rows: io.stdout.rows || 36 }));
      }
    };

    process.once('SIGINT', onSignal);
    process.once('SIGHUP', onSignal);
    process.once('SIGTERM', onSignal);

    socket.once('open', () => {
      if (settled) {
        try { socket.close(1000); } catch { /* ignore */ }
        return;
      }
      if (tty) {
        try {
          io.stdin.setRawMode?.(true);
          rawModeEnabled = true;
        } catch { /* Ignore. */ }
      }
      io.stdin.resume();
      io.stdin.on('data', onStdin);
      io.stdout.on('resize', onResize);
    });

    socket.on('message', raw => {
      const msg = parseShellMessage(rawToBuffer(raw));
      if (!msg) return;
      if (msg.type === 'output' && typeof msg.data === 'string') io.stdout.write(msg.data);
      else if (msg.type === 'error' && typeof msg.message === 'string') io.stderr.write(`${msg.message}\n`);
      else if (msg.type === 'exit' && typeof msg.exitCode === 'number') exitCode = msg.exitCode;
    });

    socket.once('close', () => done(exitCode));
    socket.once('error', error => {
      if (settled) return;
      settled = true;
      restore();
      reject(new CliError(`Could not open shell on ${server.name}: ${error.message}`));
    });
  });
}
