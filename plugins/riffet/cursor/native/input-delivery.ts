import {
  AppError, isAfterWriteReceipt, stageAndSubmitComposer, waitFor, wipeOwnedComposer,
  type ComposerSurfaceSample, type ComposerTxControl, type SurfaceReading, type SurfaceTracker,
  type SurfaceWatchOptions, type TerminalSurfaceFrame, type TerminalWriteReceipt,
} from '@riffet/plugin-api/kit';
import type { AgentTerminalControl } from '@riffet/plugin-api/experimental/agent';
import {
  cursorComposerHoldsChunks, cursorComposerHoldsPrompt, cursorComposerHoldsSubmittedDraft,
  cursorComposerWriteBroken, splitCursorPasteChunks,
} from '../cli-adapter.js';
import type { CursorPort } from '../host-port.js';
import {
  captureCursorPane, createCursorSurfaceWake, CURSOR_DRAFT_CODEC, cursorComposerEmpty,
  inspectCursorSurface, isOwnedCursorPasteDraft, type CursorControlSample, type CursorSurface,
} from './screen.js';
import type { Watch } from './watch.js';

/**
 * How long the prompt bar is polled for a written prompt. Right after a cold `--resume`, cursor-agent
 * can block its event loop for ~1–1.5 s. Wait for the paste to paint before pressing Enter.
 */
const CURSOR_SUBMIT_VISIBLE_MS = 3_000;
/** How long `clearComposerInput` waits for a Ctrl+U/Ctrl+K edit key to visibly take effect on a non-empty bar. */
const CURSOR_CLEAR_WAIT_MS = 1_500;
/** Shorter settle bound for Ctrl+K when Ctrl+U left the bar unchanged (cursor at col 0 or unknown placeholder). */
const CURSOR_CLEAR_SETTLE_MS = 300;
/** Poll spacing while waiting for the written prompt to appear in the bar. */
const CURSOR_SUBMIT_POLL_MS = 60;
/**
 * How often the bar is read after an Enter. A taken prompt restores the placeholder within
 * 50 ms, so fast polling notices success without stalling a send that worked.
 */
const CURSOR_SUBMIT_RECHECK_MS = 200;
/**
 * Minimum wait after an Enter before sending another one, up to `CURSOR_SUBMIT_RECEIPT_MS`.
 * A cold-resumed cursor-agent can block its event loop for ~1–1.5 s; resending Enter after only
 * 200 ms lets two `\r` bytes coalesce into `"\r\r"` in the PTY buffer, which cursor-agent parses
 * as multi-char input (`"\n\n"`) and appends as newlines instead of submitting.
 */
const CURSOR_SUBMIT_RESEND_AFTER_MS = 2_000;
const CURSOR_SUBMIT_RECEIPT_MS = 12_000;
/** How many extra Enters one written prompt may cost while the bar keeps holding it. */
const CURSOR_SUBMIT_RESEND_LIMIT = 3;
/**
 * How many times one prompt is written when the bar shows it mangled, and the pause before a rewrite (times the
 * attempt). The first pause outlasts the ~1–1.5 s stall after a cold `--resume` that loses the start of a paste.
 */
const CURSOR_PASTE_ATTEMPTS = 3;
const CURSOR_PASTE_RETRY_MS = 1_500;
/** Ctrl+U presses spent emptying a mangled draft: two per row of a paste that came in as plain text, with room to spare. */
const CURSOR_DISCARD_PRESS_LIMIT = 80;
/** cursor-agent treats Enter within 35 ms of >= 3 rapid stdin events (`ft.current >= 3`) as a pasted newline. */
const CURSOR_CHUNK_SUBMIT_SETTLE_MS = 50;

const PASTED_TEXT_CHIP_GLOBAL = /\[Pasted text #\d+\s+\+(\d+)\s+lines?\]/gi;

const MISSING_READING: SurfaceReading = {
  zones: {},
  keyboard: 'unknown',
  foreground: 'unknown',
  background: 'unknown',
  draft: 'unknown',
  reason: 'missing_composer',
  escalationReady: false,
};

export type ReadControlSample = (expectedOwnedText?: string) => Promise<CursorControlSample | undefined>;
type SurfaceWake = (notify: () => void) => () => void;

export const CURSOR_INTERACTION_WATCH_OPTIONS: SurfaceWatchOptions = {
  mode: 'sync_or_quiet',
  quietMs: 25,
  deltaOnly: true,
  watchRowsFromBottom: 18,
};

export interface WritePromptOptions {
  readonly wake?: SurfaceWake;
  readonly commitFence?: () => Promise<void> | void;
}

function canSubmitSlashDraft(surface: CursorSurface | undefined, text: string): boolean {
  if (!surface?.barLines || surface.state.phase !== 'idle' || surface.controls.followUps) return false;
  return cursorComposerHoldsPrompt(surface.barLines, text) && surface.selectedCommand === text;
}

function canResendSubmittedDraft(surface: CursorSurface | undefined, text: string): boolean {
  if (!surface?.barLines || surface.state.phase !== 'idle' || surface.controls.followUps) return false;
  if (!text) return true;
  if (text === '/summarize' || text === '/clear') return canSubmitSlashDraft(surface, text);
  return cursorComposerHoldsSubmittedDraft(surface.barLines, text);
}

function isUnreadableTransientFrame(surface: CursorSurface): boolean {
  return surface.state.phase === 'attention' && !surface.state.footer
    && !surface.login && !surface.feedback && !surface.state.subview && !surface.reading.zones.overlay;
}

function isCursorOverlay(surface: CursorSurface): boolean {
  return surface.login || surface.feedback || Boolean(surface.state.subview)
    || surface.reading.keyboard === 'dialog' || surface.reading.zones.overlay !== undefined;
}

async function sendControlKey(
  control: AgentTerminalControl,
  key: string,
  frame?: TerminalSurfaceFrame,
): Promise<TerminalWriteReceipt | undefined> {
  const opts = frame?.surfaceEpoch !== undefined ? { expectSurfaceEpoch: frame.surfaceEpoch } : undefined;
  if (control.writeKeys) {
    return opts ? control.writeKeys([key], opts) : control.writeKeys([key]);
  }
  await (opts ? control.keys([key], opts) : control.keys([key]));
  return undefined;
}

/**
 * Write, then submit via the shared `stageAndSubmitComposer` state machine:
 * - Precheck enforces idle empty composer, no follow-ups, no password input, and bracketed paste.
 * - Multi-chunk pastes (splitting bare `[200~`/`[201~`) verify every prefix and wait 50 ms before Enter
 *   to avoid cursor-agent's 35 ms rapid-input newline coalescing.
 * - A cold-`--resume` mangled paste is detected via `stageRetries.isCorrupted`, cleanly wiped with
 *   Ctrl+U (without Ctrl+C), backed off, and retried up to `CURSOR_PASTE_ATTEMPTS`.
 * - Enter uses `guarded_retry` with a 2,000 ms resend cooldown (`minResendGapMs`) and receipt anchoring
 *   so two `\r` bytes never coalesce into `\r\r` -> `\n\n`.
 */
export async function writePrompt(
  control: AgentTerminalControl,
  read: ReadControlSample,
  text: string,
  options: WritePromptOptions = {},
): Promise<void> {
  const { wake } = options;
  const chunks = splitCursorPasteChunks(text);
  let fenced = false;
  let currentChunk = -1;
  let latestSample: CursorControlSample | undefined;
  let lastWriteError: unknown;

  const txControl: ComposerTxControl = {
    paste: async (pasteText, submit, pasteOpts) => {
      currentChunk = Math.min(currentChunk + 1, chunks.length - 1);
      await (pasteOpts !== undefined ? control.paste(pasteText, submit, pasteOpts) : control.paste(pasteText, submit));
    },
    keys: async (keys, keyOpts) => {
      try {
        await (keyOpts !== undefined ? control.keys(keys, keyOpts) : control.keys(keys));
      } catch (error) {
        lastWriteError = error;
        throw error;
      }
    },
    ...(control.writePaste
      ? {
          writePaste: async (pasteText, submit, pasteOpts) => {
            currentChunk = Math.min(currentChunk + 1, chunks.length - 1);
            return pasteOpts !== undefined
              ? control.writePaste!(pasteText, submit, pasteOpts)
              : control.writePaste!(pasteText, submit);
          },
        }
      : {}),
    ...(control.writeKeys
      ? {
          writeKeys: async (keys, keyOpts) => {
            try {
              return await (keyOpts !== undefined ? control.writeKeys!(keys, keyOpts) : control.writeKeys!(keys));
            } catch (error) {
              lastWriteError = error;
              throw error;
            }
          },
        }
      : {}),
  };

  const readSurfaceSample = async (expectedOwnedText?: string): Promise<ComposerSurfaceSample<CursorSurface>> => {
    const sample = await read(expectedOwnedText);
    latestSample = sample;
    if (!sample) return { reading: MISSING_READING };
    return { frame: sample.frame, reading: sample.surface.reading, state: sample.surface };
  };

  const isCorruptedStage = (surface: CursorSurface | undefined): boolean => {
    if (!surface?.barLines || surface.state.phase !== 'idle' || surface.controls.followUps || cursorComposerEmpty(surface)) {
      return false;
    }
    if (chunks.length === 1) return cursorComposerWriteBroken(surface.barLines, text);
    const stepIdx = Math.max(0, currentChunk);
    if (stepIdx === 0) return cursorComposerWriteBroken(surface.barLines, chunks[0]!);
    if (cursorComposerHoldsChunks(surface.barLines, chunks.slice(0, stepIdx))) return false;
    const prefix = chunks.slice(0, stepIdx + 1);
    const chips = [...surface.barLines.join('\n').matchAll(PASTED_TEXT_CHIP_GLOBAL)].length;
    return chips >= stepIdx + 1 && !cursorComposerHoldsChunks(surface.barLines, prefix);
  };

  const result = await stageAndSubmitComposer<CursorSurface>({
    control: txControl,
    read: readSurfaceSample,
    text,
    codec: CURSOR_DRAFT_CODEC,
    wake,
    requireBracketedPaste: true,
    canStart: (_frame, _reading, state) =>
      Boolean(state?.barLines && state.state.phase === 'idle' && !state.controls.followUps && cursorComposerEmpty(state)),
    commitFence: async () => {
      await options.commitFence?.();
      fenced = true;
    },
    stageTimeoutMs: CURSOR_SUBMIT_VISIBLE_MS,
    stageIntervalMs: CURSOR_SUBMIT_POLL_MS,
    stageRetries: {
      maxAttempts: CURSOR_PASTE_ATTEMPTS,
      backoffMs: attempt => {
        currentChunk = -1;
        return CURSOR_PASTE_RETRY_MS * attempt;
      },
      isCorrupted: (_frame, _reading, state) => isCorruptedStage(state),
    },
    wipe: {
      keys: ['C-u'],
      keyPauseMs: CURSOR_SUBMIT_POLL_MS * 2,
      afterKeyWaitMs: CURSOR_SUBMIT_POLL_MS * 2,
      maxRounds: CURSOR_DISCARD_PRESS_LIMIT,
      maxStalls: CURSOR_DISCARD_PRESS_LIMIT,
      abortCheck: () => latestSample?.surface.state.phase === 'busy',
      canWithdraw: (_frame, _reading, state) => Boolean(state && state.state.phase === 'idle' && !state.controls.followUps),
    },
    submit: {
      mode: 'guarded_retry',
      ...(chunks.length > 1 ? { postPasteCooldownMs: CURSOR_CHUNK_SUBMIT_SETTLE_MS } : {}),
      minResendGapMs: CURSOR_SUBMIT_RESEND_AFTER_MS,
      maxRetries: CURSOR_SUBMIT_RESEND_LIMIT,
      confirmTimeoutMs: CURSOR_SUBMIT_RECEIPT_MS,
      confirmIntervalMs: CURSOR_SUBMIT_RECHECK_MS,
      isTransientFrame: (_frame, _reading, state) => Boolean(state && isUnreadableTransientFrame(state)),
      abortOverlay: (_frame, _reading, state) => Boolean(state && isCursorOverlay(state)),
      isTaken: (_frame, _reading, state) => {
        if (!text) return true;
        if (!state || isUnreadableTransientFrame(state)) return false;
        if (state.state.phase === 'busy' || Boolean(state.controls.followUps) || cursorComposerEmpty(state)) return true;
        return state.state.phase === 'idle' && !canResendSubmittedDraft(state, text);
      },
      canResend: (_frame, _reading, _attempt, state) => canResendSubmittedDraft(state, text),
    },
  });

  if (result.status === 'submitted') return;
  if (result.status === 'unconfirmed') {
    if (result.reason === 'write_failed') {
      throw lastWriteError ?? new AppError('CLI_INPUT_REJECTED', 'The CLI rejected the Enter write', 503);
    }
    // Past the last Enter or when an overlay took over after Enter, leave the CLI alone; dispatcher confirmation decides.
    return;
  }
  if (result.status === 'blocked') {
    if (!fenced) {
      throw new AppError('CLI_BUSY', 'The CLI input is not ready yet; the message stays queued', 409);
    }
    throw new AppError('NATIVE_INPUT_NOT_TAKEN', 'The CLI input could not be verified; the message was not submitted', 409);
  }
  // status === 'withdrawn'
  if (result.clean) {
    throw new AppError('NATIVE_INPUT_NOT_TAKEN', 'The CLI did not receive the whole message; it was not sent', 409);
  }
  if (result.state?.state.phase === 'busy' || result.reason === 'withdraw_aborted') {
    throw new AppError('NATIVE_INPUT_PARTIAL', 'The CLI started a turn from part of the message', 409);
  }
  if (!result.state?.barLines) {
    throw new AppError('NATIVE_INPUT_NOT_TAKEN', 'The CLI input could not be verified; the message was not submitted', 409);
  }
  if (!isOwnedCursorPasteDraft(result.state.reading.draftText, text)) {
    throw new AppError('NATIVE_INPUT_NOT_TAKEN', 'The CLI input changed; the message was not submitted', 409);
  }
  throw new AppError('NATIVE_INPUT_PARTIAL', 'Cursor still holds an unverified draft; the message was not submitted', 409);
}

/** Back out of the TUI's subagent view, where typing reaches no prompt. */
export async function leaveSubview(
  control: AgentTerminalControl,
  read: ReadControlSample,
  sample: CursorControlSample | undefined,
  wake?: SurfaceWake,
): Promise<CursorControlSample | undefined> {
  if (!sample?.surface.state.subview) return sample;
  const receipt = await sendControlKey(control, 'Escape', sample.frame);
  let latest: CursorControlSample | undefined;
  const left = await waitFor(async () => {
    latest = await read().catch(() => undefined);
    if (!latest || !isAfterWriteReceipt(latest.frame, receipt)) return false;
    return !latest.surface.state.subview ? latest : false;
  }, { timeoutMs: CURSOR_SUBMIT_VISIBLE_MS, intervalMs: CURSOR_SUBMIT_POLL_MS, wake });
  return left || latest;
}

/** Cursor folds filenames and text at the pane width. Require the complete visible input. */
export function restoredDraftMatches(surface: CursorSurface, submitted: string, leased = false): boolean {
  return restoredDraftPrefix(surface, submitted) === submitted.trim().length
    || leased && restoredCollapsedDraft(surface, submitted);
}

/** An opaque token is only usable with the caller's empty-composer write lease. */
function restoredCollapsedDraft(surface: CursorSurface, submitted: string): boolean {
  const { reading, state, controls, barLines } = surface;
  if (state.phase !== 'idle' || !state.footer || reading.keyboard !== 'main_composer'
    || reading.zones.overlay || controls.followUps || surface.feedback || surface.login || reading.draft !== 'foreignDraft') return false;
  const trimmed = reading.draftText?.trim() ?? '';
  const token = /^\[Pasted text #\d+\s+\+?(\d+)\s+(lines?|chars?)\]$/i.exec(trimmed);
  if (token) {
    const count = token[2]!.toLowerCase().startsWith('line') ? submitted.replace(/\r\n/g, '\n').split('\n').length : submitted.length;
    return Number(token[1]) === count;
  }
  return Boolean(barLines?.length && /\[Pasted text #\d+\b/i.test(trimmed) && cursorComposerHoldsPrompt(barLines, submitted));
}

function restoredDraftPrefix(surface: CursorSurface, submitted: string): number | undefined {
  const { reading, state, controls } = surface;
  const text = reading.draftText;
  if (state.phase !== 'idle' || !state.footer || reading.keyboard !== 'main_composer'
    || reading.zones.overlay || controls.followUps || surface.feedback || surface.login
    || reading.draft !== 'foreignDraft' || !text || /\[(?:Pasted text|Image) #\d+\b/i.test(text)) return;
  const original = submitted.trim();
  let remaining = original;
  for (const line of text.split('\n')) {
    const row = line.trim();
    if (!remaining.startsWith(row)) return;
    remaining = remaining.slice(row.length).trimStart();
  }
  return original.length - remaining.length;
}

interface CursorWipeOptions {
  readonly control: AgentTerminalControl;
  readonly read: ReadControlSample;
  readonly initial: CursorControlSample;
  readonly keys: readonly string[];
  readonly maxRounds: number;
  readonly maxStalls: number;
  readonly mayErase: (sample: CursorControlSample, key: string) => boolean;
  readonly beforeWrite?: () => void | Promise<void>;
  readonly wake?: SurfaceWake;
}

/**
 * Shared composer-clearing primitive built on `wipeOwnedComposer`.
 * Sends editing keys only while a draft is present, waits for repaint anchored to write receipts
 * (Cursor can drop a paste arriving in the same stdin chunk as Ctrl+U), and guards every key with
 * `beforeWrite`, `expectSurfaceEpoch`, and `mayErase`.
 */
async function runCursorWipe(options: CursorWipeOptions): Promise<boolean> {
  const { control, read, initial, keys, maxRounds, maxStalls, mayErase, beforeWrite, wake } = options;
  const notIdle = () => new AppError('CLI_BUSY', 'The CLI input is not ready yet', 409);
  const isIdleEmpty = (sample: CursorControlSample | undefined) =>
    Boolean(sample && sample.surface.state.phase === 'idle' && !sample.surface.controls.followUps && cursorComposerEmpty(sample.surface));
  const assertIdle = (sample: CursorControlSample | undefined) => {
    if (sample?.surface.state.phase !== 'idle' || sample.surface.controls.followUps) throw notIdle();
  };

  assertIdle(initial);
  if (isIdleEmpty(initial)) return true;

  let current: CursorControlSample | undefined = initial;
  let initialRead = true;
  let keyIndex = 0;
  let cuChanged = false;
  let lastReceipt: TerminalWriteReceipt | undefined;
  let lastKey: string | undefined;
  let beforeKeySample: CursorControlSample = initial;

  const waitAfterEdit = async (): Promise<CursorControlSample | undefined> => {
    const beforeDraft = beforeKeySample.surface.reading.draftText;
    const timeoutMs = lastKey === 'C-k' && !cuChanged ? CURSOR_CLEAR_SETTLE_MS : CURSOR_CLEAR_WAIT_MS;
    let latest: CursorControlSample | undefined;
    const settled = await waitFor(async () => {
      latest = await read().catch(() => undefined);
      if (!latest || !isAfterWriteReceipt(latest.frame, lastReceipt)) return false;
      const { surface } = latest;
      return surface.state.phase !== 'idle' || surface.controls.followUps
        || cursorComposerEmpty(surface) || surface.reading.draftText !== beforeDraft
        ? latest : false;
    }, { timeoutMs, intervalMs: CURSOR_SUBMIT_POLL_MS, wake });
    const next = settled || latest;
    if (lastKey === 'C-u') cuChanged = next?.surface.reading.draftText !== beforeDraft;
    assertIdle(next);
    return next;
  };

  const result = await wipeOwnedComposer<CursorControlSample | undefined>({
    control: {
      keys: async ks => {
        const key = ks[0]!;
        await beforeWrite?.();
        beforeKeySample = current!;
        lastKey = key;
        lastReceipt = await sendControlKey(control, key, current?.frame);
      },
    },
    read: async () => {
      if (initialRead) {
        initialRead = false;
        return current;
      }
      current = await waitAfterEdit();
      keyIndex = (keyIndex + 1) % keys.length;
      return current;
    },
    keys,
    keyPauseMs: 0,
    forbidCtrlC: true,
    maxRounds,
    maxStalls,
    isEmpty: isIdleEmpty,
    mayErase: sample => {
      if (!sample || sample.surface.state.phase !== 'idle' || sample.surface.controls.followUps) return false;
      return mayErase(sample, keys[keyIndex]!);
    },
    draftText: sample => sample?.surface.reading.draftText,
  });
  return result.cleared;
}

/** A multi-line paste may take more than one edit. Each next edit needs a shorter prefix of the owned draft. */
export async function clearRestoredDraft(
  control: AgentTerminalControl,
  read: ReadControlSample,
  initial: CursorControlSample,
  submitted: string,
  beforeWrite: () => void,
  leased = false,
  wake?: SurfaceWake,
): Promise<boolean> {
  if (!restoredDraftMatches(initial.surface, submitted, leased)) return false;
  if (leased && restoredCollapsedDraft(initial.surface, submitted)) {
    return clearComposerInput(control, read, initial, beforeWrite, wake);
  }
  let previous = submitted.trim().length + 1;
  let roundPrefix = previous;
  return runCursorWipe({
    control,
    read,
    initial,
    keys: ['C-u', 'C-k', 'BSpace'],
    maxRounds: initial.surface.barLines?.length ?? 1,
    maxStalls: 1,
    beforeWrite,
    wake,
    mayErase: (sample, key) => {
      if (key === 'C-u') {
        const prefix = restoredDraftPrefix(sample.surface, submitted);
        if (!prefix || prefix >= previous) return false;
        roundPrefix = prefix;
        previous = prefix;
        return true;
      }
      const next = restoredDraftPrefix(sample.surface, submitted);
      if (key === 'C-k') return Boolean(next);
      // A line wipe can leave the cursor after an empty newline. Delete across that
      // boundary only after confirming the remaining input shortened.
      return Boolean(next && next < roundPrefix);
    },
  });
}

/**
 * Send editing keys only while a draft is present. Cursor can drop a paste that reaches its
 * stalled event loop in the same input chunk as Ctrl+U. Wait for repaint between editing keys.
 */
export async function clearComposerInput(
  control: AgentTerminalControl,
  read: ReadControlSample,
  initial: CursorControlSample,
  beforeWrite?: () => void | Promise<void>,
  wake?: SurfaceWake,
): Promise<boolean> {
  return runCursorWipe({
    control,
    read,
    initial,
    keys: ['C-u', 'C-k'],
    maxRounds: 1,
    maxStalls: 1,
    beforeWrite,
    wake,
    mayErase: () => true,
  });
}

const promptWaiters = new Map<string, { seq: number; wakes: Set<() => void> }>();

/** Wake any in-flight Cursor startup/prompt wait for `sessionId` so Stop can enter the session lock. */
export function requestCursorInterrupt(sessionId: string): void {
  const entry = promptWaiters.get(sessionId);
  if (!entry) return;
  entry.seq += 1;
  for (const wake of [...entry.wakes]) wake();
}

/**
 * A freshly started CLI needs a few seconds before its prompt bar accepts input, and text
 * pasted into a dialog would answer the dialog instead. Busy is fine: the CLI queues prompts.
 * `booting` is the conversation's watch boot record, read at each check.
 */
export async function waitForPrompt(port: CursorPort, sessionId: string, terminalId: string, booting: () => Watch['booting'], tracker?: SurfaceTracker, timeoutMs = 30_000): Promise<void> {
  let entry = promptWaiters.get(sessionId);
  if (!entry) promptWaiters.set(sessionId, entry = { seq: 0, wakes: new Set() });
  const initialSeq = entry.seq;
  const surfaceWake = createCursorSurfaceWake(port.terminals, terminalId, CURSOR_INTERACTION_WATCH_OPTIONS);
  let failure: unknown;
  const wake: SurfaceWake = notify => {
    entry!.wakes.add(notify);
    const unobserve = port.terminals.observe(terminalId, notify);
    let unwatch: (() => void) | undefined;
    try {
      unwatch = surfaceWake?.(notify);
    } catch (error) {
      unobserve?.();
      entry!.wakes.delete(notify);
      throw error;
    }
    if (entry!.seq !== initialSeq) notify();
    return () => {
      unwatch?.();
      unobserve?.();
      entry!.wakes.delete(notify);
    };
  };
  try {
    const ready = await waitFor(async () => {
      try {
        if (entry!.seq !== initialSeq) {
          throw new AppError('CLI_BUSY', 'A stop request interrupted waiting for the Cursor terminal', 409);
        }
        // Terminal processes can exit between polls. Do not leave a sender waiting for the full
        // startup timeout after the pane has already reported that its CLI process is gone.
        const info = await port.terminals.get(terminalId);
        if (info.state === 'exited') {
          throw new AppError('TERMINAL_NOT_RUNNING', 'The CLI exited; reopen the conversation', 409);
        }
        const frame = await captureCursorPane(port.terminals, info);
        const surface = frame && inspectCursorSurface(frame, tracker);
        const interaction = frame?.paneInMode ? undefined : await port.dialogs.current(sessionId);
        if (interaction) {
          throw new AppError('CLI_INTERACTION_REQUIRED', 'Finish the current selection in the interaction card before sending; the message was not sent', 409, { interaction });
        }
        const parsed = surface?.state;
        // The subagent view is left by whoever writes, under the interaction lease.
        if (parsed && (parsed.phase === 'idle' || parsed.phase === 'busy' || parsed.subview)) return true;
        assertNotWaitingForLogin(booting(), info, surface);
        return false;
      } catch (error) {
        failure = error;
        return true;
      }
    }, { timeoutMs, intervalMs: 300, wake });
    if (failure) throw failure;
    if (!ready) {
      throw new AppError('CLI_NEEDS_ATTENTION', 'The CLI is not ready, or the screen is not a recognized web interaction; check the conversation status or the terminal. The message was not sent', 409);
    }
  } finally {
    if (!entry.wakes.size && promptWaiters.get(sessionId) === entry) promptWaiters.delete(sessionId);
  }
}

/** Refuses a send while this terminal's CLI waits for sign-in, by the watch's boot record or the screen itself. */
export function assertNotWaitingForLogin(boot: Watch['booting'], terminal: { id: string; epoch: number }, surface: CursorSurface | undefined): void {
  if ((boot?.terminalId === terminal.id && boot.epoch === terminal.epoch && boot.login)
    || surface?.login) {
    throw new AppError('CLI_INTERACTION_REQUIRED', 'Complete Cursor CLI sign-in in its terminal. The message is still queued.', 409);
  }
}
