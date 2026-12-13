import { AppError, waitFor, wipeOwnedComposer, type SurfaceTracker, type SurfaceWatchOptions } from '@riffet/plugin-api/kit';
import type { AgentTerminalControl } from '@riffet/plugin-api/experimental/agent';
import {
  cursorComposerHoldsChunks, cursorComposerHoldsPrompt, cursorComposerHoldsSubmittedDraft,
  cursorComposerWriteBroken, splitCursorPasteChunks,
} from '../cli-adapter.js';
import type { CursorPort } from '../host-port.js';
import { captureCursorPane, createCursorSurfaceWake, cursorComposerEmpty, inspectCursorSurface, type CursorSurface } from './screen.js';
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

type ReadControlSurface = () => Promise<CursorSurface | undefined>;
type SurfaceWake = (notify: () => void) => () => void;

export const CURSOR_INTERACTION_WATCH_OPTIONS: SurfaceWatchOptions = {
  mode: 'sync_or_quiet',
  quietMs: 25,
  deltaOnly: true,
};

function canSubmitDraft(surface: CursorSurface | undefined, text: string): boolean {
  return canSubmitChunks(surface, text, splitCursorPasteChunks(text), true);
}

function canResendSubmittedDraft(surface: CursorSurface | undefined, text: string): boolean {
  if (!surface?.barLines || surface.state.phase !== 'idle' || surface.controls.followUps) return false;
  if (!text) return true;
  if (text === '/summarize' || text === '/clear') return canSubmitDraft(surface, text);
  return cursorComposerHoldsSubmittedDraft(surface.barLines, text);
}

function canSubmitChunks(surface: CursorSurface | undefined, text: string, chunks: readonly string[], finalChunk: boolean): boolean {
  if (!surface?.barLines || surface.state.phase !== 'idle' || surface.controls.followUps) return false;
  if (!text) return true;
  const matched = finalChunk ? cursorComposerHoldsPrompt(surface.barLines, text) : cursorComposerHoldsChunks(surface.barLines, chunks);
  if (!matched) return false;
  // The draft can paint before the native command menu replaces the footer.
  return !finalChunk || text !== '/summarize' && text !== '/clear' || surface.selectedCommand === text;
}

const COMPACT_PASTE_CHIP = /\[Pastedtext#\d+\+\d+lines?\]/i;
const COMPACT_PASTE_CHIP_GLOBAL = /\[Pastedtext#\d+\+\d+lines?\]/gi;

/** The paste began at an empty, leased composer; accept fragments or collapsed chips that came from this prompt. */
function isOwnedPasteDraft(draft: string | undefined, prompt: string): boolean {
  if (!draft) return false;
  if (prompt.includes(draft)) return true;
  if (!COMPACT_PASTE_CHIP.test(draft)) return false;
  return draft.split(COMPACT_PASTE_CHIP_GLOBAL).every(part => !part || prompt.includes(part));
}

/**
 * Write, then submit: `paste(text, true)` presses Enter 80 ms after the bytes, and a press that
 * arrives before the CLI has taken the write goes nowhere. The prompt bar is the arbiter.
 *
 * A bar that shows the write mangled (`cursorComposerWriteBroken`: a CLI stalled after a cold
 * `--resume` lost the start of a large paste) is never submitted. It is emptied and written again
 * once the CLI has had time to catch up; a write that stays mangled is emptied and reported as not
 * sent, so the message can be restored rather than a stretch of it running as a turn.
 */
export async function writePrompt(control: AgentTerminalControl, read: ReadControlSurface, text: string, wake?: SurfaceWake): Promise<void> {
  const chunks = splitCursorPasteChunks(text);
  const prompt = chunks.join('').replace(/\s+/g, '');
  for (let attempt = 1; ; attempt += 1) {
    let surface: CursorSurface | undefined;
    let shown = false;
    let lastPasteAt = 0;
    for (let index = 0; index < chunks.length; index += 1) {
      await control.paste(chunks[index]!, false);
      lastPasteAt = Date.now();
      const prefix = chunks.slice(0, index + 1);
      ({ surface, shown } = await waitForComposerChunks(read, text, prefix, index === chunks.length - 1, wake));
      if (!shown) break;
    }
    if (!surface?.barLines || surface.state.phase !== 'idle' || surface.controls.followUps) {
      throw new AppError('NATIVE_INPUT_NOT_TAKEN', 'The CLI input could not be verified; the message was not submitted', 409);
    }
    if (shown) {
      if (chunks.length > 1) {
        const waitMs = CURSOR_CHUNK_SUBMIT_SETTLE_MS - (Date.now() - lastPasteAt);
        if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs));
      }
      return await submitPaste(control, read, text, wake);
    }
    if (cursorComposerEmpty(surface)) throw new AppError('NATIVE_INPUT_NOT_TAKEN', 'Cursor did not show the pasted message', 409);
    const draft = surface.reading.draftText?.replace(/\s+/g, '');
    if (!draft || !isOwnedPasteDraft(draft, prompt)) {
      throw new AppError('NATIVE_INPUT_NOT_TAKEN', 'The CLI input changed; the message was not submitted', 409);
    }
    const broken = cursorComposerWriteBroken(surface.barLines, text);
    const after = await discardComposerDraft(control, read, broken || COMPACT_PASTE_CHIP.test(draft) ? draft : prompt, prompt, wake);
    // A CLI that left idle ran something on its own (a stray line break in the bytes it got): sent, but not as written.
    if (after === 'left-idle') throw new AppError('NATIVE_INPUT_PARTIAL', 'The CLI started a turn from part of the message', 409);
    if (after === 'stuck') throw new AppError('NATIVE_INPUT_PARTIAL', 'Cursor still holds an unverified draft; the message was not submitted', 409);
    if (!broken || attempt >= CURSOR_PASTE_ATTEMPTS) {
      throw new AppError('NATIVE_INPUT_NOT_TAKEN', 'The CLI did not receive the whole message; it was not sent', 409);
    }
    await new Promise(resolve => setTimeout(resolve, CURSOR_PASTE_RETRY_MS * attempt));
  }
}

/**
 * Empty the prompt bar of a draft Riffet wrote. cursor-agent's Ctrl+U clears one row's text or joins it to
 * the row above, so a multi-line draft takes about two presses per row. Presses are written one at a time:
 * the CLI drops whatever follows `\x15` in the same stdin chunk (`clearComposerInput`). `stuck` is a bar that
 * still holds text when the presses run out; `left-idle` is a CLI that is no longer idle.
 */
async function discardComposerDraft(
  control: AgentTerminalControl,
  read: ReadControlSurface,
  owned: string,
  prompt: string,
  wake?: SurfaceWake,
): Promise<'empty' | 'stuck' | 'left-idle'> {
  let latest: CursorSurface | undefined;
  let currentOwned = owned;
  let flushes = 0;
  const result = await wipeOwnedComposer({
    control,
    keys: ['C-u'],
    forbidCtrlC: true,
    wake,
    keyPauseMs: CURSOR_SUBMIT_POLL_MS * 2,
    maxRounds: CURSOR_DISCARD_PRESS_LIMIT,
    maxStalls: CURSOR_DISCARD_PRESS_LIMIT,
    read: async () => {
      latest = await read();
      return latest;
    },
    abortCheck: () => latest?.state.phase === 'busy',
    isEmpty: surface => surface?.state.phase === 'idle' && !surface.controls.followUps && cursorComposerEmpty(surface),
    mayErase: surface => {
      if (surface?.state.phase !== 'idle' || surface.controls.followUps) return false;
      const draft = surface.reading.draftText?.replace(/\s+/g, '');
      if (!draft) return false;
      if (!currentOwned.includes(draft)) {
        // A first Ctrl+U can flush buffered remainder bytes from cursor-agent's own paste queue; allow one owned expansion.
        if (flushes >= 1 || !isOwnedPasteDraft(draft, prompt)) return false;
        flushes += 1;
      }
      currentOwned = draft;
      return true;
    },
    draftText: surface => surface?.reading.draftText,
  });
  return result.aborted ? 'left-idle' : result.cleared ? 'empty' : 'stuck';
}

/**
 * Press Enter once the prompt bar shows the write, and again while it keeps showing it.
 *
 * cursor-agent fills the bar within a frame — measured at +0 ms against 2026.09.28, unlike Claude
 * Code, which collapses a multi-line paste a few hundred milliseconds later — so the wait below is
 * only for a slow repaint. The press still cannot be assumed to have landed: it is written to a
 * tmux pane, and a CLI that is mid-repaint or still reading the paste can drop it, after which the
 * message sits in the bar and the run waits for a transcript echo that never comes. The bar says
 * which happened: a prompt the CLI took leaves it (placeholder back within 50 ms), a prompt it
 * never took stays there. `CURSOR_SUBMIT_RESEND_LIMIT` bounds the presses; past that the CLI is
 * left alone and the dispatcher's own confirmation decides the run.
 */
function isUnreadableTransientFrame(surface: CursorSurface): boolean {
  return surface.state.phase === 'attention' && !surface.state.footer
    && !surface.login && !surface.feedback && !surface.state.subview && !surface.reading.zones.overlay;
}

async function submitPaste(control: AgentTerminalControl, read: ReadControlSurface, text: string, wake?: SurfaceWake): Promise<void> {
  let lastEnterAt = Date.now();
  await control.keys(['Enter']);
  if (!text) return;
  // Wake immediately on frame changes (or recheck every 200 ms) for a taken prompt, but only resend
  // Enter after `CURSOR_SUBMIT_RESEND_AFTER_MS` while the idle composer still holds our draft.
  let presses = 0;
  let writeError: unknown;
  await waitFor(async () => {
    const surface = await read().catch(() => undefined);
    if (surface === undefined || isUnreadableTransientFrame(surface)) return false;
    if (surface.state.phase !== 'idle' || surface.controls.followUps || cursorComposerEmpty(surface)) return true;
    if (!canResendSubmittedDraft(surface, text)) return true;
    if (Date.now() - lastEnterAt >= CURSOR_SUBMIT_RESEND_AFTER_MS) {
      // Past the last press the CLI is left alone, and the terminal with it; the dispatcher's confirmation decides.
      if (presses >= CURSOR_SUBMIT_RESEND_LIMIT) return true;
      presses += 1;
      lastEnterAt = Date.now();
      try {
        await control.keys(['Enter']);
      } catch (error) {
        writeError = error;
        return true;
      }
    }
    return false;
  }, { timeoutMs: CURSOR_SUBMIT_RECEIPT_MS, intervalMs: CURSOR_SUBMIT_RECHECK_MS, wake });
  if (writeError) throw writeError;
}

async function waitForComposerChunks(
  read: ReadControlSurface,
  text: string,
  chunks: readonly string[],
  finalChunk: boolean,
  wake?: SurfaceWake,
): Promise<{ surface?: CursorSurface; shown: boolean }> {
  let latest: CursorSurface | undefined;
  const shown = await waitFor(async () => {
    latest = await read().catch(() => undefined);
    return canSubmitChunks(latest, text, chunks, finalChunk);
  }, { timeoutMs: CURSOR_SUBMIT_VISIBLE_MS, intervalMs: CURSOR_SUBMIT_POLL_MS, wake });
  return { surface: latest, shown: Boolean(shown) };
}

/** Back out of the TUI's subagent view, where typing reaches no prompt. */
export async function leaveSubview(
  control: AgentTerminalControl,
  read: ReadControlSurface,
  surface: CursorSurface | undefined,
  wake?: SurfaceWake,
): Promise<CursorSurface | undefined> {
  if (!surface?.state.subview) return surface;
  await control.keys(['Escape']);
  let latest: CursorSurface | undefined;
  const left = await waitFor(async () => {
    latest = await read().catch(() => undefined);
    return latest && !latest.state.subview ? latest : false;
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

/** A multi-line paste may take more than one edit. Each next edit needs a shorter prefix of the owned draft. */
export async function clearRestoredDraft(control: AgentTerminalControl, read: ReadControlSurface, initial: CursorSurface,
  submitted: string, beforeWrite: () => void, leased = false, wake?: SurfaceWake): Promise<boolean> {
  if (!restoredDraftMatches(initial, submitted, leased)) return false;
  if (leased && restoredCollapsedDraft(initial, submitted)) {
    return clearComposerInput(control, read, initial, beforeWrite, wake);
  }
  let surface = initial;
  let previous = submitted.trim().length + 1;
  for (let remaining = initial.barLines?.length ?? 1; remaining > 0; remaining--) {
    if (cursorComposerEmpty(surface)) return true;
    const prefix = restoredDraftPrefix(surface, submitted);
    if (!prefix || prefix >= previous) return false;
    previous = prefix;
    if (await clearComposerInput(control, read, surface, beforeWrite, wake)) return true;
    const after = await read();
    const next = after && restoredDraftPrefix(after, submitted);
    if (!after || !next || next >= previous) return false;
    // A line wipe can leave the cursor after an empty newline. Delete across that
    // boundary, then check the remaining input again before pressing another key.
    beforeWrite();
    await control.keys(['BSpace']);
    surface = await waitForClearStep(read, after, CURSOR_CLEAR_WAIT_MS, wake) ?? after;
  }
  return cursorComposerEmpty(surface);
}

/**
 * Send editing keys only while a draft is present. Cursor can drop a paste that reaches its
 * stalled event loop in the same input chunk as Ctrl+U. Wait for repaint between editing keys.
 */
export async function clearComposerInput(
  control: AgentTerminalControl,
  read: ReadControlSurface,
  initial: CursorSurface,
  beforeWrite?: () => void | Promise<void>,
  wake?: SurfaceWake,
): Promise<boolean> {
  const notIdle = () => new AppError('CLI_BUSY', 'The CLI input is not ready yet', 409);
  if (initial.state.phase !== 'idle' || initial.controls.followUps) throw notIdle();
  if (cursorComposerEmpty(initial)) return true;
  await beforeWrite?.();
  await control.keys(['C-u']);
  const afterCu = await waitForClearStep(read, initial, CURSOR_CLEAR_WAIT_MS, wake);
  if (afterCu?.state.phase !== 'idle' || afterCu.controls.followUps) throw notIdle();
  if (cursorComposerEmpty(afterCu)) return true;
  await beforeWrite?.();
  await control.keys(['C-k']);
  const ckTimeout = afterCu.reading.draftText !== initial.reading.draftText ? CURSOR_CLEAR_WAIT_MS : CURSOR_CLEAR_SETTLE_MS;
  const after = await waitForClearStep(read, afterCu, ckTimeout, wake);
  if (after?.state.phase !== 'idle' || after.controls.followUps) throw notIdle();
  return cursorComposerEmpty(after);
}

/** Wait up to `timeoutMs` for an editing key to change or empty the prompt bar (or leave idle). */
async function waitForClearStep(
  read: ReadControlSurface,
  before: CursorSurface,
  timeoutMs: number,
  wake?: SurfaceWake,
): Promise<CursorSurface | undefined> {
  const beforeDraft = before.reading.draftText;
  let latest: CursorSurface | undefined;
  const settled = await waitFor(async () => {
    latest = await read().catch(() => undefined);
    return latest && (latest.state.phase !== 'idle' || latest.controls.followUps
      || cursorComposerEmpty(latest) || latest.reading.draftText !== beforeDraft) ? latest : false;
  }, { timeoutMs, intervalMs: CURSOR_SUBMIT_POLL_MS, wake });
  return settled || latest;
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
