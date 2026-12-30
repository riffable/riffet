import { answer, type Feed } from './input.js';

export type Ask = (question: string, facts: readonly string[], signal: AbortSignal) => Promise<string>;

/** A one-based index into public observations, or zero for explicit abstention. */
export function selectionIndex(facts: readonly string[], selection: string) {
  const value = selection.trim();
  const index = Number(value);
  return Number.isSafeInteger(index) && index >= 0 && index <= facts.length && String(index) === value ? index : undefined;
}

/** Only the loopback benchmark uses the previous layouts without a final relevance check. */
export type SelectionMode = 'reverse' | 'rotate' | 'verify';

/** A second vote must point to the same observation under a different number. A final
 * yes/no check can veto that fact, but cannot replace it or contribute text. */
export function crossCheck(ask: Ask, verify: Ask, mode: SelectionMode = 'verify'): Ask {
  return async (question, facts, signal) => {
    signal.throwIfAborted();
    if (!facts.length) return '0';
    // Reversal leaves the middle item in place on odd lists. Rotation moves every item.
    const reverse = mode === 'reverse';
    const moved = reverse ? [...facts].reverse() : [...facts.slice(1), facts[0]!];
    const [a, b] = await Promise.all([ask(question, facts, signal), ask(question, moved, signal)]);
    const first = selectionIndex(facts, a);
    const second = selectionIndex(moved, b);
    if (first === undefined || second === undefined) return '';
    if (!first || !second || first !== (reverse ? facts.length + 1 - second : second % facts.length + 1)) return '0';
    if (mode !== 'verify') return String(first);
    signal.throwIfAborted();
    const candidate = [facts[first - 1]!];
    const vote = selectionIndex(candidate, await verify(question, candidate, signal));
    if (vote === undefined) return '';
    return vote ? String(first) : '0';
  };
}

export interface ProgressTiming {
  askedAt?: number;
  selectedAt?: number;
  selectedIndex?: number;
  correct?: boolean;
  questionToPlayMs?: number;
  resultAt?: number;
  selection?: 'answered' | 'abstained' | 'superseded' | 'error';
}

/** One interruption during a background task. The foreground has no handle to the worker. */
export function progressFeed(
  work: (signal: AbortSignal) => Promise<string>,
  ask: Ask,
  question: string,
  facts: readonly string[],
  timing: ProgressTiming,
): Feed {
  return async (push, signal) => {
    signal.throwIfAborted();
    const front = new AbortController();
    const started = performance.now();
    const now = () => Math.round(performance.now() - started);
    const request = AbortSignal.any([signal, front.signal]);
    const task = work(signal);
    let spoken = '';
    timing.askedAt = now();
    const select = async () => selectionIndex(facts, await ask(question, facts, request));
    try {
      // Only the winner may publish. A late selector cannot block or overwrite the result.
      const first = await Promise.race([
        task.then(result => ({ result })),
        select().catch(() => undefined).then(index => ({ index })),
      ]);
      signal.throwIfAborted();
      if ('index' in first) {
        timing.selectedAt = now();
        timing.selectedIndex = first.index;
        timing.selection = first.index === undefined ? 'error' : first.index ? 'answered' : 'abstained';
        if (first.index) {
          spoken = facts[first.index - 1]!;
          push([answer(spoken, 1, 'final_answer')]);
        }
      } else {
        timing.selection = 'superseded';
        front.abort();
      }
      const result = 'result' in first ? first.result : await task;
      signal.throwIfAborted();
      timing.resultAt = now();
      if (!result.trim()) throw new Error('Empty task result');
      push([answer(spoken + result, 2, 'final_answer')]);
    } finally {
      front.abort();
    }
  };
}
