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
  type T2DeviceChannel,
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
function startFakeDaemon(options: { authFail?: boolean; delayMs?: number; unchangedCapture?: boolean } = {}): Promise<DaemonHandle> {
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
            else if (op === 'capture') {
              if (options.unchangedCapture && typeof message.sinceTimestampMs !== 'undefined') {
                payload = { ...payload, unchanged: true, displayId: 42, timestampMs: 999 };
              } else {
                payload = { ...payload, width: 1080, height: 2400, jpegBase64: FAKE_JPEG, timestampMs: 999, secure: false };
              }
            }
            else if (op === 'shutdown') handle.shutdownReceived = true;
            else if (op === 'rotate') payload = { ...payload, displayId: 42, width: 1080, height: 2400 };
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
  deviceChannel: ReturnType<typeof vi.fn> | undefined;
  cleanup: () => Promise<void>;
}

const VIRTUAL_SCREEN_PLUGIN = { id: 'riffet.mobile.virtual-screen', enabled: true };

async function harness(options: {
  authFail?: boolean;
  delayMs?: number;
  idleTimeoutMs?: number;
  initialAllowControl?: boolean;
  locateAdb?: () => string | undefined;
  installationId?: string;
  deviceChannel?: T2DeviceChannel;
  capabilities?: string[];
  mobilePlugins?: Array<{ id: string; enabled: boolean }>;
  unchangedCapture?: boolean;
  serialCacheTtlMs?: number;
  now?: () => number;
} = {}): Promise<Harness> {
  const daemon = await startFakeDaemon({ authFail: options.authFail, delayMs: options.delayMs, unchangedCapture: options.unchangedCapture });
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
      ? {
        id, name: 'Pixel Test', platform: 'android', allowControl: deviceState.allowControl,
        capabilities: options.capabilities ?? ['plugin.call'],
        mobilePlugins: options.mobilePlugins ?? [VIRTUAL_SCREEN_PLUGIN],
      } as never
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
    ...(options.deviceChannel ? { deviceChannel: options.deviceChannel } : {}),
    dexPath,
    locateAdb: options.locateAdb ?? (() => '/usr/bin/adb'),
    idleTimeoutMs: options.idleTimeoutMs ?? 60_000,
    ...(options.serialCacheTtlMs !== undefined ? { serialCacheTtlMs: options.serialCacheTtlMs } : {}),
    ...(options.now ? { now: options.now } : {}),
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
    daemon, dexPath, dir, deviceChannel: options.deviceChannel?.call as ReturnType<typeof vi.fn> | undefined, cleanup,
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

// ---------------------------------------------------------------------------
// connectWireless: LAN adb pair + connect
// ---------------------------------------------------------------------------

function wirelessBridge(handler: (args: string[]) => { ok: boolean; output: string }) {
  const executor = vi.fn(async (_adb: string, args: string[]) => handler(args));
  const auth = {
    device: vi.fn(() => ({ id: 'dev1', name: 'Pixel', platform: 'android', allowControl: true })),
    installationIdOf: vi.fn(() => INSTALLATION_ID),
    onDeviceRevoked: vi.fn(() => () => undefined),
  } as unknown as T2Auth;
  const bridge = new T2Bridge({ auth, adbExecutor: executor, locateAdb: () => '/usr/bin/adb' });
  return { bridge, executor };
}

describe('T2Bridge.connectWireless', () => {
  it('validates endpoints and pairing code before invoking adb', async () => {
    const { bridge, executor } = wirelessBridge(() => ({ ok: true, output: '' }));
    const badAddresses = ['', 'plain', '192.168.1.10', '192.168.1.10:0', '192.168.1.10:65536', '192.168.1.10:99999', '-evil:5555', '192.168.1.10:abc'];
    for (const address of badAddresses) {
      await expect(bridge.connectWireless({ address })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
    await expect(bridge.connectWireless({ address: '192.168.1.10:5555', pairingAddress: '192.168.1.10:0' }))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    for (const pairingCode of ['12345', '1234567', 'abcdef', '123 456']) {
      await expect(bridge.connectWireless({ address: '192.168.1.10:5555', pairingAddress: '192.168.1.10:37123', pairingCode }))
        .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
    expect(executor).not.toHaveBeenCalled();
  });

  it('accepts IPv6 literals and valid ports', async () => {
    const { bridge } = wirelessBridge(args => ({ ok: true, output: args[0] === 'connect' ? 'connected to [::1]:5555' : 'ok' }));
    const res = await bridge.connectWireless({ address: '[::1]:5555' });
    expect(res.connected).toBe(true);
  });

  it('runs pair then connect as execFile argument arrays and reports success', async () => {
    const { bridge, executor } = wirelessBridge(args => {
      if (args[0] === 'pair') return { ok: true, output: 'Successfully paired to 192.168.1.10:37123 [guid: abc]' };
      return { ok: true, output: 'connected to 192.168.1.10:5555' };
    });
    const res = await bridge.connectWireless({
      address: '192.168.1.10:5555', pairingAddress: '192.168.1.10:37123', pairingCode: '123456',
    });
    expect(res).toEqual({ paired: true, connected: true, output: expect.stringContaining('Successfully paired') });
    expect(executor.mock.calls[0]![1]).toEqual(['pair', '192.168.1.10:37123', '123456']);
    expect(executor.mock.calls[1]![1]).toEqual(['connect', '192.168.1.10:5555']);
    // The code is passed as a distinct argument, never interpolated into a shell string.
    expect(executor.mock.calls[0]![1]![0]).toBe('pair');
  });

  it('connects without pairing when no pairing material is given and accepts already connected', async () => {
    const { bridge, executor } = wirelessBridge(args => ({ ok: true, output: `already connected to ${args[1]}` }));
    const res = await bridge.connectWireless({ address: '10.0.0.2:5555' });
    expect(res.paired).toBe(false);
    expect(res.connected).toBe(true);
    expect(executor).toHaveBeenCalledTimes(1);
    expect(executor.mock.calls[0]![1]![0]).toBe('connect');
  });

  it('treats an ok pair response without failure wording as success', async () => {
    const { bridge } = wirelessBridge(args => ({ ok: true, output: args[0] === 'pair' ? 'ok' : 'connected to x:5555' }));
    const res = await bridge.connectWireless({ address: 'x:5555', pairingAddress: 'x:37123', pairingCode: '000000' });
    expect(res.paired).toBe(true);
    expect(res.connected).toBe(true);
  });

  it('short-circuits connect when pairing output reports failure and keeps the output', async () => {
    const { bridge, executor } = wirelessBridge(args => {
      if (args[0] === 'pair') return { ok: false, output: 'Failed: wrong code' };
      return { ok: true, output: 'connected to x:5555' };
    });
    const res = await bridge.connectWireless({ address: 'x:5555', pairingAddress: 'x:37123', pairingCode: '123456' });
    expect(res).toMatchObject({ paired: false, connected: false });
    expect(res.output).toContain('Failed');
    expect(executor).toHaveBeenCalledTimes(1);
  });

  it('reports connected:false when connect output lacks a success phrase', async () => {
    const { bridge } = wirelessBridge(() => ({ ok: false, output: 'cannot connect to 192.168.1.10:5555: No route to host' }));
    const res = await bridge.connectWireless({ address: '192.168.1.10:5555' });
    expect(res).toMatchObject({ paired: false, connected: false });
    expect(res.output).toContain('No route to host');
  });

  it('redacts the pairing code from returned output and rejects when adb is missing', async () => {
    const executor = vi.fn(async () => ({ ok: true, output: 'paired with code 654321 echoed' }));
    const auth = { device: vi.fn(), installationIdOf: vi.fn(), onDeviceRevoked: vi.fn(() => () => undefined) } as unknown as T2Auth;
    const bridge = new T2Bridge({ auth, adbExecutor: executor, locateAdb: () => '/usr/bin/adb' });
    const res = await bridge.connectWireless({ address: 'x:5555', pairingAddress: 'x:37123', pairingCode: '654321' });
    expect(res.output).not.toContain('654321');

    const noAdb = new T2Bridge({ auth, adbExecutor: executor, locateAdb: () => undefined });
    await expect(noAdb.connectWireless({ address: 'x:5555' })).rejects.toMatchObject({ code: 'T2_ADB_UNAVAILABLE' });
  });
});

// ---------------------------------------------------------------------------
// Untethered on-device plugin relay (riffet.mobile.virtual-screen)
// ---------------------------------------------------------------------------

interface PluginCallRequest {
  sessionId: string;
  deviceId: string;
  capability: string;
  args: { pluginId: string; op: string; args: Record<string, unknown> };
  timeoutMs?: number;
}

function pluginResult(result: Record<string, unknown>) {
  const call = vi.fn(async (_req: PluginCallRequest) => ({ receipt: { outcome: { ok: true as const, result } } }));
  return { call, channel: { call } as unknown as T2DeviceChannel };
}

function pluginOutcomeFailure(code: string, message?: string) {
  const call = vi.fn(async (_req: PluginCallRequest) => ({ receipt: { outcome: { ok: false as const, code, message } } }));
  return { call, channel: { call } as unknown as T2DeviceChannel };
}

function pluginChannelError(code: string, message: string) {
  const call = vi.fn(async (_req: PluginCallRequest) => ({ error: { code, message } }));
  return { call, channel: { call } as unknown as T2DeviceChannel };
}

describe('T2Bridge.canRelayViaPlugin', () => {
  it('requires channel, control, plugin.call capability and an enabled virtual-screen plugin', async () => {
    const h = await makeHarness({ locateAdb: () => undefined, deviceChannel: { call: vi.fn() } });
    const device = h.auth.device('dev1')!;
    expect(h.bridge.canRelayViaPlugin(device)).toBe(true);

    const noChannel = await makeHarness({ locateAdb: () => undefined });
    expect(noChannel.bridge.canRelayViaPlugin(device)).toBe(false);

    const controlOff = await makeHarness({ locateAdb: () => undefined, deviceChannel: { call: vi.fn() }, initialAllowControl: false });
    expect(controlOff.bridge.canRelayViaPlugin(controlOff.auth.device('dev1')!)).toBe(false);

    const noCapability = await makeHarness({ locateAdb: () => undefined, deviceChannel: { call: vi.fn() }, capabilities: ['notify'] });
    expect(noCapability.bridge.canRelayViaPlugin(noCapability.auth.device('dev1')!)).toBe(false);

    const disabledPlugin = await makeHarness({ locateAdb: () => undefined, deviceChannel: { call: vi.fn() }, mobilePlugins: [{ id: 'riffet.mobile.virtual-screen', enabled: false }] });
    expect(disabledPlugin.bridge.canRelayViaPlugin(disabledPlugin.auth.device('dev1')!)).toBe(false);

    const otherPlugin = await makeHarness({ locateAdb: () => undefined, deviceChannel: { call: vi.fn() }, mobilePlugins: [{ id: 'riffet.mobile.reflex', enabled: true }] });
    expect(otherPlugin.bridge.canRelayViaPlugin(otherPlugin.auth.device('dev1')!)).toBe(false);
  });
});

describe('T2Bridge plugin relay fallback', () => {
  it('maps plugin status to the wireless-plugin T2Status with a session', async () => {
    const { call, channel } = pluginResult({
      running: true, paired: true, phase: 'running', displayId: 7, width: 1080, height: 2400, dpi: 420,
      trusted: true, ownFocus: false, frameReady: true, inputReady: true,
    });
    const h = await makeHarness({ locateAdb: () => undefined, deviceChannel: channel });
    const status = await h.bridge.getStatus('dev1', ALLOWED, 'sess-1');
    expect(status).toMatchObject({
      adbState: 'ready', dexReady: true, serial: 'wireless:on-device', running: true, transport: 'wireless-plugin',
    });
    expect(status.session).toMatchObject({ deviceId: 'dev1', serial: 'wireless:on-device', displayId: 7, trusted: true, frameReady: true });
    expect(call).toHaveBeenCalledWith({
      sessionId: 'sess-1', deviceId: 'dev1', capability: 'plugin.call',
      args: { pluginId: 'riffet.mobile.virtual-screen', op: 'status', args: {} }, timeoutMs: 4_000,
    });
  });

  it('short-circuits getStatus immediately without calling deviceChannel when the device is offline', async () => {
    const { call, channel } = pluginResult({ running: true });
    const offlineChannel = { ...channel, online: () => false };
    const h = await makeHarness({ locateAdb: () => undefined, deviceChannel: offlineChannel });
    const status = await h.bridge.getStatus('dev1', ALLOWED, 'sess-1');
    expect(status).toMatchObject({ adbState: 'no-adb', running: false });
    expect(call).not.toHaveBeenCalled();
  });

  it('reports absent when the plugin is neither paired nor running', async () => {
    const { channel } = pluginResult({ running: false, paired: false });
    const h = await makeHarness({ locateAdb: () => undefined, deviceChannel: channel });
    const status = await h.bridge.getStatus('dev1', ALLOWED, 'sess-1');
    expect(status).toMatchObject({ adbState: 'absent', running: false, transport: 'wireless-plugin' });
    expect(status.session).toBeUndefined();
  });

  it('does not relay status without a sessionId', async () => {
    const { call, channel } = pluginResult({ running: true });
    const h = await makeHarness({ locateAdb: () => undefined, deviceChannel: channel });
    const status = await h.bridge.getStatus('dev1', ALLOWED);
    expect(status.adbState).toBe('no-adb');
    expect(call).not.toHaveBeenCalled();
  });

  it('relays launch with a 30s timeout and blocks finance packages first', async () => {
    const { call, channel } = pluginResult({ displayId: 11, packageName: 'com.example.app' });
    const h = await makeHarness({ locateAdb: () => undefined, deviceChannel: channel });
    const launched = await h.bridge.launch('dev1', ALLOWED, { packageName: 'com.example.app', component: 'com.example.app/.Main' }, { width: 720 }, 'sess-1');
    expect(launched).toEqual({ displayId: 11, packageName: 'com.example.app' });
    expect(call.mock.calls[0]![0]).toMatchObject({
      capability: 'plugin.call', timeoutMs: 30_000,
      args: { pluginId: 'riffet.mobile.virtual-screen', op: 'launch', args: { packageName: 'com.example.app', component: 'com.example.app/.Main', width: 720 } },
    });

    await expect(h.bridge.launch('dev1', ALLOWED, { packageName: 'com.eg.android.AlipayGphone' }, {}, 'sess-1'))
      .rejects.toMatchObject({ code: 'DEVICE_NOT_ALLOWED' });
    // The blocked call never reached the channel.
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('relays capture and normalizes the frame with a 30s timeout', async () => {
    const { call, channel } = pluginResult({
      width: 120, height: 240, jpegBase64: FAKE_JPEG, timestampMs: 4242, secure: true, displayId: 8,
    });
    const h = await makeHarness({ locateAdb: () => undefined, deviceChannel: channel });
    const frame = await h.bridge.capture('dev1', ALLOWED, { maxEdge: 800 }, 'sess-1');
    expect(frame).toMatchObject({ width: 120, height: 240, jpegBase64: FAKE_JPEG, timestampMs: 4242, secure: true, displayId: 8 });
    expect(call.mock.calls[0]![0]).toMatchObject({ timeoutMs: 30_000, args: { op: 'capture', args: { maxEdge: 800, quality: 80, includeLuma: false } } });
  });

  it('relays tap/drag/key/stop with the fast timeout and wire args', async () => {
    const { call, channel } = pluginResult({ ok: true });
    const h = await makeHarness({ locateAdb: () => undefined, deviceChannel: channel });
    await h.bridge.tap('dev1', ALLOWED, { x: 10, y: 20, holdMs: 70 }, 'sess-1');
    await h.bridge.drag('dev1', ALLOWED, { points: [{ x: 1, y: 1 }, { x: 2, y: 2 }], durationMs: 120 }, 'sess-1');
    await h.bridge.key('dev1', ALLOWED, { keyCode: 4 }, 'sess-1');
    await h.bridge.stop('dev1', 'sess-1');
    const ops = call.mock.calls.map(c => c[0].args.op);
    expect(ops).toEqual(['tap', 'drag', 'key', 'stop']);
    for (const c of call.mock.calls) expect(c[0]).toMatchObject({ sessionId: 'sess-1', deviceId: 'dev1', timeoutMs: 15_000 });
    expect(call.mock.calls[0]![0].args.args).toEqual({ x: 10, y: 20, holdMs: 70 });
    expect(call.mock.calls[3]![0].args.args).toEqual({});
  });

  it('maps plugin outcome and channel errors to AppError codes', async () => {
    const rejected = pluginOutcomeFailure('T2_NO_DISPLAY', 'daemon not running');
    const h1 = await makeHarness({ locateAdb: () => undefined, deviceChannel: rejected.channel });
    await expect(h1.bridge.tap('dev1', ALLOWED, { x: 1, y: 1 }, 's1')).rejects.toMatchObject({ code: 'T2_NO_DISPLAY', message: 'daemon not running' });

    const errored = pluginChannelError('DEVICE_TIMEOUT', 'late');
    const h2 = await makeHarness({ locateAdb: () => undefined, deviceChannel: errored.channel });
    await expect(h2.bridge.key('dev1', ALLOWED, { keyCode: 3 }, 's1')).rejects.toMatchObject({ code: 'DEVICE_TIMEOUT' });
  });

  it('prefers a ready server-side adb transport over the plugin relay', async () => {
    const { call, channel } = pluginResult({ ok: true });
    const h = await makeHarness({ deviceChannel: channel }); // default adb fixture reports the serial ready
    await h.bridge.tap('dev1', ALLOWED, { x: 100, y: 200 }, 'sess-1');
    expect(call).not.toHaveBeenCalled();
    expect(h.daemon.requests.map(m => m.op)).toContain('tap');
  });

  it('without sessionId or adb, the old T2_ADB_UNAVAILABLE failure is preserved', async () => {
    const { call, channel } = pluginResult({ ok: true });
    const h = await makeHarness({ locateAdb: () => undefined, deviceChannel: channel });
    await expect(h.bridge.tap('dev1', ALLOWED, { x: 1, y: 1 })).rejects.toMatchObject({ code: 'T2_ADB_UNAVAILABLE' });
    expect(call).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// resolveSerial TTL cache
// ---------------------------------------------------------------------------

describe('T2Bridge.resolveSerial cache', () => {
  interface CacheEnv {
    bridge: T2Bridge;
    executor: ReturnType<typeof vi.fn>;
    call: ReturnType<typeof vi.fn>;
    devicesListCalls: () => number;
  }

  function execFiltered(executor: ReturnType<typeof vi.fn>, command: string): number {
    return executor.mock.calls.filter(callArgs => callArgs[1]![0] === command).length;
  }

  function cacheBridge(options: {
    ttlMs?: number;
    now?: () => number;
    listingState?: string;
    executorOk?: boolean;
  } = {}): CacheEnv {
    const now = options.now ?? (() => Date.now());
    const executor = vi.fn(async (_adb: string, args: string[]) => {
      if (args[0] === 'devices') {
        if (options.executorOk === false) return { ok: false, output: 'adb: failed to start server' };
        return { ok: true, output: `List of devices attached\n${SERIAL}\t${options.listingState ?? 'unauthorized'} ` };
      }
      if (args[0] === 'connect') return { ok: true, output: 'connected to 192.168.1.10:5555' };
      return { ok: true, output: '' };
    });
    const call = vi.fn(async (req: PluginCallRequest) => {
      const result = req.args.op === 'capture'
        ? { width: 540, height: 960, jpegBase64: FAKE_JPEG, timestampMs: 100, displayId: 42 }
        : { ok: true };
      return { receipt: { outcome: { ok: true as const, result } } };
    });
    const auth = {
      device: vi.fn(() => ({
        id: 'dev1', name: 'Pixel', platform: 'android', allowControl: true,
        capabilities: ['plugin.call'], mobilePlugins: [VIRTUAL_SCREEN_PLUGIN],
      })),
      installationIdOf: vi.fn(() => INSTALLATION_ID),
      onDeviceRevoked: vi.fn(() => () => undefined),
    } as unknown as T2Auth;
    const bridge = new T2Bridge({
      auth,
      adbExecutor: executor,
      locateAdb: () => '/usr/bin/adb',
      deviceChannel: { call } as unknown as T2DeviceChannel,
      serialCacheTtlMs: options.ttlMs ?? 5_000,
      now,
    });
    return {
      bridge,
      executor,
      call,
      devicesListCalls: () => execFiltered(executor, 'devices'),
    };
  }

  it('collapses repeated adb devices -l calls across wireless relay ops within the TTL', async () => {
    let clock = 0;
    const env = cacheBridge({ now: () => clock });

    await env.bridge.capture('dev1', ALLOWED, {}, 's1');
    await env.bridge.tap('dev1', ALLOWED, { x: 1, y: 1 }, 's1');
    await env.bridge.drag('dev1', ALLOWED, { points: [{ x: 1, y: 1 }, { x: 2, y: 2 }] }, 's1');
    await env.bridge.key('dev1', ALLOWED, { keyCode: 4 }, 's1');
    expect(env.devicesListCalls()).toBe(1);
    expect(env.call).toHaveBeenCalledTimes(4); // every op still reached the plugin relay

    clock = 500;
    await env.bridge.capture('dev1', ALLOWED, {}, 's1');
    await env.bridge.tap('dev1', ALLOWED, { x: 2, y: 2 }, 's1');
    expect(env.devicesListCalls()).toBe(1);

    // Past the TTL the resolution is recomputed once.
    clock = 6_000;
    await env.bridge.tap('dev1', ALLOWED, { x: 3, y: 3 }, 's1');
    expect(env.devicesListCalls()).toBe(2);
  });

  it('invalidates the cached entry on stop and connectWireless', async () => {
    const env = cacheBridge();
    await env.bridge.capture('dev1', ALLOWED, {}, 's1');
    expect(env.devicesListCalls()).toBe(1);

    await env.bridge.stop('dev1', 's1');
    await env.bridge.capture('dev1', ALLOWED, {}, 's1');
    expect(env.devicesListCalls()).toBe(2);

    await env.bridge.connectWireless({ address: '192.168.1.10:5555' });
    await env.bridge.capture('dev1', ALLOWED, {}, 's1');
    expect(env.devicesListCalls()).toBe(3);
  });

  it('does not cache when serialCacheTtlMs is 0', async () => {
    const env = cacheBridge({ ttlMs: 0 });
    await env.bridge.capture('dev1', ALLOWED, {}, 's1');
    await env.bridge.tap('dev1', ALLOWED, { x: 1, y: 1 }, 's1');
    expect(env.devicesListCalls()).toBe(2);
  });

  it('does not cache a failed adb listing and retries on the next resolution', async () => {
    const env = cacheBridge({ executorOk: false });
    await env.bridge.capture('dev1', ALLOWED, {}, 's1');
    expect(env.devicesListCalls()).toBe(1);
    // The failed listing is evicted, so the next op forks adb again instead of reusing the failure.
    await env.bridge.tap('dev1', ALLOWED, { x: 1, y: 1 }, 's1');
    expect(env.devicesListCalls()).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// sinceTimestampMs / unchanged capture
// ---------------------------------------------------------------------------

describe('T2Bridge capture sinceTimestampMs and unchanged', () => {
  it('relays sinceTimestampMs and normalizes an unchanged reply without throwing', async () => {
    const { call, channel } = pluginResult({ unchanged: true, displayId: 9, timestampMs: 12_345 });
    const h = await makeHarness({ locateAdb: () => undefined, deviceChannel: channel });
    const frame = await h.bridge.capture('dev1', ALLOWED, { sinceTimestampMs: 12_000 }, 'sess-1');
    expect(frame).toEqual({
      unchanged: true,
      displayId: 9,
      timestampMs: 12_345,
      width: 0,
      height: 0,
      jpegBase64: '',
      secure: false,
    });
    expect(call.mock.calls[0]![0].args.args).toMatchObject({ sinceTimestampMs: 12_000 });
  });

  it('omits sinceTimestampMs unless it is a positive finite integer', async () => {
    const { call, channel } = pluginResult({ unchanged: true, displayId: 9, timestampMs: 1 });
    const h = await makeHarness({ locateAdb: () => undefined, deviceChannel: channel });
    await h.bridge.capture('dev1', ALLOWED, { sinceTimestampMs: undefined }, 's1');
    await h.bridge.capture('dev1', ALLOWED, { sinceTimestampMs: 0 }, 's1');
    await h.bridge.capture('dev1', ALLOWED, { sinceTimestampMs: -5 }, 's1');
    await h.bridge.capture('dev1', ALLOWED, { sinceTimestampMs: 1.5 }, 's1');
    await h.bridge.capture('dev1', ALLOWED, { sinceTimestampMs: Number.NaN }, 's1');
    for (const callArgs of call.mock.calls) {
      expect(callArgs[0].args.args).not.toHaveProperty('sinceTimestampMs');
    }
  });

  it('forwards sinceTimestampMs over the direct NDJSON capture request and handles unchanged', async () => {
    const h = await makeHarness({ unchangedCapture: true });
    await h.bridge.start('dev1', ALLOWED);
    const frame = await h.bridge.capture('dev1', ALLOWED, { sinceTimestampMs: 9_000 });
    expect(frame).toMatchObject({ unchanged: true, displayId: 42, timestampMs: 999, width: 0, height: 0, jpegBase64: '', secure: false });
    const captureRequest = h.daemon.requests.find(message => message.op === 'capture');
    expect(captureRequest).toMatchObject({ sinceTimestampMs: 9_000 });
  });
});

// ---------------------------------------------------------------------------
// target selection + text / rotate / action
// ---------------------------------------------------------------------------

describe('T2Bridge target forwarding and text/rotate/action over NDJSON', () => {
  it('forwards target:"main" on every op and maps rotate dimensions', async () => {
    const h = await makeHarness();
    await h.bridge.start('dev1', ALLOWED);

    await h.bridge.launch('dev1', ALLOWED, { packageName: 'com.example.app', target: 'main' });
    await h.bridge.capture('dev1', ALLOWED, { target: 'main' });
    await h.bridge.tap('dev1', ALLOWED, { x: 1, y: 2, target: 'main' });
    await h.bridge.drag('dev1', ALLOWED, { points: [{ x: 1, y: 1 }, { x: 2, y: 2 }], target: 'main' });
    await h.bridge.key('dev1', ALLOWED, { keyCode: 4, target: 'main' });
    await h.bridge.text('dev1', ALLOWED, { text: 'hello', target: 'main' });
    const rotated = await h.bridge.rotate('dev1', ALLOWED, { target: 'main' });
    await h.bridge.action('dev1', ALLOWED, { name: 'quick_settings', target: 'main' });

    expect(rotated).toEqual({ displayId: 42, width: 1080, height: 2400 });
    for (const op of ['launch', 'capture', 'tap', 'drag', 'key', 'text', 'rotate', 'action']) {
      const request = h.daemon.requests.find(message => message.op === op);
      expect(request, op).toMatchObject({ target: 'main' });
    }
    const actionRequest = h.daemon.requests.find(message => message.op === 'action');
    expect(actionRequest).toMatchObject({ name: 'quick_settings' });
    const textRequest = h.daemon.requests.find(message => message.op === 'text');
    expect(textRequest).toMatchObject({ text: 'hello' });
  });

  it('omits target for the virtual default so older daemons keep their default', async () => {
    const h = await makeHarness();
    await h.bridge.start('dev1', ALLOWED);
    await h.bridge.tap('dev1', ALLOWED, { x: 3, y: 4 });
    await h.bridge.text('dev1', ALLOWED, { text: 'x' });
    const tap = h.daemon.requests.find(message => message.op === 'tap');
    const text = h.daemon.requests.find(message => message.op === 'text');
    expect(tap).not.toHaveProperty('target');
    expect(text).not.toHaveProperty('target');
  });

  it('validates target, text length and action name before touching the daemon', async () => {
    const h = await makeHarness();
    await expect(h.bridge.tap('dev1', ALLOWED, { x: 1, y: 1, target: 'side' as never }))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(h.bridge.text('dev1', ALLOWED, { text: '' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(h.bridge.text('dev1', ALLOWED, { text: 'a'.repeat(2_001) })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(h.bridge.action('dev1', ALLOWED, { name: 'nope' as never }))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(h.daemon.requests.some(message => message.op === 'text' || message.op === 'action')).toBe(false);
  });
});

describe('T2Bridge text/rotate/action plugin relay', () => {
  it('relays target main and the new ops on the fast timeout and maps rotate', async () => {
    const call = vi.fn(async (req: PluginCallRequest) => {
      const result = req.args.op === 'rotate'
        ? { displayId: 7, width: 960, height: 540 }
        : { ok: true };
      return { receipt: { outcome: { ok: true as const, result } } };
    });
    const h = await makeHarness({ locateAdb: () => undefined, deviceChannel: { call } });

    await h.bridge.text('dev1', ALLOWED, { text: 'hi', target: 'main' }, 'sess-1');
    const rotated = await h.bridge.rotate('dev1', ALLOWED, { target: 'main' }, 'sess-1');
    await h.bridge.action('dev1', ALLOWED, { name: 'notifications', target: 'main' }, 'sess-1');

    expect(rotated).toEqual({ displayId: 7, width: 960, height: 540 });
    const relayed = call.mock.calls.map(c => c[0]!.args);
    expect(relayed.map(args => args.op)).toEqual(['text', 'rotate', 'action']);
    expect(relayed[0]!.args).toEqual({ text: 'hi', target: 'main' });
    expect(relayed[1]!.args).toEqual({ target: 'main' });
    expect(relayed[2]!.args).toEqual({ name: 'notifications', target: 'main' });
    for (const c of call.mock.calls) expect(c[0]).toMatchObject({ sessionId: 'sess-1', deviceId: 'dev1', timeoutMs: 15_000 });
  });

  it('omits target on the relay for the virtual default', async () => {
    const { call, channel } = pluginResult({ ok: true });
    const h = await makeHarness({ locateAdb: () => undefined, deviceChannel: channel });
    await h.bridge.text('dev1', ALLOWED, { text: 'hi' }, 'sess-1');
    expect(call.mock.calls[0]![0].args.args).toEqual({ text: 'hi' });
  });
});
