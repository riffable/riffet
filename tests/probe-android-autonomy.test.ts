import { expect, it, vi } from 'vitest';
import { createAndroidTask, runAndroidAutonomy, type AutonomyOptions } from '../scripts/probe-android-autonomy.js';

const tap = { action: 'tap', ref: '@e1' };
const report = { action: 'report', answer: '3', evidence: ['@e2'] };
const controller = () => new AbortController();
function harness(...steps: object[]) {
  const owner = controller();
  const calls: object[] = [];
  const prompts: string[] = [];
  const view = {
    package: 'test.counter', snapshotId: 'screen', windows: [{ active: true, type: 'app', package: 'test.counter',
      id: 1, truncated: false, nodes: [
        { ref: '@e1', clickable: true, text: '+', bounds: [0, 0, 90, 90] as [number, number, number, number] },
        { ref: '@e2', text: '2', bounds: [0, 100, 90, 190] as [number, number, number, number] },
      ] }],
  };
  const options: AutonomyOptions = {
    deviceId: 'd', signal: owner.signal, packages: ['test.counter'], model: 'stub', goal: 'count once', cwd: '.',
    live: true, rounds: steps.length,
    decide: async (_, raw) => {
      prompts.push(raw);
      return JSON.stringify({ stage: 'count', expect: 'one more', next: steps.shift() });
    },
    request: async (name, args) => {
      expect(args).toMatchObject({ device: 'd' });
      if (name === 'device_act') {
        calls.push(args);
        return { structuredContent: { device: { id: 'd' }, result: { steps: [{ ok: true }] } } };
      }
      return { structuredContent: { device: { id: 'd' }, result: name === 'device_list_apps' ? { ...view, apps: [] } : view } };
    },
  };
  return { owner, calls, view, options, prompts };
}

it('keeps a model report separate from independent acceptance', async () => {
  for (const verified of [undefined, false, true]) {
    const { options, calls, view } = harness(tap, report);
    const request = options.request;
    options.request = async (name, args, signal) => {
      const receipt = await request(name, args, signal);
      if (name === 'device_act') view.windows[0]!.nodes[1]!.text = '3';
      return receipt;
    };
    if (verified !== undefined) options.verify = async (claim, screen) =>
      verified && screen.windows?.[0]?.nodes[1]?.text === claim.answer;
    expect((await runAndroidAutonomy(options)).outcome).toBe(verified === undefined ? 'reported' : verified ? 'verified' : 'handoff');
    expect(calls).toEqual([{ snapshotId: 'screen', steps: [tap], observe: true, device: 'd' }]);
  }
});

it('previews without entering the phone action gate, including waits', async () => {
  for (const step of [tap, { action: 'wait' }]) {
    const { options, calls } = harness(step);
    options.live = false;
    expect((await runAndroidAutonomy(options)).outcome).toBe('preview');
    expect(calls).toHaveLength(0);
  }
});

it('rejects a late decision and replaces a goal without sending the superseded action', async () => {
  const { options, calls, prompts } = harness(tap, tap);
  options.review = vi.fn().mockResolvedValueOnce({ goal: 'wait for me' }).mockResolvedValue('stop');
  expect(await runAndroidAutonomy(options)).toMatchObject({ reason: 'OWNER_STOP' });
  expect(options.review).toHaveBeenCalledWith(expect.objectContaining({ foreground: 'test.counter', step: tap }), expect.any(AbortSignal));
  expect(JSON.parse(prompts[1]!)).toMatchObject({ goal: 'wait for me', result: 'GOAL_REPLACED' });
  expect(calls).toHaveLength(0);
  const run = harness(tap);
  run.options.review = async () => { run.owner.abort(); return 'go'; };
  expect(await runAndroidAutonomy(run.options)).toMatchObject({ reason: 'CANCELLED' });
  expect(run.calls).toHaveLength(0);
});

it.each(['DEVICE_RESULT_UNKNOWN', 'DEVICE_STOPPED', 'SNAPSHOT_EXPIRED'])('does not replay after %s without a fresh decision', async code => {
  const { options, calls, prompts } = harness(tap, tap);
  const request = options.request;
  options.request = async (name, args, signal) => {
    const response = await request(name, args, signal);
    if (name === 'device_act' && calls.length === 1) return { isError: true, content: [{ text: code + ': stopped' }] };
    return response;
  };
  const result = await runAndroidAutonomy(options);
  if (code === 'SNAPSHOT_EXPIRED') {
    expect(JSON.parse(prompts[1]!).result).toBe(code);
    expect(calls).toHaveLength(2);
  } else {
    expect(result).toMatchObject({ reason: code });
    expect(prompts).toHaveLength(1);
    expect(calls).toHaveLength(1);
  }
});

it('keeps the last write across waits and blocks a repeat on the same state', async () => {
  const { options, calls, view } = harness(tap, { action: 'wait' }, tap);
  options.trace = event => {
    if (event.result === 'OBSERVE_AGAIN') view.windows[0]!.nodes[1]!.bounds[0]++;
  };
  expect(await runAndroidAutonomy(options)).toMatchObject({ reason: 'REPEAT_BLOCKED' });
  expect(calls).toHaveLength(1);
});

it('stops before exposing an out-of-scope screen to a model', async () => {
  const { options, prompts, view } = harness(tap);
  view.package = 'other.app';
  expect(await runAndroidAutonomy(options)).toMatchObject({ reason: 'OUT_OF_SCOPE' });
  expect(prompts).toHaveLength(0);
});

it('resolves an image hint to a conditional ref, never a blind coordinate', async () => {
  const { options, calls } = harness({ action: 'picture' }, { action: 'point', x: 20, y: 40 });
  const request = options.request;
  options.request = async (name, args, signal) => {
    const reply = await request(name, args, signal);
    return name === 'device_observe' && 'includeScreenshot' in args && args.includeScreenshot
      ? { ...reply, content: [{ type: 'image', data: 'aW1hZ2U=' }] } : reply;
  };
  await runAndroidAutonomy(options);
  expect(calls).toEqual([{ device: 'd', snapshotId: 'screen', observe: true, steps: [tap] }]);
});

it('limits a visual recheck to the unchanged app window after a requested picture', async () => {
  for (const mode of ['enabled', 'off', 'different', 'protected', 'cancelled', 'stale', 'original', 'missing', 'wrong-action', 'wrong-app', 'no-id']) {
    const { options, calls, owner, prompts, view } = harness({ action: 'picture' }, tap, report);
    options.recheckPictureOnTap = mode !== 'off';
    const request = options.request;
    let photos = 0;
    options.request = async (name, args, signal) => {
      const reply = await request(name, args, signal);
      const device = { id: 'd' };
      if (name === 'device_act') return { structuredContent: { device, result: {
        package: mode === 'wrong-app' ? 'other' : view.package,
        steps: [{ action: mode === 'wrong-action' ? 'back' : 'tap', ok: true, effect: 'no_effect' }],
        snapshotId: mode === 'no-id' ? undefined : 'receipt', observation: { ...view, snapshotId: 'receipt' },
      } } };
      if (name !== 'device_observe' || !('includeScreenshot' in args) || !args.includeScreenshot) return reply;
      photos++;
      const result = { ...structuredClone(view), snapshotId: 'photo-' + photos, secure: false };
      if (photos === 2) {
        if (mode === 'cancelled') owner.abort();
        if (mode === 'different') result.windows[0]!.id++;
        if (mode === 'protected') result.secure = true;
        if (mode === 'stale') result.snapshotId = 'receipt';
        if (mode === 'original') result.snapshotId = 'photo-1';
        if (mode === 'missing') return { structuredContent: { device, result } };
      }
      return { structuredContent: { device, result }, content: [{ type: 'image', data: 'aW1hZ2U=' }] };
    };
    await runAndroidAutonomy(options);
    expect(calls).toHaveLength(1);
    expect(photos).toBe(['off', 'wrong-action', 'wrong-app', 'no-id'].includes(mode) ? 1 : 2);
    expect(prompts.map(p => JSON.parse(p).picture)).toEqual(
      mode === 'enabled' ? [false, true, true] : mode === 'off' ? [false, true, false] : [false, true]);
  }
});

it('only focuses a unique empty test field and never repeats a partial input', async () => {
  const type = { action: 'type', ref: '@e1', text: 'sample', submit: false };
  for (const mode of ['ok', 'off', 'review', 'occupied', 'ambiguous', 'overlay', 'partial', 'stale', 'unverified', 'cancel']) {
    const { options, view, owner, calls, prompts } = harness(type, report);
    options.focusForType = mode !== 'off';
    if (mode === 'review') options.review = async () => 'go';
    const nodes = view.windows[0]!.nodes;
    Object.assign(nodes[0]!, { resourceId: 'search', editable: true, text: mode === 'occupied' ? 'existing' : '' });
    if (mode === 'ambiguous') Object.assign(nodes[1]!, { resourceId: 'search' });
    if (mode === 'overlay') view.windows.push({ ...view.windows[0]!, active: false, type: 'overlay', id: 8 });
    const request = options.request;
    options.request = async (name, args, signal) => {
      const reply = await request(name, args, signal);
      if (name !== 'device_act') return reply;
      if (mode === 'cancel') owner.abort();
      const observation = structuredClone(view);
      observation.snapshotId = mode === 'stale' ? view.snapshotId : 'new';
      Object.assign(observation.windows[0]!.nodes[0]!, { focused: true, text: 'sample' });
      const result = { observation, package: view.package, snapshotId: observation.snapshotId,
        stoppedAt: mode === 'partial' ? 1 : undefined, steps: [{ action: 'tap', ok: true },
          { action: 'type_when', ok: mode !== 'partial', verified: mode === 'unverified' ? undefined : 'match' }] };
      return { structuredContent: { device: { id: 'd' }, result } };
    };
    const run = await runAndroidAutonomy(options);
    if (['off', 'review', 'occupied', 'ambiguous', 'overlay'].includes(mode)) {
      expect(calls).toHaveLength(0);
      expect(JSON.parse(prompts[1]!).result).toBe(mode === 'ambiguous' || mode === 'overlay' ?
        'NEED_VERIFIABLE_INPUT' : 'FOCUS_REQUIRED');
      continue;
    }
    expect(calls).toEqual([{ device: 'd', snapshotId: 'screen', observe: true, steps: [
      { action: 'tap', ref: '@e1', method: 'gesture' },
      { action: 'type_when', target: { resourceId: 'search', focused: true }, text: 'sample' },
    ] }]);
    expect(run.outcome).toBe(mode === 'ok' ? 'reported' : 'handoff');
    if (mode !== 'ok') expect(prompts).toHaveLength(1);
  }
});

it('rechecks picture availability before requesting pixels and rejects a change of app', async () => {
  for (const mode of ['revoked', 'changed']) {
    const { options, view, prompts, calls } = harness({ action: 'picture' }, report);
    options.packages = [view.package, 'other.app'];
    options.unavailable = () => mode === 'revoked' && prompts.length ? ['picture'] : [];
    const request = options.request;
    let photos = 0;
    options.request = async (name, args, signal) => {
      const reply = await request(name, args, signal);
      if (!('includeScreenshot' in args) || !args.includeScreenshot) return reply;
      photos++;
      const other = structuredClone(view);
      other.package = other.windows[0]!.package = 'other.app';
      return { structuredContent: { device: { id: 'd' }, result: other }, content: [{ type: 'image', data: 'aW1hZ2U=' }] };
    };
    expect(await runAndroidAutonomy(options)).toMatchObject({ reason: mode === 'revoked' ? 'PICTURE_UNAVAILABLE' : 'SCREEN_CHANGED' });
    expect(photos).toBe(mode === 'revoked' ? 0 : 1);
    expect(prompts).toHaveLength(1);
    expect(calls).toHaveLength(0);
  }
});

it('lets a host decline an unavailable method before dispatch without resending it', async () => {
  const { options, prompts, calls, view } = harness(tap, tap, { action: 'tap', ref: '@e2' });
  Object.assign(view.windows[0]!.nodes[1]!, { clickable: true });
  options.review = vi.fn().mockResolvedValueOnce('unavailable').mockResolvedValue('go');
  await runAndroidAutonomy(options);
  expect(JSON.parse(prompts[1]!).result).toBe('METHOD_UNAVAILABLE_NOT_SENT');
  expect(JSON.parse(prompts[2]!).result).toBe('TRY_DIFFERENT_METHOD');
  expect(options.review).toHaveBeenCalledTimes(2);
  expect(calls).toEqual([{ device: 'd', snapshotId: 'screen', observe: true, steps: [{ action: 'tap', ref: '@e2' }] }]);
});

it('keeps input availability consistent with the active window and host limits', async () => {
  for (const mode of ['ok', 'ime', 'duplicate', 'hidden', 'incomplete', 'overlay', 'limits']) {
    const type = { action: 'type', ref: '@e1', text: 'value', submit: false };
    const { options, view, prompts, calls } = harness(type, { action: 'picture' }, report);
    const app = view.windows[0]!;
    const field = app.nodes[0]!;
    Object.assign(field, { editable: true, resourceId: 'field', focused: true });
    if (mode === 'incomplete') app.truncated = true;
    if (mode === 'duplicate' || mode === 'hidden') {
      app.nodes.push(Object.assign({ ...field, ref: '@e3' }, { focused: false }));
      if (mode === 'hidden') Object.assign(app.nodes[1]!, { in: '@e3', disabled: true });
    }
    if (mode === 'ime' || mode === 'overlay') {
      view.windows.push({ ...app, id: 7, type: mode, active: false, nodes: [{ ...field, ref: '@e5' }] });
    }
    options.unavailable = () => mode === 'limits' ? ['type', 'picture'] : ['picture'];
    const request = options.request;
    options.request = async (name, args, signal) => {
      expect(args).not.toMatchObject({ includeScreenshot: true });
      return request(name, args, signal);
    };
    await runAndroidAutonomy(options);
    const offered = JSON.parse(prompts[0]!).textInput?.[0]?.type === 'ready';
    expect(offered, mode).toBe(mode === 'ok' || mode === 'ime');
    expect(calls.length).toBe(Number(offered));
    if (!offered) expect(JSON.parse(prompts[2]!).result).toBe('PICTURE_UNAVAILABLE');
  }
});

it('binds text to a focused field and leaves submission to a separate decision', async () => {
  const type = { action: 'type', ref: '@e1', text: 'sample', submit: false };
  const rejected = harness({ ...type, submit: true });
  expect(await runAndroidAutonomy(rejected.options)).toMatchObject({ reason: 'INVALID_PLAN' });
  expect(rejected.calls).toHaveLength(0);
  const { options, calls, view } = harness(type);
  Object.assign(view.windows[0]!.nodes[0]!, { resourceId: 'search', editable: true, focused: true });
  expect(await runAndroidAutonomy(options)).toMatchObject({ reason: 'INPUT_UNVERIFIED' });
  expect(calls).toEqual([{ device: 'd', snapshotId: 'screen', observe: true, steps: [
    { action: 'type_when', target: { resourceId: 'search', focused: true }, text: 'sample' },
  ] }]);
});

it('will not dispatch a tool supplied by a model or expose a secret to a replacement planner', async () => {
  const bad = harness({ ...tap, package: 'other.app' });
  expect(await runAndroidAutonomy(bad.options)).toMatchObject({ reason: 'INVALID_PLAN' });
  expect(bad.calls).toHaveLength(0);
  const sensitive = harness(tap);
  Object.assign(sensitive.view.windows[0]!.nodes[1]!, { secret: true });
  expect(await runAndroidAutonomy(sensitive.options)).toMatchObject({ reason: 'PROTECTED_SCREEN' });
  expect(sensitive.prompts).toHaveLength(0);
});

it('resumes with old readings separate from current controls and retires the handle on completion', async () => {
  const { options, view, prompts, owner } = harness({ action: 'remember', refs: ['@e2'] },
    ...Array.from({ length: 6 }, () => ({ action: 'apps' })), report);
  const task = createAndroidTask({ ...options, rounds: 7 });
  expect(await task.run('.', owner.signal)).toMatchObject({ reason: 'ROUND_LIMIT' });
  expect(task.canResume).toBe(true);
  view.windows[0]!.nodes[1]!.text = '3';
  expect(await task.run('.', controller().signal)).toMatchObject({ outcome: 'reported' });
  const resumed = JSON.parse(prompts[7]!);
  expect(resumed.history[0].readings).toEqual([{ text: '2' }]);
  expect(resumed.screen.nodes[1].text).toBe('3');
  expect(resumed.recent.map((event: { action: string }) => event.action)).toEqual(Array(6).fill('apps'));
  await expect(task.run('.', controller().signal)).rejects.toThrow('closed');
});

it('does not retain editable readings or carry evidence into a corrected goal', async () => {
  const { options, view, prompts, calls } = harness({ action: 'remember', refs: ['@e2'] },
    { action: 'remember', refs: ['@e1'] }, tap, report);
  Object.assign(view.windows[0]!.nodes[1]!, { editable: true });
  options.review = async () => ({ goal: 'read only' });
  await runAndroidAutonomy(options);
  expect(JSON.parse(prompts[1]!)).toMatchObject({ result: 'MISSING_EVIDENCE', history: [] });
  expect(JSON.parse(prompts[2]!).history).toHaveLength(1);
  expect(JSON.parse(prompts[3]!)).toMatchObject({ goal: 'read only', history: [] });
  expect(calls).toHaveLength(0);
});

it('continues after a lost receipt only on fresh confirmed effects, without replay', async () => {
  for (const state of ['stale', 'unproven', 'applied']) {
    const { options, calls, view, prompts, owner } = harness(tap, report);
    const request = options.request;
    options.request = async (name, args, signal) => {
      const receipt = await request(name, args, signal);
      if (name !== 'device_act') return structuredClone(receipt);
      view.windows[0]!.nodes[1]!.text = '3';
      if (state !== 'stale') view.snapshotId = 'fresh';
      return { isError: true, content: [{ type: 'text', text: 'DEVICE_RESULT_UNKNOWN: disconnected' }] };
    };
    options.reconcile = async ({ before, after }) => {
      expect(state).not.toBe('stale');
      expect(before.windows![0]!.nodes[1]!.text).toBe('2');
      expect(after.windows![0]!.nodes[1]!.text).toBe('3');
      return state === 'unproven' ? 'unknown' : 'applied';
    };
    const task = createAndroidTask(options);
    const result = await task.run('.', owner.signal);
    if (state === 'applied') expect(JSON.parse(prompts[1]!).result).toBe('EFFECT_CONFIRMED');
    expect(result.outcome).toBe(state === 'applied' ? 'reported' : 'handoff');
    expect(task.canResume).toBe(false);
    expect(calls).toHaveLength(1);
  }
});

it('limits inspection to allowed packages and waits on a unique live resource', async () => {
  const { options, calls, prompts, view } = harness({ action: 'inspect', package: 'unknown' },
    { action: 'inspect', package: 'test.counter' }, { action: 'watch', ref: '@e2' }, report);
  Object.assign(view.windows[0]!.nodes[1]!, { resourceId: 'count' });
  const original = options.request;
  options.request = async (name, args, signal) => {
    if (name === 'device_list_apps' && 'query' in args) {
      expect(args.query).toBe('test.counter');
      return { structuredContent: { device: { id: 'd' }, result: {
        apps: [{ package: 'test.counter', app: 'Count', versionName: '1.2' }],
      } } };
    }
    return original(name, args, signal);
  };
  await runAndroidAutonomy(options);
  expect(JSON.parse(prompts[1]!).result).toBe('OUT_OF_SCOPE');
  expect(JSON.parse(prompts[2]!).history[0].readings).toEqual([
    { resourceId: 'launcher', text: 'Count' }, { resourceId: 'versionName', text: '1.2' },
  ]);
  expect(calls).toEqual([{ device: 'd', snapshotId: 'screen', observe: true,
    steps: [{ action: 'wait_change', target: { resourceId: 'count' } }] }]);
});

const adjust = { action: 'adjust', identity: '@e3', reading: '@e2',
  taps: [{ ref: '@e1', after: '3' }, { ref: '@e1', after: '4' }] };
function localAdjustment() {
  const test = harness(adjust, { ...report, answer: '4' });
  const nodes = test.view.windows[0]!.nodes;
  Object.assign(nodes[0]!, { resourceId: 'more' });
  Object.assign(nodes[1]!, { resourceId: 'value' });
  nodes.push({ ...nodes[1]!, ref: '@e3', text: 'A' });
  Object.assign(nodes[2]!, { resourceId: 'name' });
  return test;
}

it('sends guarded taps and expected values together, then uses the returned screen once', async () => {
  const { options, calls, prompts, view } = localAdjustment();
  const request = options.request;
  let reads = 0;
  options.request = async (name, args, signal) => {
    if (name === 'device_observe') reads++;
    const reply = await request(name, args, signal);
    if (name === 'device_act') {
      const observation = structuredClone(view);
      observation.snapshotId = 'next';
      observation.windows[0]!.nodes[1]!.text = '4';
      return { structuredContent: { device: { id: 'd' }, result: {
        steps: Array.from({ length: 5 }, () => ({ ok: true })), observation,
      } } };
    }
    return reply;
  };
  expect(await runAndroidAutonomy(options)).toMatchObject({ outcome: 'reported' });
  const wait = (label: string) => ({ action: 'wait_for', target: { resourceId: 'value', label } });
  const press = { action: 'tap_when', target: { resourceId: 'more', label: '+' }, guard: { resourceId: 'name', label: 'A' } };
  expect(calls).toEqual([{ device: 'd', snapshotId: 'screen', observe: true, steps: [
    wait('2'), press, wait('3'), press, wait('4'),
  ] }]);
  expect(reads).toBe(1);
  expect(JSON.parse(prompts[1]!).screen.nodes[1].text).toBe('4');
});

it('never repeats or reconciles a partially executed adjustment as one tap', async () => {
  for (const partial of [true, false]) {
    const { options, calls, prompts, owner } = localAdjustment();
    const request = options.request;
    options.request = async (name, args, signal) => {
      const reply = await request(name, args, signal);
      if (partial && name === 'device_act') return {
        isError: true, content: [{ text: 'SCREEN_CHANGED: after first click' }],
        structuredContent: { device: { id: 'd' }, result: { stoppedAt: 2, steps: [{ ok: true }, { ok: true }, { ok: false }] } },
      };
      return reply; // Only one step acknowledged.
    };
    options.reconcile = vi.fn().mockResolvedValue('applied');
    const task = createAndroidTask(options);
    expect(await task.run('.', owner.signal)).toMatchObject(partial
      ? { outcome: 'handoff', reason: 'SCREEN_CHANGED', stoppedAt: 2 }
      : { outcome: 'handoff', reason: 'DEVICE_RESULT_UNKNOWN' });
    expect(task.canResume).toBe(false);
    expect(options.reconcile).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expect(prompts).toHaveLength(1);
  }
});

it('keeps single-step review and rejects ambiguous batch identities before dispatch', async () => {
  for (const review of [false, true]) {
    const { options, view, calls, prompts } = localAdjustment();
    if (review) options.review = async () => 'go';
    else Object.assign(view.windows[0]!.nodes[0]!, { resourceId: 'name' });
    await runAndroidAutonomy(options);
    expect(calls).toHaveLength(0);
    expect(JSON.parse(prompts[1]!).result).toBe('USE_SINGLE_STEP');
  }
});

it('applies only complete node replacements against the exact snapshot and passes on the new id', async () => {
  for (const base of ['screen', 'other']) {
    const { options, view, calls, prompts } = harness(tap, tap);
    const request = options.request;
    let reads = 0;
    options.request = async (name, args, signal) => {
      const reply = await request(name, args, signal);
      if (name === 'device_observe') reads++;
      if (name === 'device_act') return { structuredContent: { device: { id: 'd' }, result: {
        steps: [{ ok: true }], snapshotId: 'next', observation: {
          package: view.package, base, snapshotId: 'next', diff: {
            added: [], removed: [], changed: [{ ...view.windows[0]!.nodes[1], text: '3' }],
          },
        },
      } } };
      return reply;
    };
    await runAndroidAutonomy(options);
    expect(reads).toBe(base === 'screen' ? 1 : 2);
    expect(JSON.parse(prompts[1]!).screen.nodes[1].text).toBe(base === 'screen' ? '3' : '2');
    if (base === 'screen') expect(calls[1]).toMatchObject({ snapshotId: 'next' });
    else expect(calls).toHaveLength(1);
  }
});

it('reads a new window again before the planner can use its transient controls', async () => {
  const { options, view, prompts } = harness(tap, report);
  const request = options.request;
  let reads = 0;
  options.request = async (name, args, signal) => {
    const reply = await request(name, args, signal);
    if (name === 'device_observe') {
      view.snapshotId = 'read-' + ++reads;
      if (reads === 2) view.windows[0]!.nodes[1]!.text = '3';
      return structuredClone(reply);
    }
    if (name === 'device_act') {
      const observation = structuredClone(view);
      observation.snapshotId = 'transition';
      observation.windows[0]!.id = 2;
      Object.assign(view.windows[0]!, { id: 2 });
      return { structuredContent: { device: { id: 'd' }, result: { steps: [{ ok: true }], observation } } };
    }
    return reply;
  };
  expect((await runAndroidAutonomy(options)).outcome).toBe('reported');
  expect(reads).toBe(3);
  expect(JSON.parse(prompts[1]!).screen.nodes[1].text).toBe('3');
});

it.each(['attached', 'legacy', 'switched', 'truncated', 'revoked', 'lost'])('handles %s launch observations without launching twice', async mode => {
  const { options, prompts, view } = harness({ action: 'launch', package: 'test.counter' }, report);
  options.observeOnLaunch = true;
  options.packages = ['test.home', 'test.counter'];
  const home = structuredClone(view);
  home.package = home.windows[0]!.package = 'test.home';
  home.snapshotId = 'home';
  let reads = 0;
  let launches = 0;
  options.request = async (name, args) => {
    const device = { id: 'd' };
    if (name === 'device_list_apps') return { structuredContent: { device, result: {
      apps: [{ package: view.package, app: 'Counter' }],
    } } };
    if (name === 'device_observe') return { structuredContent: { device, result: reads++ === 0 ? home : view } };
    expect(name).toBe('device_launch_app');
    expect(args).toEqual({ device: 'd', package: view.package, observe: true });
    launches++;
    if (mode === 'revoked') return { isError: true, content: [{ text: 'DEVICE_NOT_ALLOWED: revoked' }] };
    if (mode === 'lost') return { isError: true, content: [{ text: 'DEVICE_RESULT_UNKNOWN: disconnected' }] };
    const observation = structuredClone(view);
    if (mode === 'switched') observation.package = 'other.app';
    if (mode === 'truncated') observation.windows[0]!.truncated = true;
    return { structuredContent: { device, result: {
      package: view.package, foreground: true, observation: mode === 'legacy' ? undefined : observation,
    } } };
  };
  const result = await runAndroidAutonomy(options);
  expect(launches).toBe(1);
  expect(reads).toBe(mode === 'attached' || mode === 'revoked' ? 1 : 2);
  if (mode === 'revoked') {
    expect(prompts).toHaveLength(1);
    expect(result).toMatchObject({ reason: 'DEVICE_NOT_ALLOWED' });
  } else {
    expect(JSON.parse(prompts[1]!).screen.package).toBe(view.package);
    expect(result.outcome).toBe('reported');
  }
});

it('shows only allowed apps at the launcher and never dispatches an icon gesture', async () => {
  for (const first of [tap, { action: 'launch', package: 'test.counter' }]) {
    const { options, prompts, view } = harness(first, report);
    options.launcherPackage = 'test.home';
    const facts = vi.fn();
    options.observeFacts = facts;
    let launched = false;
    options.request = async name => {
      const device = { id: 'd' };
      if (name === 'device_list_apps') return { structuredContent: { device, result: {
        apps: [view.package, 'private'].map(pkg => ({ package: pkg, app: pkg })),
      } } };
      if (name === 'device_observe') return { structuredContent: { device, result: launched ? view : {
        snapshotId: 'home', package: 'test.home', windows: [{ ...view.windows[0]!, package: 'test.home', title: 'private' }],
      } } };
      expect(name).toBe('device_launch_app');
      launched = true;
      return { structuredContent: { device, result: { package: view.package, foreground: true } } };
    };
    const result = await runAndroidAutonomy(options);
    expect(prompts[0]).not.toContain('private');
    expect(JSON.parse(prompts[0]!).screen.nodes).toEqual([]);
    expect(result.outcome).toBe(first === tap ? 'handoff' : 'reported');
    expect(facts).toHaveBeenCalledTimes(first === tap ? 0 : 1);
    expect(launched).toBe(first !== tap);
  }
});

it('binds the first decision after launch to its destination, including after a pause', async () => {
  for (const mode of ['legacy', 'background', 'resume', 'cancel', 'redirect']) {
    const launch = { action: 'launch', package: 'test.counter' };
    const { options, owner, view, prompts } = harness(launch, { ...launch, package: 'test.other' }, report);
    options.packages = [launch.package, 'test.other'];
    options.observeOnLaunch = true;
    if (mode === 'resume') options.rounds = 1;
    const other = structuredClone(view);
    other.package = other.windows[0]!.package = 'test.other';
    other.snapshotId = 'other';
    const opened = { ...view, snapshotId: 'opened' };
    const launches: string[] = [];
    options.request = async (name, args) => {
      const device = { id: 'd' };
      if (name === 'device_list_apps') return { structuredContent: { device, result: {
        apps: options.packages.map(pkg => ({ package: pkg, app: 'Counter' })),
      } } };
      if (name === 'device_observe') return { structuredContent: { device, result: launches.length ? other : view } };
      expect(name).toBe('device_launch_app');
      const pkg = (args as { package: string }).package;
      launches.push(pkg);
      if (mode === 'cancel') owner.abort();
      const page = pkg === launch.package ? opened : other;
      const observation = mode === 'legacy' || mode === 'background' ? undefined : page;
      return { structuredContent: { device, result: { package: pkg, foreground: mode !== 'background', observation } } };
    };
    const task = createAndroidTask(options);
    const run = () => task.run(options.cwd, owner.signal);
    if (mode === 'resume') {
      expect(await run()).toMatchObject({ reason: 'ROUND_LIMIT' });
      expect(task.canResume).toBe(true);
    }
    const result = await run();
    if (mode === 'redirect') {
      expect(result.outcome).toBe('reported');
      expect(launches).toEqual([launch.package, other.package]);
    } else {
      expect(result).toMatchObject({ reason: mode === 'cancel' ? 'CANCELLED' : 'UNCONFIRMED_LAUNCH' });
      expect(launches).toEqual([launch.package]);
      expect(prompts).toHaveLength(1);
    }
    expect(task.canResume).toBe(false);
  }
});

it('reuses the target window beside an idle system bar but rechecks when another window takes over', async () => {
  for (const mode of ['full', 'delta', 'active', 'overlay', 'keyboard', 'duplicate']) {
    const { options, prompts, view } = harness(tap, report);
    const request = options.request;
    const bar = { id: 8, type: 'system', package: 'system', active: false, truncated: false,
      nodes: [{ ...view.windows[0]!.nodes[1]!, text: 'clock', ref: mode === 'duplicate' ? '@e2' : '@e8' }] };
    view.windows.unshift(bar);
    let reads = 0;
    options.request = async (name, args, signal) => {
      const reply = await request(name, args, signal);
      if (name === 'device_observe') reads++;
      if (name !== 'device_act') return reply;
      const full = structuredClone(view);
      full.snapshotId = 'new';
      full.windows[1]!.nodes[1]!.text = '3';
      if (mode === 'active') full.windows[0]!.active = true;
      if (mode === 'overlay') full.windows[0]!.type = 'overlay';
      if (mode === 'keyboard') Object.assign(full, { keyboard: true });
      const observation = mode === 'delta' || mode === 'duplicate' ? {
        package: view.package, snapshotId: 'new', base: view.snapshotId,
        diff: { added: [], removed: [], changed: [full.windows[1]!.nodes[1], { ...bar.nodes[0], text: 'new clock' }] },
      } : full;
      return { structuredContent: { device: { id: 'd' }, result: { steps: [{ ok: true }], observation } } };
    };
    await runAndroidAutonomy(options);
    const reuse = mode === 'full' || mode === 'delta';
    expect(reads).toBe(reuse ? 1 : 2);
    expect(JSON.parse(prompts[1]!).screen.nodes[1].text).toBe(reuse ? '3' : '2');
  }
});

it('waits once on a gap after a confirmed launch without waiting through an active system prompt', async () => {
  for (const mode of ['ready', 'system', 'stale']) {
    const active = mode === 'system';
    const { options, view } = harness({ action: 'launch', package: 'test.counter' }, report);
    let launched = false;
    let waits = 0;
    options.request = async (name, args) => {
      const device = { id: 'd' };
      if (name === 'device_list_apps') return { structuredContent: { device, result: {
        apps: [{ package: view.package, app: 'Counter' }],
      } } };
      if (name === 'device_launch_app') {
        expect(args).toEqual({ device: 'd', package: view.package });
        expect(launched).toBe(false);
        launched = true;
        return { structuredContent: { device, result: { package: view.package, foreground: true } } };
      }
      if (name === 'device_act') {
        waits++;
        expect(args).toMatchObject({ steps: [{ action: 'wait_stable' }], observe: true });
        const observation = mode === 'stale' ? view : { ...view, snapshotId: 'ready' };
        return { structuredContent: { device, result: { steps: [{ ok: true }], observation } } };
      }
      return { structuredContent: { device, result: launched
        ? { snapshotId: 'gap', windows: [{ type: 'system', active, nodes: [] }] } : view } };
    };
    expect((await runAndroidAutonomy(options)).outcome).toBe(mode === 'ready' ? 'reported' : 'handoff');
    expect(waits).toBe(active ? 0 : 1);
  }
});

it('binds a tap to one new label without replaying a successful prefix on a failed wait', async () => {
  const { options, calls } = harness({ ...tap, after: '3' }, tap);
  const request = options.request;
  options.request = async (name, args, signal) => {
    const reply = await request(name, args, signal);
    return name !== 'device_act' ? reply : {
      isError: true, content: [{ text: 'SCREEN_CHANGED: waiting' }],
      structuredContent: { device: { id: 'd' }, result: { stoppedAt: 1, steps: [{ ok: true }, { ok: false }] } },
    };
  };
  expect(await runAndroidAutonomy(options)).toMatchObject({ outcome: 'handoff', stoppedAt: 1 });
  expect(calls).toEqual([{ device: 'd', snapshotId: 'screen', observe: true,
    steps: [tap, { action: 'wait_for', target: { label: '3' } }] }]);
});

it('checks the expected label again after a cross-window report decision', async () => {
  for (const duplicate of [false, true]) {
    const { options, view, prompts } = harness({ ...tap, after: '3' }, report);
    let reads = 0;
    const request = options.request;
    options.request = async (name, args, signal) => {
      if (name === 'device_observe') reads++;
      if (name !== 'device_act') return request(name, args, signal);
      const observation = structuredClone(view);
      observation.snapshotId = 'next';
      const win = observation.windows[0]!;
      win.id++;
      win.nodes[1]!.text = '3';
      if (duplicate) win.nodes.push({ ...win.nodes[1]!, ref: '@e3' });
      return { structuredContent: { device: { id: 'd' }, result: {
        package: view.package, snapshotId: 'next', steps: [{ action: 'tap', ok: true }, { action: 'wait_for', ok: true }], observation,
      } } };
    };
    expect((await runAndroidAutonomy(options)).outcome).toBe('handoff');
    expect(JSON.parse(prompts[1]!).screen.nodes[1].text).toBe(duplicate ? '2' : '3');
    expect(reads).toBe(2);
  }
});

it('does not send a tap that waits for an input hint as a new label', async () => {
  const { view, options, calls, prompts } = harness({ ...tap, after: 'Enter a value' }, tap);
  Object.assign(view.windows[0]!.nodes[1]!, { editable: true, hint: 'Enter a value' });
  await runAndroidAutonomy(options);
  expect(JSON.parse(prompts[1]!).result).toBe('USE_SINGLE_STEP');
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ steps: [tap] });
});

it('rejects a predicted label already on a parent omitted from selectable controls', async () => {
  const { view, options, calls } = harness({ ...tap, after: '3' });
  const parent = { ...view.windows[0]!.nodes[0]!, ref: '@e3', text: '3' };
  const child = { ...parent, ref: '@e4', in: '@e3', text: 'other', disabled: true };
  view.windows[0]!.nodes.push(parent, child);
  await runAndroidAutonomy(options);
  expect(calls).toHaveLength(0);
});

it('checks a changed reading independently and never replays the tap after rollback or a change of owner', async () => {
  for (const fault of ['none', 'rollback', 'owner', 'unrelated']) {
    const { options, calls, prompts, view } = harness({ ...tap, identity: '@e3', watch: '@e2' }, report);
    const nodes = view.windows[0]!.nodes;
    Object.assign(nodes[0]!, { resourceId: 'more' });
    Object.assign(nodes[1]!, { resourceId: 'count', in: '@e4' });
    const name = { ...nodes[1]!, ref: '@e3', resourceId: 'name', text: 'A', in: fault === 'unrelated' ? '@e5' : '@e4' };
    nodes.push(name, { ref: '@e4', clickable: true, text: '', bounds: [0, 0, 100, 200] },
      { ref: '@e6', text: 'undo', bounds: [0, 250, 100, 300] });
    const request = options.request;
    let reads = 0;
    const final = structuredClone(view);
    final.snapshotId = 'final';
    final.windows[0]!.nodes.pop();
    final.windows[0]!.nodes[1]!.text = fault === 'rollback' ? '2' : '3';
    if (fault === 'owner') final.windows[0]!.nodes[2]!.ref = '@e7';
    options.request = async (method, args, signal) => {
      const reply = await request(method, args, signal);
      if (method === 'device_observe' && ++reads === 2) return { structuredContent: { device: { id: 'd' }, result: { ...view, snapshotId: 'checked' } } };
      if (method === 'device_observe' && calls.length) return { structuredContent: { device: { id: 'd' }, result: final } };
      if (method !== 'device_act') return reply;
      return { structuredContent: { device: { id: 'd' }, result: {
        package: view.package, snapshotId: 'first',
        steps: [{ action: 'tap', ok: true }, { action: 'wait_change', ok: true }],
        observation: { package: view.package, snapshotId: 'first', base: 'checked',
          diff: { added: [], removed: ['@e6'], changed: [{ ...nodes[1]!, text: '3' }] } },
      } } };
    };
    const result = await runAndroidAutonomy(options);
    if (fault === 'unrelated') {
      expect(calls).toHaveLength(0);
      expect(JSON.parse(prompts[1]!).result).toBe('USE_SINGLE_STEP');
      continue;
    }
    expect(calls).toEqual([{ device: 'd', snapshotId: 'checked', observe: true, steps: [
      tap,
      { action: 'wait_change', target: { resourceId: 'count' } },
    ] }]);
    expect(result.outcome).toBe(fault === 'none' ? 'reported' : 'handoff');
    expect(prompts).toHaveLength(fault === 'none' ? 2 : 1);
  }
});

it('requires phone verification and rechecks in-flight changes before a report or unrelated tap', async () => {
  const watched = { ...tap, identity: '@e3', watch: '@e2' };
  for (const scenario of ['ok', 'legacy', 'rollback', 'other-tap', 'changed-evidence', 'chain']) {
    const { options, calls, view } = harness(watched, scenario === 'chain' ? watched : scenario === 'other-tap' ? tap :
      scenario === 'changed-evidence' ? { ...report, evidence: ['@e5'] } : report);
    options.recheckOnDevice = true;
    const nodes = view.windows[0]!.nodes;
    Object.assign(nodes[0]!, { resourceId: 'more' });
    Object.assign(nodes[1]!, { resourceId: 'count', in: '@e4' });
    const name = { ...nodes[1]!, ref: '@e3', resourceId: 'name', text: 'A', in: '@e4' };
    nodes.push(name, { ref: '@e4', clickable: true, text: '', bounds: [0, 0, 100, 200] },
      { ref: '@e5', text: 'old', bounds: [0, 210, 100, 250] });
    let reads = 0;
    const request = options.request;
    options.request = async (method, args, signal) => {
      const reply = await request(method, args, signal);
      const observation = structuredClone(view);
      observation.snapshotId = 'result' + calls.length;
      observation.windows[0]!.nodes[1]!.text = String(2 + calls.length);
      if (method === 'device_observe' && ++reads > 1) {
        observation.snapshotId = 'fresh';
        if (scenario === 'rollback' || scenario === 'other-tap') observation.windows[0]!.nodes[1]!.text = '2';
        if (scenario === 'changed-evidence') observation.windows[0]!.nodes[4]!.text = 'new';
        return { structuredContent: { device: { id: 'd' }, result: observation } };
      }
      if (method !== 'device_act') return reply;
      return { structuredContent: { device: { id: 'd' }, result: {
        package: view.package, snapshotId: observation.snapshotId, observation,
        steps: [{ action: 'tap', ok: true }, { action: 'wait_change', ok: true,
          ...(scenario === 'legacy' ? {} : { verified: 'stable' }) }],
      } } };
    };
    const outcome = await runAndroidAutonomy(options);
    expect(calls).toHaveLength(scenario === 'chain' ? 2 : 1);
    expect(calls[0]).toMatchObject({ snapshotId: 'screen', steps: [tap,
      { action: 'wait_change', target: { resourceId: 'count' }, identity: '@e3' }] });
    expect(outcome.outcome).toBe(scenario === 'ok' ? 'reported' : 'handoff');
    if (scenario === 'chain') {
      expect(reads).toBe(1);
      expect(calls[1]).toMatchObject({ snapshotId: 'result1' });
    }
  }
});

it('keeps the chosen list row bound through approval, navigation and the final read', async () => {
  for (const scenario of ['ok', 'duplicate', 'moved', 'owner', 'filtered', 'rollback', 'cancel', 'pause', 'date', 'editor', 'dialog', 'metadata']) {
    const { options, owner, view, prompts, calls } = harness({ ...tap, item: '@e2' },
      { action: 'report', answer: 'Lake', evidence: ['@e5'] });
    const nodes = view.windows[0]!.nodes;
    nodes[0]!.text = '';
    Object.assign(nodes[1]!, { in: '@e1', text: 'Lake', resourceId: 'title' });
    const other = { ...nodes[1]!, ref: '@e4', in: '@e3', text: scenario === 'duplicate' ? 'Lake' : 'Hill',
      disabled: scenario === 'duplicate' };
    nodes.push({ ...nodes[0]!, ref: '@e3' }, other);
    const editing = ['editor', 'date', 'dialog', 'metadata'].includes(scenario);
    if (editing) {
      const sibling = (ref: string, resourceId: string, text: string) =>
        ({ ...nodes[1]!, ref, resourceId, text, in: '@e1' });
      nodes.push(sibling('@e6', 'content', 'KEY1'), sibling('@e7', 'date', 'Today'));
    }
    const fresh = structuredClone(view);
    fresh.snapshotId = 'checked';
    if (scenario === 'owner') Object.assign(fresh.windows[0]!.nodes[0]!, { desc: 'Archive', selected: true });
    if (scenario === 'moved') fresh.windows[0]!.nodes[1]!.text = 'River';
    const detail = structuredClone(fresh);
    detail.snapshotId = 'opened';
    detail.windows[0]!.id++;
    detail.windows[0]!.nodes = scenario === 'filtered' ? nodes.slice(0, 2) :
      [{ ref: '@e5', text: 'Lake', bounds: [0, 0, 100, 100] }];
    if (editing) {
      const title = detail.windows[0]!.nodes[0]!;
      const editable = scenario !== 'metadata';
      Object.assign(title, { editable: editable && scenario !== 'dialog' });
      const field = { ...title, ref: '@e8', editable, text: scenario === 'editor' ? 'KEY1' : 'KEY2' };
      detail.windows[0]!.nodes.push(field);
      if (scenario === 'date' || !editable) detail.windows[0]!.nodes.push({ ...field, ref: '@e9', text: 'Today' });
    }
    const request = options.request;
    let reads = 0;
    options.request = async (method, args, signal) => {
      const result = await request(method, args, signal);
      if (method === 'device_observe' && ++reads > 1) {
        if (reads === 2 && scenario === 'cancel') owner.abort();
        const screen = reads === 2 ? fresh : { ...(scenario === 'rollback' ? view : structuredClone(detail)), snapshotId: 'final' };
        if (scenario === 'editor' && reads > 2) screen.windows[0]!.nodes[0]!.bounds[0] = 12;
        return { structuredContent: { device: { id: 'd' }, result: screen } };
      }
      if (method !== 'device_act') return result;
      return { structuredContent: { device: { id: 'd' }, result: { package: view.package,
        snapshotId: detail.snapshotId, observation: detail, steps: [{ ok: true, action: 'tap' }] } } };
    };
    const task = createAndroidTask({ ...options, rounds: scenario === 'pause' ? 1 : options.rounds });
    const result = await task.run(options.cwd, options.signal);
    const success = scenario === 'ok' || scenario === 'editor';
    expect(result.outcome).toBe(success ? 'reported' : 'handoff');
    if (scenario === 'pause') expect(task.canResume).toBe(false);
    const issued = editing || ['ok', 'filtered', 'rollback', 'pause'].includes(scenario);
    expect(calls).toEqual(issued ? [{ device: 'd', snapshotId: 'checked', observe: true, steps: [tap] }] : []);
    expect(prompts).toHaveLength(success || scenario === 'rollback' ? 2 : 1);
  }
});

it('shows explicit lines to the planner without changing the original observation used for verification', async () => {
  const { options, prompts, calls, view } = harness(report);
  Object.assign(view.windows[0]!.nodes[1]!, { text: '🌊 A B C', lineBreaks: [4, 6] });
  options.verify = async (_, s) => s.windows?.[0]?.nodes[1]?.text === '🌊 A B C';
  expect((await runAndroidAutonomy(options)).outcome).toBe('verified');
  expect(JSON.parse(prompts[0]!).screen.nodes[1].text).toBe('🌊 A\nB\nC');
  expect(calls).toHaveLength(0);
});

it('binds both lines of a clickable row and refuses a hidden duplicate or a changed detail', async () => {
  for (const scenario of ['ok', 'duplicate', 'missing', 'wrong', 'rollback']) {
    const { options, calls, view } = harness({ ...tap, item: tap.ref },
      { action: 'report', answer: 'Blue Pond', evidence: ['@e4'] });
    const rows = view.windows[0]!.nodes;
    for (const [i, row] of rows.entries()) {
      Object.assign(row, { clickable: true, resourceId: 'row', text: 'North Blue Pond', lineBreaks: [i ? 10 : 5] });
    }
    if (scenario === 'duplicate') Object.assign(rows[1]!, { disabled: true, lineBreaks: [5] });
    if (scenario === 'missing') Object.assign(rows[1]!, { lineBreaks: undefined });
    const detail = (value: string, snapshotId: string) => ({
      package: view.package, snapshotId, windows: [{ ...view.windows[0]!, id: 2,
        nodes: ['North', value].map((text, i) => ({ ref: '@e' + (i + 3), editable: true, text, bounds: rows[0]!.bounds })) }],
    });
    const request = options.request;
    let reads = 0;
    options.request = async (method, args, signal) => {
      const reply = await request(method, args, signal);
      if (method === 'device_act') return { structuredContent: { device: { id: 'd' }, result: {
        package: view.package, snapshotId: 'opened', steps: [{ action: 'tap', ok: true }],
        observation: detail(scenario === 'wrong' ? 'Pond' : 'Blue Pond', 'opened'),
      } } };
      if (method !== 'device_observe' || ++reads === 1) return reply;
      return { structuredContent: { device: { id: 'd' }, result: reads === 2 ? { ...view, snapshotId: 'fresh' } :
        detail(scenario === 'rollback' ? 'Pond' : 'Blue Pond', 'later') } };
    };
    const result = await runAndroidAutonomy(options);
    expect(result.outcome).toBe(scenario === 'ok' ? 'reported' : 'handoff');
    expect(calls).toHaveLength(['missing', 'duplicate'].includes(scenario) ? 0 : 1);
  }
});

it('rechecks a replacement page before citing it but keeps the next conditional tap on its receipt', async () => {
  for (const action of ['report', 'remember', 'tap', 'stable']) {
    const next = action === 'tap' ? { action, ref: '@e3' } :
      action === 'remember' ? { action, refs: ['@e3'] } : { ...report, evidence: ['@e3'] };
    const { options, view, calls } = harness(tap, next);
    const page = structuredClone(view);
    page.snapshotId = 'page';
    page.windows[0]!.nodes = [{ ...view.windows[0]!.nodes[0]!, ref: '@e3', text: '3' }];
    const request = options.request;
    let reads = 0;
    options.request = async (name, args, signal) => {
      const res = await request(name, args, signal);
      if (name === 'device_act' && calls.length === 1) return { structuredContent: { device: { id: 'd' },
        result: { steps: [{ ok: true, action: 'tap' }], observation: page, snapshotId: 'page' } } };
      if (name !== 'device_observe' || ++reads === 1) return res;
      return { structuredContent: { device: { id: 'd' },
        result: { ...(action === 'stable' ? page : view), snapshotId: 'checked' } } };
    };
    const result = await runAndroidAutonomy(options);
    expect(reads).toBe(action === 'tap' ? 1 : 2);
    if (action === 'tap') expect(calls[1]).toMatchObject({ snapshotId: 'page' });
    else if (action === 'stable') expect(result.outcome).toBe('reported');
    else expect(result).toMatchObject({ outcome: 'handoff', reason: 'SCREEN_CHANGED' });
  }
});

it('requires the cited text to survive keyboard dismissal before reporting a page change', async () => {
  for (const mode of ['dismissed', 'remains', 'confirmed', 'denied', 'active', 'overlay', 'edited', 'rollback', 'stale']) {
    const { options, view, calls } = harness(tap, { ...report, evidence: ['@e3'] });
    const page = structuredClone(view);
    page.snapshotId = 'new';
    page.windows[0]!.nodes = [{ ...view.windows[0]!.nodes[1]!, ref: '@e3', text: '3' }];
    const ime = { ...page, keyboard: true, windows: [...page.windows, {
      id: 8, package: 'keyboard', active: mode === 'active', type: 'ime', truncated: false, nodes: [],
    }] };
    if (mode === 'overlay') ime.windows.push({ ...ime.windows[1]!, id: 9, type: 'overlay' });
    if (mode === 'edited') Object.assign(page.windows[0]!.nodes[0]!, { editable: true });
    const request = options.request;
    let reads = 0;
    options.request = async (name, args, signal) => {
      const res = await request(name, args, signal);
      if (name !== 'device_observe' || ++reads === 1) return res;
      const checked = mode === 'rollback' ? view : ['remains', 'confirmed', 'denied'].includes(mode) ? ime : page;
      const result = reads === 2 ? ime : { ...checked, snapshotId: mode === 'stale' ? 'new' : 'checked' };
      return { structuredContent: { device: { id: 'd' }, result } };
    };
    if (mode === 'confirmed' || mode === 'denied') options.verify = async () => mode === 'confirmed';
    const result = await runAndroidAutonomy(options);
    expect(result.outcome, mode).toBe(mode === 'dismissed' ? 'reported' : mode === 'confirmed' ? 'verified' : 'handoff');
    expect(calls).toHaveLength(1);
  }
});

it('only witnesses a host-authorized literal appearance with both receipts and no replay', async () => {
  for (const mode of ['ok', 'absent', 'wrong', 'verify', 'timeout', 'short', 'cancel']) {
    const { options, owner, view, calls, prompts } = harness({ ...tap, after: 'More', finish: true }, report);
    options.goal = 'Wait until More appears';
    if (mode !== 'absent') options.appearanceOnly = mode === 'wrong' ? 'Other' : 'More';
    if (mode === 'verify') options.verify = async () => true;
    const request = options.request;
    options.request = async (name, args, signal) => {
      const res = await request(name, args, signal);
      if (name !== 'device_act') return res;
      if (mode === 'cancel') owner.abort();
      const steps = [{ action: 'tap', ok: true }, { action: 'wait_for', ok: mode !== 'timeout' }];
      if (mode === 'short') steps.pop();
      return { structuredContent: { device: { id: 'd' }, result: { package: view.package, steps } } };
    };
    const result = await runAndroidAutonomy(options);
    expect(result.outcome).toBe(mode === 'ok' ? 'labelObserved' : 'handoff');
    const rejected = ['absent', 'wrong', 'verify'].includes(mode);
    expect(JSON.parse(prompts[0]!).appearanceOnly).toEqual(rejected ? undefined : { after: 'More', finish: true });
    expect(calls).toEqual(rejected ? [] : [{ device: 'd', snapshotId: 'screen', observe: false,
      steps: [tap, { action: 'wait_for', target: { label: 'More' } }] }]);
  }
});

it('rechecks a provisional window before dispatch and rejects a stale claim even with a retained button', async () => {
  for (const mode of ['unchanged', 'rollback', 'retained', 'slide', 'passive', 'actionable']) {
    const replan = mode === 'slide' || mode === 'passive';
    const { options, view, calls, prompts } = harness(mode === 'retained' ? { ...tap, after: '3' } : tap,
      mode === 'retained' ? report : tap, ...(replan ? [{ action: 'handoff', reason: 'replanned' }] : []));
    const next = structuredClone(view);
    next.snapshotId = 'preview';
    if (mode !== 'retained') next.windows[0]!.id++;
    next.windows[0]!.nodes[1]!.text = '3';
    Object.assign(next.windows[0]!.nodes[1]!, { role: 'textview', clickable: mode === 'actionable' });
    const request = options.request;
    let reads = 0;
    options.request = async (name, args, signal) => {
      const reply = await request(name, args, signal);
      if (name === 'device_observe' && ++reads > 1) {
        const checked = structuredClone(mode === 'unchanged' || replan || mode === 'actionable' ? next : view);
        if (mode === 'passive' || mode === 'actionable') checked.windows[0]!.nodes[1]!.text = '4';
        if (mode === 'slide') checked.windows[0]!.nodes[0]!.bounds[0] += 10;
        return { structuredContent: { device: { id: 'd' }, result: { ...checked, snapshotId: 'checked' } } };
      }
      if (name !== 'device_act' || calls.length !== 1) return reply;
      const steps = [{ action: 'tap', ok: true }];
      if (mode === 'retained') steps.push({ action: 'wait_for', ok: true });
      return { structuredContent: { device: { id: 'd' }, result: { package: view.package,
        snapshotId: 'preview', observation: next, steps } } };
    };
    const result = await runAndroidAutonomy(options);
    expect(JSON.parse(prompts[1]!).screen.nodes[1].text).toBe('3');
    if (mode === 'passive') expect(JSON.parse(prompts[2]!).screen.nodes[1].text).toBe('4');
    expect(reads).toBe(2);
    if (mode === 'unchanged') expect(calls[1]).toMatchObject({ snapshotId: 'checked' });
    else {
      expect(result).toMatchObject({ outcome: 'handoff', reason: replan ? 'replanned' : 'SCREEN_CHANGED' });
      expect(calls).toHaveLength(1);
    }
  }
});

it('only recovers an interrupted label wait from a fresh independent read, never a second tap', async () => {
  for (const mode of ['seen', 'gone', 'duplicate', 'missing-receipt', 'stopped', 'timeout']) {
    const { options, view, calls } = harness({ ...tap, after: 'More', finish: true }, report);
    options.goal = 'Wait for More';
    options.appearanceOnly = 'More';
    const request = options.request;
    let reads = 0;
    options.request = async (name, args, signal) => {
      const res = await request(name, args, signal);
      if (name === 'device_observe' && ++reads > 1) {
        const next = structuredClone(view);
        next.snapshotId = 'confirm';
        if (mode !== 'gone') next.windows[0]!.nodes[0]!.text = 'More';
        if (mode === 'duplicate') next.windows[0]!.nodes[1]!.text = 'More';
        return { structuredContent: { device: { id: 'd' }, result: next } };
      }
      if (name !== 'device_act') return res;
      const code = mode === 'stopped' ? 'DEVICE_STOPPED' : mode === 'timeout' ? 'TARGET_TIMEOUT' : 'SCREEN_CHANGED';
      const steps = [{ action: 'tap', ok: mode !== 'missing-receipt' }, { action: 'wait_for', ok: false, code }];
      return { isError: true, content: [{ text: code + ': stopped' }], structuredContent: { device: { id: 'd' },
        result: { package: view.package, stoppedAt: 1, steps } } };
    };
    const result = await runAndroidAutonomy(options);
    expect(result.outcome).toBe(mode === 'seen' ? 'labelObserved' : 'handoff');
    expect(reads).toBe(['seen', 'gone', 'duplicate'].includes(mode) ? 2 : 1);
    expect(calls).toHaveLength(1);
  }
});

it('does not carry permission to finish on a label into a replacement goal', async () => {
  const finish = { ...tap, after: 'More', finish: true };
  const { options, calls } = harness(finish, finish);
  options.appearanceOnly = 'More';
  options.goal = 'Check for More';
  options.review = async () => ({ goal: 'Open More and read the second choice' });
  expect(await runAndroidAutonomy(options)).toMatchObject({ outcome: 'handoff', reason: 'UNSUPPORTED_FINISH' });
  expect(calls).toHaveLength(0);
});

it('continues only from a fresh snapshot when a confirmed tap loses its wait during navigation', async () => {
  const { options, view, calls } = harness({ ...tap, after: 'More' }, { action: 'tap', ref: '@e3' });
  const request = options.request;
  let reads = 0;
  options.request = async (name, args, signal) => {
    const res = await request(name, args, signal);
    if (name === 'device_act' && calls.length === 1) return {
      isError: true, content: [{ text: 'SCREEN_CHANGED: interrupted' }],
      structuredContent: { device: { id: 'd' }, result: { package: view.package, stoppedAt: 1, steps: [
        { action: 'tap', ok: true }, { action: 'wait_for', ok: false, code: 'SCREEN_CHANGED' },
      ] } },
    };
    if (name !== 'device_observe' || ++reads === 1) return res;
    const fresh = structuredClone(view);
    fresh.snapshotId = 'observed';
    fresh.windows[0]!.id++;
    Object.assign(fresh.windows[0]!.nodes[0]!, { ref: '@e3', text: 'More' });
    return { structuredContent: { device: { id: 'd' }, result: fresh } };
  };
  await runAndroidAutonomy(options);
  expect(reads).toBe(2);
  expect(calls).toHaveLength(2);
  expect(calls[1]).toMatchObject({ snapshotId: 'observed', steps: [{ action: 'tap', ref: '@e3' }] });
});

it('checks both labels of an unnumbered row before tapping and after a same-window transition', async () => {
  for (const mode of ['ok', 'duplicate', 'clipped', 'missing', 'moved', 'slide', 'wrong', 'retained', 'rollback']) {
    const { options, view, calls, prompts } = harness({ ...tap, item: '@e2' },
      ...(mode === 'slide' ? [{ ...tap, item: '@e2' }] : []),
      { action: 'report', answer: 'First', evidence: ['@e8'] });
    const row = (ref: string) => ({ ...view.windows[0]!.nodes[0]!, text: '', role: 'view', ref });
    const field = (ref: string, text: string, parent?: string) =>
      ({ ...view.windows[0]!.nodes[1]!, ref, text, role: 'textview', in: parent });
    const other = field('@e5', mode === 'duplicate' ? 'Lake' : 'Hill', '@e4');
    view.windows[0]!.nodes = [row('@e1'), field('@e2', 'Lake', '@e1'), field('@e3', 'First', '@e1'),
      row('@e4'), other, field('@e6', 'Second', '@e4')];
    if (mode === 'clipped') Object.assign(view.windows[0]!.nodes[2]!, { textTruncated: true });
    if (mode === 'missing') view.windows[0]!.nodes.pop();
    const source = structuredClone(view);
    source.snapshotId = 'checked';
    if (mode === 'moved') source.windows[0]!.nodes[2]!.text = 'Updated';
    if (mode === 'slide') source.windows[0]!.nodes[0]!.bounds[1] += 8;
    const detail = structuredClone(source);
    detail.snapshotId = 'opened';
    // The new toolbar reuses the row reference and the body precedes its heading.
    detail.windows[0]!.nodes = [row('@e1'), field('@e8', mode === 'wrong' ? 'Changed' : 'First'), field('@e7', 'Lake')];
    if (mode === 'retained') detail.windows[0]!.nodes.push(...view.windows[0]!.nodes.slice(3));
    const request = options.request;
    let reads = 0;
    options.request = async (name, args, signal) => {
      const reply = await request(name, args, signal);
      const device = { id: 'd' };
      if (name === 'device_act') return { structuredContent: { device, result: {
        package: view.package, snapshotId: detail.snapshotId, observation: detail, steps: [{ action: 'tap', ok: true }],
      } } };
      if (name !== 'device_observe' || ++reads === 1) return reply;
      if (mode === 'slide' && reads === 3) {
        return { structuredContent: { device, result: { ...source, snapshotId: 'settled' } } };
      }
      const result = reads === 2 ? source : { ...(mode === 'rollback' ? view : detail), snapshotId: 'final' };
      return { structuredContent: { device, result } };
    };
    const result = await runAndroidAutonomy(options);
    expect(result.outcome, mode).toBe(mode === 'ok' || mode === 'slide' ? 'reported' : 'handoff');
    expect(calls, mode).toHaveLength(['ok', 'slide', 'wrong', 'retained', 'rollback'].includes(mode) ? 1 : 0);
    if (mode === 'slide') {
      expect(JSON.parse(prompts[1]!).screen.nodes[0].bounds[1]).toBe(8);
      expect(calls[0]).toMatchObject({ snapshotId: 'settled' });
    }
  }
});

it('keeps an independently read public field separate from item identity and subsequent actions', async () => {
  for (const mode of ['quote', 'plain', 'off', 'duplicate', 'drift', 'reused', 'cancel', 'protected', 'clipped', 'verify']) {
    const { options, owner, view, calls, prompts } = harness(mode === 'plain' ? tap : { ...tap, item: '@e2' }, tap);
    options.goal = 'Read Related on the Lake page';
    if (mode !== 'off') options.quoteOnHandoff = {
      package: view.package, title: 'Lake', anchor: 'Related', position: 'start',
    };
    if (mode === 'verify') options.verify = async () => { throw Error('Unconfirmed detail'); };
    const row = (ref: string) => ({ ...view.windows[0]!.nodes[0]!, text: '', role: 'view', ref });
    const field = (ref: string, text: string, parent?: string) =>
      ({ ...view.windows[0]!.nodes[1]!, ref, text, role: 'textview', in: parent });
    view.windows[0]!.nodes = [row('@e1'), field('@e2', 'Lake', '@e1'), field('@e3', 'Water', '@e1'),
      row('@e4'), field('@e5', 'Hill', '@e4'), field('@e6', 'Land', '@e4')];
    const body = { ...field('@e8', 'Water and rock. Related: S'), textTruncated: true };
    const part = { ...field('@e9', 'Related: Stone'), textTruncated: mode === 'clipped' };
    const nodes = [field('@e7', 'Lake'), body, part];
    if (mode === 'duplicate') nodes.push(field('@e10', 'Related: Air'));
    const page = { ...view, snapshotId: 'detail', windows: [{ ...view.windows[0]!, nodes }] };
    const request = options.request;
    let reads = 0;
    options.request = async (name, args, signal) => {
      const base = await request(name, args, signal);
      const device = { id: 'd' };
      if (name === 'device_act') return { structuredContent: { device, result: {
        package: view.package, snapshotId: page.snapshotId, observation: page, steps: [{ action: 'tap', ok: true }],
      } } };
      if (name !== 'device_observe' || ++reads === 1) return base;
      if (reads === 2) return { structuredContent: { device, result: { ...view, snapshotId: 'checked' } } };
      const fresh = structuredClone(page);
      if (mode !== 'reused') fresh.snapshotId = 'later';
      if (mode === 'drift') fresh.windows[0]!.nodes[1]!.text += 'tone';
      if (mode === 'cancel') owner.abort();
      return { structuredContent: { device, result: { ...fresh, secure: mode === 'protected' } } };
    };
    const task = createAndroidTask(options);
    const result = await task.run(options.cwd, owner.signal);
    expect(result.outcome).toBe('handoff');
    expect('visibleText' in result ? result.visibleText : undefined).toEqual(
      mode === 'quote' || mode === 'plain' ? { title: 'Lake', text: 'Related: Stone' } : undefined);
    expect(task.canResume).toBe(false);
    expect(calls).toHaveLength(1);
    expect(prompts).toHaveLength(1);
  }
});

it.each(['full', 'delta'])('checks an appended page before using controls from a %s receipt', async mode => {
  const { options, view, calls, prompts } = harness(tap, { action: 'handoff', reason: 'done' });
  const request = options.request;
  let reads = 0;
  options.request = async (name, args, signal) => {
    const reply = await request(name, args, signal);
    const current = structuredClone(view);
    current.snapshotId = 'stable';
    current.windows[0]!.nodes[0]!.ref = '@e4';
    if (name === 'device_observe' && ++reads > 1) {
      return { structuredContent: { device: { id: 'd' }, result: current } };
    }
    if (name === 'device_act' && calls.length === 2) {
      expect(args).toMatchObject({ steps: [{ action: 'wait_stable' }], observe: true });
      const observation = mode === 'full' ? current : {
        package: view.package, snapshotId: 'delta', base: 'both', diff: { added: [], changed: [], removed: ['@e3'] },
      };
      return { structuredContent: { device: { id: 'd' }, result: { steps: [{ ok: true }], observation } } };
    }
    if (name !== 'device_act') return reply;
    const both = structuredClone(view);
    both.snapshotId = 'both';
    if (mode === 'full') both.windows[0]!.nodes[0]!.bounds[1] += 5;
    both.windows[0]!.nodes.push({ ...view.windows[0]!.nodes[0]!, ref: '@e3' });
    return { structuredContent: { device: { id: 'd' }, result: {
      package: view.package, snapshotId: 'both', steps: [{ action: 'tap', ok: true }], observation: both,
    } } };
  };
  await runAndroidAutonomy(options);
  expect(reads).toBe(mode === 'delta' ? 2 : 1);
  expect(calls).toHaveLength(2);
  expect(JSON.parse(prompts[1]!).screen.nodes.map((n: { ref: string }) => n.ref)).toEqual(['@e4', '@e2']);
});
