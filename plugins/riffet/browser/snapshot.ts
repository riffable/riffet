// The page as the agent reads it: Playwright's AI-mode aria snapshot (`[ref=eN]` on each node), trimmed by default to
// what can be acted on and what gives it structure, plus incremental diffing and viewport/dialog metadata. Pure text
// processing (no Node or Playwright dependency).

const INTERACTIVE_ROLES = new Set([
  'button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'combobox', 'listbox', 'option', 'menuitem', 'menuitemcheckbox',
  'menuitemradio', 'tab', 'switch', 'slider', 'spinbutton', 'treeitem', 'gridcell',
]);

const CONTAINER_ROLES = new Set([
  'document', 'generic', 'main', 'navigation', 'banner', 'contentinfo', 'region', 'form', 'dialog', 'alertdialog', 'list', 'table', 'grid', 'tree', 'tablist', 'menu', 'menubar', 'heading', 'iframe',
]);

const KEPT_ROLES = new Set([
  ...INTERACTIVE_ROLES,
  'columnheader',
  // Where things are.
  'heading', 'dialog', 'alertdialog', 'alert', 'navigation', 'main', 'form', 'banner', 'contentinfo', 'region', 'iframe', 'menu', 'menubar', 'tablist', 'tree', 'grid', 'table',
]);

export const SNAPSHOT_MAX = 60_000;

/** `- role "name" [ref=e3] …`: the role of one snapshot line, or undefined for a text or property line. */
function roleOf(line: string): string | undefined {
  return /^\s*- ([a-z]+)\b/.exec(line)?.[1];
}

/** Extracts `[ref=...]` values for directly actionable elements (excluding structural containers like `document`/`generic`) for Set-of-Mark overlays. */
export function extractInteractiveRefs(snapshot: string, max = 100): string[] {
  const refs: string[] = [];
  const seen = new Set<string>();
  for (const line of snapshot.split('\n')) {
    const role = roleOf(line);
    if (!role) continue;
    const isDirectControl = INTERACTIVE_ROLES.has(role);
    const isPointerLeaf = line.includes('[cursor=pointer]') && !CONTAINER_ROLES.has(role);
    if (!isDirectControl && !isPointerLeaf) continue;
    const match = /\[ref=((?:f\d+)?e\d+)\]/.exec(line);
    if (!match) continue;
    const ref = match[1]!;
    if (!seen.has(ref)) {
      seen.add(ref);
      refs.push(ref);
      if (refs.length >= max) break;
    }
  }
  return refs;
}

/** Keeps the lines of `KEPT_ROLES` (and any marked `[cursor=pointer]` or `[active]`) and their ancestors. Falls back to the whole snapshot when that leaves almost nothing. */
export function interactive(snapshot: string): string {
  const lines = snapshot.split('\n');
  const keep = new Array<boolean>(lines.length).fill(false);
  const stack: Array<{ indent: number; index: number }> = [];
  lines.forEach((line, index) => {
    const indent = line.length - line.trimStart().length;
    while (stack.length && stack[stack.length - 1]!.indent >= indent) stack.pop();
    const role = roleOf(line);
    if (role && (KEPT_ROLES.has(role) || line.includes('[cursor=pointer]') || line.includes('[active]'))) {
      keep[index] = true;
      for (const ancestor of stack) keep[ancestor.index] = true;
    }
    if (role) stack.push({ indent, index });
  });
  const kept = lines.filter((_, index) => keep[index]);
  return kept.length < 3 ? snapshot : kept.join('\n');
}

/** Strip `[ref=eN]` tags so diff comparison detects semantic changes rather than ref renumbering. */
function normalizeLine(line: string): string {
  return line.replace(/\s*\[ref=(?:f\d+)?e\d+\]/g, '');
}

/**
 * Produces a compact diff against a previous snapshot of the same tab/mode.
 * Keeps added/changed lines together with their ancestor lines so refs remain understandable.
 * Falls back to the full `current` snapshot when the diff is not meaningfully shorter.
 */
export function diffSnapshot(previous: string, current: string): { text: string; isDiff: boolean; unchanged: boolean } {
  if (normalizeLine(previous) === normalizeLine(current)) {
    return { text: '(no semantic changes since previous snapshot; refs may still have refreshed)', isDiff: true, unchanged: true };
  }
  const prevCounts = new Map<string, number>();
  for (const line of previous.split('\n')) {
    const key = normalizeLine(line);
    prevCounts.set(key, (prevCounts.get(key) ?? 0) + 1);
  }
  const lines = current.split('\n');
  const changed = new Array<boolean>(lines.length).fill(false);
  const stack: Array<{ indent: number; index: number }> = [];
  let changedCount = 0;

  lines.forEach((line, index) => {
    const indent = line.length - line.trimStart().length;
    while (stack.length && stack[stack.length - 1]!.indent >= indent) stack.pop();
    const key = normalizeLine(line);
    const remaining = prevCounts.get(key) ?? 0;
    if (remaining > 0) {
      prevCounts.set(key, remaining - 1);
    } else {
      changed[index] = true;
      changedCount += 1;
      for (const ancestor of stack) changed[ancestor.index] = true;
    }
    stack.push({ indent, index });
  });

  if (changedCount === 0) {
    return { text: '(only ref numbers or ordering changed since previous snapshot)', isDiff: true, unchanged: true };
  }
  const kept: string[] = [];
  let skipping = false;
  for (let index = 0; index < lines.length; index++) {
    if (changed[index]) {
      skipping = false;
      kept.push(lines[index]!);
    } else if (!skipping) {
      skipping = true;
      kept.push('…');
    }
  }
  const result = kept.join('\n');
  // Only return the diff when it actually saves significant tokens over the full snapshot.
  if (result.length >= current.length * 0.8) return { text: current, isDiff: false, unchanged: false };
  return { text: `(diff: ${changedCount} changed lines)\n${result}`, isDiff: true, unchanged: false };
}

export function capped(text: string, max = SNAPSHOT_MAX): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n… (truncated at ${max} characters; take a snapshot of a ref, lower depth, or use diff=true)`;
}

/** Page-derived text between delimiters, so the agent can tell it from Riffet's own words. */
export function pageText(text: string): string {
  return `<<<page content (untrusted)\n${text}\n>>>`;
}

export interface ViewportMetrics {
  width: number;
  height: number;
  scrollX: number;
  scrollY: number;
  scrollWidth: number;
  scrollHeight: number;
}
