import { expect, it, vi } from 'vitest';
import { Playback, type PlaybackEvent } from '../packages/voice/src/playback.js';

function segment(text: string) {
  return { text, start: 0, end: text.length, key: text };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((ok) => { resolve = ok; });
  return { promise, resolve };
}

it('pulls at most one sentence ahead and drains the source on finish', async () => {
  const source: string[] = [];
  const firstAudio = deferred<string>();
  const firstPlayed = deferred<void>();
  const played: string[] = [];
  const submitted: string[] = [];
  const playback = new Playback({
    synthesize(part) {
      submitted.push(part.text);
      return part.index === 0 ? firstAudio.promise : Promise.resolve(part.text);
    },
    play(part, audio) {
      played.push(audio);
      return part.index === 0 ? firstPlayed.promise : Promise.resolve();
    },
  });
  const run = playback.start(() => source.length ? segment(source.shift()!) : undefined);
  source.push('a', 'b', 'c');
  run.notify();
  run.finish();
  expect(submitted).toEqual(['a']);
  firstAudio.resolve('a');
  await firstAudio.promise;
  expect(submitted).toEqual(['a', 'b']);
  await Promise.resolve(); // b is buffered while a still plays
  expect(played).toEqual(['a']);
  expect(source).toEqual(['c']);
  firstPlayed.resolve();
  expect(await run.done).toBe('completed');
  expect(played).toEqual(['a', 'b', 'c']);
});

it('stops the player first and ignores both late receipts even if the adapters ignore abort', async () => {
  const oldPlayed = deferred<void>();
  const oldAudio = deferred<string>();
  const aborted: string[] = [];
  const events: PlaybackEvent[] = [];
  const playback = new Playback({
    synthesize(part, signal) {
      if (part.index === 0) return Promise.resolve(part.text);
      signal.addEventListener('abort', () => aborted.push('synth'));
      return oldAudio.promise;
    },
    play(part, audio, signal) {
      signal.addEventListener('abort', () => aborted.push('player'));
      return audio === 'a' ? oldPlayed.promise : Promise.resolve();
    },
    observe: (event) => events.push(event),
  });
  const oldSource = ['a', 'b'].map(segment);
  const old = playback.start(() => oldSource.shift());
  await Promise.resolve();
  const newSource = [segment('c')];
  const current = playback.start(() => newSource.shift());
  expect(aborted).toEqual(['player', 'synth']);
  expect(await old.done).toBe('stopped');
  old.stop();
  old.notify();
  old.finish();
  oldPlayed.resolve();
  oldAudio.resolve('b');
  current.finish();
  expect(await current.done).toBe('completed');
  expect(events.filter(({ type }) => type === 'played')).toEqual([
    { type: 'played', part: { ...segment('c'), playbackId: current.playbackId, index: 0 } },
  ]);
  expect(events.some(({ type, part }) => type === 'ready' && part.text === 'b')).toBe(false);
});

it('keeps the newest playback when an abort callback synchronously starts another one', async () => {
  let newest!: ReturnType<Playback<void>['start']>;
  const playback = new Playback<void>({
    synthesize(_, signal) {
      signal.addEventListener('abort', () => { newest = playback.start(() => undefined); });
      return new Promise(() => {});
    },
    play: async () => {},
  });
  const old = playback.start(() => segment('a'));
  const replaced = playback.start(() => { throw new Error('stale read'); });
  newest.finish();
  expect(await Promise.all([old.done, replaced.done, newest.done])).toEqual(['stopped', 'stopped', 'completed']);
});

it('rejects done and cancels active playback if observing prefetched audio throws', async () => {
  const failure = new Error('observer failed');
  let player!: AbortSignal;
  const playback = new Playback<void>({
    synthesize: async () => {},
    play(_, __, signal) {
      player = signal;
      return new Promise(() => {});
    },
    observe({ type, part }) {
      if (type === 'ready' && part.index === 1) throw failure;
    },
  });
  const source = ['a', 'b'].map(segment);
  const run = playback.start(() => source.shift());
  run.finish();
  await expect(run.done).rejects.toBe(failure);
  expect(player.aborted).toBe(true);
});

it('revisits a deferred clause before playback drains even when the model pauses', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  try {
    const firstPlayed = deferred<void>();
    const submitted: string[] = [];
    const player = new Playback({
      synthesize(part) {
        submitted.push(part.text);
        return new Promise<string>(resolve => setTimeout(() => resolve(part.text), 200));
      },
      durationMs: () => 2_000,
      play: () => firstPlayed.promise,
    });
    const parts = ['one', 'two'];
    const run = player.start(remainingMs => {
      if (remainingMs !== undefined && remainingMs <= 300 && parts.length) return segment(parts.shift()!);
    });
    await vi.advanceTimersByTimeAsync(1_600);
    expect(submitted).toEqual(['one']);
    await vi.advanceTimersByTimeAsync(100);
    expect(submitted).toEqual(['one', 'two']);
    await vi.advanceTimersByTimeAsync(200);
    firstPlayed.resolve();
    run.finish();
    expect(await run.done).toBe('completed');
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it('uses the playback receipt to retry a deferred read if the duration is unknown', async () => {
  const first = deferred<void>();
  const played: string[] = [];
  const player = new Playback({
    synthesize: async part => part.text,
    play(part) {
      played.push(part.text);
      return part.index === 0 ? first.promise : Promise.resolve();
    },
  });
  const parts = ['one', 'two'];
  const run = player.start(remainingMs => remainingMs === 0 && parts.length ? segment(parts.shift()!) : undefined);
  await Promise.resolve();
  expect(played).toEqual(['one']);
  first.resolve();
  run.finish();
  expect(await run.done).toBe('completed');
  expect(played).toEqual(['one', 'two']);
});
