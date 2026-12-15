import { submitExclusive } from './surface-submit.js';
import { isAfterWriteReceipt } from './surface-actuator.js';
import { matchGridWrappedRows, matchWrappedRows, wipeOwnedComposer } from './surface-draft.js';
import type { TerminalSurfaceFrame, TerminalWriteReceipt } from './surface-grid.js';
import type { SurfaceReading, SurfaceZone } from './surface.js';
import { waitFor } from './wait-for.js';

export interface PasteStep<TState = unknown> {
  readonly kind: 'text' | 'image' | 'attachment';
  readonly text: string;
  /** Optional target zone for default verification (`'composer'` by default). */
  readonly zone?: 'composer' | 'overlay' | 'frame';
  /** Optional custom verification for this step; defaults to `matchesDraftCodec` (or zone check). */
  readonly verify?: (
    frame: TerminalSurfaceFrame,
    reading: SurfaceReading,
    accumulatedText: string,
    state?: TState,
  ) => boolean;
}

export interface DraftCodec<TState = unknown> {
  /** Normalize expected text the way this CLI renders it (e.g. `\r\n` -> `\n`, `\t` -> 4 spaces). */
  readonly normalize?: (rawText: string) => string;
  /** Split input into ordered paste steps (e.g. images first, then text). Defaults to one `text` step. */
  readonly chunk?: (rawText: string) => readonly PasteStep<TState>[];
  /** Match collapsed paste chips such as `[Pasted text #1 +5 lines]`. */
  readonly matchChip?: (draftText: string, expectedText: string, frame: TerminalSurfaceFrame, reading: SurfaceReading) => boolean;
  /** Match CLI-specific scrolled or decorated representations (e.g. `↑ N more lines`). */
  readonly matchCustom?: (frame: TerminalSurfaceFrame, reading: SurfaceReading, expectedText: string) => boolean;
  /** True when the visible draft is attributable strictly to our attempted paste (safe to wipe). */
  readonly isOwnedPrefix?: (draftText: string, attemptedText: string, frame: TerminalSurfaceFrame, reading: SurfaceReading) => boolean;
}

export interface ComposerWipePolicy<TState = unknown> {
  /** Keys sent to clear an owned draft; Ctrl-C is forbidden by default. */
  readonly keys?: readonly string[];
  readonly keyPauseMs?: number;
  readonly afterKeyWaitMs?: number;
  readonly maxRounds?: number;
  readonly maxStalls?: number;
  /** Brief settle delay after wipe finishes to verify delayed PTY paste bytes do not reappear. */
  readonly settleMs?: number;
  /** Additional gate required before/after wipe (e.g. confirming no leftover image attachments). */
  readonly canWithdraw?: (
    frame: TerminalSurfaceFrame | undefined,
    reading: SurfaceReading,
    state?: TState,
  ) => Promise<boolean> | boolean;
  /** Abort wipe immediately when true (e.g. native turn opened or stop requested). */
  readonly abortCheck?: () => Promise<boolean> | boolean;
}

export interface ComposerSubmitPolicy<TState = unknown> {
  readonly mode: 'single' | 'guarded_retry';
  /** Key sent to submit the staged draft. Defaults to `'Enter'`. */
  readonly enterKey?: string;
  /** Optional minimum delay between confirming the staged paste and pressing Enter. */
  readonly postPasteCooldownMs?: number;
  /** For `guarded_retry`: minimum gap in ms between consecutive Enter presses (anti-coalesce cooldown). */
  readonly minResendGapMs?: number;
  /** For `guarded_retry`: maximum retry Enter presses after the initial Enter. */
  readonly maxRetries?: number;
  /** Confirmation window after the initial Enter (ms). */
  readonly confirmTimeoutMs?: number;
  /** Fallback poll spacing during confirmation (ms). */
  readonly confirmIntervalMs?: number;
  /** True when the frame is a transient post-Enter echo/redraw that must not trigger a resend. */
  readonly isTransientFrame?: (frame: TerminalSurfaceFrame, reading: SurfaceReading, state?: TState) => boolean;
  /** Authoritative proof that the CLI took the submitted input. */
  readonly isTaken?: (
    frame: TerminalSurfaceFrame | undefined,
    reading: SurfaceReading,
    state?: TState,
  ) => Promise<boolean> | boolean;
  /** True when an approval/choice/dialog overlay appeared after Enter; aborts any resend immediately. */
  readonly abortOverlay?: (frame: TerminalSurfaceFrame, reading: SurfaceReading, state?: TState) => boolean;
  /** Final gate checked immediately before any retry Enter; must return true to allow resending. */
  readonly canResend?: (
    frame: TerminalSurfaceFrame,
    reading: SurfaceReading,
    attempt: number,
    state?: TState,
  ) => Promise<boolean> | boolean;
}

export interface ComposerStageRetryPolicy<TState = unknown> {
  /** Total staging attempts including the initial attempt (e.g. 2 = 1 initial + 1 wipe-and-retry). */
  readonly maxAttempts: number;
  /** Optional backoff delay in ms after wiping a failed/corrupted paste before retrying. */
  readonly backoffMs?: (attempt: number) => number;
  /**
   * Optional early corruption detector (e.g. mangled cold-resume paste): cuts the stage wait short,
   * marks the visible draft erasable as our failed paste, wipes it cleanly, and retries staging.
   */
  readonly isCorrupted?: (frame: TerminalSurfaceFrame, reading: SurfaceReading, state?: TState) => boolean;
}

export interface ComposerPasteOptions {
  readonly requireBracketedPaste?: boolean;
  readonly expectSurfaceEpoch?: number;
  readonly expectOutputRevision?: number;
}

export interface ComposerKeysOptions {
  readonly expectSurfaceEpoch?: number;
  readonly expectOutputRevision?: number;
}

export interface ComposerTxControl {
  paste(text: string, submit: boolean, options?: ComposerPasteOptions): Promise<void>;
  keys(keys: string[], options?: ComposerKeysOptions): Promise<void>;
  /** Receipt-returning paste writer (preferred over `paste` when provided). */
  writePaste?(text: string, submit: boolean, options?: ComposerPasteOptions): Promise<TerminalWriteReceipt | undefined>;
  /** Receipt-returning key writer (preferred over `keys` when provided). */
  writeKeys?(keys: string[], options?: ComposerKeysOptions): Promise<TerminalWriteReceipt | undefined>;
}

export interface ComposerSurfaceSample<TState = undefined> {
  readonly frame?: TerminalSurfaceFrame;
  readonly reading: SurfaceReading;
  readonly state?: TState;
}

export interface ComposerTxOptions<TState = undefined> {
  readonly control: ComposerTxControl;
  readonly read: (expectedOwnedText?: string) => Promise<ComposerSurfaceSample<TState>>;
  readonly text: string;
  readonly codec?: DraftCodec<TState>;
  /** Optional event-driven wake source (e.g. `session.createWake(terminalId)`). */
  readonly wake?: (notify: () => void) => () => void;
  /** Reject precheck when the terminal explicitly reports `frame.modes?.bracketedPaste === false`. */
  readonly requireBracketedPaste?: boolean;
  /** Optional custom precheck gate in addition to `!passwordInput`, bracketed paste, and `main_composer`. */
  readonly canStart?: (frame: TerminalSurfaceFrame, reading: SurfaceReading, state?: TState) => Promise<boolean> | boolean;
  /** Invoked once immediately after precheck succeeds and before the first paste write. */
  readonly commitFence: () => Promise<void>;
  /** Optional abort check evaluated during staging and before pressing Enter. */
  readonly abortCheck?: () => Promise<boolean> | boolean;
  /** Per-step timeout waiting for pasted text to render in the composer. Defaults to 4000 ms. */
  readonly stageTimeoutMs?: number;
  /** Continuous lease held by the caller. Allows one submission, no withdrawal or restaging. */
  readonly exclusive?: {
    /** Absolute upper bound in units of now(). */
    readonly deadline: number;
    /** Replace old input before the dispatch fence. No reset is permitted by default. */
    readonly reset?: {
      /** Grant only for this send, from the host's replaceInput flag. */
      readonly authorized: boolean;
      /** One editor action, delivered in one write. Never submit or interrupt as a fallback. */
      readonly keys: readonly [string, ...string[]];
      /** Driver-specific restrictions in addition to the idle, nonempty main-composer check. */
      readonly canReset: (frame: TerminalSurfaceFrame, reading: SurfaceReading, state?: TState) => boolean;
    };
    /** Persist staging progress outside the transport's error handler. */
    readonly onPaste?: (receipt?: TerminalWriteReceipt) => void;
    /** Synchronous authorization before Enter, repeated only on a proven zero-byte refusal. */
    readonly beforeEnter: (frame: TerminalSurfaceFrame, reading: SurfaceReading, state?: TState) => boolean;
  };
  /** Fallback poll interval while waiting for staged text. Defaults to 80 ms. */
  readonly stageIntervalMs?: number;
  /** Optional wipe-and-retry policy for corrupted or incomplete staging attempts before Enter. */
  readonly stageRetries?: ComposerStageRetryPolicy<TState>;
  readonly wipe?: ComposerWipePolicy<TState>;
  readonly submit: ComposerSubmitPolicy<TState>;
  /** Optional clock override (defaults to `Date.now`). */
  readonly now?: () => number;
}

export type ComposerTxBlockReason =
  | 'frame_unavailable'
  | 'password_input'
  | 'bracketed_paste_disabled'
  | 'surface_epoch_changed'
  | 'not_ready'
  | 'reset_unconfirmed'
  | 'foreign_draft'
  | 'precheck_rejected';

export type ComposerTxResult<TState = undefined> =
  | {
      readonly status: 'blocked';
      readonly reason: ComposerTxBlockReason;
      readonly frame?: TerminalSurfaceFrame;
      readonly reading: SurfaceReading;
      readonly state?: TState;
      readonly receipt?: TerminalWriteReceipt;
    }
  | {
      readonly status: 'withdrawn';
      readonly clean: boolean;
      readonly reason: string;
      readonly frame?: TerminalSurfaceFrame;
      readonly reading: SurfaceReading;
      readonly state?: TState;
      readonly receipt?: TerminalWriteReceipt;
    }
  | {
      readonly status: 'submitted';
      readonly enterCount: number;
      readonly frame?: TerminalSurfaceFrame;
      readonly reading: SurfaceReading;
      readonly state?: TState;
      readonly receipt?: TerminalWriteReceipt;
    }
  | {
      readonly status: 'unconfirmed';
      readonly reason: string;
      readonly enterCount: number;
      readonly frame?: TerminalSurfaceFrame;
      readonly reading: SurfaceReading;
      readonly state?: TState;
      readonly receipt?: TerminalWriteReceipt;
    };

export type ConfirmResendAction =
  | 'submitted'
  | 'aborted'
  | 'continue'
  | { readonly action?: 'submitted' | 'aborted' | 'continue'; readonly receipt?: TerminalWriteReceipt }
  | void;

export interface ConfirmSubmittedComposerOptions<TState = undefined> {
  readonly read: (expectedOwnedText?: string) => Promise<ComposerSurfaceSample<TState>>;
  readonly text: string;
  readonly codec?: DraftCodec<TState>;
  /** Optional write receipt from Enter; frames at or before this revision (same epoch) are skipped. */
  readonly receipt?: TerminalWriteReceipt;
  /** Optional event-driven wake source (e.g. `session.createWake(terminalId)`). */
  readonly wake?: (notify: () => void) => () => void;
  /** Authoritative proof that the CLI took the submitted input. Defaults to empty composer or busy foreground. */
  readonly isTaken?: (
    frame: TerminalSurfaceFrame | undefined,
    reading: SurfaceReading,
    state?: TState,
  ) => Promise<boolean> | boolean;
  /** Optional overlay detector that stops late confirmation with `'overlay_aborted'`. */
  readonly abortOverlay?: (frame: TerminalSurfaceFrame, reading: SurfaceReading, state?: TState) => boolean;
  /** Optional abort check (e.g. session disposed, stop requested, binding changed). */
  readonly abortCheck?: () => Promise<boolean> | boolean;
  /** Optional deadline extender (e.g. while another turn is open); bounded by `maxTimeoutMs`. */
  readonly extendWhile?: (
    frame: TerminalSurfaceFrame | undefined,
    reading: SurfaceReading,
    state?: TState,
  ) => boolean;
  /** Optional lock-reacquiring callback invoked when the staged draft remains idle in the composer. */
  readonly onResendEligible?: (
    frame: TerminalSurfaceFrame,
    reading: SurfaceReading,
    state?: TState,
  ) => Promise<ConfirmResendAction> | ConfirmResendAction;
  /** Minimum gap between `onResendEligible` invocations (ms). Defaults to 1500. */
  readonly minResendGapMs?: number;
  /** Base confirmation timeout (ms). Defaults to 10_000. */
  readonly timeoutMs?: number;
  /** Hard upper timeout when `extendWhile` extends the deadline (ms). Defaults to `timeoutMs * 3`. */
  readonly maxTimeoutMs?: number;
  /** Fallback poll interval when `wake` does not fire (ms). Defaults to 150. */
  readonly intervalMs?: number;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
}

export type ConfirmSubmittedComposerResult<TState = undefined> =
  | {
      readonly status: 'confirmed';
      readonly frame?: TerminalSurfaceFrame;
      readonly reading?: SurfaceReading;
      readonly state?: TState;
      readonly receipt?: TerminalWriteReceipt;
    }
  | {
      readonly status: 'unconfirmed';
      readonly reason: 'timeout' | 'aborted' | 'password_input' | 'pane_dead' | 'overlay_aborted';
      readonly frame?: TerminalSurfaceFrame;
      readonly reading?: SurfaceReading;
      readonly state?: TState;
      readonly receipt?: TerminalWriteReceipt;
    };

const DEFAULT_STAGE_TIMEOUT_MS = 4_000;
const DEFAULT_STAGE_INTERVAL_MS = 80;
const DEFAULT_CONFIRM_TIMEOUT_MS = 10_000;
const DEFAULT_CONFIRM_INTERVAL_MS = 100;
const DEFAULT_DETACHED_INTERVAL_MS = 150;
const DEFAULT_MIN_RESEND_GAP_MS = 1_500;
const DEFAULT_MAX_RETRIES = 3;

const compactWhitespace = (text: string) => text.replace(/\s+/g, '');

const isEmptyReading = (reading: SurfaceReading) =>
  reading.keyboard === 'main_composer' && (reading.draft === 'empty' || reading.draft === 'placeholder');

const pause = (ms: number) => new Promise<void>(resolve => {
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
});

function normalizeExpected<TState>(rawText: string, codec?: DraftCodec<TState>): string {
  return codec?.normalize ? codec.normalize(rawText) : rawText.replace(/\r\n/g, '\n');
}

function readZoneText(frame: TerminalSurfaceFrame, zone: SurfaceZone): string {
  const lines: string[] = [];
  for (let y = zone.top; y < zone.bottom; y++) {
    if (zone.left === 0 && zone.right === frame.grid.cols) {
      lines.push((frame.grid.rowText(y) ?? '').trimEnd());
    } else {
      let line = '';
      for (let x = zone.left; x < zone.right; x++) {
        const cell = frame.grid.cell(x, y);
        if (cell && !cell.continuation) line += cell.char;
      }
      lines.push(line.trimEnd());
    }
  }
  return lines.join('\n');
}

function matchesStepZone<TState>(
  frame: TerminalSurfaceFrame,
  reading: SurfaceReading,
  step: PasteStep<TState>,
  accumulatedText: string,
  codec?: DraftCodec<TState>,
): boolean {
  const target = accumulatedText || step.text;
  if (!step.zone || step.zone === 'composer') {
    return matchesDraftCodec(frame, reading, target, codec);
  }
  const normalized = normalizeExpected(target, codec).trim();
  if (!normalized) return true;
  if (step.zone === 'overlay') {
    const overlay = reading.zones.overlay;
    if (!overlay) return false;
    return readZoneText(frame, overlay).includes(normalized);
  }
  return frame.grid.plainText().includes(normalized);
}

/**
 * Unified draft verification ladder:
 * `ownedDraft` -> `matchChip` -> `matchCustom` -> `matchGridWrappedRows` (softWrapped-aware) -> `matchWrappedRows`.
 */
export function matchesDraftCodec<TState = unknown>(
  frame: TerminalSurfaceFrame,
  reading: SurfaceReading,
  rawText: string,
  codec?: DraftCodec<TState>,
): boolean {
  if (reading.keyboard !== 'main_composer') return false;
  if (reading.draft === 'ownedDraft') return true;
  if (reading.draft === 'placeholder' || reading.draft === 'unknown') return false;
  const normalized = normalizeExpected(rawText, codec);
  if (reading.draft === 'empty') return normalized.trim().length === 0;
  const draftText = reading.draftText;
  if (draftText === undefined) return false;
  if (codec?.matchChip?.(draftText, normalized, frame, reading)) return true;
  if (codec?.matchCustom?.(frame, reading, normalized)) return true;
  const trimmedExpected = normalized.trimEnd();
  if (reading.zones.composer) return matchGridWrappedRows(frame.grid, reading.zones.composer, trimmedExpected);
  return matchWrappedRows(draftText.split('\n'), trimmedExpected);
}

function withMeta<TState>(
  sample: ComposerSurfaceSample<TState>,
  receipt?: TerminalWriteReceipt,
): {
  readonly frame?: TerminalSurfaceFrame;
  readonly reading: SurfaceReading;
  readonly state?: TState;
  readonly receipt?: TerminalWriteReceipt;
} {
  return {
    ...(sample.frame !== undefined ? { frame: sample.frame } : {}),
    reading: sample.reading,
    ...(sample.state !== undefined ? { state: sample.state } : {}),
    ...(receipt !== undefined ? { receipt } : {}),
  };
}

/**
 * A caller holding one continuous lease uses exclusive submission. Without it, preserve
 * the published plugin transaction:
 * precheck -> commitFence -> multi-step stage (with optional wipe-and-retry) -> safe pre-Enter withdraw -> single or guarded-retry commit.
 */
export async function stageAndSubmitComposer<TState = undefined>(
  options: ComposerTxOptions<TState>,
): Promise<ComposerTxResult<TState>> {
  if (options.exclusive) {
    return submitExclusive(options, options.exclusive, options.stageTimeoutMs ?? DEFAULT_STAGE_TIMEOUT_MS,
      options.stageIntervalMs ?? DEFAULT_STAGE_INTERVAL_MS);
  }
  const {
    control,
    read,
    text,
    codec,
    wake,
    requireBracketedPaste = false,
    canStart,
    commitFence,
    abortCheck,
    stageTimeoutMs = DEFAULT_STAGE_TIMEOUT_MS,
    stageIntervalMs = DEFAULT_STAGE_INTERVAL_MS,
    stageRetries,
    wipe,
    submit,
    now = Date.now,
  } = options;

  let lastReceipt: TerminalWriteReceipt | undefined;

  const writePaste = async (
    pasteText: string,
    pasteOpts?: ComposerPasteOptions,
  ): Promise<TerminalWriteReceipt | undefined> => {
    if (control.writePaste) {
      const receipt = await (pasteOpts
        ? control.writePaste(pasteText, false, pasteOpts)
        : control.writePaste(pasteText, false));
      if (receipt !== undefined) lastReceipt = receipt;
      return receipt;
    }
    await (pasteOpts ? control.paste(pasteText, false, pasteOpts) : control.paste(pasteText, false));
    return undefined;
  };

  const writeKeys = async (
    keys: string[],
    keyOpts?: ComposerKeysOptions,
  ): Promise<TerminalWriteReceipt | undefined> => {
    if (control.writeKeys) {
      const receipt = await (keyOpts ? control.writeKeys(keys, keyOpts) : control.writeKeys(keys));
      if (receipt !== undefined) lastReceipt = receipt;
      return receipt;
    }
    await (keyOpts ? control.keys(keys, keyOpts) : control.keys(keys));
    return undefined;
  };

  // ── Step 1: Precheck (zero writes before commitFence) ─────────────────────
  const initial = await read();
  if (!initial.frame) {
    return { status: 'blocked', reason: 'frame_unavailable', ...withMeta(initial) };
  }
  if (initial.frame.passwordInput || initial.reading.reason === 'password_input') {
    return { status: 'blocked', reason: 'password_input', ...withMeta(initial) };
  }
  if (requireBracketedPaste && initial.frame.modes?.bracketedPaste === false) {
    return { status: 'blocked', reason: 'bracketed_paste_disabled', ...withMeta(initial) };
  }
  if (initial.reading.keyboard !== 'main_composer') {
    return { status: 'blocked', reason: 'not_ready', ...withMeta(initial) };
  }
  if (canStart) {
    if (!(await canStart(initial.frame, initial.reading, initial.state))) {
      const reason: ComposerTxBlockReason = initial.reading.draft === 'foreignDraft'
        ? 'foreign_draft'
        : 'precheck_rejected';
      return { status: 'blocked', reason, ...withMeta(initial) };
    }
  } else {
    if (initial.reading.draft === 'foreignDraft') {
      return { status: 'blocked', reason: 'foreign_draft', ...withMeta(initial) };
    }
    if (!isEmptyReading(initial.reading) || initial.reading.foreground === 'busy') {
      return { status: 'blocked', reason: 'not_ready', ...withMeta(initial) };
    }
  }

  // ── Step 2: Commit fence (called once, only after precheck passes) ────────
  await commitFence();

  // ── Step 4 helper: Safe pre-Enter withdraw (never called after Enter!) ────
  const withdrawBeforeEnter = async (
    attemptedRaw: string,
    withdrawReason: string,
  ): Promise<Extract<ComposerTxResult<TState>, { readonly status: 'withdrawn' }>> => {
    const normalizedAttempted = normalizeExpected(attemptedRaw, codec);
    let latest = await read(normalizedAttempted);
    // Only `wipe.abortCheck` aborts withdrawal itself; outer `abortCheck` is what triggers
    // clean pre-Enter withdrawal when a stop request interrupts staging.
    const isWipeAborted = async () => Boolean(await wipe?.abortCheck?.());
    if (await isWipeAborted()) {
      return { status: 'withdrawn', clean: false, reason: 'withdraw_aborted', ...withMeta(latest, lastReceipt) };
    }
    if (wipe?.canWithdraw && !(await wipe.canWithdraw(latest.frame, latest.reading, latest.state))) {
      return { status: 'withdrawn', clean: false, reason: 'withdraw_blocked', ...withMeta(latest, lastReceipt) };
    }

    let verifiedPreviousCompact: string | undefined;
    const mayErase = (sample: ComposerSurfaceSample<TState>): boolean => {
      if (!sample.frame || sample.frame.passwordInput) return false;
      if (sample.reading.keyboard !== 'main_composer') return false;
      if (isEmptyReading(sample.reading)) return true;
      const draftText = sample.reading.draftText ?? '';
      if (codec?.isOwnedPrefix) {
        return codec.isOwnedPrefix(draftText, normalizedAttempted, sample.frame, sample.reading);
      }
      if (sample.reading.draft === 'ownedDraft') {
        verifiedPreviousCompact = compactWhitespace(draftText);
        return true;
      }
      if (codec?.matchChip?.(draftText, normalizedAttempted, sample.frame, sample.reading)) {
        verifiedPreviousCompact = compactWhitespace(draftText);
        return true;
      }
      if (attemptedRaw.length > 0 && stageRetries?.isCorrupted?.(sample.frame, sample.reading, sample.state)) {
        verifiedPreviousCompact = compactWhitespace(draftText);
        return true;
      }
      const currentCompact = compactWhitespace(draftText);
      const expectedCompact = compactWhitespace(normalizedAttempted);
      if (!currentCompact || !expectedCompact) return false;
      const owned = verifiedPreviousCompact === undefined
        ? expectedCompact.startsWith(currentCompact)
        : expectedCompact.startsWith(currentCompact) || verifiedPreviousCompact.includes(currentCompact);
      if (owned) verifiedPreviousCompact = currentCompact;
      return owned;
    };

    if (!isEmptyReading(latest.reading)) {
      const wiped = await wipeOwnedComposer({
        control,
        read: async () => {
          latest = await read(normalizedAttempted);
          return latest;
        },
        isEmpty: sample => isEmptyReading(sample.reading),
        mayErase: sample => mayErase(sample),
        draftText: sample => sample.reading.draftText,
        abortCheck: async () => {
          if (await isWipeAborted()) return true;
          if (wipe?.canWithdraw && !(await wipe.canWithdraw(latest.frame, latest.reading, latest.state))) return true;
          return false;
        },
        wake,
        keys: wipe?.keys,
        keyPauseMs: wipe?.keyPauseMs,
        afterKeyWaitMs: wipe?.afterKeyWaitMs,
        forbidCtrlC: true,
        maxRounds: wipe?.maxRounds,
        maxStalls: wipe?.maxStalls,
      });
      if (wiped.aborted || !wiped.cleared) {
        return {
          status: 'withdrawn',
          clean: false,
          reason: wiped.aborted ? 'withdraw_aborted' : 'wipe_incomplete',
          ...withMeta(latest, lastReceipt),
        };
      }
    }

    const settleMs = wipe?.settleMs ?? 0;
    if (settleMs > 0) await pause(settleMs);
    latest = await read(normalizedAttempted);
    const clean = isEmptyReading(latest.reading)
      && !(await isWipeAborted())
      && (!wipe?.canWithdraw || Boolean(await wipe.canWithdraw(latest.frame, latest.reading, latest.state)));
    return {
      status: 'withdrawn',
      clean,
      reason: clean ? withdrawReason : 'withdraw_reappeared',
      ...withMeta(latest, lastReceipt),
    };
  };

  const isOverlay = (frame: TerminalSurfaceFrame, reading: SurfaceReading, state?: TState): boolean =>
    Boolean(submit.abortOverlay?.(frame, reading, state))
    || reading.keyboard === 'dialog'
    || reading.zones.overlay !== undefined;

  // ── Step 3: Multi-step staging (with optional wipe-and-retry) ─────────────
  const steps: readonly PasteStep<TState>[] = codec?.chunk ? codec.chunk(text) : [{ kind: 'text', text }];
  const enforceBracketedOnHost = requireBracketedPaste || initial.frame.modes?.bracketedPaste === true;
  const maxStageAttempts = Math.max(1, stageRetries?.maxAttempts ?? 1);
  let expectedSurfaceEpoch = initial.frame.surfaceEpoch;
  let attemptedRaw = '';
  let confirmedSurface: ComposerSurfaceSample<TState> = initial;
  let stageConfirmedAt = now();

  for (let stageAttempt = 1; stageAttempt <= maxStageAttempts; stageAttempt++) {
    let accumulatedText = '';
    attemptedRaw = '';
    let attemptFailed: { readonly reason: string; readonly retryable: boolean } | undefined;

    for (const step of steps) {
      if (await abortCheck?.()) {
        return withdrawBeforeEnter(attemptedRaw, 'stage_aborted');
      }
      const pasteOpts: ComposerPasteOptions | undefined = enforceBracketedOnHost || expectedSurfaceEpoch !== undefined
        ? {
            ...(enforceBracketedOnHost ? { requireBracketedPaste: true } : {}),
            ...(expectedSurfaceEpoch !== undefined ? { expectSurfaceEpoch: expectedSurfaceEpoch } : {}),
          }
        : undefined;
      let stepReceipt: TerminalWriteReceipt | undefined;
      try {
        stepReceipt = await writePaste(step.text, pasteOpts);
      } catch (error) {
        const code = (error as { code?: unknown } | undefined)?.code;
        if (!attemptedRaw && stageAttempt === 1) {
          if (code === 'PASTE_MODE_INACTIVE') {
            return { status: 'blocked', reason: 'bracketed_paste_disabled', ...withMeta(confirmedSurface, lastReceipt) };
          }
          if (code === 'SURFACE_EPOCH_MISMATCH') {
            return { status: 'blocked', reason: 'surface_epoch_changed', ...withMeta(confirmedSurface, lastReceipt) };
          }
        }
        return withdrawBeforeEnter(attemptedRaw, 'paste_failed');
      }
      if (stepReceipt?.surfaceEpoch !== undefined) {
        expectedSurfaceEpoch = stepReceipt.surfaceEpoch;
      }
      if (step.kind === 'text') {
        accumulatedText = accumulatedText ? `${accumulatedText}${step.text}` : step.text;
      }
      attemptedRaw = attemptedRaw ? `${attemptedRaw}\n${step.text}` : step.text;
      const expectedForStep = normalizeExpected(accumulatedText || step.text, codec);

      type StageProbeResult =
        | { readonly kind: 'ok'; readonly sample: ComposerSurfaceSample<TState> & { readonly frame: TerminalSurfaceFrame } }
        | { readonly kind: 'corrupted'; readonly sample: ComposerSurfaceSample<TState> & { readonly frame: TerminalSurfaceFrame } }
        | 'aborted';

      const staged = await waitFor<StageProbeResult>(
        async () => {
          if (await abortCheck?.()) return 'aborted';
          const current = await read(expectedForStep);
          if (!current.frame) return false;
          if (current.frame.passwordInput || current.reading.reason === 'password_input') return 'aborted';
          if (!isAfterWriteReceipt(current.frame, stepReceipt)) return false;
          if (current.frame.syncActive === true) return false;
          const ok = step.verify
            ? step.verify(current.frame, current.reading, accumulatedText, current.state)
            : matchesStepZone(current.frame, current.reading, step, accumulatedText, codec);
          if (ok) {
            return { kind: 'ok', sample: { ...current, frame: current.frame } };
          }
          if (stageRetries?.isCorrupted?.(current.frame, current.reading, current.state)) {
            return { kind: 'corrupted', sample: { ...current, frame: current.frame } };
          }
          return false;
        },
        { timeoutMs: stageTimeoutMs, intervalMs: stageIntervalMs, wake },
      );

      if (staged === 'aborted') {
        return withdrawBeforeEnter(attemptedRaw, 'stage_aborted');
      }
      if (!staged || staged.kind === 'corrupted') {
        attemptFailed = {
          reason: staged ? 'stage_corrupted' : 'stage_timeout',
          retryable: true,
        };
        break;
      }
      confirmedSurface = staged.sample;
      if (staged.sample.frame.surfaceEpoch !== undefined) expectedSurfaceEpoch = staged.sample.frame.surfaceEpoch;
      stageConfirmedAt = now();
    }

    if (!attemptFailed) break;

    const wiped = await withdrawBeforeEnter(attemptedRaw, attemptFailed.reason);
    if (!attemptFailed.retryable || !wiped.clean || stageAttempt >= maxStageAttempts) {
      return wiped;
    }
    const backoff = stageRetries?.backoffMs?.(stageAttempt) ?? 0;
    if (backoff > 0) await pause(backoff);
    if (await abortCheck?.()) {
      return { ...wiped, reason: 'stage_aborted' };
    }
    const beforeRetry = await read();
    if (
      !beforeRetry.frame
      || beforeRetry.frame.passwordInput
      || beforeRetry.reading.reason === 'password_input'
      || !isEmptyReading(beforeRetry.reading)
    ) {
      return { status: 'withdrawn', clean: false, reason: 'stage_retry_blocked', ...withMeta(beforeRetry, lastReceipt) };
    }
    confirmedSurface = beforeRetry;
    if (beforeRetry.frame.surfaceEpoch !== undefined) {
      expectedSurfaceEpoch = beforeRetry.frame.surfaceEpoch;
    }
  }

  // Optional anti-coalesce pause before the first Enter (still pre-Enter, so abort or screen drift withdraws cleanly).
  const expectedFull = normalizeExpected(text, codec);
  if (submit.postPasteCooldownMs && submit.postPasteCooldownMs > 0) {
    const remaining = submit.postPasteCooldownMs - (now() - stageConfirmedAt);
    if (remaining > 0) await pause(remaining);
    if (await abortCheck?.()) {
      return withdrawBeforeEnter(attemptedRaw, 'stage_aborted');
    }
    const postCooldown = await read(expectedFull);
    if (!postCooldown.frame || postCooldown.frame.passwordInput || postCooldown.reading.reason === 'password_input'
      || isOverlay(postCooldown.frame, postCooldown.reading, postCooldown.state)
      || postCooldown.reading.keyboard !== 'main_composer'
      || !matchesDraftCodec(postCooldown.frame, postCooldown.reading, text, codec)) {
      return withdrawBeforeEnter(attemptedRaw, 'post_cooldown_changed');
    }
    confirmedSurface = postCooldown;
    if (postCooldown.frame.surfaceEpoch !== undefined) expectedSurfaceEpoch = postCooldown.frame.surfaceEpoch;
  }

  // ── Step 5: Commit (Enter) — once pressed, never withdraw! ────────────────
  const enterKey = submit.enterKey ?? 'Enter';
  const enterOpts: ComposerKeysOptions | undefined = expectedSurfaceEpoch !== undefined
    ? { expectSurfaceEpoch: expectedSurfaceEpoch }
    : undefined;
  let enterCount = 0;
  let activeEnterReceipt: TerminalWriteReceipt | undefined;
  try {
    activeEnterReceipt = await writeKeys([enterKey], enterOpts);
    enterCount = 1;
  } catch {
    return {
      status: 'unconfirmed',
      reason: 'write_failed',
      enterCount,
      ...withMeta(confirmedSurface, lastReceipt),
    };
  }
  let lastEnterAt = now();

  if (submit.mode === 'single') {
    if (!submit.isTaken) {
      return { status: 'submitted', enterCount, ...withMeta(confirmedSurface, lastReceipt) };
    }
    let latest = confirmedSurface;
    const confirmed = await waitFor<ComposerTxResult<TState>>(
      async () => {
        latest = await read(expectedFull);
        if (latest.frame && !isAfterWriteReceipt(latest.frame, activeEnterReceipt)) return false;
        if (await submit.isTaken!(latest.frame, latest.reading, latest.state)) {
          return { status: 'submitted', enterCount, ...withMeta(latest, lastReceipt) };
        }
        return false;
      },
      {
        timeoutMs: submit.confirmTimeoutMs ?? 2_000,
        intervalMs: submit.confirmIntervalMs ?? DEFAULT_CONFIRM_INTERVAL_MS,
        wake,
        maxStallAllowanceMs: 0,
      },
    );
    return confirmed ?? {
      status: 'unconfirmed',
      reason: 'confirm_timeout',
      enterCount,
      ...withMeta(latest, lastReceipt),
    };
  }

  // Guarded retry mode: enforce anti-coalesce cooldown, receipt anchoring, transient-frame skip, and immediate overlay abort.
  const minResendGapMs = submit.minResendGapMs ?? DEFAULT_MIN_RESEND_GAP_MS;
  const maxRetries = submit.maxRetries ?? DEFAULT_MAX_RETRIES;
  const confirmTimeoutMs = submit.confirmTimeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS;
  const confirmIntervalMs = submit.confirmIntervalMs ?? DEFAULT_CONFIRM_INTERVAL_MS;
  const deadline = now() + confirmTimeoutMs;
  let latest = confirmedSurface;

  const checkTaken = async (sample: ComposerSurfaceSample<TState>): Promise<boolean> => {
    if (submit.isTaken) return Boolean(await submit.isTaken(sample.frame, sample.reading, sample.state));
    return isEmptyReading(sample.reading) || sample.reading.foreground === 'busy';
  };

  const outcome = await waitFor<ComposerTxResult<TState>>(
    async () => {
      latest = await read(expectedFull);
      if (latest.frame && !isAfterWriteReceipt(latest.frame, activeEnterReceipt)) {
        return false;
      }
      if (await checkTaken(latest)) {
        return { status: 'submitted', enterCount, ...withMeta(latest, lastReceipt) };
      }
      if (latest.frame?.passwordInput || latest.reading.reason === 'password_input') {
        return { status: 'unconfirmed', reason: 'password_input', enterCount, ...withMeta(latest, lastReceipt) };
      }
      if (latest.frame && isOverlay(latest.frame, latest.reading, latest.state)) {
        return { status: 'unconfirmed', reason: 'overlay_aborted', enterCount, ...withMeta(latest, lastReceipt) };
      }
      if (
        !latest.frame
        || latest.frame.syncActive === true
        || submit.isTransientFrame?.(latest.frame, latest.reading, latest.state)
      ) {
        return false;
      }
      const currentTime = now();
      if (currentTime >= deadline) return false;
      if (enterCount - 1 >= maxRetries) return false;
      if (currentTime - lastEnterAt < minResendGapMs) return false;

      const allowed = submit.canResend
        ? Boolean(await submit.canResend(latest.frame, latest.reading, enterCount, latest.state))
        : (latest.reading.keyboard === 'main_composer' && matchesDraftCodec(latest.frame, latest.reading, text, codec));
      if (!allowed) return false;

      // Re-read after an async `canResend` gate before pressing another Enter.
      if (submit.canResend) {
        latest = await read(expectedFull);
        if (await checkTaken(latest)) {
          return { status: 'submitted', enterCount, ...withMeta(latest, lastReceipt) };
        }
        if (latest.frame?.passwordInput || latest.reading.reason === 'password_input') {
          return { status: 'unconfirmed', reason: 'password_input', enterCount, ...withMeta(latest, lastReceipt) };
        }
        if (!latest.frame || isOverlay(latest.frame, latest.reading, latest.state)) {
          return { status: 'unconfirmed', reason: 'overlay_aborted', enterCount, ...withMeta(latest, lastReceipt) };
        }
      }

      const retryOpts: ComposerKeysOptions | undefined = latest.frame.surfaceEpoch !== undefined
        ? { expectSurfaceEpoch: latest.frame.surfaceEpoch }
        : undefined;
      try {
        activeEnterReceipt = await writeKeys([enterKey], retryOpts);
      } catch {
        return { status: 'unconfirmed', reason: 'write_failed', enterCount, ...withMeta(latest, lastReceipt) };
      }
      enterCount += 1;
      lastEnterAt = now();
      return false;
    },
    { timeoutMs: confirmTimeoutMs, intervalMs: confirmIntervalMs, wake, maxStallAllowanceMs: 0 },
  );

  return outcome ?? {
    status: 'unconfirmed',
    reason: 'confirm_timeout',
    enterCount,
    ...withMeta(latest, lastReceipt),
  };
}

/**
 * Lock-free, `watchSurface`-driven late confirmation helper anchored to `writeReceipt` + `DraftCodec` + `isTaken`.
 * Allows drivers to release the short terminal interaction lock and confirm cleanly
 * outside the lock without hand-rolling poll loops.
 */
export async function confirmSubmittedComposer<TState = undefined>(
  options: ConfirmSubmittedComposerOptions<TState>,
): Promise<ConfirmSubmittedComposerResult<TState>> {
  const {
    read,
    text,
    codec,
    wake,
    isTaken,
    abortOverlay,
    abortCheck,
    extendWhile,
    onResendEligible,
    minResendGapMs = DEFAULT_MIN_RESEND_GAP_MS,
    timeoutMs = DEFAULT_CONFIRM_TIMEOUT_MS,
    intervalMs = DEFAULT_DETACHED_INTERVAL_MS,
    signal,
    now = Date.now,
  } = options;

  const expectedFull = normalizeExpected(text, codec);
  const maxTimeoutMs = Math.max(timeoutMs, options.maxTimeoutMs ?? (extendWhile ? timeoutMs * 3 : timeoutMs));
  const startedAt = now();
  const hardDeadline = startedAt + maxTimeoutMs;
  let deadline = startedAt + timeoutMs;
  let activeReceipt = options.receipt;
  let lastResendAt = startedAt;
  let latest: ComposerSurfaceSample<TState> | undefined;

  const makeMeta = () => ({
    ...(latest?.frame !== undefined ? { frame: latest.frame } : {}),
    ...(latest?.reading !== undefined ? { reading: latest.reading } : {}),
    ...(latest?.state !== undefined ? { state: latest.state } : {}),
    ...(activeReceipt !== undefined ? { receipt: activeReceipt } : {}),
  });

  const checkTaken = async (sample: ComposerSurfaceSample<TState>): Promise<boolean> => {
    if (isTaken) return Boolean(await isTaken(sample.frame, sample.reading, sample.state));
    return isEmptyReading(sample.reading) || sample.reading.foreground === 'busy';
  };

  const result = await waitFor<ConfirmSubmittedComposerResult<TState>>(
    async () => {
      if (signal?.aborted || (await abortCheck?.())) {
        return { status: 'unconfirmed', reason: 'aborted', ...makeMeta() };
      }
      latest = await read(expectedFull);
      if (latest.frame?.paneDead || latest.reading.reason === 'pane_dead') {
        return { status: 'unconfirmed', reason: 'pane_dead', ...makeMeta() };
      }
      if (latest.frame && !isAfterWriteReceipt(latest.frame, activeReceipt)) {
        return false;
      }
      if (await checkTaken(latest)) {
        return { status: 'confirmed', ...makeMeta() };
      }
      if (latest.frame?.passwordInput || latest.reading.reason === 'password_input') {
        return { status: 'unconfirmed', reason: 'password_input', ...makeMeta() };
      }
      if (
        latest.frame
        && (
          Boolean(abortOverlay?.(latest.frame, latest.reading, latest.state))
          || latest.reading.keyboard === 'dialog'
          || latest.reading.zones.overlay !== undefined
        )
      ) {
        return { status: 'unconfirmed', reason: 'overlay_aborted', ...makeMeta() };
      }
      if (latest.frame?.syncActive === true) return false;

      const currentTime = now();
      if (extendWhile?.(latest.frame, latest.reading, latest.state)) {
        deadline = Math.min(hardDeadline, currentTime + timeoutMs);
      }
      if (currentTime >= deadline) {
        return { status: 'unconfirmed', reason: 'timeout', ...makeMeta() };
      }

      if (
        onResendEligible
        && latest.frame
        && latest.reading.keyboard === 'main_composer'
        && matchesDraftCodec(latest.frame, latest.reading, text, codec)
        && currentTime - lastResendAt >= minResendGapMs
      ) {
        const res = await onResendEligible(latest.frame, latest.reading, latest.state);
        lastResendAt = now();
        if (res === 'submitted') return { status: 'confirmed', ...makeMeta() };
        if (res === 'aborted') return { status: 'unconfirmed', reason: 'aborted', ...makeMeta() };
        if (res && typeof res === 'object') {
          if (res.receipt !== undefined) activeReceipt = res.receipt;
          if (res.action === 'submitted') return { status: 'confirmed', ...makeMeta() };
          if (res.action === 'aborted') return { status: 'unconfirmed', reason: 'aborted', ...makeMeta() };
        }
      }
      return false;
    },
    { timeoutMs: maxTimeoutMs, intervalMs, wake, signal, maxStallAllowanceMs: 0 },
  );

  if (result) return result;
  return {
    status: 'unconfirmed',
    reason: signal?.aborted ? 'aborted' : 'timeout',
    ...makeMeta(),
  };
}
