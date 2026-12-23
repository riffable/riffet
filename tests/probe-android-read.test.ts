import { expect, it, vi } from 'vitest';
import { openVisionModel } from '../scripts/probe-android-model.js';
import { runVisualRead } from '../scripts/probe-android-read.js';

vi.mock('../scripts/probe-android-model.js', () => ({ openVisionModel: vi.fn() }));

it.each(['read', 'changed', 'wrong-package', 'gesture'])(
  'a screenshot reader never dispatches a gesture or publishes a discarded answer (%s)', async scenario => {
    const close = vi.fn();
    const decide = vi.fn(async () => scenario === 'gesture' ? '{"action":"tap","value":"on"}' : '{"value":"on"}');
    vi.mocked(openVisionModel).mockResolvedValue({ close, decide });
    const ops: string[] = [];
    const read = runVisualRead({
      sessionId: 'test', deviceId: 'phone', packageName: 'test.clock', goal: 'Read the clock setting',
      signal: new AbortController().signal, model: 'test', cwd: '.',
      devices: { async invokePlugin({ op, deviceId = 'phone' }) {
        ops.push(op);
        if (op === 'watch_frame') {
          if (scenario === 'changed') return { ok: true, deviceId, result: { changed: true } };
          return new Promise(() => {});
        }
        return { ok: true, deviceId, result: {
          packageName: scenario === 'wrong-package' ? 'other' : 'test.clock', frameId: '1', fileId: 'p',
        }, files: [{ fileId: 'p', mimeType: 'image/png', name: 'screen', path: 'image' }] };
      } },
    });
    if (scenario === 'read') await expect(read).resolves.toMatchObject({ evidence: { source: 'screenshot', value: 'on' } });
    else await expect(read).rejects.toThrow(scenario === 'gesture' ? undefined : 'FRAME_CHANGED');
    if (scenario === 'wrong-package') expect(decide).not.toHaveBeenCalled();
    expect(ops).toEqual(scenario === 'wrong-package' ? ['capture_frame'] : ['capture_frame', 'watch_frame']);
    expect(close).toHaveBeenCalledOnce();
  },
);
