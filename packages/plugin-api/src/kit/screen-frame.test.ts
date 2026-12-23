import { expect, it } from 'vitest';
import { actOnScreenFrame } from './screen-frame.js';

const target = { deviceId: 'phone', sessionId: 'session', packageName: 'demo' };
const captured = {
  ok: true, deviceId: 'phone', result: { packageName: 'demo', fileId: 'image', frameId: 'frame' },
  files: [{ fileId: 'image', name: 'capture.jpg', path: '/capture.jpg', mimeType: 'image/jpeg' }],
};
const choice = { type: 'tap' as const, point: [10, 20] as [number, number] };

it('drops a proposal outside the region that was actually watched', async () => {
  const calls: string[] = [];
  const result = await actOnScreenFrame({
    async invokePlugin({ op }) {
      calls.push(op);
      if (op === 'capture_frame') return captured;
      return new Promise(() => {});
    },
  }, { ...target, roi: [100, 100, 400, 400], decide: async () => choice });
  expect(result.code).toBe('INVALID_ARGUMENT');
  expect(calls).toEqual(['capture_frame', 'watch_frame']);
});

it('cancels only the stale decision and never submits its late action', async () => {
  const ops: string[] = [];
  const parent = new AbortController();
  let resolve!: (action: typeof choice) => void;
  const decision = new Promise<typeof choice>(done => { resolve = done; });
  let child: AbortSignal | undefined;
  const result = await actOnScreenFrame({
    async invokePlugin({ op }) {
      ops.push(op);
      return op === 'capture_frame' ? captured : { ok: true, deviceId: 'phone', result: { changed: true } };
    },
  }, { ...target, signal: parent.signal, decide: (_, stop) => { child = stop; return decision; } });
  expect(result.code).toBe('FRAME_CHANGED');
  expect(child?.aborted).toBe(true);
  expect(parent.signal.aborted).toBe(false);
  resolve(choice);
  await decision;
  expect(ops).toEqual(['capture_frame', 'watch_frame']);
});

it('pins the same device and one-shot frame, cancelling the watch before a guarded action', async () => {
  let watch: AbortSignal | undefined;
  const calls: string[] = [];
  const result = await actOnScreenFrame({
    async invokePlugin({ op, args, deviceId, signal }) {
      calls.push(op);
      expect(deviceId).toBe('phone');
      if (op === 'capture_frame') return captured;
      expect(args?.frameId).toBe('frame');
      if (op === 'watch_frame') {
        watch = signal;
        return new Promise((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason)));
      }
      expect(watch?.aborted).toBe(true);
      expect(args?.gestures).toEqual([choice]);
      return { ok: false, code: 'FRAME_CHANGED', deviceId: 'phone' };
    },
  }, { ...target, decide: async () => choice });
  expect(result.code).toBe('FRAME_CHANGED');
  expect(calls).toEqual(['capture_frame', 'watch_frame', 'act_if_unchanged']);
});
