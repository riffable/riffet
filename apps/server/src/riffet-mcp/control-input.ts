import { DEVICE_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import { screenBox, toolObject } from '../assistant-capability.js';
import { AppError } from '../errors.js';

type Args = Record<string, unknown>;
const invalid = (message: string) => new AppError('INVALID_ARGUMENT', message);
const views = ['auto', 'controls', 'visual', 'mixed'];
const transport = ['device', 'timeoutSeconds'];
const progress = ['currentRound', 'settledRound', 'completedRounds'];
const coordinate = { type: 'integer', minimum: 0, maximum: 999 };
const duration = { type: 'integer', minimum: 1, maximum: DEVICE_BUDGET.screenStepTimeoutMs };
const from = { type: 'string', minLength: 1, maxLength: 100, description: 'Exact ID of the observed snapshot or frame, never an attachment ID.' };
const chooser = (properties: Args) => ({ ...toolObject(properties), oneOf: Object.keys(properties).map(key => ({ required: [key] })) });
export const controlTarget = {
  resourceId: { type: 'string', minLength: 1, maxLength: DEVICE_BUDGET.screenTargetChars, description: 'Exact resourceId.' },
  label: { type: 'string', minLength: 1, maxLength: DEVICE_BUDGET.screenTargetChars, description: 'Exact visible label.' },
  focused: { type: 'boolean', enum: [true] },
};
export const region = {
  type: 'array', minItems: 4, maxItems: 4, items: coordinate,
  description: 'Rectangle [left,top,right,bottom] on the 0–999 screen grid.',
};

/** A wait only decides when to return evidence. The caller must still verify the outcome. */
export function controlFields(read: boolean, visualOnly = false, names: string[] = []) {
  const area = names.length ? { anyOf: [region, { type: 'string', enum: names }] } : region;
  const conditions = chooser({
    changed: { ...(read ? { anyOf: [area, { type: 'boolean', enum: [true], description: 'Watch the screen plus a confirmed local region.' }] } : area), description: 'First change in [left,top,right,bottom] on the 0–999 grid. Use for brief results.' },
    ...(!read && { returned: { ...area, description: 'Wait for the tapped area [left,top,right,bottom] to change then return. Requires supportsReturnWait.' } }),
    ...(!visualOnly && {
      ...(read && { stable: { type: 'boolean', enum: [true] } }),
      appears: { ...toolObject(controlTarget), anyOf: [{ required: ['resourceId'] }, { required: ['label'] }] },
      labelChanged: toolObject({ resourceId: controlTarget.resourceId }, ['resourceId']),
    }),
  });
  const until = {
    ...conditions, properties: { ...conditions.properties, withinMs: duration },
    description: visualOnly ? 'Wait on the phone for one visual condition.' : 'For a control use from with appears or labelChanged. For an image use changed. A match alone does not confirm success.',
  };
  if (read) return {
    ...(!visualOnly && { view: { type: 'string', enum: views, description: 'Omit for controls. Auto can supplement sparse controls with an image. Mixed requests both. Visual returns a guarded frame.' } }),
    from, until,
  };
  const tap = chooser({
    point: { type: 'array', minItems: 2, maxItems: 2, items: coordinate, description: '[x,y] on the 0–999 screen grid.' },
    ...(!visualOnly && {
      ref: { type: 'string', description: 'Node ref such as @e3. Only this control form supports until.' },
      label: controlTarget.label,
    }),
  });
  return { from, tap, maxAgeMs: { ...duration, description: 'Required with point. Use less than the remaining action time.' }, until };
}

function fields(value: unknown, allowed: string[], name: string): Args {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid(`Expected an object for ${name}`);
  for (const [key, field] of Object.entries(value)) {
    if (!allowed.includes(key) || field == null) throw invalid(`Invalid or conflicting field ${name}.${key}`);
  }
  return value as Args;
}

function condition(value: unknown) {
  if (value === undefined) return;
  const { withinMs, ...match } = fields(value, ['changed', 'returned', 'stable', 'appears', 'labelChanged', 'withinMs'], 'until');
  if (Object.keys(match).length !== 1) throw invalid('Specify exactly one wait condition');
  if (withinMs !== undefined && (typeof withinMs !== 'number' || !Number.isInteger(withinMs) || withinMs < 1 || withinMs > duration.maximum)) {
    throw invalid('Invalid until.withinMs');
  }
  if (match.changed === true) return { visual: { waitMs: withinMs ?? duration.maximum }, implicit: true };
  if ('changed' in match || 'returned' in match) {
    const visual = 'changed' in match ? { changeRoi: screenBox(match.changed) } : { waitForReturn: screenBox(match.returned) };
    return { visual: { ...visual, ...(withinMs !== undefined && { waitMs: withinMs }) } };
  }
  const time = withinMs === undefined ? {} : { timeoutMs: withinMs };
  if ('stable' in match) {
    if (match.stable !== true) throw invalid('Expected until.stable to be true');
    return { step: { action: 'wait_stable', ...time } };
  }
  // screen.ts reuses the conditional batch validator for the target and checks the snapshot binding.
  return { step: { action: 'appears' in match ? 'wait_for' : 'wait_change', target: match.appears ?? match.labelChanged, ...time } };
}

function source(id: unknown): string {
  if (typeof id !== 'string' || !id.trim() || id.length > from.maxLength) throw invalid('Use from with the exact observation ID');
  return id;
}

/** Convert once before the ordinary device gates. Never coerce a protected tap into raw coordinates. */
export function normalizeControlInput(name: string, input: Args, delegated = false): Args {
  const read = name === 'device_observe';
  if (!read && name !== 'device_act') return input;
  if (read && 'autoScreenshot' in input) throw invalid('Use view:auto');
  if (read && 'steps' in input) throw invalid('Observation cannot submit steps');
  if (!['view', 'from', 'tap', 'maxAgeMs', 'until'].some(key => key in input)) {
    return read && delegated ? { canvas: true, ...input } : input;
  }
  const { view, from: id, tap, maxAgeMs, until, ...rest } = input;
  const wait = condition(until);
  if (!read && wait?.implicit) throw invalid('Specify the area to watch after a tap');
  const common = delegated ? [...transport, ...progress] : transport;
  if (read) {
    if ('tap' in input || 'maxAgeMs' in input || ('view' in input && !views.includes(view as string))) throw invalid('Invalid observation view or action fields');
    if ('from' in input) source(id);
    if (wait?.step) {
      fields(rest, transport, 'observation');
      if (delegated || view === 'mixed' || view === 'visual') throw invalid('Control waits require a control observation');
      const stable = wait.step.action === 'wait_stable';
      if (stable && id !== undefined) throw invalid('A stability wait does not use from');
      return { ...rest, ...(!stable && { snapshotId: source(id) }), observe: true, steps: [wait.step] };
    }
    if (delegated || view === 'visual' || wait?.visual) {
      fields(rest, [...common, 'pageKey', 'forgetRegion'], 'observation');
      if (view === 'mixed' || view === 'controls' || (wait?.visual && 'waitForReturn' in wait.visual)) throw invalid('Use changed for a visual observation');
      return { ...rest, canvas: true, ...wait?.visual };
    }
    fields(rest, [...transport, 'since', 'annotateRefs'], 'observation');
    if (id !== undefined) throw invalid('Use since for a control diff, or from with a condition');
    if (rest.annotateRefs && view !== 'mixed') throw invalid('Annotated refs require mixed view');
    return { ...rest, ...(view === 'auto' && { autoScreenshot: true }), ...(view === 'mixed' && { includeScreenshot: true }) };
  }
  if ('view' in input) throw invalid('view is only for observation');
  const basis = source(id);
  const target = fields(tap, delegated ? ['point'] : ['point', 'ref', 'label'], 'tap');
  if (Object.keys(target).length !== 1) throw invalid('Specify exactly one tap target');
  if ('point' in target) {
    fields(rest, [...common, 'entryLabel', 'roundLabel', 'exitOnly', 'pageKey', ...(!delegated ? ['roi'] : [])], 'action');
    const point = target.point;
    if (!Array.isArray(point) || point.length !== 2 || wait?.step || maxAgeMs === undefined) throw invalid('Use point [x,y] with maxAgeMs and only visual waits');
    return { ...rest, frameId: basis, maxFrameAgeMs: maxAgeMs, observe: true, steps: [{ action: 'tap', x: point[0], y: point[1] }], ...wait?.visual };
  }
  fields(rest, transport, 'action');
  if ('maxAgeMs' in input || wait?.visual || wait?.step?.action === 'wait_stable') throw invalid('A control tap can wait for a control to appear or change');
  if ('label' in target && (typeof target.label !== 'string' || wait)) throw invalid('Use an exact button label alone, or a ref with a condition');
  const steps = 'label' in target ? [target.label] : [{ action: 'tap', ref: target.ref }, ...(wait?.step ? [wait.step] : [])];
  return { ...rest, snapshotId: basis, observe: true, steps };
}

/** Only the normalizer can add a wait step to a read. Never forward a caller-supplied action. */
export function isControlWait(name: string, normalized: Args): boolean {
  const steps = normalized.steps;
  return name === 'device_observe' && Array.isArray(steps) && steps.length === 1 &&
    ['wait_stable', 'wait_for', 'wait_change'].includes(steps[0]?.action);
}
