import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { connect, createServer, type Server, type Socket } from 'node:net';
import {
  MediaHub,
  VIEWER_BACKPRESSURE_BYTES,
  attachTcpMediaSource,
  normalizeStreamStartArgs,
  normalizeVirtualScreenApps,
  Vs2Framer,
  type MediaInputMessage,
  type MediaSourceMeta,
  type MediaViewer,
} from './media-hub.js';
import { buildVs2Frame, VS2_FLAG_CONFIG, VS2_FLAG_DELTA, VS2_FLAG_KEY } from './vstream-wire.js';

const META: MediaSourceMeta = { width: 720, height: 1600, fps: 30, codec: 'avc1.42E01E' };

function frame(flags: number, seq = 1, payload: Buffer = Buffer.from(`nalu-${seq}`)): Buffer {
  return buildVs2Frame({ flags, streamId: 1, seq, ptsUs: BigInt(seq) * 33_000n }, payload);
}

class FakeSourceSocket extends EventEmitter {
  readonly sent: string[] = [];
  readonly closeCalls: Array<{ code?: number; reason?: string }> = [];
  send = vi.fn((data: string | Buffer) => { this.sent.push(String(data)); });
  close = vi.fn((code?: number, reason?: string) => {
    this.closeCalls.push({ code, reason });
    this.emit('close');
  });
}

class FakeInputSocket {
  readonly sent: string[] = [];
  readyState = 1;
  readonly close = vi.fn();
  send = vi.fn((data: string) => { this.sent.push(data); });
  on = vi.fn();
}

interface FakeViewer {
  viewer: MediaViewer;
  frames: Buffer[];
  states: Array<{ state: string; meta?: MediaSourceMeta }>;
  revoked: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  buffered: ReturnType<typeof vi.fn>;
}

function fakeViewer(bufferedAmount: number | (() => number) = 0): FakeViewer {
  const frames: Buffer[] = [];
  const states: Array<{ state: string; meta?: MediaSourceMeta }> = [];
  const buffered = vi.fn(typeof bufferedAmount === 'function' ? bufferedAmount : () => bufferedAmount);
  const revoked = vi.fn();
  const close = vi.fn();
  const viewer: MediaViewer = {
    send: (f: Buffer) => { frames.push(f); },
    bufferedAmount: buffered,
    onSourceState: (state, meta) => states.push({ state, meta }),
    onRevoked: revoked,
    close,
  };
  return { viewer, frames, states, revoked, close, buffered };
}

function fakeAuth() {
  const listeners = new Set<(id: string) => void>();
  return {
    auth: { onDeviceRevoked: (cb: (id: string) => void) => { listeners.add(cb); return () => listeners.delete(cb); } },
    emit: (id: string) => [...listeners].forEach(cb => cb(id)),
  };
}

describe('MediaHub fan-out', () => {
  let clock: number;
  let hub: MediaHub;

  beforeEach(() => {
    vi.useFakeTimers();
    clock = 1_000_000;
    hub = new MediaHub({ now: () => clock });
  });

  afterEach(() => {
    hub.dispose();
    vi.useRealTimers();
  });

  it('fans the exact same Buffer reference out to every viewer (zero-copy)', () => {
    const source = new FakeSourceSocket();
    hub.registerMediaSource('d1', 'virtual', META, source);
    const a = fakeViewer();
    const b = fakeViewer();
    hub.attachViewer('d1', 'virtual', a.viewer);
    hub.attachViewer('d1', 'virtual', b.viewer);

    const f = frame(VS2_FLAG_DELTA, 7);
    hub.pushFrame('d1', 'virtual', f);

    expect(a.frames).toHaveLength(1);
    expect(b.frames).toHaveLength(1);
    expect(a.frames[0]).toBe(f);
    expect(b.frames[0]).toBe(f);
  });

  it('ignores malformed frames and does not crash fan-out', () => {
    const source = new FakeSourceSocket();
    hub.registerMediaSource('d1', 'virtual', META, source);
    const v = fakeViewer();
    hub.attachViewer('d1', 'virtual', v.viewer);

    hub.pushFrame('d1', 'virtual', Buffer.from('not a vs2 frame'));
    hub.pushFrame('d1', 'virtual', frame(VS2_FLAG_DELTA, 1));
    expect(v.frames).toHaveLength(1);
  });

  it('tracks frame stats', () => {
    const source = new FakeSourceSocket();
    hub.registerMediaSource('d1', 'virtual', META, source);
    hub.pushFrame('d1', 'virtual', frame(VS2_FLAG_DELTA, 1));
    clock += 10;
    hub.pushFrame('d1', 'virtual', frame(VS2_FLAG_DELTA, 2));
    const stats = hub.getStats('d1', 'virtual')!;
    expect(stats.frames).toBe(2);
    expect(stats.lastFrameAt).toBe(clock);
    expect(stats.fps).toBeGreaterThan(0);
  });
});

describe('MediaHub late join and IDR coalescing', () => {
  let clock: number;
  let hub: MediaHub;

  beforeEach(() => {
    vi.useFakeTimers();
    clock = 5_000;
    hub = new MediaHub({ now: () => clock });
  });

  afterEach(() => { hub.dispose(); vi.useRealTimers(); });

  it('sends cached CONFIG immediately, reports live and requests an IDR', () => {
    const source = new FakeSourceSocket();
    hub.registerMediaSource('d1', 'virtual', META, source);
    const config = frame(VS2_FLAG_CONFIG, 0, Buffer.from('spspps'));
    hub.pushFrame('d1', 'virtual', config);

    const v = fakeViewer();
    hub.attachViewer('d1', 'virtual', v.viewer);

    expect(v.frames).toEqual([config]);
    expect(v.frames[0]).toBe(config);
    expect(v.states).toContainEqual({ state: 'live', meta: META });
    expect(source.sent).toContain(JSON.stringify({ t: 'idr' }));
  });

  it('coalesces IDR requests from viewers joining within 200ms', () => {
    const source = new FakeSourceSocket();
    hub.registerMediaSource('d1', 'virtual', META, source);
    hub.pushFrame('d1', 'virtual', frame(VS2_FLAG_CONFIG, 0));
    // Let the register-time IDR fall outside the coalesce window.
    clock += 201;
    source.sent.length = 0;

    hub.attachViewer('d1', 'virtual', fakeViewer().viewer);
    hub.attachViewer('d1', 'virtual', fakeViewer().viewer);
    hub.attachViewer('d1', 'virtual', fakeViewer().viewer);
    expect(source.sent.filter(s => s === JSON.stringify({ t: 'idr' }))).toHaveLength(1);

    clock += 201;
    hub.attachViewer('d1', 'virtual', fakeViewer().viewer);
    expect(source.sent.filter(s => s === JSON.stringify({ t: 'idr' }))).toHaveLength(2);
  });

  it('single-flights onStartRequested per device:target without a source', () => {
    const start = vi.fn<(deviceId: string, target: 'main' | 'virtual', hint: unknown) => Promise<void>>(() => Promise.resolve());
    const h = new MediaHub({ now: () => clock, onStartRequested: start });
    const v1 = fakeViewer();
    const v2 = fakeViewer();
    h.attachViewer('d9', 'main', v1.viewer);
    h.attachViewer('d9', 'main', v2.viewer);
    expect(start).toHaveBeenCalledTimes(1);
    expect(start.mock.calls[0]![0]).toBe('d9');
    expect(start.mock.calls[0]![1]).toBe('main');
    h.dispose();
  });

  it('reports a failed start to waiting viewers only, and ignores late failures after registration', async () => {
    const start = vi.fn(async () => { throw new Error('Wireless debugging unavailable'); });
    const h = new MediaHub({ onStartRequested: start });
    const a = fakeViewer();
    const b = fakeViewer();
    h.attachViewer('d1', 'main', a.viewer);
    h.attachViewer('d1', 'main', b.viewer);
    await vi.advanceTimersByTimeAsync(0);
    expect(start).toHaveBeenCalledTimes(1);
    expect(a.states).toEqual([{ state: 'unavailable' }]);
    expect(b.states).toEqual(a.states);

    const c = fakeViewer();
    h.attachViewer('d1', 'main', c.viewer);
    h.registerMediaSource('d1', 'main', META, new FakeSourceSocket());
    await vi.advanceTimersByTimeAsync(0);
    expect(start).toHaveBeenCalledTimes(2);
    expect(c.states).toEqual([{ state: 'live', meta: META }]);
    h.dispose();
  });
});

describe('MediaHub per-viewer backpressure', () => {
  let clock: number;
  let hub: MediaHub;

  beforeEach(() => {
    vi.useFakeTimers();
    clock = 9_000;
    hub = new MediaHub({ now: () => clock });
  });

  afterEach(() => { hub.dispose(); vi.useRealTimers(); });

  it('drops DELTA while buffered high, asks IDR and resumes after the next KEY', () => {
    const source = new FakeSourceSocket();
    hub.registerMediaSource('d1', 'virtual', META, source);
    const v = fakeViewer(() => 0);
    hub.attachViewer('d1', 'virtual', v.viewer);
    const high = fakeViewerBuffer(v, VIEWER_BACKPRESSURE_BYTES + 1);

    const delta1 = frame(VS2_FLAG_DELTA, 1);
    hub.pushFrame('d1', 'virtual', delta1);
    expect(v.frames).toHaveLength(0);
    expect(v.viewer.awaitingKey).toBe(true);
    expect(source.sent).toContain(JSON.stringify({ t: 'idr' }));
    expect(hub.getStats('d1', 'virtual')!.dropped).toBe(1);

    // Queue drained but the IDR has not arrived: keep dropping P frames.
    high(0);
    hub.pushFrame('d1', 'virtual', frame(VS2_FLAG_DELTA, 2));
    expect(v.frames).toHaveLength(0);

    // CONFIG always gets through even while congested.
    const config = frame(VS2_FLAG_CONFIG, 3);
    hub.pushFrame('d1', 'virtual', config);
    expect(v.frames).toEqual([config]);

    // The KEY clears the latch and is delivered.
    const key = frame(VS2_FLAG_KEY, 4);
    hub.pushFrame('d1', 'virtual', key);
    expect(v.frames).toContain(key);
    expect(v.viewer.awaitingKey).toBe(false);

    // Deltas flow again.
    const delta5 = frame(VS2_FLAG_DELTA, 5);
    hub.pushFrame('d1', 'virtual', delta5);
    expect(v.frames).toContain(delta5);
  });

  it('isolates backpressure between viewers', () => {
    const source = new FakeSourceSocket();
    hub.registerMediaSource('d1', 'virtual', META, source);
    const slow = fakeViewer(VIEWER_BACKPRESSURE_BYTES + 10);
    const fast = fakeViewer(0);
    hub.attachViewer('d1', 'virtual', slow.viewer);
    hub.attachViewer('d1', 'virtual', fast.viewer);

    const delta = frame(VS2_FLAG_DELTA, 1);
    hub.pushFrame('d1', 'virtual', delta);
    expect(slow.frames).toHaveLength(0);
    expect(fast.frames).toEqual([delta]);
  });
});

function fakeViewerBuffer(v: FakeViewer, value: number) {
  v.buffered.mockImplementation(() => value);
  return (next: number) => v.buffered.mockImplementation(() => next);
}

describe('MediaHub idle teardown', () => {
  let hub: MediaHub;

  beforeEach(() => {
    vi.useFakeTimers();
    hub = new MediaHub({ now: () => 1 });
  });

  afterEach(() => { hub.dispose(); vi.useRealTimers(); });

  it('stops the source after 2s with no viewers', () => {
    const source = new FakeSourceSocket();
    hub.registerMediaSource('d1', 'virtual', META, source);
    const detach = hub.attachViewer('d1', 'virtual', fakeViewer().viewer);
    detach();

    vi.advanceTimersByTime(1_999);
    expect(source.sent).not.toContain(JSON.stringify({ t: 'stop' }));
    expect(source.closeCalls).toHaveLength(0);

    vi.advanceTimersByTime(1);
    expect(source.sent).toContain(JSON.stringify({ t: 'stop' }));
    expect(source.closeCalls).toHaveLength(1);
    expect(source.closeCalls[0]?.code).toBe(1000);
    expect(hub.getStats('d1', 'virtual')).toBeUndefined();
  });

  it('cancels the idle timer on quick rejoin', () => {
    const source = new FakeSourceSocket();
    hub.registerMediaSource('d1', 'virtual', META, source);
    const detach = hub.attachViewer('d1', 'virtual', fakeViewer().viewer);
    detach();

    vi.advanceTimersByTime(1_000);
    hub.attachViewer('d1', 'virtual', fakeViewer().viewer);
    vi.advanceTimersByTime(5_000);

    expect(source.sent).not.toContain(JSON.stringify({ t: 'stop' }));
    expect(source.closeCalls).toHaveLength(0);
  });

  it('reclaims a late source after viewers left, even with viewers on the other target', () => {
    const detach = hub.attachViewer('d1', 'main', fakeViewer().viewer);
    detach();
    vi.advanceTimersByTime(2_000);
    const source = new FakeSourceSocket();
    hub.registerMediaSource('d1', 'main', META, source);
    hub.attachViewer('d1', 'virtual', fakeViewer().viewer);
    vi.advanceTimersByTime(2_000);
    expect(source.closeCalls).toHaveLength(1);
  });

  it('detach is idempotent', () => {
    hub.registerMediaSource('d1', 'virtual', META, new FakeSourceSocket());
    const detach = hub.attachViewer('d1', 'virtual', fakeViewer().viewer);
    detach();
    expect(() => detach()).not.toThrow();
  });
});

describe('MediaHub single-target switch', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('closes the previous target source and notifies its viewers lost', () => {
    const hub = new MediaHub();
    const virtualSocket = new FakeSourceSocket();
    hub.registerMediaSource('d1', 'virtual', META, virtualSocket);
    const virtualViewer = fakeViewer();
    hub.attachViewer('d1', 'virtual', virtualViewer.viewer);

    const mainSocket = new FakeSourceSocket();
    hub.registerMediaSource('d1', 'main', { width: 1080, height: 2400 }, mainSocket);

    expect(virtualSocket.closeCalls).toHaveLength(1);
    expect(virtualSocket.closeCalls[0]?.reason).toContain('switch');
    expect(virtualViewer.states).toContainEqual({ state: 'lost', meta: undefined });

    // New target fans out independently.
    const mainViewer = fakeViewer();
    hub.attachViewer('d1', 'main', mainViewer.viewer);
    const f = frame(VS2_FLAG_DELTA, 1);
    hub.pushFrame('d1', 'main', f);
    expect(mainViewer.frames).toEqual([f]);
    expect(hub.getStats('d1', 'virtual')).toBeUndefined();
    hub.dispose();
  });
});

describe('MediaHub source close', () => {
  it('notifies viewers lost and clears the cached CONFIG', () => {
    const hub = new MediaHub();
    const source = new FakeSourceSocket();
    hub.registerMediaSource('d1', 'virtual', META, source);
    hub.pushFrame('d1', 'virtual', frame(VS2_FLAG_CONFIG, 0));
    const v = fakeViewer();
    hub.attachViewer('d1', 'virtual', v.viewer);
    expect(hub.cachedConfig('d1', 'virtual')).not.toBeNull();

    source.emit('close');

    expect(v.states).toContainEqual({ state: 'lost', meta: undefined });
    expect(hub.cachedConfig('d1', 'virtual')).toBeNull();
    hub.dispose();
  });

  it('ignores a late close from a replaced socket so the new source survives', () => {
    const hub = new MediaHub();
    const oldSocket = new FakeSourceSocket();
    hub.registerMediaSource('d1', 'virtual', META, oldSocket);
    const v = fakeViewer();
    hub.attachViewer('d1', 'virtual', v.viewer);

    const newSocket = new FakeSourceSocket();
    hub.registerMediaSource('d1', 'virtual', META, newSocket);
    // The old socket's close event arrives after the replacement is active.
    oldSocket.emit('close');

    const f = frame(VS2_FLAG_DELTA, 9);
    hub.pushFrame('d1', 'virtual', f);
    expect(v.frames).toContain(f);
    expect(hub.getStats('d1', 'virtual')?.frames).toBe(1);

    newSocket.emit('close');
    expect(hub.getStats('d1', 'virtual')).toBeUndefined();
    hub.dispose();
  });
});

describe('MediaHub input fast lane', () => {
  it('sends pointer and key events and reports success', () => {
    const hub = new MediaHub();
    const input = new FakeInputSocket();
    hub.registerInputSocket('d1', input);

    const pointer: MediaInputMessage = { op: 'pointer', target: 'virtual', phase: 'down', x: 120, y: 340 };
    expect(hub.sendInput('d1', pointer)).toBe(true);
    expect(JSON.parse(input.sent[0]!)).toEqual(pointer);

    expect(hub.sendInput('d1', { op: 'key', target: 'main', keyCode: 3 })).toBe(true);
    expect(JSON.parse(input.sent[1]!)).toEqual({ op: 'key', target: 'main', keyCode: 3 });
    expect(hub.isInputConnected('d1')).toBe(true);
    hub.dispose();
  });

  it('returns false when no socket is registered', () => {
    const hub = new MediaHub();
    expect(hub.sendInput('missing', { op: 'key', target: 'virtual', keyCode: 4 })).toBe(false);
    hub.dispose();
  });

  it('returns false for a non-open or throwing socket', () => {
    const hub = new MediaHub();
    const closing = new FakeInputSocket();
    closing.readyState = 2;
    hub.registerInputSocket('d1', closing);
    expect(hub.sendInput('d1', { op: 'key', target: 'virtual', keyCode: 4 })).toBe(false);

    const throwing = new FakeInputSocket();
    throwing.send.mockImplementation(() => { throw new Error('gone'); });
    hub.registerInputSocket('d2', throwing);
    expect(hub.sendInput('d2', { op: 'key', target: 'virtual', keyCode: 4 })).toBe(false);
    hub.dispose();
  });
});

describe('MediaHub teardownDevice on revoke', () => {
  it('closes media/input sockets and closes viewers with 4403', () => {
    const hub = new MediaHub();
    const media = new FakeSourceSocket();
    const input = new FakeInputSocket();
    hub.registerMediaSource('d1', 'virtual', META, media);
    hub.registerInputSocket('d1', input);
    const v = fakeViewer();
    hub.attachViewer('d1', 'virtual', v.viewer);

    hub.teardownDevice('d1');

    expect(media.closeCalls[0]?.code).toBe(4403);
    expect(input.close).toHaveBeenCalledWith(4403, expect.any(String));
    expect(v.revoked).toHaveBeenCalledTimes(1);
    expect(v.close).toHaveBeenCalledWith(4403, expect.any(String));
    expect(hub.viewerCount('d1', 'virtual')).toBe(0);
    expect(hub.isInputConnected('d1')).toBe(false);
  });

  it('is wired to auth.onDeviceRevoked when auth is provided', () => {
    const { auth, emit } = fakeAuth();
    const hub = new MediaHub({ auth });
    const media = new FakeSourceSocket();
    hub.registerMediaSource('d1', 'virtual', META, media);

    emit('d1');
    expect(media.closeCalls[0]?.code).toBe(4403);

    // Other devices are untouched.
    const other = new FakeSourceSocket();
    hub.registerMediaSource('d2', 'virtual', META, other);
    emit('d1');
    expect(other.closeCalls).toHaveLength(0);
    hub.dispose();
  });
});

describe('Vs2Framer', () => {
  it('reassembles frames split across chunks and coalesced chunks', () => {
    const f1 = buildVs2Frame({ flags: VS2_FLAG_KEY, seq: 1 }, Buffer.from('aaa'));
    const f2 = buildVs2Frame({ flags: VS2_FLAG_DELTA, seq: 2 }, Buffer.from('bbbbbb'));
    const wire = Buffer.concat([f1, f2]);
    const framer = new Vs2Framer();

    expect(framer.push(wire.subarray(0, 10))).toHaveLength(0);
    const rest1 = framer.push(wire.subarray(10, f1.length + 2));
    expect(rest1).toHaveLength(1);
    const rest2 = framer.push(wire.subarray(f1.length + 2));
    expect(rest2).toHaveLength(1);
    expect(rest1[0]!.equals(f1)).toBe(true);
    expect(rest2[0]!.equals(f2)).toBe(true);
  });
});

describe('attachTcpMediaSource (Path B)', () => {
  function startFakeDaemon(onConnection: (socket: Socket) => void): Promise<{ server: Server; port: number }> {
    return new Promise(resolve => {
      const server = createServer(socket => onConnection(socket));
      server.listen(0, '127.0.0.1', () => resolve({ server, port: (server.address() as { port: number }).port }));
    });
  }

  it('sends the JSON media handshake, reads the ok line, and feeds framed VS2 into the hub', async () => {
    const hub = new MediaHub();
    let receivedHandshake: Record<string, unknown> | undefined;
    const { server, port } = await startFakeDaemon(socket => {
      let pending = '';
      socket.on('data', function onData(chunk: Buffer) {
        pending += chunk.toString('utf8');
        const newline = pending.indexOf('\n');
        if (newline < 0) return;
        receivedHandshake = JSON.parse(pending.slice(0, newline)) as Record<string, unknown>;
        socket.removeListener('data', onData);
        socket.write(`${JSON.stringify({ ok: true, streamId: 1, target: 'virtual', codec: 'avc', width: 720, height: 1600, fps: 30 })}\n`);
        socket.write(frame(VS2_FLAG_CONFIG, 0, Buffer.from('sps')));
        socket.write(frame(VS2_FLAG_KEY, 1, Buffer.from('idr')));
      });
    });

    const socket = await new Promise<Socket>((resolve, reject) => {
      const s = connect(port, '127.0.0.1', () => resolve(s));
      s.on('error', reject);
    });
    const viewer = fakeViewer();
    hub.attachViewer('d1', 'virtual', viewer.viewer);
    const attachment = attachTcpMediaSource(hub, socket, { deviceId: 'd1', target: 'virtual', token: 'tok', meta: META });

    await vi.waitFor(() => expect(viewer.frames.length).toBe(2));
    expect(receivedHandshake).toMatchObject({ op: 'media', token: 'tok', target: 'virtual' });
    expect(viewer.frames[0]!.equals(frame(VS2_FLAG_CONFIG, 0, Buffer.from('sps')))).toBe(true);
    attachment.close();
    socket.destroy();
    await new Promise(resolve => server.close(resolve));
    hub.dispose();
  });
});

describe('vstream normalization helpers', () => {
  it('normalizes app lists from several payload shapes and dedupes', () => {
    expect(normalizeVirtualScreenApps({ apps: [{ packageName: 'a', label: 'A' }, { package: 'b', name: 'B' }, { packageName: 'a' }] }))
      .toEqual([{ packageName: 'a', label: 'A' }, { packageName: 'b', label: 'B' }]);
    expect(normalizeVirtualScreenApps([{ packageName: 'c' }])).toEqual([{ packageName: 'c', label: 'c' }]);
    expect(normalizeVirtualScreenApps({ list: [{ packageName: 'd', label: 'D' }] })).toEqual([{ packageName: 'd', label: 'D' }]);
  });

  it('validates and flattens stream args', () => {
    expect(normalizeStreamStartArgs({ target: 'main', fps: 30, bitrate: 1_500_000 }, 'main'))
      .toMatchObject({ target: 'main', fps: 30, bitrate: 1_500_000 });
    expect(() => normalizeStreamStartArgs({ fps: 0 }, 'virtual')).toThrow(/fps/);
    expect(() => normalizeStreamStartArgs({ bitrate: 5 }, 'virtual')).toThrow(/bitrate/);
  });
});
