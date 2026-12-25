/** Structural evidence for the read-only probe. Only the reviewed entry points below can be tapped. */
import { calculator, settings, type NavigationStep, type ObservedPage } from './probe-android-device.js';

type ScreenNode = ObservedPage['nodes'][number];

export const sections = ['Display & brightness', 'Sound & vibration', 'Home screen & Lock screen', 'Notifications & status bar'];

type Reading = {
  kind: 'read'; label: string; source: 'checked' | 'summary' | 'assignment'; value: string;
  ref: string; row: string; title: string;
};
export type Option = Reading | { kind: 'open' | 'scroll'; label: string; step: NavigationStep };

function reading(row: string, children: ScreenNode[]): Reading | undefined {
  const texts = children.filter(n => n.text);
  const [title, value] = texts;
  if (!title?.text || !title.ref) return;
  const base = { kind: 'read' as const, label: title.text, title: title.ref, row };
  const switches = children.filter(n => n.checked !== undefined);
  if (switches.length) {
    const [toggle] = switches;
    if (switches.length !== 1 || !toggle.ref || (toggle !== title &&
        !(title.resourceId === 'title' && (toggle.role === 'switch' || toggle.resourceId === 'switch_widget')))) return;
    return { ...base, source: 'checked', ref: toggle.ref, value: toggle.checked ? 'on' : 'off' };
  }
  if (texts.length !== 2 || !value?.ref || !value.text || !value.resourceId) return;
  // Some Android preference rows expose the selected value separately from their description.
  if (title.resourceId === 'title' && value.resourceId === 'assignment') {
    return { ...base, source: 'assignment', ref: value.ref, value: value.text };
  }
  if ((title.resourceId === 'title' && value.resourceId === 'summary') ||
      title.resourceId === value.resourceId + '_label') {
    return { ...base, source: 'summary', ref: value.ref, value: value.text };
  }
}

function entry(pkg: string, control: ScreenNode, children: ScreenNode[]) {
  if (children.some(n => n.checked !== undefined || n.clickable)) return;
  const texts = children.filter(n => n.text);
  const label = control.desc || control.text || (texts.length === 1 ? texts[0]?.text : undefined);
  // This offline app's overflow button has no accessibility description. Keep the ID scoped
  // to the reviewed package. Never infer permission from an unlabeled button's position.
  if (!label && pkg === calculator && !children.length && control.resourceId === 'menuButton') return 'More options';
  if (!label) return;
  if (pkg === settings) {
    if (control.desc === 'Navigate up') return label;
    if (texts.length === 1 && texts[0].resourceId === 'title' && texts[0].text === label &&
        sections.includes(label)) return label;
  } else {
    if (control.desc === 'More options') return label;
    if (label === 'Settings' && texts.length === 1 && texts[0].resourceId === 'title') return label;
  }
}

export function optionsFor(pkg: string, page: ObservedPage): Option[] {
  if (page.truncated) return [];
  const result: Option[] = [];
  const rows = new Map<string, ScreenNode[]>();
  for (const node of page.nodes) {
    if (!node.in) continue;
    const children = rows.get(node.in) ?? [];
    children.push(node);
    rows.set(node.in, children);
  }
  for (const control of page.nodes) {
    const ref = control.ref;
    if (!ref || !control.clickable || control.editable || control.checked !== undefined || control.textTruncated) continue;
    const children = rows.get(ref) ?? [];
    if (children.some(n => n.editable || n.secret || n.disabled || n.textTruncated)) continue;
    const field = reading(ref, children);
    if (field) result.push(field);
    const label = entry(pkg, control, children);
    if (label) result.push({ kind: 'open', label, step: { action: 'tap', ref } });
  }
  const lists = page.nodes.filter(n => n.scrollable);
  if (result.some(o => o.kind === 'read') && lists.length === 1 && lists[0].ref) {
    for (const direction of ['down', 'up'] as const) {
      result.push({ kind: 'scroll', label: direction, step: { action: 'scroll', direction, ref: lists[0].ref } });
    }
  }
  return result.filter(o => result.filter(x => x.label === o.label && x.kind === o.kind).length === 1);
}

// A prediction has no refs. It can only select a unique field or a permitted entry on this page.
export function matchPreference(options: Option[], labels: string[], section: string | null) {
  const matches = options.filter(o => o.kind === 'read' && labels.some(label => label.toLowerCase() === o.label.toLowerCase()));
  if (matches.length) return matches.length === 1 ? matches[0] : undefined;
  const entries = options.filter(o => o.kind === 'open' &&
    (o.label === 'More options' || o.label === 'Settings' || (sections.includes(o.label) && o.label === section)));
  if (entries.length === 1) return entries[0];
}
