import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server, type Socket } from 'node:net';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppError } from '../errors.js';
import {
  T2_BLOCKED_PACKAGES,
  T2Bridge,
  type T2Auth,
  type T2ChildProcess,
} from './t2-bridge.js';

const SERIAL = 'emulator-5554';
const INSTALLATION_ID = 'inst-abc123';
const FAKE_JPEG = Buffer.from('not-a-real-jpeg-but-base64').toString('base64');

interface DaemonHandle {
  server: Server;
  port: number;
  requests: Array<Record<string, unknown>>;
  tokens: string[];
  maxActive: number;
  active: number;
  shutdownReceived: boolean;
  close(): Promise<void>;
}

/** A real loopback NDJSON daemon speaking the T2 wire protocol. */
function startFakeDaemon(options: { authFail?: boolean; delayMs?: number } = {}): Promise<DaemonHandle> {
  return new Promise((resolve, reject) => {
    const handle: DaemonHandle = {
      server: undefined as unknown as Server,
      port: 0,
      requests: [],
      tokens: [],
      maxActive: 0,
      active: 0,
      shutdownReceived: false,
      close: () => new Promise<void>(done => handle.server.close(() => done())),
    };
    const server = createServer((socket: Socket) => {
      let buffer = '';
      socket.on('data', chunk => {
        buffer += chunk.toString('utf8');
        let newline: number;
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (!line) continue;
          let message: Record<string, unknown>;
          try { message = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
          handle.requests.push(message);
          const id = Number(message.id);
          const op = String(message.op);
          if (op === 'auth') {
            handle.tokens.push(String(message.token));
            if (options.authFail) {
              socket.write(`${JSON.stringify({ id, ok: false, code: 'AUTH_FAILED', message: 'bad token' })}\n`);
              return;
            }
            socket.write(`${JSON.stringify({ id, ok: true, displayId: 42, width: 1080, height: 2400, dpi: 420 })}\n`);
            return;
          }
          handle.active += 1;
          handle.maxActive = Math.max(handle.maxActive, handle.active);
          const answer = () => {
            handle.active -= 1;
            let payload: Record<string, unknown> = { id, ok: true };
            if (op === 'ping') payload = { ...payload, displayId: 42, width: 1080, height: 2400, dpi: 420, trusted: true, ownFocus: false, uptimeMs: 1234 };
            else if (op === 'launch') payload = { ...payload, displayId: 42, packageName: message.packageName };
            else if (op === 'capture') payload = { ...payload, width: 1080, height: 2400, jpegBase64: FAKE_JPEG, timestampMs: 999, secure: false };
            else if (op === 'shutdown') handle.shutdownReceived = true;
            socket.write(`${JSON.stringify(payload)}\n`);
          };
          if (options.delayMs) setTimeout(answer, options.delayMs);
          else setImmediate(answer);
        }
      });
      socket.on('error', () => { /* bridge destroys the socket on teardown */ });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      handle.server = server;
      handle.port = (server.address() as { port: number }).port;
      resolve(handle);
    });
  });
}

interface FakeProcess { proc: T2ChildProcess; emitter: EventEmitter; kill: ReturnType<typeof vi.fn> }

function fakeProcess(port: number): FakeProcess {
  const emitter = new EventEmitter();
  const stdout = new Readable({ read() {} });
  const stderr = new Readable({ read() {} });
  const kill = vi.fn(() => true);
  const proc = {
    stdout, stderr, kill,
    on: ((event: string, listener: (...args: unknown[]) => void) => { emitter.on(event, listener); return proc; }) as T2ChildProcess['on'],
    removeListener: ((event: string, listener: (...args: unknown[]) => void) => { emitter.removeListener(event, listener); return proc; }) as T2ChildProcess['removeListener'],
  } as unknown as T2ChildProcess;
  // The READY line is pushed before the bridge attaches its data listener; the paused Readable buffers it.
  queueMicrotask(() => {
    stdout.push(`RIFFET_T2_READY ${JSON.stringify({
      port, displayId: 42, width: 1080, height: 2400, dpi: 420,
      trusted: true, ownFocus: false, frameReady: true, inputReady: true,
    })}\n`);
  });
  return { proc, emitter, kill };
}

interface Harness {
  bridge: T2Bridge;
  auth: T2Auth & { deviceState: { allowControl: boolean }; revoke: (id?: string) => void };
  adbCalls: string[][];
  spawnCalls: string[][];
  proc: FakeProcess;
  daemon: DaemonHandle;
  dexPath: string;
  dir: string;
  cleanup: () => Promise<void>;
}

async function harness(options: {
  authFail?: boolean;
  delayMs?: number;
  idleTimeoutMs?: number;
  initialAllowControl?: boolean;
  locateAdb?: () => string | undefined;
  installationId?: string;
} = {}): Promise<Harness> {
  const daemon = await startFakeDaemon({ authFail: options.authFail, delayMs: options.delayMs });
  const dir = mkdtempSync(join(tmpdir(), 't2-bridge-'));
  const dexPath = join(dir, 'riffet-t2.dex');
  writeFileSync(dexPath, 'dex-bytes');

  const adbCalls: string[][] = [];
  const adbExecutor = vi.fn(async (_adb: string, args: string[]) => {
    adbCalls.push(args);
    if (args[0] === 'devices') {
      return { ok: true, output: `List of devices attached\n${SERIAL}\tdevice product=test model=TestDevice device\n` };
    }
    if (args.includes('cat')) return { ok: true, output: `${options.installationId ?? INSTALLATION_ID}\n` };
    if (args.includes('push')) return { ok: true, output: '1 file pushed, 0 skipped.\n' };
    if (args.includes('forward')) {
      if (args.includes('--remove')) return { ok: true, output: '' };
      return { ok: true, output: `${daemon.port}\n` };
    }
    return { ok: true, output: '' };
  });

  const spawnCalls: string[][] = [];
  let current: FakeProcess | undefined;
  const spawnProcess = vi.fn((_command: string, args: string[]) => {
    spawnCalls.push(args);
    current = fakeProcess(daemon.port);
    return current.proc;
  });

  const listeners = new Set<(id: string) => void>();
  const deviceState = { allowControl: options.initialAllowControl ?? true };
  const auth: Harness['auth'] = {
    device: vi.fn((id: string) => id === 'dev1'
      ? { id, name: 'Pixel Test', platform: 'android', allowControl: deviceState.allowControl } as never
      : undefined),
    installationIdOf: vi.fn((id: string) => (id === 'dev1' ? (options.installationId ?? INSTALLATION_ID) : undefined)),
    onDeviceRevoked: vi.fn((listener: (id: string) => void) => { listeners.add(listener); return () => listeners.delete(listener); }),
    deviceState,
    revoke: (id = 'dev1') => { for (const listener of listeners) listener(id); },
  };

  const bridge = new T2Bridge({
    auth,
    adbExecutor,
    spawnProcess,
    dexPath,
    locateAdb: options.locateAdb ?? (() => '/usr/bin/adb'),
    idleTimeoutMs: options.idleTimeoutMs ?? 60_000,
  });

  const cleanup = async () => {
    await bridge.stopAll().catch(() => undefined);
    bridge.dispose();
    await daemon.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return {
    bridge, auth, adbCalls, spawnCalls,
    get proc() { return current!; },
    daemon, dexPath, dir, cleanup,
  } as Harness;
}

const ALLOWED = ['dev1'];
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const harnesses: Harness[] = [];
async function makeHarness(options?: Parameters<typeof harness>[0]): Promise<Harness> {
  const h = await harness(options);
  harnesses.push(h);
  return h;
}

afterEach(async () => {
  while (harnesses.length) await harnesses.pop()!.cleanup();
});

describe('T2Bridge lifecycle over a real fake NDJSON daemon', () => {
  it('runs the full auth → ping → launch → capture → tap → drag → key → shutdown lifecycle', async () => {
    const h = await makeHarness();
    const info = await h.bridge.start('dev1', ALLOWED);
    expect(info).toMatchObject({ deviceId: 'dev1', serial: SERIAL, displayId: 42, width: 1080, height: 2400, trusted: true });

    // Serial is resolved by installation-id file match, never by model.
    expect(h.adbCalls.some(args => args.includes('devices'))).toBe(true);
    expect(h.adbCalls.some(args => args.includes('cat') && args.some(a => a.endsWith('riffet-installation-id')))).toBe(true);

    // The spawn command carries the dex class and a 128-bit hex token.
    const spawnArgs = h.spawnCalls[0]!;
    expect(spawnArgs).toContain('app_process');
    expect(spawnArgs).toContain('riffet.t2.T2Daemon');
    const tokenIndex = spawnArgs.indexOf('--token');
    const token = spawnArgs[tokenIndex + 1]!;
    expect(token).toMatch(/^[0-9a-f]{32}$/);
    expect(h.daemon.tokens).toEqual([token]);

    // Push and forward happened.
    expect(h.adbCalls.some(args => args.includes('push') && args.includes(h.dexPath))).toBe(true);
    expect(h.adbCalls.some(args => args.includes('forward') && args.includes('tcp:0'))).toBe(true);

    const status = await h.bridge.getStatus('dev1', ALLOWED);
    expect(status.running).toBe(true);
    expect(status.session).toMatchObject({ displayId: 42, trusted: true, ownFocus: false, uptimeMs: 1234 });

    await h.bridge.launch('dev1', ALLOWED, { packageName: 'com.example.app' });
    const frame = await h.bridge.capture('dev1', ALLOWED, { maxEdge: 1024 });
    expect(frame).toMatchObject({ width: 1080, height: 2400, displayId: 42, secure: false, jpegBase64: FAKE_JPEG });
    await h.bridge.tap('dev1', ALLOWED, { x: 500, y: 500 });
    await h.bridge.drag('dev1', ALLOWED, { points: [{ x: 190, y: 760 }, { x: 500, y: 250 }], durationMs: 380 });
    await h.bridge.key('dev1', ALLOWED, { keyCode: 4 });

    const ops = h.daemon.requests.map(message => message.op);
    expect(ops).toContain('auth');
    expect(ops).toContain('ping');
    expect(ops).toContain('launch');
    expect(ops).toContain('capture');
    expect(ops).toContain('tap');
    expect(ops).toContain('drag');
    expect(ops).toContain('key');

    // Every request carries an incrementing id and the auth id is 1.
    const ids = h.daemon.requests.map(message => message.id);
    expect(ids[0]).toBe(1);
    expect(new Set(ids).size).toBe(ids.length);

    await h.bridge.stop('dev1');
    expect(h.daemon.shutdownReceived).toBe(true);
    expect(h.proc.kill).toHaveBeenCalled();
    expect(h.adbCalls.some(args => args.includes('--remove') && args.some(a => a.startsWith('tcp:')))).toBe(true);
    expect((h.bridge as unknown as { sessions: Map<string, unknown> }).sessions.size).toBe(0);
  });

  it('rejects a failed auth handshake and tears down push/forward/process', async () => {
    const h = await makeHarness({ authFail: true });
    await expect(h.bridge.start('dev1', ALLOWED)).rejects.toMatchObject({ code: 'AUTH_FAILED' });
    expect(h.proc.kill).toHaveBeenCalled();
    expect(h.adbCalls.some(args => args.includes('--remove'))).toBe(true);
    expect((h.bridge as unknown as { sessions: Map<string, unknown> }).sessions.size).toBe(0);
  });

  it('reuses one session and single-flights concurrent start', async () => {
    const h = await makeHarness();
    const [a, b] = await Promise.all([
      h.bridge.start('dev1', ALLOWED),
      h.bridge.start('dev1', ALLOWED),
    ]);
    expect(a.displayId).toBe(b.displayId);
    expect(h.spawnCalls).toHaveLength(1);
    expect(h.adbCalls.filter(args => args.includes('push'))).toHaveLength(1);
    await h.bridge.stop('dev1');

    // Concurrent high-level calls share the single startup too.
    const h2 = await makeHarness({ delayMs: 20 });
    await Promise.all([
      h2.bridge.tap('dev1', ALLOWED, { x: 1, y: 1 }),
      h2.bridge.tap('dev1', ALLOWED, { x: 2, y: 2 }),
      h2.bridge.key('dev1', ALLOWED, { keyCode: 3 }),
    ]);
    expect(h2.spawnCalls).toHaveLength(1);
    expect(h2.daemon.maxActive).toBe(1); // NDJSON ops were serialized
  });

  it('rejects finance/payment packages with DEVICE_NOT_ALLOWED before touching adb', async () => {
    const h = await makeHarness();
    for (const pkg of T2_BLOCKED_PACKAGES) {
      await expect(h.bridge.launch('dev1', ALLOWED, { packageName: pkg }))
        .rejects.toMatchObject({ code: 'DEVICE_NOT_ALLOWED' });
    }
    expect(h.spawnCalls).toHaveLength(0);
    expect(h.adbCalls).toHaveLength(0);
  });

  it('rejects a device absent from the conversation allowlist', async () => {
    const h = await makeHarness();
    await expect(h.bridge.start('dev1', ['other-device'])).rejects.toMatchObject({ code: 'DEVICE_NOT_ALLOWED' });
    expect(h.spawnCalls).toHaveLength(0);
  });

  it('stops and refuses when allowControl becomes false', async () => {
    const h = await makeHarness();
    await h.bridge.start('dev1', ALLOWED);
    h.auth.deviceState.allowControl = false;
    await expect(h.bridge.capture('dev1', ALLOWED)).rejects.toMatchObject({ code: 'DEVICE_NOT_ALLOWED' });
    expect(h.proc.kill).toHaveBeenCalled();
    expect((h.bridge as unknown as { sessions: Map<string, unknown> }).sessions.size).toBe(0);
  });

  it('stops immediately when the device is revoked', async () => {
    const h = await makeHarness();
    await h.bridge.start('dev1', ALLOWED);
    h.auth.revoke('dev1');
    await vi.waitFor(() => expect(h.proc.kill).toHaveBeenCalled());
    expect((h.bridge as unknown as { sessions: Map<string, unknown> }).sessions.size).toBe(0);
  });

  it('reclaims an idle session automatically', async () => {
    const h = await makeHarness({ idleTimeoutMs: 60 });
    await h.bridge.start('dev1', ALLOWED);
    await vi.waitFor(() => expect(h.proc.kill).toHaveBeenCalled(), { timeout: 3000 });
    expect((h.bridge as unknown as { sessions: Map<string, unknown> }).sessions.size).toBe(0);
  });

  it('cleans up when the daemon process exits unexpectedly', async () => {
    const h = await makeHarness();
    await h.bridge.start('dev1', ALLOWED);
    h.proc.emitter.emit('exit', 1, null);
    await vi.waitFor(() => expect((h.bridge as unknown as { sessions: Map<string, unknown> }).sessions.size).toBe(0));
    expect(h.adbCalls.some(args => args.includes('--remove'))).toBe(true);
  });

  it('reports adb/dex readiness without a running session', async () => {
    const h = await makeHarness();
    const status = await h.bridge.getStatus('dev1', ALLOWED);
    expect(status).toMatchObject({ adbState: 'ready', running: false, dexReady: true, serial: SERIAL });
  });

  it('reports no-adb / absent states and missing dex', async () => {
    const noAdb = await makeHarness({ locateAdb: () => undefined });
    await expect(noAdb.bridge.start('dev1', ALLOWED)).rejects.toMatchObject({ code: 'T2_ADB_UNAVAILABLE' });
    const status = await noAdb.bridge.getStatus('dev1', ALLOWED);
    expect(status.adbState).toBe('no-adb');

    const absent = await makeHarness();
    (absent.auth.installationIdOf as ReturnType<typeof vi.fn>).mockReturnValue(undefined);
    await expect(absent.bridge.start('dev1', ALLOWED)).rejects.toMatchObject({ code: 'T2_ADB_UNAVAILABLE' });

    const missingDex = await makeHarness();
    rmSync(missingDex.dexPath, { force: true });
    await expect(missingDex.bridge.start('dev1', ALLOWED)).rejects.toMatchObject({ code: 'T2_DEX_MISSING' });
  });

  it('validates coordinates and dimensions', async () => {
    const h = await makeHarness();
    await h.bridge.start('dev1', ALLOWED);
    await expect(h.bridge.tap('dev1', ALLOWED, { x: 1000, y: 0 })).rejects.toBeInstanceOf(AppError);
    await expect(h.bridge.drag('dev1', ALLOWED, { points: [{ x: 0, y: 0 }] })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(h.bridge.key('dev1', ALLOWED, { keyCode: -1 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    // Dimensions are validated when a new session is created (reuse ignores them).
    const fresh = await makeHarness();
    await expect(fresh.bridge.start('dev1', ALLOWED, { width: 100, height: 2400, dpi: 420 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(fresh.bridge.start('dev1', ALLOWED, { width: 1080, height: 2400, dpi: 9 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});
