import { describe, it, expect } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NativeBackendId } from '@riffet/contracts';
import { createApp } from '../app.js';

const MASTER = 'plugin-call-test-master-token-with-more-than-24-characters';
const ANDROID = { platform: 'android', appVersion: '1.0', capabilities: ['plugin.call'], allowControl: true };
const PLUGINS = [{
  id: 'riffet.mobile.reflex', name: 'Reflex', version: '0.1.0', enabled: true,
  permissions: ['events.read', 'nodes.query', 'act.discrete', 'vision.capture'],
  ops: ['snapshot', 'rules.list', 'rules.propose'], appScope: 'allowlist', allowedPackages: ['com.example.game'],
}];
type Call = { callId: string; capability: string; args: Record<string, unknown> };

async function boot() {
  const dir = await mkdtemp(join(tmpdir(), 'riffet-plugin-call-'));
  const booted = await createApp({ stateDir: dir, token: MASTER, cliPath: '/nonexistent/cursor-agent' });
  await booted.dispatch.close();
  await booted.app.listen({ host: '127.0.0.1', port: 0 });
  const port = (booted.app.server.address() as { port: number }).port;
  const host = `127.0.0.1:${port}`;
  const bearer = (token: string) => ({ host, authorization: `Bearer ${token}` });
  const streams: IncomingMessage[] = [];
  /** A paired device that reports `report` and answers each call it receives with `answer(call)`. */
  const device = async (report: object, answer?: (call: Call, upload: (name: string, mimeType: string, dataBase64: string) => Promise<string>) => unknown) => {
    const issued = booted.auth.issueDevice('Phone');
    await booted.app.inject({ method: 'PUT', url: '/api/devices/me', headers: bearer(issued.token), payload: report });
    const calls: Call[] = [];
    if (answer) {
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        const req = httpRequest({ host: '127.0.0.1', port, path: '/api/devices/me/stream', headers: bearer(issued.token) }, resolve); req.on('error', reject); req.end();
      });
      streams.push(response);
      let buffer = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => {
        buffer += chunk;
        let split: number;
        while ((split = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, split); buffer = buffer.slice(split + 2);
          const data = /^data: (.+)$/m.exec(block)?.[1];
          if (!/^event: call$/m.test(block) || !data) continue;
          const call = JSON.parse(data) as Call;
          calls.push(call);
          const upload = async (name: string, mimeType: string, dataBase64: string) => (await booted.app.inject({ method: 'POST', url: `/api/devices/me/calls/${call.callId}/files`, headers: bearer(issued.token), payload: { name, mimeType, dataBase64 } })).json().fileId as string;
          void (async () => booted.app.inject({ method: 'POST', url: `/api/devices/me/calls/${call.callId}/result`, headers: bearer(issued.token), payload: { ok: true, result: await answer(call, upload) as object } }))();
        }
      });
      response.on('error', () => undefined);
      const deadline = Date.now() + 3000;
      while (!booted.devices.online(issued.device.id) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    }
    return { id: issued.device.id, token: issued.token, calls };
  };
  const project = booted.store.createProject(dir, 'plugin');
  const mcp = (deviceId: string, backendId?: NativeBackendId) => {
    const session = booted.store.createSession({ projectId: project.id, kind: 'native', backendId, toolGroups: ['riffet.core', `device:${deviceId}`] });
    const spec = booted.riffetMcp.server(session.id)!;
    const token = (JSON.parse(readFileSync(spec.args[spec.args.indexOf('--credential') + 1]!, 'utf8')) as { credential: string }).credential;
    const rpc = (method: string, params?: unknown) => booted.app.inject({ method: 'POST', url: '/api/riffet-mcp', headers: bearer(token), payload: { method, params } }).then(response => response.json().result);
    return { session, rpc };
  };
  const close = async () => { for (const stream of streams) stream.destroy(); await booted.app.close(); await rm(dir, { recursive: true, force: true }); };
  return { ...booted, host, bearer, device, mcp, close };
}

describe('device_plugin_call injection', () => {
  it('lists the tool for Android and for devices reporting plugin.call, not for plain iOS', async () => {
    const booted = await boot();
    try {
      const names = async (report: object) => ((await booted.mcp((await booted.device(report)).id).rpc('tools/list')).tools as Array<{ name: string }>).map(tool => tool.name);
      // Android gets the bridge by platform even before it reports the capability; the call then gates on it.
      expect(await names({ ...ANDROID, capabilities: [] })).toContain('device_plugin_call');
      expect(await names({ platform: 'ios', appVersion: '1.0', capabilities: ['plugin.call'], allowControl: true })).toContain('device_plugin_call');
      const ios = await names({ platform: 'ios', appVersion: '1.0', capabilities: ['notify'], allowControl: true });
      expect(ios).not.toContain('device_plugin_call');
    } finally { await booted.close(); }
  });

  it('does not dispatch the tool to a conversation whose device is not a plugin-call device', async () => {
    const booted = await boot();
    try {
      const ios = await booted.device({ platform: 'ios', appVersion: '1.0', capabilities: ['notify'], allowControl: true });
      const result = await booted.mcp(ios.id).rpc('tools/call', { name: 'device_plugin_call', arguments: { pluginId: 'riffet.mobile.reflex', op: 'snapshot' } });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/^TOOL_NOT_AVAILABLE/);
    } finally { await booted.close(); }
  });
});

describe('device_plugin_call calls', () => {
  it('pins frame operations to one live stream and keeps ordinary plugin calls replayable', async () => {
    const booted = await boot();
    try {
      const { id } = await booted.device(ANDROID);
      const { session } = booted.mcp(id);
      const invoke = (op: string, signal?: AbortSignal, pluginId = 'riffet.mobile.screen-agent') => booted.devices.call({
        sessionId: session.id, deviceId: id, capability: 'plugin.call', timeoutMs: 5000,
        args: { pluginId, op, args: {} }, ...(signal ? { signal } : {}),
      });
      const bound = ['capture_frame', 'wait_visual', 'act_and_observe', 'entry_if_unchanged', 'round_if_unchanged', 'exit_if_unchanged', 'watch_frame', 'act_if_unchanged', 'act_gestures'];
      for (const op of bound) expect((await invoke(op)).error?.code).toBe('DEVICE_UNREACHABLE');
      const calls: Call[] = [];
      const connect = () => booted.devices.connect(id, (event, data) => {
        if (event === 'call') calls.push(data as Call);
      });
      const disconnect = connect();
      expect((await invoke('act_if_unchanged', AbortSignal.abort())).error?.code).toBe('DEVICE_CALL_CANCELLED');
      const realtime = ['start', 'summary', 'intent', 'stop'];
      const running = [...bound.map(op => invoke(op)), ...realtime.map(op => invoke(op, undefined, 'riffet.mobile.realtime-canvas'))];
      const status = invoke('status');
      expect(calls.map(call => call.args.op)).toEqual([...bound, ...realtime, 'status']);
      disconnect();
      const close = connect();
      expect(calls.slice(running.length + 1)).toEqual([calls[running.length]]);
      booted.devices.answer(id, calls[running.length]!.callId, { ok: true, result: {} });
      expect((await status).status).toBe('answered');
      for (const call of await Promise.all(running)) expect(call.error?.code).toBe('DEVICE_RESULT_UNKNOWN');
      const pending = invoke('act_if_unchanged');
      booted.devices.report(id, { ...ANDROID, mobilePlugins: [] });
      expect((await pending).error?.code).toBe('DEVICE_CAPABILITY_MISSING');
      close();
    } finally { await booted.close(); }
  });

  it('forwards pluginId/op/args under the plugin.call capability and returns the plugin result', async () => {
    const booted = await boot();
    try {
      const phone = await booted.device({ ...ANDROID, mobilePlugins: PLUGINS }, () => ({ snapshotId: 's1', nodes: [{ id: 'n1', text: 'Start' }] }));
      const { rpc } = booted.mcp(phone.id);
      const result = await rpc('tools/call', { name: 'device_plugin_call', arguments: {
        pluginId: 'riffet.mobile.reflex', op: 'snapshot', args: { depth: 2, includeText: true }, extra: 'dropped',
      } });
      expect(result.isError).toBeUndefined();
      expect(phone.calls.map(call => [call.capability, call.args])).toEqual([
        ['plugin.call', { pluginId: 'riffet.mobile.reflex', op: 'snapshot', args: { depth: 2, includeText: true } }],
      ]);
      expect(result.structuredContent.result).toMatchObject({ snapshotId: 's1', nodes: [{ id: 'n1' }] });
      expect(result.content[0].text).toContain('snapshotId');
    } finally { await booted.close(); }
  });

  it('rejects virtual-screen main targets before dispatch without limiting other ops or plugins', async () => {
    const booted = await boot();
    try {
      const pluginId = 'riffet.mobile.virtual-screen';
      const phone = await booted.device({ ...ANDROID, mobilePlugins: [...PLUGINS, {
        ...PLUGINS[0]!, id: pluginId, ops: ['tap', 'status', 'stream', 'stop'],
      }] }, () => ({ ok: true }));
      const { rpc } = booted.mcp(phone.id);
      const invoke = (id: string, op: string, args?: Record<string, unknown>) => rpc('tools/call', {
        name: 'device_plugin_call',
        arguments: { pluginId: id, op, ...(args === undefined ? {} : { args }) },
      });

      const denied = await invoke(pluginId, 'tap', { target: 'main', x: 10, y: 20 });
      expect(denied.isError).toBe(true);
      expect(denied.content[0].text).toMatch(/^DEVICE_NOT_ALLOWED/);
      for (const tool of ['device_observe', 'device_act', 'device_launch_app', 'device_virtual_*']) {
        expect(denied.content[0].text).toContain(tool);
      }
      expect(phone.calls).toHaveLength(0);

      const allowed = [
        { pluginId, op: 'status' },
        { pluginId, op: 'stream' },
        { pluginId, op: 'stop' },
        { pluginId, op: 'tap', args: { target: 'virtual', x: 10, y: 20 } },
        { pluginId: 'riffet.mobile.reflex', op: 'snapshot', args: { target: 'main' } },
      ];
      for (const call of allowed) {
        const result = await invoke(call.pluginId, call.op, call.args);
        expect(result.isError).toBeUndefined();
      }
      expect(phone.calls.map(call => call.args)).toEqual(allowed.map(call => ({
        pluginId: call.pluginId, op: call.op, args: call.args ?? {},
      })));
    } finally { await booted.close(); }
  });

  it('returns inline virtual captures once as image content and skips inactive plugins', async () => {
    const booted = await boot();
    try {
      const pluginId = 'riffet.mobile.virtual-screen';
      const mobilePlugins = [{ ...PLUGINS[0]!, active: false }, { ...PLUGINS[0]!, id: pluginId, ops: ['capture', 'status'] }];
      const phone = await booted.device({ ...ANDROID, mobilePlugins }, call =>
        call.args.op === 'capture' ? { jpegBase64: '/9j/2Q==', displayId: 8 } : { running: true });
      const { rpc } = booted.mcp(phone.id, 'codex');
      const inactive = await rpc('tools/call', { name: 'device_plugin_call', arguments: { pluginId: PLUGINS[0]!.id, op: 'snapshot' } });
      expect(inactive.content[0].text).toContain('DEVICE_CAPABILITY_MISSING');
      const frame = await rpc('tools/call', { name: 'device_plugin_call', arguments: { pluginId, op: 'capture' } });
      expect(phone.calls).toHaveLength(1);
      expect(frame.structuredContent.result).toEqual({ displayId: 8 });
      expect(frame.content[0].text).not.toContain('jpegBase64');
      expect(frame.content[1]).toEqual({ type: 'image', mimeType: 'image/jpeg', data: '/9j/2Q==' });
      const claudeMcp = booted.mcp(phone.id, 'claude');
      const claude = await claudeMcp.rpc('tools/call', { name: 'device_plugin_call', arguments: { pluginId, op: 'capture' } });
      expect(claude.structuredContent).toBeUndefined();
      expect(claude.content).toEqual(frame.content);
      const status = await claudeMcp.rpc('tools/call', { name: 'device_plugin_call', arguments: { pluginId, op: 'status' } });
      expect(status.structuredContent.result).toEqual({ running: true });
    } finally { await booted.close(); }
  });

  it('defaults args to an empty object and validates pluginId/op/args', async () => {
    const booted = await boot();
    try {
      const phone = await booted.device(ANDROID, () => ({ ok: true }));
      const { rpc } = booted.mcp(phone.id);
      await rpc('tools/call', { name: 'device_plugin_call', arguments: { pluginId: 'riffet.mobile.reflex', op: 'rules.list' } });
      expect(phone.calls[0]!.args).toEqual({ pluginId: 'riffet.mobile.reflex', op: 'rules.list', args: {} });
      const badPlugin = await rpc('tools/call', { name: 'device_plugin_call', arguments: { pluginId: '', op: 'snapshot' } });
      expect(badPlugin.isError).toBe(true);
      expect(badPlugin.content[0].text).toMatch(/^INVALID_ARGUMENT: pluginId/);
      const badArgs = await rpc('tools/call', { name: 'device_plugin_call', arguments: { pluginId: 'p', op: 'snapshot', args: [1, 2] } });
      expect(badArgs.content[0].text).toMatch(/^INVALID_ARGUMENT: args must be an object/);
    } finally { await booted.close(); }
  });

  it('reports DEVICE_CAPABILITY_MISSING for an Android device that has not reported plugin.call', async () => {
    const booted = await boot();
    try {
      const phone = await booted.device({ platform: 'android', appVersion: '1.0', capabilities: ['notify'], allowControl: true });
      const result = await booted.mcp(phone.id).rpc('tools/call', { name: 'device_plugin_call', arguments: { pluginId: 'p', op: 'snapshot' } });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/^DEVICE_CAPABILITY_MISSING/);
      expect(phone.calls).toHaveLength(0);
    } finally { await booted.close(); }
  });

  it('attaches files and preview images from the plugin result like other device tools', async () => {
    const booted = await boot();
    try {
      const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';
      const phone = await booted.device(ANDROID, async (_call, upload) => ({ fileIds: [await upload('frame.png', 'image/png', PNG)] }));
      const { rpc } = booted.mcp(phone.id);
      const result = await rpc('tools/call', { name: 'device_plugin_call', arguments: { pluginId: 'riffet.mobile.reflex', op: 'vision.capture' } });
      expect(result.isError).toBeUndefined();
      expect(result.content.some((block: { type: string }) => block.type === 'image')).toBe(true);
      expect(result.structuredContent.result.files[0]).toMatchObject({ name: 'frame.png', mimeType: 'image/png' });
    } finally { await booted.close(); }
  });

  it('attaches singular screenshot references only when uploaded for the same call', async () => {
    const booted = await boot();
    try {
      const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';
      let previousId: string;
      const phone = await booted.device(ANDROID, async (call, upload) => {
        const id = await upload('frame.png', 'image/png', PNG);
        if (call.args.op === 'vision.capture') {
          previousId = id;
          return { fileId: id };
        }
        if (call.args.op === 'vision.observe') return { screenshotFileId: id, fileId: previousId };
        return { screenshotFileId: previousId };
      });
      const { rpc } = booted.mcp(phone.id);
      const run = (op: string) => rpc('tools/call', { name: 'device_plugin_call', arguments: { pluginId: 'riffet.mobile.reflex', op } });
      const capture = await run('vision.capture');
      expect(capture.structuredContent.result).toMatchObject({ fileId: expect.any(String), files: [{ name: 'frame.png' }] });
      expect(capture.content.map((block: { type: string }) => block.type)).toEqual(['text', 'image']);

      const observe = await run('vision.observe');
      expect(observe.structuredContent.result).toMatchObject({ screenshotFileId: expect.any(String), fileId: capture.structuredContent.result.fileId, files: [{ name: 'frame.png' }] });
      expect(observe.content.map((block: { type: string }) => block.type)).toEqual(['text', 'image']);

      const stale = await run('vision.stale');
      expect(stale.structuredContent.result).toEqual({ screenshotFileId: capture.structuredContent.result.fileId });
      expect(stale.content.map((block: { type: string }) => block.type)).toEqual(['text']);
    } finally { await booted.close(); }
  });
});

describe('mobilePlugins persistence', () => {
  it('persists a report and returns it from GET /api/devices and list_devices', async () => {
    const booted = await boot();
    try {
      const phone = await booted.device({ ...ANDROID, mobilePlugins: PLUGINS });
      const listed = await booted.app.inject({ method: 'GET', url: '/api/devices', headers: booted.bearer(phone.token) });
      // The device bearer can read the device list too; its own record carries the inventory.
      const record = listed.json().devices.find((item: { id: string }) => item.id === phone.id);
      expect(record.mobilePlugins).toEqual(PLUGINS);
      const mcp = booted.mcp(phone.id);
      const leave = booted.devices.attend(phone.id);
      const result = await mcp.rpc('tools/call', { name: 'list_devices', arguments: {} });
      leave();
      expect(result.structuredContent.devices[0]).toMatchObject({ online: true, controlConnected: false });
      const devices = result.structuredContent.devices as Array<{ id: string; mobilePlugins?: unknown }>;
      expect(devices.find(item => item.id === phone.id)?.mobilePlugins).toEqual(PLUGINS);
    } finally { await booted.close(); }
  });

  it('rejects a malformed mobilePlugins report with INVALID_DEVICE_REPORT', async () => {
    const booted = await boot();
    try {
      const issued = booted.auth.issueDevice('Phone');
      const response = await booted.app.inject({
        method: 'PUT', url: '/api/devices/me', headers: booted.bearer(issued.token),
        payload: { ...ANDROID, mobilePlugins: [{ id: 'p', name: 'P', version: '1', enabled: true, permissions: [], ops: [], appScope: 'weird' }] },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe('INVALID_DEVICE_REPORT');
    } finally { await booted.close(); }
  });

  it('keeps older clients working when mobilePlugins is omitted', async () => {
    const booted = await boot();
    try {
      const phone = await booted.device(ANDROID);
      const record = booted.auth.device(phone.id);
      expect(record?.mobilePlugins).toBeUndefined();
      const info = booted.devices.info(booted.auth.device(phone.id)!);
      expect(info.mobilePlugins).toBeUndefined();
    } finally { await booted.close(); }
  });
});
