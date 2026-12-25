/** Evidence belongs to one task. A ref or screenshot from an earlier screen is never executable. */
import type { ProbeDevice } from './probe-android-device.js';

export type TaskScreen = NonNullable<Awaited<ReturnType<ProbeDevice['request']>>['structuredContent']>['result'];
type Reading = { resourceId?: string; text?: string; desc?: string; checked?: boolean; selected?: boolean };
type Checkpoint = { round: number; package: string; source: string; readings: Reading[] };

export class TaskEvidence {
  private readonly entries = new Map<string, Checkpoint>();

  remember(screen: TaskScreen, refs: string[], round: number): boolean {
    const windows = screen.windows?.filter(w => w.active && w.type === 'app' && w.package === screen.package);
    const window = windows?.[0];
    if (!screen.package || !window || windows?.length !== 1 || window.truncated !== false) return false;
    const readings: Reading[] = [];
    for (const ref of new Set(refs)) {
      const matches = window.nodes.filter(n => n.ref === ref);
      const n = matches[0];
      // Do not preserve field contents, input hints or clipped labels as evidence.
      if (matches.length !== 1 || !n || n.editable || n.secret || n.textTruncated ||
          (!n.text && !n.desc && n.checked === undefined && n.selected === undefined) ||
          (n.text?.length ?? 0) > 300 || (n.desc?.length ?? 0) > 300) return false;
      const { resourceId, text, desc, checked, selected } = n;
      readings.push({ resourceId, text, desc, checked, selected });
    }
    if (!readings.length) return false;
    this.put('screen:' + round, { round, package: screen.package, source: 'screen', readings });
    return true;
  }

  application(pkg: string, round: number, app?: { app: string; versionName?: string; installerPackage?: string }) {
    const readings = app ? [
      { resourceId: 'launcher', text: app.app },
      ...(app.versionName ? [{ resourceId: 'versionName', text: app.versionName }] : []),
      ...(app.installerPackage ? [{ resourceId: 'installerPackage', text: app.installerPackage }] : []),
    ] : [];
    this.put('app:' + pkg, { round, package: pkg, source: app ? 'launcher' : 'unknown', readings });
  }

  private put(key: string, entry: Checkpoint) {
    this.entries.delete(key);
    this.entries.set(key, entry);
    if (this.entries.size > 12) this.entries.delete(this.entries.keys().next().value!);
  }

  get history() { return Array.from(this.entries.values()); }
  clear() { this.entries.clear(); }
}

// Without a resource id, require two complete, independent text fields in every matching row.
// The detail can reuse the window and even the row refs for unrelated toolbar controls.
function bindTextPair(screen: TaskScreen, list: NonNullable<ReturnType<typeof observedApp>>, titleRef: string, parent: string) {
  const owner = list.nodes.find(n => n.ref === parent);
  if (!owner?.role || owner.resourceId) return;
  type Node = (typeof list.nodes)[number];
  const passive = (n: Node) => n.role === 'textview' && n.ref && n.text?.trim() && !n.clickable &&
    !n.editable && !n.disabled && !n.textTruncated && !n.lineBreaks?.length;
  const unique = (nodes: Node[], field: Node) => !nodes.some(n => n !== field &&
    (n.ref === field.ref || n.text === field.text || n.desc === field.text));
  const rows = list.nodes.filter(n => n.ref && n.role === owner.role &&
    list.nodes.some(child => child.in === n.ref && child.role === 'textview'));
  if (rows.length < 2) return;
  const labels = new Set<string>();
  let pair: string[] | undefined;
  for (const row of rows) {
    if (!row.clickable || row.in || row.text || row.desc || row.resourceId || row.editable || row.disabled ||
        row.textTruncated || list.nodes.some(n => n !== row && n.ref === row.ref)) return;
    const fields = list.nodes.filter(n => n.in === row.ref);
    if (fields.length !== 2 || fields.some(n => !passive(n) || n.resourceId || !unique(list.nodes, n))) return;
    for (const n of fields) labels.add(n.text!);
    if (row === owner && fields[0]!.ref === titleRef) pair = fields.map(n => n.text!);
  }
  if (!pair) return;
  const expected = pair;
  const detailWindow = (page: TaskScreen) => {
    const w = itemWindow(page);
    if (!w || page.package !== screen.package || page.snapshotId === screen.snapshotId ||
        w.nodes.some(n => n.editable || (n.role === 'textview' && n.in) || (n.desc && labels.has(n.desc)) ||
          (n.text && labels.has(n.text) && !expected.includes(n.text)))) return;
    return w;
  };
  return {
    parent,
    source: [screen.package, list, titleRef],
    // A screen quote describes displayed text only. It cannot satisfy detail() or authorize a gesture.
    quote(a: TaskScreen, b: TaskScreen, title: string, anchor: string, position: 'start' | 'anywhere') {
      if (title !== expected[0] || !anchor.trim() || a.snapshotId === b.snapshotId) return;
      const read = (page: TaskScreen) => {
        const w = detailWindow(page);
        if (!w) return;
        const heading = w.nodes.find(n => n.text === title);
        if (!heading || !passive(heading) || heading.in || !unique(w.nodes, heading)) return;
        const bodies = w.nodes.filter(n => n.text?.startsWith(expected[1]!));
        const body = bodies[0];
        if (bodies.length !== 1 || !body || body === heading || body.in || body.role !== 'textview' ||
            body.clickable || body.disabled || !body.ref || !unique(w.nodes, body)) return;
        const matchesAnchor = (value?: string) => position === 'start' ? value?.startsWith(anchor) : value?.includes(anchor);
        const matches = w.nodes.filter(n => matchesAnchor(n.text) || matchesAnchor(n.desc));
        const field = matches[0];
        if (matches.length !== 1 || !field || field === heading || !field.text || !matchesAnchor(field.text) ||
            !passive(field) || field.in || !unique(w.nodes, field)) return;
        return { text: field.text, frame: [w.id, w.title, w.nodes.map(n => ({ ...n, bounds: undefined }))] };
      };
      const first = read(a);
      const last = first && read(b);
      if (first && last && JSON.stringify(first.frame) === JSON.stringify(last.frame)) return last.text;
    },
    detail(after: TaskScreen) {
      const w = detailWindow(after);
      if (!w || w.nodes.some(n => n.textTruncated)) return;
      const evidence = [];
      for (const text of expected) {
        const field = w.nodes.find(n => n.text === text);
        if (!field || !passive(field) || field.in || !unique(w.nodes, field)) return;
        evidence.push([field.ref, text]);
      }
      return [w.id, evidence];
    },
  };
}

/** A visible row can be identified by a title even when its clickable owner has no resource id. */
export function bindListItem(screen: TaskScreen, titleRef: string) {
  const list = itemWindow(screen);
  if (!list) return;
  const title = list.nodes.find(n => n.ref === titleRef);
  if (!title?.text || list.nodes.filter(n => n.ref === titleRef).length !== 1) return;
  if (!title.resourceId) return title.in ? bindTextPair(screen, list, titleRef, title.in) : undefined;
  // When the planner names the clickable row itself, require two explicit lines.
  const combined = title.clickable === true;
  const parent = combined ? titleRef : title.in;
  if (!parent || (combined && title.in)) return;
  const rows = list.nodes.filter(n => n.resourceId === title.resourceId);
  const ownerRef = (n: typeof title) => combined ? n.ref : n.in;
  if (rows.length < 2 || new Set(rows.map(ownerRef)).size !== rows.length) return;
  const headings: string[] = [];
  for (const n of rows) {
    if (!n.text?.trim() || n.editable || n.disabled || n.textTruncated) return;
    const owners = list.nodes.filter(x => x.ref === ownerRef(n));
    const owner = owners[0];
    if (owners.length !== 1 || !owner?.clickable || owner.disabled || owner.editable || owner.textTruncated) return;
    if (combined) {
      const at = n.lineBreaks?.[0];
      if (!n.ref || n.in || !n.clickable || n.lineBreaks?.length !== 1 || at === undefined ||
          !Number.isInteger(at) || at <= 0 || at >= n.text.length - 1 || n.text[at] !== ' ') return;
      headings.push(n.text.slice(0, at));
    } else {
      if (!n.in || n.lineBreaks?.length) return;
      headings.push(n.text);
    }
  }
  const label = headings[rows.indexOf(title)]!;
  if (headings.filter(h => h === label).length !== 1 ||
      list.nodes.some(n => n !== title && (n.text === label || n.desc === label))) return;
  const names = new Set(headings);
  const row = list.nodes.filter(n => n.ref === parent || n.in === parent);
  if (row.some(n => n.disabled || n.textTruncated)) return;
  // The second line must be independently visible in the detail, never inferred from spaces.
  const other = combined ? [title.text.slice(label.length + 1)] : row.filter(n =>
    n.in === parent && n.text?.trim() && !n.editable && !n.clickable && !n.lineBreaks?.length &&
    n.resourceId && n.resourceId !== title.resourceId &&
    list.nodes.filter(x => x.text === n.text || x.desc === n.text).length === 1).map(n => n.text!);
  if (combined && (row.length !== 1 || names.has(other[0]!))) return;
  return {
    parent,
    source: [screen.package, list.id, list.title, titleRef, row, other, rows.map(n => [ownerRef(n), n.text, n.lineBreaks])],
    detail(after: TaskScreen) {
      const w = itemWindow(after);
      if (!w || after.package !== screen.package || after.snapshotId === screen.snapshotId) return;
      if (w.nodes.some(n => (n.resourceId === title.resourceId && (combined || n.in)) ||
          (n.desc && names.has(n.desc) && n.desc !== label))) return;
      const matches = w.nodes.filter(n => n.text && names.has(n.text));
      const item = matches[0];
      if (matches.length !== 1 || !item?.ref || item.text !== label || item.disabled || item.textTruncated || item.lineBreaks?.length || item.in ||
          w.nodes.filter(n => n.ref === item.ref).length !== 1) return;
      const inputs = w.nodes.filter(n => n.editable);
      if (!item.editable) {
        if (item.clickable || w.id === list.id || inputs.length) return;
        // A shared timestamp alone cannot corroborate a row with different content.
        const evidence = w.nodes.filter(n => n.text && other.includes(n.text));
        if (evidence.length !== other.length || new Set(evidence.map(n => n.text)).size !== other.length ||
            evidence.some(n => !n.ref || n.disabled || n.textTruncated || n.lineBreaks?.length || n.in || n.clickable)) return;
        return [w.id, item.ref, label, evidence.map(n => [n.ref, n.text])];
      }
      // A third field (for example a date) cannot stand in for the content.
      if (inputs.length !== 2) return;
      const fields = w.nodes.filter(n => n.text && other.includes(n.text));
      const body = fields[0];
      if (fields.length !== 1 || !body?.ref || !body.editable || body.disabled || body.textTruncated ||
          body.ref === item.ref || w.nodes.filter(n => n.ref === body.ref).length !== 1) return;
      return [w.id, item.ref, label, body.ref, body.text];
    },
  };
}

export function observedApp(screen: TaskScreen) {
  if (screen.keyboard) return;
  const windows = screen.windows?.filter(w => w.type !== 'system' || w.active);
  const window = windows?.[0];
  if (windows?.length === 1 && window?.type === 'app' && window.active && window.package === screen.package &&
      window.id !== undefined && window.truncated === false) return window;
}

function itemWindow(screen: TaskScreen) {
  if (!screen.package || !screen.snapshotId || screen.secure || screen.blocked || screen.diff || screen.base ||
      screen.windows?.some(w => w.nodes.some(n => n.secret))) return;
  return observedApp(screen);
}
