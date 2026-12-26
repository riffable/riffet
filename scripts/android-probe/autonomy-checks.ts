/** Target binding, watched-tap verification, and delta observation helpers for the Android autonomy probe. */
import { z } from 'zod';
import { DEVICE_BUDGET } from '../../packages/contracts/src/budgets.js';
import { DeviceStop } from '../probe-android-device.js';
import { observedApp, type TaskScreen as Screen } from '../probe-android-state.js';
import {
  fingerprint,
  grid,
  ref,
  type Adjustment,
  type Plan,
  type ScreenView,
  type Step,
  type Target,
} from './autonomy-schema.js';

export type Launch = { package: string; from?: string; foreground: boolean };

export function targets(view: ScreenView) {
  return function target(id: string, button: boolean): Target | undefined {
    const matches = view.nodes.filter(n => n.ref === id);
    const n = matches[0];
    if (!n?.resourceId || n.lineBreaks?.length || matches.length !== 1 || n.disabled || n.textTruncated || n.editable ||
        (button && !n.clickable) || view.nodes.filter(row => row.resourceId === n.resourceId).length !== 1) return;
    const label = (n.text || n.desc)?.trim();
    if (!label || label.length > DEVICE_BUDGET.screenTargetChars || n.resourceId.length > DEVICE_BUDGET.screenTargetChars) return;
    return { resourceId: n.resourceId, label };
  };
}

// A delta can prove a particular field changed without providing a usable screen.
const readingNode = z.looseObject({
  ref,
  resourceId: z.string().optional(),
  in: ref.optional(),
  text: z.string().optional(),
  desc: z.string().optional(),
  disabled: z.boolean().optional(),
  editable: z.boolean().optional(),
  textTruncated: z.boolean().optional(),
  secret: z.boolean().optional(),
});
const readingDelta = z.object({ added: z.array(readingNode), changed: z.array(readingNode), removed: z.array(ref) });

export function watchTap(next: Extract<Plan['next'], { watch: string }>, screen: Screen, view: ScreenView) {
  const window = observedApp(screen);
  if (!window || new Set([next.ref, next.watch, next.identity]).size !== 3) return;
  const target = targets(view);
  const button = target(next.ref, true);
  const identity = target(next.identity, false);
  const reading = target(next.watch, false);
  if (!button || !identity || !reading) return;
  const unique = (w: typeof window, id: string) => w.nodes.filter(n => n.resourceId === id).length === 1;
  if (![button, identity, reading].every(t => unique(window, t.resourceId))) return;

  const parent = window.nodes.find(n => n.ref === next.identity)?.in;
  const buttonParent = window.nodes.find(n => n.ref === next.ref)?.in;
  if (!parent || (buttonParent && buttonParent !== parent) || window.nodes.find(n => n.ref === next.watch)?.in !== parent) return;
  const fromDelta = (diff: unknown) => {
    const delta = readingDelta.safeParse(diff);
    if (!delta.success) return;
    const { added, changed, removed } = delta.data;
    const touched = [...added, ...changed];
    const refs = [...removed, ...touched.map(n => n.ref)];
    if (new Set(refs).size !== refs.length || refs.includes(next.identity) || refs.includes(parent)) return;
    const known = new Set(screen.windows!.flatMap(w => w.nodes.map(n => n.ref)));
    if (added.some(n => known.has(n.ref)) || removed.some(r => !known.has(r)) || changed.some(n => !known.has(n.ref))) return;
    if (touched.some(n => n.secret || n.resourceId === identity.resourceId ||
        (n.text || n.desc)?.trim() === identity.label || (n.resourceId === reading.resourceId && n.ref !== next.watch))) return;
    const n = changed.find(n => n.ref === next.watch);
    if (n?.resourceId !== reading.resourceId || n.lineBreaks || n.in !== parent || n.disabled || n.editable || n.textTruncated) return;
    return (n.text || n.desc)?.trim();
  };
  const value = (snapshot: Screen, receipt: boolean) => {
    if (snapshot.package !== screen.package || snapshot.secure || snapshot.blocked || snapshot.keyboard ||
        !snapshot.snapshotId || snapshot.snapshotId === screen.snapshotId) return;
    if (receipt && !snapshot.windows && snapshot.base === screen.snapshotId) return fromDelta(snapshot.diff);
    const current = observedApp(snapshot);
    if (!current || current.id !== window.id || snapshot.diff || snapshot.base || current.nodes.some(n => n.secret)) return;
    const owners = current.nodes.filter(n => n.ref === parent);
    if (owners.length !== 1 || !owners[0]?.clickable || owners[0].disabled) return;
    const label = (idRef: string, id: string) => {
      const matches = current.nodes.filter(n => n.ref === idRef);
      const n = matches[0];
      if (matches.length !== 1 || n?.in !== parent || n.resourceId !== id || !unique(current, id) ||
          n.disabled || n.editable || n.textTruncated || n.lineBreaks?.length) return;
      return (n.text || n.desc)?.trim();
    };
    if (label(next.identity, identity.resourceId) !== identity.label ||
        current.nodes.filter(n => (n.text || n.desc)?.trim() === identity.label).length !== 1) return;
    return label(next.watch, reading.resourceId);
  };
  if (window.nodes.filter(n => (n.text || n.desc)?.trim() === identity.label).length !== 1 ||
      !window.nodes.some(n => n.ref === parent && n.clickable && !n.disabled)) return;
  return {
    signature: fingerprint([screen.package, window.id, parent, buttonParent, button, identity, reading]),
    wait: { action: 'wait_change', target: { resourceId: reading.resourceId } },
    read(snapshot: Screen, receipt = false) {
      const changed = value(snapshot, receipt);
      if (!changed || changed === reading.label) throw new DeviceStop('SCREEN_CHANGED', 'Unconfirmed reading');
      return changed;
    },
  };
}

export function adjustment(next: Extract<Plan['next'], { action: 'adjust' }>, view: ScreenView): Step | undefined {
  if (view.truncated !== false || next.identity === next.reading) return;
  const target = targets(view);
  const guard = target(next.identity, false);
  const reading = target(next.reading, false);
  if (!guard || !reading) return;
  const steps: Adjustment[] = [{ action: 'wait_for', target: reading }];
  let previous = reading.label;
  for (const { ref: tapRef, after } of next.taps) {
    const button = target(tapRef, true);
    if (!button || tapRef === next.identity || tapRef === next.reading || after === previous) return;
    steps.push(
      { action: 'tap_when', target: button, guard },
      { action: 'wait_for', target: { resourceId: reading.resourceId, label: after } },
    );
    previous = after;
  }
  return { action: 'adjust', steps };
}

export function blankInput(screen: Screen) {
  const nodes = observedApp(screen)?.nodes;
  const fields = nodes?.filter(n => n.editable);
  const field = fields?.[0];
  if (!nodes || !fields || fields.length !== 1 || !field?.ref || !field.resourceId || !field.clickable ||
      field.focused || field.text || field.disabled || field.secret || field.textTruncated || screen.diff || screen.base ||
      nodes.filter(n => n.resourceId === field.resourceId || n.ref === field.ref).length !== 1) return;
  return field.ref;
}

// Check uniqueness before filtering out disabled controls and their parents from the model view.
export function textInputs(screen: Screen, view: ScreenView, focusForType?: string) {
  const fields = view.nodes.filter(n => n.editable && n.ref);
  if (!fields.length) return;
  const windows = screen.windows?.filter(w => w.active || (w.type !== 'system' && w.type !== 'ime'));
  const app = windows?.length === 1 && windows[0]?.type === 'app' ? windows[0] : undefined;
  return fields.map(n => {
    const idRef = n.ref!;
    if (!app || app.truncated !== false || n.disabled || n.textTruncated) return { ref: idRef, type: 'unsupported: incomplete or blocked' };
    if (!n.resourceId) return { ref: idRef, type: 'unsupported: no resource ID' };
    if (app.nodes.filter(m => m.ref === idRef || m.resourceId === n.resourceId).length !== 1) {
      return { ref: idRef, type: 'unsupported: ambiguous field' };
    }
    return { ref: idRef, type: n.focused || idRef === focusForType ? 'ready' : 'focus first' };
  });
}

export function bindStep(
  next: Plan['next'],
  view: ScreenView,
  hasImage: boolean,
  inputs?: ReturnType<typeof textInputs>,
): { rejected: string } | { step: Step } {
  if (next.action === 'adjust') {
    const step = adjustment(next, view);
    return step ? { step } : { rejected: 'USE_SINGLE_STEP' };
  }
  if (next.action === 'point') {
    if (!hasImage) return { rejected: 'PICTURE_REQUIRED' };
    const hits = view.nodes.filter(n => {
      const [l, t, r, b] = n.bounds;
      return n.clickable && !n.disabled && !n.textTruncated && l <= next.x && next.x < r && t <= next.y && next.y < b;
    });
    if (hits.length !== 1 || !hits[0]?.ref || view.truncated !== false) return { rejected: 'NO_UNIQUE_CONTROL' };
    return { step: { action: 'tap', ref: hits[0].ref } };
  }
  if (next.action === 'back') return { step: { action: 'back' } };
  if (next.action === 'launch') return { step: next };
  if (!('ref' in next)) return { rejected: 'INVALID_PLAN' };
  const matches = view.nodes.filter(n => n.ref === next.ref);
  const n = matches[0];
  if (matches.length !== 1 || !n || n.disabled || n.textTruncated) return { rejected: 'RECHECK_TARGET' };
  if (next.action === 'watch') {
    if (view.truncated !== false || !n.resourceId || n.editable || !(n.text || n.desc) ||
        view.nodes.filter(row => row.resourceId === n.resourceId).length !== 1) return { rejected: 'NO_UNIQUE_VALUE' };
    return { step: { action: 'wait_change', target: { resourceId: n.resourceId } } };
  }
  if (next.action === 'type') {
    const input = inputs?.find(i => i.ref === next.ref);
    if (!input || !n.resourceId) return { rejected: 'NEED_VERIFIABLE_INPUT' };
    if (input.type !== 'ready') return { rejected: input.type === 'focus first' ? 'FOCUS_REQUIRED' : 'NEED_VERIFIABLE_INPUT' };
    return { step: { action: 'type_when', target: { resourceId: n.resourceId, focused: true }, text: next.text } };
  }
  if (next.action === 'scroll') {
    if (!n.scrollable || view.nodes.filter(node => node.scrollable).length !== 1) return { rejected: 'AMBIGUOUS_SCROLL' };
  } else if (!n.clickable) return { rejected: 'RECHECK_TARGET' };
  // Keep the read-only expectation out of the write identity and the tap sent to the phone.
  return { step: next.action === 'tap' ? { action: 'tap', ref: next.ref } : next };
}

// A delta has no window membership or ordering. Reuse only replacements of known refs.
const replacements = z.object({
  added: z.array(z.never()).length(0),
  removed: z.array(z.never()).length(0),
  changed: z.array(z.looseObject({ ref, bounds: z.tuple([grid, grid, grid, grid]) })),
});

export function nextObservation(before: Screen, receipt: Screen, expected?: string, allowPreview = false): Screen | undefined {
  const after = receipt.observation;
  if (!after?.snapshotId || after.keyboard || after.snapshotId === before.snapshotId || after.package !== before.package ||
      (receipt.snapshotId && after.snapshotId !== receipt.snapshotId)) return;
  const window = observedApp(before);
  if (!window || !before.windows) return;
  if (after.windows) {
    const current = observedApp(after);
    if (!current || after.diff || after.base) return;
    if (current.id !== window.id) {
      if ((!expected && !allowPreview) || receipt.package !== before.package || receipt.snapshotId !== after.snapshotId) return;
      if (expected) {
        const matches = current.nodes.filter(n => (n.text || n.desc) === expected);
        if (matches.length !== 1 || matches[0]!.textTruncated || matches[0]!.disabled) return;
      }
    }
    return after;
  }
  if (after.base !== before.snapshotId) return;
  const delta = replacements.safeParse(after.diff);
  if (!delta.success) return;
  const changed = new Map(delta.data.changed.map(n => [n.ref, n]));
  if (changed.size !== delta.data.changed.length) return;
  const matched = new Set<string>();
  const windows = [];
  for (const w of before.windows) {
    const nodes = w.nodes.slice();
    for (const [i, node] of nodes.entries()) {
      if (!node.ref || !changed.has(node.ref)) continue;
      if (matched.has(node.ref)) return;
      matched.add(node.ref);
      nodes[i] = changed.get(node.ref)!;
    }
    windows.push({ ...w, nodes });
  }
  if (matched.size !== changed.size) return;
  return { ...after, base: undefined, diff: undefined, windows };
}

export function launchObserved(screen: Screen, launch: Launch) {
  return screen.package === launch.package && !!screen.snapshotId && screen.snapshotId !== launch.from &&
    !screen.diff && !screen.base && !screen.blocked && !screen.secure && !!observedApp(screen) &&
    !screen.windows?.some(w => w.nodes.some(n => n.secret));
}
