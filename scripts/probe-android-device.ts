/** Device authority for the offline Android probes. No model-supplied device calls. */

export const settings = 'com.android.settings';
export const calculator = 'com.darkempire78.opencalculator';

interface ScreenNode {
  role?: string; desc?: string; hint?: string; focused?: boolean; selected?: boolean; editable?: boolean; scrollable?: boolean; checked?: boolean;
  ref?: string; in?: string;
  resourceId?: string; text?: string; lineBreaks?: number[]; textTruncated?: boolean; clickable?: boolean; disabled?: boolean; secret?: boolean;
  bounds: [number, number, number, number];
}
interface Screen {
  apps?: { package: string; app: string; blocked?: boolean; versionName?: string; installerPackage?: string }[];
  observation?: Screen; base?: string; diff?: unknown;
  keyboard?: boolean; secure?: boolean; blocked?: boolean; package?: string; snapshotId?: string; foreground?: boolean; stoppedAt?: number;
  windows?: { id?: number; title?: string; type: string; package?: string; active?: boolean; truncated?: boolean; nodes: ScreenNode[] }[];
  steps?: { action?: string; ok: boolean; effect?: string; verified?: string; stable?: boolean; code?: string }[];
}

export type NavigationStep = { action: 'tap'; ref: string } | { action: 'scroll'; ref: string; direction: 'up' | 'down' };

type Target = { resourceId: string; label: string };
type ConditionalStep =
  | { action: 'tap_when'; target: { resourceId: string; label?: string }; guard: Target }
  | { action: 'type_when'; target: { resourceId: string; focused: true }; guard: Target; text: string }
  | { action: 'wait_for'; target: Target };

export interface ProbeDevice {
  deviceId: string;
  signal: AbortSignal;
  request: (name: string, args: object, signal: AbortSignal) => Promise<{
    isError?: boolean; content?: { text?: string; type?: string; data?: string }[]; structuredContent?: { device?: { id: string }; result: Screen };
  }>;
}

export class DeviceStop extends Error {
  constructor(readonly code: string, message: string, readonly stoppedAt?: number, readonly rejectedIn?: string) { super(message); }
}

function one<T>(items: T[]) {
  if (items.length !== 1) throw new DeviceStop('AMBIGUOUS_SCREEN', 'Missing or ambiguous screen evidence');
  return items[0]!;
}

function activeWindow(screen: Screen, pkg: string) {
  if (screen.package !== pkg || !screen.snapshotId) throw new DeviceStop('SCREEN_CHANGED', 'Wrong foreground or missing snapshot');
  const window = one((screen.windows ?? []).filter(w => w.active && w.type === 'app' && w.package === pkg));
  if (!Number.isInteger(window.id)) throw new DeviceStop('MISSING_REFERENCE', 'Missing window identity');
  // Filtering a sensitive child must not turn its parent into an apparently safe menu row.
  const blocked = new Set(window.nodes.filter(n => n.in && (n.disabled || n.secret)).map(n => n.in));
  const nodes = window.nodes.filter(n => !n.disabled && !n.secret && !blocked.has(n.ref));
  return { id: window.id, title: window.title, nodes,
    ...(window.truncated === undefined ? {} : { truncated: window.truncated }) };
}

// OpenCalc displays the minus key as U+2212, but appends ASCII "-" to the expression.
function blankCalculator(list: ScreenNode[], formula: string) {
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
      const step = result?.steps?.[0];
      const after = result?.observation;
      const rejectedIn = at === 0 && result?.steps?.length === 1 && step?.ok === false &&
        step.code === 'SCREEN_CHANGED' && after?.snapshotId && after.snapshotId === result.snapshotId &&
        after.package === result.package ? after.package : undefined;
      throw new DeviceStop(code, 'Device stopped or unexpected receipt', at, rejectedIn);
    }
    return result;
  }

  async function launch(pkg: string) {
    const result = await call('device_launch_app', { package: pkg });
    if (result.package !== pkg || !result.foreground) throw new DeviceStop('LAUNCH_BLOCKED', 'App not in front');
  }

  function page(pkg: string, screen: Screen) {
    return { ...activeWindow(screen, pkg), snapshotId: screen.snapshotId! };
  }

  async function observe(pkg: string) {
    return page(pkg, await call('device_observe'));
  }

  // Only entry may switch apps. Later observations must match the selected app.
  async function enter(pkg: string, previous?: string) {
    const screen = await call('device_observe');
    if (previous && previous === pkg) return { first: page(pkg, screen), launched: false };
    if (previous) activeWindow(screen, previous);
    if (!screen.package || screen.package === pkg) return { first: page(pkg, screen), launched: false };
    await launch(pkg);
    return { first: await observe(pkg), launched: true };
  }

  async function navigate(pkg: string, snapshotId: string, step: NavigationStep) {
    return act(pkg, snapshotId, [step]);
  }

  async function act(pkg: string, snapshotId: string, steps: [NavigationStep] | ConditionalStep[]) {
    if (!steps.length) throw new DeviceStop('INVALID_PLAN', 'Empty action');
    const receipt = await call('device_act', { snapshotId, steps, observe: true });
    if (receipt.steps?.length !== steps.length || !receipt.steps.every(s => s.ok)) {
      throw new DeviceStop('INCOMPLETE_BATCH', 'Missing action receipt');
    }
    if (steps.some((step, i) => step.action === 'type_when' && receipt.steps?.[i]?.verified !== 'match')) {
      throw new DeviceStop('INPUT_UNVERIFIED', 'Text entry was not verified');
    }
    const next = receipt.observation;
    if (receipt.package !== pkg || next?.package !== pkg || !next.snapshotId || next.snapshotId === snapshotId ||
        next.snapshotId !== receipt.snapshotId) {
      throw new DeviceStop('SCREEN_CHANGED', 'Missing or inconsistent navigation observation');
    }
    // A delta omits window metadata and ordering. Read a complete page without replaying the action.
    if (next.diff && next.base === snapshotId && !next.windows) return observe(pkg);
    if (next.diff || next.base !== undefined) throw new DeviceStop('SCREEN_CHANGED', 'Unexpected observation base');
    return page(pkg, next);
  }

  async function observeSettings() {
    const { id, nodes: list, snapshotId, truncated } = await observe(settings);
    if (truncated) throw new DeviceStop('INCOMPLETE_WINDOW', 'Cannot verify a unique setting');
    const fields: { label: string; value: string; title?: string; summary?: string; row?: string }[] = [];
    for (const title of list) {
      if (title.resourceId !== 'title' || !title.text) continue;
      const [left, top, , bottom] = title.bounds;
      const adjacent = list.filter(n => n.resourceId === 'summary' && n.in === title.in && n.bounds[0] === left &&
        n.bounds[1] >= bottom && n.bounds[1] - bottom < bottom - top);
      const summary = adjacent.length === 1 ? adjacent[0] : undefined;
      if (summary?.text && !title.textTruncated && !summary.textTruncated) fields.push({
        label: title.text, value: summary.text, title: title.ref, summary: summary.ref, row: title.in,
      });
    }
    const field = (label: string) => one(fields.filter(f => f.label === label));
    return {
      id, snapshotId, field, labels: fields.map(f => f.label),
      async confirmedValue(label: string) {
        const seen = field(label);
        if (!seen.title || !seen.summary) throw new DeviceStop('MISSING_REFERENCE', 'Cannot bind setting');
        const fresh = await observeSettings();
        const actual = fresh.field(label);
        if (fresh.snapshotId === snapshotId || fresh.id !== id || actual.title !== seen.title || actual.summary !== seen.summary ||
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
    await launch(calculator);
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

  return { observeSettings, calculate, enter, observe, navigate, act };
}

export type ObservedPage = Awaited<ReturnType<ReturnType<typeof probeDevice>['observe']>>;
