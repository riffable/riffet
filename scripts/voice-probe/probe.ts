import type { Feed } from './input.js';
import { readContent } from '../../packages/voice/src/content.js';
import type { PlaybackEvent, PlaybackOptions } from '../../packages/voice/src/playback.js';
import { SpeechSource } from '../../packages/voice/src/source.js';

type Mode = ConstructorParameters<typeof SpeechSource>[0];
interface Trace {
  index: number;
  start: number;
  end: number;
  submit: number;
  ready?: number;
  play?: number;
  played?: number;
}

/** Store positions and timings only. No transcript, tool output or speech in the report. */
export async function probe<T>(mode: Mode, feed: Feed, signal: AbortSignal,
  audio: Omit<PlaybackOptions<T>, 'observe'>, expected?: readonly string[]) {
  signal.throwIfAborted();
  const started = performance.now();
  const now = () => Math.round(performance.now() - started);
  const parts: Trace[] = [];
  let firstText: number | undefined;
  let firstMarked: number | undefined;
  let completedAt: number | undefined;
  let starved = 0;
  const reference = expected?.join('');
  let matched = 0;
  let mismatch = false;
  let firstSentencePlayed: number | undefined;
  function observe({ type, part }: PlaybackEvent) {
    const { index, start, end } = part;
    const time = now();
    if (type === 'submit') {
      parts.push({ index, start, end, submit: time });
    } else {
      const entry = parts[index]!;
      entry[type === 'start' ? 'play' : type] = time;
      if (type === 'played' && reference !== undefined) {
        // A clause can reach the listener before the matching sentence is complete.
        if (!reference.startsWith(part.text, matched)) mismatch = true;
        matched += part.text.length;
        if (expected?.[0] && matched >= expected[0].length) firstSentencePlayed ??= time;
      }
      // Only count an underrun when the next sentence was already submitted at drain.
      if (type === 'played' && parts[index + 1] && parts[index + 1]!.ready === undefined) starved++;
    }
  }
  const timed: Feed = async (publish, cancel) => {
    await feed(rows => {
      for (const row of rows) {
        if (row.kind === 'assistant' && row.phase !== 'commentary' && row.text.trim()) {
          firstText ??= now();
          if (row.phase === 'final_answer') firstMarked ??= now();
        }
      }
      publish(rows);
    }, cancel);
    completedAt = now();
  };
  const run = readContent(timed, new SpeechSource(mode), { ...audio, observe }, signal);
  const outcome = await run.done;
  signal.throwIfAborted();
  const first = parts[0];
  const verified = reference !== undefined ? !mismatch && reference.length === matched : undefined;
  return {
    mode, outcome, verified, firstText, firstMarked, completedAt, parts, starved,
    textToPlayMs: first?.play === undefined || firstText === undefined ? undefined : first.play - firstText,
    textToFirstSentenceMs: !verified || firstText === undefined || firstSentencePlayed === undefined ? undefined : firstSentencePlayed - firstText,
    submitToPlayMs: first?.play === undefined ? undefined : first.play - first.submit,
    textToFirstPlayedMs: first?.played === undefined || firstText === undefined ? undefined : first.played - firstText,
  };
}

export type Result = Awaited<ReturnType<typeof probe>>;

export function summarize(results: Result[]) {
  const ms = results.flatMap(r => r.submitToPlayMs ?? []).sort((a, b) => a - b);
  const playedMs = results.flatMap(r => r.parts).reduce((sum, p) => sum + (p.played! - p.play!), 0);
  const starved = results.reduce((sum, r) => sum + r.starved, 0);
  return {
    count: results.length, silent: results.filter(r => !r.parts.length).length,
    submitToPlayP50Ms: ms[Math.ceil(ms.length * 0.5) - 1], submitToPlayP95Ms: ms[Math.ceil(ms.length * 0.95) - 1],
    underrunsPerMinute: playedMs ? starved * 60_000 / playedMs : undefined,
  };
}
