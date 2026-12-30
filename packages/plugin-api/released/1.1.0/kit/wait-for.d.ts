/**
 * Condition wait for anything another process does: a TUI repainting, a transcript row, a hook, an RPC reply.
 * See docs/DELIVERY.md (等待原语).
 *
 * Two rules keep a busy server from turning "already happened" into "timed out":
 *
 *   final probe       the condition is read once more after the deadline. After an event-loop stall Node runs
 *                     expired timers before it reads the I/O that arrived meanwhile, so a wait without this
 *                     loses every race the stall decides.
 *   stall allowance   a poll that wakes later than its interval (the loop was blocked) moves the deadline by
 *                     the lateness, up to `maxStallAllowanceMs`: the window measures time the wait was given,
 *                     not wall time the loop spent elsewhere.
 *
 * A timeout only says the window ran out. What the caller does next (keep watching at a slower cadence,
 * hand over to a later stage, report to the user) is its own decision; dropping the tracking is not one.
 */
export interface WaitForOptions {
    timeoutMs: number;
    /** Poll spacing. The probe also runs whenever `wake` fires. */
    intervalMs: number;
    /** Registers a callback that re-runs the probe at once (a hook landed, a status changed); returns its unregister. */
    wake?: (notify: () => void) => () => void;
    /** Stops the wait early; the result is then `undefined` without a final probe. */
    signal?: AbortSignal;
    /** Most the deadline may move for stalls. Defaults to the timeout itself. */
    maxStallAllowanceMs?: number;
}
type Probe<T> = () => T | false | undefined | Promise<T | false | undefined>;
/** Resolves with the probe's first value that is neither `false` nor `undefined`, or `undefined` once the window is spent. */
export declare function waitFor<T>(probe: Probe<T>, options: WaitForOptions): Promise<T | undefined>;
export {};
