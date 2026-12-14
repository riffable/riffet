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
export declare const SUSPEND_GAP_MS = 5000;
/** A clock with no suspension: plain wall differences. What tests and embedders without a heartbeat get. */
export declare const wallClock: AwakeClock;
export declare function createAwakeClock(options?: {
    now?: () => number;
    heartbeatMs?: number;
    gapMs?: number;
}): AwakeClock & {
    stop(): void;
};
/** The process's clock, shared by the core and in-process plugins so they agree on what was suspended. */
export declare function awakeClock(): AwakeClock;
