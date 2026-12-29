// Declarative browser programs. Validate the whole batch (including its worst-case fan-out)
// before the first side effect. Only successful, parameterized templates survive the call.
import { BROWSER_PLUGIN_BUDGET as budget } from '@contracts';
import type { PluginHost } from '@riffet/plugin-api';
import type { Page } from 'playwright-core';
import type { SessionBrowser, Tab } from './browsers.js';

export const MAX_STEPS = budget.actionSteps;

export const ACTIONS = [
  'click', 'clickAt', 'fill', 'type', 'insertText', 'press', 'select', 'check',
  'hover', 'scroll', 'drag', 'upload', 'dialog', 'wait', 'back', 'forward', 'reload', 'read', 'normalize',
] as const;
export type StepAction = typeof ACTIONS[number];

type Role = Parameters<Page['getByRole']>[0];
export type Target = { role: Role; name?: string } | { label: string } | { text: string } | { testId: string };
export type Field = 'text' | 'href' | 'checked' | 'label';

export interface Step {
  action: StepAction;
  ref?: string;
  target?: Target;
  ifVisible?: Target;
  unlessVisible?: Target;
  each?: number;
  field?: Field;
  state?: 'visible' | 'hidden' | 'attached' | 'detached';
  input?: string;
  to?: string;
  x?: number;
  y?: number;
  text?: string;
  key?: string;
  values?: string[];
  checked?: boolean;
  button?: 'left' | 'middle' | 'right';
  clickCount?: number;
  deltaX?: number;
  deltaY?: number;
  scrollTo?: 'top' | 'bottom';
  paths?: string[];
  accept?: boolean;
  promptText?: string;
  hidden?: string;
  selector?: string;
  loadState?: 'load' | 'domcontentloaded' | 'networkidle';
  url?: string;
  ms?: number;
}

const string = { type: 'string' };
const target = { type: 'object', properties: { role: string, name: string, label: string, text: string, testId: string }, additionalProperties: false };
const fields = ['text', 'href', 'checked', 'label'];
const states = ['visible', 'hidden', 'attached', 'detached'];

export const ACT_DESCRIPTION = `Run up to ${MAX_STEPS} actions in order on one tab. Stops at the first failure (stoppedAt), returns step results and a snapshot (following a popup). Use ref OR exact target:{role,name?}, {label}, {text} or {testId}. click {button?,clickCount?}, clickAt {x,y} for canvas, fill/type/insertText {text}, press {key}, select {values}, check {checked?}, hover, scroll {deltaX?,deltaY?,scrollTo?}, drag {to:ref}, upload {paths} inside project, dialog {accept,promptText?}, wait {target,state?} or {text?,hidden?,selector?,url?,loadState?,ms?}, back/forward/reload, read {field?}, normalize {ref} for reusable locator. Add ifVisible or unlessVisible to branch. each:N acts on up to N matches of target (click/check/hover/read), counting toward the limit. Save a successful same-origin batch with saveAs and replay with flow instead of steps, within this session and profile. Use input:"q" instead of literal text with inputs:{"q":"..."} on both calls. Risky actions require confirmation, payments require browser_handoff.`;

export const ACT_PROPERTIES = {
  steps: {
    type: 'array', minItems: 1, maxItems: MAX_STEPS,
    items: {
      type: 'object', required: ['action'], additionalProperties: false,
      properties: {
        action: { type: 'string', enum: [...ACTIONS] }, ref: string, target, ifVisible: target, unlessVisible: target,
        each: { type: 'integer', minimum: 1, maximum: MAX_STEPS }, field: { type: 'string', enum: fields },
        state: { type: 'string', enum: states }, text: string, input: string, key: string, to: string,
        values: { type: 'array', items: string }, paths: { type: 'array', items: string }, checked: { type: 'boolean' },
        x: { type: 'number' }, y: { type: 'number' }, button: string, clickCount: { type: 'integer' },
        deltaX: { type: 'number' }, deltaY: { type: 'number' }, scrollTo: { type: 'string', enum: ['top', 'bottom'] },
        accept: { type: 'boolean' }, promptText: string, hidden: string, selector: string, url: string, loadState: string, ms: { type: 'number' },
      },
    },
  },
  flow: string, saveAs: string, inputs: { type: 'object', additionalProperties: string },
};

const REF = /^(?:f\d+)?e\d+$/;
const NAME = /^[a-zA-Z][\w.-]{0,63}$/;
const ALLOWED_KEYS: Record<StepAction, string[]> = {
  click: ['ref', 'target', 'each', 'button', 'clickCount'],
  clickAt: ['x', 'y', 'button', 'clickCount'],
  fill: ['ref', 'target', 'text', 'input'],
  type: ['ref', 'target', 'text', 'input'],
  insertText: ['ref', 'target', 'text', 'input'],
  press: ['key', 'ref', 'target'],
  select: ['ref', 'target', 'values'],
  check: ['ref', 'target', 'each', 'checked'],
  hover: ['ref', 'target', 'each'],
  scroll: ['ref', 'target', 'deltaX', 'deltaY', 'scrollTo'],
  drag: ['ref', 'target', 'to'],
  upload: ['ref', 'target', 'paths'],
  dialog: ['accept', 'promptText'],
  wait: ['target', 'state', 'text', 'hidden', 'selector', 'url', 'loadState', 'ms'],
  read: ['ref', 'target', 'each', 'field'],
  normalize: ['ref'],
  back: [], forward: [], reload: [],
};

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function isTarget(value: unknown): value is Target {
  if (!isObject(value)) return false;
  const keys = Object.keys(value);
  if (!keys.every(k => typeof value[k] === 'string' && value[k].trim() && value[k].length <= 500)) return false;
  if (typeof value.role === 'string') return /^[a-z]+$/.test(value.role) && keys.every(k => k === 'role' || k === 'name');
  return keys.length === 1 && ['label', 'text', 'testId'].includes(keys[0]!);
}

/** Strict parsing: unknown keys and wrong types are refused, so a typo is not silently ignored. */
export function parseSteps(value: unknown, error: PluginHost['error']): Step[] {
  if (!Array.isArray(value) || !value.length || value.length > MAX_STEPS) throw error('INVALID_ARGUMENT', `steps must list 1 to ${MAX_STEPS} steps`);
  let total = 0;
  return value.map((raw, index) => {
    const fail = (message: string) => error('INVALID_ARGUMENT', `steps[${index}]: ${message}`);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw fail('must be an object');
    const step = raw as Record<string, unknown>;
    if (!ACTIONS.includes(step.action as StepAction)) throw fail(`action must be one of ${ACTIONS.join(', ')}`);
    const action = step.action as StepAction;
    const allowed = new Set(['action', 'ifVisible', 'unlessVisible', ...ALLOWED_KEYS[action]]);
    const extra = Object.keys(step).find(key => !allowed.has(key));
    if (extra !== undefined) throw fail(`${action} does not take ${extra}`);

    for (const key of ['target', 'ifVisible', 'unlessVisible'] as const) {
      if (step[key] !== undefined && !isTarget(step[key])) throw fail(`${key} must be {role,name?}, {label}, {text} or {testId}`);
    }
    if (step.ref !== undefined && step.target !== undefined) throw fail('Use ref or target, not both');
    if (step.ifVisible && step.unlessVisible) throw fail('Pass one condition');
    if (step.state !== undefined && (!step.target || !states.includes(step.state as string))) throw fail('state needs a target and visible, hidden, attached or detached');
    if (step.field !== undefined && !fields.includes(step.field as string)) throw fail('Unknown read field');
    if (step.each !== undefined && (!step.target || typeof step.each !== 'number' || !Number.isInteger(step.each) || step.each < 1)) throw fail('each needs target and a positive integer');
    total += typeof step.each === 'number' ? step.each : 1;
    if (total > MAX_STEPS) throw fail(`Up to ${MAX_STEPS} steps including each limits`);
    if (step.input !== undefined && (typeof step.input !== 'string' || !NAME.test(step.input) || step.text !== undefined)) throw fail('Use a valid input parameter instead of text');

    const needsRef = ['click', 'fill', 'type', 'select', 'check', 'hover', 'drag', 'upload', 'read', 'normalize'].includes(action);
    for (const key of ['ref', 'to'] as const) if (step[key] !== undefined && (typeof step[key] !== 'string' || !REF.test(step[key] as string))) throw fail(`${key} must be a ref like e12 from the latest snapshot`);
    if (needsRef && !step.ref && !step.target) throw fail(`${action} needs ref or target`);
    if (action === 'drag' && step.to === undefined) throw fail('drag needs to');

    if (action === 'clickAt') {
      if (typeof step.x !== 'number' || !Number.isFinite(step.x) || step.x < 0 || step.x > 10_000) throw fail('clickAt needs numeric x (0 to 10000)');
      if (typeof step.y !== 'number' || !Number.isFinite(step.y) || step.y < 0 || step.y > 10_000) throw fail('clickAt needs numeric y (0 to 10000)');
    }

    for (const key of ['text', 'key', 'url', 'hidden', 'selector', 'promptText'] as const) {
      if (step[key] !== undefined && (typeof step[key] !== 'string' || (step[key] as string).length > 100_000)) throw fail(`${key} must be text`);
    }
    if ((action === 'fill' || action === 'type' || action === 'insertText') && typeof step.text !== 'string' && !step.input) throw fail(`${action} needs text or input`);
    if (action === 'press' && typeof step.key !== 'string') throw fail('press needs key, e.g. Enter or Control+A');
    if (step.values !== undefined && (!Array.isArray(step.values) || step.values.some(item => typeof item !== 'string'))) throw fail('values must be a list of option values or labels');
    if (action === 'select' && !Array.isArray(step.values)) throw fail('select needs values');
    if (step.paths !== undefined && (!Array.isArray(step.paths) || step.paths.some(item => typeof item !== 'string') || step.paths.length > 20)) throw fail('paths must list at most 20 file paths');
    if (action === 'upload' && !Array.isArray(step.paths)) throw fail('upload needs paths');
    if (step.checked !== undefined && typeof step.checked !== 'boolean') throw fail('checked must be true or false');
    if (step.accept !== undefined && typeof step.accept !== 'boolean') throw fail('accept must be true or false');
    if (action === 'dialog' && typeof step.accept !== 'boolean') throw fail('dialog needs accept (true or false)');
    if (step.button !== undefined && !['left', 'middle', 'right'].includes(step.button as string)) throw fail('button must be left, middle or right');
    if (step.scrollTo !== undefined && step.scrollTo !== 'top' && step.scrollTo !== 'bottom') throw fail('scrollTo must be top or bottom');
    if (step.loadState !== undefined && !['load', 'domcontentloaded', 'networkidle'].includes(step.loadState as string)) throw fail('loadState must be load, domcontentloaded or networkidle');

    for (const [key, min, max] of [['clickCount', 1, 3], ['deltaX', -20_000, 20_000], ['deltaY', -20_000, 20_000], ['ms', 0, 10_000]] as const) {
      if (step[key] !== undefined && (typeof step[key] !== 'number' || !Number.isFinite(step[key]) || (step[key] as number) < min || (step[key] as number) > max)) throw fail(`${key} must be a number from ${min} to ${max}`);
    }
    if (action === 'wait' && !step.target && step.text === undefined && step.hidden === undefined && step.selector === undefined && step.url === undefined && step.loadState === undefined && step.ms === undefined) {
      throw fail('wait needs target, text, hidden, selector, url, loadState or ms');
    }
    return step as unknown as Step;
  });
}

export interface StepBatch {
  steps: Step[];
  origin?: string;
  save?: () => void;
}

const flows = new WeakMap<SessionBrowser, Map<string, Step[]>>();

export function loadSteps(args: Record<string, unknown>, session: SessionBrowser, error: PluginHost['error'], tab: Tab): StepBatch {
  const invalid = (message: string) => error('INVALID_ARGUMENT', message);
  const { steps, flow, saveAs, inputs = {} } = args;
  if ((steps === undefined) === (flow === undefined) || (flow !== undefined && saveAs !== undefined)) throw invalid('Pass steps (optionally saveAs) or flow');
  const name = flow === undefined ? saveAs : flow;
  if (name !== undefined && (typeof name !== 'string' || !NAME.test(name))) throw invalid('Flow names need a leading letter and up to 64 letters, digits, dots, underscores or hyphens');
  const origin = name !== undefined ? new URL(tab.page.url()).origin : undefined;
  if (origin === 'null') throw invalid('Named flows require a website');
  const key = JSON.stringify([tab.isolated, tab.profile, origin, name]);
  const template = flow === undefined ? parseSteps(steps, error) : flows.get(session)?.get(key);
  if (!template) throw invalid('No such flow in this session, origin and profile');
  if (!isObject(inputs) || Object.keys(inputs).some(k => !template.some(s => s.input === k))) throw invalid('inputs must contain only named parameters of these steps');
  const bound = template.map(step => {
    if (!step.input) return step;
    const value = inputs[step.input];
    if (!Object.hasOwn(inputs, step.input) || typeof value !== 'string' || value.length > 100_000) throw invalid(`Provide inputs.${step.input} as text (up to 100000 characters)`);
    return { ...step, text: value };
  });
  if (saveAs === undefined) return { steps: bound, origin };

  for (const step of template) {
    if (step.ref || step.to || step.paths || step.promptText !== undefined || step.values || step.action === 'clickAt' || step.action === 'dialog') throw invalid('Saved flows use stable targets and cannot store references, coordinates, uploads, dialogs or select values');
    if (['fill', 'type', 'insertText'].includes(step.action) && !step.input) throw invalid('Use input and provide inputs separately for saved text');
    if (['press', 'insertText'].includes(step.action) && !step.target) throw invalid('Saved keyboard steps require a target');
  }
  if (Buffer.byteLength(JSON.stringify(template)) > budget.flowBytes) throw invalid('Flow is too large to save');
  return {
    steps: bound, origin,
    save() {
      const saved = flows.get(session) ?? new Map<string, Step[]>();
      saved.delete(key);
      if (saved.size >= budget.flowsPerSession) saved.delete(saved.keys().next().value!);
      saved.set(key, structuredClone(template));
      flows.set(session, saved);
    },
  };
}
