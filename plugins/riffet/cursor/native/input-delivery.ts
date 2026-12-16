import { TERMINAL_BUDGET } from '@contracts';
import {
  AppError, isAfterWriteReceipt, stageAndSubmitComposer, waitFor,
  type SurfaceReading, type SurfaceWatchOptions, type TerminalSurfaceFrame, type TerminalWriteReceipt,
} from '@riffet/plugin-api/kit';
import type { AgentTerminalControl } from '@riffet/plugin-api/experimental/agent';
import { splitCursorPasteChunks } from '../cli-adapter.js';
import type { CursorPort } from '../host-port.js';
import {
  captureCursorPane, createCursorSurfaceWake, cursorComposerEmpty, cursorIdleComposer,
  inspectCursorSurface, type CursorControlSample, type CursorSurface,
} from './screen.js';
import type { Watch } from './watch.js';

/**
 * How long the prompt bar is polled for a written prompt. Right after a cold `--resume`, cursor-agent
 * can block its event loop for ~1–1.5 s. Wait for the paste to paint before pressing Enter.
 */
const CURSOR_SUBMIT_VISIBLE_MS = 3_000;
/** Poll spacing while waiting for the written prompt to appear in the bar. */
const CURSOR_SUBMIT_POLL_MS = 60;
/** cursor-agent treats Enter within 35 ms of >= 3 rapid stdin events (`ft.current >= 3`) as a pasted newline. */
const CURSOR_CHUNK_SUBMIT_SETTLE_MS = 50;

const MISSING_READING: SurfaceReading = {
  zones: {},
  keyboard: 'unknown',
  foreground: 'unknown',
  background: 'unknown',
  draft: 'unknown',
  reason: 'missing_composer',
  escalationReady: false,
};

type ReadControlSample = (observe?: boolean) => Promise<CursorControlSample | undefined>;
type SurfaceWake = (notify: () => void) => () => void;

export const CURSOR_INTERACTION_WATCH_OPTIONS: SurfaceWatchOptions = {
  mode: 'sync_or_quiet',
  quietMs: 25,
  deltaOnly: true,
  watchRowsFromBottom: 18,
};

export interface WritePromptOptions {
  readonly wake?: SurfaceWake;
  readonly replaceInput?: boolean;
  readonly current: () => boolean;
  readonly commitFence: () => Promise<void> | void;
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

/** Hold the same terminal interaction through one Enter. The live tap and store confirm it outside the lease. */
export async function writePrompt(
  control: AgentTerminalControl,
  read: ReadControlSample,
  text: string,
  options: WritePromptOptions,
): Promise<void> {
  const chunks = splitCursorPasteChunks(text);
  const command = text === '/clear' || text === '/summarize' ? text : undefined;
  let fenced = false;
  let first = true;
  const abort = () => !options.current();
  const result = await stageAndSubmitComposer<CursorSurface>({
    control,
    read: async () => {
      const sample = await read(!first);
      first = false;
      if (!sample) return { reading: MISSING_READING };
      const { frame, surface } = sample;
      return { frame, reading: surface.reading, state: surface };
    },
    text,
    codec: {
      chunk: () => chunks.map((text, index) => ({
        kind: 'text', text,
        // Wait for the same idle composer + footer state that `beforeEnter` requires so a transient
        // footer-less post-paste repaint does not exit staging early and fail `beforeEnter`.
        verify: (_frame, reading, _text, surface) => reading.draft === 'foreignDraft' && cursorIdleComposer(surface)
          && (!command || index < chunks.length - 1 || surface?.selectedCommand === command),
      })),
    },
    wake: options.wake,
    requireBracketedPaste: true,
    canStart: (_frame, _reading, surface) => !abort() && surface?.state.footer === true
      && cursorIdleComposer(surface) && cursorComposerEmpty(surface),
    commitFence: async () => {
      await options.commitFence();
      fenced = true;
    },
    abortCheck: abort,
    stageTimeoutMs: CURSOR_SUBMIT_VISIBLE_MS,
    stageIntervalMs: CURSOR_SUBMIT_POLL_MS,
    now: () => performance.now(),
    exclusive: {
      deadline: performance.now() + TERMINAL_BUDGET.muxInputLeaseMs,
      // One Ctrl+C clears the whole Cursor editor, then the exit hint stays up until the footer repaints.
      reset: { authorized: options.replaceInput === true, keys: ['C-c'], canReset: (_frame, _reading, surface) => cursorIdleComposer(surface) },
      beforeEnter: (_frame, _reading, surface) => !abort() && cursorIdleComposer(surface)
        && (!command || surface?.selectedCommand === command),
    },
    submit: {
      mode: 'single',
      abortOverlay: (_frame, _reading, surface) => Boolean(
        surface && (surface.controls.followUps || surface.login || surface.feedback || surface.state.subview),
      ),
      ...(chunks.length > 1 ? { postPasteCooldownMs: CURSOR_CHUNK_SUBMIT_SETTLE_MS } : {}),
    },
  });
  if (result.status === 'submitted') return;
  const diagnostic = () => JSON.stringify({
    status: result.status,
    reason: result.reason,
    enterCount: result.status === 'unconfirmed' ? result.enterCount : 0,
    fenced,
    keyboard: result.reading.keyboard,
    foreground: result.reading.foreground,
    draft: result.reading.draft,
    readingReason: result.reading.reason,
    footer: result.state?.state.footer,
    phase: result.state?.state.phase,
    exitArmed: result.state?.controls.exitArmed,
    followUpTray: result.state?.followUpTray.kind,
    outputRevision: result.frame?.outputRevision,
    surfaceEpoch: result.frame?.surfaceEpoch,
    quietMs: result.frame?.quietMs,
    syncActive: result.frame?.syncActive,
  });
  if (result.status === 'blocked') {
    if (result.reason === 'foreign_draft' && options.replaceInput !== true && cursorIdleComposer(result.state) && !abort()) {
      throw new AppError('NATIVE_INPUT_NOT_TAKEN', 'Cursor is holding unsubmitted terminal input', 409);
    }
    if (result.reason === 'reset_unconfirmed') {
      throw new AppError('NATIVE_INPUT_NOT_TAKEN', 'Cursor did not confirm that the composer was cleared. Check the terminal before sending again.', 409);
    }
    if (!fenced) {
      if (result.frame?.modes?.bracketedPaste === false) {
        throw new AppError('CLI_BUSY', 'Cursor has not enabled bracketed paste', 409);
      }
      if (result.reading.keyboard === 'main_composer' && result.state?.followUpTray.kind === 'unknown') {
        throw new AppError('CLI_BUSY', 'Cursor could not confirm that the follow-up tray was empty', 409);
      }
      throw new AppError('CLI_BUSY', 'The Cursor input box is not ready', 409);
    }
    console.warn(`[riffet] Cursor delivery blocked after fence: ${diagnostic()}`);
    // Exclusive mode only returns a post-fence block on a proven zero-byte refusal.
    throw new AppError('NATIVE_INPUT_NOT_TAKEN', 'Cursor refused the paste before writing it', 409);
  }
  console.warn(`[riffet] Cursor delivery partial: ${diagnostic()}`);
  throw new AppError('NATIVE_INPUT_PARTIAL', 'Cursor could not verify the staged input; check the terminal draft', 409);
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

// perf-rules: allow one entry per in-flight delivery, removed in withReadyPrompt's finally
const promptWaiters = new Map<string, Set<AbortController>>();

/** Stop cancels startup and revokes pre-Enter authorization even after the startup observer is gone. */
export function requestCursorInterrupt(sessionId: string): void {
  for (const pending of promptWaiters.get(sessionId) ?? []) pending.abort();
}

/**
 * A freshly started CLI needs a few seconds before its prompt bar accepts input, and text
 * pasted into a dialog would answer the dialog instead. Keep Stop registered while the task
 * rechecks the target, stages the draft and submits it in a single interaction.
 */
export async function withReadyPrompt(
  port: CursorPort, sessionId: string, terminalId: string, getWatch: () => Watch | undefined,
  task: (control: AgentTerminalControl, signal: AbortSignal) => Promise<void>,
): Promise<void> {
  const pending = new AbortController();
  const { signal } = pending;
  let waiters = promptWaiters.get(sessionId);
  if (!waiters) promptWaiters.set(sessionId, waiters = new Set());
  waiters.add(pending);
  let failure: unknown;
  const wake: SurfaceWake = notify => {
    const unobserve = port.terminals.observe(terminalId, notify);
    let unwatch: (() => void) | undefined;
    try {
      unwatch = createCursorSurfaceWake(port.terminals, terminalId, CURSOR_INTERACTION_WATCH_OPTIONS)?.(notify);
    } catch (error) {
      unobserve?.();
      throw error;
    }
    return () => {
      unwatch?.();
      unobserve?.();
    };
  };
  try {
    const ready = await waitFor(async () => {
      try {
        // Terminal processes can exit between polls. Do not leave a sender waiting for the full
        // startup timeout after the pane has already reported that its CLI process is gone.
        const info = await port.terminals.get(terminalId);
        if (info.state === 'exited') {
          throw new AppError('TERMINAL_NOT_RUNNING', 'The CLI exited; reopen the conversation', 409);
        }
        const frame = await captureCursorPane(port.terminals, info);
        const surface = frame && inspectCursorSurface(frame, getWatch()?.surface);
        const interaction = frame?.paneInMode ? undefined : await port.dialogs.current(sessionId);
        if (interaction) {
          throw new AppError('CLI_INTERACTION_REQUIRED', 'Finish the current selection in the interaction card before sending; the message was not sent', 409, { interaction });
        }
        const parsed = surface?.state;
        // The subagent view is left by whoever writes, under the interaction lease.
        if (parsed && (parsed.phase === 'idle' || parsed.phase === 'busy' || parsed.subview)) return true;
        assertNotWaitingForLogin(getWatch()?.booting, info, surface);
        return false;
      } catch (error) {
        failure = error;
        return true;
      }
    }, { timeoutMs: 30_000, intervalMs: 300, wake, signal });
    if (failure) throw failure;
    if (signal.aborted) throw new AppError('CLI_BUSY', 'A stop request interrupted waiting for the Cursor terminal', 409);
    if (!ready) {
      throw new AppError('CLI_NEEDS_ATTENTION', 'The CLI is not ready, or the screen is not a recognized web interaction; check the conversation status or the terminal. The message was not sent', 409);
    }
    await port.terminals.interact(terminalId, control => {
      if (signal.aborted) throw new AppError('CLI_BUSY', 'A stop request interrupted waiting for the Cursor terminal', 409);
      return task(control, signal);
    });
  } finally {
    waiters.delete(pending);
    if (!waiters.size) promptWaiters.delete(sessionId);
  }
}

/** Refuses a send while this terminal's CLI waits for sign-in, by the watch's boot record or the screen itself. */
export function assertNotWaitingForLogin(boot: Watch['booting'], terminal: { id: string; epoch: number }, surface: CursorSurface | undefined): void {
  if ((boot?.terminalId === terminal.id && boot.epoch === terminal.epoch && boot.login)
    || surface?.login) {
    throw new AppError('CLI_INTERACTION_REQUIRED', 'Complete Cursor CLI sign-in in its terminal. The message is still queued.', 409);
  }
}
