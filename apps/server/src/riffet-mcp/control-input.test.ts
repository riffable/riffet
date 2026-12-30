import { describe, expect, it } from 'vitest';
import { isControlWait, normalizeControlInput } from './control-input.js';
import { delegatedFrame, frameRequest } from './screen-frames.js';
import { SCREEN_TOOLS } from './screen.js';
import { controlReceipt } from './control-receipt.js';
import type { StoredDeviceCall } from './devices.js';

const read = (input: Record<string, unknown>, delegated = false) => normalizeControlInput('device_observe', input, delegated);
const act = (input: Record<string, unknown>, delegated = false) => normalizeControlInput('device_act', input, delegated);
const steps = (input: Record<string, unknown>) => SCREEN_TOOLS.find(t => t.name === 'device_act')!.args(input);
const point = { from: 'frame', tap: { point: [50, 75] }, maxAgeMs: 750 };
const area = [10, 20, 190, 300];

describe('Android Control input', () => {
  it('resolves explicit views without silently upgrading a control read to a screenshot', () => {
    expect(read({})).toEqual({});
    expect(read({ view: 'auto' })).toEqual({ autoScreenshot: true });
    expect(read({ until: { changed: true, withinMs: 500 } })).toEqual({ canvas: true, waitMs: 500 });
    expect(() => act({ ...point, until: { changed: true } })).toThrow();
    expect(read({ view: 'controls', since: 's1' })).toEqual({ since: 's1' });
    expect(read({ view: 'mixed', annotateRefs: true })).toEqual({ includeScreenshot: true, annotateRefs: true });
    expect(frameRequest('device_observe', read({ view: 'visual' }))?.op).toBe('capture_frame');
    expect(() => read({ view: 'controls', includeScreenshot: true })).toThrow();
    expect(() => read({ view: 'mixed', until: { changed: area } })).toThrow();
  });

  it('keeps exact labels and references bound to the supplied snapshot', () => {
    const from = 'snapshot';
    expect(steps(act({ from, tap: { label: 'Next' } }))).toEqual({
      snapshotId: from, observe: true, steps: [{ action: 'tap_label', label: 'Next' }],
    });
    const until = { appears: { label: 'Done' }, withinMs: 800 };
    const wait = { action: 'wait_for', target: { label: 'Done' }, timeoutMs: 800 };
    expect(steps(act({ from, tap: { ref: '@e1' }, until }))).toEqual({
      snapshotId: from, observe: true, steps: [{ action: 'tap', ref: '@e1' }, wait],
    });
    const pure = read({ from, until });
    expect(isControlWait('device_observe', pure)).toBe(true);
    expect(steps(pure)).toEqual({ snapshotId: from, observe: true, steps: [wait] });
    expect(steps(read({ from, until: { labelChanged: { resourceId: 'title' } } })).steps)
      .toEqual([{ action: 'wait_change', target: { resourceId: 'title' } }]);
    expect(steps(read({ until: { stable: true } })).steps).toEqual([{ action: 'wait_stable' }]);
  });

  it('never forwards authored steps on a read or drops an unsupported condition before a tap', () => {
    const from = 's2', tap = { ref: '@e4' };
    for (const input of [
      { steps: [{ action: 'home' }] },
      { until: { stable: true }, steps: [{ action: 'home' }] },
      { from, until: { appears: { label: 'Next', action: 'tap' } } },
      { until: { appears: { label: 'Next' } } },
      { until: { returned: area } },
      { until: { stable: true, changed: area } },
      { until: { stable: false } },
    ]) expect(() => steps(read(input))).toThrow();
    for (const input of [
      { tap }, { from, tap: {} }, { from, tap: { ...tap, label: 'Next' } }, { from, tap, steps: ['Other'] },
      { from, tap, until: { stable: true } }, { from, tap, until: { changed: area } }, { from, tap, maxAgeMs: 50 },
      { from, tap: { label: 'Pay' }, until: { appears: { label: 'Paid' } } },
      { from, tap, until: { labelChanged: { label: 'Title' } } },
      { ...point, snapshotId: from }, { ...point, until: { changed: area, withinMs: -1 } },
      { ...point, until: { appears: { label: 'Done' } } }, { ...point, observe: false }, { from, tap: point.tap },
    ]) expect(() => steps(act(input))).toThrow();
  });

  it('maps visual waits to the same phone request as the original guarded protocol', () => {
    const until = { changed: area, withinMs: 800 };
    expect(frameRequest('device_observe', read({ until }))).toMatchObject({
      op: 'wait_visual', args: { rois: [area], timeoutMs: 800 },
    });
    const old = { frameId: point.from, maxFrameAgeMs: point.maxAgeMs, steps: [{ action: 'tap', x: 50, y: 75 }], observe: true };
    expect(frameRequest('device_act', act({ ...point, until })))
      .toEqual(frameRequest('device_act', act({ ...old, changeRoi: area, waitMs: 800 })));
    expect(frameRequest('device_act', act({ ...point, until: { returned: area } })))
      .toEqual(frameRequest('device_act', act({ ...old, waitForReturn: area })));
    expect(() => frameRequest('device_act', act({ ...point, until: { returned: [60, 60, 200, 200] } }))).toThrow();
  });

  it('keeps scope checks when device, canvas, readback and completion count are omitted', () => {
    const state = { startRound: 1, lastRound: 3, completedRounds: 0, exitOnly: false, scope: {
      entryLabels: ['Practice'], roundPrefix: '#', pageLabel: 'Table',
    } };
    const scoped = (extra: Record<string, unknown>) => delegatedFrame('device_act', act({ ...point, ...extra }, true), state);
    expect(delegatedFrame('device_observe', read({}, true), state).frame.op).toBe('capture_frame');
    expect(scoped({ currentRound: 1, roundLabel: '#0001' }).frame).toMatchObject({
      op: 'round_if_unchanged', args: { frameId: 'frame', pageLabel: 'Table', roundLabel: '#0001' },
    });
    expect(() => scoped({ currentRound: 1, roundLabel: '#0002' })).toThrow();
    expect(() => scoped({ currentRound: 0, entryLabel: 'Other' })).toThrow();
    expect(() => scoped({ exitOnly: true, until: { returned: area } })).toThrow();
    expect(() => read({ view: 'controls' }, true)).toThrow();
    expect(() => read({ until: { stable: true } }, true)).toThrow();
    expect(() => act({ from: 'snapshot', tap: { ref: '@e1' } }, true)).toThrow();
  });
});

describe('Android Control receipts', () => {
  const call = (capability: StoredDeviceCall['capability'], args: Record<string, unknown>, result?: Record<string, unknown>): StoredDeviceCall => ({
    capability, args, status: result ? 'answered' : 'cancelled', callId: 'c1', sessionId: 's1', deviceId: 'd1',
    createdAt: '2026-11-01T00:00:00Z', deadline: '2026-11-01T00:00:30Z',
    ...(result && { receipt: { callId: 'c1', receivedAt: '2026-11-01T00:00:01Z', outcome: { ok: true, result } } }),
  });
  const canvas = { pluginId: 'riffet.mobile.screen-agent', op: 'act_and_observe', args: { changeRoi: area } };
  it('distinguishes pre-dispatch changes from a lost observation after the tap', () => {
    const receipt = (result: object) => controlReceipt(call('plugin.call', canvas, { fileId: 'attachment', ...result }), false);
    expect(receipt({ executed: 0, actionError: 'FRAME_CHANGED', frameId: 'new' })).toEqual({
      input: 'not_sent', wait: 'none', observationId: 'new', outcome: 'unknown',
    });
    expect(receipt({ executed: 1, observationError: 'FRAME_CHANGED' })).toEqual({ input: 'sent', wait: 'failed', outcome: 'unknown' });
    expect(receipt({ executed: 1, timedOut: true, frameId: 'fresh' })).toEqual({
      input: 'sent', wait: 'timeout', observationId: 'fresh', outcome: 'unknown',
    });
    expect(controlReceipt(call('plugin.call', { ...canvas, args: { waitForReturn: area } },
      { executed: 1, changed: true, returned: false, timedOut: true }), false)).toMatchObject({ input: 'sent', wait: 'timeout' });
    expect(controlReceipt(call('plugin.call', { ...canvas, op: 'wait_visual' },
      { changed: true, frameId: 'new' }), true)).toEqual({ input: 'not_sent', wait: 'matched', observationId: 'new', outcome: 'unknown' });
  });

  it('preserves sent input when a later control wait fails and distinguishes read-only waits', () => {
    const batch = steps(act({ from: 's1', tap: { ref: '@e1' }, until: { appears: { label: 'Done' } } }));
    const result = { stoppedAt: 1, steps: [{ action: 'tap', ok: true }, { action: 'wait_for', ok: false, code: 'TARGET_TIMEOUT' }] };
    expect(controlReceipt(call('screen.act.conditional', batch, result), false)).toEqual({ input: 'sent', wait: 'timeout', outcome: 'unknown' });
    expect(controlReceipt(call('screen.act.conditional', batch, { steps: [{ action: 'tap', ok: false, code: 'GUARD_CHANGED' }] }), false))
      .toMatchObject({ input: 'not_sent', wait: 'failed' });
    const stable = { steps: [{ action: 'wait_stable', ok: true, stable: false }], snapshotId: 's2' };
    expect(controlReceipt(call('screen.act', { steps: [{ action: 'wait_stable' }] }, stable), true)).toEqual({
      input: 'not_sent', wait: 'timeout', observationId: 's2', outcome: 'unknown',
    });
  });

  it('keeps an uncertain launch unknown and never infers arrival from dispatch alone', () => {
    expect(controlReceipt(call('app.launch', { list: true }, { apps: [] }), false).input).toBe('not_sent');
    expect(controlReceipt(call('app.open', { package: 'app.browser' }, { foreground: false }), false)).toEqual({
      input: 'sent', wait: 'none', outcome: 'unknown',
    });
    expect(controlReceipt(call('app.launch', {}, { foreground: true, observation: { snapshotId: 'snap' } }), false).observationId).toBe('snap');
    const lost = { ...call('app.open', {}), error: { code: 'DEVICE_RESULT_UNKNOWN', message: 'disconnected' } };
    expect(controlReceipt(lost, false).input).toBe('unknown');
    expect(controlReceipt({ ...lost, deliveredAt: lost.createdAt, status: 'expired' }, false).input).toBe('unknown');
  });
});
