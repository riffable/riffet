import { useCallback, useState } from 'react';
import { WORKFLOW_BUDGET, type WorkflowPlan } from '@contracts';
import { ensurePositions } from './graphOps';

interface History {
  entries: WorkflowPlan[];
  index: number;
  mergeKey?: string;
}

const begin = (plan: WorkflowPlan): History => ({ entries: [ensurePositions(plan)], index: 0 });

/** The editor owns immutable snapshots. One complete gesture or AI edit is one commit. */
export function useGraphHistory(initial: WorkflowPlan) {
  const [history, set] = useState(() => begin(initial));
  const reset = useCallback((plan: WorkflowPlan) => set(begin(plan)), []);
  const commit = useCallback((plan: WorkflowPlan, mergeKey?: string) => {
    const next = ensurePositions(plan);
    set(previous => {
      if (next === previous.entries[previous.index]) return previous;
      const merge = mergeKey && previous.mergeKey === mergeKey;
      const entries = previous.entries.slice(0, previous.index + (merge ? 0 : 1));
      entries.push(next);
      if (entries.length > WORKFLOW_BUDGET.editorHistory + 1) entries.shift();
      return { entries, index: entries.length - 1, mergeKey };
    });
  }, []);
  const endGroup = useCallback(() => set(h => h.mergeKey ? { ...h, mergeKey: undefined } : h), []);
  const undo = useCallback(() => set(h => h.index ? { entries: h.entries, index: h.index - 1 } : h), []);
  const redo = useCallback(() => set(h => h.index + 1 < h.entries.length ? { entries: h.entries, index: h.index + 1 } : h), []);
  return {
    plan: history.entries[history.index]!, commit, reset, undo, redo, endGroup,
    canUndo: history.index > 0, canRedo: history.index + 1 < history.entries.length,
  };
}
