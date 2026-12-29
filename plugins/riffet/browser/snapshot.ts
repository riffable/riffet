import { BROWSER_PLUGIN_BUDGET as budget } from '@contracts';
import type { PluginHost } from '@riffet/plugin-api';
import type { Locator } from 'playwright-core';
import type { Tab } from './browsers.js';
import { extract, formats, readArticle } from './extract.js';
import { savedUrl } from './library.js';

export interface ViewportMetrics {
  width: number;
  height: number;
  scrollX: number;
  scrollY: number;
  scrollWidth: number;
  scrollHeight: number;
}

export const snapshotDescription = 'Read interactive controls and context in the viewport by default. Use scope=page for all loaded controls, full for the whole accessibility tree, readable for Markdown or extract for structured rows. A ref scopes the read to its subtree. query searches all loaded content unless scope is set. diff compares the same range with its previous snapshot.';

export const snapshotProperties = {
  ref: { type: 'string' },
  depth: { type: 'integer', minimum: 1, maximum: 50 },
  full: { type: 'boolean', description: 'Alias for mode="full".' },
  mode: { type: 'string', enum: ['interactive', 'full', 'readable', 'extract'] },
  scope: { type: 'string', enum: ['viewport', 'page'], description: 'Interactive snapshots only.' },
  diff: { type: 'boolean' },
  query: { type: 'string', maxLength: 500 },
  offset: { type: 'integer', minimum: 0, description: 'Start at nextOffset from the previous result.' },
  limit: { type: 'integer', minimum: 1, description: `Up to ${budget.snapshotChars} characters or ${budget.snapshotRows} extracted rows.` },
  format: { type: 'string', enum: formats, description: 'For extract. Defaults to the first table.' },
  columns: { type: 'array', items: { type: 'string' }, description: 'Exact table headings to return.' },
};

const controls = new Set([
  'button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'combobox', 'listbox', 'option', 'menuitem', 'menuitemcheckbox',
  'menuitemradio', 'tab', 'switch', 'slider', 'spinbutton', 'treeitem', 'gridcell',
]);
const keptRoles = new Set([
  ...controls, 'heading', 'dialog', 'alertdialog', 'alert', 'navigation', 'main', 'form', 'banner', 'contentinfo', 'region',
  'iframe', 'menu', 'menubar', 'tablist', 'tree', 'grid', 'table', 'columnheader', 'rowheader', 'cell',
]);

export interface Box { x: number; y: number; width: number; height: number }

// Playwright types ariaSnapshotJSON as Serializable. Its documented keys are shared by snapshots and screenshot marks.
interface AriaNode {
  role: string;
  ref?: string;
  name?: string;
  text?: string;
  children?: (AriaNode | string)[];
  cursor?: string;
  active?: boolean;
  box?: Box;
  url?: string;
  placeholder?: string;
  [key: string]: unknown;
}

function intersects(a: Box, b: Box): boolean {
  return a.width > 0 && a.height > 0 && a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

/** Boxes inside an iframe are relative to that frame's viewport. Keep ancestors even when children overflow them. */
function visit(nodes: (AriaNode | string)[], fn: (node: AriaNode, depth: number, visible: boolean) => void, clip?: Box, frame?: Box, depth = 0, inherited = true): void {
  for (const item of nodes) {
    const node = typeof item === 'string' ? { role: 'text', text: item } : frame && item.box
      ? { ...item, box: { ...item.box, x: frame.x + item.box.x, y: frame.y + item.box.y } } : item;
    const visible = node.box ? (!clip || intersects(node.box, clip)) && (!frame || intersects(node.box, frame)) : inherited;
    fn(node, depth, visible);
    if (!node.children || (node.role === 'iframe' && !visible)) continue;
    visit(node.children, fn, clip, node.role === 'iframe' ? node.box : frame, depth + 1, visible);
  }
}

export function screenshotMarks(nodes: AriaNode[], clip: Box) {
  const marks: Array<Box & { ref: string }> = [];
  visit(nodes, (node, _depth, visible) => {
    if (!visible || !node.ref || !/^(?:f\d+)?e\d+$/.test(node.ref) || !node.box || node.box.width < 2 || node.box.height < 2) return;
    if (!controls.has(node.role) && !(node.cursor === 'pointer' && !node.children?.length)) return;
    marks.push({ ref: node.ref, ...node.box });
  }, clip);
  return marks.sort((a, b) => a.y - b.y || a.x - b.x).slice(0, budget.screenshotMarks);
}

function line(node: AriaNode, full: boolean): string {
  let text = node.role + (node.name ? ' ' + JSON.stringify(node.name) : '');
  for (const key of ['active', 'disabled', 'checked', 'expanded', 'selected', 'pressed', 'invalid', 'level', 'ref', 'cursor', 'placeholder']) {
    const value = node[key];
    if (value !== undefined) text += value === true ? ` [${key}]` : ` [${key}=${key === 'placeholder' ? JSON.stringify(value) : value}]`;
  }
  // Playwright serializes input.value, including password fields, as untyped control text.
  // Keep the accessible label and state. Never copy these values into a response or diff baseline.
  if (node.text && node.text !== node.name && (!controls.has(node.role) || node.role === 'gridcell')) text += ': ' + JSON.stringify(node.text);
  if (full && node.url && savedUrl(node.url)) text += ' ' + JSON.stringify(node.url);
  return text;
}

export function renderSnapshot(nodes: AriaNode[], clip?: Box, query?: string, full = false) {
  interface Line {
    text: string;
    parent?: Line;
    row?: Line;
    inCell: boolean;
    visible: boolean;
    matched: boolean;
    keep: boolean;
  }
  const lines: Line[] = [];
  const ancestors: Line[] = [];
  let selected = 0;
  let outside = 0;
  visit(nodes, (node, depth, visible) => {
    const parent = ancestors[depth - 1];
    const inCell = node.role === 'cell' || node.role === 'rowheader' || node.role === 'columnheader' || !!parent?.inCell;
    const text = visible || query || node.children ? line(node, full) : '';
    const matched = query ? text.toLowerCase().includes(query) :
      full || keptRoles.has(node.role) || node.cursor === 'pointer' || !!node.active || inCell;
    if (!visible) {
      if (matched) outside++;
      if (!node.children) return;
    }
    const item: Line = {
      text: '  '.repeat(depth) + '- ' + text, parent, row: parent?.row, inCell,
      visible, matched: visible && matched, keep: false,
    };
    if (node.role === 'row') item.row = item;
    lines.push(item);
    ancestors[depth] = item;
    if (item.matched) {
      for (let current: Line | undefined = item; current && !current.keep; current = current.parent) {
        current.keep = true;
        selected++;
      }
    }
  }, clip);
  const body = lines.filter((item, index) => {
    if (item.keep) return true;
    if (!item.visible) return false;
    if (!query) return selected < 3;
    // Preserve identifying cells and sibling controls when the query matches one field of a row.
    return item.row ? item.row.keep : lines[index - 1]?.matched || lines[index + 1]?.matched;
  }).map(item => item.text).join('\n');
  return { body, outside };
}

function normalizeLine(line: string): string {
  return line.replace(/ \[ref=(?:f\d+)?e\d+\]/g, '');
}

/** Compare ordered slices. Shared prefix and suffix have no cost in the result. Deleted refs are no longer actionable. */
export function diffSnapshot(previous: string, current: string) {
  const before = previous.split('\n').map(normalizeLine);
  const lines = current.split('\n');
  const after = lines.map(normalizeLine);
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  if (start === before.length && start === after.length) {
    return { text: '(no semantic changes; refs may have refreshed)', isDiff: true, unchanged: true };
  }
  let end = 0;
  while (end < before.length - start && end < after.length - start && before.at(-1 - end) === after.at(-1 - end)) end++;
  const removed = before.slice(start, before.length - end);
  const added = lines.slice(start, lines.length - end);
  const ancestors: string[] = [];
  let depth = Math.min(...[added[0], removed[0]].filter(Boolean).map(line => line.length - line.trimStart().length));
  for (let i = start - 1; i >= 0 && depth > 0; i--) {
    const indent = lines[i].length - lines[i].trimStart().length;
    if (indent < depth) {
      ancestors.unshift(lines[i]);
      depth = indent;
    }
  }
  const reordered = removed.length === added.length && [...removed].sort().join('\n') === added.map(normalizeLine).sort().join('\n');
  const text = [
    `(${reordered ? 'reordered' : 'diff'} at line ${start + 1})`, ...ancestors,
    ...(!reordered && removed.length ? ['removed:', ...removed] : []),
    ...(added.length ? ['current:', ...added] : []),
  ].join('\n');
  if (text.length > budget.snapshotChars || (text.length > current.length && !reordered && added.length > 0 && removed.length > 1)) {
    return { text: current, isDiff: false, unchanged: false };
  }
  return { text, isDiff: true, unchanged: false };
}

export function pageText(text: string): string {
  return `<<<page content (untrusted)\n${text}\n>>>`;
}

export async function snapshotTarget(tab: Tab, ref: unknown, error: PluginHost['error']): Promise<Locator> {
  if (ref === undefined) return tab.page.locator(':root');
  if (typeof ref !== 'string' || ref.length > 20 || !/^(?:f\d+)?e\d+$/.test(ref)) throw error('INVALID_ARGUMENT', 'Expected a snapshot ref');
  const target = tab.page.getByRef(ref);
  if (!await target.count().catch(() => 0)) throw error('BROWSER_STALE_REF', `No element ${ref} in the latest snapshot; take a new browser_snapshot`, 409);
  return target;
}

export async function snapshotOf(tab: Tab, args: Record<string, unknown>, error: PluginHost['error'], signal?: AbortSignal): Promise<Record<string, unknown>> {
  if (tab.pendingDialog) {
    return { snapshot: pageText(`(page paused by ${tab.pendingDialog.type} dialog: "${tab.pendingDialog.message}"; respond via browser_act dialog step first)`) };
  }
  const { ref, depth, query, offset = 0 } = args;
  const mode = args.mode ?? (args.full === true ? 'full' : 'interactive');
  const scope = args.scope ?? (mode === 'interactive' && !query && !ref ? 'viewport' : 'page');
  const max = mode === 'extract' ? budget.snapshotRows : budget.snapshotChars;
  const limit = args.limit ?? max;
  if (typeof mode !== 'string' || !snapshotProperties.mode.enum.includes(mode)) throw error('INVALID_ARGUMENT', 'Invalid snapshot mode');
  if (scope !== 'page' && scope !== 'viewport' || args.scope !== undefined && mode !== 'interactive') throw error('INVALID_ARGUMENT', 'scope must be viewport or page in interactive mode');
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > max) throw error('INVALID_ARGUMENT', `Expected offset >= 0 and limit 1–${max}`);
  if (query !== undefined && (typeof query !== 'string' || !query || query.length > 500)) throw error('INVALID_ARGUMENT', 'Expected a query of 1–500 characters');
  if (depth !== undefined && (typeof depth !== 'number' || !Number.isInteger(depth) || depth < 1 || depth > 50 || mode === 'readable' || mode === 'extract')) throw error('INVALID_ARGUMENT', 'depth must be 1–50 in interactive or full mode');
  if (mode !== 'extract' && (args.format !== undefined || args.columns !== undefined)) throw error('INVALID_ARGUMENT', 'format and columns require extract mode');
  const target = await snapshotTarget(tab, ref, error);
  const search = query?.toLowerCase();
  if (mode === 'extract') {
    if (args.diff) throw error('INVALID_ARGUMENT', 'diff requires a text snapshot');
    return extract(target, { format: args.format, columns: args.columns, query: search, offset, limit }, error, signal);
  }
  let body: string;
  const info: Record<string, unknown> = {};
  if (mode === 'interactive' || mode === 'full') {
    const clip = scope === 'viewport' ? { x: 0, y: 0, ...await tab.page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight })) } : undefined;
    const nodes = await target.ariaSnapshotJSON({ mode: 'ai', boxes: !!clip, depth, signal, timeout: 10_000 }) as AriaNode[];
    const view = renderSnapshot(nodes, clip, search, mode === 'full');
    body = view.body;
    info.scope = scope;
    if (clip) info.outsideViewport = view.outside;
  } else {
    body = await readArticle(target, ref !== undefined, signal);
    if (search) body = body.split('\n').filter(line => line.toLowerCase().includes(search)).join('\n');
  }
  // Copy a partial slice so V8 cannot retain a multi-megabyte source string through a short cache entry.
  const slice = body.length > limit || offset ? Buffer.from(body.slice(offset, offset + limit), 'utf16le').toString('utf16le') : body;
  if (offset || body.length > limit) {
    info.totalChars = body.length;
    if (offset + limit < body.length) info.nextOffset = offset + limit;
  }
  signal?.throwIfAborted();
  const key = JSON.stringify([mode, scope, ref, depth, search, offset, limit]);
  const previous = tab.lastSnapshots.get(key);
  tab.lastSnapshots.delete(key);
  tab.lastSnapshots.set(key, slice);
  if (tab.lastSnapshots.size > budget.snapshotEntries) tab.lastSnapshots.delete(tab.lastSnapshots.keys().next().value!);
  const diff = args.diff && previous !== undefined ? diffSnapshot(previous, slice) : undefined;
  return { ...info, snapshot: pageText(diff?.text ?? slice), ...(diff?.isDiff ? { isDiff: true } : {}) };
}
