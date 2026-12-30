import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DeviceCall, DeviceInfo } from '@riffet/contracts';
import type { PluginDevicesHost } from '@riffet/plugin-api';
import { createApp } from '../app.js';
import type { PublicDevice } from '../auth.js';
import { createPluginDevicesHost, type PluginDevicesHostDeps } from './plugin-devices-host.js';

const tmpDirs: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-devices-'));
  tmpDirs.push(dir);
  return dir;
}
afterEach(async () => { for (const dir of tmpDirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

function device(over: Partial<{ id: string; name: string; allowControl: boolean; capabilities: string[] }> = {}): PublicDevice {
  return {
    id: over.id ?? 'd1', name: over.name ?? 'Phone', allowControl: over.allowControl ?? true,
    capabilities: over.capabilities ?? ['plugin.call'], platform: 'android',
  } as unknown as PublicDevice;
}

function setup(options: {
  groups?: string[];
  devices?: Map<string, ReturnType<typeof device>>;
  call?: ReturnType<typeof vi.fn>;
  readAttachment?: ReturnType<typeof vi.fn>;
} = {}) {
  const devicesMap = options.devices ?? new Map([['d1', device()]]);
  const call = options.call ?? vi.fn();
  const readAttachment = options.readAttachment ?? vi.fn();
  const deps = {
    store: { getSession: vi.fn(() => ({ id: 's1', toolGroups: options.groups ?? ['device:d1'] })) },
    auth: { device: vi.fn((id: string) => devicesMap.get(id)) },
    devices: { info: vi.fn((d: { id: string }): DeviceInfo => ({ id: d.id, name: 'Phone', createdAt: '', online: true, capabilities: ['plugin.call'], allowControl: true })), call },
    workspace: { readAttachment },
  } as unknown as PluginDevicesHostDeps;
  const host: PluginDevicesHost = createPluginDevicesHost(deps);
  return { host, call, readAttachment, authDevice: deps.auth.device as ReturnType<typeof vi.fn> };
}

const baseReq = { sessionId: 's1', pluginId: 'riffet.mobile.reflex', op: 'stats' };

describe('createPluginDevicesHost gates', () => {
  it('lists only bound, still-paired devices for the session', () => {
    const d2 = device({ id: 'd2' });
    const { host } = setup({ groups: ['device:d1', 'device:gone', 'device:d2'], devices: new Map([['d1', device()], ['d2', d2]]) });
    const list = host.listForSession('s1');
    expect(list.map(d => d.id)).toEqual(['d1', 'd2']);
  });

  it('rejects when the session has no bound device', async () => {
    const { host } = setup({ groups: [] });
    const res = await host.invokePlugin(baseReq);
    expect(res).toMatchObject({ ok: false, code: 'DEVICE_NOT_ALLOWED' });
  });

  it('keeps panel previews separate from the active decision and withholds a late frame after revocation', async () => {
    const stateDir = await tempDir();
    const b = await createApp({ stateDir, token: 'screen-preview-test-token-more-than-24-characters', cliPath: '/nonexistent/cursor-agent' });
    await b.dispatch.close();
    const deviceId = b.auth.issueDevice('Phone').device.id;
    const pluginId = 'riffet.mobile.screen-agent';
    const calls: DeviceCall[] = [];
    const disconnect = b.devices.connect(deviceId, (event, data) => { if (event === 'call') calls.push(data as DeviceCall); });
    try {
      b.devices.report(deviceId, { platform: 'android', allowControl: true, appVersion: '1', capabilities: ['plugin.call'],
        mobilePlugins: [{ id: pluginId, name: 'Screen', version: '1', enabled: true, permissions: ['vision.capture'],
          ops: ['capture_frame', 'watch_frame'] }] });
      const { id: sessionId } = b.store.createSession({ projectId: b.store.createProject(stateDir, 'preview').id, kind: 'native', toolGroups: [`device:${deviceId}`] });
      b.store.acceptNativeRun(sessionId, crypto.randomUUID(), { text: 'observe', attachmentIds: [], context: [] }, { mode: 'default' });
      const host = createPluginDevicesHost(b);
      const capture = (args = {}) => host.invokePlugin({ sessionId, pluginId, op: 'capture_frame', args });
      const source = capture();
      const result = { frameId: 'decision', width: 200, height: 300, packageName: 'example.app', supportsDecisionWatch: true };
      b.devices.answer(deviceId, calls[0]!.callId, { ok: true, result });
      await source;
      expect(calls[1]?.args.op).toBe('watch_frame');
      const show = capture({ preview: true, maxEdge: 640, sessionId: 'forged' });
      const preview = calls[2]!;
      expect([sessionId, 'forged']).not.toContain(preview.sessionId);
      expect(preview.args).toEqual({ pluginId, op: 'capture_frame', args: { maxEdge: 640 } });
      expect(host.currentFrame?.(sessionId)?.frameId).toBe('decision');
      const file = await b.devices.attach(deviceId, preview.callId, { dataBase64: '/9j/2Q==' });
      b.devices.answer(deviceId, preview.callId, { ok: true, result: { ...result, frameId: 'display', fileId: file.fileId } });
      expect((await show).result).toEqual({ width: 200, height: 300, jpegBase64: '/9j/2Q==' });
      expect(b.devices.get(preview.callId)).toBeUndefined();
      expect(host.currentFrame?.(sessionId)?.frameId).toBe('decision');
      expect(b.devices.get(calls[1]!.callId)?.status).toBe('pending');
      expect(calls).toHaveLength(3);
      const late = capture({ preview: true });
      b.store.updateSession(sessionId, { toolGroups: [] });
      b.devices.answer(deviceId, calls[3]!.callId, { ok: true, result });
      expect(await late).toMatchObject({ ok: false, code: 'DEVICE_NOT_ALLOWED' });
    } finally { disconnect(); await b.app.close(); }
  });

  it('rejects a device the session did not bind', async () => {
    const { host } = setup({ groups: ['device:d1'] });
    const res = await host.invokePlugin({ ...baseReq, deviceId: 'd2' });
    expect(res).toMatchObject({ ok: false, code: 'DEVICE_NOT_ALLOWED', deviceId: 'd2' });
  });

  it('rejects a bound device with control off', async () => {
    const { host } = setup({ devices: new Map([['d1', device({ allowControl: false })]]) });
    const res = await host.invokePlugin(baseReq);
    expect(res).toMatchObject({ ok: false, code: 'DEVICE_NOT_ALLOWED' });
  });

  it('rejects a device missing plugin.call capability', async () => {
    const { host } = setup({ devices: new Map([['d1', device({ capabilities: ['notify'] })]]) });
    const res = await host.invokePlugin(baseReq);
    expect(res).toMatchObject({ ok: false, code: 'DEVICE_CAPABILITY_MISSING' });
  });

  it('requires an explicit device when several are bound', async () => {
    const { host } = setup({ groups: ['device:d1', 'device:d2'], devices: new Map([['d1', device()], ['d2', device({ id: 'd2' })]]) });
    const res = await host.invokePlugin(baseReq);
    expect(res).toMatchObject({ ok: false, code: 'DEVICE_REQUIRED' });
  });

  it('defaults to the sole bound device and forwards pluginId/op/args under plugin.call', async () => {
    const call = vi.fn(async () => ({
      callId: 'c1', deviceId: 'd1', status: 'answered',
      receipt: { outcome: { ok: true, result: { hits: 1 } } },
    }));
    const { host } = setup({ call });
    const signal = new AbortController().signal;
    const res = await host.invokePlugin({ ...baseReq, args: { x: 1 }, timeoutSeconds: 12, signal });
    expect(call).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 's1', deviceId: 'd1', capability: 'plugin.call',
      args: { pluginId: 'riffet.mobile.reflex', op: 'stats', args: { x: 1 } }, timeoutMs: 12000, signal,
    }));
    expect(res).toEqual({ ok: true, deviceId: 'd1', result: { hits: 1 }, files: [] });
  });

  it('returns the device failure code/message', async () => {
    const call = vi.fn(async () => ({ receipt: { outcome: { ok: false, code: 'RULE_NOT_APPROVED', message: 'approve first' } } }));
    const { host } = setup({ call });
    const res = await host.invokePlugin(baseReq);
    expect(res).toMatchObject({ ok: false, code: 'RULE_NOT_APPROVED', message: 'approve first' });
  });

  it('reports unreachable when the call settled without a receipt', async () => {
    const call = vi.fn(async () => ({ error: { code: 'DEVICE_TIMEOUT', message: 'late' } }));
    const { host } = setup({ call });
    const res = await host.invokePlugin(baseReq);
    expect(res).toMatchObject({ ok: false, code: 'DEVICE_TIMEOUT' });
  });

  it('rejects invalid pluginId/op/args/timeout before touching the channel', async () => {
    const call = vi.fn();
    const { host } = setup({ call });
    expect(await host.invokePlugin({ ...baseReq, pluginId: '' })).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await host.invokePlugin({ ...baseReq, op: 'x'.repeat(121) })).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await host.invokePlugin({ ...baseReq, args: [1] as unknown as Record<string, unknown> })).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await host.invokePlugin({ ...baseReq, timeoutSeconds: 0 })).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(call).not.toHaveBeenCalled();
  });

  it('materializes call-file attachments and reports their paths', async () => {
    const dir = await tempDir();
    const call = vi.fn(async () => ({
      callId: 'c1', deviceId: 'd1', fileIds: ['f1'],
      receipt: { outcome: { ok: true, result: { fileId: 'f1' } } },
    }));
    const readAttachment = vi.fn(async () => ({
      attachment: { id: 'f1', name: 'board.jpg', mimeType: 'image/jpeg', path: join(dir, 'f1.bin') },
      data: Buffer.from([1, 2, 3]),
    }));
    const { host } = setup({ call, readAttachment });
    const res = await host.invokePlugin({ ...baseReq, op: 'observe_board' });
    expect(res.ok).toBe(true);
    expect(res.files).toHaveLength(1);
    expect(res.files![0]).toMatchObject({ fileId: 'f1', name: 'board.jpg', mimeType: 'image/jpeg' });
    expect(res.files![0]!.path).toContain('board.jpg');
  });
});
