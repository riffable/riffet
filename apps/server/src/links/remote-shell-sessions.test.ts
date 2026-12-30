import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { AppError } from '../errors.js';
import { registerRemoteSshRoutes } from '../routes/remote-ssh.js';
import { muxExecutable } from '../terminal/mux-bin.js';
import { RemoteShellSessionManager, type RemoteShellOwner } from './remote-shell-sessions.js';
import { DEFAULT_SHELL_PADDING_BUCKETS, padShellMessage, parseShellMessage } from './shell-padding.js';

const MUX_BIN = process.platform === 'win32' ? undefined : muxExecutable();

function createTempStateDir(): string {
  return mkdtempSync(join(tmpdir(), 'rif-rsh-'));
}

async function waitForOutput(
  getText: () => string,
  needle: string,
  timeoutMs = 8_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const text = getText();
    if (text.includes(needle)) return text;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out waiting for "${needle}" in output:\n${getText().slice(-600)}`);
}

async function openWsPair(
  onServerSocket: (serverWs: WebSocket) => void | Promise<void>,
  onClientMessage?: (raw: WebSocket.RawData) => void,
): Promise<{ client: WebSocket; close: () => Promise<void> }> {
  const server = http.createServer();
  const wss = new WebSocketServer({ server });
  wss.on('connection', ws => { void onServerSocket(ws); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const client = new WebSocket(`ws://127.0.0.1:${port}/`);
  if (onClientMessage) client.on('message', onClientMessage);
  await new Promise<void>((resolve, reject) => {
    client.once('open', () => resolve());
    client.once('error', reject);
  });
  return {
    client,
    close: async () => {
      if (client.readyState === WebSocket.OPEN || client.readyState === WebSocket.CONNECTING) {
        client.close();
      }
      await new Promise<void>(resolve => wss.close(() => resolve()));
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

describe('shell-padding', () => {
  it('pads small interactive keystrokes to exact bucket byte lengths', () => {
    for (const data of ['a', 'ls -la\n', 'x'.repeat(80), '你好世界'.repeat(10), 'y'.repeat(400)]) {
      const padded = padShellMessage({ type: 'input', data });
      const byteLen = Buffer.byteLength(padded, 'utf8');
      expect(DEFAULT_SHELL_PADDING_BUCKETS).toContain(byteLen);
      const parsed = JSON.parse(padded) as Record<string, unknown>;
      expect(parsed.type).toBe('input');
      expect(parsed.data).toBe(data);
      if (typeof parsed._pad === 'string') {
        expect(parsed._pad).toMatch(/^[A-Za-z0-9_-]*$/);
      }
      const cleaned = parseShellMessage(padded);
      expect(cleaned).toEqual({ type: 'input', data });
      expect(cleaned?._pad).toBeUndefined();
    }
  });

  it('produces randomized padding values across calls and leaves oversized frames unpadded', () => {
    const a = JSON.parse(padShellMessage({ type: 'input', data: 'k' })) as { _pad?: string };
    const b = JSON.parse(padShellMessage({ type: 'input', data: 'k' })) as { _pad?: string };
    expect(a._pad).toBeDefined();
    expect(b._pad).toBeDefined();
    expect(a._pad).not.toBe(b._pad);

    const large = { type: 'output', data: 'z'.repeat(2048) };
    const encoded = padShellMessage(large);
    expect((JSON.parse(encoded) as Record<string, unknown>)._pad).toBeUndefined();
    expect(parseShellMessage(Buffer.from(encoded, 'utf8'))).toEqual(large);
  });

  it('returns undefined for malformed or non-object payloads', () => {
    expect(parseShellMessage('not-json')).toBeUndefined();
    expect(parseShellMessage('[1,2,3]')).toBeUndefined();
    expect(parseShellMessage('"hello"')).toBeUndefined();
    expect(parseShellMessage('null')).toBeUndefined();
  });
});

describe('RemoteShellSessionManager', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  it('returns REMOTE_PTY_UNAVAILABLE (501) when riffet-mux binary is absent', async () => {
    const dir = createTempStateDir();
    const manager = new RemoteShellSessionManager({ stateDir: dir, muxBin: undefined });
    cleanups.push(async () => { await manager.close(); rmSync(dir, { recursive: true, force: true }); });

    expect(manager.supportsPersistentShell()).toBe(false);
    await expect(manager.create({ linkId: 'link-a' }, {})).rejects.toMatchObject({
      code: 'REMOTE_PTY_UNAVAILABLE',
      statusCode: 501,
    });
  });

  it('rejects non-existent cwd and missing session ids', async () => {
    const dir = createTempStateDir();
    const manager = new RemoteShellSessionManager({ stateDir: dir, muxBin: MUX_BIN ?? '/bin/sh' });
    cleanups.push(async () => { await manager.close(); rmSync(dir, { recursive: true, force: true }); });

    await expect(manager.create({ linkId: 'link-a' }, { cwd: join(dir, 'does-not-exist') })).rejects.toBeInstanceOf(AppError);
    await expect(manager.kill({ linkId: 'link-a' }, 'sh_missing')).rejects.toMatchObject({
      code: 'REMOTE_SHELL_NOT_FOUND',
      statusCode: 404,
    });
  });

  it.skipIf(!MUX_BIN)('creates, isolates by owner, detaches/reattaches preserving shell state, supports multi-viewer, and revokes cleanly', async () => {
    const dir = createTempStateDir();
    const manager = new RemoteShellSessionManager({ stateDir: dir, muxBin: MUX_BIN, deadRetentionMs: 60_000 });
    cleanups.push(async () => { await manager.close(); rmSync(dir, { recursive: true, force: true }); });

    const ownerA: RemoteShellOwner = { linkId: 'link-a', origin: 'device-1' };
    const ownerAOtherDevice: RemoteShellOwner = { linkId: 'link-a', origin: 'device-2' };
    const ownerB: RemoteShellOwner = { linkId: 'link-b', origin: 'device-9' };

    const info = await manager.create(ownerA, { cwd: dir, cols: 100, rows: 30, shell: '/bin/sh', label: 'build-box' });
    expect(info.status).toBe('running');
    expect(info.cwd).toBe(dir);
    expect(info.cols).toBe(100);
    expect(info.rows).toBe(30);
    expect(info.attachedClients).toBe(0);
    expect(info.label).toBe('build-box');

    // Spool directory created with 0700 permissions.
    const shellDir = join(dir, 'remote-shells', info.id);
    expect(existsSync(shellDir)).toBe(true);
    expect(statSync(shellDir).mode & 0o777).toBe(0o700);

    // Owner isolation: link-a sees it, link-b cannot list, kill, or attach.
    expect(manager.list(ownerA).map(s => s.id)).toEqual([info.id]);
    expect(manager.list(ownerB)).toEqual([]);
    await expect(manager.kill(ownerB, info.id)).rejects.toMatchObject({ code: 'REMOTE_SHELL_NOT_FOUND', statusCode: 404 });

    let deniedCode = 0;
    let deniedError = '';
    const deniedPair = await openWsPair(
      serverWs => manager.attachSocket(ownerB, info.id, serverWs, () => () => undefined),
      raw => {
        const msg = parseShellMessage(Buffer.from(raw as Buffer));
        if (msg?.type === 'error' && typeof msg.message === 'string') deniedError = msg.message;
      },
    );
    cleanups.push(deniedPair.close);
    await new Promise<void>(resolve => {
      if (deniedPair.client.readyState === WebSocket.CLOSED) { resolve(); return; }
      deniedPair.client.once('close', code => { deniedCode = code; resolve(); });
    });
    expect(deniedCode).toBe(1008);
    expect(deniedError).toContain('not found');

    // Attach viewer 1, set an environment variable, then detach without killing the shell.
    let output1 = '';
    const pair1 = await openWsPair(serverWs => manager.attachSocket(ownerA, info.id, serverWs, () => () => undefined));
    pair1.client.on('message', raw => {
      const msg = parseShellMessage(Buffer.from(raw as Buffer));
      if (msg?.type === 'output' && typeof msg.data === 'string') output1 += msg.data;
    });
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(manager.list(ownerA)[0]?.attachedClients).toBe(1);

    pair1.client.send(padShellMessage({ type: 'input', data: 'RIFFET_MARKER=persisted_9876; echo READY_STEP1\n' }));
    await waitForOutput(() => output1, 'READY_STEP1');

    // Detach viewer 1; daemon must remain running with 0 attached clients.
    await pair1.close();
    await new Promise(resolve => setTimeout(resolve, 120));
    const afterDetach = manager.list(ownerA)[0];
    expect(afterDetach?.status).toBe('running');
    expect(afterDetach?.attachedClients).toBe(0);

    // Reattach from two concurrent viewers (cross-device handoff on same linkId).
    let output2 = '';
    let output3 = '';
    const pair2 = await openWsPair(serverWs => manager.attachSocket(ownerAOtherDevice, info.id, serverWs, () => () => undefined));
    cleanups.push(pair2.close);
    pair2.client.on('message', raw => {
      const msg = parseShellMessage(Buffer.from(raw as Buffer));
      if (msg?.type === 'output' && typeof msg.data === 'string') output2 += msg.data;
    });
    const pair3 = await openWsPair(serverWs => manager.attachSocket(ownerA, info.id, serverWs, () => () => undefined));
    cleanups.push(pair3.close);
    pair3.client.on('message', raw => {
      const msg = parseShellMessage(Buffer.from(raw as Buffer));
      if (msg?.type === 'output' && typeof msg.data === 'string') output3 += msg.data;
    });

    // Seed replay should include READY_STEP1 from before detach.
    await waitForOutput(() => output2, 'READY_STEP1');
    expect(manager.list(ownerA)[0]?.attachedClients).toBe(2);

    // Live input on viewer 2 proves shell state survived detach and fans out to viewer 3.
    pair2.client.send(padShellMessage({ type: 'input', data: 'echo "GOT=$RIFFET_MARKER"\n' }));
    await waitForOutput(() => output2, 'GOT=persisted_9876');
    await waitForOutput(() => output3, 'GOT=persisted_9876');

    // Revoking link-a closes attached viewers with 4003 and removes session + spool dir.
    const closeCodePromise = new Promise<number>(resolve => pair2.client.once('close', code => resolve(code)));
    await manager.revokeLink('link-a');
    expect(await closeCodePromise).toBe(4003);
    expect(manager.list(ownerA)).toEqual([]);
    expect(existsSync(shellDir)).toBe(false);
  });

  it('registers /api/remote/shells and /api/links/:serverId/loopback routes cleanly', async () => {
    const dir = createTempStateDir();
    const remoteShells = new RemoteShellSessionManager({ stateDir: dir, muxBin: undefined });
    const app = Fastify();
    await app.register(websocket);

    const loopbackStreams: PassThrough[] = [];
    const fakeLinks = {
      openLoopback(_serverId: string, port: number) {
        const duplex = new PassThrough();
        loopbackStreams.push(duplex);
        // Echo back prefixed with the port so the test proves routing + binary piping.
        duplex.on('data', (chunk: Buffer) => {
          duplex.push(Buffer.from(`p${port}:${chunk.toString('utf8')}`));
        });
        // Use a real pair of streams so writes feed our handler and pushes go to WS.
        const clientSide = new PassThrough();
        const serverSide = new PassThrough();
        serverSide.on('data', (chunk: Buffer) => {
          clientSide.write(Buffer.from(`p${port}:${chunk.toString('utf8')}`));
        });
        const bridge = new PassThrough();
        bridge._write = (chunk: Buffer, _enc, cb) => {
          clientSide.write(Buffer.from(`p${port}:${chunk.toString('utf8')}`));
          cb();
        };
        clientSide.on('data', chunk => bridge.push(chunk));
        return bridge;
      },
    } as unknown as Parameters<typeof registerRemoteSshRoutes>[1]['links'];

    const revokeCallbacks = new Set<() => void>();
    const fakeAuth = {
      onRevoke: (_req: unknown, cb: () => void) => {
        revokeCallbacks.add(cb);
        return () => revokeCallbacks.delete(cb);
      },
    } as unknown as Parameters<typeof registerRemoteSshRoutes>[1]['auth'];

    registerRemoteSshRoutes(app, {
      links: fakeLinks,
      auth: fakeAuth,
      remoteShells,
      recordSecurity: () => undefined,
    });

    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    cleanups.push(async () => {
      await app.close();
      await remoteShells.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const listRes = await fetch(`${address}/api/remote/shells`);
    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toEqual({ shells: [] });

    const createRes = await fetch(`${address}/api/remote/shells`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(createRes.status).toBe(501);

    // Test binary WebSocket bridge at GET /api/links/:serverId/loopback?port=4567.
    const wsUrl = address.replace(/^http:/, 'ws:') + '/api/links/srv-1/loopback?port=4567';
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    const echoed = new Promise<string>(resolve => {
      ws.once('message', data => resolve(Buffer.from(data as Buffer).toString('utf8')));
    });
    ws.send(Buffer.from('hello-tcp'), { binary: true });
    expect(await echoed).toBe('p4567:hello-tcp');

    // Invalid port is rejected with 1008.
    const badWs = new WebSocket(address.replace(/^http:/, 'ws:') + '/api/links/srv-1/loopback?port=99999');
    const badCode = await new Promise<number>(resolve => badWs.once('close', code => resolve(code)));
    expect(badCode).toBe(1008);

    // Revocation closes the active loopback WebSocket with 4003.
    const revokedCode = new Promise<number>(resolve => ws.once('close', code => resolve(code)));
    for (const cb of [...revokeCallbacks]) cb();
    expect(await revokedCode).toBe(4003);
    expect(loopbackStreams.length).toBeGreaterThan(0);
  });

  it('closes loopback WebSocket cleanly on tunnel reset, avoids UTF-8 close reason overflow, and rejects via openLoopbackReady before HTTP 101', async () => {
    const dir = createTempStateDir();
    const remoteShells = new RemoteShellSessionManager({ stateDir: dir, muxBin: undefined });
    const app = Fastify();
    await app.register(websocket);

    const openTunnels = new Map<number, PassThrough>();
    const fakeLinks = {
      openLoopback(_serverId: string, port: number) {
        const stream = new PassThrough();
        openTunnels.set(port, stream);
        return stream;
      },
      async openLoopbackReady(_serverId: string, port: number) {
        if (port === 4030) throw new AppError('LINK_NOT_ALLOWED', 'Peer refused port', 403);
        if (port === 5020) throw new AppError('LINK_LOOPBACK_FAILED', 'Connection refused', 502);
        const stream = new PassThrough();
        openTunnels.set(port, stream);
        return stream;
      },
    } as unknown as Parameters<typeof registerRemoteSshRoutes>[1]['links'];

    const fakeAuth = {
      onRevoke: () => () => undefined,
    } as unknown as Parameters<typeof registerRemoteSshRoutes>[1]['auth'];

    registerRemoteSshRoutes(app, {
      links: fakeLinks,
      auth: fakeAuth,
      remoteShells,
      recordSecurity: () => undefined,
    });

    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    cleanups.push(async () => {
      await app.close();
      await remoteShells.close();
      rmSync(dir, { recursive: true, force: true });
    });

    // 1. openLoopbackReady rejection fails the HTTP upgrade with 403 / 502 (never 101).
    const getUnexpectedStatus = (port: number) => new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`${address.replace(/^http:/, 'ws:')}/api/links/srv-1/loopback?port=${port}`);
      ws.once('unexpected-response', (_req, res) => {
        res.destroy();
        ws.terminate();
        resolve(res.statusCode ?? 0);
      });
      ws.once('open', () => { ws.close(); reject(new Error('Expected upgrade rejection')); });
      ws.once('error', () => undefined);
    });
    expect(await getUnexpectedStatus(4030)).toBe(403);
    expect(await getUnexpectedStatus(5020)).toBe(502);

    // 2. Direct tunnel 'close' (e.g. RST_STREAM without 'end'/'error') closes client WS (no zombie socket).
    const wsReset = new WebSocket(`${address.replace(/^http:/, 'ws:')}/api/links/srv-1/loopback?port=6100`);
    await new Promise<void>((resolve, reject) => {
      wsReset.once('open', () => resolve());
      wsReset.once('error', reject);
    });
    const resetCloseCode = new Promise<number>(resolve => wsReset.once('close', code => resolve(code)));
    openTunnels.get(6100)!.emit('close');
    expect(await resetCloseCode).toBe(1000);

    // 3. Long multibyte AppError message (>123 UTF-8 bytes) closes with safe ASCII error.code, never RangeError.
    const wsErr = new WebSocket(`${address.replace(/^http:/, 'ws:')}/api/links/srv-1/loopback?port=6200`);
    await new Promise<void>((resolve, reject) => {
      wsErr.once('open', () => resolve());
      wsErr.once('error', reject);
    });
    const errClose = new Promise<{ code: number; reason: string }>(resolve => {
      wsErr.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }));
    });
    const multibytePeer = '北京研发工作站'.repeat(20); // > 400 UTF-8 bytes
    openTunnels.get(6200)!.destroy(new AppError('LINK_NOT_ALLOWED', `${multibytePeer} refused loopback`, 403));
    expect(await errClose).toEqual({ code: 1008, reason: 'LINK_NOT_ALLOWED' });
  });

  it.skipIf(!MUX_BIN)('strips secret env vars, uses a private fallback socket dir when path is long, and guards create/attach revocation races', async () => {
    const prevAccess = process.env.RIFFET_ACCESS_TOKEN;
    const prevSecret = process.env.RIFFET_SECRET_REVIEW_TEST;
    process.env.RIFFET_ACCESS_TOKEN = 'secret-access-token-should-not-leak';
    process.env.RIFFET_SECRET_REVIEW_TEST = 'secret-custom-should-not-leak';
    cleanups.push(() => {
      if (prevAccess === undefined) delete process.env.RIFFET_ACCESS_TOKEN;
      else process.env.RIFFET_ACCESS_TOKEN = prevAccess;
      if (prevSecret === undefined) delete process.env.RIFFET_SECRET_REVIEW_TEST;
      else process.env.RIFFET_SECRET_REVIEW_TEST = prevSecret;
    });

    // Long stateDir (>100 bytes) forces fallback socket path.
    const baseDir = createTempStateDir();
    const longStateDir = join(baseDir, 'a'.repeat(45), 'b'.repeat(45));
    mkdirSync(longStateDir, { recursive: true });

    const beforeTmp = new Set(readdirSync(tmpdir()).filter(n => n.startsWith('riffet-rsh-')));
    const manager = new RemoteShellSessionManager({ stateDir: longStateDir, muxBin: MUX_BIN, deadRetentionMs: 60_000 });
    cleanups.push(async () => { await manager.close(); rmSync(baseDir, { recursive: true, force: true }); });

    const owner: RemoteShellOwner = { linkId: 'link-sec' };
    const info = await manager.create(owner, { cwd: baseDir, shell: '/bin/sh' });

    // Private per-manager fallback dir created with mode 0700 (never shared /tmp/riffet-rsh).
    const afterTmp = readdirSync(tmpdir()).filter(n => n.startsWith('riffet-rsh-') && !beforeTmp.has(n));
    expect(afterTmp.length).toBe(1);
    const privateFallbackDir = join(tmpdir(), afterTmp[0]!);
    expect(statSync(privateFallbackDir).mode & 0o777).toBe(0o700);
    expect(existsSync(join(privateFallbackDir, `${info.id}.sock`))).toBe(true);

    // Child shell must not inherit stripped Riffet secret env vars.
    let output = '';
    const pair = await openWsPair(serverWs => manager.attachSocket(owner, info.id, serverWs, () => () => undefined));
    cleanups.push(pair.close);
    pair.client.on('message', raw => {
      const msg = parseShellMessage(Buffer.from(raw as Buffer));
      if (msg?.type === 'output' && typeof msg.data === 'string') output += msg.data;
    });
    await waitForOutput(() => output, '$');
    pair.client.send(padShellMessage({
      type: 'input',
      data: 'echo "ENV_CHECK=[$RIFFET_ACCESS_TOKEN][$RIFFET_SECRET_REVIEW_TEST]"\n',
    }));
    await waitForOutput(() => output, 'ENV_CHECK=[][]');

    // Immediate revocation registered before connectAndHello completes closes attach cleanly with 4003.
    const revokedPair = await openWsPair(serverWs => manager.attachSocket(owner, info.id, serverWs, cb => {
      queueMicrotask(cb);
      return () => undefined;
    }));
    cleanups.push(revokedPair.close);
    const revokedAttachCode = await new Promise<number>(resolve => {
      if (revokedPair.client.readyState === WebSocket.CLOSED) { resolve(4003); return; }
      revokedPair.client.once('close', code => resolve(code));
    });
    expect(revokedAttachCode).toBe(4003);

    // Concurrent revokeLink during create() aborts create with LINK_REVOKED (403) and leaves no orphan session.
    const raceOwner: RemoteShellOwner = { linkId: 'link-race' };
    const createPromise = manager.create(raceOwner, { cwd: baseDir, shell: '/bin/sh' });
    void manager.revokeLink('link-race');
    await expect(createPromise).rejects.toMatchObject({ code: 'LINK_REVOKED', statusCode: 403 });
    expect(manager.list(raceOwner)).toEqual([]);

    // Closing manager removes its private fallback directory.
    await manager.close();
    expect(existsSync(privateFallbackDir)).toBe(false);
  });
});
