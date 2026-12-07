import { AppError } from '@riffet/plugin-api/kit';
import type { AgentTerminalControl } from '@riffet/plugin-api/experimental/agent';
import { cursorComposerHoldsPrompt, cursorComposerWriteBroken, cursorPromptBar, cursorPromptBarEmpty } from '../cli-adapter.js';
import type { CursorPort } from '../host-port.js';
import { cursorLoginPrompt, parseScreen } from './screen.js';
import type { Watch } from './watch.js';

/**
 * How long the prompt bar is polled for a written prompt before Enter is pressed regardless. The bar
 * takes the write within a frame when idle, but right after a cold `--resume` cursor-agent can block
 * its event loop for ~1–1.5 s while hydrating context; waiting long enough prevents Enter from
 * coalescing behind `\x1b[201~` in the same stdin chunk.
 */
const CURSOR_SUBMIT_VISIBLE_MS = 3_000;
/** How long `clearComposerInput` waits for a Ctrl+U/Ctrl+K edit key to visibly take effect on a non-empty bar. */
const CURSOR_CLEAR_WAIT_MS = 1_500;
/** Shorter settle bound for Ctrl+K when Ctrl+U left the bar unchanged (cursor at col 0 or unknown placeholder). */
const CURSOR_CLEAR_SETTLE_MS = 300;
/** Poll spacing while waiting for the written prompt to appear in the bar. */
const CURSOR_SUBMIT_POLL_MS = 60;
/**
 * How long after an Enter the bar is read again. A taken prompt restores the placeholder within
 * 50 ms, so this leaves room for a slow frame without stalling a send that worked.
 */
const CURSOR_SUBMIT_RECHECK_MS = 200;
/**
 * After the first recheck the bar is read this often, for at most `CURSOR_SUBMIT_RECEIPT_MS`, while it holds the prompt.
 * Ends when the bar lets go of it (the CLI took it; the transcript echo is the dispatcher's receipt) or the window does.
 */
const CURSOR_SUBMIT_RECEIPT_RECHECK_MS = 2_000;
const CURSOR_SUBMIT_RECEIPT_MS = 12_000;
/** A write the bar never showed before the first Enter is watched closer and shorter: it either shows up soon or was taken. */
const CURSOR_SUBMIT_UNSEEN_RECHECK_MS = 500;
const CURSOR_SUBMIT_UNSEEN_MS = 3_000;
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

/**
 * Write, then submit: `paste(text, true)` presses Enter 80 ms after the bytes, and a press that
 * arrives before the CLI has taken the write goes nowhere. The prompt bar is the arbiter.
 *
 * A bar that shows the write mangled (`cursorComposerWriteBroken`: a CLI stalled after a cold
 * `--resume` lost the start of a large paste) is never submitted. It is emptied and written again
 * once the CLI has had time to catch up; a write that stays mangled is emptied and reported as not
 * sent, so the message can be restored rather than a stretch of it running as a turn.
 */
export async function writePrompt(control: AgentTerminalControl, text: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    await control.paste(text, false);
    const shown = await waitForComposerText(control, text);
    const screen = shown ? undefined : await control.screen().catch(() => undefined);
    if (!screen || !cursorComposerWriteBroken(screen, text)) return await submitPaste(control, text, shown);
    const after = await discardComposerDraft(control);
    // A CLI that left idle ran something on its own (a stray line break in the bytes it got): sent, but not as written.
    if (after === 'left-idle') throw new AppError('NATIVE_INPUT_PARTIAL', 'The CLI started a turn from part of the message', 409);
    if (after === 'stuck' || attempt >= CURSOR_PASTE_ATTEMPTS) {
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
async function discardComposerDraft(control: AgentTerminalControl): Promise<'empty' | 'stuck' | 'left-idle'> {
  for (let presses = 0; ; presses += 1) {
    const screen = await control.screen().catch(() => undefined);
    if (screen !== undefined && parseScreen(screen).phase !== 'idle') return 'left-idle';
    if (screen !== undefined && cursorPromptBarEmpty(screen)) return 'empty';
    if (presses >= CURSOR_DISCARD_PRESS_LIMIT) return 'stuck';
    await control.keys(['C-u']);
    await new Promise(resolve => setTimeout(resolve, CURSOR_SUBMIT_POLL_MS * 2));
  }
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
async function submitPaste(control: AgentTerminalControl, text: string, shown: boolean): Promise<void> {
  await control.keys(['Enter']);
  if (!text) return;
  // The bar stays the arbiter for a bounded window: a paste that renders late, or a screen read that fails once, must not
  // end the send with the prompt sitting in the bar. Enter is pressed again only while the bar shows our own prompt. An
  // empty bar means the CLI took the prompt only once the bar was seen holding it; before that it may not have drawn it yet.
  const deadline = Date.now() + (shown ? CURSOR_SUBMIT_RECEIPT_MS : CURSOR_SUBMIT_UNSEEN_MS);
  let presses = 0, wait = CURSOR_SUBMIT_RECHECK_MS;
  for (;;) {
    await new Promise(resolve => setTimeout(resolve, wait));
    wait = shown ? CURSOR_SUBMIT_RECEIPT_RECHECK_MS : CURSOR_SUBMIT_UNSEEN_RECHECK_MS;
    // A read that starts at or after the deadline is the final probe, however late the loop got here.
    const final = Date.now() >= deadline;
    const screen = await control.screen().catch(() => undefined);
    if (screen !== undefined) {
      if (cursorComposerHoldsPrompt(screen, text)) {
        // Past the last press the CLI is left alone, and the terminal with it; the dispatcher's confirmation decides.
        if (presses >= CURSOR_SUBMIT_RESEND_LIMIT) return;
        presses += 1;
        await control.keys(['Enter']);
      } else if (shown || presses > 0) return;
    }
    if (final) return;
  }
}

/** Whether the prompt bar showed the write, waited for with a final read after the deadline; a bar that never shows it is pressed anyway. */
async function waitForComposerText(control: AgentTerminalControl, text: string): Promise<boolean> {
  if (!text) return true;
  const deadline = Date.now() + CURSOR_SUBMIT_VISIBLE_MS;
  for (;;) {
    const final = Date.now() >= deadline;
    const screen = await control.screen().catch(() => undefined);
    if (screen !== undefined && cursorComposerHoldsPrompt(screen, text)) return true;
    if (final) return false;
    await new Promise(resolve => setTimeout(resolve, CURSOR_SUBMIT_POLL_MS));
  }
}

/** Back out of the TUI's subagent view, where typing reaches no prompt bar; returns the screen after. */
export async function leaveSubview(control: AgentTerminalControl, screen: string | undefined): Promise<string | undefined> {
  if (screen === undefined || !parseScreen(screen).subview) return screen;
  await control.keys(['Escape']);
  const deadline = Date.now() + CURSOR_SUBMIT_VISIBLE_MS;
  let current = screen;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, CURSOR_SUBMIT_POLL_MS));
    current = await control.screen().catch(() => undefined) ?? current;
    if (!parseScreen(current).subview) return current;
  }
  return current;
}

/**
 * The web composer owns a complete prompt, never a suffix of a restored CLI draft.
 *
 * When the prompt bar already shows cursor-agent's empty placeholder, send no editing keys at all:
 * cursor-agent's Ctrl+U handler matches `e.startsWith("\u0015")` and returns early, discarding any
 * trailing bytes in the same stdin chunk. During a brief event-loop stall (such as ~1–1.5 s right
 * after cold `--resume`), an unnecessary `C-u` sits unread in the PTY buffer and coalesces with the
 * subsequent bracketed paste, silently dropping the entire prompt.
 *
 * When a draft is present (or the placeholder is unrecognized), send `C-u` then `C-k` as separate
 * writes and poll for the bar to repaint between them (bounded, never failing closed with
 * `CLI_INPUT_NOT_EMPTY`) so `\x15` is consumed before the paste is written.
 */
export async function clearComposerInput(control: AgentTerminalControl, initial: string, beforeWrite?: () => void | Promise<void>): Promise<boolean> {
  if (!initial || parseScreen(initial).phase !== 'idle') throw new AppError('CLI_BUSY', 'The CLI input is not ready yet', 409);
  if (cursorPromptBarEmpty(initial)) return true;
  await beforeWrite?.();
  await control.keys(['C-u']);
  const afterCu = await waitForClearStep(control, initial, CURSOR_CLEAR_WAIT_MS);
  if (afterCu && parseScreen(afterCu).phase !== 'idle') throw new AppError('CLI_BUSY', 'The CLI input is not ready yet', 409);
  await beforeWrite?.();
  await control.keys(['C-k']);
  const ckTimeout = afterCu === undefined || cursorPromptBarEmpty(afterCu)
    ? CURSOR_SUBMIT_POLL_MS
    : cursorPromptBar(afterCu) !== cursorPromptBar(initial)
      ? CURSOR_CLEAR_WAIT_MS
      : CURSOR_CLEAR_SETTLE_MS;
  const after = await waitForClearStep(control, afterCu ?? initial, ckTimeout);
  if (!after || parseScreen(after).phase !== 'idle') throw new AppError('CLI_BUSY', 'The CLI input is not ready yet', 409);
  return cursorPromptBarEmpty(after);
}

/** Wait up to `timeoutMs` for an editing key to change or empty the prompt bar (or leave idle). */
async function waitForClearStep(control: AgentTerminalControl, before: string, timeoutMs: number): Promise<string | undefined> {
  const beforeBar = cursorPromptBar(before);
  const deadline = Date.now() + timeoutMs;
  let current: string | undefined;
  for (;;) {
    await new Promise(resolve => setTimeout(resolve, CURSOR_SUBMIT_POLL_MS));
    current = await control.screen().catch(() => undefined);
    if (current !== undefined && (parseScreen(current).phase !== 'idle' || cursorPromptBarEmpty(current) || cursorPromptBar(current) !== beforeBar)) {
      return current;
    }
    if (Date.now() >= deadline) return current;
  }
}

/**
 * A freshly started CLI needs a few seconds before its prompt bar accepts input, and text
 * pasted into a dialog would answer the dialog instead. Busy is fine: the CLI queues prompts.
 * `booting` is the conversation's watch boot record, read at each check.
 */
export async function waitForPrompt(port: CursorPort, sessionId: string, terminalId: string, booting: () => Watch['booting'], timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let wake: (() => void) | undefined;
  const unsubscribe = port.terminals.observe(terminalId, () => wake?.());
  try { for (;;) {
    // Terminal processes can exit between polls. Do not leave a sender waiting for the full
    // startup timeout after the pane has already reported that its CLI process is gone.
    const info = await port.terminals.get(terminalId);
    if (info.state === 'exited') throw new AppError('TERMINAL_NOT_RUNNING', 'The CLI exited; reopen the conversation', 409);
    const screen = await port.terminals.screen(terminalId);
    const interaction = await port.dialogs.current(sessionId);
    if (interaction) throw new AppError('CLI_INTERACTION_REQUIRED', 'Finish the current selection in the interaction card before sending; the message was not sent', 409, { interaction });
    const parsed = screen === undefined ? undefined : parseScreen(screen);
    // The subagent view is left by whoever writes, under the interaction lease.
    if (parsed && (parsed.phase === 'idle' || parsed.phase === 'busy' || parsed.subview)) return;
    assertNotWaitingForLogin(booting(), info, screen);
    if (Date.now() > deadline) throw new AppError('CLI_NEEDS_ATTENTION', 'The CLI is not ready, or the screen is not a recognized web interaction; check the conversation status or the terminal. The message was not sent', 409);
    await new Promise<void>((done) => {
      const timer = setTimeout(finish, 300);
      function finish() { clearTimeout(timer); wake = undefined; done(); }
      wake = finish;
    });
  } } finally { unsubscribe?.(); }
}

/** Refuses a send while this terminal's CLI waits for sign-in, by the watch's boot record or the screen itself. */
export function assertNotWaitingForLogin(boot: Watch['booting'], terminal: { id: string; epoch: number }, screen: string | undefined): void {
  if ((boot?.terminalId === terminal.id && boot.epoch === terminal.epoch && boot.login)
    || (screen !== undefined && cursorLoginPrompt(screen))) {
    throw new AppError('CLI_INTERACTION_REQUIRED', 'Complete Cursor CLI sign-in in its terminal. The message is still queued.', 409);
  }
}
