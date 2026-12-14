import { matchGridWrappedRows, matchWrappedRows, wipeOwnedComposer } from './surface-draft.js';
import type { TerminalSurfaceFrame } from './surface-grid.js';
import type { SurfaceReading } from './surface.js';
import { waitFor } from './wait-for.js';

export interface PasteStep {
  readonly kind: 'text' | 'image' | 'attachment';
  readonly text: string;
  /** Optional custom verification for this step; defaults to `matchesDraftCodec`. */
  readonly verify?: (frame: TerminalSurfaceFrame, reading: SurfaceReading, accumulatedText: string) => boolean;
}

export interface DraftCodec {
  /** Normalize expected text the way this CLI renders it (e.g. `\r\n` -> `\n`, `\t` -> 4 spaces). */
  readonly normalize?: (rawText: string) => string;
  /** Split input into ordered paste steps (e.g. images first, then text). Defaults to one `text` step. */
  readonly chunk?: (rawText: string) => readonly PasteStep[];
  /** Match collapsed paste chips such as `[Pasted text #1 +5 lines]`. */
  readonly matchChip?: (draftText: string, expectedText: string, frame: TerminalSurfaceFrame, reading: SurfaceReading) => boolean;
  /** Match CLI-specific scrolled or decorated representations (e.g. `↑ N more lines`). */
  readonly matchCustom?: (frame: TerminalSurfaceFrame, reading: SurfaceReading, expectedText: string) => boolean;
  /** True when the visible draft is attributable strictly to our attempted paste (safe to wipe). */
  readonly isOwnedPrefix?: (draftText: string, attemptedText: string, frame: TerminalSurfaceFrame, reading: SurfaceReading) => boolean;
}

export interface ComposerWipePolicy {
  /** Keys sent to clear an owned draft; Ctrl-C is forbidden by default. */
  readonly keys?: readonly string[];
  readonly keyPauseMs?: number;
  readonly afterKeyWaitMs?: number;
  readonly maxRounds?: number;
  readonly maxStalls?: number;
  /** Brief settle delay after wipe finishes to verify delayed PTY paste bytes do not reappear. */
  readonly settleMs?: number;
  /** Additional gate required before/after wipe (e.g. confirming no leftover image attachments). */
  readonly canWithdraw?: (frame: TerminalSurfaceFrame | undefined, reading: SurfaceReading) => Promise<boolean> | boolean;
  /** Abort wipe immediately when true (e.g. native turn opened or stop requested). */
  readonly abortCheck?: () => Promise<boolean> | boolean;
}

export interface ComposerSubmitPolicy {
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
  readonly isTransientFrame?: (frame: TerminalSurfaceFrame, reading: SurfaceReading) => boolean;
  /** Authoritative proof that the CLI took the submitted input. */
  readonly isTaken?: (frame: TerminalSurfaceFrame | undefined, reading: SurfaceReading) => Promise<boolean> | boolean;
  /** True when an approval/choice/dialog overlay appeared after Enter; aborts any resend immediately. */
  readonly abortOverlay?: (frame: TerminalSurfaceFrame, reading: SurfaceReading) => boolean;
  /** Final gate checked immediately before any retry Enter; must return true to allow resending. */
  readonly canResend?: (frame: TerminalSurfaceFrame, reading: SurfaceReading, attempt: number) => Promise<boolean> | boolean;
}

export interface ComposerPasteOptions {
  readonly requireBracketedPaste?: boolean;
  readonly expectSurfaceEpoch?: number;
}

export interface ComposerKeysOptions {
  readonly expectSurfaceEpoch?: number;
}

export interface ComposerTxControl {
  paste(text: string, submit: boolean, options?: ComposerPasteOptions): Promise<void>;
  keys(keys: string[], options?: ComposerKeysOptions): Promise<void>;
}

export interface ComposerTxOptions {
  readonly control: ComposerTxControl;
  readonly read: (expectedOwnedText?: string) => Promise<{ frame?: TerminalSurfaceFrame; reading: SurfaceReading }>;
  readonly text: string;
  readonly codec?: DraftCodec;
  /** Optional event-driven wake source (e.g. `session.createWake(terminalId)`). */
  readonly wake?: (notify: () => void) => () => void;
  /** Reject precheck when the terminal explicitly reports `frame.modes?.bracketedPaste === false`. */
  readonly requireBracketedPaste?: boolean;
  /** Optional custom precheck gate in addition to `!passwordInput`, bracketed paste, and `main_composer`. */
  readonly canStart?: (frame: TerminalSurfaceFrame, reading: SurfaceReading) => Promise<boolean> | boolean;
  /** Invoked once immediately after precheck succeeds and before the first paste write. */
  readonly commitFence: () => Promise<void>;
  /** Optional abort check evaluated during staging and before pressing Enter. */
  readonly abortCheck?: () => Promise<boolean> | boolean;
  /** Per-step timeout waiting for pasted text to render in the composer. Defaults to 4000 ms. */
  readonly stageTimeoutMs?: number;
  /** Fallback poll interval while waiting for staged text. Defaults to 80 ms. */
  readonly stageIntervalMs?: number;
  readonly wipe?: ComposerWipePolicy;
  readonly submit: ComposerSubmitPolicy;
  /** Optional clock override (defaults to `Date.now`). */
  readonly now?: () => number;
}

export type ComposerTxBlockReason =
  | 'frame_unavailable'
  | 'password_input'
  | 'bracketed_paste_disabled'
  | 'surface_epoch_changed'
  | 'not_ready'
  | 'foreign_draft'
  | 'precheck_rejected';

export type ComposerTxResult =
  | {
      readonly status: 'blocked';
      readonly reason: ComposerTxBlockReason;
      readonly frame?: TerminalSurfaceFrame;
      readonly reading: SurfaceReading;
    }
  | {
      readonly status: 'withdrawn';
      readonly clean: boolean;
      readonly reason: string;
      readonly frame?: TerminalSurfaceFrame;
      readonly reading: SurfaceReading;
    }
  | {
      readonly status: 'submitted';
      readonly enterCount: number;
      readonly frame?: TerminalSurfaceFrame;
      readonly reading: SurfaceReading;
    }
  | {
      readonly status: 'unconfirmed';
      readonly reason: string;
      readonly enterCount: number;
      readonly frame?: TerminalSurfaceFrame;
      readonly reading: SurfaceReading;
    };

const DEFAULT_STAGE_TIMEOUT_MS = 4_000;
const DEFAULT_STAGE_INTERVAL_MS = 80;
const DEFAULT_CONFIRM_TIMEOUT_MS = 10_000;
const DEFAULT_CONFIRM_INTERVAL_MS = 100;
const DEFAULT_MIN_RESEND_GAP_MS = 1_500;
const DEFAULT_MAX_RETRIES = 3;

const compactWhitespace = (text: string) => text.replace(/\s+/g, '');

const isEmptyReading = (reading: SurfaceReading) =>
  reading.keyboard === 'main_composer' && (reading.draft === 'empty' || reading.draft === 'placeholder');

const pause = (ms: number) => new Promise<void>(resolve => {
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
});

function normalizeExpected(rawText: string, codec?: DraftCodec): string {
  return codec?.normalize ? codec.normalize(rawText) : rawText.replace(/\r\n/g, '\n');
}

/**
 * Unified draft verification ladder:
 * `ownedDraft` -> `matchChip` -> `matchCustom` -> `matchGridWrappedRows` (softWrapped-aware) -> `matchWrappedRows`.
 */
export function matchesDraftCodec(
  frame: TerminalSurfaceFrame,
  reading: SurfaceReading,
  rawText: string,
  codec?: DraftCodec,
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

/**
 * Runs the 5-step composer transaction inside the caller's existing terminal interaction lock:
 * precheck -> commitFence -> multi-step stage -> safe pre-Enter withdraw -> single or guarded-retry commit.
 */
export async function stageAndSubmitComposer(options: ComposerTxOptions): Promise<ComposerTxResult> {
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
    wipe,
    submit,
    now = Date.now,
  } = options;

  // ── Step 1: Precheck (zero writes before commitFence) ─────────────────────
  const initial = await read();
  if (!initial.frame) {
    return { status: 'blocked', reason: 'frame_unavailable', reading: initial.reading };
  }
  if (initial.frame.passwordInput || initial.reading.reason === 'password_input') {
    return { status: 'blocked', reason: 'password_input', frame: initial.frame, reading: initial.reading };
  }
  if (requireBracketedPaste && initial.frame.modes?.bracketedPaste === false) {
    return { status: 'blocked', reason: 'bracketed_paste_disabled', frame: initial.frame, reading: initial.reading };
  }
  if (initial.reading.keyboard !== 'main_composer') {
    return { status: 'blocked', reason: 'not_ready', frame: initial.frame, reading: initial.reading };
  }
  if (canStart) {
    if (!(await canStart(initial.frame, initial.reading))) {
      const reason: ComposerTxBlockReason = initial.reading.draft === 'foreignDraft'
        ? 'foreign_draft'
        : 'precheck_rejected';
      return { status: 'blocked', reason, frame: initial.frame, reading: initial.reading };
    }
  } else {
    if (initial.reading.draft === 'foreignDraft') {
      return { status: 'blocked', reason: 'foreign_draft', frame: initial.frame, reading: initial.reading };
    }
    if (!isEmptyReading(initial.reading) || initial.reading.foreground === 'busy') {
      return { status: 'blocked', reason: 'not_ready', frame: initial.frame, reading: initial.reading };
    }
  }

  // ── Step 2: Commit fence (called once, only after precheck passes) ────────
  await commitFence();

  // ── Step 4 helper: Safe pre-Enter withdraw (never called after Enter!) ────
  const withdrawBeforeEnter = async (attemptedRaw: string, withdrawReason: string): Promise<ComposerTxResult> => {
    const normalizedAttempted = normalizeExpected(attemptedRaw, codec);
    let latest = await read(normalizedAttempted);
    // Only `wipe.abortCheck` aborts withdrawal itself; outer `abortCheck` is what triggers
    // clean pre-Enter withdrawal when a stop request interrupts staging.
    const isWipeAborted = async () => Boolean(await wipe?.abortCheck?.());
    if (await isWipeAborted()) {
      return { status: 'withdrawn', clean: false, reason: 'withdraw_aborted', frame: latest.frame, reading: latest.reading };
    }
    if (wipe?.canWithdraw && !(await wipe.canWithdraw(latest.frame, latest.reading))) {
      return { status: 'withdrawn', clean: false, reason: 'withdraw_blocked', frame: latest.frame, reading: latest.reading };
    }

    let verifiedPreviousCompact: string | undefined;
    const mayErase = (sample: { frame?: TerminalSurfaceFrame; reading: SurfaceReading }): boolean => {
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
          if (wipe?.canWithdraw && !(await wipe.canWithdraw(latest.frame, latest.reading))) return true;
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
          frame: latest.frame,
          reading: latest.reading,
        };
      }
    }

    const settleMs = wipe?.settleMs ?? 0;
    if (settleMs > 0) await pause(settleMs);
    latest = await read(normalizedAttempted);
    const clean = isEmptyReading(latest.reading)
      && !(await isWipeAborted())
      && (!wipe?.canWithdraw || Boolean(await wipe.canWithdraw(latest.frame, latest.reading)));
    return {
      status: 'withdrawn',
      clean,
      reason: clean ? withdrawReason : 'withdraw_reappeared',
      frame: latest.frame,
      reading: latest.reading,
    };
  };

  const isOverlay = (frame: TerminalSurfaceFrame, reading: SurfaceReading): boolean =>
    Boolean(submit.abortOverlay?.(frame, reading))
    || reading.keyboard === 'dialog'
    || reading.zones.overlay !== undefined;

  // ── Step 3: Multi-step staging ────────────────────────────────────────────
  const steps: readonly PasteStep[] = codec?.chunk ? codec.chunk(text) : [{ kind: 'text', text }];
  const enforceBracketedOnHost = requireBracketedPaste || initial.frame.modes?.bracketedPaste === true;
  let expectedSurfaceEpoch = initial.frame.surfaceEpoch;
  let accumulatedText = '';
  let attemptedRaw = '';
  let confirmedSurface: { frame?: TerminalSurfaceFrame; reading: SurfaceReading } = initial;
  let stageConfirmedAt = now();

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
    try {
      await (pasteOpts ? control.paste(step.text, false, pasteOpts) : control.paste(step.text, false));
    } catch (error) {
      const code = (error as { code?: unknown } | undefined)?.code;
      if (!attemptedRaw) {
        if (code === 'PASTE_MODE_INACTIVE') {
          return { status: 'blocked', reason: 'bracketed_paste_disabled', frame: confirmedSurface.frame, reading: confirmedSurface.reading };
        }
        if (code === 'SURFACE_EPOCH_MISMATCH') {
          return { status: 'blocked', reason: 'surface_epoch_changed', frame: confirmedSurface.frame, reading: confirmedSurface.reading };
        }
      }
      return withdrawBeforeEnter(attemptedRaw, 'paste_failed');
    }
    if (step.kind === 'text') {
      accumulatedText = accumulatedText ? `${accumulatedText}${step.text}` : step.text;
    }
    attemptedRaw = attemptedRaw ? `${attemptedRaw}\n${step.text}` : step.text;
    const expectedForStep = normalizeExpected(accumulatedText || step.text, codec);

    const staged = await waitFor<{ frame: TerminalSurfaceFrame; reading: SurfaceReading } | 'aborted'>(
      async () => {
        if (await abortCheck?.()) return 'aborted';
        const current = await read(expectedForStep);
        if (!current.frame) return false;
        if (current.frame.passwordInput || current.reading.reason === 'password_input') return 'aborted';
        if (current.frame.syncActive === true) return false;
        const ok = step.verify
          ? step.verify(current.frame, current.reading, accumulatedText)
          : matchesDraftCodec(current.frame, current.reading, accumulatedText || step.text, codec);
        return ok ? { frame: current.frame, reading: current.reading } : false;
      },
      { timeoutMs: stageTimeoutMs, intervalMs: stageIntervalMs, wake },
    );

    if (!staged || staged === 'aborted') {
      return withdrawBeforeEnter(attemptedRaw, staged === 'aborted' ? 'stage_aborted' : 'stage_timeout');
    }
    confirmedSurface = staged;
    if (staged.frame.surfaceEpoch !== undefined) expectedSurfaceEpoch = staged.frame.surfaceEpoch;
    stageConfirmedAt = now();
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
      || isOverlay(postCooldown.frame, postCooldown.reading)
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
  try {
    await (enterOpts ? control.keys([enterKey], enterOpts) : control.keys([enterKey]));
    enterCount = 1;
  } catch {
    return {
      status: 'unconfirmed',
      reason: 'write_failed',
      enterCount,
      frame: confirmedSurface.frame,
      reading: confirmedSurface.reading,
    };
  }
  let lastEnterAt = now();

  if (submit.mode === 'single') {
    if (!submit.isTaken) {
      return { status: 'submitted', enterCount, frame: confirmedSurface.frame, reading: confirmedSurface.reading };
    }
    let latest = confirmedSurface;
    const confirmed = await waitFor<ComposerTxResult>(
      async () => {
        latest = await read(expectedFull);
        if (await submit.isTaken!(latest.frame, latest.reading)) {
          return { status: 'submitted', enterCount, frame: latest.frame, reading: latest.reading };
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
      frame: latest.frame,
      reading: latest.reading,
    };
  }

  // Guarded retry mode: enforce anti-coalesce cooldown, transient-frame skip, and immediate overlay abort.
  const minResendGapMs = submit.minResendGapMs ?? DEFAULT_MIN_RESEND_GAP_MS;
  const maxRetries = submit.maxRetries ?? DEFAULT_MAX_RETRIES;
  const confirmTimeoutMs = submit.confirmTimeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS;
  const confirmIntervalMs = submit.confirmIntervalMs ?? DEFAULT_CONFIRM_INTERVAL_MS;
  const deadline = now() + confirmTimeoutMs;
  let latest = confirmedSurface;

  const checkTaken = async (frame: TerminalSurfaceFrame | undefined, reading: SurfaceReading): Promise<boolean> => {
    if (submit.isTaken) return Boolean(await submit.isTaken(frame, reading));
    return isEmptyReading(reading) || reading.foreground === 'busy';
  };

  const outcome = await waitFor<ComposerTxResult>(
    async () => {
      latest = await read(expectedFull);
      if (await checkTaken(latest.frame, latest.reading)) {
        return { status: 'submitted', enterCount, frame: latest.frame, reading: latest.reading };
      }
      if (latest.frame?.passwordInput || latest.reading.reason === 'password_input') {
        return { status: 'unconfirmed', reason: 'password_input', enterCount, frame: latest.frame, reading: latest.reading };
      }
      if (latest.frame && isOverlay(latest.frame, latest.reading)) {
        return { status: 'unconfirmed', reason: 'overlay_aborted', enterCount, frame: latest.frame, reading: latest.reading };
      }
      if (!latest.frame || latest.frame.syncActive === true || submit.isTransientFrame?.(latest.frame, latest.reading)) {
        return false;
      }
      const currentTime = now();
      if (currentTime >= deadline) return false;
      if (enterCount - 1 >= maxRetries) return false;
      if (currentTime - lastEnterAt < minResendGapMs) return false;

      const allowed = submit.canResend
        ? Boolean(await submit.canResend(latest.frame, latest.reading, enterCount))
        : (latest.reading.keyboard === 'main_composer' && matchesDraftCodec(latest.frame, latest.reading, text, codec));
      if (!allowed) return false;

      // Re-read after an async `canResend` gate before pressing another Enter.
      if (submit.canResend) {
        latest = await read(expectedFull);
        if (await checkTaken(latest.frame, latest.reading)) {
          return { status: 'submitted', enterCount, frame: latest.frame, reading: latest.reading };
        }
        if (latest.frame?.passwordInput || latest.reading.reason === 'password_input') {
          return { status: 'unconfirmed', reason: 'password_input', enterCount, frame: latest.frame, reading: latest.reading };
        }
        if (!latest.frame || isOverlay(latest.frame, latest.reading)) {
          return { status: 'unconfirmed', reason: 'overlay_aborted', enterCount, frame: latest.frame, reading: latest.reading };
        }
      }

      const retryOpts: ComposerKeysOptions | undefined = latest.frame.surfaceEpoch !== undefined
        ? { expectSurfaceEpoch: latest.frame.surfaceEpoch }
        : undefined;
      try {
        await (retryOpts ? control.keys([enterKey], retryOpts) : control.keys([enterKey]));
      } catch {
        return { status: 'unconfirmed', reason: 'write_failed', enterCount, frame: latest.frame, reading: latest.reading };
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
    frame: latest.frame,
    reading: latest.reading,
  };
}
