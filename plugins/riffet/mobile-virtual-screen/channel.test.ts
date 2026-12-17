import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  PluginChannelContext,
  PluginChannelSocket,
  PluginHost,
  PluginVirtualDisplayFrame,
  PluginVirtualDisplayHost,
  PluginVirtualDisplayStatus,
} from '@riffet/plugin-api';
import { virtualScreenChannel } from './channel.js';
import { BACKPRESSURE_BYTES, CHANNEL_ID } from './protocol.js';

/*
 * The channel pump and inbound whitelist, driven with a fake socket and fake virtual-display host. Timers are
 * faked so frame cadence and cleanup are deterministic; every async pump step is flushed explicitly.
 */

const SESSION_ID = 'sess-1';

const runningStatus: PluginVirtualDisplayStatus = {
  deviceId: 'dev-1',
  adbState: 'ready',
  dexReady: true,
  running: true,
  displayId: 42,
  width: 540,
  height: 960,
  dpi: 420,
};

const stoppedStatus: PluginVirtualDisplayStatus = {
  deviceId: 'dev-1',
  adbState: 'ready',
  dexReady: true,
  running: false,
};

const frame: PluginVirtualDisplayFrame = {
  deviceId: 'dev-1',
  displayId: 42,
  width: 540,
  height: 960,
  jpegBase64: 'QUJD',
  timestampMs: 12_345,
  secure: false,
};

type MockFn = ReturnType<typeof vi.fn>;

interface FakeVD {
  status: MockFn;
  capture: MockFn;
  launch: MockFn;
  tap: MockFn;
  drag: MockFn;
  key: MockFn;
  stop: MockFn;
}

interface FakeSocket extends PluginChannelSocket {
  readonly sent: string[];
  sendSpy: MockFn;
  closeSpy: MockFn;
  setBuffered: (n: number) => void;
}

function fakeSocket(initialBuffered = 0): FakeSocket {
  const sent: string[] = [];
  let buffered = initialBuffered;
  const socket: FakeSocket = {
    sent,
    bufferedAmount: 0,
    send: vi.fn((data: string | Uint8Array) => {
      sent.push(typeof data === 'string' ? data : new TextDecoder().decode(data));
    }),
    close: vi.fn(),
    sendSpy: undefined as unknown as MockFn,
    closeSpy: undefined as unknown as MockFn,
    setBuffered: (n: number) => { buffered = n; },
  };
  Object.defineProperty(socket, 'bufferedAmount', { configurable: true, get: () => buffered });
  socket.sendSpy = socket.send as MockFn;
  socket.closeSpy = socket.close as MockFn;
  return socket;
}

function fakeVirtualDisplay(overrides: Partial<Record<keyof FakeVD, MockFn>> = {}): FakeVD {
  return {
    status: overrides.status ?? vi.fn(async () => runningStatus),
    capture: overrides.capture ?? vi.fn(async () => frame),
    launch: overrides.launch ?? vi.fn(async () => ({ deviceId: 'dev-1', displayId: 42, packageName: 'com.android.settings' })),
    tap: overrides.tap ?? vi.fn(async () => undefined),
    drag: overrides.drag ?? vi.fn(async () => undefined),
    key: overrides.key ?? vi.fn(async () => undefined),
    stop: overrides.stop ?? vi.fn(async () => undefined),
  };
}

function hostWith(virtualDisplay: FakeVD | undefined): PluginHost {
  const devices = virtualDisplay
    ? { listForSession: () => [], virtualDisplay: virtualDisplay as unknown as PluginVirtualDisplayHost }
    : { listForSession: () => [] };
  return { devices } as unknown as PluginHost;
}

type OpenedHandler = { message: (data: string | Uint8Array, binary?: boolean) => void };

function openChannel(vd: FakeVD | undefined, socket: PluginChannelSocket, signal: AbortSignal): OpenedHandler {
  const context: PluginChannelContext = { sessionId: SESSION_ID, projectId: 'proj-1', signal };
  const handler = virtualScreenChannel(hostWith(vd), { frameIntervalMs: 330, idleIntervalMs: 2000 }).open(context, socket);
  if (!handler?.message) throw new Error('channel did not return a message handler');
  const rawMessage = handler.message.bind(handler);
  return { message: (data, binary) => rawMessage(data, binary ?? false) };
}

/** Drains the promise chain a pump or message action leaves behind. */
async function flushMicrotasks(ticks = 20): Promise<void> {
  for (let i = 0; i < ticks; i += 1) await Promise.resolve();
}

function sentMessages(socket: FakeSocket): Record<string, unknown>[] {
  return socket.sent.map(raw => JSON.parse(raw) as Record<string, unknown>);
}

describe('mobile-virtual-screen channel', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends status first, then a frame with the wire shape', async () => {
    const vd = fakeVirtualDisplay();
    const socket = fakeSocket();
    const ac = new AbortController();
    openChannel(vd, socket, ac.signal);

    await flushMicrotasks();

    expect(vd.status).toHaveBeenCalledWith(SESSION_ID);
    const messages = sentMessages(socket);
    expect(messages[0]).toEqual({ type: 'status', ...runningStatus });
    expect(messages[1]).toEqual({
      type: 'frame',
      displayId: 42,
      width: 540,
      height: 960,
      jpegBase64: 'QUJD',
      secure: false,
      timestampMs: 12_345,
    });
    expect(vd.capture).toHaveBeenCalledWith(SESSION_ID, { maxEdge: 960, quality: 72 });
    ac.abort();
  });

  it('pushes frames at the fast cadence while running', async () => {
    const vd = fakeVirtualDisplay();
    const socket = fakeSocket();
    const ac = new AbortController();
    openChannel(vd, socket, ac.signal);
    await flushMicrotasks();
    expect(vd.capture).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(330);
    expect(vd.capture).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(330);
    expect(vd.capture).toHaveBeenCalledTimes(3);
    ac.abort();
  });

  it('drops frames under backpressure and resumes when the queue drains', async () => {
    const vd = fakeVirtualDisplay();
    const socket = fakeSocket(BACKPRESSURE_BYTES + 1);
    const ac = new AbortController();
    openChannel(vd, socket, ac.signal);
    await flushMicrotasks();

    // Initial tick: status goes out but the oversized queue skips capture.
    expect(vd.capture).not.toHaveBeenCalled();
    expect(sentMessages(socket).some(m => m.type === 'frame')).toBe(false);

    // Still backed up on the next tick: another skip.
    await vi.advanceTimersByTimeAsync(330);
    expect(vd.capture).not.toHaveBeenCalled();

    socket.setBuffered(0);
    await vi.advanceTimersByTimeAsync(330);
    expect(vd.capture).toHaveBeenCalledTimes(1);
    expect(sentMessages(socket).some(m => m.type === 'frame')).toBe(true);
    ac.abort();
  });

  it('polls status slowly when the display is stopped and does not capture', async () => {
    const vd = fakeVirtualDisplay({ status: vi.fn(async () => stoppedStatus) });
    const socket = fakeSocket();
    const ac = new AbortController();
    openChannel(vd, socket, ac.signal);
    await flushMicrotasks();

    expect(vd.capture).not.toHaveBeenCalled();
    expect(vd.status).toHaveBeenCalledTimes(1);

    // Fast interval must not re-probe; the idle cadence is 2000 ms.
    await vi.advanceTimersByTimeAsync(330);
    expect(vd.status).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_700); // 2030 ms total
    expect(vd.status).toHaveBeenCalledTimes(2);
    expect(vd.capture).not.toHaveBeenCalled();
    ac.abort();
  });

  it('re-probes status periodically while running to notice an external stop', async () => {
    const vd = fakeVirtualDisplay();
    const socket = fakeSocket();
    const ac = new AbortController();
    openChannel(vd, socket, ac.signal);
    await flushMicrotasks();
    expect(vd.status).toHaveBeenCalledTimes(1);

    // STATUS_PROBE_FRAMES = 6 frame ticks; the probe happens on the 7th pump.
    for (let i = 0; i < 6; i += 1) await vi.advanceTimersByTimeAsync(330);
    expect(vd.status).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(330);
    expect(vd.status).toHaveBeenCalledTimes(2);
    ac.abort();
  });

  it('handles tap, drag, key, launch and stop messages', async () => {
    const vd = fakeVirtualDisplay();
    const socket = fakeSocket();
    const ac = new AbortController();
    const handler = openChannel(vd, socket, ac.signal);
    await flushMicrotasks();
    socket.sent.length = 0;

    handler.message!(JSON.stringify({ type: 'tap', x: 500, y: 999 }));
    handler.message!(JSON.stringify({ type: 'drag', points: [{ x: 1, y: 2 }, { x: 3, y: 4 }], durationMs: 300 }));
    handler.message!(JSON.stringify({ type: 'key', keyCode: 4 }));
    handler.message!(JSON.stringify({ type: 'launch', packageName: 'com.android.settings' }));
    handler.message!(JSON.stringify({ type: 'stop' }));
    await flushMicrotasks();

    expect(vd.tap).toHaveBeenCalledWith(SESSION_ID, { x: 500, y: 999 });
    expect(vd.drag).toHaveBeenCalledWith(SESSION_ID, {
      points: [{ x: 1, y: 2 }, { x: 3, y: 4 }],
      durationMs: 300,
    });
    expect(vd.key).toHaveBeenCalledWith(SESSION_ID, { keyCode: 4 });
    expect(vd.launch).toHaveBeenCalledWith(SESSION_ID, { packageName: 'com.android.settings' });
    expect(vd.stop).toHaveBeenCalledWith(SESSION_ID);
    // Launch and stop force a fresh status push on top of the initial probe.
    expect(vd.status.mock.calls.length).toBeGreaterThanOrEqual(3);
    ac.abort();
  });

  it('defaults drag duration and rejects malformed inbound messages without touching the host', async () => {
    const vd = fakeVirtualDisplay();
    const socket = fakeSocket();
    const ac = new AbortController();
    const handler = openChannel(vd, socket, ac.signal);
    await flushMicrotasks();
    socket.sent.length = 0;

    handler.message!(JSON.stringify({ type: 'drag', points: [{ x: 0, y: 0 }] }));
    await flushMicrotasks();
    expect(vd.drag).toHaveBeenCalledWith(SESSION_ID, { points: [{ x: 0, y: 0 }], durationMs: 300 });

    const invalid: Array<[string, string]> = [
      ['{not json', 'INVALID_JSON'],
      [JSON.stringify({ type: 'tap', x: -1, y: 500 }), 'INVALID_COORDINATES'],
      [JSON.stringify({ type: 'tap', x: 1000, y: 500 }), 'INVALID_COORDINATES'],
      [JSON.stringify({ type: 'tap', x: 500, y: 1.5 }), 'INVALID_COORDINATES'],
      [JSON.stringify({ type: 'drag', points: [] }), 'INVALID_DRAG'],
      [JSON.stringify({ type: 'drag', points: [{ x: 500, y: 500 }], durationMs: -1 }), 'INVALID_DURATION'],
      [JSON.stringify({ type: 'key', keyCode: -3 }), 'INVALID_KEY_CODE'],
      [JSON.stringify({ type: 'key', keyCode: 1001 }), 'INVALID_KEY_CODE'],
      [JSON.stringify({ type: 'launch', packageName: 'not a package' }), 'INVALID_PACKAGE'],
      [JSON.stringify({ type: 'launch', packageName: 'com.' }), 'INVALID_PACKAGE'],
      [JSON.stringify({ type: 'nope' }), 'UNKNOWN_MESSAGE'],
    ];
    for (const [raw] of invalid) handler.message!(raw);
    // Binary frames are outside this protocol and ignored.
    handler.message!(new Uint8Array([1, 2, 3]), true);
    // Extra fields on a valid stop are tolerated.
    handler.message!(JSON.stringify({ type: 'stop', extra: true }));

    await flushMicrotasks();
    const errors = sentMessages(socket).filter(m => m.type === 'error');
    expect(errors.map(e => e.code)).toEqual(invalid.map(([, code]) => code));
    expect(vd.stop).toHaveBeenCalledTimes(1);
    expect(vd.tap).toHaveBeenCalledTimes(0);
    expect(vd.key).toHaveBeenCalledTimes(0);
    expect(vd.launch).toHaveBeenCalledTimes(0);
    ac.abort();
  });

  it('isolates host failures: an error frame goes out and later actions still run', async () => {
    const vd = fakeVirtualDisplay({
      tap: vi.fn(async () => { throw Object.assign(new Error('device refused'), { code: 'DEVICE_NOT_ALLOWED' }); }),
    });
    const socket = fakeSocket();
    const ac = new AbortController();
    const handler = openChannel(vd, socket, ac.signal);
    await flushMicrotasks();
    socket.sent.length = 0;

    handler.message!(JSON.stringify({ type: 'tap', x: 1, y: 1 }));
    await flushMicrotasks();
    expect(sentMessages(socket)).toContainEqual({ type: 'error', code: 'DEVICE_NOT_ALLOWED', message: 'device refused' });

    // The chain survived: a following key is still dispatched.
    handler.message!(JSON.stringify({ type: 'key', keyCode: 4 }));
    await flushMicrotasks();
    expect(vd.key).toHaveBeenCalledWith(SESSION_ID, { keyCode: 4 });

    // A capture failure is reported but the pump keeps scheduling.
    vd.capture.mockRejectedValueOnce(new Error('capture broke'));
    await vi.advanceTimersByTimeAsync(330);
    expect(sentMessages(socket).some(m => m.type === 'error' && m.code === 'CAPTURE_FAILED')).toBe(true);
    await vi.advanceTimersByTimeAsync(330);
    expect(vd.capture).toHaveBeenCalledTimes(3); // initial + failed tick + recovery tick
    ac.abort();
  });

  it('orders actions per connection so a drag cannot overtake an earlier tap', async () => {
    const order: string[] = [];
    const vd = fakeVirtualDisplay({
      tap: vi.fn(async () => {
        order.push('tap-start');
        await new Promise(resolve => setTimeout(resolve, 10));
        order.push('tap-end');
      }),
      drag: vi.fn(async () => { order.push('drag'); }),
    });
    const socket = fakeSocket();
    const ac = new AbortController();
    const handler = openChannel(vd, socket, ac.signal);
    await flushMicrotasks();

    handler.message!(JSON.stringify({ type: 'tap', x: 1, y: 1 }));
    handler.message!(JSON.stringify({ type: 'drag', points: [{ x: 1, y: 1 }, { x: 2, y: 2 }] }));
    await vi.advanceTimersByTimeAsync(50);
    await flushMicrotasks();
    expect(order).toEqual(['tap-start', 'tap-end', 'drag']);
    ac.abort();
  });

  it('clears the timer and stops pumping when the context aborts', async () => {
    const vd = fakeVirtualDisplay();
    const socket = fakeSocket();
    const ac = new AbortController();
    openChannel(vd, socket, ac.signal);
    await flushMicrotasks();
    expect(vd.capture).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);

    ac.abort();
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(10_000);
    await flushMicrotasks();
    expect(vd.capture).toHaveBeenCalledTimes(1);
  });

  it('answers with a synthetic no-adb status when the host lacks virtualDisplay', async () => {
    const socket = fakeSocket();
    const ac = new AbortController();
    const handler = openChannel(undefined, socket, ac.signal);
    await flushMicrotasks();

    expect(sentMessages(socket)[0]).toMatchObject({ type: 'status', adbState: 'no-adb', running: false });
    handler.message!(JSON.stringify({ type: 'stop' }));
    await flushMicrotasks();
    expect(sentMessages(socket).some(m => m.type === 'error' && m.code === 'VIRTUAL_SCREEN_FAILED')).toBe(true);
    ac.abort();
  });

  it('keeps the channel id aligned with the manifest', () => {
    expect(CHANNEL_ID).toBe('riffet.mobile-virtual-screen/live');
  });
});
