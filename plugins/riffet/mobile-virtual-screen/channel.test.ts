import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VIRTUAL_SCREEN_BUDGET } from '@riffet/contracts';
import type {
  PluginChannelContext,
  PluginChannelSocket,
  PluginDeviceCallResult,
  PluginHost,
  PluginVstreamCallbacks,
  PluginVirtualDisplayApp,
  PluginVirtualDisplayFrame,
  PluginVirtualDisplayHost,
  PluginVirtualDisplayStatus,
} from '@riffet/plugin-api';
import { virtualScreenChannel } from './channel.js';
import {
  BACKPRESSURE_BYTES,
  CHANNEL_ID,
  FRAME_INTERVAL_MS,
  IDLE_INTERVAL_MS,
  POST_ACTION_KICK_MS,
  STATIC_INTERVAL_MS,
  VS2_FLAG_CONFIG,
  VS2_HEADER_BYTES,
  VS2_MAGIC,
  VS2_VERSION,
  decodeBinaryFrame,
} from './protocol.js';

const A11Y_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);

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
  jpegBase64: 'QUJD', // base64 for bytes [65, 66, 67]
  timestampMs: 12_345,
  secure: false,
};

const unchangedFrame: PluginVirtualDisplayFrame = {
  deviceId: 'dev-1',
  displayId: 42,
  width: 0,
  height: 0,
  jpegBase64: '',
  timestampMs: 12_345,
  secure: false,
  unchanged: true,
};

type MockFn = ReturnType<typeof vi.fn>;

interface FakeVD {
  status: MockFn;
  capture: MockFn;
  launch: MockFn;
  tap: MockFn;
  drag: MockFn;
  key: MockFn;
  text: MockFn;
  rotate: MockFn;
  action: MockFn;
  stop: MockFn;
  stream: MockFn;
  pointer: MockFn;
  listApps: MockFn;
}

/** Build one VS2 binary frame for channel forwarding tests. */
function vs2Frame(payload: Uint8Array = new Uint8Array([0x67, 0x42, 0xe0, 0x1e]), flags = 0): Uint8Array {
  const out = new Uint8Array(VS2_HEADER_BYTES + payload.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, VS2_MAGIC, false);
  view.setUint8(4, VS2_VERSION);
  view.setUint8(5, flags);
  view.setUint32(8, 1, false);
  view.setBigUint64(12, 123_456n, false);
  view.setUint32(20, payload.byteLength, false);
  out.set(payload, VS2_HEADER_BYTES);
  return out;
}

interface FakeStream {
  stream: MockFn;
  detach: MockFn;
  requestIdr: MockFn;
  callbacks: PluginVstreamCallbacks | undefined;
}

/** A `virtualDisplay.stream` mock that captures its callbacks for state/frame emission. */
function fakeStream(): FakeStream {
  const fake: FakeStream = {
    detach: vi.fn(),
    requestIdr: vi.fn(),
    callbacks: undefined,
    stream: vi.fn(async (_sessionId: string, _req: unknown, cb: PluginVstreamCallbacks) => {
      fake.callbacks = cb;
      return { detach: fake.detach, requestIdr: fake.requestIdr };
    }),
  };
  return fake;
}

interface FakeSocket extends PluginChannelSocket {
  readonly sent: string[];
  readonly binary: Uint8Array[];
  sendSpy: MockFn;
  closeSpy: MockFn;
  setBuffered: (n: number) => void;
}

function fakeSocket(initialBuffered = 0): FakeSocket {
  const sent: string[] = [];
  const binary: Uint8Array[] = [];
  let buffered = initialBuffered;
  const socket: FakeSocket = {
    sent,
    binary,
    bufferedAmount: 0,
    send: vi.fn((data: string | Uint8Array) => {
      if (typeof data === 'string') sent.push(data);
      else binary.push(data);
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
    capture: overrides.capture ?? vi.fn(async (_, request) => request.target === 'main' ? { ...frame, displayId: 0 } : frame),
    launch: overrides.launch ?? vi.fn(async () => ({ deviceId: 'dev-1', displayId: 42, packageName: 'com.android.settings' })),
    tap: overrides.tap ?? vi.fn(async () => undefined),
    drag: overrides.drag ?? vi.fn(async () => undefined),
    key: overrides.key ?? vi.fn(async () => undefined),
    text: overrides.text ?? vi.fn(async () => undefined),
    rotate: overrides.rotate ?? vi.fn(async () => ({ displayId: 42, width: 960, height: 540 })),
    action: overrides.action ?? vi.fn(async () => undefined),
    stop: overrides.stop ?? vi.fn(async () => undefined),
    stream: overrides.stream ?? vi.fn(async () => ({ detach: vi.fn(), requestIdr: vi.fn() })),
    pointer: overrides.pointer ?? vi.fn(async () => true),
    listApps: overrides.listApps ?? vi.fn(async (): Promise<PluginVirtualDisplayApp[]> => []),
  };
}

interface FakeHostOptions {
  devices?: Array<Record<string, unknown>>;
  invokePlugin?: MockFn;
}

function hostWith(virtualDisplay: FakeVD | undefined, hostOptions: FakeHostOptions = {}): PluginHost {
  const devices = virtualDisplay
    ? {
        listForSession: () => hostOptions.devices ?? [],
        ...(hostOptions.invokePlugin ? { invokePlugin: hostOptions.invokePlugin } : {}),
        virtualDisplay: virtualDisplay as unknown as PluginVirtualDisplayHost,
      }
    : {
        listForSession: () => hostOptions.devices ?? [],
        ...(hostOptions.invokePlugin ? { invokePlugin: hostOptions.invokePlugin } : {}),
      };
  return { devices } as unknown as PluginHost;
}

type OpenedHandler = { message: (data: string | Uint8Array, binary?: boolean) => void };

function openChannel(vd: FakeVD | undefined, socket: PluginChannelSocket, signal: AbortSignal, hostOptions: FakeHostOptions = {}): OpenedHandler {
  const context: PluginChannelContext = { sessionId: SESSION_ID, projectId: 'proj-1', signal };
  const handler = virtualScreenChannel(hostWith(vd, hostOptions), {
    frameIntervalMs: FRAME_INTERVAL_MS,
    staticIntervalMs: STATIC_INTERVAL_MS,
    idleIntervalMs: 2000,
    kickDelayMs: POST_ACTION_KICK_MS,
  }).open(context, socket);
  if (!handler?.message) throw new Error('channel did not return a message handler');
  const rawMessage = handler.message.bind(handler);
  return { message: (data, binary) => rawMessage(data, binary ?? false) };
}

/** Drains the promise chain a pump or message action leaves behind. */
async function flushMicrotasks(ticks = 30): Promise<void> {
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

  it('sends status first, then one binary frame with the shared codec and tuned capture args', async () => {
    const vd = fakeVirtualDisplay();
    const socket = fakeSocket();
    const ac = new AbortController();
    openChannel(vd, socket, ac.signal);

    await flushMicrotasks();

    expect(vd.status).toHaveBeenCalledWith(SESSION_ID);
    const messages = sentMessages(socket);
    expect(messages[0]).toEqual({
      type: 'status', ...runningStatus, target: 'virtual', mainTransport: 'daemon',
    });
    // The first capture has no watermark and uses the tuned edge/quality defaults.
    expect(vd.capture).toHaveBeenCalledWith(SESSION_ID, { maxEdge: 640, quality: 58, target: 'virtual' });

    expect(socket.binary).toHaveLength(1);
    const decoded = decodeBinaryFrame(socket.binary[0]!);
    expect(decoded).toMatchObject({ displayId: 42, width: 540, height: 960, timestampMs: 12_345, secure: false });
    expect([...decoded.jpegBytes]).toEqual([65, 66, 67]);
    ac.abort();
  });

  it('pushes frames at the active cadence while running', async () => {
    const vd = fakeVirtualDisplay();
    const socket = fakeSocket();
    const ac = new AbortController();
    openChannel(vd, socket, ac.signal);
    await flushMicrotasks();
    expect(vd.capture).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(FRAME_INTERVAL_MS);
    expect(vd.capture).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(FRAME_INTERVAL_MS);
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
    expect(socket.binary).toHaveLength(0);

    // Still backed up on the next tick: another skip.
    await vi.advanceTimersByTimeAsync(FRAME_INTERVAL_MS);
    expect(vd.capture).not.toHaveBeenCalled();

    socket.setBuffered(0);
    await vi.advanceTimersByTimeAsync(FRAME_INTERVAL_MS);
    expect(vd.capture).toHaveBeenCalledTimes(1);
    expect(socket.binary).toHaveLength(1);
    ac.abort();
  });

  it('polls status slowly when the display is stopped and no main transport exists', async () => {
    // adb not ready and no accessibility device -> main is unavailable, so the default stays virtual standby.
    const stoppedNoAdb: PluginVirtualDisplayStatus = { ...stoppedStatus, adbState: 'no-adb' };
    const vd = fakeVirtualDisplay({ status: vi.fn(async () => stoppedNoAdb) });
    const socket = fakeSocket();
    const ac = new AbortController();
    openChannel(vd, socket, ac.signal);
    await flushMicrotasks();

    expect(vd.capture).not.toHaveBeenCalled();
    expect(vd.status).toHaveBeenCalledTimes(1);
    expect(sentMessages(socket).at(-1)).toMatchObject({ target: 'virtual', mainTransport: 'none' });

    // The active interval must not re-probe; the idle cadence is 2000 ms.
    await vi.advanceTimersByTimeAsync(FRAME_INTERVAL_MS);
    expect(vd.status).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_910); // 2000 ms total
    expect(vd.status).toHaveBeenCalledTimes(2);
    expect(vd.capture).not.toHaveBeenCalled();
    ac.abort();
  });

  it('does not re-probe status periodically while healthy, but re-probes after a capture failure', async () => {
    const vd = fakeVirtualDisplay();
    const socket = fakeSocket();
    const ac = new AbortController();
    openChannel(vd, socket, ac.signal);
    await flushMicrotasks();
    expect(vd.status).toHaveBeenCalledTimes(1);

    // Many healthy frame ticks pass without any status probe (the old every-6-frames probe is gone).
    for (let i = 0; i < 20; i += 1) await vi.advanceTimersByTimeAsync(FRAME_INTERVAL_MS);
    expect(vd.status).toHaveBeenCalledTimes(1);

    // A failed capture triggers one status re-probe to notice an external stop.
    vd.capture.mockRejectedValueOnce(new Error('capture broke'));
    await vi.advanceTimersByTimeAsync(FRAME_INTERVAL_MS);
    expect(sentMessages(socket).some(m => m.type === 'error' && m.code === 'CAPTURE_FAILED')).toBe(true);
    expect(vd.status.mock.calls.length).toBeGreaterThanOrEqual(2);
    ac.abort();
  });

  it('handles tap, drag, key, launch and stop messages', async () => {
    const vd = fakeVirtualDisplay();
    const socket = fakeSocket();
    const ac = new AbortController();
    const handler = openChannel(vd, socket, ac.signal);
    await flushMicrotasks();
    socket.sent.length = 0;
    socket.binary.length = 0;

    handler.message!(JSON.stringify({ type: 'tap', x: 500, y: 999 }));
    handler.message!(JSON.stringify({ type: 'drag', points: [{ x: 1, y: 2 }, { x: 3, y: 4 }], durationMs: 300 }));
    handler.message!(JSON.stringify({ type: 'key', keyCode: 4 }));
    handler.message!(JSON.stringify({ type: 'launch', packageName: 'com.android.settings' }));
    handler.message!(JSON.stringify({ type: 'stop' }));
    await flushMicrotasks();

    expect(vd.tap).toHaveBeenCalledWith(SESSION_ID, { x: 500, y: 999, target: 'virtual' });
    expect(vd.drag).toHaveBeenCalledWith(SESSION_ID, {
      points: [{ x: 1, y: 2 }, { x: 3, y: 4 }],
      durationMs: 300,
      target: 'virtual',
    });
    expect(vd.key).toHaveBeenCalledWith(SESSION_ID, { keyCode: 4, target: 'virtual' });
    expect(vd.launch).toHaveBeenCalledWith(SESSION_ID, { packageName: 'com.android.settings', target: 'virtual' });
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
    expect(vd.drag).toHaveBeenCalledWith(SESSION_ID, { points: [{ x: 0, y: 0 }], durationMs: 300, target: 'virtual' });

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
      [JSON.stringify({ type: 'viewport', maxEdge: 100 }), 'INVALID_VIEWPORT'],
      [JSON.stringify({ type: 'viewport', maxEdge: 1200 }), 'INVALID_VIEWPORT'],
      [JSON.stringify({ type: 'nope' }), 'UNKNOWN_MESSAGE'],
    ];
    for (const [raw] of invalid) handler.message!(raw);
    // Binary frames are outside this control protocol and ignored.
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

    // The chain survived: a following key is still dispatched and kicks the pump at 40 ms.
    handler.message!(JSON.stringify({ type: 'key', keyCode: 4 }));
    await flushMicrotasks();
    expect(vd.key).toHaveBeenCalledWith(SESSION_ID, { keyCode: 4, target: 'virtual' });

    // The kick fires the next capture at 40 ms; make it fail once and assert the error + reprobe.
    vd.capture.mockRejectedValueOnce(new Error('capture broke'));
    await vi.advanceTimersByTimeAsync(POST_ACTION_KICK_MS);
    expect(sentMessages(socket).some(m => m.type === 'error' && m.code === 'CAPTURE_FAILED')).toBe(true);

    // The following healthy tick recovers.
    await vi.advanceTimersByTimeAsync(FRAME_INTERVAL_MS);
    expect(vd.capture).toHaveBeenCalledTimes(3); // initial + failed kick tick + recovery tick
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
    handler.message!(JSON.stringify({ type: 'drag', points: [{ x: 1, y: 2 }, { x: 2, y: 2 }] }));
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

  it('skips unchanged frames, sends the watermark, and backs off after five static frames', async () => {
    const capture = vi.fn()
      .mockResolvedValueOnce(frame)
      .mockResolvedValue(unchangedFrame);
    const vd = fakeVirtualDisplay({ capture });
    const socket = fakeSocket();
    const ac = new AbortController();
    openChannel(vd, socket, ac.signal);
    await flushMicrotasks();

    expect(socket.binary).toHaveLength(1);
    expect(capture.mock.calls[0]![1]).toEqual({ maxEdge: 640, quality: 58, target: 'virtual' });

    // Five consecutive unchanged captures stay on the fast cadence for the first four.
    for (let i = 0; i < 5; i += 1) await vi.advanceTimersByTimeAsync(FRAME_INTERVAL_MS);
    expect(capture).toHaveBeenCalledTimes(6);
    expect(socket.binary).toHaveLength(1); // unchanged frames are never sent
    // Every capture after the first carries the last delivered timestamp as the watermark.
    for (const call of capture.mock.calls.slice(1)) {
      expect(call[1]).toMatchObject({ sinceTimestampMs: 12_345 });
    }

    // The fifth unchanged frame switched the target interval to 450 ms.
    await vi.advanceTimersByTimeAsync(FRAME_INTERVAL_MS); // only 90 ms after the 450 ms deadline setup
    expect(capture).toHaveBeenCalledTimes(6);
    await vi.advanceTimersByTimeAsync(STATIC_INTERVAL_MS - FRAME_INTERVAL_MS + 10);
    expect(capture).toHaveBeenCalledTimes(7);
    ac.abort();
  });

  it('snaps back to the fast cadence when a changed frame arrives after static backoff', async () => {
    const capture = vi.fn()
      .mockResolvedValueOnce(frame)
      .mockResolvedValueOnce(unchangedFrame)
      .mockResolvedValueOnce(unchangedFrame)
      .mockResolvedValueOnce(unchangedFrame)
      .mockResolvedValueOnce(unchangedFrame)
      .mockResolvedValueOnce(unchangedFrame)
      .mockResolvedValueOnce({ ...frame, timestampMs: 20_000 })
      .mockResolvedValue(frame);
    const vd = fakeVirtualDisplay({ capture });
    const socket = fakeSocket();
    const ac = new AbortController();
    openChannel(vd, socket, ac.signal);
    await flushMicrotasks();

    for (let i = 0; i < 5; i += 1) await vi.advanceTimersByTimeAsync(FRAME_INTERVAL_MS);
    expect(capture).toHaveBeenCalledTimes(6); // five unchanged
    // Wait out the static interval to reach the changed frame.
    await vi.advanceTimersByTimeAsync(STATIC_INTERVAL_MS + 10);
    expect(capture).toHaveBeenCalledTimes(7);
    expect(socket.binary).toHaveLength(2); // the changed frame is delivered
    // The changed frame resets the streak, so the next tick uses 90 ms again.
    const callsBefore = capture.mock.calls.length;
    await vi.advanceTimersByTimeAsync(FRAME_INTERVAL_MS);
    expect(capture.mock.calls.length).toBe(callsBefore + 1);
    ac.abort();
  });

  it('kicks the pump to 40 ms after a tap instead of waiting out the full interval', async () => {
    const vd = fakeVirtualDisplay();
    const socket = fakeSocket();
    const ac = new AbortController();
    const handler = openChannel(vd, socket, ac.signal);
    await flushMicrotasks();
    expect(captureCount(vd)).toBe(1);

    handler.message!(JSON.stringify({ type: 'tap', x: 10, y: 10 }));
    await flushMicrotasks();
    // Only 40 ms elapsed: the kick timer fires well before the normal 90 ms interval.
    await vi.advanceTimersByTimeAsync(POST_ACTION_KICK_MS);
    expect(captureCount(vd)).toBe(2);
    ac.abort();
  });

  it('honors a kick that arrives while a capture is in flight', async () => {
    let resolveCapture: (value: PluginVirtualDisplayFrame) => void = () => undefined;
    const capture = vi.fn(() => new Promise<PluginVirtualDisplayFrame>(resolve => { resolveCapture = resolve; }));
    const vd = fakeVirtualDisplay({ capture });
    const socket = fakeSocket();
    const ac = new AbortController();
    const handler = openChannel(vd, socket, ac.signal);
    await flushMicrotasks();
    expect(capture).toHaveBeenCalledTimes(1); // pump is parked on the pending capture

    handler.message!(JSON.stringify({ type: 'tap', x: 10, y: 10 }));
    await flushMicrotasks(); // tap completes and kicks while pumping

    resolveCapture!(frame);
    await flushMicrotasks(); // pump finishes and honors kickPending → 40 ms timer

    await vi.advanceTimersByTimeAsync(POST_ACTION_KICK_MS);
    expect(capture).toHaveBeenCalledTimes(2);
    ac.abort();
  });

  it('updates the capture edge from valid viewport messages and rejects out-of-range values', async () => {
    const vd = fakeVirtualDisplay();
    const socket = fakeSocket();
    const ac = new AbortController();
    const handler = openChannel(vd, socket, ac.signal);
    await flushMicrotasks();

    handler.message!(JSON.stringify({ type: 'viewport', maxEdge: 448 }));
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(FRAME_INTERVAL_MS);
    expect(vd.capture.mock.calls[1]![1]).toMatchObject({ maxEdge: 448 });

    socket.sent.length = 0;
    handler.message!(JSON.stringify({ type: 'viewport', maxEdge: 200 }));
    await flushMicrotasks();
    expect(sentMessages(socket).some(m => m.type === 'error' && m.code === 'INVALID_VIEWPORT')).toBe(true);
    // The rejected viewport did not change the edge.
    await vi.advanceTimersByTimeAsync(FRAME_INTERVAL_MS);
    expect(vd.capture.mock.calls[2]![1]).toMatchObject({ maxEdge: 448 });
    ac.abort();
  });

  // -------------------------------------------------------------------------
  // Dual mode: default selection, switching, and main-tier daemon routing
  // -------------------------------------------------------------------------

  it('defaults to virtual while the display is running', async () => {
    const vd = fakeVirtualDisplay();
    const socket = fakeSocket();
    const ac = new AbortController();
    openChannel(vd, socket, ac.signal);
    await flushMicrotasks();
    expect(vd.capture.mock.calls[0]![1]).toMatchObject({ target: 'virtual' });
    expect(sentMessages(socket).at(-1)).toMatchObject({ target: 'virtual', mainTransport: 'daemon' });
    ac.abort();
  });

  it('defaults to main daemon when the virtual display is stopped but adb is ready', async () => {
    const vd = fakeVirtualDisplay({ status: vi.fn(async () => stoppedStatus) });
    const socket = fakeSocket();
    const ac = new AbortController();
    openChannel(vd, socket, ac.signal);
    await flushMicrotasks();

    expect(vd.capture.mock.calls[0]![1]).toMatchObject({ target: 'main' });
    expect(sentMessages(socket).at(-1)).toMatchObject({ target: 'main', mainTransport: 'daemon' });
    ac.abort();
  });

  it('stays on virtual standby when neither adb nor an accessibility device backs main', async () => {
    const stoppedNoAdb: PluginVirtualDisplayStatus = { ...stoppedStatus, adbState: 'no-adb' };
    const vd = fakeVirtualDisplay({ status: vi.fn(async () => stoppedNoAdb) });
    const socket = fakeSocket();
    const ac = new AbortController();
    openChannel(vd, socket, ac.signal);
    await flushMicrotasks();
    expect(vd.capture).not.toHaveBeenCalled();
    expect(sentMessages(socket).at(-1)).toMatchObject({ target: 'virtual', mainTransport: 'none' });
    ac.abort();
  });

  it('restores main before the first probe resolves even with a running virtual display', async () => {
    const vd = fakeVirtualDisplay();
    const socket = fakeSocket();
    const ac = new AbortController();
    const handler = openChannel(vd, socket, ac.signal);
    handler.message(JSON.stringify({ type: 'mode', target: 'main' }));
    await flushMicrotasks();
    expect(sentMessages(socket)).toEqual([
      { type: 'status', ...runningStatus, target: 'main', mainTransport: 'daemon' },
    ]);
    expect(vd.capture.mock.calls.map(call => call[1].target)).toEqual(['main']);
    expect(decodeBinaryFrame(socket.binary[0]!).displayId).toBe(0);
    ac.abort();
  });

  it('switches mode immediately, clears the watermark, kicks a frame, and routes ops by target', async () => {
    const vd = fakeVirtualDisplay();
    const socket = fakeSocket();
    const ac = new AbortController();
    const handler = openChannel(vd, socket, ac.signal);
    await flushMicrotasks();
    expect(vd.capture).toHaveBeenCalledTimes(1);

    // Switch to main: status echoes the new mode and the next capture drops the virtual watermark.
    handler.message!(JSON.stringify({ type: 'mode', target: 'main' }));
    await flushMicrotasks();
    expect(sentMessages(socket).at(-1)).toMatchObject({ target: 'main', mainTransport: 'daemon' });
    await vi.advanceTimersByTimeAsync(POST_ACTION_KICK_MS);
    expect(vd.capture).toHaveBeenCalledTimes(2);
    expect(vd.capture.mock.calls[1]![1]).toEqual({ maxEdge: 640, quality: 58, target: 'main' });

    handler.message!(JSON.stringify({ type: 'tap', x: 11, y: 22 }));
    handler.message!(JSON.stringify({ type: 'key', keyCode: 4 }));
    await flushMicrotasks();
    expect(vd.tap).toHaveBeenCalledWith(SESSION_ID, { x: 11, y: 22, target: 'main' });
    expect(vd.key).toHaveBeenCalledWith(SESSION_ID, { keyCode: 4, target: 'main' });

    // Back to virtual: the watermark is forgotten so the first frame is unconditional again.
    handler.message!(JSON.stringify({ type: 'mode', target: 'virtual' }));
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(POST_ACTION_KICK_MS);
    const virtualCall = vd.capture.mock.calls.at(-1)![1] as Record<string, unknown>;
    expect(virtualCall).toMatchObject({ target: 'virtual' });
    expect(virtualCall).not.toHaveProperty('sinceTimestampMs');
    ac.abort();
  });

  it('dispatches text, rotate and action through the daemon with the target and kicks a frame', async () => {
    const vd = fakeVirtualDisplay();
    const socket = fakeSocket();
    const ac = new AbortController();
    const handler = openChannel(vd, socket, ac.signal);
    await flushMicrotasks();
    expect(vd.capture).toHaveBeenCalledTimes(1);

    handler.message!(JSON.stringify({ type: 'text', text: 'hello' }));
    handler.message!(JSON.stringify({ type: 'action', name: 'notifications' }));
    handler.message!(JSON.stringify({ type: 'rotate' }));
    await flushMicrotasks();

    expect(vd.text).toHaveBeenCalledWith(SESSION_ID, { text: 'hello', target: 'virtual' });
    expect(vd.action).toHaveBeenCalledWith(SESSION_ID, { name: 'notifications', target: 'virtual' });
    expect(vd.rotate).toHaveBeenCalledWith(SESSION_ID, { target: 'virtual' });
    // Rotate re-probes status to learn the new dimensions.
    expect(vd.status.mock.calls.length).toBeGreaterThanOrEqual(2);

    // The actions kicked a prompt capture.
    await vi.advanceTimersByTimeAsync(POST_ACTION_KICK_MS);
    expect(vd.capture.mock.calls.length).toBeGreaterThanOrEqual(2);
    ac.abort();
  });

  it('answers ping synchronously with captureMs/fps and resets watermark on viewport change', async () => {
    let clock = 1_000;
    const vd = fakeVirtualDisplay({
      capture: vi.fn(async () => {
        clock += 45;
        return { ...frame, timestampMs: 9_001 };
      }),
    });
    const socket = fakeSocket();
    const ac = new AbortController();
    const handler = virtualScreenChannel(hostWith(vd), {
      frameIntervalMs: FRAME_INTERVAL_MS,
      staticIntervalMs: STATIC_INTERVAL_MS,
      idleIntervalMs: 2000,
      kickDelayMs: POST_ACTION_KICK_MS,
      now: () => clock,
    }).open({ sessionId: SESSION_ID, projectId: 'proj-1', signal: ac.signal }, socket)!;
    await flushMicrotasks();

    handler.message!(JSON.stringify({ type: 'ping', sentAt: 420.5 }), false);
    const pong = socket.sent.map(raw => JSON.parse(raw) as Record<string, unknown>).find(msg => msg.type === 'pong');
    expect(pong).toMatchObject({ type: 'pong', sentAt: 420.5, captureMs: 45 });
    expect(typeof pong?.fps).toBe('number');

    // Changing viewport resets the watermark so the next capture requests a fresh frame at the new edge.
    handler.message!(JSON.stringify({ type: 'viewport', maxEdge: 768 }), false);
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(POST_ACTION_KICK_MS);
    const call = vd.capture.mock.calls.at(-1)![1] as Record<string, unknown>;
    expect(call).toMatchObject({ maxEdge: 768 });
    expect(call).not.toHaveProperty('sinceTimestampMs');
    ac.abort();
  });

  // -------------------------------------------------------------------------
  // Main Tier B: screen-agent accessibility fallback
  // -------------------------------------------------------------------------

  const screenAgentDevice = {
    id: 'dev-a', name: 'Accessibility Phone', platform: 'android', online: true, allowControl: true,
    mobilePlugins: [{ id: 'riffet.mobile.screen-agent', name: 'Screen Agent', version: '1', enabled: true, permissions: [] }],
  };

  function accessibilityHost(): { invokePlugin: MockFn } {
    const invokePlugin = vi.fn(async (req: { op: string }) => {
      if (req.op === 'capture_frame') {
        return {
          ok: true, deviceId: 'dev-a',
          result: { width: 1080, height: 2400, timestampMs: 777, jpegBase64: Buffer.from(A11Y_JPEG).toString('base64') },
        } satisfies PluginDeviceCallResult;
      }
      return { ok: true, deviceId: 'dev-a', result: {} } satisfies PluginDeviceCallResult;
    });
    return { invokePlugin };
  }

  it('uses the screen-agent fallback for main capture and sends the exact uploaded JPEG bytes', async () => {
    const stoppedNoAdb: PluginVirtualDisplayStatus = { ...stoppedStatus, adbState: 'no-adb' };
    const vd = fakeVirtualDisplay({ status: vi.fn(async () => stoppedNoAdb) });
    const { invokePlugin } = accessibilityHost();
    const socket = fakeSocket();
    const ac = new AbortController();
    openChannel(vd, socket, ac.signal, { devices: [screenAgentDevice], invokePlugin });
    await flushMicrotasks();

    expect(sentMessages(socket).at(-1)).toMatchObject({ target: 'main', mainTransport: 'accessibility' });
    expect(invokePlugin).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: 'riffet.mobile.screen-agent', op: 'capture_frame', args: { preview: true, maxEdge: 640 }, signal: ac.signal,
    }));
    expect(socket.binary).toHaveLength(1);
    const decoded = decodeBinaryFrame(socket.binary[0]!);
    expect(decoded).toMatchObject({ width: 1080, height: 2400, timestampMs: 777 });
    expect([...decoded.jpegBytes]).toEqual([...A11Y_JPEG]);

    // Gentler 350 ms cadence: no second frame at 90 ms, one after 350 ms.
    expect(invokePlugin.mock.calls.filter(c => c[0].op === 'capture_frame')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(FRAME_INTERVAL_MS);
    expect(invokePlugin.mock.calls.filter(c => c[0].op === 'capture_frame')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(350 - FRAME_INTERVAL_MS + 10);
    expect(invokePlugin.mock.calls.filter(c => c[0].op === 'capture_frame')).toHaveLength(2);

    ac.abort();
  });

  it('maps main gestures, keys, actions, text and launch to screen-agent ops', async () => {
    const stoppedNoAdb: PluginVirtualDisplayStatus = { ...stoppedStatus, adbState: 'no-adb' };
    const vd = fakeVirtualDisplay({ status: vi.fn(async () => stoppedNoAdb) });
    const { invokePlugin } = accessibilityHost();
    const socket = fakeSocket();
    const ac = new AbortController();
    const handler = openChannel(vd, socket, ac.signal, { devices: [screenAgentDevice], invokePlugin });
    await flushMicrotasks();
    invokePlugin.mockClear();

    handler.message!(JSON.stringify({ type: 'tap', x: 100, y: 200 }));
    handler.message!(JSON.stringify({ type: 'drag', points: [{ x: 1, y: 2 }, { x: 3, y: 4 }], durationMs: 120 }));
    handler.message!(JSON.stringify({ type: 'key', keyCode: 4 }));
    handler.message!(JSON.stringify({ type: 'key', keyCode: 3 }));
    handler.message!(JSON.stringify({ type: 'key', keyCode: 187 }));
    handler.message!(JSON.stringify({ type: 'action', name: 'notifications' }));
    handler.message!(JSON.stringify({ type: 'action', name: 'quick_settings' }));
    handler.message!(JSON.stringify({ type: 'text', text: 'hello' }));
    handler.message!(JSON.stringify({ type: 'launch', packageName: 'com.android.settings' }));
    await flushMicrotasks(200);

    const requests = invokePlugin.mock.calls.map(call => call[0] as { op: string; args: Record<string, unknown>; deviceId: string; pluginId: string });
    const argsOf = (op: string): Record<string, unknown>[] =>
      requests.filter(r => r.op === op).map(r => r.args);
    expect(requests.some(r => r.pluginId === 'riffet.mobile.screen-agent' && r.deviceId === 'dev-a')).toBe(true);
    expect(argsOf('act_gestures')).toContainEqual({
      gestures: [{ type: 'tap', point: { x: 100, y: 200 } }], observeAfter: false, settleMode: 'none',
    });
    expect(argsOf('act_gestures')).toContainEqual({
      gestures: [{ type: 'arc_drag', from: { x: 1, y: 2 }, to: { x: 3, y: 4 }, arcHeight: 0, durationMs: 120 }],
      observeAfter: false, settleMode: 'none',
    });
    expect(argsOf('act')).toContainEqual({ steps: [{ action: 'back' }], observe: false });
    expect(argsOf('act')).toContainEqual({ steps: [{ action: 'home' }], observe: false });
    expect(argsOf('act')).toContainEqual({ steps: [{ action: 'recents' }], observe: false });
    expect(argsOf('act')).toContainEqual({ steps: [{ action: 'notifications' }], observe: false });
    expect(argsOf('act')).toContainEqual({ steps: [{ action: 'quick_settings' }], observe: false });
    expect(argsOf('act')).toContainEqual({ steps: [{ action: 'type', text: 'hello' }], observe: false });
    expect(argsOf('launch')).toContainEqual({ packageName: 'com.android.settings' });

    // Accessibility actions do not touch the daemon host.
    expect(vd.tap).not.toHaveBeenCalled();
    expect(vd.key).not.toHaveBeenCalled();
    ac.abort();
  });

  it.each([
    { ...screenAgentDevice, online: false },
    { ...screenAgentDevice, mobilePlugins: [{ ...screenAgentDevice.mobilePlugins[0]!, enabled: false }] },
    { ...screenAgentDevice, mobilePlugins: [{ ...screenAgentDevice.mobilePlugins[0]!, active: false }] },
  ])('does not select accessibility when the device or plugin is inactive (%#)', async device => {
    const stoppedNoAdb: PluginVirtualDisplayStatus = { ...stoppedStatus, adbState: 'no-adb' };
    const vd = fakeVirtualDisplay({ status: vi.fn(async () => stoppedNoAdb) });
    const invokePlugin = vi.fn();
    const socket = fakeSocket();
    const ac = new AbortController();
    openChannel(vd, socket, ac.signal, { devices: [device], invokePlugin });
    await flushMicrotasks();
    expect(sentMessages(socket).at(-1)).toMatchObject({ mainTransport: 'none', target: 'virtual' });
    expect(invokePlugin).not.toHaveBeenCalled();
    ac.abort();
  });

  // -------------------------------------------------------------------------
  // Wave 2: VS2 H.264 push integration, pointer fast lane, app list, old-APK fallback
  // -------------------------------------------------------------------------

  /** Open a channel, settle the initial JPEG pump, switch to avc and wait for the stream attach. */
  async function openAvcStream(vstream: FakeStream, hostOptions: FakeHostOptions = {}): Promise<{
    handler: OpenedHandler; socket: FakeSocket; ac: AbortController; vd: FakeVD;
  }> {
    const vd = fakeVirtualDisplay({ stream: vstream.stream });
    const socket = fakeSocket();
    const ac = new AbortController();
    const handler = openChannel(vd, socket, ac.signal, hostOptions);
    await flushMicrotasks();
    socket.sent.length = 0;
    socket.binary.length = 0;

    handler.message!(JSON.stringify({ type: 'watch', codec: 'avc' }));
    await vi.advanceTimersByTimeAsync(POST_ACTION_KICK_MS);
    await flushMicrotasks();
    expect(vstream.stream).toHaveBeenCalledTimes(1);
    return { handler, socket, ac, vd };
  }

  it('attaches VS2 for avc with tuned params, forwards frames zero-copy, reports media-info/FPS and pauses JPEG', async () => {
    const vstream = fakeStream();
    const { handler, socket, ac, vd } = await openAvcStream(vstream);

    expect(vstream.stream.mock.calls[0]![0]).toBe(SESSION_ID);
    expect(vstream.stream.mock.calls[0]![1]).toMatchObject({
      target: 'virtual', maxEdge: 640, fps: 30, bitrate: 1_500_000,
    });

    vstream.callbacks!.onState('live', { width: 540, height: 960, fps: 30 });
    await flushMicrotasks();
    expect(sentMessages(socket)).toContainEqual({
      type: 'media-info', codec: 'avc', width: 540, height: 960, fps: 30,
    });

    const bytes = vs2Frame(new Uint8Array([0x65, 0x88]), 0x02);
    vstream.callbacks!.onFrame(bytes);
    expect(socket.binary).toHaveLength(1);
    expect(socket.binary[0]).toBe(bytes); // exact reference: zero-copy forwarding

    handler.message!(JSON.stringify({ type: 'ping', sentAt: 1 }));
    const pong = sentMessages(socket).find(message => message.type === 'pong');
    expect(pong?.fps).toBeGreaterThan(0);
    expect(pong).not.toHaveProperty('captureMs'); // push path clears pull RTT smoothing

    handler.message!(JSON.stringify({ type: 'idr' }));
    expect(vstream.requestIdr).toHaveBeenCalledTimes(1);

    // The pump is parked: long timer advances must not trigger more JPEG captures.
    const capturesAfterAttach = vd.capture.mock.calls.length;
    await vi.advanceTimersByTimeAsync(FRAME_INTERVAL_MS * 6);
    expect(vd.capture.mock.calls.length).toBe(capturesAfterAttach);

    ac.abort();
    expect(vstream.detach).toHaveBeenCalledTimes(1);
  });

  it.each(['unavailable', 'lost'] as const)('falls back to JPEG after %s, sends media-info jpeg and never re-attaches', async (state) => {
    const vstream = fakeStream();
    const { socket, ac, vd } = await openAvcStream(vstream);

    vstream.callbacks!.onState(state);
    await flushMicrotasks();
    expect(sentMessages(socket).some(message => message.type === 'media-info' && message.codec === 'jpeg')).toBe(true);
    expect(vstream.detach).toHaveBeenCalledTimes(1);

    // The state callback kicked the pump; JPEG capture resumes after the kick delay.
    await vi.advanceTimersByTimeAsync(POST_ACTION_KICK_MS);
    expect(vd.capture.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(socket.binary.length).toBeGreaterThanOrEqual(1);

    // The failed target is latched: no attach loop across several JPEG cadences.
    await vi.advanceTimersByTimeAsync(FRAME_INTERVAL_MS * 5);
    expect(vstream.stream).toHaveBeenCalledTimes(1);

    ac.abort();
  });

  it('recovers from CONFIG without a keyframe, surfaces failed JPEG capture and backs off until recovery', async () => {
    const vstream = fakeStream();
    const { socket, ac, vd } = await openAvcStream(vstream);
    const before = vd.capture.mock.calls.length;
    vstream.callbacks!.onState('live');
    vstream.callbacks!.onFrame(vs2Frame(undefined, VS2_FLAG_CONFIG));
    vd.capture.mockRejectedValueOnce(new Error('Wireless debugging unavailable'));
    await vi.advanceTimersByTimeAsync(VIRTUAL_SCREEN_BUDGET.firstFrameTimeoutMs);
    expect(vstream.detach).toHaveBeenCalledTimes(1);
    expect(sentMessages(socket)).toContainEqual({ type: 'media-info', codec: 'jpeg' });
    expect(sentMessages(socket)).toContainEqual({
      type: 'error', code: 'CAPTURE_FAILED', message: 'Wireless debugging unavailable',
    });
    await vi.advanceTimersByTimeAsync(IDLE_INTERVAL_MS - POST_ACTION_KICK_MS - 1);
    expect(vd.capture).toHaveBeenCalledTimes(before + 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(decodeBinaryFrame(socket.binary.at(-1)!)).toMatchObject({ displayId: 42 });
    expect(vstream.stream).toHaveBeenCalledTimes(1);
    ac.abort();
  });

  it('closes the socket with 4403 when the stream is revoked', async () => {
    const vstream = fakeStream();
    const { socket, ac } = await openAvcStream(vstream);

    vstream.callbacks!.onState('revoked');
    expect(socket.closeSpy).toHaveBeenCalledWith(4403, 'Device control revoked');
    expect(vstream.detach).toHaveBeenCalledTimes(1);
    ac.abort();
  });

  it('detaches the stream on watch jpeg and resumes the JPEG pump without re-attaching', async () => {
    const vstream = fakeStream();
    const { handler, socket, ac, vd } = await openAvcStream(vstream);
    expect(vstream.detach).not.toHaveBeenCalled();

    handler.message!(JSON.stringify({ type: 'watch', codec: 'jpeg' }));
    await flushMicrotasks();
    expect(vstream.detach).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(POST_ACTION_KICK_MS);
    expect(vd.capture.mock.calls.length).toBeGreaterThan(1);
    expect(socket.binary.length).toBeGreaterThanOrEqual(1);
    expect(vstream.stream).toHaveBeenCalledTimes(1);
    ac.abort();
  });

  it('detaches on mode/rotate/stop and re-attaches with the new target', async () => {
    const vstream = fakeStream();
    const { handler, ac } = await openAvcStream(vstream);
    expect(vstream.stream.mock.calls[0]![1]).toMatchObject({ target: 'virtual' });

    // Mode switch detaches the old handle and the kicked pump attaches for main.
    handler.message!(JSON.stringify({ type: 'mode', target: 'main' }));
    await vi.advanceTimersByTimeAsync(POST_ACTION_KICK_MS);
    await flushMicrotasks();
    expect(vstream.detach).toHaveBeenCalledTimes(1);
    expect(vstream.stream).toHaveBeenCalledTimes(2);
    expect(vstream.stream.mock.calls[1]![1]).toMatchObject({ target: 'main' });

    // Rotate detaches before re-issuing the rotate RPC; the next kick re-attaches.
    handler.message!(JSON.stringify({ type: 'rotate' }));
    await flushMicrotasks();
    expect(vstream.detach).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(POST_ACTION_KICK_MS);
    await flushMicrotasks();
    expect(vstream.stream).toHaveBeenCalledTimes(3);

    // Stop detaches immediately while the chained stop RPC runs.
    handler.message!(JSON.stringify({ type: 'stop' }));
    await flushMicrotasks();
    expect(vstream.detach).toHaveBeenCalledTimes(3);
    ac.abort();
  });

  it('forwards pointer events on the fast lane without waiting behind a slow launch', async () => {
    const pointer = vi.fn(async () => true);
    let resolveLaunch: (value: unknown) => void = () => undefined;
    const launch = vi.fn(() => new Promise(resolve => { resolveLaunch = resolve; }));
    const vd = fakeVirtualDisplay({ pointer, launch });
    const socket = fakeSocket();
    const ac = new AbortController();
    const handler = openChannel(vd, socket, ac.signal);
    await flushMicrotasks();

    handler.message!(JSON.stringify({ type: 'launch', packageName: 'com.example.app' }));
    handler.message!(JSON.stringify({ type: 'pointer', phase: 'down', x: 120, y: 340 }));
    handler.message!(JSON.stringify({ type: 'pointer', phase: 'move', x: 130, y: 350 }));
    handler.message!(JSON.stringify({ type: 'pointer', phase: 'up', x: 140, y: 360 }));
    await flushMicrotasks(60);

    // Pointer calls went out even though the launch promise is still pending.
    expect(pointer).toHaveBeenCalledTimes(3);
    expect(pointer).toHaveBeenNthCalledWith(1, SESSION_ID, { target: 'virtual', phase: 'down', x: 120, y: 340 });
    expect(pointer).toHaveBeenNthCalledWith(2, SESSION_ID, { target: 'virtual', phase: 'move', x: 130, y: 350 });
    expect(pointer).toHaveBeenNthCalledWith(3, SESSION_ID, { target: 'virtual', phase: 'up', x: 140, y: 360 });

    resolveLaunch!(undefined);
    await flushMicrotasks();
    ac.abort();
  });

  it('does not use the pointer fast lane on the accessibility transport', async () => {
    const stoppedNoAdb: PluginVirtualDisplayStatus = { ...stoppedStatus, adbState: 'no-adb' };
    const pointer = vi.fn(async () => true);
    const vd = fakeVirtualDisplay({ status: vi.fn(async () => stoppedNoAdb), pointer });
    const { invokePlugin } = accessibilityHost();
    const socket = fakeSocket();
    const ac = new AbortController();
    const handler = openChannel(vd, socket, ac.signal, { devices: [screenAgentDevice], invokePlugin });
    await flushMicrotasks();
    expect(sentMessages(socket).at(-1)).toMatchObject({ mainTransport: 'accessibility' });

    handler.message!(JSON.stringify({ type: 'pointer', phase: 'down', x: 1, y: 2 }));
    await flushMicrotasks();
    expect(pointer).not.toHaveBeenCalled();
    ac.abort();
  });

  it('answers list_apps with host apps and with an empty list when the host rejects', async () => {
    const apps: PluginVirtualDisplayApp[] = [
      { packageName: 'com.android.settings', label: 'Settings' },
      { packageName: 'com.example.app', label: 'Example' },
    ];
    const listApps = vi.fn(async () => apps);
    const vd = fakeVirtualDisplay({ listApps });
    const socket = fakeSocket();
    const ac = new AbortController();
    const handler = openChannel(vd, socket, ac.signal);
    await flushMicrotasks();

    handler.message!(JSON.stringify({ type: 'list_apps' }));
    await flushMicrotasks();
    expect(listApps).toHaveBeenCalledWith(SESSION_ID);
    expect(sentMessages(socket)).toContainEqual({ type: 'apps', apps });

    const failing = vi.fn(async () => { throw new Error('unknown op'); });
    const vd2 = fakeVirtualDisplay({ listApps: failing });
    const socket2 = fakeSocket();
    const ac2 = new AbortController();
    const handler2 = openChannel(vd2, socket2, ac2.signal);
    await flushMicrotasks();
    handler2.message!(JSON.stringify({ type: 'list_apps' }));
    await flushMicrotasks();
    expect(sentMessages(socket2)).toContainEqual({ type: 'apps', apps: [] });
    ac.abort();
    ac2.abort();
  });

  it('auto-falls-back to accessibility when an old APK answers main with displayId !== 0', async () => {
    const { invokePlugin } = accessibilityHost();
    const vd = fakeVirtualDisplay({ capture: vi.fn(async () => frame) }); // Old APK always returns display 42.
    const socket = fakeSocket();
    const ac = new AbortController();
    const handler = openChannel(vd, socket, ac.signal, { devices: [screenAgentDevice], invokePlugin });
    await flushMicrotasks();
    socket.sent.length = 0;
    socket.binary.length = 0;

    handler.message!(JSON.stringify({ type: 'mode', target: 'main' }));
    await vi.advanceTimersByTimeAsync(POST_ACTION_KICK_MS);
    await flushMicrotasks();

    // The daemon main capture returned the wrong (virtual) display id.
    const mainCapture = vd.capture.mock.calls.find(call => call[1]?.target === 'main');
    expect(mainCapture).toBeTruthy();
    expect(mainCapture?.[1]).toMatchObject({ target: 'main' });

    // The transport switched and the real main screen was captured via screen-agent.
    expect(sentMessages(socket).some(m => m.type === 'status' && m.mainTransport === 'accessibility')).toBe(true);
    expect(invokePlugin).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: 'riffet.mobile.screen-agent', op: 'capture_frame', args: { preview: true, maxEdge: 640 }, signal: ac.signal,
    }));

    // The delivered frame is the accessibility JPEG, not the daemon's wrong-screen bytes.
    expect(socket.binary).toHaveLength(1);
    const decoded = decodeBinaryFrame(socket.binary[0]!);
    expect([...decoded.jpegBytes]).toEqual([...A11Y_JPEG]);
    expect(decoded.displayId).toBe(0);

    // Subsequent ticks use the gentler accessibility cadence (350 ms).
    const callsBefore = invokePlugin.mock.calls.filter(c => c[0].op === 'capture_frame').length;
    await vi.advanceTimersByTimeAsync(360);
    expect(invokePlugin.mock.calls.filter(c => c[0].op === 'capture_frame').length).toBeGreaterThan(callsBefore);
    ac.abort();
  });

  it('never sends virtual frames to a main viewer after a mode switch or an old APK reply', async () => {
    let complete!: (value: PluginVirtualDisplayFrame) => void;
    const pending = new Promise<PluginVirtualDisplayFrame>(resolve => { complete = resolve; });
    const vd = fakeVirtualDisplay({ capture: vi.fn(async () => pending) });
    const socket = fakeSocket();
    const ac = new AbortController();
    const handler = openChannel(vd, socket, ac.signal);
    await flushMicrotasks();
    handler.message!(JSON.stringify({ type: 'mode', target: 'main' }));
    complete(frame);
    await vi.advanceTimersByTimeAsync(POST_ACTION_KICK_MS);
    expect(vd.capture).toHaveBeenCalledTimes(2);
    expect(socket.binary).toHaveLength(0);
    expect(sentMessages(socket).filter(m => m.code === 'CAPTURE_FAILED')).toHaveLength(1);
    ac.abort();
  });
});

function captureCount(vd: FakeVD): number {
  return vd.capture.mock.calls.length;
}
