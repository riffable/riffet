import { expect, it, vi } from 'vitest';
import { findAndroidValue } from '../scripts/probe-android-navigate.js';
import { openVisionModel } from '../scripts/probe-android-model.js';
import { settings, type ProbeDevice } from '../scripts/probe-android-device.js';

vi.mock('../scripts/probe-android-model.js', () => ({ openVisionModel: vi.fn() }));

it.each(['launch', 'resume', 'reject', 'inferred', 'injected', 'changed', 'wrong-app', 'stale', 'cancel', 'loop'])(
  'keeps navigation scoped to one phone, fresh refs and read-only choices (%s)', async scenario => {
    const owner = new AbortController();
    const close = vi.fn();
    const decide = vi.fn(async (_path: string | null, prompt: string) => {
      const { list } = JSON.parse(prompt);
      expect(prompt).not.toMatch(/@e|30 seconds|private|com.android/);
      if (scenario === 'reject') return '{"intent":"change","subject":"Timeout","choice":1}';
      if (scenario === 'inferred') return '{"intent":"lookup","subject":"Brightness","choice":1}';
      if (scenario === 'injected') return '{"choice":1,"action":"tap"}';
      if (scenario === 'cancel' && list[0]?.action !== 'launch') owner.abort();
      const target = list.find((o: { label: string }) =>
        ['System Settings', 'Display & brightness', 'Auto screen off'].includes(o.label));
      return JSON.stringify({ intent: 'lookup', subject: 'Timeout', choice: target?.choice ?? 0 });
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
      if (name === 'device_act') {
        expect(args).toEqual({ device: 'a', snapshotId: String(reads), observe: true, steps: [{ action: 'tap', ref: '@e1' }] });
        taps++;
        const stale = scenario === 'stale';
        return { isError: stale, structuredContent: { device, result: {
          stoppedAt: stale ? 0 : undefined, steps: stale ? [{ ok: false, code: 'SNAPSHOT_EXPIRED' }] : [{ ok: true }],
        } } };
      }
      expect(name).toBe('device_observe');
      if (taps && scenario === 'wrong-app') app = 'other';
      const inner = taps > 0 && scenario !== 'loop';
      const node = { bounds: [0, 0, 500, 100] as [number, number, number, number] };
      const nodes = [
        { ...node, ref: '@e1', clickable: true },
        { ...node, ref: '@e2', in: '@e1', resourceId: 'title', text: inner ? 'Auto screen off' : 'Display & brightness' },
        { ...node, ref: '@e3', secret: true, text: 'private' },
        ...(inner ? [{ ...node, ref: '@e4', in: '@e1', resourceId: 'summary',
          text: scenario === 'changed' && reads > 1 ? '60 seconds' : '30 seconds' }] : []),
      ];
      return { structuredContent: { device, result: { package: app, snapshotId: String(++reads),
        windows: [{ id: 1, active: true, title: inner ? 'Display & brightness' : 'Settings', type: 'app', package: app, nodes }],
      } } };
    };
    const result = findAndroidValue({ deviceId: 'a', signal: owner.signal, goal: 'Timeout?', request, model: 'test', cwd: '.' });
    if (scenario === 'cancel') await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    else if (scenario === 'launch' || scenario === 'resume') {
      await expect(result).resolves.toMatchObject({ outcome: 'observed', evidence: { value: '30 seconds' } });
    } else {
      await expect(result).resolves.toMatchObject({ outcome: 'handoff' });
    }
    expect(launches).toBe(scenario === 'launch' ? 1 : 0);
    expect(taps).toBe(['cancel', 'reject', 'inferred', 'injected'].includes(scenario) ? 0 : 1);
    expect(close).toHaveBeenCalledOnce();
  },
);
