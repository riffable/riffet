import type { DeviceCapability } from '../../../../packages/contracts/src/index.js';
import { DEVICE_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import type { PublicDevice } from '../auth.js';
import { AppError } from '../errors.js';
import { deviceObserveDescription, screenRules } from '../prompts/index.js';
import type { DeviceTool } from './tool-catalog.js';

/*
 * T1 phone control (docs/DEVICES.md §3「协议（R3，T1）」): the screen tools, their argument
 * allowlists and the guide `device_help` returns. Only the fields listed here reach the device;
 * the device's own gate (§5) decides what may run, never anything the agent passes.
 */

const SCREEN_CAPABILITIES: readonly DeviceCapability[] = ['screen.observe', 'screen.act', 'app.launch'];

/** Whether a device gets the screen tools: by platform, which does not change, so the tool list stays stable. */
export const isScreenDevice = (device: PublicDevice) => device.platform === 'android' || (device.capabilities ?? []).some(item => SCREEN_CAPABILITIES.includes(item));

export const SCREEN_ERRORS = 'DEVICE_LOCKED (ask the user to unlock), DEVICE_STOPPED (the owner pressed stop or touched the screen: end the task, ask the user), DEVICE_HANDOFF_REQUIRED (only the owner may do it: tell the user, do not retry)';

const STEP_ACTIONS = ['tap', 'long_press', 'type', 'swipe', 'scroll', 'back', 'home', 'wait_stable'] as const;
const CONDITIONAL_ACTIONS = ['wait_for', 'tap_when', 'type_when', 'wait_change'] as const;
const DIRECTIONS = ['up', 'down', 'left', 'right'] as const;
const REF = /^@e\d{1,6}$/;
const PACKAGE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;
const MAX_STEPS = 20;
const SNAPSHOT_CHARS = 100;
const TYPE_CHARS = 5000;

const invalid = (message: string) => new AppError('INVALID_ARGUMENT', message);
const given = (value: unknown) => value !== undefined && value !== null;

function str(value: unknown, name: string, max: number, pattern?: RegExp): string | undefined {
  if (!given(value)) return undefined;
  if (typeof value !== 'string' || value.length > max) throw invalid(`${name} must be a string of at most ${max} characters`);
  if (pattern && !pattern.test(value)) throw invalid(`${name} is not valid`);
  return value;
}
function int(value: unknown, name: string, min: number, max: number): number | undefined {
  if (!given(value)) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw invalid(`${name} must be an integer from ${min} to ${max}`);
  return value;
}
function bool(value: unknown, name: string): boolean | undefined {
  if (!given(value)) return undefined;
  if (typeof value !== 'boolean') throw invalid(`${name} must be true or false`);
  return value;
}
function oneOf<T extends string>(value: unknown, name: string, options: readonly T[]): T | undefined {
  if (!given(value)) return undefined;
  if (!options.includes(value as T)) throw invalid(`${name} must be one of ${options.join(', ')}`);
  return value as T;
}

function objectAt(raw: unknown, at: string): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalid(`${at} must be an object`);
  return raw as Record<string, unknown>;
}

/** Older batches keep their original argument handling. */
function step(input: Record<string, unknown>, index: number): Record<string, unknown> {
  const at = `steps[${index}]`;
  if (Object.hasOwn(input, 'target')) throw invalid(`${at}.target requires a conditional step`);
  if (Object.hasOwn(input, 'identity')) throw invalid(`${at}.identity requires wait_change after a tap`);
  if (Object.hasOwn(input, 'guard')) throw invalid(`${at}.guard requires tap_when or type_when`);
  if (Object.hasOwn(input, 'method')) throw invalid(`${at}.method requires an opening tap followed by type_when in a conditional batch`);
  const action = oneOf(input.action, `${at}.action`, STEP_ACTIONS);
  if (!action) throw invalid(`${at}.action is required`);
  const ref = str(input.ref, `${at}.ref`, 8, REF);
  const x = int(input.x, `${at}.x`, 0, 999), y = int(input.y, `${at}.y`, 0, 999);
  if ((x === undefined) !== (y === undefined)) throw invalid(`${at}: give both x and y, or neither`);
  const text = str(input.text, `${at}.text`, TYPE_CHARS);
  const submit = bool(input.submit, `${at}.submit`);
  const direction = oneOf(input.direction, `${at}.direction`, DIRECTIONS);
  const timeoutMs = int(input.timeoutMs, `${at}.timeoutMs`, 0, DEVICE_BUDGET.screenStepTimeoutMs);
  const refPart = ref ? { ref } : {};
  switch (action) {
    case 'tap': case 'long_press':
      if (!ref && x === undefined) throw invalid(`${at}: ${action} needs ref, or x and y`);
      return { action, ...refPart, ...(x !== undefined ? { x, y } : {}) };
    case 'type':
      if (text === undefined) throw invalid(`${at}: type needs text`);
      return { action, ...refPart, text, ...(submit !== undefined ? { submit } : {}) };
    case 'swipe': case 'scroll':
      if (!direction) throw invalid(`${at}: ${action} needs direction`);
      return { action, direction, ...refPart };
    case 'wait_stable':
      return { action, ...(timeoutMs !== undefined ? { timeoutMs } : {}) };
    default:
      return { action };
  }
}

function checkFields(input: Record<string, unknown>, at: string, fields: readonly string[]): void {
  for (const [key, value] of Object.entries(input)) {
    if (!fields.includes(key)) throw invalid(`${at}.${key} is not supported in a conditional batch`);
    if (!given(value)) throw invalid(`${at}.${key} cannot be null`);
  }
}

function conditionalStep(input: Record<string, unknown>, index: number, batch: Record<string, unknown>[]): Record<string, unknown> {
  const at = `steps[${index}]`;
  const action = input.action;
  if (action === 'learn_search' || action === 'search') {
    if (batch.length !== 1) throw invalid('A search must be the only step');
    const learn = action === 'learn_search';
    checkFields(input, at, learn ? ['action', 'ref', 'resultId', 'text'] : ['action', 'searchId', 'text']);
    if (!str(input.text, `${at}.text`, TYPE_CHARS)?.trim()) throw invalid('A search requires fresh text');
    if (learn) {
      if (!str(input.ref, `${at}.ref`, 8, REF) || !str(input.resultId, `${at}.resultId`, DEVICE_BUDGET.screenTargetChars)?.trim()) {
        throw invalid('learn_search requires an empty search field ref and a resultId');
      }
    } else if (!str(input.searchId, `${at}.searchId`, SNAPSHOT_CHARS)?.trim()) throw invalid('search requires a searchId');
    return input;
  }
  if (action === 'scroll' && batch.length === 1) {
    checkFields(input, at, ['action', 'ref', 'direction']);
    if (!input.ref || (input.direction !== 'up' && input.direction !== 'down')) {
      throw invalid('A conditional scroll requires a ref and direction up or down');
    }
    return step(input, index);
  }
  if (action === 'tap' && index === 0) {
    checkFields(input, at, ['action', 'ref', 'method']);
    const { method, ...tap } = input;
    if (method === undefined) return step(tap, index);
    if (method !== 'gesture' || batch[1]?.action !== 'type_when') {
      throw invalid(`${at}.method must be gesture and followed immediately by type_when`);
    }
    return { ...step(tap, index), method };
  }
  if (action !== 'wait_for' && action !== 'tap_when' && action !== 'type_when' && action !== 'wait_change') {
    throw invalid(`${at}.action must be wait_for, tap_when, type_when, or wait_change after the optional opening tap`);
  }
  if (action === 'tap_when' && index === batch.length - 1) {
    throw invalid(`${at}.action tap_when requires a subsequent conditional step`);
  }
  if (action === 'wait_change' && index !== batch.length - 1) {
    throw invalid(`${at}.action wait_change must be the last step`);
  }
  const fields = ['action', 'target', 'timeoutMs'];
  if (action === 'wait_change') fields.push('identity');
  if (action === 'tap_when' || action === 'type_when') fields.push('guard');
  if (action === 'type_when') fields.push('text');
  checkFields(input, at, fields);
  if (Object.hasOwn(input, 'identity')) {
    const identity = str(input.identity, `${at}.identity`, 8, REF);
    const tap = batch[0]!;
    if (index !== 1 || tap.action !== 'tap' || tap.ref === identity) {
      throw invalid(`${at}.identity requires a single opening tap on a different ref`);
    }
  }
  const target = objectAt(input.target, `${at}.target`);
  checkFields(target, `${at}.target`, action === 'wait_change' ? ['resourceId'] : ['resourceId', 'label', 'focused']);
  const resourceId = str(target.resourceId, `${at}.target.resourceId`, DEVICE_BUDGET.screenTargetChars);
  const label = str(target.label, `${at}.target.label`, DEVICE_BUDGET.screenTargetChars);
  if (resourceId !== undefined && !resourceId.trim()) throw invalid(`${at}.target.resourceId must not be blank`);
  if (label !== undefined && !label.trim()) throw invalid(`${at}.target.label must not be blank`);
  if (resourceId === undefined && (action === 'type_when' || label === undefined)) {
    throw invalid(`${at}.target requires ${action === 'type_when' || action === 'wait_change' ? 'resourceId' : 'resourceId or label'}`);
  }
  if (target.focused !== undefined && target.focused !== true) throw invalid(`${at}.target.focused must be true`);
  int(input.timeoutMs, `${at}.timeoutMs`, 1, DEVICE_BUDGET.screenStepTimeoutMs);
  if (action === 'type_when' && str(input.text, `${at}.text`, TYPE_CHARS) === undefined) throw invalid(`${at}.text is required`);
  if (Object.hasOwn(input, 'guard')) {
    const guard = objectAt(input.guard, `${at}.guard`);
    checkFields(guard, `${at}.guard`, ['resourceId', 'label']);
    for (const field of ['resourceId', 'label'] as const) {
      if (action === 'tap_when' && field === 'label' && guard.label === '') continue;
      if (!str(guard[field], `${at}.guard.${field}`, DEVICE_BUDGET.screenTargetChars)?.trim()) {
        throw invalid(`${at}.guard.${field} is required and must not be blank`);
      }
    }
  }
  return input;
}

const STEP_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['action'],
  properties: {
    action: { type: 'string', enum: STEP_ACTIONS },
    ref: { type: 'string', description: 'A node ref from the latest observation, e.g. @e12.' },
    x: { type: 'integer', minimum: 0, maximum: 999 }, y: { type: 'integer', minimum: 0, maximum: 999 },
    text: { type: 'string', description: 'type: the whole new content of the field.' },
    submit: { type: 'boolean', description: 'type: then press the keyboard\'s enter key.' },
    direction: { type: 'string', enum: DIRECTIONS, description: 'swipe: finger direction; scroll: where the content you want is.' },
    timeoutMs: { type: 'integer', minimum: 0, maximum: DEVICE_BUDGET.screenStepTimeoutMs, description: 'wait_stable only.' },
  },
};

const GESTURE_TAP_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['action', 'ref', 'method'],
  properties: {
    action: { type: 'string', enum: ['tap'] },
    ref: STEP_SCHEMA.properties.ref,
    method: { type: 'string', enum: ['gesture'], description: 'Only on the opening tap of a conditional batch, immediately followed by type_when for the same editable field.' },
  },
};

const TARGET_PROPERTIES = {
  resourceId: { type: 'string', minLength: 1, maxLength: DEVICE_BUDGET.screenTargetChars, description: 'Exact resourceId.' },
  label: { type: 'string', minLength: 1, maxLength: DEVICE_BUDGET.screenTargetChars, description: 'Exact visible label.' },
  focused: { type: 'boolean', enum: [true] },
};

const SEARCH_SCHEMAS = ['learn_search', 'search'].map(action => ({
  type: 'object', additionalProperties: false,
  required: action === 'learn_search' ? ['action', 'ref', 'resultId', 'text'] : ['action', 'searchId', 'text'],
  properties: {
    action: { type: 'string', enum: [action] },
    text: { type: 'string', minLength: 1, maxLength: TYPE_CHARS },
    ...(action === 'learn_search' ? {
      ref: STEP_SCHEMA.properties.ref,
      resultId: { ...TARGET_PROPERTIES.resourceId, description: 'Known result resourceId that appears only after typing.' },
    } : {
      searchId: { type: 'string', minLength: 1, maxLength: SNAPSHOT_CHARS, description: 'From a successful learn_search on this connection in this conversation.' },
    }),
  },
}));

const CONDITIONAL_STEP_SCHEMAS = CONDITIONAL_ACTIONS.map(action => ({
  type: 'object', additionalProperties: false,
  required: action === 'type_when' ? ['action', 'target', 'text'] : ['action', 'target'],
  properties: {
    action: { type: 'string', enum: [action] },
    target: {
      type: 'object', additionalProperties: false,
      properties: action === 'wait_change' ? { resourceId: TARGET_PROPERTIES.resourceId } : TARGET_PROPERTIES,
      ...(action === 'type_when' || action === 'wait_change' ? { required: ['resourceId'] } : { anyOf: [{ required: ['resourceId'] }, { required: ['label'] }] }),
    },
    timeoutMs: { type: 'integer', minimum: 1, maximum: DEVICE_BUDGET.screenStepTimeoutMs },
    ...(action === 'wait_change' ? {
      identity: {
        type: 'string', pattern: REF.source,
        description: 'Stable item name ref from the same snapshot as the reading. Only for tap(ref) followed by wait_change with observe: true. Use a different ref than the tap. Require verified="stable" and a full observation before continuing. Do not repeat the tap on failure.',
      },
    } : {}),
    ...(action === 'tap_when' || action === 'type_when' ? {
      guard: {
        type: 'object', additionalProperties: false, required: ['resourceId', 'label'],
        description: 'Exact resourceId and label from the latest observation. Requires observe: true. Reassess from the returned observation on GUARD_CHANGED.',
        properties: {
          resourceId: TARGET_PROPERTIES.resourceId,
          label: action === 'tap_when'
            ? { ...TARGET_PROPERTIES.label, minLength: 0, description: 'Exact visible label. Use "" to require empty text and description.' }
            : TARGET_PROPERTIES.label,
        },
      },
    } : {}),
    ...(action === 'type_when' ? { text: { type: 'string', maxLength: TYPE_CHARS } } : {}),
  },
}));

export const SCREEN_TOOLS: readonly DeviceTool[] = [
  {
    name: 'device_observe', capability: 'screen.observe', wait: { initial: 30, max: 120 },
    description: deviceObserveDescription(),
    properties: {
      since: { type: 'string', description: 'snapshotId of your last observation, to get a diff.' },
      includeScreenshot: { type: 'boolean', description: 'Also attach a screenshot (costs context).' },
      annotateRefs: { type: 'boolean', description: 'Server-side only: draw the @eN Set-of-Mark boxes on the screenshot. Requires includeScreenshot; the device never receives this field.' },
    },
    args: input => {
      const since = str(input.since, 'since', 100), shot = bool(input.includeScreenshot, 'includeScreenshot');
      // Validated here but consumed by the server result path only; it must never reach the device.
      bool(input.annotateRefs, 'annotateRefs');
      return { ...(since ? { since } : {}), ...(shot !== undefined ? { includeScreenshot: shot } : {}) };
    },
  },
  {
    name: 'device_act', capability: 'screen.act', wait: { initial: 90, max: 300 }, audit: 'act',
    description: 'For a keypad or other fixed buttons, use steps as an array of exact visible labels, e.g. ["3","×","8","="], with snapshotId and observe:true. Do not translate these labels to refs. Each label must match one button. For sensitive actions like sending or deleting, use a separate tap by ref. Otherwise use step objects. Stop at the first failure (stoppedAt). Conditional batches require the latest snapshotId and allow wait_for, tap_when, type_when, wait_change, and one optional opening tap with ref. With snapshotId and observe: true, a single tap or vertical scroll by ref also rechecks the observed target. A tap_when requires a subsequent conditional step. With a fresh snapshotId and observe: true, learn_search focuses an empty search field, types text without submitting and waits for resultId. Reuse its searchId with search and new text. Each runs alone. Put wait_change last to observe a changed label for a known resourceId. wait_change and guarded actions require observe: true. Use wait_stable after launching or navigating when you do not know the next target. Set `observe: true` to return the screen afterwards. Prefer refs over x/y. Irreversible taps (send, delete, submit, order) may wait for the owner to confirm on the phone unless a device_authorize grant matches. Never try to pay or transfer money.',
    properties: {
      steps: { type: 'array', minItems: 1, maxItems: MAX_STEPS, items: { anyOf: [TARGET_PROPERTIES.label, STEP_SCHEMA, GESTURE_TAP_SCHEMA, ...CONDITIONAL_STEP_SCHEMAS, ...SEARCH_SCHEMAS] } },
      snapshotId: { type: 'string', minLength: 1, maxLength: SNAPSHOT_CHARS, description: 'Required for label arrays, conditional steps and guarded single taps or scrolls. Omit for ordinary step objects such as multiple taps, type, swipe or back.' },
      observe: { type: 'boolean', description: 'Return the screen after the steps.' },
    },
    required: ['steps'],
    args: input => {
      const steps = input.steps;
      if (!Array.isArray(steps) || steps.length < 1 || steps.length > MAX_STEPS) throw invalid(`steps must list 1 to ${MAX_STEPS} steps`);
      if (steps.every(item => typeof item === 'string')) {
        checkFields(input, 'arguments', ['device', 'timeoutSeconds', 'steps', 'snapshotId', 'observe']);
        const snapshotId = str(input.snapshotId, 'snapshotId', SNAPSHOT_CHARS);
        if (!snapshotId?.trim() || input.observe !== true) throw invalid('Button labels require the latest snapshotId and observe: true');
        return { snapshotId, observe: true, steps: steps.map((item, index) => {
          const label = str(item, `steps[${index}]`, DEVICE_BUDGET.screenTargetChars);
          if (!label?.trim() || label !== label.trim()) throw invalid('Use exact, nonblank button labels without surrounding spaces');
          return { action: 'tap_label', label };
        }) };
      }
      const batch = steps.map((raw, index) => objectAt(raw, `steps[${index}]`));
      const observe = bool(input.observe, 'observe');
      const observation = observe === undefined ? {} : { observe };
      const single = batch.length === 1 && (batch[0]!.action === 'tap' || batch[0]!.action === 'scroll');
      if (batch.some(item => item.action === 'learn_search' || item.action === 'search') &&
          (!Object.hasOwn(input, 'snapshotId') || observe !== true)) throw invalid('A search requires snapshotId and observe: true');
      if (!Object.hasOwn(input, 'snapshotId') && !batch.some(({ action }) => CONDITIONAL_ACTIONS.some(conditional => action === conditional))) {
        return { steps: batch.map(step), ...observation };
      }
      checkFields(input, 'arguments', ['device', 'timeoutSeconds', 'steps', 'snapshotId', 'observe']);
      const snapshotId = str(input.snapshotId, 'snapshotId', SNAPSHOT_CHARS);
      if (!snapshotId?.trim()) throw invalid('snapshotId is required for a conditional batch');
      if (single && !observe) throw invalid('A single conditional tap or scroll requires observe: true');
      const validated = batch.map(conditionalStep);
      if (observe !== true && validated.some(step => step.action === 'wait_change' || Object.hasOwn(step, 'guard'))) {
        throw invalid('observe: true is required for wait_change and guarded actions');
      }
      return { snapshotId, steps: validated, ...observation };
    },
  },
  {
    name: 'device_authorize', capability: 'screen.act', wait: { initial: 120, max: 300 }, audit: 'authorize',
    description: 'Ask the owner now, on the phone, to pre-approve one irreversible action you will do later while they are away, e.g. a scheduled message: call it while the user is around (when you schedule the wake-up), with the exact content. A later step in that app, of that kind, with the same content and within validMinutes then runs without asking; a grant is used once. Payments can never be authorized.',
    properties: {
      app: { type: 'string', description: 'Package name, e.g. com.tencent.mm.' },
      action: { type: 'string', enum: ['send', 'delete', 'submit'] },
      summary: { type: 'string', description: 'What the owner approves, in their language, at most 300 characters.' },
      content: { type: 'string', description: 'The exact text you will type, at most 5000 characters; the grant then matches only it.' },
      validMinutes: { type: 'integer', minimum: 1, maximum: 1440 },
    },
    required: ['app', 'action', 'summary', 'validMinutes'],
    args: input => {
      const app = str(input.app, 'app', 255, PACKAGE);
      if (!app) throw invalid('app is required: the package name');
      if (input.action === 'pay') throw invalid('payments are always done by the owner on the phone and cannot be authorized');
      const action = oneOf(input.action, 'action', ['send', 'delete', 'submit'] as const);
      if (!action) throw invalid('action is required');
      const summary = str(input.summary, 'summary', 300)?.trim();
      if (!summary) throw invalid('summary is required');
      const content = str(input.content, 'content', 5000);
      const validMinutes = int(input.validMinutes, 'validMinutes', 1, 1440);
      if (validMinutes === undefined) throw invalid('validMinutes is required');
      return { authorize: { app, action, summary, ...(content !== undefined ? { content } : {}), validMinutes } };
    },
  },
  {
    name: 'device_launch_app', capability: 'app.launch', wait: { initial: 30, max: 120 }, audit: 'launch',
    description: 'Open one app and wait for the foreground. From device_list_apps, pass only package and omit name. Use name alone when only the display name is known. foreground: false comes with frontPackage / frontApp, what is in front instead (e.g. a dual-app chooser). On Android, request observe to get the target window with the launch. If observation is missing, observe separately without launching again.',
    properties: { package: { type: 'string', description: 'Package from device_list_apps. Omit name when sending this.' }, name: { type: 'string', description: 'Only if package is unknown. Omit package.' },
      observe: { type: 'boolean', description: 'Android: include the target app observation when available. Requires screen.observe.' } },
    args: input => {
      const pkg = str(input.package, 'package', 255, PACKAGE), name = str(input.name, 'name', 200)?.trim();
      if (Boolean(pkg) === Boolean(name)) throw invalid('Give exactly one of package or name');
      const target = pkg ? { package: pkg } : { name };
      return bool(input.observe, 'observe') ? { ...target, observe: true } : target;
    },
  },
  {
    name: 'device_list_apps', capability: 'app.launch', wait: { initial: 30, max: 120 },
    description: 'Find launchable apps by display name or package. An empty query lists all. Once a unique match is clear, use its package alone with device_launch_app.',
    properties: { query: { type: 'string', description: 'Part of a name or package. On Android, an exact package match can include versionName and installerPackage.' } },
    args: input => { const query = str(input.query, 'query', 200)?.trim(); return { list: true, ...(query ? { query } : {}) }; },
  },
];

const HELP_TOPICS = ['observe', 'steps', 'flow', 'errors'] as const;

export const SCREEN_HELP_TOOL = {
  name: 'device_help',
  description: 'The phone-control guide, without touching the phone: observation format, step fields and effects, a typical send-a-message flow, errors and what to do. Read it before your first device_act.',
  inputSchema: { type: 'object', properties: { topic: { type: 'string', enum: HELP_TOPICS, description: 'Omit for all.' } }, additionalProperties: false },
};

export function screenHelp(input: Record<string, unknown>): string {
  const topic = oneOf(input.topic, 'topic', HELP_TOPICS);
  return topic ? screenRules(topic) : HELP_TOPICS.map(screenRules).join('\n\n');
}

/** `CODE: message` of the step that stopped an act batch, or undefined when every step ran. */
export function stoppedLine(result: Record<string, unknown>): string | undefined {
  if (typeof result.stoppedAt !== 'number') return undefined;
  const steps = Array.isArray(result.steps) ? result.steps as Array<Record<string, unknown>> : [];
  const failed = steps[result.stoppedAt] ?? steps.findLast(item => item?.ok === false) ?? {};
  const code = typeof failed.code === 'string' && failed.code ? failed.code : 'DEVICE_FAILED';
  const message = typeof failed.message === 'string' && failed.message ? failed.message : `step ${result.stoppedAt} (${String(failed.action ?? 'unknown')}) failed; the steps after it did not run`;
  return `${code}: ${message}`;
}
