import { describe, it, expect } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../app.js';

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
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';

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
