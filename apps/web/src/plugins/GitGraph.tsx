import { useMemo } from 'react';
import type { GitGraphProps } from '@riffet/plugin-web';
import { cn } from '@/lib/utils';
import { layoutGraph } from '../app/panels/gitGraph';
import { GraphCell, MAX_LANES } from '../app/panels/HistorySection';

/** `UiKit.GitGraph`: the Git panel's history lanes, one cell per commit, stacked to sit beside a plugin's own rows. */
export function GitGraph({ commits, rowHeight, head, className }: GitGraphProps) {
  const rows = useMemo(() => layoutGraph(commits.map((commit) => ({ hash: commit.hash, parents: [...commit.parents] }))), [commits]);
  const lanes = useMemo(() => Math.min(MAX_LANES, rows.reduce((widest, row) => Math.max(widest, row.width), 1)), [rows]);
  return (
    <div aria-hidden className={cn('git-graph flex shrink-0 flex-col', className)}>
      {rows.map((row, index) => <GraphCell key={commits[index]!.hash} row={row} head={commits[index]!.hash === head} lanes={lanes} height={rowHeight} />)}
    </div>
  );
}
