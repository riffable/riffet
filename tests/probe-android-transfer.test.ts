import { expect, it, vi } from 'vitest';
import { runTransfer } from '../scripts/probe-android-transfer.js';
import { openVisionModel } from '../scripts/probe-android-model.js';

vi.mock('../scripts/probe-android-model.js', () => ({ openVisionModel: vi.fn() }));

it.each(['complete', 'changed', 'occupied', 'wrong-device', 'launch-failed', 'partial', 'mismatch', 'replaced'])(
  'binds the source, fresh keypad and proof to one device (%s)', async scenario => {
    const source = 'com.android.settings';
    const target = 'com.darkempire78.opencalculator';
    const node = (resourceId: string, text: string, top = 0, clickable = false) => ({
      resourceId, text, clickable, bounds: [10, top, 80, top + 10] as [number, number, number, number],
    });
    let pkg = source, reads = 0, acts = 0, launches = 0;
    const close = vi.fn();
    const decide = vi.fn().mockResolvedValue('{"value":"10"}');
    vi.mocked(openVisionModel).mockResolvedValue({ decide, close });
    const run = runTransfer({
      cwd: '.', deviceId: 'a', sessionId: 's', signal: new AbortController().signal,
      model: 'test', mode: scenario === 'changed' ? 'warm' : 'local', multiplier: 3,
      devices: { async invokePlugin({ op }) {
        if (op === 'watch_frame') return new Promise(() => {});
        expect(op).toBe('capture_frame');
        return { ok: true, deviceId: 'a', result: { packageName: source, frameId: '1', fileId: 'p' },
          files: [{ fileId: 'p', mimeType: 'image/jpeg', name: 'test', path: 'unused' }] };
      } },
      async request(name, args) {
        expect(args).toMatchObject({ device: 'a' });
        const device = { id: scenario === 'wrong-device' ? 'b' : 'a' };
        if (name === 'device_launch_app') {
          expect(args).toMatchObject({ package: target });
          launches++;
          pkg = target;
          return { structuredContent: { device, result: { package: pkg, foreground: scenario !== 'launch-failed' } } };
        }
        if (name === 'device_act') {
          acts++;
          const { steps, snapshotId } = args as { steps: object[]; snapshotId: string };
          expect(snapshotId).toBe(String(reads));
          expect(steps).toHaveLength(9);
          expect(steps[3]).toMatchObject({ action: 'wait_for', target: { resourceId: 'input', label: '10' } });
          expect(steps[8]).toMatchObject({ action: 'wait_for', target: { resourceId: 'resultDisplay', label: '30' } });
          return { structuredContent: { device, result: {
            package: pkg, steps: steps.map(() => ({ ok: true })), stoppedAt: scenario === 'partial' ? 3 : undefined,
          } } };
        }
        expect(name).toBe('device_observe');
        reads++;
        const nodes = pkg === source
          ? [node('title', '自动息屏'), node('summary', reads === 1 ? '10 分钟' : '5 分钟', 10)]
          : [node('input', acts ? '10×3' : scenario === 'occupied' ? '5' : ''),
            node('resultDisplay', acts ? scenario === 'mismatch' ? '31' : '30' : ''),
            ...[...'10×3'].map(key => node('key' + key, key, 0, true))];
        return { structuredContent: { device, result: {
          package: pkg, snapshotId: String(reads), windows: [{
            id: scenario === 'replaced' && acts ? 2 : 1, active: true, type: 'app', package: pkg, nodes,
          }],
        } } };
      },
    });
    if (scenario === 'complete') await expect(run).resolves.toMatchObject({ formula: '10×3', result: '30' });
    else await expect(run).rejects.toThrow();
    expect(launches).toBe(['changed', 'wrong-device'].includes(scenario) ? 0 : 1);
    expect(acts).toBe(['complete', 'partial', 'mismatch', 'replaced'].includes(scenario) ? 1 : 0);
    if (scenario === 'changed') expect(close).toHaveBeenCalledOnce();
  },
);
