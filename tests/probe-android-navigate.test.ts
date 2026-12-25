import { expect, it, vi } from 'vitest';
import { findAndroidValue } from '../scripts/probe-android-navigate.js';
import { openVisionModel } from '../scripts/probe-android-model.js';
import { calculator, settings, type ObservedPage, type ProbeDevice } from '../scripts/probe-android-device.js';
import { matchPreference, optionsFor } from '../scripts/probe-android-preferences.js';

vi.mock('../scripts/probe-android-model.js', () => ({ openVisionModel: vi.fn() }));

it('closes the prepared session without sending a late question to the model or phone', async () => {
  const controller = new AbortController();
  const decide = vi.fn(), close = vi.fn(), request = vi.fn();
  vi.mocked(openVisionModel).mockResolvedValue({ close, decide });
  const result = findAndroidValue({
    deviceId: 'a', signal: controller.signal, model: 'test', cwd: '.', request,
    goal: async () => {
      controller.abort();
      return 'Timeout?';
    },
  });
  await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  expect(decide).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});

it.each(['same', 'changed', 'foreign', 'unknown', 'replayed', 'partial', 'clipped'])('only observes an explicitly selected unfamiliar app (%s)', async scenario => {
  const decide = vi.fn(async (_path: string | null, prompt: string) => {
    expect(JSON.parse(prompt)).toEqual({ goal: '布局?' });
    return JSON.stringify({ intent: 'lookup', subject: '布局', label: scenario === 'unknown' ? null : 'Layout' });
  });
  vi.mocked(openVisionModel).mockResolvedValue({ close: vi.fn(), decide });
  let reads = 0;
  const request: ProbeDevice['request'] = async name => {
    expect(name).toBe('device_observe');
    const pkg = scenario === 'foreign' ? 'other' : 'unfamiliar';
    reads++;
    const snapshotId = scenario === 'replayed' ? '1' : String(reads);
    const bounds: [number, number, number, number] = [0, 0, 100, 100];
    const nodes = [
      { bounds, ref: '@e1', clickable: true },
      { bounds, ref: '@e2', in: '@e1', resourceId: 'title', text: 'Layout' },
      { bounds, ref: '@e3', in: '@e1', resourceId: 'assignment', text: scenario === 'changed' && reads > 1 ? '4x5' : '5x6',
        textTruncated: scenario === 'clipped' && reads > 1 },
      { bounds, ref: '@e4', clickable: true, desc: 'More options' },
      { bounds, ref: '@e5', scrollable: true },
    ];
    return { structuredContent: { device: { id: 'a' }, result: { package: pkg, snapshotId,
      windows: [{ id: 2, title: 'private', active: true, type: 'app', package: pkg, nodes, truncated: scenario === 'partial' && reads > 1 }],
    } } };
  };
  const result = await findAndroidValue({ deviceId: 'a', signal: new AbortController().signal,
    inspectPackage: 'unfamiliar', model: 'test', cwd: '.', goal: '布局?', request });
  expect(reads).toBe(scenario === 'foreign' || scenario === 'unknown' ? 1 : 2);
  expect(decide).toHaveBeenCalledTimes(scenario === 'foreign' ? 0 : 1);
  expect(result.timing).not.toHaveProperty('firstActionMs');
  if (scenario === 'same') expect(result).toMatchObject({ outcome: 'observed', evidence: { source: 'assignment', value: '5x6' } });
  else expect(result).toMatchObject({ outcome: 'handoff', reason: scenario === 'foreign' ? 'SCREEN_CHANGED' : scenario === 'unknown' ? 'NO_SELECTION' : 'SOURCE_CHANGED' });
});

it('reads switch state without tapping, and never guesses between conflicting field predictions', () => {
  const bounds: [number, number, number, number] = [0, 0, 500, 100];
  const page: ObservedPage = {
    id: 1, title: 'Unseen', snapshotId: 's',
    nodes: [
      { bounds, ref: 'menu', clickable: true, resourceId: 'menuButton' },
      ...['Vibration', 'Sound'].flatMap(label => [
        { bounds, ref: label, clickable: true },
        { bounds, ref: label + 'Title', in: label, resourceId: 'title', text: label },
        { bounds, ref: label + 'Info', in: label, resourceId: 'summary', text: 'Description' },
        { bounds, ref: label + 'Switch', in: label, role: 'switch', checked: false, clickable: true },
      ]),
    ],
  };
  const options = optionsFor(calculator, page);
  expect(options.filter(o => o.kind === 'open')).toEqual([
    { kind: 'open', label: 'More options', step: { action: 'tap', ref: 'menu' } },
  ]);
  expect(optionsFor(settings, page).some(o => o.kind === 'open')).toBe(false);
  expect(matchPreference(options, ['vibration'], null)).toMatchObject({ kind: 'read', source: 'checked', value: 'off' });
  expect(matchPreference(options, ['Vibration', 'Sound'], null)).toBeUndefined();
});

it.each(['launch', 'resume', 'delta', 'withheld', 'bad-base', 'blocked', 'reject', 'inferred', 'injected', 'changed', 'wrong-app', 'stale', 'cancel', 'loop'])(
  'keeps navigation scoped to one phone, fresh refs and read-only choices (%s)', async scenario => {
    const owner = new AbortController();
    const close = vi.fn();
    const decide = vi.fn(async (_path: string | null, prompt: string) => {
      const { list } = JSON.parse(prompt);
      expect(prompt).not.toMatch(/@e|30 seconds|private|com.android/);
      const hints = { labels: ['Auto screen off'], section: 'Display & brightness' };
      if (scenario === 'reject') return JSON.stringify({ ...hints, intent: 'change', subject: 'Timeout', choice: 1 });
      if (scenario === 'inferred') return JSON.stringify({ ...hints, intent: 'lookup', subject: 'Brightness', choice: 1 });
      if (scenario === 'injected') return '{"choice":1,"action":"tap"}';
      if (scenario === 'cancel' && list[0]?.action !== 'launch') owner.abort();
      const target = list.find((o: { label: string }) =>
        ['System Settings', 'Display & brightness', 'Auto screen off'].includes(o.label));
      return JSON.stringify({ ...hints, section: scenario === 'cancel' ? null : hints.section,
        intent: 'lookup', subject: 'Timeout', choice: target?.choice ?? 0 });
    });
    vi.mocked(openVisionModel).mockResolvedValue({ close, decide });
    let app = scenario === 'launch' ? 'launcher' : settings;
    let reads = 0, taps = 0, launches = 0;
    const request: ProbeDevice['request'] = async (name, args) => {
      const device = { id: 'a' };
      expect(args).toMatchObject({ device: 'a' });
      if (name === 'device_launch_app') {
        launches++;
        app = settings;
        return { structuredContent: { device, result: { package: app, foreground: true } } };
      }
      const act = name === 'device_act';
      if (act) {
        expect(args).toEqual({ device: 'a', snapshotId: String(reads), observe: true, steps: [{ action: 'tap', ref: '@e1' }] });
        taps++;
        if (scenario === 'stale') return { isError: true, structuredContent: { device, result: {
          stoppedAt: 0, steps: [{ ok: false, code: 'SNAPSHOT_EXPIRED' }],
        } } };
      } else expect(name).toBe('device_observe');
      if (taps && scenario === 'wrong-app') app = 'other';
      const inner = taps > 0 && scenario !== 'loop';
      const node = { bounds: [0, 0, 500, 100] as [number, number, number, number] };
      const nodes = [
        { ...node, ref: '@e1', clickable: true },
        { ...node, ref: '@e2', in: '@e1', resourceId: 'title', text: inner ? 'Auto screen off' : 'Display & brightness' },
        { ...node, ref: '@e3', secret: true, text: 'private', in: scenario === 'blocked' ? '@e1' : undefined },
        ...(inner ? [{ ...node, ref: '@e4', in: '@e1', resourceId: 'summary',
          text: scenario === 'changed' && !act ? '60 seconds' : '30 seconds' }] : []),
      ];
      const snapshotId = act ? 'after' : String(++reads);
      const screen = { package: app, snapshotId,
        windows: [{ id: 1, active: true, type: 'app', title: 'Unseen page title', package: app, nodes }],
      };
      if (!act) return { structuredContent: { device, result: screen } };
      const delta = { package: app, snapshotId, base: scenario === 'bad-base' ? 'foreign' : String(reads), diff: {} };
      const observation = scenario === 'withheld' ? undefined :
        scenario === 'delta' || scenario === 'bad-base' ? delta : screen;
      return { structuredContent: { device, result: { package: app, snapshotId, observation, steps: [{ ok: true }] } } };
    };
    const result = findAndroidValue({ deviceId: 'a', signal: owner.signal, goal: 'Timeout?', request, model: 'test', cwd: '.' });
    if (scenario === 'cancel') await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    else if (['launch', 'resume', 'delta'].includes(scenario)) {
      await expect(result).resolves.toMatchObject({ outcome: 'observed', modelCalls: 1, evidence: { value: '30 seconds' } });
    } else {
      await expect(result).resolves.toMatchObject({ outcome: 'handoff' });
    }
    if (scenario === 'resume') expect(reads).toBe(2); // entry and independent verification
    if (scenario === 'delta') expect(reads).toBe(3);
    if (scenario === 'withheld' || scenario === 'bad-base') expect(reads).toBe(1);
    expect(launches).toBe(scenario === 'launch' ? 1 : 0);
    expect(taps).toBe(['cancel', 'blocked', 'reject', 'inferred', 'injected'].includes(scenario) ? 0 : 1);
    expect(close).toHaveBeenCalledOnce();
  },
);

it.each(['recover', 'incomplete', 'mixed', 'withheld', 'takeover', 'stopped'])(
  'validates the entire journey and only replans an explicitly rejected step (%s)', async scenario => {
    const close = vi.fn();
    const first = { intent: 'lookup', subject: 'Timeout', choice: 1, section: 'Display & brightness', labels: ['Auto screen off'] };
    const second = { intent: scenario === 'mixed' ? 'change' : 'lookup', subject: 'Rotation', choice: 1, labels: ['Auto rotate'] };
    const decide = vi.fn(async (_path: string | null, prompt: string) => {
      const query = JSON.parse(prompt);
      expect(prompt).not.toMatch(/@e|30 seconds|com.android/);
      if (query.stage === 'plan') return JSON.stringify({ tasks: scenario === 'incomplete' ? [first] : [first, second] });
      if (snapshots.length) expect(query.trace.at(-1)).toMatchObject({ action: 'rejected', label: 'down' });
      return JSON.stringify({ ...first, choice: query.list.find((o: { label: string }) => o.label === 'down').choice });
    });
    vi.mocked(openVisionModel).mockResolvedValue({ decide, close });
    let reads = 0;
    const snapshots: string[] = [];
    const request: ProbeDevice['request'] = async (name, args) => {
      const device = { id: 'a' };
      const act = name === 'device_act';
      if (act) {
        expect(args).toMatchObject({ snapshotId: String(reads), steps: [{ action: 'scroll', ref: '@e' + reads }] });
        snapshots.push(String(reads));
        if (snapshots.length === 1) return { isError: true, structuredContent: { device, result: {
          package: settings, snapshotId: 'rejected', stoppedAt: 0,
          steps: [{ ok: false, code: scenario === 'stopped' ? 'DEVICE_STOPPED' : 'SCREEN_CHANGED' }],
          observation: scenario === 'withheld' ? undefined : { package: settings, snapshotId: 'rejected' },
        } } };
      } else {
        expect(name).toBe('device_observe');
        reads++;
      }
      const pkg = scenario === 'takeover' && reads === 4 ? 'launcher' : settings;
      const bounds: [number, number, number, number] = [0, 0, 100, 100];
      const snapshotId = act ? 'success' : String(reads);
      const nodes = [
        { bounds, ref: '@e' + reads, scrollable: true },
        { bounds, ref: 'toggle', clickable: true },
        { bounds, ref: 'state', in: 'toggle', text: 'Auto rotate', checked: false },
        ...(snapshots.length === 2 ? [
          { bounds, ref: 'row', clickable: true },
          { bounds, ref: 'label', in: 'row', text: 'Auto screen off', resourceId: 'title' },
          { bounds, ref: 'value', in: 'row', text: '30 seconds', resourceId: 'summary' },
        ] : []),
      ];
      const screen = { package: pkg, snapshotId, windows: [{ id: 1, active: true, type: 'app', package: pkg, nodes }] };
      return { structuredContent: { device, result: act
        ? { package: pkg, snapshotId, steps: [{ ok: true }], observation: screen } : screen } };
    };
    const result = await findAndroidValue({ deviceId: 'a', signal: new AbortController().signal,
      model: 'test', cwd: '.', goal: 'Timeout、Rotation', journey: true, request });
    expect(close).toHaveBeenCalledOnce();
    if (scenario === 'recover' || scenario === 'takeover') {
      expect(snapshots).toEqual(['1', '2']);
      expect(result).toMatchObject(scenario === 'recover'
        ? { outcome: 'completed', answers: [{ evidence: { value: '30 seconds' } }, { evidence: { value: 'off' } }] }
        : { outcome: 'handoff', reason: 'SCREEN_CHANGED', questionIndex: 1, answers: [{ subject: 'Timeout' }] });
    } else {
      const attempted = scenario === 'withheld' || scenario === 'stopped';
      expect(reads).toBe(attempted ? 1 : 0);
      expect(snapshots).toEqual(attempted ? ['1'] : []);
      expect(result).toMatchObject({ outcome: 'handoff', answers: [] });
    }
  },
);
