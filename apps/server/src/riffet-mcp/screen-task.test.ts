import { describe, it, expect } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../app.js';
import {
  canonicalStepSignature,
  fingerprintObservation,
  guardKey,
  ScreenTaskGuard,
} from './screen-task-guard.js';
import { runScreenTask, type ScreenTaskDecider } from './screen-task-runner.js';

const MASTER = 'screen-task-test-master-token-with-more-than-24-characters';
const ANDROID = {
  platform: 'android',
  appVersion: '1.0',
  capabilities: ['screen.observe', 'screen.act', 'app.launch'],
  allowControl: true,
};

type Call = { callId: string; capability: string; args: Record<string, unknown> };
type DeviceAnswer =
  | { ok: true; result: Record<string, unknown> }
  | { ok: false; code: string; message: string }
  | 'disconnect'
  | 'timeout';

async function boot(options: { screenTaskDecide?: ScreenTaskDecider } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'riffet-screen-task-'));
  const booted = await createApp({
    stateDir: dir,
    token: MASTER,
    cliPath: '/nonexistent/cursor-agent',
    ...(options.screenTaskDecide ? { screenTaskDecide: options.screenTaskDecide } : {}),
  });
  await booted.dispatch.close();
  await booted.app.listen({ host: '127.0.0.1', port: 0 });
  const port = (booted.app.server.address() as { port: number }).port;
  const host = `127.0.0.1:${port}`;
  const bearer = (token: string) => ({ host, authorization: `Bearer ${token}` });
  const streams: IncomingMessage[] = [];

  const device = async (answer?: (call: Call) => DeviceAnswer | Promise<DeviceAnswer>) => {
    const issued = booted.auth.issueDevice('Phone');
    await booted.app.inject({ method: 'PUT', url: '/api/devices/me', headers: bearer(issued.token), payload: ANDROID });
    const calls: Call[] = [];
    if (answer) {
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        const req = httpRequest({ host: '127.0.0.1', port, path: '/api/devices/me/stream', headers: bearer(issued.token) }, resolve);
        req.on('error', reject);
        req.end();
      });
      streams.push(response);
      let buffer = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => {
        buffer += chunk;
        let split: number;
        while ((split = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, split);
          buffer = buffer.slice(split + 2);
          const data = /^data: (.+)$/m.exec(block)?.[1];
          if (!/^event: call$/m.test(block) || !data) continue;
          const call = JSON.parse(data) as Call;
          calls.push(call);
          void (async () => {
            const reply = await answer(call);
            if (reply === 'disconnect') {
              response.destroy();
              return;
            }
            if (reply === 'timeout') {
              return;
            }
            await booted.app.inject({
              method: 'POST',
              url: `/api/devices/me/calls/${call.callId}/result`,
              headers: bearer(issued.token),
              payload: reply,
            });
          })();
        }
      });
      response.on('error', () => undefined);
      const deadline = Date.now() + 3000;
      while (!booted.devices.online(issued.device.id) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    }
    return { id: issued.device.id, token: issued.token, calls };
  };

  const project = booted.store.createProject(dir, 'screen-task');
  const mcp = (...ids: string[]) => {
    const session = booted.store.createSession({
      projectId: project.id,
      kind: 'native',
      toolGroups: ['riffet.core', ...ids.map(id => `device:${id}` as const)],
    });
    const spec = booted.riffetMcp.server(session.id)!;
    const token = (JSON.parse(readFileSync(spec.args[spec.args.indexOf('--credential') + 1]!, 'utf8')) as { credential: string }).credential;
    const rpc = (method: string, params?: unknown) =>
      booted.app.inject({ method: 'POST', url: '/api/riffet-mcp', headers: bearer(token), payload: { method, params } })
        .then(response => response.json().result);
    return { session, rpc };
  };

  const close = async () => {
    for (const stream of streams) stream.destroy();
    await booted.app.close();
    await rm(dir, { recursive: true, force: true });
  };
  return { ...booted, host, device, mcp, close };
}

describe('ScreenTaskGuard', () => {
  it('blocks identical repeat writes on an unchanged screen and allows them after screen changes', () => {
    const guard = new ScreenTaskGuard();
    const key = guardKey('s1', 'd1');
    const step = canonicalStepSignature('device_act', { steps: [{ action: 'tap', ref: '@e4' }] });
    const otherStep = canonicalStepSignature('device_act', { steps: [{ action: 'tap', ref: '@e5' }] });

    const screenA = fingerprintObservation({
      snapshotId: 'snap-1',
      package: 'com.example.shop',
      windows: [{ id: 1, type: 'app', package: 'com.example.shop', active: true, nodes: [{ ref: '@e4', text: 'Buy' }] }],
    })!;
    const screenASameContent = fingerprintObservation({
      snapshotId: 'snap-2',
      package: 'com.example.shop',
      windows: [{ id: 1, type: 'app', package: 'com.example.shop', active: true, nodes: [{ ref: '@e4', text: 'Buy' }] }],
    })!;
    const screenB = fingerprintObservation({
      snapshotId: 'snap-3',
      package: 'com.example.shop',
      windows: [{ id: 1, type: 'app', package: 'com.example.shop', active: true, nodes: [{ ref: '@e4', text: 'Confirm' }] }],
    })!;
    expect(screenASameContent).toBe(screenA);
    expect(screenB).not.toBe(screenA);

    guard.recordObserve(key, 'snap-1', screenA);
    expect(guard.beforeWrite(key, screenA, step)).toEqual({ ok: true });
    guard.recordWriteOutcome(key, screenA, step, 'applied');

    // Identical write on unchanged screen is blocked even after a new snapshotId with identical content.
    guard.recordObserve(key, 'snap-2', screenASameContent);
    const blocked = guard.beforeWrite(key, screenASameContent, step);
    expect(blocked).toMatchObject({ ok: false, code: 'REPEAT_WRITE_BLOCKED' });

    // A different step on the same screen is allowed.
    expect(guard.beforeWrite(key, screenASameContent, otherStep)).toEqual({ ok: true });

    // Once screen content changes, the original step is allowed again.
    guard.recordObserve(key, 'snap-3', screenB);
    expect(guard.beforeWrite(key, screenB, step)).toEqual({ ok: true });
  });

  it('requires fresh device_observe after an unknown write outcome and clears on fresh snapshotId', () => {
    const guard = new ScreenTaskGuard();
    const key = guardKey('s1', 'd1');
    const step = { action: 'tap', ref: '@e1' };

    guard.recordObserve(key, 'snap-1', 'fp-1');
    guard.recordWriteOutcome(key, 'fp-1', step, 'unknown');
    expect(guard.requiresObserve(key)).toBe(true);

    // Any write (even a different step) is blocked while requiresObserve is true.
    expect(guard.beforeWrite(key, 'fp-1', { action: 'back' })).toMatchObject({
      ok: false,
      code: 'OBSERVE_REQUIRED_AFTER_UNKNOWN',
    });

    // Re-recording the same stale snapshotId does NOT clear the requirement.
    guard.recordObserve(key, 'snap-1', 'fp-1');
    expect(guard.requiresObserve(key)).toBe(true);

    // A fresh snapshotId clears the requirement.
    guard.recordObserve(key, 'snap-2', 'fp-2');
    expect(guard.requiresObserve(key)).toBe(false);
    expect(guard.beforeWrite(key, 'fp-2', step)).toEqual({ ok: true });
  });

  it('evicts least-recently-used keys past the bounded cap (default 64)', () => {
    const guard = new ScreenTaskGuard(3);
    guard.recordObserve('k1', 's1', 'fp1');
    guard.recordObserve('k2', 's2', 'fp2');
    guard.recordObserve('k3', 's3', 'fp3');
    // Touch k1 so k2 becomes the LRU entry.
    expect(guard.currentFingerprint('k1')).toBe('fp1');
    guard.recordObserve('k4', 's4', 'fp4');
    expect(guard.size).toBe(3);
    expect(guard.currentFingerprint('k2')).toBeUndefined();
    expect(guard.currentFingerprint('k1')).toBe('fp1');
    expect(guard.currentFingerprint('k4')).toBe('fp4');
  });

  it('never evicts entries with requiresObserve set under cross-session LRU churn', () => {
    const guard = new ScreenTaskGuard(2);
    guard.recordObserve('k-unknown', 's1', 'fp1');
    guard.recordWriteOutcome('k-unknown', 'fp1', { action: 'tap', ref: '@e1' }, 'unknown');
    guard.recordObserve('k2', 's2', 'fp2');
    guard.recordObserve('k3', 's3', 'fp3');
    guard.recordObserve('k4', 's4', 'fp4');
    // k-unknown must survive eviction so OBSERVE_REQUIRED_AFTER_UNKNOWN never fails open.
    expect(guard.requiresObserve('k-unknown')).toBe(true);
    expect(guard.beforeWrite('k-unknown', 'fp1', { action: 'back' })).toMatchObject({
      ok: false,
      code: 'OBSERVE_REQUIRED_AFTER_UNKNOWN',
    });
  });

  it('allows repeated read-only wait_stable and unobserved scroll calls without false repeat blocking', async () => {
    const booted = await boot();
    try {
      const phone = await booted.device(call => {
        if (call.capability === 'screen.observe') {
          return {
            ok: true,
            result: {
              snapshotId: 'obs-scroll',
              package: 'com.example.list',
              windows: [{ id: 1, type: 'app', package: 'com.example.list', active: true, nodes: [{ ref: '@e1', scrollable: true }] }],
            },
          };
        }
        return { ok: true, result: { untrusted: true, package: 'com.example.list', steps: [{ action: 'ok', ok: true }] } };
      });
      const { rpc } = booted.mcp(phone.id);
      expect((await rpc('tools/call', { name: 'device_observe', arguments: {} })).isError).toBeUndefined();
      // Consecutive read-only wait_stable calls must never be blocked.
      expect((await rpc('tools/call', { name: 'device_act', arguments: { steps: [{ action: 'wait_stable' }] } })).isError).toBeUndefined();
      expect((await rpc('tools/call', { name: 'device_act', arguments: { steps: [{ action: 'wait_stable' }] } })).isError).toBeUndefined();
      // Consecutive scroll calls without observe:true must not assume screen stayed unchanged.
      expect((await rpc('tools/call', { name: 'device_act', arguments: { steps: [{ action: 'scroll', direction: 'down' }] } })).isError).toBeUndefined();
      expect((await rpc('tools/call', { name: 'device_act', arguments: { steps: [{ action: 'scroll', direction: 'down' }] } })).isError).toBeUndefined();
    } finally {
      await booted.close();
    }
  });

  it('enforces repeat-write and post-unknown observe through device-calls.ts over MCP', async () => {
    const booted = await boot();
    try {
      const sameWindow = {
        snapshotId: 'obs-1',
        package: 'com.example.app',
        windows: [{ id: 1, type: 'app', package: 'com.example.app', active: true, nodes: [{ ref: '@e1', text: 'Next', clickable: true }] }],
      };
      let actCount = 0;
      const phone = await booted.device(call => {
        if (call.capability === 'screen.observe') {
          return { ok: true, result: { ...sameWindow, snapshotId: `obs-${phone.calls.length}` } };
        }
        actCount += 1;
        if (actCount === 1) {
          return { ok: true, result: { snapshotId: 'act-1', steps: [{ action: 'tap', ok: true, effect: 'no_effect' }], observation: { ...sameWindow, snapshotId: 'act-1' } } };
        }
        return { ok: false, code: 'DEVICE_TIMEOUT', message: 'Device did not reply in time' };
      });
      const { rpc } = booted.mcp(phone.id);

      await rpc('tools/call', { name: 'device_observe', arguments: {} });
      const firstAct = await rpc('tools/call', { name: 'device_act', arguments: { steps: [{ action: 'tap', ref: '@e1' }], observe: true } });
      expect(firstAct.isError).toBeUndefined();

      // Exact repeat write on unchanged screen is blocked before reaching the device.
      const callsBeforeRepeat = phone.calls.length;
      const repeatAct = await rpc('tools/call', { name: 'device_act', arguments: { steps: [{ action: 'tap', ref: '@e1' }], observe: true } });
      expect(repeatAct.isError).toBe(true);
      expect(repeatAct.content[0].text).toMatch(/^REPEAT_WRITE_BLOCKED:/);
      expect(phone.calls.length).toBe(callsBeforeRepeat);

      // Different step returns DEVICE_TIMEOUT -> forces OBSERVE_REQUIRED_AFTER_UNKNOWN.
      const timedOut = await rpc('tools/call', { name: 'device_act', arguments: { steps: [{ action: 'back' }] } });
      expect(timedOut.isError).toBe(true);
      expect(timedOut.content[0].text).toMatch(/^DEVICE_TIMEOUT:/);

      const blockedWrite = await rpc('tools/call', { name: 'device_act', arguments: { steps: [{ action: 'home' }] } });
      expect(blockedWrite.isError).toBe(true);
      expect(blockedWrite.content[0].text).toMatch(/^OBSERVE_REQUIRED_AFTER_UNKNOWN:/);

      // Fresh device_observe clears the unknown requirement.
      const reobserved = await rpc('tools/call', { name: 'device_observe', arguments: {} });
      expect(reobserved.isError).toBeUndefined();
      const afterObserve = await rpc('tools/call', { name: 'device_act', arguments: { steps: [{ action: 'home' }] } });
      expect(afterObserve.content[0].text).not.toMatch(/^OBSERVE_REQUIRED_AFTER_UNKNOWN:/);
    } finally {
      await booted.close();
    }
  });
});

describe('device_run_task sub-loop', () => {
  it('completes a multi-step observe -> act -> report flow with compact output and no leaked trees', async () => {
    const prompts: string[] = [];
    let stepNum = 0;
    const decider: ScreenTaskDecider = async prompt => {
      prompts.push(prompt);
      stepNum += 1;
      if (stepNum === 1) {
        return JSON.stringify({
          kind: 'act',
          stage: 'open-wifi',
          expect: 'Open Wi-Fi settings page',
          steps: [{ action: 'tap', ref: '@e2' }],
          observe: true,
        });
      }
      return JSON.stringify({
        kind: 'report',
        outcome: 'completed',
        summary: 'Wi-Fi is connected to OfficeNet.',
        evidence: ['Header shows Wi-Fi', 'Status row reads Connected to OfficeNet'],
        lastConfirmedStep: 'Verified Wi-Fi status',
      });
    };

    const booted = await boot({ screenTaskDecide: decider });
    try {
      const homeNodes = Array.from({ length: 6 }, (_, i) => ({
        ref: `@e${i + 1}`,
        role: 'textview',
        text: i === 1 ? 'Wi-Fi' : `Setting ${i + 1}`,
        bounds: [0, i * 100, 999, (i + 1) * 100],
        clickable: true,
      }));
      const wifiNodes = [
        { ref: '@e1', role: 'textview', text: 'Wi-Fi', bounds: [0, 0, 999, 100] },
        { ref: '@e2', role: 'textview', text: 'Connected to OfficeNet', bounds: [0, 100, 999, 200] },
      ];
      const phone = await booted.device(call => {
        if (call.capability === 'screen.observe') {
          return {
            ok: true,
            result: {
              untrusted: true,
              snapshotId: 'snap-home',
              package: 'com.android.settings',
              windows: [{ id: 1, type: 'app', package: 'com.android.settings', active: true, truncated: false, nodes: homeNodes }],
            },
          };
        }
        return {
          ok: true,
          result: {
            untrusted: true,
            snapshotId: 'snap-wifi',
            package: 'com.android.settings',
            steps: [{ action: 'tap', ok: true, effect: 'place_changed' }],
            observation: {
              untrusted: true,
              snapshotId: 'snap-wifi',
              package: 'com.android.settings',
              windows: [{ id: 1, type: 'app', package: 'com.android.settings', active: true, truncated: false, nodes: wifiNodes }],
            },
          },
        };
      });

      const { session, rpc } = booted.mcp(phone.id);
      const reply = await rpc('tools/call', {
        name: 'device_run_task',
        arguments: { goal: 'Check which Wi-Fi network the phone is connected to.' },
      });
      expect(reply.isError).toBeUndefined();
      // Identical summary fields in both content[0].text and structuredContent.
      const parsedText = JSON.parse(reply.content[0].text as string);
      expect(parsedText).toEqual(reply.structuredContent);
      expect(parsedText).toMatchObject({
        outcome: 'completed',
        summary: 'Wi-Fi is connected to OfficeNet.',
        evidence: ['Header shows Wi-Fi', 'Status row reads Connected to OfficeNet'],
        lastConfirmedStep: 'Verified Wi-Fi status',
        roundsUsed: 2,
        currentPackage: 'com.android.settings',
      });
      // Intermediate screen trees must never leak into the tool result.
      expect(reply.content[0].text).not.toContain('Setting 5');
      expect(reply.content[0].text).not.toContain('"windows"');
      // Model received compacted columnar observation for the 6-node home screen.
      const firstPrompt = JSON.parse(prompts[0]!);
      expect(firstPrompt.observation.windows[0].columns).toBeDefined();
      expect(firstPrompt.observation.windows[0].nodes).toBeUndefined();
      // Device audit recorded the act step.
      expect(booted.devices.audit.list(session.id)).toHaveLength(1);
    } finally {
      await booted.close();
    }
  });

  it('applies consumer-app relaxations: truncated windows emit soft warnings and nodes without resourceId work', async () => {
    const prompts: string[] = [];
    let round = 0;
    const decider: ScreenTaskDecider = async prompt => {
      prompts.push(prompt);
      round += 1;
      if (round === 1) {
        return JSON.stringify({
          kind: 'act',
          stage: 'tap-unlabelled',
          expect: 'Tap item without resourceId using ref and fallback coordinates',
          steps: [{ action: 'tap', ref: '@e1' }, { action: 'tap', x: 500, y: 600 }],
          observe: true,
        });
      }
      return JSON.stringify({
        kind: 'report',
        outcome: 'completed',
        summary: 'Opened consumer app detail screen.',
        evidence: ['Detail view reached in com.consumer.gallery'],
      });
    };

    const booted = await boot({ screenTaskDecide: decider });
    try {
      const phone = await booted.device(call => {
        if (call.capability === 'screen.observe') {
          return {
            ok: true,
            result: {
              untrusted: true,
              snapshotId: 'snap-trunc',
              package: 'com.consumer.feed',
              windows: [{
                id: 1,
                type: 'app',
                package: 'com.consumer.feed',
                active: true,
                truncated: true,
                nodes: [{ ref: '@e1', role: 'view', text: 'Photo Album', bounds: [10, 10, 400, 120], clickable: true }],
              }],
            },
          };
        }
        // Legitimate cross-app transition to com.consumer.gallery.
        return {
          ok: true,
          result: {
            snapshotId: 'snap-gallery',
            package: 'com.consumer.gallery',
            steps: [{ action: 'tap', ok: true, effect: 'place_changed' }, { action: 'tap', ok: true, effect: 'done' }],
            observation: {
              snapshotId: 'snap-gallery',
              package: 'com.consumer.gallery',
              windows: [{ id: 2, type: 'app', package: 'com.consumer.gallery', active: true, truncated: false, nodes: [{ ref: '@e1', text: 'Album Details' }] }],
            },
          },
        };
      });

      const reply = await booted.mcp(phone.id).rpc('tools/call', {
        name: 'device_run_task',
        arguments: { goal: 'Open Photo Album' },
      });
      expect(reply.isError).toBeUndefined();
      expect(reply.structuredContent).toMatchObject({
        outcome: 'completed',
        currentPackage: 'com.consumer.gallery',
      });
      const firstPrompt = JSON.parse(prompts[0]!);
      expect(firstPrompt.warnings?.[0]).toMatch(/truncated=true/);
    } finally {
      await booted.close();
    }
  });

  it('hard-stops with zero retry on DEVICE_STOPPED, DEVICE_HANDOFF_REQUIRED, DEVICE_LOCKED, and secure/secret screens', async () => {
    // 1. Error-code hard stops from device_act.
    for (const [code, expectedOutcome] of [
      ['DEVICE_STOPPED', 'handoff'],
      ['DEVICE_HANDOFF_REQUIRED', 'handoff'],
      ['DEVICE_LOCKED', 'blocked'],
    ] as const) {
      let decideCalls = 0;
      const decider: ScreenTaskDecider = async () => {
        decideCalls += 1;
        return JSON.stringify({
          kind: 'act',
          stage: 'pay-or-tap',
          expect: 'Tap control',
          steps: [{ action: 'tap', ref: '@e1' }],
        });
      };
      const booted = await boot({ screenTaskDecide: decider });
      try {
        const phone = await booted.device(call => {
          if (call.capability === 'screen.observe') {
            return {
              ok: true,
              result: {
                snapshotId: 's1',
                package: 'com.example.app',
                windows: [{ id: 1, type: 'app', active: true, nodes: [{ ref: '@e1', text: 'Go', clickable: true }] }],
              },
            };
          }
          return { ok: false, code, message: `Stopped with ${code}` };
        });
        const reply = await booted.mcp(phone.id).rpc('tools/call', {
          name: 'device_run_task',
          arguments: { goal: 'Run action' },
        });
        expect(reply.isError).toBeUndefined();
        expect(reply.structuredContent).toMatchObject({
          outcome: expectedOutcome,
          blocker: { code },
        });
        expect(decideCalls).toBe(1);
        expect(phone.calls.filter(c => c.capability === 'screen.act')).toHaveLength(1);
      } finally {
        await booted.close();
      }
    }

    // 2. Secure screen & secret field hard stop immediately on initial observe without calling decider.
    for (const [obs, expectedCode] of [
      [{ snapshotId: 'sec-1', package: 'com.bank.app', secure: true, windows: [] }, 'SECURE_SCREEN'],
      [{ snapshotId: 'sec-2', package: 'com.auth.app', windows: [{ id: 1, type: 'app', active: true, nodes: [{ ref: '@e1', role: 'edittext', secret: true }] }] }, 'SECRET_FIELD'],
    ] as const) {
      let decideCalls = 0;
      const booted = await boot({ screenTaskDecide: async () => { decideCalls += 1; return '{}'; } });
      try {
        const phone = await booted.device(() => ({ ok: true, result: obs as Record<string, unknown> }));
        const reply = await booted.mcp(phone.id).rpc('tools/call', {
          name: 'device_run_task',
          arguments: { goal: 'Inspect screen' },
        });
        expect(reply.isError).toBeUndefined();
        expect(reply.structuredContent).toMatchObject({
          outcome: 'handoff',
          blocker: { code: expectedCode },
        });
        expect(decideCalls).toBe(0);
      } finally {
        await booted.close();
      }
    }
  });

  it('stops immediately on AbortSignal without retrying', async () => {
    const controller = new AbortController();
    controller.abort();
    let decideCalls = 0;
    const booted = await boot();
    try {
      const phone = await booted.device(() => ({ ok: true, result: { snapshotId: 's1', windows: [] } }));
      const { session } = booted.mcp(phone.id);
      const reply = await runScreenTask(
        {
          auth: booted.auth,
          devices: booted.devices,
          workspace: booted.workspace,
          screenTaskDecide: async () => { decideCalls += 1; return '{}'; },
        },
        session,
        [phone.id],
        { goal: 'Do something' },
        controller.signal,
      );
      expect(reply.structuredContent).toMatchObject({ outcome: 'handoff', blocker: { code: 'ABORTED' } });
      expect(decideCalls).toBe(0);
      expect(phone.calls).toHaveLength(0);
    } finally {
      await booted.close();
    }
  });

  it('forces a read-only device_observe after DEVICE_TIMEOUT before continuing (never blind retry)', async () => {
    const prompts: string[] = [];
    let decideCalls = 0;
    const decider: ScreenTaskDecider = async prompt => {
      prompts.push(prompt);
      decideCalls += 1;
      if (decideCalls === 1) {
        return JSON.stringify({
          kind: 'act',
          stage: 'submit-form',
          expect: 'Submit button pressed',
          steps: [{ action: 'tap', ref: '@e1' }],
        });
      }
      return JSON.stringify({
        kind: 'report',
        outcome: 'completed',
        summary: 'Verified submission landed after timeout re-observe.',
        evidence: ['Screen shows Submitted'],
      });
    };

    const booted = await boot({ screenTaskDecide: decider });
    try {
      let observeCount = 0;
      const phone = await booted.device(call => {
        if (call.capability === 'screen.observe') {
          observeCount += 1;
          return {
            ok: true,
            result: {
              snapshotId: `obs-${observeCount}`,
              package: 'com.example.form',
              windows: [{
                id: 1,
                type: 'app',
                active: true,
                nodes: [{ ref: '@e1', text: observeCount === 1 ? 'Submit' : 'Submitted', clickable: observeCount === 1 }],
              }],
            },
          };
        }
        return { ok: false, code: 'DEVICE_TIMEOUT', message: 'No receipt before deadline' };
      });

      const reply = await booted.mcp(phone.id).rpc('tools/call', {
        name: 'device_run_task',
        arguments: { goal: 'Submit the form once' },
      });
      expect(reply.isError).toBeUndefined();
      expect(reply.structuredContent).toMatchObject({ outcome: 'completed', roundsUsed: 2 });
      // Sequence must be: initial observe -> act (timeout) -> forced read-only observe (zero blind retry of act!).
      expect(phone.calls.map(c => c.capability)).toEqual(['screen.observe', 'screen.act', 'screen.observe']);
      const secondPrompt = JSON.parse(prompts[1]!);
      expect(secondPrompt.observation.snapshotId).toBe('obs-2');
      expect(secondPrompt.history.some((e: { action: string }) => e.action === 'device_observe(recheck)')).toBe(true);
    } finally {
      await booted.close();
    }
  });

  it('retries malformed JSON at most once and hands off cleanly if still invalid', async () => {
    // Case 1: malformed once, repaired on retry -> succeeds.
    let repairAttempts = 0;
    const repairedDecider: ScreenTaskDecider = async () => {
      repairAttempts += 1;
      if (repairAttempts === 1) return 'not json at all';
      return JSON.stringify({ kind: 'report', outcome: 'completed', summary: 'Recovered on repair.', evidence: ['ok'] });
    };
    const booted1 = await boot({ screenTaskDecide: repairedDecider });
    try {
      const phone = await booted1.device(() => ({ ok: true, result: { snapshotId: 's1', package: 'com.app', windows: [] } }));
      const reply = await booted1.mcp(phone.id).rpc('tools/call', { name: 'device_run_task', arguments: { goal: 'Check app' } });
      expect(reply.structuredContent).toMatchObject({ outcome: 'completed', summary: 'Recovered on repair.' });
      expect(repairAttempts).toBe(2);
    } finally {
      await booted1.close();
    }

    // Case 2: malformed twice -> stops cleanly with handoff INVALID_PLAN (never calls a 3rd time).
    let badCalls = 0;
    const badDecider: ScreenTaskDecider = async () => {
      badCalls += 1;
      return '{"kind":"unknown_kind"}';
    };
    const booted2 = await boot({ screenTaskDecide: badDecider });
    try {
      const phone = await booted2.device(() => ({ ok: true, result: { snapshotId: 's1', package: 'com.app', windows: [] } }));
      const reply = await booted2.mcp(phone.id).rpc('tools/call', { name: 'device_run_task', arguments: { goal: 'Check app' } });
      expect(reply.isError).toBeUndefined();
      expect(reply.structuredContent).toMatchObject({
        outcome: 'handoff',
        blocker: { code: 'INVALID_PLAN' },
      });
      expect(badCalls).toBe(2);
    } finally {
      await booted2.close();
    }
  });

  it('returns TOOL_NOT_AVAILABLE cleanly when no auxiliary model is configured', async () => {
    const booted = await boot(); // no screenTaskDecide and no auxiliaryModels in settings
    try {
      const phone = await booted.device(() => ({ ok: true, result: { snapshotId: 's1', windows: [] } }));
      const reply = await booted.mcp(phone.id).rpc('tools/call', {
        name: 'device_run_task',
        arguments: { goal: 'Open settings and check battery' },
      });
      expect(reply.isError).toBe(true);
      expect(reply.content[0].text).toMatch(/^TOOL_NOT_AVAILABLE:/);
      expect(reply.content[0].text).toMatch(/device_observe/);
      // Must not touch the device when unconfigured.
      expect(phone.calls).toHaveLength(0);
    } finally {
      await booted.close();
    }
  });

  it('keeps sliding history bounded to 6 events across long runs', async () => {
    const historyLengths: number[] = [];
    let rounds = 0;
    const decider: ScreenTaskDecider = async prompt => {
      const parsed = JSON.parse(prompt) as { history: unknown[] };
      historyLengths.push(parsed.history.length);
      rounds += 1;
      if (rounds <= 8) {
        return JSON.stringify({ kind: 'observe', stage: `poll-${rounds}`, expect: 'check status' });
      }
      return JSON.stringify({ kind: 'report', outcome: 'completed', summary: 'Done after 8 polls.', evidence: ['done'] });
    };
    const booted = await boot({ screenTaskDecide: decider });
    try {
      let seq = 0;
      const phone = await booted.device(() => ({ ok: true, result: { snapshotId: `s-${++seq}`, package: 'com.app', windows: [] } }));
      const reply = await booted.mcp(phone.id).rpc('tools/call', {
        name: 'device_run_task',
        arguments: { goal: 'Wait for status', maxRounds: 10 },
      });
      expect(reply.structuredContent).toMatchObject({ outcome: 'completed', roundsUsed: 9 });
      expect(Math.max(...historyLengths)).toBe(6);
    } finally {
      await booted.close();
    }
  });
});
