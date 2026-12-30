import { type CliVersionRange } from './cli-version.js';
import type { TerminalSurfaceFrame, TerminalWriteReceipt } from './surface-grid.js';
import { type SurfaceReading } from './surface.js';
export interface SurfaceActuatorPasteOptions {
    readonly requireBracketedPaste?: boolean;
    readonly expectSurfaceEpoch?: number;
    readonly expectOutputRevision?: number;
}
export interface SurfaceActuatorKeysOptions {
    readonly expectSurfaceEpoch?: number;
    readonly expectOutputRevision?: number;
}
/** Structural write/read terminal control port compatible with `AgentTerminalControl` and `ComposerTxControl`. */
export interface SurfaceActuatorControl {
    paste(text: string, submit: boolean, options?: SurfaceActuatorPasteOptions): Promise<void>;
    keys(keys: string[], options?: SurfaceActuatorKeysOptions): Promise<void>;
    writePaste?(text: string, submit: boolean, options?: SurfaceActuatorPasteOptions): Promise<TerminalWriteReceipt | undefined>;
    writeKeys?(keys: string[], options?: SurfaceActuatorKeysOptions): Promise<TerminalWriteReceipt | undefined>;
    surfaceFrame?(options?: {
        overscanAbove?: number;
        overscanBelow?: number;
    }): Promise<TerminalSurfaceFrame | undefined>;
    screen?(options?: {
        styled?: boolean;
    }): Promise<string | undefined>;
}
export interface SurfaceWriteGuardOptions {
    readonly requireBracketedPaste?: boolean;
    readonly expectSurfaceEpoch?: number;
    readonly expectOutputRevision?: number;
    readonly version?: string;
    readonly verifiedVersions?: readonly CliVersionRange[];
    readonly canAct?: (frame: TerminalSurfaceFrame) => Promise<boolean> | boolean;
    readonly beforeWrite?: (frame: TerminalSurfaceFrame) => Promise<void> | void;
}
export type SurfaceActionFailureReason = 'frame_unavailable' | 'password_input' | 'pane_dead' | 'sync_active' | 'bracketed_paste_disabled' | 'surface_epoch_changed' | 'unverified_version' | 'precheck_rejected' | 'write_failed' | 'postcondition_timeout' | 'aborted';
export type SurfaceActionResult<T = undefined> = {
    readonly ok: true;
    readonly receipt?: TerminalWriteReceipt;
    readonly frame?: TerminalSurfaceFrame;
    readonly value?: T;
    readonly attempts: number;
} | {
    readonly ok: false;
    readonly reason: SurfaceActionFailureReason;
    readonly receipt?: TerminalWriteReceipt;
    readonly frame?: TerminalSurfaceFrame;
    readonly error?: unknown;
};
export interface SurfaceActionExpectOptions<T = undefined> {
    readonly expect?: (frame: TerminalSurfaceFrame) => T | false | undefined | Promise<T | false | undefined>;
    readonly timeoutMs?: number;
    readonly intervalMs?: number;
    readonly stableMs?: number;
    readonly wake?: (notify: () => void) => () => void;
    readonly signal?: AbortSignal;
}
export interface ActKeysOptions<T = undefined> extends SurfaceWriteGuardOptions, SurfaceActionExpectOptions<T> {
    readonly control: SurfaceActuatorControl;
    readonly keys: readonly string[];
    readonly readFrame?: () => Promise<TerminalSurfaceFrame | undefined>;
}
export interface ActPasteOptions<T = undefined> extends SurfaceWriteGuardOptions, SurfaceActionExpectOptions<T> {
    readonly control: SurfaceActuatorControl;
    readonly text: string;
    readonly submit?: boolean;
    readonly readFrame?: () => Promise<TerminalSurfaceFrame | undefined>;
}
export type InterruptOutcomeCheck = 'confirmed' | 'already_ended' | 'retracted' | 'target_changed' | 'retry' | false;
export type InterruptTransactionStatus = 'confirmed' | 'already_ended' | 'retracted' | 'target_changed' | 'blocked' | 'write_failed' | 'timeout' | 'aborted';
export interface InterruptTransactionOptions {
    readonly control: SurfaceActuatorControl;
    readonly read: () => Promise<{
        frame?: TerminalSurfaceFrame;
        reading: SurfaceReading;
    }>;
    /** Interrupt key to send (defaults to `'Escape'`, e.g. `'Escape'` / `'Esc'` / `'C-c'`). */
    readonly key?: string;
    /** Optional per-attempt key selector. */
    readonly keyForAttempt?: (attempt: number, frame: TerminalSurfaceFrame, reading: SurfaceReading) => string;
    /** Evaluates whether the interrupt settled, ended, retracted, target changed, or should retry early. */
    readonly checkOutcome: (frame: TerminalSurfaceFrame | undefined, reading: SurfaceReading, attempt: number) => InterruptOutcomeCheck | Promise<InterruptOutcomeCheck>;
    /** Pre-write target check evaluated before EVERY attempt (including retries). */
    readonly verifyTarget?: (frame: TerminalSurfaceFrame, reading: SurfaceReading, attempt: number) => Promise<boolean> | boolean;
    /** Optional hook run immediately before each interrupt key write. */
    readonly beforeWrite?: (frame: TerminalSurfaceFrame, reading: SurfaceReading, attempt: number) => Promise<void> | void;
    /** Anti-exit minimum cooldown between consecutive interrupt keys (ms). */
    readonly minRepeatGapMs?: number;
    /** Timestamp (ms) of a prior interrupt write to honor `minRepeatGapMs` across calls. */
    readonly lastInterruptAt?: number;
    /** Maximum number of interrupt key attempts. Defaults to 1. */
    readonly maxAttempts?: number;
    /** Per-attempt confirmation wait timeout (ms). Defaults to 1500. */
    readonly attemptTimeoutMs?: number;
    /** Fallback poll spacing (ms). Defaults to 50. */
    readonly intervalMs?: number;
    /** Event-driven wake source (e.g. `session.createWake(terminalId)`). */
    readonly wake?: (notify: () => void) => () => void;
    readonly signal?: AbortSignal;
    readonly now?: () => number;
}
export interface InterruptTransactionResult {
    readonly status: InterruptTransactionStatus;
    readonly attempts: number;
    readonly lastInterruptAt?: number;
    readonly receipt?: TerminalWriteReceipt;
    readonly frame?: TerminalSurfaceFrame;
    readonly reading?: SurfaceReading;
    readonly reason?: string;
    readonly error?: unknown;
}
/**
 * Whether `frame` reflects output at or after a host `TerminalWriteReceipt`.
 * Whenever `receipt.outputRevision` is present, requires `frame.outputRevision > receipt.outputRevision`
 * or an advancing `frame.surfaceEpoch > receipt.surfaceEpoch`.
 */
export declare function isAfterWriteReceipt(frame: TerminalSurfaceFrame, receipt: TerminalWriteReceipt | undefined): boolean;
/**
 * Guarded key actionability pipeline: verifies surface guards, sends keys with `expectSurfaceEpoch`,
 * captures host `TerminalWriteReceipt`, and optionally waits for a receipt-anchored postcondition.
 */
export declare function actKeys<T = undefined>(options: ActKeysOptions<T>): Promise<SurfaceActionResult<T>>;
/**
 * Guarded paste actionability pipeline: verifies surface & bracketed-paste guards, pastes text with
 * `expectSurfaceEpoch` / `requireBracketedPaste`, captures host `TerminalWriteReceipt`, and optionally
 * waits for a receipt-anchored postcondition.
 */
export declare function actPaste<T = undefined>(options: ActPasteOptions<T>): Promise<SurfaceActionResult<T>>;
/**
 * Unified TUI interrupt/stop engine with target re-verification, anti-exit `minRepeatGapMs` cooldown,
 * `expectSurfaceEpoch` guarding, receipt-anchored outcome checks, and bounded retries.
 */
export declare function runInterruptTransaction(options: InterruptTransactionOptions): Promise<InterruptTransactionResult>;
