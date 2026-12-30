import { Playback, type PlaybackOptions } from './playback.js';
import { PlaybackInterruption } from './interruption.js';
import type { SpeechContent } from './planner.js';
import type { Segment } from './types.js';

/**
 * A subscription to ordered, public revisions from one selected answer or timeline turn.
 * Publish a batch atomically. Resolve only after the last successful snapshot. The signal
 * releases the subscription, not the model or task producing the answer.
 */
export type ContentSource<T = SpeechContent> = (publish: (batch: readonly T[]) => void, signal: AbortSignal) => Promise<void>;

interface Plan<T> {
  update(item: T): void;
  take(remainingMs?: number): Segment | undefined;
  complete(): void;
}

/** Tie output, partial input and the interruption detector to exactly one reading. */
export function readContent<T, Audio>(source: ContentSource<T>, plan: Plan<T>, audio: PlaybackOptions<Audio>, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const subscription = new AbortController();
  let receiving = false;
  const player = new Playback({
    ...audio,
    observe(event) {
      interruption.observe(event);
      audio.observe?.(event);
    },
  });
  // Playback polls once on start. Allow synchronous adapters only after binding the detector.
  const run = player.start(remaining => receiving ? plan.take(remaining) : undefined);
  function stop() {
    run.stop();
    subscription.abort();
  }
  const interruption = new PlaybackInterruption({ ...run, stop });
  signal?.addEventListener('abort', stop, { once: true });
  const feeding = async () => {
    receiving = true;
    await source(batch => {
      if (subscription.signal.aborted) return;
      for (const item of batch) plan.update(item);
      run.notify();
    }, subscription.signal);
    if (!subscription.signal.aborted) {
      subscription.abort();
      plan.complete();
      run.finish();
    }
    return run.done;
  };
  const done = Promise.race([run.done, feeding()]).finally(() => {
    signal?.removeEventListener('abort', stop);
    interruption.close();
    stop();
  });
  return { done, stop, listen: () => interruption.listen() };
}
