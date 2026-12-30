import type { TimelineRow } from '../../contracts/src/sync.js';
import { SpeechPlanner, type SpeechMode, type SpeechCursor } from './planner.js';

export { SpeechConflict, type SpeechCursor, type SpeechMode } from './planner.js';

type Answer = Pick<Extract<TimelineRow, { kind: 'assistant' }>, 'key' | 'pos' | 'text' | 'phase' | 'truncated'>;
interface Revision { rev: number; answer?: Answer }

/** Match TimelineService.turnText, including the timeline's pos/key ordering for replayed snapshots. */
function selectAnswer(rows: Iterable<Revision>): Answer | undefined {
  let best: Answer | undefined;
  for (const { answer } of rows) {
    if (!answer) continue;
    if (best && answer.phase !== best.phase) {
      if (answer.phase === 'final_answer') best = answer;
    } else if (!best || answer.pos > best.pos || (answer.pos === best.pos && answer.key > best.key)) {
      best = answer;
    }
  }
  return best;
}

/** Adapt a single main timeline turn. The caller selects the turn, the adapter selects its public answer. */
export class SpeechSource {
  private readonly planner: SpeechPlanner;
  private readonly rows = new Map<string, Revision>();
  private selected?: Answer;

  constructor(mode: SpeechMode) {
    this.planner = new SpeechPlanner(mode);
  }

  cursor() { return this.planner.cursor(); }

  resumeAfter(cursor: SpeechCursor) {
    if (this.rows.size) throw new Error('Resume before loading the answer');
    this.planner.resumeAfter(cursor);
  }

  take(remainingMs?: number) { return this.planner.take(remainingMs); }

  complete() { this.planner.complete(); }

  update(row: TimelineRow): void {
    const previous = this.rows.get(row.key);
    if (row.kind !== 'assistant' && !previous) return;
    // A blob can fill in the same revision. A duplicate preview must never replace its full row.
    if (previous && (row.rev < previous.rev ||
      (row.rev === previous.rev && (!previous.answer?.truncated || row.truncated)))) return;

    const revision: Revision = { rev: row.rev };
    if (row.kind === 'assistant' && (row.phase === 'final_answer' || row.phase === undefined) && (row.truncated || row.text.trim())) {
      const { key, pos, text, phase, truncated } = row;
      revision.answer = { key, pos, text, phase, truncated };
    }
    this.rows.set(row.key, revision);
    const next = selectAnswer(this.rows.values());
    if (next === this.selected) return;
    // A replay can deliver earlier rows before the one we are resuming.
    const cursor = this.cursor();
    if (cursor && !this.rows.has(cursor.key)) return;
    this.selected = next;
    this.planner.update(next && {
      key: next.key, text: next.text,
      streamable: next.phase === 'final_answer', truncated: !!next.truncated,
    });
  }
}
