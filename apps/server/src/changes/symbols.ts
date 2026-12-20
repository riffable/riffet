import { CHANGES_BUDGET, type CodeOutline, type CodeOutlineItem, type RevisionSymbols } from '@riffet/contracts';
import type { ChangesDiff } from './client.js';

export type OutlineText = (path: string, text: string) => Promise<CodeOutline | undefined>;

/** Query declarations on the two stored byte sequences only. A missing parser leaves the file diff intact. */
export async function changedSymbols(diff: ChangesDiff, outline?: OutlineText): Promise<RevisionSymbols | undefined> {
  const { hunks, path } = diff;
  if (!outline || !path || !hunks?.length || !diff.complete || diff.binary) return undefined;
  const collect = async (text: string | null | undefined, side: 'before' | 'after') => {
    if (!text) return [];
    const parsed = await outline(path, text);
    if (!parsed) return undefined;
    const ranges = hunks.map(h => side === 'before' ? [h.beforeStart, h.beforeEnd] : [h.afterStart, h.afterEnd])
      .filter(([start, end]) => end > start);
    const found: RevisionSymbols['before'] = [];
    const queue: CodeOutlineItem[] = [...parsed.items].reverse();
    while (queue.length && found.length < CHANGES_BUDGET.pageSize) {
      const item = queue.pop()!;
      if (item.children) for (let i = item.children.length - 1; i >= 0; i--) queue.push(item.children[i]);
      let lo = 0;
      let hi = ranges.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (ranges[mid][1] < item.line) lo = mid + 1;
        else hi = mid;
      }
      if (lo < ranges.length && ranges[lo][0] < (item.endLine ?? item.line)) {
        found.push({ name: item.name, kind: item.kind, line: item.line });
      }
    }
    return found;
  };
  const [before, after] = await Promise.all([collect(diff.before, 'before'), collect(diff.after, 'after')]);
  if (!before || !after || (!before.length && !after.length)) return undefined;
  return { before, after, truncated: before.length >= CHANGES_BUDGET.pageSize || after.length >= CHANGES_BUDGET.pageSize };
}
