import { controlReceipt } from './control-receipt.js';
import { AgentCallStore } from '../agent-calls/store.js';
import { describe, it, expect, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../app.js';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';
const MASTER = 'screen-tools-test-master-token-with-more-than-24-characters';
const ANDROID = { platform: 'android', appVersion: '1.0', capabilities: ['screen.observe', 'screen.act', 'app.launch'], allowControl: true };
const CONDITIONAL = { ...ANDROID, capabilities: [...ANDROID.capabilities, 'screen.act.conditional'] };
const CONDITIONAL_BATCH = {
  snapshotId: 's1',
  steps: [
    { action: 'tap', ref: '@e12' },
    { action: 'type_when', target: { resourceId: 'query', focused: true }, text: 'Bluetooth', timeoutMs: 2000 },
    { action: 'wait_for', target: { label: 'Bluetooth' } },
  ],
  observe: true,
};
type Call = { callId: string; capability: string; args: Record<string, unknown> };

async function boot() {
  const dir = await mkdtemp(join(tmpdir(), 'riffet-screen-'));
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
    return { id: issued.device.id, calls };
  };
  const project = booted.store.createProject(dir, 'screen');
  const mcp = (...deviceIds: string[]) => {
    const session = booted.store.createSession({ projectId: project.id, kind: 'native', toolGroups: ['riffet.core', ...deviceIds.map(id => `device:${id}` as const)] });
    const spec = booted.riffetMcp.server(session.id)!;
    const token = (JSON.parse(readFileSync(spec.args[spec.args.indexOf('--credential') + 1]!, 'utf8')) as { credential: string }).credential;
    const rpc = (method: string, params?: unknown) => booted.app.inject({ method: 'POST', url: '/api/riffet-mcp', headers: bearer(token), payload: { method, params } }).then(response => response.json().result);
    return { session, rpc };
  };
  const close = async () => { for (const stream of streams) stream.destroy(); await booted.app.close(); await rm(dir, { recursive: true, force: true }); };
  return { ...booted, host, device, mcp, close };
}

describe('screen tools (T1)', () => {
  // The device's gate is the boundary; the agent must not be able to smuggle a grant or an override past it.
  it('forwards only allowlisted fields and refuses to authorize a payment', async () => {
    const booted = await boot();
    try {
      const phone = await booted.device(ANDROID, call => call.args.authorize ? { grantId: 'g1', app: 'com.tencent.mm', action: 'send', expiresAt: '2026-11-05T00:00:00Z' } : { untrusted: true, snapshotId: 's2', steps: [{ action: 'tap', ok: true, effect: 'done' }] });
      const { rpc } = booted.mcp(phone.id);
      const acted = await rpc('tools/call', { name: 'device_act', arguments: {
        steps: [{ action: 'tap', ref: '@e8', authorizedBy: 'owner', force: true, category: null }, { action: 'type', text: 'hi', x: 5, y: 6, submit: true, grant: 'g0' }],
        observe: true, policy: 'allow', grant: 'g1', confirmed: true,
      } });
      expect(acted.isError).toBeUndefined();
      const authorized = await rpc('tools/call', { name: 'device_authorize', arguments: { app: 'com.tencent.mm', action: 'send', summary: 'Send', content: '晚上七点见', validMinutes: 60, confirmed: true, owner: true } });
      expect(authorized.isError).toBeUndefined();
      expect(phone.calls.map(call => call.args)).toEqual([
        { steps: [{ action: 'tap', ref: '@e8' }, { action: 'type', text: 'hi', submit: true }], observe: true },
        { authorize: { app: 'com.tencent.mm', action: 'send', summary: 'Send', content: '晚上七点见', validMinutes: 60 } },
      ]);
      const pay = await rpc('tools/call', { name: 'device_authorize', arguments: { app: 'com.tencent.mm', action: 'pay', summary: 'Pay 10', validMinutes: 5 } });
      expect(pay.isError).toBe(true);
      expect(pay.content[0].text).toMatch(/^INVALID_ARGUMENT: payments/);
      expect(booted.store.db.prepare('SELECT id FROM device_calls').all()).toHaveLength(2);
    } finally { await booted.close(); }
  });

  it('records a stopped batch as a failed device action and marks the MCP result as an error', async () => {
    const booted = await boot();
    try {
      const phone = await booted.device(ANDROID, () => ({
        untrusted: true, package: 'com.tencent.mm', snapshotId: 's3', stoppedAt: 1,
        steps: [{ action: 'tap', ok: true, effect: 'place_changed', target: '张三' }, { action: 'tap', ok: false, code: 'DEVICE_HANDOFF_REQUIRED', message: 'Payments are done by the owner', target: '转账', category: 'pay' }],
      }));
      const { session, rpc } = booted.mcp(phone.id);
      const result = await rpc('tools/call', { name: 'device_act', arguments: { steps: [{ action: 'tap', ref: '@e3' }, { action: 'tap', ref: '@e9' }, { action: 'back' }] } });
      expect(result.isError).toBe(true);
      expect(result.content[0].text.split('\n')[0]).toBe('DEVICE_HANDOFF_REQUIRED: Payments are done by the owner');
      expect(result.content[0].text).toContain('"untrusted":true');
      const login = await booted.app.inject({ method: 'POST', url: '/api/auth/login', headers: { host: booted.host }, payload: { token: MASTER } });
      const cookie = { host: booted.host, cookie: String(login.headers['set-cookie']).split(';')[0]! };
      const listed = await booted.app.inject({ method: 'GET', url: `/api/sessions/${session.id}/device-actions`, headers: cookie });
      expect(listed.statusCode).toBe(200);
      expect(listed.json()).toEqual([expect.objectContaining({
        sessionId: session.id, deviceId: phone.id, kind: 'act', package: 'com.tencent.mm', ok: false, code: 'DEVICE_HANDOFF_REQUIRED', category: 'pay',
        steps: [{ action: 'tap', target: '张三', effect: 'place_changed' }, { action: 'tap', target: '转账', code: 'DEVICE_HANDOFF_REQUIRED' }],
      })]);
    } finally { await booted.close(); }
  });

  it('selects the conditional capability only for an eligible requested device and records a stopped batch', async () => {
    const booted = await boot();
    try {
      const [tap, type, wait] = CONDITIONAL_BATCH.steps;
      const batch = {
        ...CONDITIONAL_BATCH,
        steps: [{ ...tap, method: 'gesture' }, type, { ...wait, action: 'tap_when' }, wait],
      };
      const old = await booted.device(ANDROID, () => ({}));
      const noBase = await booted.device({ ...ANDROID, capabilities: ['screen.act.conditional'] }, () => ({}));
      const phone = await booted.device(CONDITIONAL, () => ({
        snapshotId: 's2', stoppedAt: 3,
        steps: [
          { action: 'tap', ok: true, effect: 'place_changed' },
          { action: 'type_when', ok: true, verified: 'match', effect: 'small_change' },
          { action: 'tap_when', ok: true },
          { action: 'wait_for', ok: false, code: 'TARGET_TIMEOUT' },
        ],
      }));
      const { session, rpc } = booted.mcp(phone.id, old.id, noBase.id);
      const act = (device: string) => rpc('tools/call', { name: 'device_act', arguments: { device, timeoutSeconds: 15, ...batch } });
      for (const unsupported of [old, noBase]) {
        expect((await act(unsupported.id)).content[0].text).toMatch(/^DEVICE_CAPABILITY_MISSING/);
        expect(unsupported.calls).toEqual([]);
      }
      const result = await act(phone.id);
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/^TARGET_TIMEOUT/);
      expect(phone.calls).toEqual([expect.objectContaining({ capability: 'screen.act.conditional', args: batch })]);
      expect(booted.devices.audit.list(session.id)).toEqual([expect.objectContaining({ kind: 'act', ok: false, code: 'TARGET_TIMEOUT' })]);
    } finally { await booted.close(); }
  });

  it('keeps button labels on the snapshot-bound channel and rejects mixed sequences before dispatch', async () => {
    const booted = await boot();
    try {
      const phone = await booted.device(CONDITIONAL, () => ({ steps: [] }));
      const { rpc } = booted.mcp(phone.id);
      const act = (steps: unknown[], extra = {}) => rpc('tools/call', {
        name: 'device_act', arguments: { snapshotId: 'fresh', observe: true, steps, ...extra },
      });
      const keys = ['A', 'B', 'A'];
      for (const steps of [['A', { action: 'tap', ref: '@e1' }], ['A', ' '], [{ action: 'tap_label', label: 'A' }]]) {
        expect((await act(steps)).isError).toBe(true);
      }
      expect((await act(keys, { snapshotId: undefined })).isError).toBe(true);
      expect((await act(keys, { observe: false })).isError).toBe(true);
      expect((await act(keys)).isError).toBeUndefined();
      expect(phone.calls).toEqual([expect.objectContaining({
        capability: 'screen.act.conditional',
        args: { snapshotId: 'fresh', observe: true, steps: keys.map(label => ({ action: 'tap_label', label })) },
      })]);
    } finally { await booted.close(); }
  });

  it('keeps search learning and reuse on the conditional path without accepting a fallback tap', async () => {
    const booted = await boot();
    try {
      const phone = await booted.device(CONDITIONAL, () => ({ searchId: 'learned', snapshotId: 'after', steps: [] }));
      const { rpc } = booted.mcp(phone.id);
      const act = (steps: object[], extra = {}) => rpc('tools/call', {
        name: 'device_act', arguments: { snapshotId: 'fresh', observe: true, steps, ...extra },
      });
      const learn = { action: 'learn_search', ref: '@e1', resultId: 'results', text: 'first' };
      const search = { action: 'search', searchId: 'learned', text: 'second' };
      expect((await act([learn])).content[0].text).toContain('"searchId":"learned"');
      expect((await act([search])).isError).toBeUndefined();
      for (const steps of [[learn, search], [{ ...search, x: 2, y: 1 }], [{ ...learn, submit: true }], [{ ...search, text: '' }]]) {
        expect((await act(steps)).isError).toBe(true);
      }
      expect((await act([search], { observe: false })).isError).toBe(true);
      expect(phone.calls).toEqual([learn, search].map(step => expect.objectContaining({
        capability: 'screen.act.conditional', args: { snapshotId: 'fresh', observe: true, steps: [step] },
      })));
    } finally { await booted.close(); }
  });

  it('forwards wait_change and guards over the conditional capability', async () => {
    const booted = await boot();
    try {
      const [, type, wait] = CONDITIONAL_BATCH.steps;
      const guard = { resourceId: 'status', label: 'Ready' };
      const waitChange = { action: 'wait_change', target: { resourceId: 'status' }, timeoutMs: 2000 };
      const batch = {
        ...CONDITIONAL_BATCH,
        steps: [{ ...type, guard }, { ...wait, action: 'tap_when', guard: { resourceId: 'input', label: '' } }, waitChange],
      };
      const phone = await booted.device(CONDITIONAL, () => ({
        snapshotId: 's2', observation: { snapshotId: 's2' },
        stoppedAt: 0, steps: [{ action: 'type_when', ok: false, code: 'GUARD_CHANGED' }],
      }));
      const { rpc } = booted.mcp(phone.id);
      const result = await rpc('tools/call', { name: 'device_act', arguments: batch });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/^GUARD_CHANGED/);
      expect(result.content[0].text).toContain('"observation":{"snapshotId":"s2"}');
      expect(phone.calls).toEqual([expect.objectContaining({ capability: 'screen.act.conditional', args: batch })]);
      for (const step of [{ action: 'tap', ref: '@e1' }, { action: 'scroll', ref: '@e2', direction: 'down' }]) {
        const single = { snapshotId: 's2', steps: [step], observe: true };
        await rpc('tools/call', { name: 'device_act', arguments: single });
        expect(phone.calls.at(-1)).toMatchObject({ capability: 'screen.act.conditional', args: single });
      }
    } finally { await booted.close(); }
  });

  it('passes an identity-bound reading intact and never retries the tap without the identity', async () => {
    const booted = await boot();
    try {
      const batch = {
        snapshotId: 's1', observe: true,
        steps: [{ action: 'tap', ref: '@e1' }, { action: 'wait_change', identity: '@e3', target: { resourceId: 'count' } }],
      };
      const receipt = {
        snapshotId: 's2', observation: { snapshotId: 's2', windows: [] },
        steps: [{ action: 'tap', ok: true }, { action: 'wait_change', ok: true, verified: 'stable' }],
      };
      const phone = await booted.device(CONDITIONAL, () => receipt);
      const old = await booted.device(CONDITIONAL, () => ({
        stoppedAt: 0, steps: [{ action: 'tap', ok: false, code: 'INVALID_ARGUMENT' }],
      }));
      const { rpc } = booted.mcp(phone.id, old.id);
      const act = (device: string) => rpc('tools/call', { name: 'device_act', arguments: { device, ...batch } });
      expect((await act(phone.id)).structuredContent.result).toEqual(receipt);
      expect((await act(old.id)).isError).toBe(true);
      for (const device of [phone, old]) {
        expect(device.calls).toEqual([expect.objectContaining({ capability: 'screen.act.conditional', args: batch })]);
      }
    } finally { await booted.close(); }
  });

  it('rejects the whole conditional batch before creating a call when any step is invalid', async () => {
    const booted = await boot();
    try {
      const phone = await booted.device(CONDITIONAL, () => ({}));
      const { rpc } = booted.mcp(phone.id);
      const [tap, type, wait] = CONDITIONAL_BATCH.steps;
      const withSteps = (...steps: object[]) => ({ ...CONDITIONAL_BATCH, steps });
      const gesture = { ...tap, method: 'gesture' };
      const tapWhen = { ...wait, action: 'tap_when' };
      const waitChange = { action: 'wait_change', target: { resourceId: 'status' } };
      const watched = { ...waitChange, identity: '@e3' };
      const guard = { resourceId: 'status', label: 'Ready' };
      const scroll = { action: 'scroll', ref: '@e7', direction: 'down' };
      const invalidBatches = [
        { ...withSteps(tap), observe: false },
        { ...withSteps(scroll), observe: undefined },
        withSteps({ action: 'scroll', direction: 'down' }),
        withSteps({ ...scroll, direction: 'right' }),
        withSteps({ ...scroll, x: 3 }),
        withSteps(scroll, wait),
        withSteps(gesture),
        { steps: [gesture] },
        { ...withSteps(waitChange), observe: false },
        withSteps(watched),
        withSteps(tapWhen, watched),
        withSteps(tap, wait, watched),
        withSteps(gesture, watched),
        withSteps(tap, { ...watched, identity: tap.ref }),
        withSteps(tap, { ...watched, identity: 'item' }),
        withSteps(tap, { ...watched, identity: null }),
        { ...withSteps(tap, watched), observe: false },
        { steps: [tap, watched], observe: true },
        { steps: [{ ...tap, identity: '@e3' }] },
        withSteps(waitChange, wait),
        withSteps({ ...waitChange, target: { resourceId: 'status', label: 'Ready' } }),
        withSteps({ ...waitChange, target: { resourceId: ' ' } }),
        { ...withSteps({ ...type, guard }), observe: undefined },
        withSteps({ ...type, guard: { resourceId: 'status' } }),
        withSteps({ ...type, guard: { ...guard, label: '' } }),
        withSteps({ ...tapWhen, guard: { ...guard, label: ' ' } }, wait),
        withSteps({ ...tapWhen, guard: { label: '' } }, wait),
        withSteps({ ...type, guard: { ...guard, ref: '@e1' } }),
        withSteps({ ...wait, guard }),
        withSteps({ ...tap, guard }, wait),
        { steps: [{ ...tap, guard }] },
        withSteps(gesture, wait),
        withSteps({ ...gesture, method: 'unknown' }, type),
        withSteps({ ...gesture, x: 1, y: 2 }, type),
        withSteps(wait, gesture, type),
        withSteps(tapWhen),
        withSteps({ ...tapWhen, method: 'gesture' }, wait),
        withSteps({ ...tapWhen, x: 1, y: 2 }, wait),
        withSteps({ ...tapWhen, target: { focused: true } }, wait),
        { steps: [tap, type] },
        { ...CONDITIONAL_BATCH, snapshotId: 's'.repeat(101) },
        { ...CONDITIONAL_BATCH, repeat: 2 },
        withSteps({ ...tap, x: 1, y: 2 }, type),
        withSteps(tap, type, tap),
        withSteps(tap, { ...type, submit: true }),
        withSteps(tap, { ...type, text: 'x'.repeat(5001) }),
        withSteps(tap, { ...type, target: { label: 'Query' } }),
        withSteps(tap, { ...wait, target: { focused: true } }),
        withSteps(tap, { ...wait, target: { label: 'Bluetooth', focused: false } }),
        withSteps(tap, { ...wait, target: { label: '' } }),
        withSteps(tap, { ...wait, target: { label: 'x'.repeat(301) } }),
        withSteps(tap, { ...wait, target: { label: 'Bluetooth', package: 'some.other.app' } }),
        withSteps(tap, { ...wait, timeoutMs: 0 }),
        withSteps(tap, { ...wait, timeoutMs: null }),
        withSteps(tap, { action: 'back' }, wait),
        { steps: [{ action: 'type', text: 'Bluetooth', target: { resourceId: 'query' } }] },
      ];
      for (const args of invalidBatches) {
        const result = await rpc('tools/call', { name: 'device_act', arguments: args });
        expect(result.content[0].text, JSON.stringify(args).slice(0, 150)).toMatch(/^INVALID_ARGUMENT/);
      }
      expect(phone.calls).toEqual([]);
      expect(booted.store.db.prepare('SELECT id FROM device_calls').all()).toEqual([]);
    } finally { await booted.close(); }
  });

  it('requires observation permission before launching with a screen and cancels on revocation', async () => {
    const booted = await boot();
    try {
      const bare = { ...ANDROID, capabilities: ['app.launch'] };
      const restricted = await booted.device(bare, () => ({ foreground: true }));
      const launch = { name: 'device_launch_app', arguments: { package: 'com.example.app', observe: true } };
      const denied = await booted.mcp(restricted.id).rpc('tools/call', launch);
      expect(denied.content[0].text).toMatch(/^DEVICE_CAPABILITY_MISSING/);
      expect(restricted.calls).toHaveLength(0);
      const observation = { package: 'com.example.app', snapshotId: 'fresh', windows: [] };
      const phone = await booted.device(ANDROID, () => ({ foreground: true, observation }));
      const reply = await booted.mcp(phone.id).rpc('tools/call', launch);
      expect(reply.structuredContent.result.observation).toEqual(observation);
      expect(phone.calls[0]?.args).toEqual(launch.arguments);

      const { id } = await booted.device(ANDROID);
      const disconnect = booted.devices.connect(id, () => {});
      const input = { deviceId: id, sessionId: booted.mcp(id).session.id, capability: 'app.launch' as const, timeoutMs: 5000 };
      const pending = booted.devices.call({ ...input, args: launch.arguments });
      booted.devices.report(id, bare);
      expect((await pending).error?.code).toBe('DEVICE_CAPABILITY_MISSING');
      disconnect();
    } finally { await booted.close(); }
  });

  it('does not replay a partially executed batch or a launch, but still replays a list request', async () => {
    const booted = await boot();
    try {
      const { id } = await booted.device(ANDROID);
      const { session } = booted.mcp(id);
      const input = { sessionId: session.id, deviceId: id, timeoutMs: 5000 };
      const calls: Call[] = [];
      const connect = () => booted.devices.connect(id, (event, data) => {
        if (event === 'call') calls.push(data as Call);
      });
      const disconnect = connect();
      const batch = booted.devices.call({ ...input, capability: 'screen.act', args: {
        steps: [{ action: 'tap', x: 100, y: 100 }, { action: 'back' }],
      } });
      const launch = booted.devices.call({ ...input, capability: 'app.launch', args: { package: 'com.example.app' } });
      const list = booted.devices.call({ ...input, capability: 'app.launch', args: { list: true } });
      expect(calls).toHaveLength(3);
      disconnect();
      const close = connect();
      expect(calls.slice(3)).toEqual([calls[2]]);
      for (const call of await Promise.all([batch, launch])) expect(call.error?.code).toBe('DEVICE_RESULT_UNKNOWN');
      expect(() => booted.devices.answer(id, calls[0]!.callId, { ok: true, result: {} })).toThrow(/already cancelled/);
      booted.devices.answer(id, calls[2]!.callId, { ok: true, result: {} });
      expect((await list).status).toBe('answered');
      close();
    } finally { await booted.close(); }
  });

  it('turning control off cancels queued and in-flight calls while leaving the appearance switch independent', async () => {
    const booted = await boot();
    try {
      const report = { ...ANDROID, capabilities: [...ANDROID.capabilities, 'riffet.appearance', 'plugin.call'] };
      const { id } = await booted.device(report);
      const { session } = booted.mcp(id);
      const input = { sessionId: session.id, deviceId: id, timeoutMs: 5000 };
      const queued = booted.devices.call({ ...input, capability: 'screen.observe', args: {} });
      booted.devices.report(id, { ...report, allowControl: false });
      booted.devices.report(id, report);
      const calls: Call[] = [];
      const close = booted.devices.connect(id, (event, data) => {
        if (event === 'call') calls.push(data as Call);
      });
      expect(calls).toEqual([]);
      const write = booted.devices.call({ ...input, capability: 'screen.act', args: { steps: [{ action: 'back' }] } });
      const frame = booted.devices.call({ ...input, capability: 'plugin.call', args: { pluginId: 'riffet.mobile.virtual-screen' } });
      const appearance = booted.devices.call({ ...input, capability: 'riffet.appearance', args: {} });
      booted.devices.report(id, report);
      expect(booted.devices.get(calls[0]!.callId)?.status).toBe('pending');
      booted.devices.report(id, { ...report, allowControl: false });
      for (const call of await Promise.all([queued, write, frame])) expect(call.error?.code).toBe('DEVICE_NOT_ALLOWED');
      booted.devices.answer(id, calls[2]!.callId, { ok: true, result: {} });
      expect((await appearance).status).toBe('answered');
      close();
    } finally { await booted.close(); }
  });

  it('binds a conditional call to its selected stream and closes it on disconnect or revoked control', async () => {
    const booted = await boot();
    try {
      const phone = await booted.device(CONDITIONAL);
      const { rpc } = booted.mcp(phone.id);
      const act = () => rpc('tools/call', { name: 'device_act', arguments: CONDITIONAL_BATCH });
      expect((await act()).content[0].text).toMatch(/^DEVICE_UNREACHABLE/);

      let sent: (call: Call) => void;
      const nextCall = () => new Promise<Call>(resolve => { sent = resolve; });
      const originalCalls: Call[] = [];
      const closeOriginal = booted.devices.connect(phone.id, (event, data) => {
        if (event === 'call') originalCalls.push(data as Call);
      });
      const closeSelected = booted.devices.connect(phone.id, (event, data) => {
        if (event === 'call') sent(data as Call);
      });
      const received = nextCall();
      const pending = act();
      const call = await received;
      expect(originalCalls).toEqual([]);
      closeSelected();
      expect((await pending).content[0].text).toMatch(/^DEVICE_RESULT_UNKNOWN/);
      expect(() => booted.devices.answer(phone.id, call.callId, { ok: true, result: {} })).toThrow(/already cancelled/);

      const reconnectedCalls: Call[] = [];
      const closeReconnected = booted.devices.connect(phone.id, (event, data) => {
        if (event !== 'call') return;
        reconnectedCalls.push(data as Call);
        sent(data as Call);
      });
      expect(reconnectedCalls).toEqual([]);
      for (const [report, code] of [
        [{ ...CONDITIONAL, allowControl: false }, 'DEVICE_NOT_ALLOWED'],
        [ANDROID, 'DEVICE_CAPABILITY_MISSING'],
      ] as const) {
        const next = nextCall();
        const running = act();
        await next;
        booted.devices.report(phone.id, report);
        expect((await running).content[0].text).toMatch(new RegExp(`^${code}`));
        booted.devices.report(phone.id, CONDITIONAL);
      }
      const closeLatest = booted.devices.connect(phone.id, (event, data) => {
        if (event === 'call') reconnectedCalls.push(data as Call);
      });
      expect(reconnectedCalls).toHaveLength(2);
      closeLatest();
      closeReconnected();
      closeOriginal();
    } finally { await booted.close(); }
  });

  it('lists the screen tools for an Android phone only', async () => {
    const booted = await boot();
    try {
      const names = async (report: object) => ((await booted.mcp((await booted.device(report)).id).rpc('tools/list')).tools as Array<{ name: string }>).map(tool => tool.name);
      expect(await names({ ...ANDROID, capabilities: [], allowControl: false })).toEqual(expect.arrayContaining(['device_observe', 'device_act', 'device_authorize', 'device_launch_app', 'device_list_apps', 'device_help']));
      const ios = await names({ platform: 'ios', appVersion: '1.0', capabilities: ['notify'], allowControl: true });
      expect(ios).toContain('device_notify');
      expect(ios.filter(name => ['device_observe', 'device_act', 'device_authorize', 'device_help'].includes(name))).toEqual([]);
    } finally { await booted.close(); }
  });

  it('compacts multi-node screen windows into columns/rows for text output while keeping raw structuredContent', async () => {
    const booted = await boot();
    try {
      const nodes = Array.from({ length: 6 }, (_, i) => ({
        ref: `@e${i + 1}`,
        role: 'textview',
        text: `Item ${i + 1}`,
        resourceId: `row_${i + 1}`,
        bounds: [0, i * 100, 999, (i + 1) * 100],
        clickable: true,
        rowIndex: i,
      }));
      const phone = await booted.device(ANDROID, () => ({
        untrusted: true,
        snapshotId: 'snap-compact',
        package: 'com.example.catalog',
        windows: [{ id: 1, type: 'app', package: 'com.example.catalog', active: true, truncated: false, nodes }],
      }));
      const reply = await booted.mcp(phone.id).rpc('tools/call', { name: 'device_observe', arguments: {} });
      expect(reply.isError).toBeUndefined();
      // Programmatic callers still get raw `nodes` in structuredContent.
      expect(reply.structuredContent.result.windows[0].nodes).toEqual(nodes);
      // LLM text output uses columnar `{columns, rows}` and is strictly smaller than raw JSON.
      const textPayload = JSON.parse(reply.content[0].text as string);
      expect(textPayload.result.windows[0].nodes).toBeUndefined();
      expect(textPayload.result.windows[0].columns).toEqual(expect.arrayContaining(['ref', 'role', 'text', 'bounds']));
      expect(textPayload.result.windows[0].rows).toHaveLength(6);
      expect(reply.content[0].text.length).toBeLessThan(JSON.stringify(reply.structuredContent).length);
    } finally { await booted.close(); }
  });
});

describe('window tools (Mac, T0)', () => {
  const MAC = { platform: 'mac', appVersion: '1.0', capabilities: ['notify', 'window.capture'], allowControl: true };

  it('lists the window tools for a Mac only', async () => {
    const booted = await boot();
    try {
      const names = async (report: object) => ((await booted.mcp((await booted.device(report)).id).rpc('tools/list')).tools as Array<{ name: string }>).map(tool => tool.name);
      expect(await names({ ...MAC, capabilities: [], allowControl: false })).toEqual(expect.arrayContaining(['device_list_windows', 'device_capture_window']));
      expect((await names(ANDROID)).filter(name => name.includes('window'))).toEqual([]);
    } finally { await booted.close(); }
  });

  it('dispatches list and capture calls and returns the uploaded image', async () => {
    const booted = await boot();
    try {
      const mac = await booted.device(MAC, async (call, upload) => call.args.list
        ? { windows: [{ id: 42, app: 'Safari', title: 'Docs', width: 1200, height: 800, onScreen: true }] }
        : { fileIds: [await upload('window.png', 'image/png', PNG)] });
      const { rpc } = booted.mcp(mac.id);
      const listed = await rpc('tools/call', { name: 'device_list_windows', arguments: {} });
      expect(listed.isError).toBeUndefined();
      expect(listed.content[0].text).toContain('42\tSafari\tDocs\t1200x800');
      const captured = await rpc('tools/call', { name: 'device_capture_window', arguments: { windowId: 42, extra: true } });
      expect(captured.isError).toBeUndefined();
      expect(captured.content.some((block: { type: string }) => block.type === 'image')).toBe(true);
      expect(captured.structuredContent.result.files[0]).toMatchObject({ name: 'window.png', mimeType: 'image/png' });
      expect(mac.calls.map(call => [call.capability, call.args])).toEqual([['window.capture', { list: true }], ['window.capture', { windowId: 42 }]]);
      const bad = await rpc('tools/call', { name: 'device_capture_window', arguments: { windowId: 'x' } });
      expect(bad.content[0].text).toMatch(/^INVALID_ARGUMENT/);
    } finally { await booted.close(); }
  });

  it('reports DEVICE_CAPABILITY_MISSING when the Mac does not offer window capture', async () => {
    const booted = await boot();
    try {
      const mac = await booted.device({ ...MAC, capabilities: ['notify'] });
      const result = await booted.mcp(mac.id).rpc('tools/call', { name: 'device_capture_window', arguments: { windowId: 1 } });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/^DEVICE_CAPABILITY_MISSING/);
    } finally { await booted.close(); }
  });
});

const CANVAS = {
  ...ANDROID, capabilities: ['plugin.call', 'clipboard.read'],
  mobilePlugins: [{ id: 'riffet.mobile.screen-agent', name: 'Screen', version: '1.0.0', enabled: true, active: true,
    permissions: ['vision.capture', 'act.discrete'], ops: ['capture_frame', 'act_and_observe', 'wait_visual'] }],
};
const frame = { frameId: 'frame', width: 450, height: 1000, packageName: 'example.canvas' };
const tap = { frameId: 'frame', maxFrameAgeMs: 2000, steps: [{ action: 'tap', x: 50, y: 90 }], observe: true };

it('rejects an inactive screen plugin before dispatch even on a connected phone', async () => {
  const b = await boot();
  try {
    const phone = await b.device({ ...CANVAS, mobilePlugins: [{ ...CANVAS.mobilePlugins[0], active: false }] }, () => frame);
    const { session, rpc } = b.mcp(phone.id);
    b.store.updateSession(session.id, { toolGroups: ['riffet.core', 'riffet.agents', `device:${phone.id}`, `share-screen:${phone.id}`] });
    const call = (name: string, args: object) => rpc('tools/call', { name, arguments: args });
    const devices = (await call('list_devices', {})).structuredContent.devices;
    expect(devices).toMatchObject([{ controlConnected: true, canDelegateScreen: false, screenIssue: expect.any(String) }]);
    for (const result of [await call('device_observe', { canvas: true }), await call('agent_call', { screenDevice: phone.id })]) {
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('DEVICE_CAPABILITY_MISSING');
    }
    expect(phone.calls).toHaveLength(0);
  } finally { await b.close(); }
});

it('routes one timed canvas tap with readback, and learns only a confirmed observation region', async () => {
  const b = await boot();
  try {
    const phone = await b.device(CANVAS, call => call.args.op === 'act_and_observe' ? { ...frame, changed: true, executed: 1 } : frame);
    const { rpc, session } = b.mcp(phone.id);
    const action = (args: object) => rpc('tools/call', { name: 'device_act', arguments: args });
    for (const args of [{ ...tap, maxFrameAgeMs: undefined }, { ...tap, roi: [200,0,999,999] }, { ...tap, snapshotId: 'id' }]) {
      expect((await action(args)).isError).toBe(true);
    }
    for (const fields of [{ exitOnly: true }, { currentRound: 5, roundLabel: '#5' }, { entryLabel: 'Practice' }]) {
      expect((await action({ steps: tap.steps, observe: true, ...fields })).isError).toBe(true);
    }
    const changeRoi = [20,40,120,180];
    await action({ ...tap, pageKey: 'table', changeRoi, waitMs: 750 });
    expect(phone.calls.map(c => c.args)).toEqual([{ pluginId: 'riffet.mobile.screen-agent', op: 'act_and_observe',
      args: { frameId: 'frame', roi: [0,0,999,999], gestures: [{ type: 'tap', point: [50,90] }], maxFrameAgeMs: 2000, timeoutMs: 750, changeRoi } }]);
    expect(b.devices.audit.list(session.id)).toMatchObject([{ package: 'example.canvas', steps: [{ action: 'tap', effect: 'frame_changed' }] }]);
    const next = b.mcp(phone.id);
    const hint = async (pageKey: string, forgetRegion = false) => (await next.rpc('tools/call', {
      name: 'device_observe', arguments: { canvas: true, pageKey, forgetRegion },
    })).structuredContent.result.suggestedChangeRoi;
    expect(await hint('table')).toEqual(changeRoi);
    expect(await hint('lobby')).toBeUndefined();
    await hint('table', true);
    expect(await hint('table')).toBeUndefined();
    const old = await b.device(ANDROID, () => ({}));
    expect((await b.mcp(old.id).rpc('tools/call', { name: 'device_act', arguments: tap })).isError).toBe(true);
    expect(old.calls).toHaveLength(0);
  } finally { await b.close(); }
});

it('limits a delegated MCP session to canvas reads and guarded taps even with forged requests', async () => {
  const b = await boot();
  try {
    let fileId: string | undefined;
    const phone = await b.device(CANVAS, async (call, upload) => {
      if (call.args.op === 'capture_frame') {
        fileId = await upload('frame.png', 'image/png', PNG);
        return { ...frame, fileId };
      }
      if (call.args.op === 'wait_visual') b.store.updateSession(parent.id, { toolGroups: [`device:${phone.id}`] });
      return frame;
    });
    const parent = b.mcp(phone.id).session;
    b.store.updateSession(parent.id, { toolGroups: [`device:${phone.id}`, `share-screen:${phone.id}`] });
    const { session, rpc } = b.mcp();
    b.store.updateSession(session.id, { toolGroups: [`call-screen:${phone.id}`], origin: { kind: 'call', sessionId: parent.id } });
    const run = b.store.acceptNativeRun(session.id, crypto.randomUUID(), { text: 'test', attachmentIds: [], context: [] }, { mode: 'default' });
    new AgentCallStore(b.store.db).insert({ runId: run.id, callId: session.id, callerSessionId: parent.id, prompt: 'test', mode: 'work', createdAt: run.createdAt });
    const names = (await rpc('tools/list')).tools.map(({ name }: { name: string }) => name).filter((name: string) => name.startsWith('device_'));
    expect(names.sort()).toEqual(['device_act', 'device_observe']);
    const call = (name: string, args: object) => rpc('tools/call', { name, arguments: args });
    const observed = await call('device_observe', { canvas: true });
    expect(observed.structuredContent.result.frameId).toBe('frame');
    expect(observed.content.some((block: { type: string }) => block.type === 'image')).toBe(true);
    expect(fileId).toBeTruthy();
    expect(JSON.stringify(observed)).not.toContain(fileId!);
    expect(observed.structuredContent.result).not.toHaveProperty('files');
    expect((await call('device_act', tap)).isError).toBeUndefined();
    expect((await call('device_act', { steps: tap.steps })).isError).toBe(true);
    expect((await call('device_observe', { canvas: true, pageKey: 'table', forgetRegion: true })).isError).toBe(true);
    for (const name of ['device_plugin_call', 'device_clipboard_read', 'device_authorize', 'device_virtual_status']) {
      expect((await call(name, {})).isError).toBe(true);
    }
    const interrupted = await call('device_observe', { canvas: true, changeRoi: [0,0,300,300] });
    expect(interrupted.isError).toBe(true);
    expect(interrupted.content[0].text).toContain('DEVICE_NOT_ALLOWED');
    expect((await call('device_act', tap)).isError).toBe(true);
    expect(phone.calls).toHaveLength(3);
  } finally { await b.close(); }
});

it.each(['tap', 'watch'])('ends a delegated screen on owner handoff during %s even after reconnect', async source => {
  const b = await boot();
  try {
    const plugin = CANVAS.mobilePlugins[0]!;
    const phone = await b.device({ ...CANVAS, mobilePlugins: [{ ...plugin, ops: [...plugin.ops, 'watch_frame'] }] });
    const requests: string[] = [];
    const handoff = { ok: false, code: 'DEVICE_HANDOFF_REQUIRED', message: 'Owner required' };
    const connect = () => b.devices.connect(phone.id, (event, data) => {
      if (event !== 'call') return;
      const call = data as Call;
      requests.push(call.callId);
      if (call.args.op === 'watch_frame') return;
      b.devices.answer(phone.id, call.callId, source === 'tap' ? handoff : { ok: true, result: { ...frame, supportsDecisionWatch: true } });
    });
    let disconnect = connect();
    try {
      const parent = b.mcp(phone.id).session;
      b.store.updateSession(parent.id, { toolGroups: [`device:${phone.id}`, `share-screen:${phone.id}`] });
      const { session, rpc } = b.mcp();
      b.store.updateSession(session.id, { toolGroups: [`call-screen:${phone.id}`], origin: { kind: 'call', sessionId: parent.id } });
      const run = b.store.acceptNativeRun(session.id, crypto.randomUUID(), { text: 'test', attachmentIds: [], context: [] }, { mode: 'default' });
      new AgentCallStore(b.store.db).insert({ runId: run.id, callId: session.id, callerSessionId: parent.id, prompt: 'test', mode: 'work', createdAt: run.createdAt });
      const call = (name: string, args: object) => rpc('tools/call', { name, arguments: args });
      if (source === 'tap') {
        expect((await call('device_act', tap)).content[0].text).toContain('DEVICE_HANDOFF_REQUIRED');
      } else {
        await call('device_observe', {});
        expect(b.devices.get(requests[1]!)?.args.op).toBe('watch_frame');
        b.devices.answer(phone.id, requests[1]!, handoff);
      }
      disconnect();
      disconnect = connect();
      await vi.waitFor(() => expect(b.store.getSession(session.id).toolGroups).not.toContain(`call-screen:${phone.id}`));
      expect((await call('device_observe', { canvas: true })).isError).toBe(true);
      expect((await call('device_act', { ...tap, frameId: 'new' })).isError).toBe(true);
      expect(requests).toHaveLength(source === 'tap' ? 1 : 2);
      expect(b.store.getSession(parent.id).toolGroups).toContain(`share-screen:${phone.id}`);
    } finally { disconnect(); }
  } finally { await b.close(); }
});

it('enforces delegated entry, exact round identity and exit independently of the number of known settlements', async () => {
  const b = await boot();
  try {
    const visual = { packageName: 'example.canvas', region: [0, 60, 999, 900] as [number, number, number, number] };
    const scope = { entryLabels: ['Practice'], pageLabel: 'Practice room', roundPrefix: '#', visual };
    const ops = [...CANVAS.mobilePlugins[0]!.ops, 'entry_if_unchanged', 'round_if_unchanged', 'exit_if_unchanged'];
    let observed = { ...frame, supportsVisualRegion: false };
    const phone = await b.device({ ...CANVAS, mobilePlugins: [{ ...CANVAS.mobilePlugins[0], ops }] }, call =>
      call.args.op === 'entry_if_unchanged' ? { executed: 1, observationError: 'FRAME_CHANGED' }
        : call.args.op === 'round_if_unchanged' ? { ...observed, executed: 1, timedOut: true, changed: true }
          : call.args.op === 'exit_if_unchanged' ? { ...observed, executed: 1 } : observed);
    const { session: parent, rpc: ownerRpc } = b.mcp(phone.id);
    b.store.updateSession(parent.id, { toolGroups: ['riffet.agents', `device:${phone.id}`, `share-screen:${phone.id}`] });
    const { session, rpc } = b.mcp();
    b.store.updateSession(session.id, { toolGroups: [`call-screen:${phone.id}`], origin: { kind: 'call', sessionId: parent.id } });
    const run = b.store.acceptNativeRun(session.id, crypto.randomUUID(), { text: 'practice', attachmentIds: [], context: [] }, { mode: 'default' });
    new AgentCallStore(b.store.db).insert({
      runId: run.id, callId: session.id, callerSessionId: parent.id, prompt: 'practice', mode: 'work', createdAt: run.createdAt,
      screen: { startRound: 1, lastRound: 10, completedRounds: 0, navigating: true, scope },
    });
    const act = (fields: object) => rpc('tools/call', { name: 'device_act', arguments: { ...tap, ...fields } });
    const read = (fields: object) => rpc('tools/call', { name: 'device_observe', arguments: { canvas: true, ...fields } });
    expect((await read({ waitMs: -1, currentRound: 10 })).isError).toBe(true);
    for (const arg of [{ currentRound: 0, entryLabel: 'Buy in' }, { currentRound: 0 }, { currentRound: 4, roundLabel: '#0005' },
      { currentRound: 4, roundLabel: '#0004', pageLabel: 'Other' }, { currentRound: 4, roundLabel: '#4e0' }]) {
      expect((await act({ ...arg, completedRounds: 0 })).isError).toBe(true);
    }
    expect((await act({ currentRound: 0, entryLabel: 'Practice', visualPackage: 'other.app' })).isError).toBe(true);
    const enter = () => act({ entryLabel: 'Practice', roi: [40, 80, 60, 100] });
    await read({ waitMs: 1000 });
    expect((await enter()).content[0].text).toContain('DEVICE_CAPABILITY_MISSING');
    observed = { ...frame, supportsVisualRegion: true, packageName: 'other.app' };
    await read({ waitMs: 1000 });
    expect((await enter()).content[0].text).toContain('DEVICE_NOT_ALLOWED');
    observed = { ...frame, supportsVisualRegion: true };
    await read({});
    expect(phone.calls.map(c => c.args.op)).toEqual(['capture_frame', 'wait_visual', 'capture_frame']);
    expect(phone.calls[1]!.args.args).toEqual({ rois: [[0, 0, 999, 999]], timeoutMs: 1000 });
    phone.calls.length = 0;
    expect((await act({ currentRound: 0, completedRounds: 1, entryLabel: 'Practice' })).content[0].text).toContain('INVALID_ARGUMENT');
    expect((await act({ currentRound: 0, frameId: 'older', entryLabel: 'Practice' })).content[0].text).toContain('FRAME_CHANGED');
    const entry = await enter();
    expect(entry.structuredContent.result).toMatchObject({ executed: 1, observationError: 'FRAME_CHANGED', nextStep: expect.stringContaining('Never replay') });
    const resumed = await read({ currentRound: 4, settledRound: 4, completedRounds: 1, waitMs: 1000 });
    expect(resumed.structuredContent.result.screenProgress).toMatchObject({ completedRounds: 1, currentRound: 4, lastRound: 10, exitOnly: false });
    expect((await act({ roundLabel: '#0005' })).isError).toBeUndefined();
    expect(b.devices.audit.list(session.id)[0]).toMatchObject({ reportedRound: 5, steps: [{ effect: 'wait_timed_out' }] });
    expect(b.devices.audit.screenReport(parent.id, [phone.id]).roundReceipts).toEqual([]);
    expect(b.devices.audit.screenReport(session.id, ['other']).roundReceipts).toEqual([]);
    const end = await read({ currentRound: 10, completedRounds: 2, settledRound: 10 });
    expect(end.structuredContent.result.screenProgress).toMatchObject({ completedRounds: 2, exitOnly: true });
    expect(end.structuredContent.result.roundReceipts).toEqual([{ round: 5, dispatched: 1, waitTimeouts: 1, readbackFailed: 0, unconfirmed: 0 }]);
    expect((await act({ currentRound: 10, completedRounds: 2, roundLabel: '#0010' })).isError).toBe(true);
    expect((await act({ exitOnly: true, entryLabel: 'Practice' })).isError).toBe(true);
    expect((await act({ exitOnly: true })).isError).toBeUndefined();
    expect(phone.calls.map(c => c.args.op)).toEqual(['entry_if_unchanged','capture_frame','round_if_unchanged','capture_frame','exit_if_unchanged']);
    for (const index of [0, 2]) expect(phone.calls[index]!.args.args).toMatchObject({
      visualPackage: visual.packageName, visualRegion: visual.region, roi: [0, 0, 999, 999],
    });
    expect(phone.calls[2]!.args.args).toMatchObject({ pageLabel: scope.pageLabel, roundLabel: '#0005' });
    expect(phone.calls[4]!.args.args).not.toHaveProperty('visualRegion');
    expect(phone.calls[4]!.args.args).toMatchObject({ pageLabel: scope.pageLabel });
    const report = { name: 'agent_list', arguments: { screenCall: session.id } };
    expect((await ownerRpc('tools/call', report)).structuredContent).toMatchObject({
      lastExit: { dispatchConfirmed: true }, roundReceipts: [{ round: 5, dispatched: 1, waitTimeouts: 1 }],
    });
    const other = b.mcp(phone.id);
    b.store.updateSession(other.session.id, { toolGroups: ['riffet.agents', `device:${phone.id}`, `share-screen:${phone.id}`] });
    expect((await other.rpc('tools/call', report)).isError).toBe(true);
    b.store.updateSession(parent.id, { toolGroups: ['riffet.agents', `device:${phone.id}`] });
    expect((await ownerRpc('tools/call', report)).structuredContent.roundReceipts).toEqual([]);
    expect(phone.calls).toHaveLength(5);
  } finally { await b.close(); }
});

it('keeps a repeated wait suggestion on one stream, scoped to the session and viewport, and discards misses', async () => {
  const b = await boot();
  try {
    let changed = true, width = 450;
    const phone = await b.device(CANVAS, call => ({ ...frame, width, supportsFrameWait: true,
      ...(call.args.op === 'wait_visual' && { changed, timedOut: !changed }) }));
    const a = b.mcp(phone.id), other = b.mcp(phone.id);
    const region = [10, 100, 400, 700];
    const wait = async (caller = a) => (await caller.rpc('tools/call', {
      name: 'device_observe', arguments: { canvas: true, changeRoi: region },
    })).structuredContent.result.suggestedChangeRoi;
    expect(await wait()).toBeUndefined();
    expect(await wait()).toEqual(region);
    await a.rpc('tools/call', { name: 'device_observe', arguments: { canvas: true, waitMs: 700 } });
    expect(phone.calls.at(-1)!.args.args).toEqual({ frameId: 'frame', rois: [region, [0,0,999,999]], timeoutMs: 700 });
    const action = await a.rpc('tools/call', { name: 'device_act', arguments: tap });
    expect(action.structuredContent.result.timing).toMatchObject({ previousFrameToRequestMs: expect.any(Number), deviceRoundTripMs: expect.any(Number) });
    expect(await wait(other)).toBeUndefined();
    expect(phone.calls.at(-1)!.args.args).not.toHaveProperty('frameId');
    expect(await wait()).toBeUndefined();
    expect(await wait()).toEqual(region);
    width = 420;
    expect(await wait()).toBeUndefined();
    changed = false;
    expect(await wait()).toBeUndefined();
    changed = true;
    expect(await wait()).toBeUndefined();
    expect(await wait()).toEqual(region);
  } finally { await b.close(); }
});

it('waits for a recurring control in one guarded tap and never sends an unsupported request', async () => {
  const b = await boot();
  try {
    let supported = false;
    const phone = await b.device(CANVAS, call => call.args.op === 'capture_frame'
      ? { ...frame, supportsReturnWait: supported }
      : { ...frame, executed: 1, departed: true, returned: true });
    const { rpc } = b.mcp(phone.id);
    const read = () => rpc('tools/call', { name: 'device_observe', arguments: { canvas: true } });
    const area = [20, 60, 120, 180];
    const act = (extra = {}) => rpc('tools/call', { name: 'device_act', arguments: { ...tap, waitForReturn: area, waitMs: 700, ...extra } });
    await read();
    expect((await act()).isError).toBe(true);
    supported = true;
    await read();
    for (const invalid of [{ changeRoi: area }, { waitForReturn: [100, 200, 300, 400] }, { frameId: 'older' }]) {
      expect((await act(invalid)).isError).toBe(true);
    }
    expect((await act()).structuredContent.result).toMatchObject({ executed: 1, departed: true, returned: true });
    expect(phone.calls.map(c => c.args.op)).toEqual(['capture_frame', 'capture_frame', 'act_and_observe']);
    expect(phone.calls.at(-1)!.args.args).toMatchObject({ frameId: 'frame', waitForReturn: area, timeoutMs: 700 });
  } finally { await b.close(); }
});

it('observes while the model decides and rejects a tap after a transient change, even on return to the same picture', async () => {
  const b = await boot();
  try {
    const watchable = { ...CANVAS.mobilePlugins[0]!, ops: [...CANVAS.mobilePlugins[0]!.ops, 'watch_frame'] };
    let n = 0;
    const phone = await b.device({ ...CANVAS, mobilePlugins: [watchable] }, async (call, upload) => {
      if (call.args.op === 'watch_frame') {
        if (phone.calls.length > 2) return new Promise(() => {});
        return { ...frame, changed: true, samples: 2, frameId: 'brief', fileId: await upload('brief.png', 'image/png', PNG) };
      }
      return { ...frame, supportsDecisionWatch: true, frameId: ++n === 1 ? 'frame' : 'fresh',
        fileId: await upload('current.png', 'image/png', PNG), ...(call.args.op === 'act_and_observe' && { executed: 1 }) };
    });
    const { rpc, session } = b.mcp(phone.id);
    b.store.acceptNativeRun(session.id, crypto.randomUUID(), { text: 'test', attachmentIds: [], context: [] }, { mode: 'default' });
    const call = (name: string, args: object) => rpc('tools/call', { name, arguments: args });
    await call('device_observe', { view: 'visual' });
    await vi.waitFor(() => expect(phone.calls.map(c => c.args.op)).toEqual(['capture_frame', 'watch_frame', 'watch_frame']));
    expect(phone.calls[2]!.args.args).toMatchObject({ frameId: 'brief', decisionWatch: true });
    const denied = await call('device_act', { from: 'frame', tap: { point: [50, 90] }, maxAgeMs: 2000 });
    expect(denied.isError).toBe(true);
    expect(denied.structuredContent.result).toMatchObject({ frameId: 'fresh', actionError: 'FRAME_CHANGED', executed: 0, receipt: { input: 'not_sent' } });
    expect(denied.content.filter((item: { type: string }) => item.type === 'image')).toHaveLength(2);
    expect(b.devices.get(phone.calls[2]!.callId)).toBeUndefined();
    expect(phone.calls.some(c => c.args.op === 'act_and_observe')).toBe(false);
    expect(b.devices.audit.list(session.id)).toMatchObject([{ ok: false, code: 'FRAME_CHANGED' }]);
    expect((await call('device_observe', { from: 'fresh' })).isError).toBeFalsy();
    const acted = await call('device_act', { ...tap, frameId: 'fresh' });
    expect(acted.structuredContent.result.executed).toBe(1);
    await vi.waitFor(() => expect(phone.calls.at(-1)?.args.op).toBe('watch_frame'));
    const pending = phone.calls.at(-1)!.callId;
    expect(b.devices.get(pending)?.status).toBe('pending');
    b.store.updateSession(session.id, { toolGroups: ['riffet.core'] });
    await vi.waitFor(() => expect(b.devices.get(pending)).toBeUndefined());
    expect(() => b.devices.answer(phone.id, pending, { ok: true, result: frame })).toThrow();
  } finally { await b.close(); }
});

it('distinguishes a watched target from an interruption elsewhere and cancels on reconnect', async () => {
  const b = await boot();
  try {
    const plugin = { ...CANVAS.mobilePlugins[0]!, ops: [...CANVAS.mobilePlugins[0]!.ops, 'watch_frame'] };
    const phone = await b.device({ ...CANVAS, mobilePlugins: [plugin] });
    const { session } = b.mcp(phone.id);
    b.store.acceptNativeRun(session.id, crypto.randomUUID(), { text: 'observe', attachmentIds: [], context: [] }, { mode: 'default' });
    const regions = { action: [0, 500, 999, 999], result: [0, 0, 999, 499] };
    let pending = '', id = 0;
    const disconnect = b.devices.connect(phone.id, (event, data) => {
      const c = data as Call;
      if (event === 'call' && c.args.op === 'watch_frame') pending = c.callId;
      else if (event === 'call') b.devices.answer(phone.id, c.callId, { ok: true,
        result: { ...frame, frameId: 'seen' + ++id, supportsDecisionWatch: true, supportsFrameWait: true } });
    });
    try {
      const read = (op: string, args: object) => b.devices.call({ sessionId: session.id, deviceId: phone.id,
        capability: 'plugin.call', args: { pluginId: plugin.id, op, args }, timeoutMs: 1000, decision: { granted: () => true, regions } });
      await read('capture_frame', {});
      for (const [matchedRoi, condition, expected] of [
        [1, {}, 'none'], [0, {}, 'matched'], [0, { minChangeRatio: 0.9 }, 'none'],
        [0, { lumaCondition: { roi: regions.action, above: 128 } }, 'none'],
      ] as const) {
        expect(b.devices.get(pending)?.args.args).toMatchObject({ rois: [regions.action, regions.result] });
        b.devices.answer(phone.id, pending, { ok: true, result: { ...frame, frameId: 'change' + id, changed: true, matchedRoi, samples: 2 } });
        await Promise.resolve();
        const response = await read('wait_visual', { frameId: 'seen' + id, rois: [regions.action], ...condition });
        expect(controlReceipt(response, true)).toMatchObject({ wait: expected, input: 'not_sent' });
      }
      const replacement = b.devices.connect(phone.id, () => {});
      expect(b.devices.get(pending)).toBeUndefined();
      replacement();
      expect(b.devices.currentFrame(phone.id, session.id)).toBeUndefined();
    } finally { disconnect(); }
  } finally { await b.close(); }
});

it.each(['FRAME_CHANGED', 'FRAME_EXPIRED'])('returns a replacement image and records zero dispatch on %s', async code => {
  const b = await boot();
  try {
    const phone = await b.device(CANVAS, async (call, upload) => call.args.op === 'capture_frame'
      ? { ...frame, supportsFrameWait: true }
      : { ...frame, frameId: 'fresh', fileId: await upload('fresh.png', 'image/png', PNG), executed: 0, actionError: code });
    const { rpc, session } = b.mcp(phone.id);
    await rpc('tools/call', { name: 'device_observe', arguments: { canvas: true } });
    const denied = await rpc('tools/call', { name: 'device_act', arguments: tap });
    expect(denied.isError).toBe(true);
    expect(denied.content.some((block: { type: string }) => block.type === 'image')).toBe(true);
    expect(denied.structuredContent.result).toMatchObject({ executed: 0, frameId: 'fresh', actionError: code });
    expect(b.devices.audit.list(session.id)).toMatchObject([{ ok: false, code }]);
    expect(phone.calls).toHaveLength(2);
    expect(phone.calls[1]!.args.args).toMatchObject({ refreshOnChange: true });
  } finally { await b.close(); }
});

it('opens only a unique Android destination, then binds control waits and label taps to this session and its latest snapshot', async () => {
  const b = await boot();
  try {
    const phone = await b.device({ ...CONDITIONAL, capabilities: [...CONDITIONAL.capabilities, 'app.open', 'open_url'] }, c => {
      if (c.args.list) return { apps: ['one', 'two'].map(id => ({ package: 'example.' + id, app: c.args.query === 'Twin' ? 'Twin' : id })) };
      if (c.capability === 'app.open') return { foreground: true, observation: { snapshotId: 'launch' } };
      if (c.capability === 'screen.observe') return { snapshotId: 'tree' };
      return { steps: [{ action: c.args.snapshotId === 'launch' ? 'wait_for' : 'tap', ok: true }], observation: { snapshotId: 'after' } };
    });
    const { rpc, session } = b.mcp(phone.id);
    const call = (name: string, args: object) => rpc('tools/call', { name, arguments: args });
    expect((await call('device_open', { app: 'Twin' })).structuredContent.result.candidates).toHaveLength(2);
    for (const url of ['intent://a', 'https://bad@host.test', 'https://a.test\\@b.test', 'https://%65xample.org:']) { // privacy: allow fake authorities in URL validation fixtures
      expect((await call('device_open', { app: 'one', url })).isError).toBe(true);
    }
    expect(phone.calls).toHaveLength(1);
    const url = 'https://example.test/play';
    const opened = await call('device_open', { app: 'One', url });
    expect(opened.structuredContent.result.receipt).toMatchObject({ input: 'sent', observationId: 'launch', outcome: 'unknown' });
    expect(phone.calls[2]).toMatchObject({ capability: 'app.open', args: { package: 'example.one', url, observe: true } });
    const wait = await call('device_observe', { from: 'launch', until: { appears: { label: 'Play' } } });
    expect(wait.structuredContent.result.receipt).toMatchObject({ input: 'not_sent', wait: 'matched', observationId: 'after' });
    const click = { from: 'after', tap: { label: 'Play' } };
    const other = b.mcp(phone.id);
    expect((await other.rpc('tools/call', { name: 'device_act', arguments: click })).isError).toBe(true);
    expect((await call('device_act', click)).structuredContent.result.receipt.input).toBe('sent');
    expect(phone.calls[4]?.args.steps).toEqual([{ action: 'tap_label', label: 'Play' }]);
    expect((await call('device_observe', { view: 'mixed' })).structuredContent.result.receipt.observationId).toBe('tree');
    expect(phone.calls.at(-1)?.args).toEqual({ includeScreenshot: true });
    expect((await call('device_act', click)).isError).toBe(true);
    await call('device_observe', { view: 'auto' });
    expect(phone.calls.at(-1)?.args).toEqual({ autoScreenshot: true });
    expect(b.devices.audit.list(session.id).map(a => a.kind)).toEqual(['act', 'launch']);
    const old = await b.device(ANDROID, () => ({}));
    expect((await b.mcp(old.id).rpc('tools/call', { name: 'device_open', arguments: { package: 'example.one', url } })).isError).toBe(true);
    expect(old.calls).toHaveLength(0);
  } finally { await b.close(); }
});

it('limits a scoped launch to one caller-selected destination and ties named visual waits and taps to the new frame', async () => {
  const b = await boot();
  try {
    const region = [10, 70, 200, 300] as [number, number, number, number];
    const visual = { packageName: frame.packageName, region };
    const scope = { visual, open: { url: 'https://example.test/practice' }, regions: { actionArea: region },
      entryLabels: ['Practice'], pageLabel: 'Practice room', roundPrefix: '#' };
    const ops = [...CANVAS.mobilePlugins[0]!.ops, 'entry_if_unchanged', 'round_if_unchanged', 'exit_if_unchanged'];
    let seq = 0, switched = false;
    const phone = await b.device({ ...CANVAS, capabilities: [...CANVAS.capabilities, 'app.open'], mobilePlugins: [{ ...CANVAS.mobilePlugins[0], ops }] }, async (c, upload) =>
      switched ? { fileId: await upload('other.png', 'image/png', PNG), packageName: 'other.app' } :
      c.capability === 'app.open' ? { foreground: true, package: frame.packageName, frontApp: 'hidden' } : { ...frame, frameId: 'o' + ++seq, supportsFrameWait: true, supportsReturnWait: true,
        supportsVisualRegion: true, supportsWebOrigin: seq > 1, changed: true, ...(c.args.op === 'round_if_unchanged' && { executed: 1, returned: true }) });
    const parent = b.mcp(phone.id).session;
    b.store.updateSession(parent.id, { toolGroups: [`device:${phone.id}`, `share-screen:${phone.id}`] });
    const { session, rpc } = b.mcp();
    b.store.updateSession(session.id, { toolGroups: [`call-screen:${phone.id}`], origin: { kind: 'call', sessionId: parent.id } });
    const run = b.store.acceptNativeRun(session.id, crypto.randomUUID(), { text: 'practice', attachmentIds: [], context: [] }, { mode: 'default' });
    new AgentCallStore(b.store.db).insert({ runId: run.id, callId: session.id, callerSessionId: parent.id, prompt: 'practice', mode: 'work',
      createdAt: run.createdAt, screen: { startRound: 1, lastRound: 1, completedRounds: 0, navigating: true, scope } });
    const call = (name: string, args: object) => rpc('tools/call', { name, arguments: args });
    expect((await call('device_open', {})).isError).toBe(true);
    b.store.updateSession(parent.id, { toolGroups: [`device:${phone.id}`, `share-screen:${phone.id}`, `share-open:${phone.id}`] });
    expect((await rpc('tools/list')).tools.map((t: { name: string }) => t.name)).toContain('device_open');
    expect((await call('device_open', [])).isError).toBe(true);
    expect((await call('device_open', { url: 'https://other.test/' })).isError).toBe(true);
    expect((await call('device_observe', {})).isError).toBe(true);
    const launches = await Promise.all([call('device_open', {}), call('device_open', {})]);
    expect(launches.filter(x => !x.isError)).toHaveLength(1);
    expect(JSON.stringify(launches)).not.toContain('hidden');
    expect(phone.calls[0]?.args).toEqual({ package: frame.packageName, url: scope.open.url });
    expect((await call('device_observe', { until: { changed: 'actionArea' } })).structuredContent.result.receipt.observationId).toBe('o1');
    const action = { currentRound: 1, roundLabel: '#001', tap: { point: [50,90] }, maxAgeMs: 700 };
    expect((await call('device_act', { ...action, from: 'o1' })).isError).toBe(true);
    await call('device_observe', { from: 'o1', until: { changed: 'actionArea', withinMs: 1500 } });
    expect(phone.calls[2]?.args.args).toMatchObject({ frameId: 'o1', rois: [region], timeoutMs: 1500 });
    expect((await call('device_act', { ...action, from: 'o1' })).isError).toBe(true);
    const acted = await call('device_act', { ...action, from: 'o2', until: { returned: 'actionArea' } });
    expect(acted.structuredContent.result.receipt).toMatchObject({ input: 'sent', wait: 'matched', outcome: 'unknown', observationId: 'o3' });
    expect(phone.calls[3]?.args.args).toMatchObject({ webHost: 'example.test', frameId: 'o2', waitForReturn: region });
    expect((await call('device_observe', { settledRound: 1 })).structuredContent.result.screenProgress.exitOnly).toBe(true);
    expect((await call('device_act', { ...action, from: 'o4' })).isError).toBe(true);
    expect(phone.calls).toHaveLength(5);
    switched = true;
    const outside = await call('device_observe', {});
    expect(outside.isError).toBe(true);
    expect(outside.content.map((c: { type: string }) => c.type)).not.toContain('image');
    expect(b.store.getSession(session.id).toolGroups).not.toContain(`call-screen:${phone.id}`);
  } finally { await b.close(); }
});
