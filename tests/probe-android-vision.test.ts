import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { expect, it, vi } from 'vitest';
import { openVisionModel } from '../scripts/probe-android-model.js';
import { runVisionProbe } from '../scripts/probe-android-vision.js';

vi.mock('../scripts/probe-android-model.js', () => ({ openVisionModel: vi.fn() }));

it.each(['expected', 'unchanged', 'overlay', 'target', 'activity', 'stale', 'wrong-device', 'forecast', 'forecast-stale', 'forecast-target', 'forecast-overlay'])(
  'submits the next tap on its own checked frame only after a local effect (%s)', async scenario => {
    const cwd = await mkdtemp(join(tmpdir(), 'test-vision-'));
    const live = scenario.startsWith('forecast');
    const third = { x: 45, y: 60 };
    const point = { x: 25, y: 60 };
    const next = { x: 65, y: 60 };
    const decide = vi.fn()
      .mockResolvedValueOnce(JSON.stringify({
        action: 'tap', point, to: null, label: 'first', plan: {
          area: { left: 10, top: 40, right: 80, bottom: 80 }, taps: [{ point: next, label: 'second' }],
        },
      }));
    if (scenario === 'forecast-overlay') {
      decide.mockImplementationOnce((_path: string, _prompt: string, stop: AbortSignal) =>
        new Promise((_, reject) => stop.addEventListener('abort', () => reject(stop.reason))));
    } else if (live) decide.mockResolvedValueOnce(JSON.stringify({
      action: 'tap', point: third, to: null, label: 'third', plan: null,
    }));
    decide.mockResolvedValue(JSON.stringify({ action: 'stop', point: null, to: null, label: 'stop', plan: null }));
    vi.mocked(openVisionModel).mockResolvedValue({ decide, close: vi.fn() });
    const actions: unknown[] = [];
    let round = 0;
    try {
      const blank = sharp({ create: { width: 90, height: 160, channels: 3, background: 'black' } });
      await blank.clone().png().toFile(join(cwd, 'before.png'));
      const changes = scenario === 'unchanged' ? [] : [point];
      if (scenario === 'overlay') changes.push({ x: 15, y: 20 });
      if (scenario === 'target') changes.push(next);
      const draw = (name: string) => blank.clone().composite(changes.map(({ x, y }) => ({
        input: { create: { width: 5, height: 5, channels: 3, background: 'white' } }, left: x - 2, top: y - 2,
      }))).png().toFile(join(cwd, name));
      await draw('after.png');
      if (live) {
        changes.push(next);
        if (scenario === 'forecast-overlay') changes.push({ x: 15, y: 20 });
        if (scenario === 'forecast-target') changes.push(third);
        await draw('third.png');
      }
      const outcome = runVisionProbe({
        cwd, model: 'test', packageName: 'demo', deviceId: 'phone', sessionId: 'test', goal: 'test', steps: live ? 4 : 3, live,
        signal: new AbortController().signal, plan: true,
        devices: { async invokePlugin({ deviceId = 'phone', op, args }) {
          if (op === 'capture_frame') {
            const frameId = String(++round);
            const path = join(cwd, round === 1 ? 'before.png' : live && round >= 3 ? 'third.png' : 'after.png');
            const activityName = scenario === 'activity' && round > 1 ? 'B' : 'A';
            return { deviceId, ok: true, result: { frameId, fileId: frameId, packageName: 'demo', activityName },
              files: [{ fileId: frameId, mimeType: 'image/png', path, name: 'image' }] };
          }
          if (op === 'watch_frame') return new Promise(() => {});
          expect(op).toBe('act_if_unchanged');
          expect(args?.gestures).toHaveLength(1);
          actions.push(args?.frameId);
          if (live && round === 2) expect(decide).toHaveBeenCalledTimes(2);
          if (scenario === 'stale' || (scenario === 'forecast-stale' && round === 2)) return { deviceId, ok: false, code: 'FRAME_CHANGED' };
          if (scenario === 'wrong-device') return { deviceId: 'other', ok: true, result: { executed: 1 } };
          return { deviceId, ok: true, result: { executed: 1 } };
        } },
      });
      if (scenario === 'wrong-device') await expect(outcome).rejects.toThrow('DEVICE_RESULT_UNKNOWN');
      else await expect(outcome).resolves.toBe('stop');
      if (live) {
        expect(actions).toEqual(scenario === 'forecast' ? ['1', '2', '3'] : ['1', '2']);
        expect(decide).toHaveBeenCalledTimes(3);
        if (scenario === 'forecast-overlay') expect(decide.mock.calls[1]![2].reason.name).toBe('AbortError');
        return;
      }
      expect(actions).toEqual(scenario === 'expected' ? ['1', '2'] : ['1']);
      expect(decide).toHaveBeenCalledTimes(scenario === 'wrong-device' ? 1 : 2);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  },
);
