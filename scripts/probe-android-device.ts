/** Device authority for the offline Settings and calculator probes. No model-supplied device calls. */

export const settings = 'com.android.settings';
export const calculator = 'com.darkempire78.opencalculator';

interface Node {
  ref?: string; in?: string;
  resourceId?: string; text?: string; clickable?: boolean; disabled?: boolean; secret?: boolean;
  bounds: [number, number, number, number];
}
interface Screen {
  package?: string; snapshotId?: string; foreground?: boolean; stoppedAt?: number;
  windows?: { id?: number; type: string; package?: string; active?: boolean; nodes: Node[] }[];
  steps?: { ok: boolean; stable?: boolean; code?: string }[];
}

export interface ProbeDevice {
  deviceId: string;
  signal: AbortSignal;
  request: (name: string, args: object, signal: AbortSignal) => Promise<{
    isError?: boolean; content?: { text?: string }[]; structuredContent?: { device?: { id: string }; result: Screen };
  }>;
}

export class DeviceStop extends Error {
  constructor(readonly code: string, message: string, readonly stoppedAt?: number) { super(message); }
}

function one<T>(items: T[]) {
  if (items.length !== 1) throw new DeviceStop('AMBIGUOUS_SCREEN', 'Missing or ambiguous screen evidence');
  return items[0]!;
}

function activeWindow(screen: Screen, pkg: string) {
  if (screen.package !== pkg || !screen.snapshotId) throw new DeviceStop('SCREEN_CHANGED', 'Wrong foreground or missing snapshot');
  const window = one((screen.windows ?? []).filter(w => w.active && w.type === 'app' && w.package === pkg));
  if (!Number.isInteger(window.id)) throw new DeviceStop('MISSING_REFERENCE', 'Missing window identity');
  return { id: window.id, nodes: window.nodes.filter(n => !n.disabled && !n.secret) };
}

// OpenCalc displays the minus key as U+2212, but appends ASCII "-" to the expression.
function blankCalculator(list: Node[], formula: string) {
  // ScreenRefs omits empty passive text nodes. The editable input must be present;
  // the preview must be empty if present and becomes mandatory in the final readback.
  const input = one(list.filter(n => n.resourceId === 'input'));
  const previews = list.filter(n => n.resourceId === 'resultDisplay');
  if (input.text?.trim() || previews.length > 1 || previews[0]?.text?.trim()) {
    throw new DeviceStop('OCCUPIED', 'Calculator already in use');
  }
  return [...formula].flatMap((token, i) => {
    const label = token === '-' ? '−' : token;
    const key = one(list.filter(n => n.clickable && n.text === label));
    if (!key.resourceId) throw new DeviceStop('MISSING_KEY', 'Missing keypad id');
    return [
      { action: 'tap_when', target: { resourceId: key.resourceId, label }, timeoutMs: 1000,
        ...(i === 0 && { guard: { resourceId: 'input', label: '' } }) },
      { action: 'wait_for', target: { resourceId: 'input', label: formula.slice(0, i + 1) }, timeoutMs: 1000 },
    ];
  });
}

export type Operator = '+' | '−' | '×' | '÷';

export function probeDevice({ deviceId, signal, request }: ProbeDevice) {
  async function call(name: string, args: object = {}) {
    signal.throwIfAborted();
    const reply = await request(name, { ...args, device: deviceId }, signal);
    signal.throwIfAborted();
    const value = reply.structuredContent;
    if (value && value.device?.id !== deviceId) throw new DeviceStop('DEVICE_CHANGED', 'Wrong device receipt');
    const result = value?.result;
    const at = result?.stoppedAt;
    if (reply.isError || !result || at !== undefined) {
      const code = (at !== undefined ? result?.steps?.[at]?.code : undefined)
        ?? reply.content?.[0]?.text?.match(/^([A-Z_]+):/)?.[1] ?? 'UNKNOWN_RECEIPT';
      throw new DeviceStop(code, 'Device stopped or unexpected receipt', at);
    }
    return result;
  }

  async function observeSettings() {
    const { id, nodes: list } = activeWindow(await call('device_observe'), settings);
    const fields: { label: string; value: string; title?: string; summary?: string; row?: string }[] = [];
    for (const title of list) {
      if (title.resourceId !== 'title' || !title.text) continue;
      const [left, top, , bottom] = title.bounds;
      const adjacent = list.filter(n => n.resourceId === 'summary' && n.in === title.in && n.bounds[0] === left &&
        n.bounds[1] >= bottom && n.bounds[1] - bottom < bottom - top);
      const summary = adjacent.length === 1 ? adjacent[0] : undefined;
      if (summary?.text) fields.push({
        label: title.text, value: summary.text, title: title.ref, summary: summary.ref, row: title.in,
      });
    }
    const field = (label: string) => one(fields.filter(f => f.label === label));
    return {
      id, field, labels: fields.map(f => f.label),
      async confirmedValue(label: string) {
        const seen = field(label);
        if (!seen.title || !seen.summary) throw new DeviceStop('MISSING_REFERENCE', 'Cannot bind setting');
        const fresh = await observeSettings();
        const actual = fresh.field(label);
        if (fresh.id !== id || actual.title !== seen.title || actual.summary !== seen.summary ||
            actual.row !== seen.row || actual.value !== seen.value) {
          throw new DeviceStop('SOURCE_CHANGED', 'The selected setting changed');
        }
        return actual.value;
      },
    };
  }

  async function calculate(
    left: number, op: Operator, right: number, start: number,
    checkKeys?: (formula: string) => Promise<string>,
  ) {
    if (![left, right].every(n => Number.isInteger(n) && n > 0 && n <= 99)) {
      throw new DeviceStop('UNSUPPORTED_NUMBER', 'Expected small positive integers');
    }
    const result = { '+': left + right, '−': left - right, '×': left * right, '÷': left / right }[op];
    if (!Number.isInteger(result) || result < 0 || result > 999) throw new DeviceStop('UNSUPPORTED_RESULT', 'Unsupported result format');
    const formula = String(left) + (op === '−' ? '-' : op) + right;
    const expected = String(result);
    const launch = await call('device_launch_app', { package: calculator });
    if (launch.package !== calculator || !launch.foreground) throw new DeviceStop('LAUNCH_BLOCKED', 'Calculator not in front');
    const launchMs = Math.round(performance.now() - start);
    if (checkKeys) {
      const settled = await call('device_act', { steps: [{ action: 'wait_stable', timeoutMs: 3000 }] });
      const step = settled.steps?.[0];
      if (settled.package !== calculator || !step?.ok || step.stable === false) throw new DeviceStop('UNSTABLE', 'Calculator not stable');
      blankCalculator(activeWindow(await call('device_observe'), calculator).nodes, formula);
      if (await checkKeys(formula) !== formula) throw new DeviceStop('KEY_MISMATCH', 'Unexpected key sequence');
    }
    const before = await call('device_observe');
    const keypad = activeWindow(before, calculator);
    const steps = blankCalculator(keypad.nodes, formula);
    steps.push({ action: 'wait_for', target: { resourceId: 'resultDisplay', label: expected }, timeoutMs: 2000 });
    const keypadMs = Math.round(performance.now() - start);
    const acted = await call('device_act', { snapshotId: before.snapshotId, steps, observe: true, timeoutSeconds: 30 });
    if (acted.package !== calculator || acted.steps?.length !== steps.length || !acted.steps.every(step => step.ok)) {
      throw new DeviceStop('INCOMPLETE_BATCH', 'Incomplete calculator batch');
    }
    const { id, nodes: after } = activeWindow(await call('device_observe'), calculator);
    if (id !== keypad.id || one(after.filter(n => n.resourceId === 'input')).text !== formula ||
        one(after.filter(n => n.resourceId === 'resultDisplay')).text !== expected) {
      throw new DeviceStop('RESULT_MISMATCH', 'Result not verified');
    }
    return { formula, result: expected, launchMs, keypadMs };
  }

  return { observeSettings, calculate };
}
