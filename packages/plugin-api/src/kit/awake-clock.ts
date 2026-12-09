/**
 * Time measured while this process was able to run (docs/TURN-LIFECYCLE.md T9). A wall-clock difference
 * counts a laptop's sleep, or a loop held for minutes, as time in which evidence could have arrived; every
 * window then expires at once on wake, judged on what was seen before. This clock subtracts those stretches.
 *
 * A stretch is detected, not reported: a heartbeat that comes `SUSPEND_GAP_MS` later than due, or any reading
 * that finds the last beat that late, records the gap since the last beat. Wall timestamps stay what callers
 * persist; only the subtraction lives in memory, so a restart forgets earlier gaps.
 */
export interface AwakeClock {
  /** Wall milliseconds since `at` (an epoch timestamp), less the stretches this process was suspended. */
  elapsedSince(at: number, now?: number): number;
  /** Called after a suspension is detected, with its length; returns the unsubscribe. */
  onResume(listener: (gapMs: number) => void): () => void;
}

export const SUSPEND_GAP_MS = 5_000;
const HEARTBEAT_MS = 1_000;
/** Gaps remembered; older ones no longer overlap any window still open. */
const GAP_MEMORY = 64;
const GAP_RETAIN_MS = 24 * 60 * 60_000;

interface Gap { from: number; to: number }

/** A clock with no suspension: plain wall differences. What tests and embedders without a heartbeat get. */
export const wallClock: AwakeClock = {
  elapsedSince: (at, now = Date.now()) => now - at,
  onResume: () => () => undefined,
};

export function createAwakeClock(options: { now?: () => number; heartbeatMs?: number; gapMs?: number } = {}): AwakeClock & { stop(): void } {
  const read = options.now ?? Date.now;
  const beat = options.heartbeatMs ?? HEARTBEAT_MS;
  const gapMs = options.gapMs ?? SUSPEND_GAP_MS;
  const gaps: Gap[] = [];
  const listeners = new Set<(gapMs: number) => void>();
  let last = read();
  let timer: ReturnType<typeof setInterval> | undefined;

  const check = (now: number): void => {
    const late = now - last - beat;
    if (late > gapMs) {
      const gap = { from: last + beat, to: now };
      gaps.push(gap);
      while (gaps.length > GAP_MEMORY || (gaps.length && gaps[0]!.to < now - GAP_RETAIN_MS)) gaps.shift();
      last = now;
      for (const listener of [...listeners]) queueMicrotask(() => { try { listener(gap.to - gap.from); } catch { /* the listener's own */ } });
      return;
    }
    if (now > last) last = now;
  };
  const ensure = (): void => {
    if (timer) return;
    last = read();
    timer = setInterval(() => check(read()), beat);
    timer.unref?.();
  };

  return {
    elapsedSince(at, now = read()) {
      ensure();
      check(read());
      let elapsed = now - at;
      for (const gap of gaps) {
        const from = Math.max(gap.from, at), to = Math.min(gap.to, now);
        if (to > from) elapsed -= to - from;
      }
      return elapsed;
    },
    onResume(listener) {
      ensure();
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
      listeners.clear();
    },
  };
}

let shared: (AwakeClock & { stop(): void }) | undefined;

/** The process's clock, shared by the core and in-process plugins so they agree on what was suspended. */
export function awakeClock(): AwakeClock {
  shared ??= createAwakeClock();
  return shared;
}
