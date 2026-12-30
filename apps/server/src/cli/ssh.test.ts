import http from 'node:http';
import net from 'node:net';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import type { RemoteShellSessionInfo, ServerInfo } from '../../../../packages/contracts/src/index.js';
import { DEFAULT_SHELL_PADDING_BUCKETS, padShellMessage, parseShellMessage } from '../links/shell-padding.js';
import type { Api } from './api.js';
import { buildProgram } from './main.js';
import {
  parseLocalForward,
  parseSocksForward,
  startLocalForward,
  startSocksForward,
} from './remote-forward.js';
import { parseEndpoint, resolveRemotePushPath } from './remote-transfer.js';
import {
  interactivePersistentShell,
  normalizeSshArgv,
  openInteractiveShell,
  resolveLinkedServer,
  selectAttachShell,
  type ShellIo,
} from './ssh.js';

function makeServer(overrides: Partial<ServerInfo> = {}): ServerInfo {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'Mac Studio',
    alias: 'mac',
    online: true,
    compatible: true,
    inbound: true,
    outbound: true,
    protocol: { version: 3, features: ['server-links-v1', 'remote-shell-mux-v1', 'link-loopback-v1'] },
    ...overrides,
  };
}

function makeFakeApi(base: string): Api {
  const request = async <T>(method: string, path: string, body?: unknown) => {
    const response = await fetch(base + path, {
      method,
      headers: {
        cookie: 'cw_session=test',
        'x-csrf-token': 'csrf',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return {
      status: response.status,
      body: (await response.json().catch(() => ({}))) as T & { error?: { code?: string; message?: string } },
    };
  };
  return {
    base,
    authHeaders: () => ({ cookie: 'cw_session=test', 'x-csrf-token': 'csrf' }),
    request,
    async call<T>(method: string, path: string, body?: unknown) {
      const res = await request<T>(method, path, body);
      if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`);
      return res.body as T;
    },
  } as unknown as Api;
}

function makeTestIo(overrides: Partial<ShellIo> = {}): {
  io: ShellIo;
  stdin: PassThrough;
  getStdout: () => string;
  getStderr: () => string;
} {
  const stdin = new PassThrough();
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30 });
  const stderr = new PassThrough();
  stdout.on('data', chunk => stdoutChunks.push(chunk.toString('utf8')));
  stderr.on('data', chunk => stderrChunks.push(chunk.toString('utf8')));
  return {
    stdin,
    io: {
      stdin: Object.assign(stdin, { isTTY: false }),
      stdout,
      stderr,
      reconnectBaseMs: 30,
      maxReconnectAttempts: 3,
      ...overrides,
    },
    getStdout: () => stdoutChunks.join(''),
    getStderr: () => stderrChunks.join(''),
  };
}

describe('normalizeSshArgv & CLI registration', () => {
  it('inserts -- before remote commands so flags pass through without requiring --', () => {
    expect(normalizeSshArgv(['node', 'riffet', 'ssh', 'mac', 'uname', '-a'])).toEqual([
      'node', 'riffet', 'ssh', 'mac', '--', 'uname', '-a',
    ]);
    expect(normalizeSshArgv(['node', 'riffet', 'ssh', 'mac', 'ls', '-la', '-h'])).toEqual([
      'node', 'riffet', 'ssh', 'mac', '--', 'ls', '-la', '-h',
    ]);
    expect(normalizeSshArgv(['node', 'riffet', 'ssh', '-L', '8080:3000', '-D', '1080', 'mac', 'uname', '-a'])).toEqual([
      'node', 'riffet', 'ssh', '-L', '8080:3000', '-D', '1080', 'mac', '--', 'uname', '-a',
    ]);
    expect(normalizeSshArgv(['node', 'riffet', 'ssh', 'mac', '--detach', 'npm', 'run', 'build'])).toEqual([
      'node', 'riffet', 'ssh', 'mac', '--detach', '--', 'npm', 'run', 'build',
    ]);
  });

  it('preserves ssh flags after target and leaves other subcommands untouched', () => {
    expect(normalizeSshArgv(['node', 'riffet', 'ssh', 'mac', '--shells', '--json'])).toEqual([
      'node', 'riffet', 'ssh', 'mac', '--shells', '--json',
    ]);
    expect(normalizeSshArgv(['node', 'riffet', 'ssh', 'mac', '--attach', 'sh_abc123'])).toEqual([
      'node', 'riffet', 'ssh', 'mac', '--attach', 'sh_abc123',
    ]);
    expect(normalizeSshArgv(['node', 'riffet', 'ssh', 'mac', '-L', '8080:3000', '-N'])).toEqual([
      'node', 'riffet', 'ssh', 'mac', '-L', '8080:3000', '-N',
    ]);
    expect(normalizeSshArgv(['node', 'riffet', 'serve', '--state-dir', '/tmp/s'])).toEqual([
      'node', 'riffet', 'serve', '--state-dir', '/tmp/s',
    ]);
  });

  it('does not insert -- before unknown or mistyped options after target', () => {
    expect(normalizeSshArgv(['node', 'riffet', 'ssh', 'mac', '--list-shells'])).toEqual([
      'node', 'riffet', 'ssh', 'mac', '--list-shells',
    ]);
    expect(normalizeSshArgv(['node', 'riffet', 'ssh', 'mac', '--attch'])).toEqual([
      'node', 'riffet', 'ssh', 'mac', '--attch',
    ]);
    expect(normalizeSshArgv(['node', 'riffet', 'ssh', 'mac', '-x'])).toEqual([
      'node', 'riffet', 'ssh', 'mac', '-x',
    ]);
  });

  it('registers ssh 2.0 options, cp, and sync on buildProgram()', () => {
    const program = buildProgram();
    const ssh = program.commands.find(cmd => cmd.name() === 'ssh');
    const cp = program.commands.find(cmd => cmd.name() === 'cp');
    const sync = program.commands.find(cmd => cmd.name() === 'sync');

    expect(ssh).toBeDefined();
    expect(cp).toBeDefined();
    expect(sync).toBeDefined();

    const sshFlags = ssh!.options.map(opt => opt.long);
    expect(sshFlags).toEqual(expect.arrayContaining([
      '--local-forward',
      '--dynamic-forward',
      '--no-command',
      '--attach',
      '--shells',
      '--ephemeral',
      '--detach',
      '--cwd',
      '--timeout',
      '--json',
    ]));

    expect(cp!.options.map(opt => opt.long)).toEqual(expect.arrayContaining(['--no-overwrite', '--json']));
    expect(sync!.options.map(opt => opt.long)).toEqual(expect.arrayContaining([
      '--delete',
      '--exclude',
      '--no-gitignore',
      '--dry-run',
      '--json',
    ]));
  });
});

describe('resolveLinkedServer & selectAttachShell', () => {
  const servers: ServerInfo[] = [
    makeServer({ id: '00000000-0000-4000-8000-000000000000', name: 'Self', alias: 'self', self: true }),
    makeServer({ id: 'aaaa1111-1111-4111-8111-111111111111', name: 'Mac Studio', alias: 'mac' }),
    makeServer({ id: 'aaaa2222-2222-4222-8222-222222222222', name: 'Linux Box', alias: 'dev' }),
  ];

  it('resolves by alias, exact id, unique prefix, and display name', () => {
    expect(resolveLinkedServer(servers, 'mac').id).toBe('aaaa1111-1111-4111-8111-111111111111');
    expect(resolveLinkedServer(servers, 'aaaa2222').alias).toBe('dev');
    expect(resolveLinkedServer(servers, 'Linux Box').alias).toBe('dev');
    expect(() => resolveLinkedServer(servers, 'aaaa')).toThrow(/Ambiguous server prefix/);
    expect(() => resolveLinkedServer(servers, 'unknown')).toThrow(/No linked server matching/);
  });

  it('selects latest running shell for --attach and supports exact/prefix id lookup', () => {
    const shells: RemoteShellSessionInfo[] = [
      { id: 'sh_111111', cwd: '/tmp', shell: '/bin/sh', cols: 80, rows: 24, status: 'running', attachedClients: 0, createdAt: '2026-12-30T01:00:00.000Z', lastActivityAt: '2026-12-30T01:05:00.000Z' },
      { id: 'sh_222222', cwd: '/tmp', shell: '/bin/sh', cols: 80, rows: 24, status: 'running', attachedClients: 0, createdAt: '2026-12-30T02:00:00.000Z', lastActivityAt: '2026-12-30T02:10:00.000Z' },
      { id: 'sh_333333', cwd: '/tmp', shell: '/bin/sh', cols: 80, rows: 24, status: 'exited', exitCode: 0, attachedClients: 0, createdAt: '2026-12-30T03:00:00.000Z', lastActivityAt: '2026-12-30T03:10:00.000Z' },
    ];
    expect(selectAttachShell(shells, true, 'mac').id).toBe('sh_222222');
    expect(selectAttachShell(shells, 'sh_111', 'mac').id).toBe('sh_111111');
    expect(() => selectAttachShell(shells, 'sh_', 'mac')).toThrow(/Ambiguous shell prefix/);
    expect(() => selectAttachShell([shells[2]!], true, 'mac')).toThrow(/No running persistent shells/);
  });
});

describe('parseEndpoint', () => {
  it('distinguishes remote alias:path from local paths and Windows drive letters', () => {
    expect(parseEndpoint('mac:/tmp/foo.txt')).toEqual({ server: 'mac', path: '/tmp/foo.txt' });
    expect(parseEndpoint('build-01:~/app/src')).toEqual({ server: 'build-01', path: '~/app/src' });
    expect(parseEndpoint('mac:')).toEqual({ server: 'mac', path: '~' });

    expect(parseEndpoint('/tmp/foo:bar')).toEqual({ path: '/tmp/foo:bar' });
    expect(parseEndpoint('./foo:bar')).toEqual({ path: './foo:bar' });
    expect(parseEndpoint('../dir/file')).toEqual({ path: '../dir/file' });
    expect(parseEndpoint('~/notes.md')).toEqual({ path: '~/notes.md' });
    expect(parseEndpoint('~')).toEqual({ path: '~' });
    expect(parseEndpoint('C:\\Users\\dev\\file.txt')).toEqual({ path: 'C:\\Users\\dev\\file.txt' });
    expect(parseEndpoint('C:/tmp/file.txt')).toEqual({ path: 'C:/tmp/file.txt' });
    expect(parseEndpoint('dir/sub:file')).toEqual({ path: 'dir/sub:file' });
  });

  it('expands ~ and trailing-slash push targets with local filename', () => {
    expect(resolveRemotePushPath('~', '/local/dir/report.txt')).toBe('~/report.txt');
    expect(resolveRemotePushPath('~/', '/local/dir/report.txt')).toBe('~/report.txt');
    expect(resolveRemotePushPath('/tmp/drop/', '/local/dir/report.txt')).toBe('/tmp/drop/report.txt');
    expect(resolveRemotePushPath('/tmp/custom.txt', '/local/dir/report.txt')).toBe('/tmp/custom.txt');
  });
});

describe('parseLocalForward & parseSocksForward', () => {
  it('parses 2-part, 3-part (bindHost or OpenSSH remoteHost), and 4-part -L specs', () => {
    expect(parseLocalForward('8080:3000')).toEqual({
      bindHost: '127.0.0.1', localPort: 8080, remoteHost: '127.0.0.1', remotePort: 3000,
    });
    expect(parseLocalForward('8080:127.0.0.1:3000')).toEqual({
      bindHost: '127.0.0.1', localPort: 8080, remoteHost: '127.0.0.1', remotePort: 3000,
    });
    expect(parseLocalForward('8080:localhost:3000')).toEqual({
      bindHost: '127.0.0.1', localPort: 8080, remoteHost: 'localhost', remotePort: 3000,
    });
    expect(parseLocalForward('0.0.0.0:8080:3000')).toEqual({
      bindHost: '0.0.0.0', localPort: 8080, remoteHost: '127.0.0.1', remotePort: 3000,
    });
    expect(parseLocalForward('[::1]:8080:3000')).toEqual({
      bindHost: '::1', localPort: 8080, remoteHost: '127.0.0.1', remotePort: 3000,
    });
    expect(parseLocalForward('127.0.0.1:8080:127.0.0.1:3000')).toEqual({
      bindHost: '127.0.0.1', localPort: 8080, remoteHost: '127.0.0.1', remotePort: 3000,
    });
  });

  it('rejects non-loopback remote hosts and invalid -L / -D specs', () => {
    expect(() => parseLocalForward('8080:10.0.0.5:3000')).toThrow(/loopback/);
    expect(() => parseLocalForward('8080:0')).toThrow(/between 1 and 65535/);
    expect(() => parseLocalForward('bad')).toThrow(/Invalid -L/);

    expect(parseSocksForward('1080')).toEqual({ bindHost: '127.0.0.1', localPort: 1080 });
    expect(parseSocksForward('0.0.0.0:1080')).toEqual({ bindHost: '0.0.0.0', localPort: 1080 });
    expect(parseSocksForward('[::1]:1080')).toEqual({ bindHost: '::1', localPort: 1080 });
    expect(() => parseSocksForward('1:2:3')).toThrow(/Invalid -D/);
  });
});

describe('port forwarding (-L) and SOCKS5 (-D) end-to-end', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  async function startLoopbackMockBridge(): Promise<{ base: string; echoPort: number }> {
    // 1. Target TCP echo server on 127.0.0.1:<echoPort>
    const echoServer = net.createServer(sock => {
      sock.on('data', chunk => sock.write(Buffer.concat([Buffer.from('echo:'), chunk])));
    });
    await new Promise<void>(resolve => echoServer.listen(0, '127.0.0.1', resolve));
    const echoPort = (echoServer.address() as net.AddressInfo).port;
    cleanups.push(() => new Promise<void>(resolve => echoServer.close(() => resolve())));

    // 2. Mock entry server serving GET /api/links/:serverId/loopback?port=<p>
    const httpServer = http.createServer();
    const wss = new WebSocketServer({ server: httpServer });
    wss.on('connection', (ws, req) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const port = Number(url.searchParams.get('port'));
      const tcp = net.createConnection({ host: '127.0.0.1', port });
      tcp.on('data', chunk => {
        if (ws.readyState === WebSocket.OPEN) ws.send(chunk, { binary: true });
      });
      ws.on('message', data => {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        if (!tcp.destroyed) tcp.write(buf);
      });
      tcp.once('close', () => { if (ws.readyState === WebSocket.OPEN) ws.close(1000); });
      tcp.once('error', () => { if (ws.readyState === WebSocket.OPEN) ws.close(1011); });
      ws.once('close', () => tcp.destroy());
    });
    await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve));
    const httpPort = (httpServer.address() as net.AddressInfo).port;
    cleanups.push(async () => {
      await new Promise<void>(resolve => wss.close(() => resolve()));
      await new Promise<void>(resolve => httpServer.close(() => resolve()));
    });

    return { base: `http://127.0.0.1:${httpPort}`, echoPort };
  }

  it('forwards raw TCP traffic through -L local port forward', async () => {
    const { base, echoPort } = await startLoopbackMockBridge();
    const handle = await startLocalForward(makeFakeApi(base), 'srv-1', {
      bindHost: '127.0.0.1',
      localPort: 0,
      remoteHost: '127.0.0.1',
      remotePort: echoPort,
    });
    cleanups.push(() => handle.close());

    const reply = await new Promise<string>((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port: handle.localPort });
      sock.once('error', reject);
      sock.once('connect', () => sock.write('ping-local-forward'));
      sock.once('data', chunk => {
        sock.destroy();
        resolve(chunk.toString('utf8'));
      });
    });
    expect(reply).toBe('echo:ping-local-forward');
  });

  it('routes loopback CONNECT targets over -D SOCKS5 and rejects non-loopback or unsupported commands', async () => {
    const { base, echoPort } = await startLoopbackMockBridge();
    const handle = await startSocksForward(makeFakeApi(base), 'srv-1', {
      bindHost: '127.0.0.1',
      localPort: 0,
    });
    cleanups.push(() => handle.close());

    const runSocks = async (requestFrame: Buffer, payload?: string): Promise<{ rep: number; data: string }> => {
      return new Promise((resolve, reject) => {
        const sock = net.createConnection({ host: '127.0.0.1', port: handle.localPort });
        let step = 0;
        let rx: Buffer<ArrayBufferLike> = Buffer.alloc(0);
        let rep = -1;
        sock.once('error', reject);
        sock.once('connect', () => sock.write(Buffer.from([0x05, 0x01, 0x00])));
        sock.on('data', chunk => {
          rx = Buffer.concat([rx, chunk]);
          if (step === 0 && rx.length >= 2) {
            expect(rx[0]).toBe(0x05);
            expect(rx[1]).toBe(0x00);
            rx = rx.subarray(2);
            step = 1;
            sock.write(requestFrame);
          }
          if (step === 1 && rx.length >= 10) {
            rep = rx[1]!;
            rx = rx.subarray(10);
            step = 2;
            if (rep !== 0x00 || !payload) {
              sock.destroy();
              resolve({ rep, data: '' });
              return;
            }
            sock.write(payload);
          }
          if (step === 2 && payload && rx.length >= payload.length + 5) {
            const out = rx.toString('utf8');
            sock.destroy();
            resolve({ rep, data: out });
          }
        });
      });
    };

    // IPv4 127.0.0.1:<echoPort>
    const ipv4Req = Buffer.from([0x05, 0x01, 0x00, 0x01, 127, 0, 0, 1, (echoPort >> 8) & 0xff, echoPort & 0xff]);
    expect(await runSocks(ipv4Req, 'via-socks-v4')).toEqual({ rep: 0x00, data: 'echo:via-socks-v4' });

    // Domain localhost:<echoPort>
    const host = Buffer.from('localhost', 'utf8');
    const domainReq = Buffer.concat([
      Buffer.from([0x05, 0x01, 0x00, 0x03, host.length]),
      host,
      Buffer.from([(echoPort >> 8) & 0xff, echoPort & 0xff]),
    ]);
    expect(await runSocks(domainReq, 'via-socks-domain')).toEqual({ rep: 0x00, data: 'echo:via-socks-domain' });

    // Non-loopback IPv4 rejected with 0x02 (not allowed by ruleset)
    const externalReq = Buffer.from([0x05, 0x01, 0x00, 0x01, 93, 184, 216, 34, 0, 80]);
    expect((await runSocks(externalReq)).rep).toBe(0x02);

    // Unsupported BIND command (0x02) rejected with 0x07
    const bindReq = Buffer.from([0x05, 0x02, 0x00, 0x01, 127, 0, 0, 1, 0, 80]);
    expect((await runSocks(bindReq)).rep).toBe(0x07);
  });

  it('returns non-zero SOCKS5 error reply when loopback upgrade is refused with HTTP 403 or 502/503', async () => {
    const httpServer = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const port = Number(url.searchParams.get('port'));
      const status = port === 4030 ? 403 : port === 5030 ? 503 : 502;
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: status === 403 ? 'LINK_NOT_ALLOWED' : 'LINK_LOOPBACK_FAILED' } }));
    });
    await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve));
    const httpPort = (httpServer.address() as net.AddressInfo).port;
    cleanups.push(() => new Promise<void>(resolve => httpServer.close(() => resolve())));

    const handle = await startSocksForward(makeFakeApi(`http://127.0.0.1:${httpPort}`), 'srv-1', {
      bindHost: '127.0.0.1',
      localPort: 0,
    });
    cleanups.push(() => handle.close());

    const connectPort = (port: number) => new Promise<number>((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port: handle.localPort });
      let step = 0;
      let rx: Buffer<ArrayBufferLike> = Buffer.alloc(0);
      sock.once('error', reject);
      sock.once('connect', () => sock.write(Buffer.from([0x05, 0x01, 0x00])));
      sock.on('data', chunk => {
        rx = Buffer.concat([rx, chunk]);
        if (step === 0 && rx.length >= 2) {
          rx = rx.subarray(2);
          step = 1;
          sock.write(Buffer.from([0x05, 0x01, 0x00, 0x01, 127, 0, 0, 1, (port >> 8) & 0xff, port & 0xff]));
        }
        if (step === 1 && rx.length >= 10) {
          const rep = rx[1]!;
          sock.destroy();
          resolve(rep);
        }
      });
    });

    expect(await connectPort(4030)).toBe(0x02); // HTTP 403 -> Not Allowed
    expect(await connectPort(5020)).toBe(0x05); // HTTP 502 -> Connection Refused
    expect(await connectPort(5030)).toBe(0x05); // HTTP 503 -> Connection Refused
  });

  it('does not throw uncaught error when local TCP client disconnects while loopback WebSocket is still CONNECTING', async () => {
    const stalledSockets = new Set<net.Socket>();
    const stallingServer = http.createServer();
    stallingServer.on('upgrade', (_req, socket) => {
      // Intentionally stall the HTTP upgrade so client WebSocket remains in CONNECTING state.
      stalledSockets.add(socket as net.Socket);
    });
    await new Promise<void>(resolve => stallingServer.listen(0, '127.0.0.1', resolve));
    const stallingPort = (stallingServer.address() as net.AddressInfo).port;
    cleanups.push(async () => {
      for (const s of stalledSockets) s.destroy();
      stalledSockets.clear();
      await new Promise<void>(resolve => stallingServer.close(() => resolve()));
    });

    const uncaught: Error[] = [];
    const onUncaught = (err: Error) => { uncaught.push(err); };
    process.on('uncaughtException', onUncaught);
    cleanups.push(async () => { process.off('uncaughtException', onUncaught); });

    // Test -L local forward early disconnect.
    const localHandle = await startLocalForward(makeFakeApi(`http://127.0.0.1:${stallingPort}`), 'srv-1', {
      bindHost: '127.0.0.1',
      localPort: 0,
      remoteHost: '127.0.0.1',
      remotePort: 9999,
    });
    cleanups.push(() => localHandle.close());

    await new Promise<void>((resolve, reject) => {
      const tcp = net.createConnection({ host: '127.0.0.1', port: localHandle.localPort });
      tcp.once('error', reject);
      tcp.once('connect', () => {
        setTimeout(() => { tcp.destroy(); resolve(); }, 25);
      });
    });

    // Test -D SOCKS5 early disconnect during WS CONNECTING.
    const socksHandle = await startSocksForward(makeFakeApi(`http://127.0.0.1:${stallingPort}`), 'srv-1', {
      bindHost: '127.0.0.1',
      localPort: 0,
    });
    cleanups.push(() => socksHandle.close());

    await new Promise<void>((resolve, reject) => {
      const tcp = net.createConnection({ host: '127.0.0.1', port: socksHandle.localPort });
      tcp.once('error', reject);
      tcp.once('connect', () => tcp.write(Buffer.from([0x05, 0x01, 0x00])));
      tcp.once('data', () => {
        tcp.write(Buffer.from([0x05, 0x01, 0x00, 0x01, 127, 0, 0, 1, 0x27, 0x0f]));
        setTimeout(() => { tcp.destroy(); resolve(); }, 25);
      });
    });

    await new Promise(resolve => setTimeout(resolve, 80));
    expect(uncaught).toEqual([]);
  });
});

describe('interactive persistent shell (padding, Ctrl-] detach, reconnect, legacy fallback)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  it('pads outgoing keystrokes and cleanly detaches on Ctrl-] (0x1d)', async () => {
    const receivedFrames: string[] = [];
    const server = http.createServer();
    const wss = new WebSocketServer({ server });
    let resolveServerClosed!: () => void;
    const serverClosed = new Promise<void>(resolve => { resolveServerClosed = resolve; });
    wss.on('connection', ws => {
      ws.send(padShellMessage({ type: 'output', data: 'welcome$' }));
      ws.on('message', raw => {
        receivedFrames.push(Buffer.from(raw as Buffer).toString('utf8'));
      });
      ws.once('close', () => resolveServerClosed());
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;
    cleanups.push(async () => {
      await new Promise<void>(resolve => wss.close(() => resolve()));
      await new Promise<void>(resolve => server.close(() => resolve()));
    });

    const { io, stdin, getStdout, getStderr } = makeTestIo();
    const runPromise = interactivePersistentShell(
      makeFakeApi(`http://127.0.0.1:${port}`),
      makeServer(),
      'sh_abcdef123456',
      'mac',
      io,
    );

    await new Promise(resolve => setTimeout(resolve, 60));
    stdin.write('a');
    await new Promise(resolve => setTimeout(resolve, 40));
    // Send "b" followed immediately by Ctrl-] (0x1d)
    stdin.write(Buffer.from([0x62, 0x1d]));

    const code = await runPromise;
    await serverClosed;
    expect(code).toBe(0);
    expect(getStdout()).toContain('welcome$');
    expect(getStderr()).toContain('Detached from shell sh_abcdef123456. Reattach with: riffet ssh mac --attach sh_abcdef123456');

    expect(receivedFrames.length).toBe(2);
    for (const raw of receivedFrames) {
      expect(DEFAULT_SHELL_PADDING_BUCKETS).toContain(Buffer.byteLength(raw, 'utf8'));
    }
    expect(parseShellMessage(receivedFrames[0]!)).toEqual({ type: 'input', data: 'a' });
    expect(parseShellMessage(receivedFrames[1]!)).toEqual({ type: 'input', data: 'b' });
  });

  it('transparently reconnects on unexpected WS drop and resumes until exit', async () => {
    let connections = 0;
    const server = http.createServer();
    const wss = new WebSocketServer({ server });
    wss.on('connection', ws => {
      connections += 1;
      if (connections === 1) {
        ws.send(padShellMessage({ type: 'output', data: 'first-part|' }));
        // Drop abruptly without exit frame.
        setTimeout(() => ws.terminate(), 30);
      } else {
        ws.send(padShellMessage({ type: 'output', data: 'resumed-part' }));
        setTimeout(() => {
          ws.send(padShellMessage({ type: 'exit', exitCode: 0 }));
          ws.close(1000);
        }, 30);
      }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;
    cleanups.push(async () => {
      await new Promise<void>(resolve => wss.close(() => resolve()));
      await new Promise<void>(resolve => server.close(() => resolve()));
    });

    const { io, getStdout, getStderr } = makeTestIo();
    const code = await interactivePersistentShell(
      makeFakeApi(`http://127.0.0.1:${port}`),
      makeServer(),
      'sh_reconn123456',
      'mac',
      io,
    );
    expect(code).toBe(0);
    expect(connections).toBe(2);
    expect(getStdout()).toBe('first-part|resumed-part');
    expect(getStderr()).toContain('reconnecting (1/3)');
    expect(getStderr()).toContain('Reconnected to shell sh_reconn123456');
  });

  it('seamlessly falls back to legacy /api/remote/shell when /api/remote/shells returns 404 or 501', async () => {
    let legacyConnected = false;
    const server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url?.endsWith('/remote/shells')) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Not found' } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const wss = new WebSocketServer({ server });
    wss.on('connection', (ws, req) => {
      if (req.url?.includes('/remote/shell?')) {
        legacyConnected = true;
        ws.send(JSON.stringify({ type: 'output', data: 'legacy-ok' }));
        ws.send(JSON.stringify({ type: 'exit', exitCode: 0 }));
        ws.close(1000);
      }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;
    cleanups.push(async () => {
      await new Promise<void>(resolve => wss.close(() => resolve()));
      await new Promise<void>(resolve => server.close(() => resolve()));
    });

    const { io, getStdout } = makeTestIo();
    const code = await openInteractiveShell(
      makeFakeApi(`http://127.0.0.1:${port}`),
      makeServer(),
      {},
      io,
    );
    expect(code).toBe(0);
    expect(legacyConnected).toBe(true);
    expect(getStdout()).toBe('legacy-ok');
  });

  it('restores TTY raw mode and removes SIGINT/SIGHUP/SIGTERM listeners on signal for persistent and legacy shells', async () => {
    const server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url?.endsWith('/remote/shells')) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Not found' } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const wss = new WebSocketServer({ server });
    wss.on('connection', ws => {
      ws.send(padShellMessage({ type: 'output', data: 'ready$' }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;
    cleanups.push(async () => {
      await new Promise<void>(resolve => wss.close(() => resolve()));
      await new Promise<void>(resolve => server.close(() => resolve()));
    });

    const beforeSigint = process.listenerCount('SIGINT');
    const beforeSighup = process.listenerCount('SIGHUP');
    const beforeSigterm = process.listenerCount('SIGTERM');

    // Persistent shell on SIGHUP
    const rawModes1: boolean[] = [];
    const stdin1 = Object.assign(new PassThrough(), {
      isTTY: true,
      isRaw: false,
      setRawMode(mode: boolean) { this.isRaw = mode; rawModes1.push(mode); },
    });
    const { io: io1 } = makeTestIo({ stdin: stdin1 });
    const persistentPromise = interactivePersistentShell(
      makeFakeApi(`http://127.0.0.1:${port}`),
      makeServer(),
      'sh_sigtest1234',
      'mac',
      io1,
    );
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(rawModes1).toEqual([true]);
    expect(process.listenerCount('SIGINT')).toBe(beforeSigint + 1);
    expect(process.listenerCount('SIGHUP')).toBe(beforeSighup + 1);
    expect(process.listenerCount('SIGTERM')).toBe(beforeSigterm + 1);
    process.emit('SIGHUP', 'SIGHUP');
    expect(await persistentPromise).toBe(0);
    expect(rawModes1).toEqual([true, false]);
    expect(process.listenerCount('SIGINT')).toBe(beforeSigint);
    expect(process.listenerCount('SIGHUP')).toBe(beforeSighup);
    expect(process.listenerCount('SIGTERM')).toBe(beforeSigterm);

    // Legacy shell on SIGINT
    const rawModes2: boolean[] = [];
    const stdin2 = Object.assign(new PassThrough(), {
      isTTY: true,
      isRaw: false,
      setRawMode(mode: boolean) { this.isRaw = mode; rawModes2.push(mode); },
    });
    const { io: io2 } = makeTestIo({ stdin: stdin2 });
    const legacyPromise = openInteractiveShell(
      makeFakeApi(`http://127.0.0.1:${port}`),
      makeServer(),
      { ephemeral: true },
      io2,
    );
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(rawModes2).toEqual([true]);
    expect(process.listenerCount('SIGINT')).toBe(beforeSigint + 1);
    expect(process.listenerCount('SIGHUP')).toBe(beforeSighup + 1);
    expect(process.listenerCount('SIGTERM')).toBe(beforeSigterm + 1);
    process.emit('SIGINT', 'SIGINT');
    expect(await legacyPromise).toBe(130);
    expect(rawModes2).toEqual([true, false]);
    expect(process.listenerCount('SIGINT')).toBe(beforeSigint);
    expect(process.listenerCount('SIGHUP')).toBe(beforeSighup);
    expect(process.listenerCount('SIGTERM')).toBe(beforeSigterm);
  });
});
