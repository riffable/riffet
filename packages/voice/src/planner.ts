import { hasPause, nextClauseEnd, nextSentence, nextSentenceEnd, speechText } from './sentences.js';
import { CLAUSE_LEAD_MS, type Segment } from './types.js';

export class SpeechConflict extends Error {}
export type SpeechMode = 'sentence' | 'full' | 'adaptive';
export type SpeechCursor = Readonly<{ key: string; prefix: string; visible?: string }>;

/** Only selected public content. A snapshot can still be revised until the source completes. */
export interface SpeechContent {
  key: string;
  text: string;
  streamable: boolean;
  truncated?: boolean;
}

/** One planner per reading. Only take commits an original UTF-16 range, independent of pronunciation. */
export class SpeechPlanner {
  private answer?: SpeechContent;
  private committed?: SpeechCursor;
  private resuming = false;
  private parsed?: ReturnType<typeof speechText>;
  private done = false;

  constructor(private readonly mode: SpeechMode) {}

  /** Advance the listener's cursor only on that part's played receipt. */
  cursor(): SpeechCursor | undefined {
    return this.committed;
  }

  resumeAfter(cursor: SpeechCursor): void {
    if (this.answer || this.committed || this.done) throw new Error('Resume before loading the answer');
    this.committed = cursor;
    this.resuming = true;
  }

  update(next: SpeechContent | undefined): void {
    if (next?.text !== this.answer?.text) this.parsed = undefined;
    this.answer = undefined;
    if (this.committed) {
      const { key, prefix, visible } = this.committed;
      if (next?.key !== key || (!this.resuming && !this.done && !next.streamable)) {
        throw new SpeechConflict('Submitted answer replaced');
      }
      if (!next.text.startsWith(prefix) && !(next.truncated && prefix.startsWith(next.text))) {
        throw new SpeechConflict('Submitted prefix changed');
      }
      if (!next.truncated && visible !== undefined) {
        this.parsed ??= speechText(next.text);
        if (!this.parsed.visible.startsWith(visible)) throw new SpeechConflict('Submitted Markdown changed');
      }
    }
    this.answer = next;
  }

  complete(): void {
    if (this.resuming && (!this.answer || this.answer.truncated)) throw new SpeechConflict('Missing answer to resume');
    this.done = true;
  }

  take(remainingMs?: number): Segment | undefined {
    const row = this.answer;
    if (!row || row.truncated || (!this.done && (this.mode === 'full' || !row.streamable))) return;
    const offset = this.committed?.prefix.length ?? 0;
    if (offset >= row.text.length) return;
    const allowClause = this.mode === 'adaptive' && !this.done
      && (!this.committed || (remainingMs !== undefined && remainingMs <= CLAUSE_LEAD_MS));
    if (!this.done && !this.parsed && nextSentenceEnd(row.text, offset) === undefined
      && !(allowClause && hasPause(row.text, offset))) return;
    this.parsed ??= speechText(row.text);
    const sentence = nextSentence(this.parsed, offset, this.done, allowClause, true);
    if (!sentence) return;
    // A later delimiter or link definition can still change how earlier Markdown is spoken.
    const added = row.text.slice(offset, sentence.end);
    const plain = this.committed?.visible === undefined && !/[<\[`*_]/.test(added)
      && this.parsed.visible.slice(offset, sentence.end) === added;
    this.resuming = false;
    this.committed = {
      key: row.key, prefix: row.text.slice(0, sentence.end),
      visible: plain ? undefined : this.parsed.visible.slice(0, sentence.end),
    };
    return { key: row.key, ...sentence };
  }
}

interface SpeechBudget { maxChars: number; targetChars: number }

/** Prefer clause boundaries. Never split a surrogate pair, or a short identifier that fits in the next part. */
function cut(text: string, max: number, target: number): number {
  if (text.length <= target) return text.length;
  const clause = nextClauseEnd(text, 0, target);
  if (clause && clause <= max) return clause;
  if (text.length <= max) return text.length;
  let space = 0;
  for (let i = max - 1; i > 0; i--) {
    if (/[，；]/.test(text[i]) || (/[,;]/.test(text[i]) && text[i + 1] === ' ')) return i + 1;
    if (!space && text[i] === ' ') space = i;
  }
  if (space) return space;
  let end = max;
  while (end && /[A-Za-z0-9_.]/.test(text[end]) && /[A-Za-z0-9_.]/.test(text[end - 1])) end--;
  if (end && end < max) return end;
  return max - Number(/[\uDC00-\uDFFF]/.test(text[max]));
}

function finalAnswer(markdown: string) {
  const planner = new SpeechPlanner('full');
  planner.update({ key: 'answer', text: markdown, streamable: false });
  planner.complete();
  return planner;
}

function separator(text: string): string {
  return /[。！？]$/.test(text) ? '' : ' ';
}

/** Clean before transport chunking so Markdown and measurements can span writes. */
export function spokenReply(markdown: string): string {
  const breaks: { offset: number; pause: string }[] = [];
  const { visible, prose } = speechText(markdown, breaks);
  breaks.push({ offset: visible.length, pause: '' });
  let text = '', join = '', start = 0;
  for (const { offset, pause } of breaks) {
    const block = { visible: visible.slice(start, offset), prose: prose.slice(start, offset) };
    let cursor = 0;
    for (let sentence; (sentence = nextSentence(block, cursor, true, false, true));) {
      if (cursor && block.visible.slice(cursor, sentence.start).includes('\n')) join = ' ';
      text += join + sentence.text;
      join = separator(sentence.text);
      cursor = sentence.end;
    }
    // A hidden block may have breaks on both sides. Keep only the longer pause.
    if (text && join !== '\n\n') join = pause;
    start = offset;
  }
  return text;
}

/** The device requests each part with a fresh buffer estimate. No new content can arrive here. */
export function createPlanner(markdown: string) {
  const planner = finalAnswer(markdown);
  const take = () => planner.take()?.text ?? '';
  let pending = '';
  return {
    next({ maxChars, targetChars }: SpeechBudget): string | undefined {
      if (!Number.isSafeInteger(maxChars) || maxChars < 2) throw new RangeError('Invalid speech segment limit');
      const target = Math.min(maxChars, Math.max(1, Math.round(targetChars)));
      pending ||= take();
      if (!pending) return;
      const end = cut(pending, maxChars, target);
      let part = pending.slice(0, end).trimEnd();
      pending = pending.slice(end).trimStart();
      while (!pending && part.length < target) {
        pending = take();
        if (!pending) break;
        const join = separator(part);
        if (part.length + join.length + pending.length > maxChars) break;
        part += join + pending;
        pending = '';
      }
      return part;
    },
  };
}
