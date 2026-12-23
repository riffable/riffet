import type { PluginDeviceCallFile, PluginDeviceCallResult, PluginDevicesHost } from '../index.js';

type Point = [number, number];
type FrameGesture = { label?: string } & (
  | { type: 'tap'; point: Point; holdMs?: number }
  | { type: 'drag'; from: Point; to: Point; durationMs?: number; arcHeight?: number }
);

/**
 * One visual decision on the selected phone. Give the signal to the independent decision
 * request, never the parent conversation. A provider that ignores cancellation still cannot
 * submit a late gesture. The phone consumes the frame and checks it again under its lease.
 */
export async function actOnScreenFrame(
  devices: Pick<PluginDevicesHost, 'invokePlugin'>,
  options: {
    sessionId: string;
    deviceId: string;
    packageName: string;
    /** Region to watch on the phone's 0–999 grid. Defaults to the entire display. */
    roi?: [number, number, number, number];
    signal?: AbortSignal;
    decide(image: PluginDeviceCallFile, signal: AbortSignal, activityName?: string): Promise<FrameGesture | null>;
  },
): Promise<PluginDeviceCallResult> {
  const { sessionId, deviceId, packageName, signal } = options;
  const fail = (code: string): PluginDeviceCallResult => ({ ok: false, deviceId, code });
  const coordinate = (value: number) => Number.isInteger(value) && value >= 0 && value <= 999;
  const roi = options.roi && [...options.roi] as [number, number, number, number];
  const point = (p: Point) => Array.isArray(p) && p.length === 2 && p.every(coordinate) &&
    (!roi || (p[0] >= roi[0] && p[0] <= roi[2] && p[1] >= roi[1] && p[1] <= roi[3]));
  if (!sessionId || !deviceId || !packageName || (roi && (roi.length !== 4 || !roi.every(coordinate) ||
      roi[0] >= roi[2] || roi[1] >= roi[3]))) return fail('INVALID_ARGUMENT');
  const invoke = (op: string, args: Record<string, unknown>, stop = signal) =>
    devices.invokePlugin({ sessionId, deviceId, pluginId: 'riffet.mobile.screen-agent', op, args, signal: stop });

  signal?.throwIfAborted();
  const capture = await invoke('capture_frame', {});
  if (!capture.ok) return capture;
  if (capture.deviceId !== deviceId || capture.result?.packageName !== packageName) return fail('FRAME_CHANGED');
  const { frameId, fileId, activityName } = capture.result;
  if (typeof fileId !== 'string' || !fileId) return fail('FRAME_EXPIRED');
  const image = capture.files?.find(f => f.fileId === fileId && f.mimeType.startsWith('image/'));
  if (!image || typeof frameId !== 'string' || !frameId) return fail('FRAME_EXPIRED');
  const frame = { frameId, ...(roi && { roi }) };
  const round = new AbortController();
  const stop = signal ? AbortSignal.any([round.signal, signal]) : round.signal;
  let gesture: FrameGesture | null;
  try {
    stop.throwIfAborted();
    const watch = invoke('watch_frame', frame, stop).then(watched => ({ watched }));
    const choice = options.decide(image, stop, typeof activityName === 'string' ? activityName : undefined)
      .then(action => ({ action }));
    const first = await Promise.race([watch, choice]);
    stop.throwIfAborted();
    if ('watched' in first) {
      if (!first.watched.ok) return first.watched;
      return fail(first.watched.result?.changed === true ? 'FRAME_CHANGED' : 'FRAME_EXPIRED');
    }
    gesture = first.action;
  } finally {
    round.abort();
  }
  if (!gesture) return fail('NO_ACTION');
  const duration = (ms: number | undefined, min: number, max: number) =>
    ms === undefined || (Number.isInteger(ms) && ms >= min && ms <= max);
  if (!(gesture.type === 'tap' && point(gesture.point) && duration(gesture.holdMs, 1, 5000)) &&
      !(gesture.type === 'drag' && point(gesture.from) && point(gesture.to) &&
        duration(gesture.durationMs, 50, 3000) && Number.isSafeInteger(gesture.arcHeight ?? 0))) return fail('INVALID_ARGUMENT');
  signal?.throwIfAborted();
  const receipt = await invoke('act_if_unchanged', { ...frame, gestures: [gesture] });
  if (receipt.deviceId !== deviceId || (receipt.ok && receipt.result?.executed !== 1)) return fail('DEVICE_RESULT_UNKNOWN');
  return receipt;
}
