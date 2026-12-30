import { errorResult } from './tool-catalog.js';
import type { StoredDeviceCall } from './devices.js';
import { SCREEN_PLUGIN } from './screen-frames.js';

/** Only for rejected requests for which no input could have been submitted. */
export function rejectedInput(code: string, message: string) {
  const result = errorResult(code, message);
  const structuredContent = { code, message, result: { receipt: { input: 'not_sent', wait: 'none', outcome: 'unknown' } } };
  return { ...result, structuredContent, content: [...result.content, { type: 'text' as const, text: JSON.stringify(structuredContent.result) }] };
}

type Data = Record<string, unknown>;
const object = (value: unknown): Data => value && typeof value === 'object' && !Array.isArray(value) ? value as Data : {};
const steps = (value: unknown) => Array.isArray(value) ? value.map(object) : [];
const isWait = (step: Data) => typeof step.action === 'string' && ['wait_stable', 'wait_for', 'wait_change'].includes(step.action);
const isInput = (step: Data) => typeof step.action === 'string' &&
  ['tap', 'tap_when', 'long_press', 'type', 'type_when', 'scroll', 'swipe', 'home', 'back'].includes(step.action);

/** Input dispatch and wait completion are independent. Neither proves the user's desired outcome. */
export function controlReceipt(call: StoredDeviceCall, readOnly: boolean): Record<string, unknown> {
  const { capability, args } = call;
  const outcome = call.receipt?.outcome;
  const result = outcome?.ok ? outcome.result : {};
  const code = outcome && !outcome.ok ? outcome.code : undefined;
  const visual = capability === 'plugin.call' && args.pluginId === SCREEN_PLUGIN;
  const controls = capability === 'screen.act' || capability === 'screen.act.conditional';
  const requested = controls ? steps(args.steps) : [];
  const answered = controls ? steps(result.steps) : [];
  const id = visual ? result.frameId : result.snapshotId ?? object(result.observation).snapshotId;

  function dispatch() {
    if (readOnly || capability === 'screen.observe' || (capability === 'app.launch' && args.list === true) ||
        (visual && (args.op === 'capture_frame' || args.op === 'wait_visual')) ||
        (requested.length && requested.every(isWait))) return 'not_sent';
    if (!outcome && !call.deliveredAt && call.error?.code === 'DEVICE_UNREACHABLE') return 'not_sent';
    if (visual) {
      if (result.executed === 1) return 'sent';
      if (result.executed === 0 || (code && ['FRAME_UNKNOWN', 'FRAME_CHANGED', 'FRAME_EXPIRED', 'FRAME_CONSUMED'].includes(code))) return 'not_sent';
    }
    if (controls) {
      if (answered.some(step => step.ok === true && isInput(step))) return 'sent';
      if (code === 'SNAPSHOT_EXPIRED') return 'not_sent';
      const first = answered[0];
      if (first?.ok === false && typeof first.code === 'string' &&
          ['SCREEN_CHANGED', 'GUARD_CHANGED', 'TARGET_TIMEOUT', 'DEVICE_DENIED'].includes(first.code)) return 'not_sent';
    }
    if (outcome?.ok && (capability === 'open_url' || capability === 'app.launch' || capability === 'app.open')) return 'sent';
    // An interrupted call can have submitted input before the stop, transport failure or lost readback.
    return 'unknown';
  }

  function wait() {
    if (visual) {
      const visualArgs = object(args.args);
      const waiting = args.op === 'wait_visual' || visualArgs.changeRoi !== undefined || visualArgs.waitForReturn !== undefined;
      if (!waiting || result.executed === 0) return 'none';
      if (!outcome?.ok || result.observationError) return 'failed';
      if (result.timedOut === true) return 'timeout';
      return (visualArgs.waitForReturn !== undefined ? result.returned : result.changed) === true ? 'matched' : 'failed';
    }
    const conditions = answered.filter(isWait);
    if (conditions.some(step => step.code === 'TARGET_TIMEOUT' || step.stable === false)) return 'timeout';
    if (conditions.some(step => step.ok !== true) || conditions.length < requested.filter(isWait).length) return 'failed';
    return conditions.length ? 'matched' : 'none';
  }

  return {
    ...(typeof id === 'string' && id.trim() && { observationId: id }),
    input: dispatch(), wait: wait(), outcome: 'unknown',
  };
}
