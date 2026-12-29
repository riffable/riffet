import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PublicDevice } from '../auth.js';
import { createApp } from '../app.js';
import { isEphemeralCall, type DeviceChannel, type StoredDeviceCall } from './devices.js';
import {
  callRealtimeCanvasTool,
  hasRealtimeCanvasDevice,
  parseRealtimeIntentArgs,
  parseRealtimeStartArgs,
  parseRealtimeSummaryArgs,
  REALTIME_CANVAS_PLUGIN_ID,
  realtimeCanvasToolDefinitions,
} from './realtime-canvas.js';

const GAME_PKG = 'space.ekza.omoba.beta';
const MASTER = 'realtime-canvas-test-master-token-more-than-24-chars';

function makeDevice(overrides: Partial<PublicDevice> = {}): PublicDevice {
  return {
    id: 'dev1',
    name: 'Galaxy S25',
    platform: 'android',
    createdAt: '2026-12-25T00:00:00.000Z',
    allowControl: true,
    capabilities: ['plugin.call'],
    mobilePlugins: [
      {
        id: REALTIME_CANVAS_PLUGIN_ID,
        name: '实时画布操控',
        version: '0.1.0',
        enabled: true,
        permissions: ['events.read', 'vision.capture', 'act.gesture', 'server.bridge', 'realtime.canvas'],
        ops: ['start', 'summary', 'intent', 'stop', 'status'],
        appScope: 'allowlist',
        allowedPackages: [GAME_PKG],
      },
    ],
    ...overrides,
  };
}

function makeHarness(
  device: PublicDevice = makeDevice(),
  callResult: Partial<StoredDeviceCall> = {
    status: 'answered',
    receipt: { callId: 'c1', outcome: { ok: true, result: { ok: true } }, receivedAt: '2026-12-25T00:00:01.000Z' },
  },
) {
  const calls: Array<Parameters<DeviceChannel['call']>[0]> = [];
  const audits: Array<Parameters<DeviceChannel['audit']['add']>[0]> = [];
  const auth = { device: vi.fn((id: string) => (id === device.id ? device : undefined)) };
  const devicesChannel = {
    call: vi.fn(async (input: Parameters<DeviceChannel['call']>[0]): Promise<StoredDeviceCall> => {
      calls.push(input);
      return {
        callId: 'c1',
        sessionId: input.sessionId,
        deviceId: input.deviceId,
        capability: input.capability,
        args: input.args,
        deadline: '2026-12-25T00:01:00.000Z',
        createdAt: '2026-12-25T00:00:00.000Z',
        status: 'answered',
        ...callResult,
      };
    }),
    audit: {
      add: vi.fn((entry: Parameters<DeviceChannel['audit']['add']>[0]) => {
        audits.push(entry);
        return { id: 'a1', createdAt: '2026-12-25T00:00:01.000Z', ...entry };
      }),
    } as unknown as DeviceChannel['audit'],
  };
  return { auth, devicesChannel, calls, audits };
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.find(block => block.type === 'text')?.text ?? '';
}

describe('realtime-canvas ephemeral classification', () => {
  it('marks high-frequency summary/intent/status as ephemeral and preserves start/stop persistence', () => {
    expect(isEphemeralCall('plugin.call', { pluginId: REALTIME_CANVAS_PLUGIN_ID, op: 'summary' })).toBe(true);
    expect(isEphemeralCall('plugin.call', { pluginId: REALTIME_CANVAS_PLUGIN_ID, op: 'intent' })).toBe(true);
    expect(isEphemeralCall('plugin.call', { pluginId: REALTIME_CANVAS_PLUGIN_ID, op: 'status' })).toBe(true);
    expect(isEphemeralCall('plugin.call', { pluginId: REALTIME_CANVAS_PLUGIN_ID, op: 'start' })).toBe(false);
    expect(isEphemeralCall('plugin.call', { pluginId: REALTIME_CANVAS_PLUGIN_ID, op: 'stop' })).toBe(false);
    expect(isEphemeralCall('plugin.call', { pluginId: 'riffet.mobile.virtual-screen', op: 'capture' })).toBe(true);
    expect(isEphemeralCall('plugin.call', { pluginId: 'riffet.mobile.screen-agent', op: 'status' })).toBe(false);
  });
});

describe('realtime-canvas tool definitions & device eligibility', () => {
  it('lists the four tools and requires device only when multiple devices are granted', () => {
    const one = realtimeCanvasToolDefinitions(['dev1'], { dev1: 'S25' });
    expect(one.map(t => t.name)).toEqual([
      'device_realtime_start',
      'device_realtime_summary',
      'device_realtime_intent',
      'device_realtime_stop',
    ]);
    expect((one[0]!.inputSchema as { required?: string[] }).required).toEqual(['packageName']);
    expect((one[1]!.inputSchema as { required?: string[] }).required ?? []).not.toContain('device');

    const two = realtimeCanvasToolDefinitions(['dev1', 'dev2'], { dev1: 'A', dev2: 'B' });
    expect((two[1]!.inputSchema as { required?: string[] }).required).toContain('device');
  });

  it('requires Android + plugin.call + enabled realtime-canvas plugin', () => {
    expect(hasRealtimeCanvasDevice(makeDevice())).toBe(true);
    expect(hasRealtimeCanvasDevice(makeDevice({ platform: 'ios' }))).toBe(false);
    expect(hasRealtimeCanvasDevice(makeDevice({ capabilities: [] }))).toBe(false);
    expect(hasRealtimeCanvasDevice(makeDevice({
      mobilePlugins: [{ ...makeDevice().mobilePlugins![0]!, enabled: false }],
    }))).toBe(false);
  });
});

describe('realtime-canvas argument validation', () => {
  it('validates start args and blocks finance/payment packages', () => {
    expect(parseRealtimeStartArgs({ packageName: GAME_PKG })).toMatchObject({
      packageName: GAME_PKG, width: 480, height: 270, fps: 30, leaseMs: 500, heartbeatMs: 2000, displayId: 0,
    });
    expect(() => parseRealtimeStartArgs({})).toThrow(/packageName/);
    expect(() => parseRealtimeStartArgs({ packageName: 'not_a_pkg' })).toThrow(/packageName/);
    expect(() => parseRealtimeStartArgs({ packageName: 'com.eg.android.AlipayGphone' })).toThrow(/blocked/);
    expect(() => parseRealtimeStartArgs({ packageName: 'com.android.vending' })).toThrow(/blocked/);
    expect(() => parseRealtimeStartArgs({ packageName: GAME_PKG, fps: 120 })).toThrow(/fps/);
    expect(() => parseRealtimeStartArgs({ packageName: GAME_PKG, width: 4000 })).toThrow(/width/);
    expect(() => parseRealtimeStartArgs({ packageName: GAME_PKG, height: 271 })).toThrow(/even/);
    expect(() => parseRealtimeStartArgs({ packageName: GAME_PKG, fps: 2, leaseMs: 500 })).toThrow(/leaseMs/);
    expect(() => parseRealtimeStartArgs({ packageName: GAME_PKG, leaseMs: 50 })).toThrow(/leaseMs/);
  });

  it('rejects raw frame requests on summary', () => {
    expect(parseRealtimeSummaryArgs({})).toEqual({});
    expect(() => parseRealtimeSummaryArgs({ includeRawFrame: true })).toThrow(/never streams raw frames/);
    expect(() => parseRealtimeSummaryArgs({ includeImage: true })).toThrow(/never streams raw frames/);
  });

  it('keeps the local tap condition intact and rejects incomplete or malformed gates', () => {
    const control = {
      mode: 'control', intent_id: 'once', based_on_seq: 55, ttl_ms: 1800,
      hold_point: { x: 450, y: 720 }, tap_point: { x: 850, y: 330 },
      roi: { left: 300, top: 500, right: 700, bottom: 800 }, min_luma: 145,
    };
    expect(parseRealtimeIntentArgs(control)).toMatchObject(control);
    expect(() => parseRealtimeIntentArgs({ ...control, min_luma: undefined })).toThrow(/min_luma/);
    expect(() => parseRealtimeIntentArgs({ ...control, roi: { ...control.roi, right: 50 } })).toThrow(/roi/);
    expect(() => parseRealtimeIntentArgs({ ...control, tap_point: { x: 1000, y: 99 } })).toThrow(/tap_point/);
  });

  it('validates L1TacticalIntent v1 bounds and accepts snake_case or camelCase', () => {
    const parsed = parseRealtimeIntentArgs({
      intentId: 'int-42',
      basedOnSeq: 5,
      ttlMs: 3000,
      mode: 'engage',
      aggression: 0.75,
      retreatHp: 25,
      targetHint: 'mid_tower',
      fallbackOnExpire: 'retreat',
    });
    expect(parsed).toEqual({
      intent_id: 'int-42',
      based_on_seq: 5,
      ttl_ms: 3000,
      mode: 'engage',
      aggression: 0.75,
      retreat_hp: 25,
      target_hint: 'mid_tower',
      fallback_on_expire: 'retreat',
    });

    const base = { intent_id: 'i1', based_on_seq: 1, ttl_ms: 3000, mode: 'farm', aggression: 0.5, retreat_hp: 30 };
    expect(() => parseRealtimeIntentArgs({ ...base, ttl_ms: 500 })).toThrow(/ttl_ms/);
    expect(() => parseRealtimeIntentArgs({ ...base, ttl_ms: 20_000 })).toThrow(/ttl_ms/);
    expect(() => parseRealtimeIntentArgs({ ...base, aggression: 1.2 })).toThrow(/aggression/);
    expect(() => parseRealtimeIntentArgs({ ...base, retreat_hp: 5 })).toThrow(/retreat_hp/);
    expect(() => parseRealtimeIntentArgs({ ...base, retreat_hp: 90 })).toThrow(/retreat_hp/);
    expect(() => parseRealtimeIntentArgs({ ...base, mode: 'godmode' })).toThrow(/mode/);
    expect(() => parseRealtimeIntentArgs({ ...base, fallback_on_expire: 'attack' })).toThrow(/fallback_on_expire/);
  });
});

describe('callRealtimeCanvasTool dispatch, audit & error pass-through', () => {
  it('dispatches all four tools and audits only start/stop (never summary/intent)', async () => {
    const startH = makeHarness(makeDevice(), {
      receipt: { callId: 'c1', outcome: { ok: true, result: { started: true, seq: 1 } }, receivedAt: '2026-12-25T00:00:01.000Z' },
    });
    const startRes = await callRealtimeCanvasTool({
      auth: startH.auth, devicesChannel: startH.devicesChannel, devices: ['dev1'], sessionId: 's1',
      name: 'device_realtime_start', args: { packageName: GAME_PKG, fps: 30 },
    });
    expect(startRes.isError).toBeUndefined();
    expect(startH.calls[0]!.args).toMatchObject({
      pluginId: REALTIME_CANVAS_PLUGIN_ID, op: 'start', args: { packageName: GAME_PKG, fps: 30 },
    });
    expect(startH.audits).toHaveLength(1);
    expect(startH.audits[0]).toMatchObject({ kind: 'act', package: GAME_PKG, ok: true });

    const summaryPayload = {
      summary: { schema_version: 1, seq: 2, phase: 'running', exec: { mode: 'farm', ttl_rem_ms: 2500, fallback_active: false } },
      bytes: 120,
    };
    const sumH = makeHarness(makeDevice(), {
      receipt: { callId: 'c2', outcome: { ok: true, result: summaryPayload }, receivedAt: '2026-12-25T00:00:02.000Z' },
    });
    const sumRes = await callRealtimeCanvasTool({
      auth: sumH.auth, devicesChannel: sumH.devicesChannel, devices: ['dev1'], sessionId: 's1',
      name: 'device_realtime_summary', args: {},
    });
    expect(sumRes.isError).toBeUndefined();
    expect(sumRes.content).toHaveLength(1);
    expect(sumRes.content[0]!.type).toBe('text');
    expect(sumH.audits).toHaveLength(0);

    const intentH = makeHarness(makeDevice(), {
      receipt: { callId: 'c3', outcome: { ok: true, result: { accepted: true, intent_id: 'i1', seq: 2 } }, receivedAt: '2026-12-25T00:00:03.000Z' },
    });
    const intentRes = await callRealtimeCanvasTool({
      auth: intentH.auth, devicesChannel: intentH.devicesChannel, devices: ['dev1'], sessionId: 's1',
      name: 'device_realtime_intent',
      args: { intent_id: 'i1', based_on_seq: 2, ttl_ms: 4000, mode: 'engage', aggression: 0.8, retreat_hp: 25 },
    });
    expect(intentRes.isError).toBeUndefined();
    expect(intentH.calls[0]!.args).toMatchObject({
      pluginId: REALTIME_CANVAS_PLUGIN_ID, op: 'intent',
      args: { intent_id: 'i1', based_on_seq: 2, ttl_ms: 4000, mode: 'engage', aggression: 0.8, retreat_hp: 25 },
    });
    expect(intentH.audits).toHaveLength(0);

    const stopH = makeHarness(makeDevice(), {
      receipt: { callId: 'c4', outcome: { ok: true, result: { stopped: true, released_slots: 2, lease_released: true } }, receivedAt: '2026-12-25T00:00:04.000Z' },
    });
    const stopRes = await callRealtimeCanvasTool({
      auth: stopH.auth, devicesChannel: stopH.devicesChannel, devices: ['dev1'], sessionId: 's1',
      name: 'device_realtime_stop', args: { reason: 'match_finished' },
    });
    expect(stopRes.isError).toBeUndefined();
    expect(stopH.audits).toHaveLength(1);
    expect(stopH.audits[0]!.steps[0]!.action).toBe('realtime_stop');
  });

  it('rejects control-off, disabled plugin, ungranted device, and raw-image summary payloads', async () => {
    const off = makeHarness(makeDevice({ allowControl: false }));
    const r1 = await callRealtimeCanvasTool({
      auth: off.auth, devicesChannel: off.devicesChannel, devices: ['dev1'], sessionId: 's1',
      name: 'device_realtime_start', args: { packageName: GAME_PKG },
    });
    expect(r1.isError).toBe(true);
    expect(textOf(r1)).toMatch(/^DEVICE_NOT_ALLOWED/);
    expect(off.calls).toHaveLength(0);

    const disabled = makeHarness(makeDevice({ mobilePlugins: [{ ...makeDevice().mobilePlugins![0]!, enabled: false }] }));
    const r2 = await callRealtimeCanvasTool({
      auth: disabled.auth, devicesChannel: disabled.devicesChannel, devices: ['dev1'], sessionId: 's1',
      name: 'device_realtime_summary', args: {},
    });
    expect(r2.isError).toBe(true);
    expect(textOf(r2)).toMatch(/^DEVICE_NOT_ALLOWED/);

    const badSummary = makeHarness(makeDevice(), {
      receipt: { callId: 'c', outcome: { ok: true, result: { summary: { jpegBase64: 'AAAA' } } }, receivedAt: '2026-12-25T00:00:01.000Z' },
    });
    const r3 = await callRealtimeCanvasTool({
      auth: badSummary.auth, devicesChannel: badSummary.devicesChannel, devices: ['dev1'], sessionId: 's1',
      name: 'device_realtime_summary', args: {},
    });
    expect(r3.isError).toBe(true);
    expect(textOf(r3)).toMatch(/^SUMMARY_BUDGET_EXCEEDED/);
  });

  it('forwards device safety, busy, stale-intent and timeout errors cleanly', async () => {
    for (const [code, message] of [
      ['DEVICE_HANDOFF_REQUIRED', 'Payment surface detected'],
      ['DEVICE_STOPPED', 'Owner emergency stop active'],
      ['DEVICE_BUSY', 'Display 0 held by screen-agent:s0'],
      ['STALE_INTENT', 'based_on_seq lags current seq'],
    ] as const) {
      const h = makeHarness(makeDevice(), {
        receipt: { callId: 'c', outcome: { ok: false, code, message }, receivedAt: '2026-12-25T00:00:01.000Z' },
      });
      const res = await callRealtimeCanvasTool({
        auth: h.auth, devicesChannel: h.devicesChannel, devices: ['dev1'], sessionId: 's1',
        name: 'device_realtime_summary', args: {},
      });
      expect(res.isError).toBe(true);
      expect(textOf(res)).toContain(code);
      expect(textOf(res)).toContain(message);
    }

    const timeoutH = makeHarness(makeDevice(), {
      status: 'expired',
      receipt: undefined,
      error: { code: 'DEVICE_TIMEOUT', message: 'Device did not answer' },
    });
    const res = await callRealtimeCanvasTool({
      auth: timeoutH.auth, devicesChannel: timeoutH.devicesChannel, devices: ['dev1'], sessionId: 's1',
      name: 'device_realtime_stop', args: {},
    });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('DEVICE_TIMEOUT');
    expect(timeoutH.audits[0]).toMatchObject({ ok: false, code: 'DEVICE_TIMEOUT' });
  });
});

describe('RiffetMcpService realtime-canvas integration', () => {
  it('exposes realtime tools only when enabled and keeps summary/intent out of SQLite call store', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'riffet-realtime-mcp-'));
    const booted = await createApp({ stateDir: dir, token: MASTER, cliPath: '/nonexistent/cursor-agent' });
    await booted.dispatch.close();
    await booted.app.listen({ host: '127.0.0.1', port: 0 });
    const port = (booted.app.server.address() as { port: number }).port;
    const host = `127.0.0.1:${port}`;
    const bearer = (token: string) => ({ host, authorization: `Bearer ${token}` });
    let stream: IncomingMessage | undefined;
    try {
      const issued = booted.auth.issueDevice('S25');
      // Report Android WITHOUT realtime-canvas enabled -> tools must not appear
      await booted.app.inject({
        method: 'PUT', url: '/api/devices/me', headers: bearer(issued.token),
        payload: { platform: 'android', appVersion: '0.17.0', capabilities: ['plugin.call'], allowControl: true, mobilePlugins: [] },
      });
      const project = booted.store.createProject(dir, 'moba');
      const session = booted.store.createSession({ projectId: project.id, kind: 'native', toolGroups: ['riffet.core', `device:${issued.device.id}`] });
      const spec = booted.riffetMcp.server(session.id)!;
      const mcpToken = (JSON.parse(readFileSync(spec.args[spec.args.indexOf('--credential') + 1]!, 'utf8')) as { credential: string }).credential;
      const rpc = (method: string, params?: unknown) =>
        booted.app.inject({ method: 'POST', url: '/api/riffet-mcp', headers: bearer(mcpToken), payload: { method, params } }).then(r => r.json().result);

      const beforeList = ((await rpc('tools/list')).tools as Array<{ name: string }>).map(t => t.name);
      expect(beforeList).not.toContain('device_realtime_start');

      // Now enable realtime-canvas plugin -> all 4 tools appear
      await booted.app.inject({
        method: 'PUT', url: '/api/devices/me', headers: bearer(issued.token),
        payload: {
          platform: 'android', appVersion: '0.17.0', capabilities: ['plugin.call'], allowControl: true,
          mobilePlugins: makeDevice().mobilePlugins,
        },
      });
      const afterList = ((await rpc('tools/list')).tools as Array<{ name: string }>).map(t => t.name);
      expect(afterList).toContain('device_realtime_start');
      expect(afterList).toContain('device_realtime_summary');
      expect(afterList).toContain('device_realtime_intent');
      expect(afterList).toContain('device_realtime_stop');

      // Connect device stream and auto-answer plugin calls
      stream = await new Promise<IncomingMessage>((resolve, reject) => {
        const req = httpRequest({ host: '127.0.0.1', port, path: '/api/devices/me/stream', headers: bearer(issued.token) }, resolve);
        req.on('error', reject);
        req.end();
      });
      let buf = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk: string) => {
        buf += chunk;
        let idx: number;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const data = /^data: (.+)$/m.exec(block)?.[1];
          if (!/^event: call$/m.test(block) || !data) continue;
          const call = JSON.parse(data) as { callId: string; args: { op?: string } };
          const result = call.args.op === 'summary'
            ? { summary: { schema_version: 1, seq: 1, phase: 'running', exec: { mode: 'hold', ttl_rem_ms: 0, fallback_active: false } }, bytes: 98 }
            : { ok: true, op: call.args.op };
          void booted.app.inject({
            method: 'POST', url: `/api/devices/me/calls/${call.callId}/result`,
            headers: bearer(issued.token), payload: { ok: true, result },
          });
        }
      });
      const waitUntil = Date.now() + 3000;
      while (!booted.devices.online(issued.device.id) && Date.now() < waitUntil) await new Promise(r => setTimeout(r, 10));

      const startOut = await rpc('tools/call', { name: 'device_realtime_start', arguments: { packageName: GAME_PKG } });
      expect(startOut.isError).toBeUndefined();
      const summaryOut = await rpc('tools/call', { name: 'device_realtime_summary', arguments: {} });
      expect(summaryOut.isError).toBeUndefined();
      const intentOut = await rpc('tools/call', {
        name: 'device_realtime_intent',
        arguments: { intent_id: 'i-live', based_on_seq: 1, ttl_ms: 3000, mode: 'roam', aggression: 0.4, retreat_hp: 30 },
      });
      expect(intentOut.isError).toBeUndefined();
      const stopOut = await rpc('tools/call', { name: 'device_realtime_stop', arguments: {} });
      expect(stopOut.isError).toBeUndefined();

      // Persisted SQLite calls must contain ONLY start & stop (summary & intent were ephemeral!)
      const rows = booted.store.db.prepare('SELECT data FROM device_calls').all();
      const persisted = rows.map(row => JSON.parse(String(row.data)) as StoredDeviceCall);
      const persistedOps = persisted.map(c => c.args.op).sort();
      expect(persistedOps).toEqual(['start', 'stop']);

      // Audit log must contain ONLY realtime_start & realtime_stop
      const actions = booted.devices.audit.list(session.id).map(a => a.steps[0]?.action).sort();
      expect(actions).toEqual(['realtime_start', 'realtime_stop']);
    } finally {
      stream?.destroy();
      await booted.app.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
