/*
 * Language-free line diff: the LCS alignment of one edit and the added / removed counts of a tool's
 * diffs. The web renders hunks from it; the channel card's footer sums it.
 */

/** `count` is the unchanged lines a `gap` row stands for, when it says. */
export interface DiffLine { type: 'same' | 'add' | 'del' | 'gap'; text: string; oldNo?: number; newNo?: number; count?: number }

/** Every line of one edit, aligned once; `lineDiff` derives each caller's hunks from it. */
export interface AlignedDiff { full: DiffLine[]; added: number; removed: number }

const DIFF_CELL_LIMIT = 1_200_000;
const MYERS_MAX_D = 8_192;
const MYERS_STEP_BUDGET = 4_000_000;
const fatalUtf8 = new TextDecoder('utf-8', { fatal: true });

export function computeAlignment(before: string, after: string): AlignedDiff | null {
  const a = before === '' ? [] : before.split('\n');
  const b = after === '' ? [] : after.split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA -= 1; endB -= 1; }
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  if (midA.length * midB.length > DIFF_CELL_LIMIT) return null;
  const n = midA.length;
  const m = midB.length;
  const table = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i]![j] = midA[i] === midB[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    }
  }
  const full: DiffLine[] = [];
  for (let i = 0; i < start; i += 1) full.push({ type: 'same', text: a[i]!, oldNo: i + 1, newNo: i + 1 });
  let i = 0;
  let j = 0;
  let added = 0;
  let removed = 0;
  while (i < n || j < m) {
    if (i < n && j < m && midA[i] === midB[j]) { full.push({ type: 'same', text: midA[i]!, oldNo: start + i + 1, newNo: start + j + 1 }); i += 1; j += 1; }
    else if (j < m && (i >= n || table[i]![j + 1]! >= table[i + 1]![j]!)) { full.push({ type: 'add', text: midB[j]!, newNo: start + j + 1 }); j += 1; added += 1; }
    else { full.push({ type: 'del', text: midA[i]!, oldNo: start + i + 1 }); i += 1; removed += 1; }
  }
  for (let k = endA; k < a.length; k += 1) full.push({ type: 'same', text: a[k]!, oldNo: k + 1, newNo: endB + (k - endA) + 1 });
  return { full, added, removed };
}

/** Splits text into logical lines matching `git diff --numstat` (one trailing newline does not add an empty line). */
export function logicalLines(text: string): string[] {
  if (!text) return [];
  const trimmed = text.endsWith('\r\n') ? text.slice(0, -2) : text.endsWith('\n') ? text.slice(0, -1) : text;
  if (!trimmed) return text.length ? [''] : [];
  return trimmed.split(/\r?\n/);
}

/** Linear-space forward Myers edit distance (`added + removed`), bounded so adversarial inputs cannot stall the loop. */
export function myersEditDistance(
  a: readonly string[],
  b: readonly string[],
  maxD = MYERS_MAX_D,
  stepBudget = MYERS_STEP_BUDGET,
): number | null {
  const n = a.length;
  const m = b.length;
  if (n === 0) return m;
  if (m === 0) return n;
  const bound = Math.min(maxD, n + m);
  if (Math.abs(n - m) > bound) return null;
  const offset = bound;
  const v = new Int32Array(2 * bound + 1);
  let steps = 0;
  for (let d = 0; d <= bound; d += 1) {
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)) {
        x = v[offset + k + 1]!;
      } else {
        x = v[offset + k - 1]! + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x += 1;
        y += 1;
        if (++steps > stepBudget) return null;
      }
      v[offset + k] = x;
      if (++steps > stepBudget) return null;
      if (x >= n && y >= m) return d;
    }
  }
  return null;
}

/** Exact net added/removed line counts between two whole-file UTF-8 texts, aligned with `git diff --numstat`. */
export function textLineDelta(before: string, after: string): { added: number; removed: number; estimated?: true } {
  if (before === after) return { added: 0, removed: 0 };
  const a = logicalLines(before);
  const b = logicalLines(after);
  if (!a.length) return { added: b.length, removed: 0 };
  if (!b.length) return { added: 0, removed: a.length };
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);
  if (!midA.length) return { added: midB.length, removed: 0 };
  if (!midB.length) return { added: 0, removed: midA.length };
  const dist = myersEditDistance(midA, midB);
  if (dist !== null) {
    const delta = midB.length - midA.length;
    return { added: (dist + delta) / 2, removed: (dist - delta) / 2 };
  }
  return { added: midB.length, removed: midA.length, estimated: true };
}

/**
 * Exact line delta for raw UTF-8 file buffers, matching `crates/riffet-changes#line_delta`:
 * returns `undefined` when either buffer exceeds `maxBytes`, contains a NUL byte, or is not valid UTF-8.
 */
export function bufferLineDelta(
  before: Uint8Array,
  after: Uint8Array,
  maxBytes?: number,
): { added: number; removed: number; estimated?: true } | undefined {
  if (maxBytes !== undefined && (before.byteLength > maxBytes || after.byteLength > maxBytes)) return undefined;
  if (before.includes(0) || after.includes(0)) return undefined;
  let beforeText: string;
  let afterText: string;
  try {
    beforeText = fatalUtf8.decode(before);
    afterText = fatalUtf8.decode(after);
  } catch {
    return undefined;
  }
  return textLineDelta(beforeText, afterText);
}

/**
 * Lines added and removed across every `diff` content item of a tool call. Diffs too large to align
 * count the changed middle (after the shared head and tail) instead.
 */
export function contentDiffStats(contents: readonly Record<string, unknown>[], align: (before: string, after: string) => { added: number; removed: number } | null = computeAlignment): { added: number; removed: number; files: number } | undefined {
  const diffs = contents.filter((item) => item.type === 'diff');
  if (!diffs.length) return undefined;
  let added = 0;
  let removed = 0;
  for (const item of diffs) {
    // A backend can supply the applied patch counts even when the texts are only a preview.
    if (typeof item.added === 'number' && Number.isFinite(item.added) && typeof item.removed === 'number' && Number.isFinite(item.removed)) {
      added += Math.max(0, Math.floor(item.added));
      removed += Math.max(0, Math.floor(item.removed));
      continue;
    }
    const before = typeof item.oldText === 'string' ? item.oldText : '';
    const after = String(item.newText ?? '');
    const diff = align(before, after);
    if (diff) { added += diff.added; removed += diff.removed; continue; }
    const a = before === '' ? [] : before.split('\n');
    const b = after === '' ? [] : after.split('\n');
    let head = 0;
    while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
    let tail = 0;
    while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
    added += b.length - head - tail;
    removed += a.length - head - tail;
  }
  return { added, removed, files: new Set(diffs.map((item) => item.path)).size };
}

/** Statuses of a tool call that has not been confirmed applied on disk. */
export const UNSETTLED_TOOL_STATUSES = new Set(['pending', 'in_progress', 'running', 'queued', 'cancelled', 'rejected']);

export interface ToolFileChange {
  path: string;
  added: number;
  removed: number;
  created: boolean;
  status: 'created' | 'modified' | 'deleted';
  binary?: boolean;
  accuracy?: 'exact' | 'estimated';
  preHash?: string | null;
  postHash?: string | null;
  observed?: boolean;
}

function asChangeStatus(value: unknown): 'created' | 'modified' | 'deleted' | undefined {
  return value === 'created' || value === 'modified' || value === 'deleted' ? value : undefined;
}

/**
 * What a `diff` block did to its file. An explicit `status` or `created` decides; without either, a whole-file
 * block with no old text made the file. A hunk (it has a line offset) or a block with no text at all never did.
 */
export function diffStatus(block: Record<string, unknown>): 'created' | 'modified' | 'deleted' {
  const explicit = asChangeStatus(block.status);
  if (explicit) return explicit;
  if (typeof block.created === 'boolean') return block.created ? 'created' : 'modified';
  const partial = typeof block.lineOffset === 'number' || typeof block.newLineOffset === 'number';
  const before = typeof block.oldText === 'string' ? block.oldText : '';
  const after = typeof block.newText === 'string' ? block.newText : '';
  return !partial && before === '' && after !== '' ? 'created' : 'modified';
}

export interface FileDiffHunk {
  before: string;
  after: string;
  lineOffset?: number;
  newLineOffset?: number;
  trailingLines?: number;
  /** Only the hunk's first lines came: the row is a preview. Its counts are the whole hunk's. */
  clipped?: { added: number; removed: number };
}

/** A tool call's `diff` blocks for one file, in the order the call reported them: what one diff card shows. */
export interface FileDiff {
  path?: string;
  status: 'created' | 'modified' | 'deleted';
  binary: boolean;
  hunks: FileDiffHunk[];
  /** Hunks the row's preview left out (`omittedHunks`), and the lines they add and remove. */
  omitted?: { hunks: number; added: number; removed: number };
  /** Lines changed by blocks that carry counts but no text: a binary file, or a patch too large to keep. */
  counted?: { added: number; removed: number };
}

const count = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;

/** The `diff` blocks of `contents` grouped by file, in first-appearance order; a block without a path is a file of its own. */
export function fileDiffs(contents: readonly Record<string, unknown>[]): FileDiff[] {
  const files = new Map<string, FileDiff>();
  contents.forEach((block, index) => {
    if (block.type !== 'diff') return;
    const path = typeof block.path === 'string' && block.path ? block.path : undefined;
    const key = path ?? `\0${index}`;
    let file = files.get(key);
    if (!file) files.set(key, file = { ...(path ? { path } : {}), status: diffStatus(block), binary: false, hunks: [] });
    else if (file.status === 'modified' && block.status === 'created') file.status = 'created';
    if (block.binary === true) file.binary = true;
    const hunks = count(block.omittedHunks);
    if (hunks) {
      const omitted = file.omitted ?? { hunks: 0, added: 0, removed: 0 };
      file.omitted = { hunks: omitted.hunks + hunks, added: omitted.added + count(block.added), removed: omitted.removed + count(block.removed) };
      return;
    }
    const before = typeof block.oldText === 'string' ? block.oldText : '';
    const after = typeof block.newText === 'string' ? block.newText : String(block.newText ?? '');
    if (!before && !after) {
      if (typeof block.added === 'number' || typeof block.removed === 'number') {
        const counted = file.counted ?? { added: 0, removed: 0 };
        file.counted = { added: counted.added + count(block.added), removed: counted.removed + count(block.removed) };
      }
      return;
    }
    file.hunks.push({
      before, after,
      ...(typeof block.lineOffset === 'number' ? { lineOffset: block.lineOffset } : {}),
      ...(typeof block.newLineOffset === 'number' ? { newLineOffset: block.newLineOffset } : {}),
      ...(typeof block.trailingLines === 'number' ? { trailingLines: block.trailingLines } : {}),
      ...(block.clipped === true ? { clipped: { added: count(block.added), removed: count(block.removed) } } : {}),
    });
  });
  return [...files.values()];
}

/**
 * Unchanged lines between hunk `previous` and `next` of one file, by the old side; undefined when `next` does not
 * say where it starts (an edit's own old and new strings), so only a break can stand between them. A hunk at the
 * top of the file carries no offset.
 */
export function linesBetweenHunks(previous: FileDiffHunk, next: FileDiffHunk): number | undefined {
  if (typeof next.lineOffset !== 'number') return undefined;
  const oldLines = previous.before === '' ? 0 : previous.before.split('\n').length;
  return Math.max(0, next.lineOffset - (previous.lineOffset ?? 0) - oldLines - (previous.trailingLines ?? 0));
}

/**
 * The files one tool call changed, from its structured `fileSnapshots` (when captured) or the `diff`
 * blocks of its folded data, in the order they appear. Unsettled (in-progress, pending, cancelled)
 * and failed edits are excluded; what a command was actually seen to change on disk (`observed`)
 * stays. Explicit `status` / `created` markers override the legacy `!oldText` heuristic so partial
 * pure-insert hunks do not mislabel existing files as created.
 */
export function toolFileChanges(data: Record<string, unknown>): ToolFileChange[] {
  const rawStatus = typeof data.status === 'string' ? data.status : typeof data.state === 'string' ? data.state : 'completed';
  if (UNSETTLED_TOOL_STATUSES.has(rawStatus)) return [];
  const failed = rawStatus === 'failed';

  const snapshots = Array.isArray(data.fileSnapshots) ? data.fileSnapshots : [];
  if (snapshots.length) {
    const out: ToolFileChange[] = [];
    for (const item of snapshots) {
      if (!item || typeof item !== 'object') continue;
      const snap = item as Record<string, unknown>;
      if (typeof snap.path !== 'string' || !snap.path) continue;
      const observed = snap.observed === true;
      if (failed && !observed) continue;
      const status = asChangeStatus(snap.status) ?? 'modified';
      const added = typeof snap.added === 'number' && Number.isFinite(snap.added) ? Math.max(0, Math.floor(snap.added)) : 0;
      const removed = typeof snap.removed === 'number' && Number.isFinite(snap.removed) ? Math.max(0, Math.floor(snap.removed)) : 0;
      const preHash = snap.preHash === null ? null : typeof snap.preHash === 'string' ? snap.preHash : undefined;
      const postHash = snap.postHash === null ? null : typeof snap.postHash === 'string' ? snap.postHash : undefined;
      out.push({
        path: snap.path,
        added,
        removed,
        created: status === 'created',
        status,
        ...(snap.binary === true ? { binary: true } : {}),
        accuracy: 'exact',
        ...(preHash !== undefined ? { preHash } : {}),
        ...(postHash !== undefined ? { postHash } : {}),
        ...(observed ? { observed: true } : {}),
      });
    }
    if (out.length) return out;
  }

  const content = Array.isArray(data.content) ? data.content : [];
  return content.flatMap((item): ToolFileChange[] => {
    if (!item || typeof item !== 'object') return [];
    const block = item as Record<string, unknown>;
    if (block.type !== 'diff' || typeof block.path !== 'string' || !block.path) return [];
    const observed = block.observed === true;
    if (failed && !observed) return [];
    const binary = block.binary === true;
    const stats = binary ? { added: 0, removed: 0 } : contentDiffStats([block]) ?? { added: 0, removed: 0 };
    const status = diffStatus(block);
    const created = status === 'created';
    return [{
      path: block.path,
      added: stats.added,
      removed: stats.removed,
      created,
      status,
      ...(binary ? { binary: true } : {}),
      accuracy: 'estimated',
      ...(observed ? { observed: true } : {}),
    }];
  });
}
