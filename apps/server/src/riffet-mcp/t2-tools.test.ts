import { describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { AppError } from '../errors.js';
import {
  buildArcPoints,
  type T2Bridge,
} from './t2-bridge.js';
import {
  buildGridSvg,
  callT2Tool,
  gridNormToPixel,
  overlayCoordinateGrid,
  parseT2Steps,
  resolveT2DeviceId,
  t2ToolDefinitions,
} from './t2-tools.js';

const DEVICES = ['dev1'];

async function sampleJpeg(width = 120, height = 240): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: { r: 40, g: 90, b: 160 } } })
    .jpeg({ quality: 80 }).toBuffer();
}

function fakeBridge(overrides: Partial<Record<keyof T2Bridge, ReturnType<typeof vi.fn>>> = {}): T2Bridge {
  return {
    authorize: vi.fn(async () => ({ id: 'dev1', name: 'Pixel', platform: 'android', allowControl: true })),
    connectWireless: vi.fn(async () => ({ paired: true, connected: true, output: 'Successfully paired\nconnected to 192.168.1.10:5555' })),
    getStatus: vi.fn(async () => ({
      adbState: 'ready', serial: 'emulator-5554', dexPath: '/bin/t2/riffet-t2.dex', dexReady: true,
      running: true, session: { deviceId: 'dev1', serial: 'emulator-5554', localPort: 12345, displayId: 42, width: 1080, height: 2400, dpi: 420, trusted: true, ownFocus: false, frameReady: true, inputReady: true, uptimeMs: 9 },
    })),
    launch: vi.fn(async () => ({ displayId: 42, packageName: 'com.example.app' })),
    capture: vi.fn(async () => ({
      width: 120, height: 240, jpegBase64: (await sampleJpeg()).toString('base64'),
      timestampMs: 123, secure: false, displayId: 42,
    })),
    tap: vi.fn(async () => undefined),
    drag: vi.fn(async () => undefined),
    key: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    ...overrides,
  } as unknown as T2Bridge;
}

async function call(name: string, args: Record<string, unknown> = {}, bridge = fakeBridge(), devices: readonly string[] = DEVICES, sessionId?: string) {
  return callT2Tool({ bridge, devices, name, args, ...(sessionId ? { sessionId } : {}) });
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.find(block => block.type === 'text')?.text ?? '';
}

describe('t2ToolDefinitions', () => {
  it('exposes the six stable tools and makes device required only with several devices', () => {
    const one = t2ToolDefinitions(['dev1'], { dev1: 'Pixel' });
    expect(one.map(tool => tool.name)).toEqual([
      'device_virtual_status',
      'device_virtual_launch',
      'device_virtual_observe',
      'device_virtual_act',
      'device_virtual_stop',
      'device_virtual_connect',
    ]);
    const connect = one.find(tool => tool.name === 'device_virtual_connect')!;
    expect((connect.inputSchema as { required?: string[] }).required).toEqual(['address']);
    expect((connect.inputSchema as { properties: Record<string, unknown> }).properties.pairingCode).toBeDefined();
    const schema1 = one[0]!.inputSchema as { required?: string[] };
    expect(schema1.required ?? []).not.toContain('device');

    const many = t2ToolDefinitions(['dev1', 'dev2'], { dev1: 'A', dev2: 'B' });
    const schemaMany = many[0]!.inputSchema as { required?: string[]; properties: Record<string, unknown> };
    expect(schemaMany.required).toContain('device');
    expect(JSON.stringify(schemaMany.properties.device)).toContain('dev1');
  });
});

describe('resolveT2DeviceId', () => {
  it('defaults to the only device and rejects ambiguous or ungranted ids', () => {
    expect(resolveT2DeviceId({}, ['dev1'])).toBe('dev1');
    try { resolveT2DeviceId({ device: 'dev2' }, ['dev1']); throw new Error('should throw'); }
    catch (error) { expect(error).toMatchObject({ code: 'DEVICE_NOT_ALLOWED' }); }
    try { resolveT2DeviceId({}, ['dev1', 'dev2']); throw new Error('should throw'); }
    catch (error) { expect(error).toMatchObject({ code: 'INVALID_ARGUMENT' }); }
  });
});

describe('argument validation', () => {
  it('validates launch package and dimensions', async () => {
    const badPkg = await call('device_virtual_launch', { packageName: 'not-a-package' });
    expect(badPkg.isError).toBe(true);
    expect(textOf(badPkg)).toContain('INVALID_ARGUMENT');

    const missingPkg = await call('device_virtual_launch', {});
    expect(missingPkg.isError).toBe(true);

    const badDpi = await call('device_virtual_launch', { packageName: 'com.example.app', dpi: 10 });
    expect(badDpi.isError).toBe(true);
    expect(textOf(badDpi)).toContain('dpi');
  });

  it('validates observe maxEdge and drawGrid type', async () => {
    expect((await call('device_virtual_observe', { maxEdge: 8 })).isError).toBe(true);
    expect((await call('device_virtual_observe', { maxEdge: 99999 })).isError).toBe(true);
    expect((await call('device_virtual_observe', { drawGrid: 'yes' })).isError).toBe(true);
  });

  it('validates the act step batch bounds and shapes', () => {
    expect(() => parseT2Steps([])).toThrow(AppError);
    expect(() => parseT2Steps(new Array(33).fill({ type: 'home' }))).toThrow(AppError);
    expect(() => parseT2Steps([{ type: 'tap' }])).toThrow(/x and y/);
    expect(() => parseT2Steps([{ type: 'tap', x: 1000, y: 0 }])).toThrow(AppError);
    expect(() => parseT2Steps([{ type: 'drag', points: [{ x: 0, y: 0 }] }])).toThrow(AppError);
    expect(() => parseT2Steps([{ type: 'drag_card', from: { x: 0, y: 0 } }])).toThrow(AppError);
    expect(() => parseT2Steps([{ type: 'delay', ms: 99999 }])).toThrow(AppError);
    expect(() => parseT2Steps([{ type: 'unknown' }])).toThrow(AppError);

    const steps = parseT2Steps([
      { type: 'tap', x: 1, y: 2 },
      { type: 'back' },
      { type: 'home' },
      { type: 'delay' },
      { type: 'drag_card', from: { x: 10, y: 20 }, to: { x: 30, y: 40 } },
    ]);
    expect(steps).toHaveLength(5);
    expect(steps[0]).toMatchObject({ type: 'tap', holdMs: 50 });
    expect(steps[3]).toMatchObject({ type: 'delay', ms: 300 });
  });

  it('returns INVALID_ARGUMENT MCP results for malformed act args', async () => {
    const result = await call('device_virtual_act', { steps: [{ type: 'tap', x: 500 }] });
    expect(result.isError).toBe(true);
    const first = result.content[0];
    expect(first?.type === 'text' && first.text.startsWith('INVALID_ARGUMENT:')).toBe(true);
  });
});

describe('buildArcPoints drag_card geometry', () => {
  it('returns segments+1 clamped points with exact endpoints and a quadratic bulge', () => {
    const arc = buildArcPoints({ x: 500, y: 800 }, { x: 500, y: 200 }, 180, 16);
    expect(arc).toHaveLength(17);
    expect(arc[0]).toEqual({ x: 500, y: 800 });
    expect(arc[16]).toEqual({ x: 500, y: 200 });
    expect(arc.every(p => p.x >= 0 && p.x <= 999 && p.y >= 0 && p.y <= 999)).toBe(true);
    // Vertical upward travel: positive arcHeight bulges to the right; midpoint t=0.5 is x=590,y=500.
    expect(arc[8]).toEqual({ x: 590, y: 500 });

    const left = buildArcPoints({ x: 500, y: 800 }, { x: 500, y: 200 }, -180, 16);
    expect(left[8]).toEqual({ x: 410, y: 500 });
  });

  it('supports a single segment and rejects degenerate / out-of-range input', () => {
    expect(buildArcPoints({ x: 0, y: 0 }, { x: 100, y: 100 }, 0, 1)).toHaveLength(2);
    expect(() => buildArcPoints({ x: 1, y: 1 }, { x: 1, y: 1 }, 10, 4)).toThrow(AppError);
    expect(() => buildArcPoints({ x: -1, y: 0 }, { x: 1, y: 1 }, 10, 4)).toThrow(AppError);
    expect(() => buildArcPoints({ x: 0, y: 0 }, { x: 1, y: 1 }, 2000, 4)).toThrow(AppError);
    expect(() => buildArcPoints({ x: 0, y: 0 }, { x: 1, y: 1 }, 10, 0)).toThrow(AppError);
  });
});

describe('coordinate grid overlay', () => {
  it('maps normalized coordinates like the actuator and builds the SVG grid', () => {
    expect(gridNormToPixel(999, 1080)).toBe(1079);
    expect(gridNormToPixel(500, 1000)).toBe(500);
    const svg = buildGridSvg(1080, 2400);
    expect(svg.startsWith('<svg')).toBe(true);
    expect(svg.endsWith('</svg>')).toBe(true);
    expect(svg.match(/<line /g)).toHaveLength(22); // 11 grid positions (0..900 step 100 + 999) × 2 axes
    expect(svg).toContain('>0<');
    expect(svg).toContain('>900<');
    expect(() => buildGridSvg(0, 100)).toThrow(AppError);
  });

  it('composites the grid onto a real JPEG and keeps dimensions', async () => {
    const jpeg = await sampleJpeg(120, 240);
    const out = await overlayCoordinateGrid(jpeg, 120, 240);
    const meta = await sharp(out).metadata();
    expect(meta.format).toBe('jpeg');
    expect(meta.width).toBe(120);
    expect(meta.height).toBe(240);
    expect(out.length).toBeGreaterThan(jpeg.length);
  });
});

describe('callT2Tool dispatch', () => {
  it('status returns structured probe state', async () => {
    const bridge = fakeBridge();
    const result = await call('device_virtual_status', {}, bridge);
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ running: true, dexReady: true, session: { displayId: 42 } });
    expect(bridge.getStatus).toHaveBeenCalledWith('dev1', DEVICES);
  });

  it('reports a stale wireless pairing without claiming adb is ready', async () => {
    const wireless = { paired: true, phase: 'FAILED', detail: 'No service' };
    const bridge = fakeBridge({ getStatus: vi.fn(async () => ({ adbState: 'ready', running: false, wireless })) });
    const result = await call('device_virtual_status', {}, bridge);
    expect(result.structuredContent).toMatchObject({ adbState: 'paired', running: false, wireless });
  });

  it('launch forwards package, component and dimensions', async () => {
    const bridge = fakeBridge();
    const result = await call('device_virtual_launch', { packageName: 'com.example.app', component: 'com.example.app/.Main', width: 720, height: 1280, dpi: 320 }, bridge);
    expect(result.structuredContent).toMatchObject({ device: 'dev1', displayId: 42 });
    expect(bridge.launch).toHaveBeenCalledWith('dev1', DEVICES, { packageName: 'com.example.app', component: 'com.example.app/.Main' }, { width: 720, height: 1280, dpi: 320 });
  });

  it('observe returns an image block plus width/height/displayId/secure JSON', async () => {
    const bridge = fakeBridge();
    const result = await call('device_virtual_observe', { maxEdge: 800 }, bridge);
    expect(bridge.capture).toHaveBeenCalledWith('dev1', DEVICES, { maxEdge: 800, quality: 80 });
    expect(result.structuredContent).toMatchObject({ width: 120, height: 240, displayId: 42, secure: false });
    expect(result.content[0]?.type).toBe('text');
    expect(result.content[1]).toMatchObject({ type: 'image', mimeType: 'image/jpeg' });
    const block = result.content[1] as { data: string };
    const meta = await sharp(Buffer.from(block.data, 'base64')).metadata();
    expect(meta.width).toBe(120);
  });

  it('drawGrid composites coordinates into the returned image', async () => {
    const bridge = fakeBridge();
    const result = await call('device_virtual_observe', { drawGrid: true }, bridge);
    expect(result.structuredContent).toMatchObject({ grid: true });
    const block = result.content[1] as { data: string };
    const meta = await sharp(Buffer.from(block.data, 'base64')).metadata();
    expect(meta.width).toBe(120);
  });

  it('act executes tap/drag_card/back/home/delay in order and maps keys', async () => {
    const bridge = fakeBridge();
    const result = await call('device_virtual_act', {
      steps: [
        { type: 'tap', x: 100, y: 200 },
        { type: 'drag_card', from: { x: 500, y: 760 }, to: { x: 500, y: 250 }, arcHeight: 180, segments: 3 },
        { type: 'back' },
        { type: 'home' },
        { type: 'delay', ms: 1 },
      ],
    }, bridge);
    expect(result.isError).toBeUndefined();
    expect(bridge.tap).toHaveBeenCalledWith('dev1', DEVICES, { x: 100, y: 200, holdMs: 50 });
    expect(bridge.key).toHaveBeenNthCalledWith(1, 'dev1', DEVICES, { keyCode: 4 });
    expect(bridge.key).toHaveBeenNthCalledWith(2, 'dev1', DEVICES, { keyCode: 3 });

    const dragCall = (bridge.drag as ReturnType<typeof vi.fn>).mock.calls[0]!;
    const payload = dragCall[2] as { points: Array<{ x: number; y: number }>; durationMs: number };
    expect(payload.points).toHaveLength(4);
    expect(payload.points[0]).toEqual({ x: 500, y: 760 });
    expect(payload.points[3]).toEqual({ x: 500, y: 250 });
    expect(payload.durationMs).toBe(380);
    expect(result.structuredContent?.steps).toHaveLength(5);
  });

  it('act with observeAfter appends the frame and structured observation', async () => {
    const bridge = fakeBridge();
    const result = await call('device_virtual_act', { steps: [{ type: 'home' }], observeAfter: true }, bridge);
    expect(bridge.capture).toHaveBeenCalledOnce();
    expect(result.structuredContent?.observation).toMatchObject({ displayId: 42, secure: false });
    expect(result.content.some(block => block.type === 'image')).toBe(true);
  });

  it('stops the session', async () => {
    const bridge = fakeBridge();
    const result = await call('device_virtual_stop', {}, bridge);
    expect(bridge.stop).toHaveBeenCalledWith('dev1');
    expect(result.structuredContent).toMatchObject({ stopped: true });
  });

  const textOf = (r: { content: Array<{ type: string; text?: string }> }) =>
    r.content.find(c => c.type === 'text')?.text ?? '';

  it('stops the batch at the first failing step and reports the code', async () => {
    const bridge = fakeBridge({
      tap: vi.fn(async () => { throw new AppError('T2_DAEMON_FAILED', 'daemon said no', 502); }),
    });
    const result = await call('device_virtual_act', { steps: [{ type: 'tap', x: 1, y: 1 }, { type: 'home' }] }, bridge);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('T2_DAEMON_FAILED: daemon said no');
    expect(bridge.key).not.toHaveBeenCalled();
    const steps = result.structuredContent?.steps as Array<{ ok: boolean; code?: string }>;
    expect(steps[0]).toMatchObject({ ok: false, code: 'T2_DAEMON_FAILED' });
    expect(steps).toHaveLength(1);
  });

  it('maps a bridge DEVICE_NOT_ALLOWED rejection to an error result', async () => {
    const bridge = fakeBridge({
      launch: vi.fn(async () => { throw new AppError('DEVICE_NOT_ALLOWED', 'blocked package', 403); }),
    });
    const result = await call('device_virtual_launch', { packageName: 'com.alipay' }, bridge);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('DEVICE_NOT_ALLOWED');
  });

  it('requires an explicit device when the conversation has several', async () => {
    const bridge = fakeBridge();
    const result = await call('device_virtual_status', {}, bridge, ['dev1', 'dev2']);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('device is required');
  });

  it('returns TOOL_NOT_FOUND for an unknown name', async () => {
    const result = await callT2Tool({ bridge: fakeBridge(), devices: DEVICES, name: 'nope', args: {} });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('TOOL_NOT_FOUND');
  });

  it('connect authorizes, pairs/connects, then returns output plus refreshed status', async () => {
    const bridge = fakeBridge();
    const result = await call('device_virtual_connect', {
      address: '192.168.1.10:5555', pairingAddress: '192.168.1.10:37123', pairingCode: '123456',
    }, bridge, DEVICES, 'sess-9');
    expect(result.isError).toBeUndefined();
    expect(bridge.authorize).toHaveBeenCalledWith('dev1', DEVICES);
    expect(bridge.connectWireless).toHaveBeenCalledWith({
      address: '192.168.1.10:5555', pairingAddress: '192.168.1.10:37123', pairingCode: '123456',
    });
    expect(bridge.getStatus).toHaveBeenCalledWith('dev1', DEVICES, 'sess-9');
    expect(result.structuredContent).toMatchObject({
      device: 'dev1', paired: true, connected: true,
      output: expect.stringContaining('connected to'),
      status: { running: true, dexReady: true },
    });
  });

  it('connect without pairing omits the optional keys and still probes status', async () => {
    const bridge = fakeBridge();
    await call('device_virtual_connect', { address: '10.0.0.1:5555' }, bridge);
    expect(bridge.connectWireless).toHaveBeenCalledWith({ address: '10.0.0.1:5555' });
    expect(bridge.getStatus).toHaveBeenCalledWith('dev1', DEVICES);
  });

  it('rejects malformed connect arguments with INVALID_ARGUMENT before touching the bridge', async () => {
    const bridge = fakeBridge();
    for (const bad of [
      { address: 'not-an-endpoint' },
      { address: '192.168.1.10:99999' },
      { address: '-evil:5555' },
      { address: '192.168.1.10:5555', pairingAddress: '192.168.1.10:37123', pairingCode: '12345' },
      { address: '192.168.1.10:5555', pairingCode: 'abcdef' },
    ]) {
      const result = await call('device_virtual_connect', bad, bridge);
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('INVALID_ARGUMENT');
    }
    expect(bridge.connectWireless).not.toHaveBeenCalled();
  });

  it('maps an authorize rejection on connect to an error result without connecting', async () => {
    const bridge = fakeBridge({
      authorize: vi.fn(async () => { throw new AppError('DEVICE_NOT_ALLOWED', 'control off', 403); }),
    });
    const result = await call('device_virtual_connect', { address: '192.168.1.10:5555' }, bridge);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('DEVICE_NOT_ALLOWED');
    expect(bridge.connectWireless).not.toHaveBeenCalled();
  });

  it('threads sessionId through status/launch/observe/act/stop only when provided', async () => {
    const bridge = fakeBridge();
    await call('device_virtual_status', {}, bridge, DEVICES, 's1');
    expect(bridge.getStatus).toHaveBeenLastCalledWith('dev1', DEVICES, 's1');
    await call('device_virtual_stop', {}, bridge, DEVICES, 's1');
    expect(bridge.stop).toHaveBeenLastCalledWith('dev1', 's1');
    await call('device_virtual_launch', { packageName: 'com.example.app' }, bridge, DEVICES, 's1');
    expect(bridge.launch).toHaveBeenLastCalledWith('dev1', DEVICES, { packageName: 'com.example.app' }, { width: undefined, height: undefined, dpi: undefined }, 's1');
    await call('device_virtual_observe', {}, bridge, DEVICES, 's1');
    expect(bridge.capture).toHaveBeenLastCalledWith('dev1', DEVICES, { maxEdge: 1024, quality: 80 }, 's1');
    await call('device_virtual_act', { steps: [{ type: 'home' }] }, bridge, DEVICES, 's1');
    expect(bridge.key).toHaveBeenLastCalledWith('dev1', DEVICES, { keyCode: 3 }, 's1');
  });
});
