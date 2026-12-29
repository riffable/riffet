import { isVerifiedCliVersion, type CliVersionRange } from './cli-version.js';
import type { TerminalSurfaceFrame, TerminalWriteReceipt } from './surface-grid.js';
import { surfaceFrameFromString, type SurfaceReading } from './surface.js';
import { waitFor } from './wait-for.js';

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
  surfaceFrame?(options?: { overscanAbove?: number; overscanBelow?: number }): Promise<TerminalSurfaceFrame | undefined>;
  screen?(options?: { styled?: boolean }): Promise<string | undefined>;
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

export type SurfaceActionFailureReason =
  | 'frame_unavailable'
  | 'password_input'
  | 'pane_dead'
  | 'sync_active'
  | 'bracketed_paste_disabled'
  | 'surface_epoch_changed'
  | 'unverified_version'
  | 'precheck_rejected'
  | 'write_failed'
  | 'postcondition_timeout'
  | 'aborted';

export type SurfaceActionResult<T = undefined> =
  | {
      readonly ok: true;
      readonly receipt?: TerminalWriteReceipt;
      readonly frame?: TerminalSurfaceFrame;
      readonly value?: T;
      readonly attempts: number;
    }
  | {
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

export type InterruptTransactionStatus =
  | 'confirmed'
  | 'already_ended'
  | 'retracted'
  | 'target_changed'
  | 'blocked'
  | 'write_failed'
  | 'timeout'
  | 'aborted';

export interface InterruptTransactionOptions {
  readonly control: SurfaceActuatorControl;
  readonly read: () => Promise<{ frame?: TerminalSurfaceFrame; reading: SurfaceReading }>;
  /** Interrupt key to send (defaults to `'Escape'`, e.g. `'Escape'` / `'Esc'` / `'C-c'`). */
  readonly key?: string;
  /** Optional per-attempt key selector. */
  readonly keyForAttempt?: (attempt: number, frame: TerminalSurfaceFrame, reading: SurfaceReading) => string;
  /** Evaluates whether the interrupt settled, ended, retracted, target changed, or should retry early. */
  readonly checkOutcome: (
    frame: TerminalSurfaceFrame | undefined,
    reading: SurfaceReading,
    attempt: number,
  ) => InterruptOutcomeCheck | Promise<InterruptOutcomeCheck>;
  /** Pre-write target check evaluated before EVERY attempt (including retries). */
  readonly verifyTarget?: (
    frame: TerminalSurfaceFrame,
    reading: SurfaceReading,
    attempt: number,
  ) => Promise<boolean> | boolean;
  /** Optional hook run immediately before each interrupt key write. */
  readonly beforeWrite?: (
    frame: TerminalSurfaceFrame,
    reading: SurfaceReading,
    attempt: number,
  ) => Promise<void> | void;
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

const ANSI_SGR = /\x1b\[[0-9:;]*m/;
const DEFAULT_EXPECT_TIMEOUT_MS = 2_000;
const DEFAULT_EXPECT_INTERVAL_MS = 50;
const DEFAULT_INTERRUPT_TIMEOUT_MS = 1_500;
const DEFAULT_INTERRUPT_INTERVAL_MS = 50;

/**
 * Whether `frame` reflects output at or after a host `TerminalWriteReceipt`.
 * Whenever `receipt.outputRevision` is present, requires `frame.outputRevision > receipt.outputRevision`
 * or an advancing `frame.surfaceEpoch > receipt.surfaceEpoch`.
 */
export function isAfterWriteReceipt(
  frame: TerminalSurfaceFrame,
  receipt: TerminalWriteReceipt | undefined,
): boolean {
  if (!receipt) return true;
  if (
    receipt.surfaceEpoch !== undefined
    && frame.surfaceEpoch !== undefined
    && frame.surfaceEpoch > receipt.surfaceEpoch
  ) {
    return true;
  }
  if (receipt.outputRevision !== undefined) {
    return frame.outputRevision !== undefined && frame.outputRevision > receipt.outputRevision;
  }
  if (receipt.surfaceEpoch !== undefined && frame.surfaceEpoch !== undefined) {
    return frame.surfaceEpoch >= receipt.surfaceEpoch;
  }
  return true;
}

function createFrameReader(
  control: SurfaceActuatorControl,
  override?: () => Promise<TerminalSurfaceFrame | undefined>,
): () => Promise<TerminalSurfaceFrame | undefined> {
  if (override) return override;
  let fallbackFrameId = 0;
  return async () => {
    if (control.surfaceFrame) return control.surfaceFrame();
    const raw = await control.screen?.({ styled: true });
    if (raw === undefined) return undefined;
    return surfaceFrameFromString(raw, {
      styleAvailable: ANSI_SGR.test(raw),
      frameId: ++fallbackFrameId,
      capturedAt: Date.now(),
    });
  };
}

function classifyWriteError(error: unknown): SurfaceActionFailureReason {
  const code = (error as { code?: unknown } | undefined)?.code;
  if (code === 'PASTE_MODE_INACTIVE') return 'bracketed_paste_disabled';
  if (code === 'SURFACE_EPOCH_MISMATCH') return 'surface_epoch_changed';
  return 'write_failed';
}

async function runAction<T>(
  options: SurfaceWriteGuardOptions & SurfaceActionExpectOptions<T> & {
    readonly control: SurfaceActuatorControl;
    readonly readFrame?: () => Promise<TerminalSurfaceFrame | undefined>;
  },
  write: (frame: TerminalSurfaceFrame, targetEpoch: number | undefined) => Promise<TerminalWriteReceipt | undefined>,
): Promise<SurfaceActionResult<T>> {
  if (options.signal?.aborted) return { ok: false, reason: 'aborted' };
  const readFrame = createFrameReader(options.control, options.readFrame);
  const frame = await readFrame();
  if (!frame) return { ok: false, reason: 'frame_unavailable' };
  if (frame.paneDead) return { ok: false, reason: 'pane_dead', frame };
  if (frame.passwordInput) return { ok: false, reason: 'password_input', frame };
  if (frame.syncActive === true) return { ok: false, reason: 'sync_active', frame };
  if (
    options.expectSurfaceEpoch !== undefined
    && frame.surfaceEpoch !== options.expectSurfaceEpoch
  ) {
    return { ok: false, reason: 'surface_epoch_changed', frame };
  }
  if (options.expectOutputRevision !== undefined && frame.outputRevision !== options.expectOutputRevision) {
    return { ok: false, reason: 'surface_epoch_changed', frame };
  }
  if (options.verifiedVersions !== undefined) {
    const verified = options.version !== undefined
      && options.verifiedVersions.some(range => isVerifiedCliVersion(range, options.version));
    if (!verified) return { ok: false, reason: 'unverified_version', frame };
  }
  if (options.requireBracketedPaste && frame.modes?.bracketedPaste === false) {
    return { ok: false, reason: 'bracketed_paste_disabled', frame };
  }
  if (options.canAct) {
    try {
      if (!(await options.canAct(frame))) {
        return { ok: false, reason: 'precheck_rejected', frame };
      }
    } catch (error) {
      return { ok: false, reason: 'precheck_rejected', frame, error };
    }
  }
  if (options.signal?.aborted) return { ok: false, reason: 'aborted', frame };

  if (options.beforeWrite) {
    try {
      await options.beforeWrite(frame);
    } catch (error) {
      return { ok: false, reason: 'precheck_rejected', frame, error };
    }
  }
  if (options.signal?.aborted) return { ok: false, reason: 'aborted', frame };

  const targetEpoch = options.expectSurfaceEpoch ?? frame.surfaceEpoch;
  let receipt: TerminalWriteReceipt | undefined;
  try {
    receipt = await write(frame, targetEpoch);
  } catch (error) {
    return { ok: false, reason: classifyWriteError(error), frame, error };
  }

  if (!options.expect) {
    return {
      ok: true,
      ...(receipt !== undefined ? { receipt } : {}),
      frame,
      attempts: 1,
    };
  }

  let latestFrame: TerminalSurfaceFrame = frame;
  let stableSinceWall: number | undefined;
  let stableSinceFrame: number | undefined;
  const stableMs = options.stableMs ?? 0;

  const matched = await waitFor<{ readonly value: T; readonly frame: TerminalSurfaceFrame }>(
    async () => {
      const next = await readFrame();
      if (!next) return false;
      latestFrame = next;
      if (!isAfterWriteReceipt(next, receipt)) return false;
      if (next.syncActive === true) return false;
      const value = await options.expect!(next);
      if (value === false || value === undefined) {
        stableSinceWall = undefined;
        stableSinceFrame = undefined;
        return false;
      }
      if (stableMs <= 0) return { value, frame: next };
      if (next.coverage === 'continuous' && next.quietMs !== undefined && next.quietMs >= stableMs) {
        return { value, frame: next };
      }
      const now = Date.now();
      stableSinceWall ??= now;
      stableSinceFrame ??= next.capturedAt;
      if (Math.max(now - stableSinceWall, next.capturedAt - stableSinceFrame) >= stableMs) {
        return { value, frame: next };
      }
      return false;
    },
    {
      timeoutMs: options.timeoutMs ?? DEFAULT_EXPECT_TIMEOUT_MS,
      intervalMs: options.intervalMs ?? DEFAULT_EXPECT_INTERVAL_MS,
      wake: options.wake,
      signal: options.signal,
    },
  );

  if (options.signal?.aborted) {
    return {
      ok: false,
      reason: 'aborted',
      ...(receipt !== undefined ? { receipt } : {}),
      frame: latestFrame,
    };
  }
  if (!matched) {
    return {
      ok: false,
      reason: 'postcondition_timeout',
      ...(receipt !== undefined ? { receipt } : {}),
      frame: latestFrame,
    };
  }
  return {
    ok: true,
    ...(receipt !== undefined ? { receipt } : {}),
    frame: matched.frame,
    value: matched.value,
    attempts: 1,
  };
}

/**
 * Guarded key actionability pipeline: verifies surface guards, sends keys with `expectSurfaceEpoch`,
 * captures host `TerminalWriteReceipt`, and optionally waits for a receipt-anchored postcondition.
 */
export function actKeys<T = undefined>(options: ActKeysOptions<T>): Promise<SurfaceActionResult<T>> {
  return runAction(options, async (_frame, targetEpoch) => {
    const keyOpts: SurfaceActuatorKeysOptions | undefined = options.expectOutputRevision !== undefined
      ? { expectSurfaceEpoch: targetEpoch, expectOutputRevision: options.expectOutputRevision }
      : targetEpoch !== undefined ? { expectSurfaceEpoch: targetEpoch }
      : undefined;
    const keys = [...options.keys];
    if (options.control.writeKeys) {
      return keyOpts ? options.control.writeKeys(keys, keyOpts) : options.control.writeKeys(keys);
    }
    await (keyOpts ? options.control.keys(keys, keyOpts) : options.control.keys(keys));
    return undefined;
  });
}

/**
 * Guarded paste actionability pipeline: verifies surface & bracketed-paste guards, pastes text with
 * `expectSurfaceEpoch` / `requireBracketedPaste`, captures host `TerminalWriteReceipt`, and optionally
 * waits for a receipt-anchored postcondition.
 */
export function actPaste<T = undefined>(options: ActPasteOptions<T>): Promise<SurfaceActionResult<T>> {
  return runAction(options, async (_frame, targetEpoch) => {
    const pasteOpts: SurfaceActuatorPasteOptions | undefined =
      options.requireBracketedPaste !== undefined || targetEpoch !== undefined || options.expectOutputRevision !== undefined
        ? {
            ...(options.requireBracketedPaste !== undefined ? { requireBracketedPaste: options.requireBracketedPaste } : {}),
            ...(targetEpoch !== undefined ? { expectSurfaceEpoch: targetEpoch } : {}),
            ...(options.expectOutputRevision !== undefined ? { expectOutputRevision: options.expectOutputRevision } : {}),
          }
        : undefined;
    const submit = options.submit ?? false;
    if (options.control.writePaste) {
      return pasteOpts
        ? options.control.writePaste(options.text, submit, pasteOpts)
        : options.control.writePaste(options.text, submit);
    }
    await (pasteOpts ? options.control.paste(options.text, submit, pasteOpts) : options.control.paste(options.text, submit));
    return undefined;
  });
}

type TerminalInterruptOutcome = 'confirmed' | 'already_ended' | 'retracted' | 'target_changed';

function isTerminalOutcome(outcome: InterruptOutcomeCheck): outcome is TerminalInterruptOutcome {
  return outcome === 'confirmed'
    || outcome === 'already_ended'
    || outcome === 'retracted'
    || outcome === 'target_changed';
}

/**
 * Unified TUI interrupt/stop engine with target re-verification, anti-exit `minRepeatGapMs` cooldown,
 * `expectSurfaceEpoch` guarding, receipt-anchored outcome checks, and bounded retries.
 */
export async function runInterruptTransaction(
  options: InterruptTransactionOptions,
): Promise<InterruptTransactionResult> {
  const {
    control,
    read,
    key = 'Escape',
    keyForAttempt,
    checkOutcome,
    verifyTarget,
    beforeWrite,
    minRepeatGapMs = 0,
    maxAttempts = 1,
    attemptTimeoutMs = DEFAULT_INTERRUPT_TIMEOUT_MS,
    intervalMs = DEFAULT_INTERRUPT_INTERVAL_MS,
    wake,
    signal,
    now = Date.now,
  } = options;

  const limit = Math.max(1, maxAttempts);
  let lastInterruptAt = options.lastInterruptAt;
  let attempts = 0;
  let lastReceipt: TerminalWriteReceipt | undefined;
  let latest: { frame?: TerminalSurfaceFrame; reading: SurfaceReading } | undefined;

  const buildResult = (
    status: InterruptTransactionStatus,
    extra: Partial<Pick<InterruptTransactionResult, 'reason' | 'error'>> = {},
  ): InterruptTransactionResult => ({
    status,
    attempts,
    ...(lastInterruptAt !== undefined ? { lastInterruptAt } : {}),
    ...(lastReceipt !== undefined ? { receipt: lastReceipt } : {}),
    ...(latest?.frame !== undefined ? { frame: latest.frame } : {}),
    ...(latest?.reading !== undefined ? { reading: latest.reading } : {}),
    ...extra,
  });

  for (let attempt = 1; attempt <= limit; attempt++) {
    if (signal?.aborted) return buildResult('aborted');

    latest = await read();
    const preOutcome = await checkOutcome(latest.frame, latest.reading, attempt - 1);
    if (isTerminalOutcome(preOutcome)) {
      return buildResult(preOutcome);
    }
    if (!latest.frame) return buildResult('blocked', { reason: 'frame_unavailable' });
    if (latest.frame.paneDead) return buildResult('already_ended', { reason: 'pane_dead' });
    if (latest.frame.passwordInput || latest.reading.reason === 'password_input') {
      return buildResult('blocked', { reason: 'password_input' });
    }

    if (verifyTarget && !(await verifyTarget(latest.frame, latest.reading, attempt))) {
      return buildResult('target_changed');
    }

    // Enforce anti-exit cooldown before sending another interrupt key while still listening for early settlement.
    if (lastInterruptAt !== undefined && minRepeatGapMs > 0) {
      const remaining = minRepeatGapMs - (now() - lastInterruptAt);
      if (remaining > 0) {
        const settledDuringCooldown = await waitFor<TerminalInterruptOutcome>(
          async () => {
            latest = await read();
            const outcome = await checkOutcome(latest.frame, latest.reading, attempt - 1);
            return isTerminalOutcome(outcome) ? outcome : false;
          },
          {
            timeoutMs: remaining,
            intervalMs: Math.min(intervalMs, remaining),
            wake,
            signal,
            maxStallAllowanceMs: 0,
          },
        );
        if (signal?.aborted) return buildResult('aborted');
        if (settledDuringCooldown) return buildResult(settledDuringCooldown);

        // Re-read and re-verify target after waiting through cooldown.
        latest = await read();
        const postCooldownOutcome = await checkOutcome(latest.frame, latest.reading, attempt - 1);
        if (isTerminalOutcome(postCooldownOutcome)) return buildResult(postCooldownOutcome);
        if (!latest.frame) return buildResult('blocked', { reason: 'frame_unavailable' });
        if (latest.frame.paneDead) return buildResult('already_ended', { reason: 'pane_dead' });
        if (latest.frame.passwordInput || latest.reading.reason === 'password_input') {
          return buildResult('blocked', { reason: 'password_input' });
        }
        if (verifyTarget && !(await verifyTarget(latest.frame, latest.reading, attempt))) {
          return buildResult('target_changed');
        }
      }
    }

    if (signal?.aborted) return buildResult('aborted');
    const targetFrame = latest.frame;
    if (beforeWrite) {
      await beforeWrite(targetFrame, latest.reading, attempt);
    }

    const sendKey = keyForAttempt ? keyForAttempt(attempt, targetFrame, latest.reading) : key;
    const keyOpts: SurfaceActuatorKeysOptions | undefined = targetFrame.surfaceEpoch !== undefined
      ? { expectSurfaceEpoch: targetFrame.surfaceEpoch }
      : undefined;

    let receipt: TerminalWriteReceipt | undefined;
    try {
      if (control.writeKeys) {
        receipt = await (keyOpts ? control.writeKeys([sendKey], keyOpts) : control.writeKeys([sendKey]));
      } else {
        await (keyOpts ? control.keys([sendKey], keyOpts) : control.keys([sendKey]));
      }
    } catch (error) {
      const code = (error as { code?: unknown } | undefined)?.code;
      if (code === 'SURFACE_EPOCH_MISMATCH') {
        return buildResult('target_changed', { reason: 'surface_epoch_changed', error });
      }
      return buildResult('write_failed', { error });
    }

    attempts += 1;
    lastInterruptAt = now();
    if (receipt !== undefined) lastReceipt = receipt;

    const awaited = await waitFor<TerminalInterruptOutcome | 'retry'>(
      async () => {
        latest = await read();
        if (latest.frame?.syncActive === true) return false;
        const outcome = await checkOutcome(latest.frame, latest.reading, attempt);
        if (outcome === 'already_ended' || outcome === 'retracted' || outcome === 'target_changed') {
          return outcome;
        }
        if (latest.frame && !isAfterWriteReceipt(latest.frame, receipt)) {
          return false;
        }
        if (outcome === 'confirmed' || outcome === 'retry') {
          return outcome;
        }
        return false;
      },
      {
        timeoutMs: attemptTimeoutMs,
        intervalMs,
        wake,
        signal,
        maxStallAllowanceMs: 0,
      },
    );

    if (signal?.aborted) return buildResult('aborted');
    if (awaited && isTerminalOutcome(awaited)) {
      return buildResult(awaited);
    }
    // Otherwise ('retry' or attempt timeout), loop to next attempt if budget remains.
  }

  return buildResult('timeout');
}
