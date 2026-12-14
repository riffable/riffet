import { msg } from '@lingui/core/macro';
import { i18n } from '@lingui/core';
import { TEXT_CACHE_BYTES } from '@contracts';
import { boundedCache } from '@/lib/bounded-cache';
import { registerBounded } from '@/lib/cache-registry';

import { computeAlignment, linesBetweenHunks, type AlignedDiff, type DiffLine, type FileDiff } from '../../../../../packages/timeline/src/lineDiff';

export type { DiffLine };

/**
 * The same edit is diffed by the change summary, the session's outputs and the diff card, each with
 * its own context. Alignment is the expensive part (O(n·m) over the changed middle), so it is done
 * once per pair of texts and shared; a few dozen recent edits cover a transcript's visible rows.
 */
const ALIGNED_CACHE_BYTES = TEXT_CACHE_BYTES.web / 4 / 2;
// The key holds both texts; the aligned lines hold roughly the longer one again plus per-line objects.
const alignedCache = boundedCache<string, AlignedDiff | null>({ limit: 48, maxWeight: ALIGNED_CACHE_BYTES, weigh: (key, aligned) => key.length + (aligned ? aligned.full.length * 96 + key.length / 2 : 0) });
registerBounded('line-diff-alignments', alignedCache, 48, ALIGNED_CACHE_BYTES);

/** Whether this pair is already aligned, so counting it again costs nothing. */
export function alignmentCached(before: string, after: string): boolean {
  return alignedCache.has(`${before.length}:${before}\u0000${after}`);
}

function alignLines(before: string, after: string): AlignedDiff | null {
  const key = `${before.length}:${before}\u0000${after}`;
  const hit = alignedCache.get(key);
  if (hit !== undefined) return hit;
  const aligned = computeAlignment(before, after);
  alignedCache.set(key, aligned);
  return aligned;
}

const unchanged = (skipped: number): DiffLine => ({ type: 'gap', text: i18n._(msg`${skipped} 行未改动`), count: skipped });

/**
 * Adjacent gap rows as one. Two counts of unchanged lines add up; beside a bare break (hunks that do not say where
 * they are) a count would join lines that may not be next to each other, so the break alone stands.
 */
function joinGaps(lines: readonly DiffLine[]): DiffLine[] {
  const joined: DiffLine[] = [];
  const bare = (line: DiffLine) => line.type === 'gap' && line.text === '⋯';
  const counted = (line: DiffLine) => line.type === 'gap' && line.count !== undefined;
  for (const line of lines) {
    const last = joined.at(-1);
    if (!last || !((bare(last) || counted(last)) && (bare(line) || counted(line)))) joined.push(line);
    else if (bare(line)) joined[joined.length - 1] = line;
    else if (counted(last)) joined[joined.length - 1] = unchanged(last.count! + line.count!);
  }
  return joined;
}

/**
 * Line diff with LCS; returns null when the inputs are too large to diff cheaply. `lineOffset`
 * and `trailingLines` describe unchanged lines the server already trimmed from both sides;
 * `newLineOffset` is where the new side starts when an earlier hunk moved it.
 */
export function lineDiff(before: string, after: string, context = 3, lineOffset = 0, trailingLines = 0, newLineOffset = lineOffset, leading = lineOffset): { lines: DiffLine[]; added: number; removed: number } | null {
  const aligned = alignLines(before, after);
  if (!aligned) return null;
  const { full, added, removed } = aligned;
  const keep = new Array<boolean>(full.length).fill(false);
  full.forEach((line, index) => {
    if (line.type === 'same') return;
    for (let k = Math.max(0, index - context); k <= Math.min(full.length - 1, index + context); k += 1) keep[k] = true;
  });
  const lines: DiffLine[] = [];
  let skipped = leading;
  full.forEach((line, index) => {
    if (keep[index]) {
      if (skipped) { lines.push(unchanged(skipped)); skipped = 0; }
      lines.push(lineOffset || newLineOffset ? { ...line, ...(line.oldNo ? { oldNo: line.oldNo + lineOffset } : {}), ...(line.newNo ? { newNo: line.newNo + newLineOffset } : {}) } : line);
    } else skipped += 1;
  });
  skipped += trailingLines;
  if (skipped && lines.length) lines.push(unchanged(skipped));
  return { lines, added, removed };
}

/**
 * The rows of one file's diff card: each hunk's lines with the unchanged lines between hunks folded to a gap row,
 * and what the row's preview left out said at the end. A hunk too large to align shows its old lines removed and
 * its new lines added. `added` and `removed` count the whole file, the parts that did not come included.
 */
export function fileDiffLines(file: FileDiff, context = 3): { lines: DiffLine[]; added: number; removed: number } {
  const lines: DiffLine[] = [];
  let added = (file.omitted?.added ?? 0) + (file.counted?.added ?? 0);
  let removed = (file.omitted?.removed ?? 0) + (file.counted?.removed ?? 0);
  file.hunks.forEach((hunk, index) => {
    const offset = hunk.lineOffset ?? 0;
    const between = index ? linesBetweenHunks(file.hunks[index - 1]!, hunk) : offset;
    if (between === undefined) lines.push({ type: 'gap', text: '⋯' });
    const diff = lineDiff(hunk.before, hunk.after, context, offset, hunk.trailingLines ?? 0, hunk.newLineOffset ?? offset, between ?? 0);
    if (diff) lines.push(...diff.lines);
    else {
      if (between) lines.push(unchanged(between));
      hunk.before.split('\n').forEach((text, line) => lines.push({ type: 'del', text, oldNo: offset + line + 1 }));
      hunk.after.split('\n').forEach((text, line) => lines.push({ type: 'add', text, newNo: (hunk.newLineOffset ?? offset) + line + 1 }));
    }
    added += hunk.clipped?.added ?? diff?.added ?? hunk.after.split('\n').length;
    removed += hunk.clipped?.removed ?? diff?.removed ?? hunk.before.split('\n').length;
    if (hunk.clipped) lines.push({ type: 'gap', text: i18n._(msg`其余部分未显示`) });
  });
  if (file.omitted) lines.push({ type: 'gap', text: i18n._(msg`另有 ${file.omitted.hunks} 处改动未显示`) });
  return { lines: joinGaps(lines), added, removed };
}
