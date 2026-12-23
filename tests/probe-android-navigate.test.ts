import { expect, it, vi } from 'vitest';
import { findAndroidValue } from '../scripts/probe-android-navigate.js';
import { openVisionModel } from '../scripts/probe-android-model.js';
import { calculator, settings, type ObservedPage, type ProbeDevice } from '../scripts/probe-android-device.js';
import { matchPreference, optionsFor } from '../scripts/probe-android-preferences.js';

vi.mock('../scripts/probe-android-model.js', () => ({ openVisionModel: vi.fn() }));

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
