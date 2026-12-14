import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scheduleRevealLanding } from './useTranscriptFocus';

function deferredAnimation() {
  let resolveFinished!: () => void;
  const finished = new Promise<void>((resolve) => { resolveFinished = resolve; });
  const animation = {
    playState: 'running',
    pending: false,
    transitionProperty: 'grid-template-rows',
    finished,
  } as unknown as Animation;
  return {
    animation,
    finish: () => {
      (animation as { playState: AnimationPlayState }).playState = 'finished';
      resolveFinished();
    },
  };
}

describe('scheduleRevealLanding', () => {
  let nextFrameId = 1;
  let frames = new Map<number, FrameRequestCallback>();
  const originalWindow = globalThis.window;
  const originalRaf = globalThis.requestAnimationFrame;
  const originalCancelRaf = globalThis.cancelAnimationFrame;

  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  };

  const flushFrame = () => {
    const batch = [...frames.entries()];
    frames.clear();
    for (const [, callback] of batch) callback(Date.now());
  };

  beforeEach(() => {
    vi.useFakeTimers();
    nextFrameId = 1;
    frames = new Map();
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout },
    });
    globalThis.requestAnimationFrame = (callback: FrameRequestCallback) => {
      const id = nextFrameId++;
      frames.set(id, callback);
      return id;
    };
    globalThis.cancelAnimationFrame = (id: number) => {
      frames.delete(id);
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: originalWindow });
    globalThis.requestAnimationFrame = originalRaf;
    globalThis.cancelAnimationFrame = originalCancelRaf;
  });

  it('retries once after one frame when no transitions run and never loops at 60fps', () => {
    let retries = 0;
    const dispose = scheduleRevealLanding({
      findTransitions: () => [],
      onRetry: () => { retries += 1; },
    });

    expect(retries).toBe(0);
    flushFrame();
    expect(retries).toBe(1);
    // No further rAF is queued when idle.
    expect(frames.size).toBe(0);

    // Bounded safety fallbacks fire at most twice (250ms and 1500ms) if never disposed.
    vi.advanceTimersByTime(250);
    expect(retries).toBe(2);
    expect(frames.size).toBe(0);

    vi.advanceTimersByTime(1250);
    expect(retries).toBe(3);
    expect(frames.size).toBe(0);

    // Completely idle afterward.
    vi.advanceTimersByTime(10_000);
    expect(retries).toBe(3);
    dispose();
  });

  it('waits for running CSS transitions (including nested second-commit ones) before retrying', async () => {
    const outer = deferredAnimation();
    const inner = deferredAnimation();
    let stage: 'outer' | 'inner' | 'done' = 'outer';
    let retries = 0;

    const dispose = scheduleRevealLanding({
      findTransitions: () => (stage === 'outer' ? [outer.animation] : stage === 'inner' ? [inner.animation] : []),
      onRetry: () => { retries += 1; },
    });

    // Frame 1 finds the outer transition and waits without re-rendering during it.
    flushFrame();
    expect(retries).toBe(0);
    vi.advanceTimersByTime(250);
    expect(retries).toBe(0);

    // Outer transition finishes, inner transition starts on the next commit.
    stage = 'inner';
    outer.finish();
    await flushMicrotasks();
    flushFrame(); // settled() yields one frame
    await flushMicrotasks();
    expect(retries).toBe(1);

    // Next frame probes again, finds the nested transition, and waits on it.
    flushFrame();
    expect(retries).toBe(1);

    stage = 'done';
    inner.finish();
    await flushMicrotasks();
    flushFrame(); // settled() yields one frame
    await flushMicrotasks();
    expect(retries).toBe(2);

    dispose();
  });

  it('cancels pending frames, timers, and in-flight transition callbacks on dispose', async () => {
    const transition = deferredAnimation();
    let retries = 0;
    const dispose = scheduleRevealLanding({
      findTransitions: () => [transition.animation],
      onRetry: () => { retries += 1; },
    });

    flushFrame();
    dispose();

    transition.finish();
    await flushMicrotasks();
    flushFrame();
    await flushMicrotasks();
    vi.advanceTimersByTime(5_000);
    expect(retries).toBe(0);
  });
});
