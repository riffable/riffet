import { AppError } from '../../errors.js';
import type { CellGrid, SurfaceComposer, TerminalSurfaceFrame } from '@riffet/plugin-api/kit';
import type { NativeStopRequest, TerminalInfo } from '../../../../../packages/contracts/src/index.js';
import { CLAUDE_CODE_PASTE_PLACEHOLDER_PATTERN, claudeAgentRows, claudeBackgroundScreen, claudeDialogClosable, claudeTasksEntryShown, claudeViewsSubagent } from '../../adapters/cli/claude-code.js';
import type { TerminalInteractionControl } from '../../terminal/service.js';
import { waitFor } from '../shared/wait-for.js';
import type { NativeBackendHost } from '../types.js';
import { pause } from './launch.js';
import type { ClaudeSurfaceReader } from './surface.js';
import { parseClaudeScreenQuestion } from './screen-dialog.js';

const MAX_WIPE_ROUNDS = 12;
const INTERACTION_RETRY_MS = 4_000;

/**
 * A paste can take time to appear in the composer. Further checks run outside this initial lease.
 */
const SUBMIT_VISIBLE_TIMEOUT_MS = 2_000;
/** Poll spacing while waiting for the paste to appear. */
const SUBMIT_POLL_MS = 60;
/** How many tasks one stop works through the CLI's "Background" list. */
const MAX_BACKGROUND_STOPS = 12;
/** Footer key presses allowed beyond one per agent row: the background tasks entry, entering and leaving the list. */
const MAX_FOOTER_STEPS = 4;
/** How long the TUI is given to redraw after one footer key. */
export const FOOTER_KEY_MS = 350;

export interface PendingSend {
  commandId: string;
  runId: string;
  /** What was typed into the CLI, which its prompt hook echoes back. */
  text: string;
  /** What its transcript shows for it: a skill-led rewrite is stored as the user's own text. */
  echo: string;
  /** The user sent a slash command, which the CLI answers in its own pane rather than as a turn. */
  command: boolean;
  promptId?: string;
  promptSeen: boolean;
  /** The write fence is committed: any prompt the CLI submits from here on may be this one. */
  fenced: boolean;
  /** When Enter was last about to be pressed for it: from here the CLI may start the prompt at any moment. */
  submittedAt?: number;
  /** A stop was asked for while the outcome of this send was unknown; if it starts a turn, that turn is stopped. */
  stopRequested?: boolean;
  /** The CLI queued it (a `queue-operation` enqueue): it holds the text, and a prompt row follows when it takes it. */
  queued?: boolean;
  interruptRequested?: boolean;
  received?: boolean;
}

const PASTE_CHIP = new RegExp(`^${CLAUDE_CODE_PASTE_PLACEHOLDER_PATTERN.source}$`);
const IMAGE_CHIP = /\[Image #\d+\]/g;
const ATTACHMENT_LINE = /^\s*\/[^\s/]+\/\S+\s*$/;

function wrappedDraftMatches(grid: CellGrid, composer: SurfaceComposer, shown: string, expected: string): boolean {
  const lines = shown.split('\n');
  if (lines.length < 2) return false;
  const { input, continuationLeft = input.left } = composer;
  let offset = 0;
  for (const [index, line] of lines.entries()) {
    if (!expected.startsWith(line, offset)) return false;
    offset += line.length;
    if (index === lines.length - 1) break;
    if (expected[offset] === '\n') {
      offset++;
      continue;
    }
    const y = input.top + index;
    const left = index === 0 ? input.left : continuationLeft;
    let end = input.right;
    while (end > left) {
      const cell = grid.cell(end - 1, y);
      if (cell?.continuation || cell?.char.trim()) break;
      end--;
    }
    // A word can wrap before the edge only when a space separates it and it cannot fit in the room left.
    if (expected[offset] === ' ') {
      let wordEnd = continuationLeft;
      while (wordEnd < input.right) {
        const cell = grid.cell(wordEnd, y + 1);
        if (!cell?.continuation && !cell?.char.trim()) break;
        wordEnd++;
      }
      if (wordEnd === continuationLeft || wordEnd - continuationLeft + 1 <= input.right - end) return false;
      offset++;
    } else if (end !== input.right) return false;
  }
  return offset === expected.length;
}

function imageDraftMatches(shown: string, text: string): boolean {
  const lines = text.split('\n');
  if (!lines.some(line => ATTACHMENT_LINE.test(line))) return false;
  // Ink can reflow the whitespace around an image chip. Keep the rest of the draft exact.
  const rendered = lines.map(line => ATTACHMENT_LINE.test(line) ? '\0' : line).join('\n');
  const collapseChipSpacing = (value: string) => value.replace(/[ \t\n]*\0[ \t\n]*/g, '\0');
  return collapseChipSpacing(shown.replace(IMAGE_CHIP, '\0')) === collapseChipSpacing(rendered);
}

export interface ScreenAnswer { text: string; choice: number }

export function checkSendInterrupt(pending: PendingSend): void {
  if (!pending.interruptRequested) return;
  throw new AppError('NATIVE_SEND_UNCONFIRMED', 'Claude delivery confirmation was interrupted by a stop request', 409);
}

export class ComposerDriver {
  constructor(private readonly deps: {
    terminal: NativeBackendHost['terminal'];
    surfaceReader: ClaudeSurfaceReader;
    sessionId(): string;
    assertExpectedStop(stop: NativeStopRequest, terminalId: string, allowEnded?: boolean): Promise<void>;
  }) {}

  /**
   * Point the composer back at the main agent and give it the keyboard.
   *
   * Only the footer list's own navigation is used: Down walks from the composer
   * over the background tasks entry into the list, whose first row is `main`; Enter there leaves the
   * agent view; Up hands the keyboard back to the composer, since the footer would otherwise take the
   * Enter that submits the paste. Esc in an agent view stops that agent while it runs, and Ctrl-C also
   * interrupts the main turn, so neither is pressed. A screen that does not end up there is refused
   * before anything is written.
   */
  async focusMainComposer(control: TerminalInteractionControl, terminal: TerminalInfo, frame: TerminalSurfaceFrame): Promise<TerminalSurfaceFrame> {
    const refuse = () => new AppError('CLI_BUSY', 'Claude Code is showing a background agent and could not be switched back to the main agent', 409);
    let screen = frame.grid.plainText();
    let keyboard = this.deps.surfaceReader.resolve(frame, terminal).reading.keyboard;
    const press = async (key: string) => {
      if (keyboard !== 'subagent_composer' && keyboard !== 'footer') throw refuse();
      await control.keys([key]);
      await pause(FOOTER_KEY_MS);
      const next = await this.deps.surfaceReader.capture(terminal, { fresh: true }, control);
      if (!next) throw refuse();
      frame = next;
      screen = frame.grid.plainText();
      keyboard = this.deps.surfaceReader.resolve(frame, terminal).reading.keyboard;
    };
    const limit = claudeAgentRows(screen).length + MAX_FOOTER_STEPS;
    if (claudeViewsSubagent(screen)) {
      for (let step = 0; !claudeAgentRows(screen).some(row => row.name === 'main' && row.selected); step += 1) {
        if (step >= limit) throw refuse();
        await press(claudeAgentRows(screen).some(row => row.selected) ? 'Up' : 'Down');
      }
      if (keyboard !== 'footer') throw refuse();
      await press('Enter');
      if (claudeViewsSubagent(screen)) throw refuse();
    }
    for (let step = 0; keyboard === 'footer'; step += 1) {
      if (step >= limit) throw refuse();
      await press('Up');
    }
    if (keyboard !== 'main_composer') throw refuse();
    return frame;
  }

  /**
   * Press Enter once the composer actually shows the write.
   *
   * `TerminalService.paste(text, true)` presses Enter 80 ms after the write, which is too early for
   * anything but a single line: Claude collapses a multi-line paste into `[Pasted text #N +M lines]`
   * *asynchronously* — measured at ~0.2–0.4 s on 2.1.252 — and the box is still empty when that
   * Enter arrives, so it lands nowhere and the message simply stays in the composer. Every message
   * with an attachment goes through that shape, because the rendered prompt carries the file paths on
   * lines of their own; the text-only messages that did arrive were all single-line.
   *
   * So the paste is written without submitting, the screen is polled until the box holds it, and the
   * Enter is pressed here after the lease confirms the paste and the composer keyboard owner.
   */
  async submitPaste(control: TerminalInteractionControl, terminal: TerminalInfo, pending: PendingSend, before: string | undefined,
    canSubmit: (frame: TerminalSurfaceFrame) => boolean): Promise<boolean> {
    return (await waitFor(async () => await this.submitVisiblePaste(control, terminal, pending, before, canSubmit) || undefined,
      { timeoutMs: SUBMIT_VISIBLE_TIMEOUT_MS, intervalMs: SUBMIT_POLL_MS })) === true;
  }

  /** Each Enter requires a fresh, changed main composer containing the complete prompt. */
  async submitVisiblePaste(control: TerminalInteractionControl, terminal: TerminalInfo, pending: PendingSend, before: string | undefined,
    canSubmit: (frame: TerminalSurfaceFrame) => boolean): Promise<boolean> {
    checkSendInterrupt(pending);
    if (pending.submittedAt !== undefined || pending.received || pending.promptSeen) return false;
    const frame = await this.deps.surfaceReader.capture(terminal, { fresh: true }, control);
    if (!frame || !this.matchesPaste(frame, terminal, pending.text, before) || !canSubmit(frame)) return false;
    checkSendInterrupt(pending);
    if (pending.submittedAt !== undefined || pending.received || pending.promptSeen) return false;
    pending.submittedAt = Date.now();
    await control.keys(['Enter']);
    return true;
  }

  matchesPaste(frame: TerminalSurfaceFrame, terminal: Pick<TerminalInfo, 'id' | 'epoch'>, text: string, before?: string): boolean {
    const { reading } = this.deps.surfaceReader.resolve(frame, terminal, false, text);
    const shown = reading.draftText;
    const composer = reading.zones.composer;
    if (!composer || !shown || shown === before || reading.keyboard !== 'main_composer') return false;
    if (reading.draft === 'ownedDraft') return true;
    if (reading.draft !== 'foreignDraft') return false;
    const expected = text.replace(/\r\n/g, '\n');
    if (PASTE_CHIP.test(shown)) {
      const breaks = expected.split('\n').length - 1;
      const chipLines = / \+(\d+) lines?/.exec(shown);
      return chipLines ? breaks > 0 && Number(chipLines[1]) === breaks : breaks === 0 && expected.length > 800;
    }
    return wrappedDraftMatches(frame.grid, composer, shown, expected) || imageDraftMatches(shown, expected);
  }

  /**
   * Works the "Background" list: opens each task's details and stops it, until the list is empty. A key is pressed
   * only on a screen read as the box, the list or a task's page (`claudeBackgroundScreen`); anything else is left alone.
   */
  async stopBackgroundTasks(terminalId: string, expectedStop?: NativeStopRequest): Promise<void> {
    await this.interact(terminalId, async control => {
      const keys = async (value: string[]) => {
        if (expectedStop) await this.deps.assertExpectedStop(expectedStop, terminalId);
        await control.keys(value);
      };
      const refuse = (message: string) => new AppError('NATIVE_INTERRUPT_UNCONFIRMED', message, 409);
      const terminal = await this.deps.terminal.get(terminalId);
      const read = async () => {
        const frame = await this.deps.surfaceReader.capture(terminal, { fresh: true }, control);
        if (!frame) throw refuse('Claude Code terminal could not be read while stopping background tasks');
        const { reading } = this.deps.surfaceReader.resolve(frame, terminal);
        if (reading.keyboard === 'terminal_blocker' || reading.reason === 'alt_screen' || reading.reason === 'stale_frame' || reading.reason === 'geometry_unknown') {
          throw refuse('Claude Code does not own its terminal keyboard. Check the terminal.');
        }
        return { reading, screen: frame.grid.plainText() };
      };
      let current = await read();
      if ((current.reading.keyboard !== 'main_composer' && current.reading.keyboard !== 'footer')
        || current.reading.draft !== 'empty' && current.reading.draft !== 'placeholder'
        || claudeViewsSubagent(current.screen) || !claudeTasksEntryShown(current.screen)) {
        throw refuse('Claude Code must show its main input box and background tasks entry before stopping background tasks');
      }
      if (current.reading.keyboard === 'main_composer') {
        await keys(['Down']);
        await pause(FOOTER_KEY_MS);
        current = await read();
      }
      if (current.reading.keyboard !== 'footer' || !claudeTasksEntryShown(current.screen)
        || claudeAgentRows(current.screen).some(row => row.selected)) {
        throw refuse('Claude Code did not give the background tasks entry its keyboard');
      }
      await keys(['Enter']);
      await pause(700);
      const backgroundView = (capture: Awaited<ReturnType<typeof read>>) =>
        capture.reading.keyboard === 'dialog' ? claudeBackgroundScreen(capture.screen) : undefined;
      current = await read();
      let view = backgroundView(current);
      if (!view) throw refuse('Claude Code did not open its background task list');
      for (let round = 0, unread = 0; round < MAX_BACKGROUND_STOPS * 3 && view?.kind !== 'empty'; round += 1) {
        if (view?.kind === 'list') {
          const count = view.active;
          await keys(['x']);
          await pause(1000);
          const after = backgroundView(await read());
          if (after?.kind === 'list' && after.active === count) {
            await keys(['Enter']);
            await pause(600);
          }
        } else if (view?.kind === 'task') {
          await keys(['x']);
          await pause(900);
        } else {
          if (current.reading.keyboard === 'main_composer') return;
          if ((unread += 1) >= 3) {
            if (current.reading.keyboard === 'dialog' && claudeDialogClosable(current.screen)) await keys(['Escape']);
            throw refuse('Claude Code showed a screen other than its background task list');
          }
          await pause(300);
        }
        current = await read();
        view = backgroundView(current);
        if (view) unread = 0;
      }
      if (view?.closable) { await keys(['Escape']); await pause(300); }
    });
  }

  /** A terminal transaction that waits out another operation's turn at the terminal, as a stop must not give up on one. */
  async interact<T>(terminalId: string, task: (control: TerminalInteractionControl) => Promise<T>): Promise<T> {
    const deadline = Date.now() + INTERACTION_RETRY_MS;
    for (;;) {
      try { return await this.deps.terminal.withInteraction(terminalId, task); }
      catch (error) {
        const retryable = error instanceof AppError && ['TERMINAL_INTERACTION_BUSY', 'TERMINAL_INTERACTION_STALE', 'TERMINAL_CONTROL_STALE', 'TERMINAL_DETACHED'].includes(error.code);
        if (!retryable || Date.now() >= deadline) throw error;
        await pause(80);
      }
    }
  }

  /**
   * Clear a verified earlier message. Ctrl+U and Ctrl+K erase the text on either side of the
   * cursor. Backspace joins the preceding line. Every key rechecks that the main composer owns it.
   */
  async wipeComposer(control: TerminalInteractionControl, terminal: TerminalInfo, text: string,
    beforeWrite?: () => Promise<void>): Promise<TerminalSurfaceFrame | undefined> {
    const read = () => this.deps.surfaceReader.capture(terminal, { fresh: true }, control);
    let frame = await read();
    for (let round = 0; round < MAX_WIPE_ROUNDS && frame; round += 1) {
      const initial = this.deps.surfaceReader.resolve(frame, terminal, false, text).reading;
      if (initial.draft !== 'ownedDraft' || initial.keyboard !== 'main_composer') return frame;
      for (const [key, wait] of [['C-u', 50], ['C-k', 50], ['BSpace', 80]] as const) {
        if (!frame || this.deps.surfaceReader.resolve(frame, terminal).reading.keyboard !== 'main_composer') return frame;
        await beforeWrite?.();
        await control.keys([key]);
        await pause(wait);
        frame = await read();
      }
    }
    return frame;
  }

  /**
   * Drives the cursor of Claude Code's own question dialog and presses Enter. Every step is read back
   * from the screen: Enter is only sent once the cursor (and any typed text) is where the answer says,
   * so a dialog that moved on or a key that was lost never submits a different answer. Returns why
   * nothing was submitted, or nothing once Enter went out.
   */
  async answerScreenQuestion(control: { screen(): Promise<string | undefined>; keys(keys: string[]): Promise<void>; paste(text: string, submit: boolean): Promise<void> }, { text, choice }: ScreenAnswer, stillCurrent: (frame: string) => boolean): Promise<string | undefined> {
    const read = async () => {
      const frame = await control.screen() ?? '';
      return stillCurrent(frame) ? parseClaudeScreenQuestion(frame) : undefined;
    };
    const question = await read();
    if (!question) return 'Claude Code’s question is no longer on screen. Nothing was submitted; sync the state.';
    const target = text ? question.options.length : choice;
    const move = async (from: number): Promise<number | undefined> => {
      if (from === target) return from;
      await control.keys(Array.from({ length: Math.abs(target - from) }, () => target > from ? 'Down' : 'Up'));
      for (let attempt = 0; attempt < 20; attempt++) {
        await new Promise(resolvePause => setTimeout(resolvePause, 60));
        const next = await read();
        if (next?.focus === target) return target;
      }
      return undefined;
    };
    if (await move(question.focus) === undefined) return 'Claude Code’s question cursor did not move as expected. Nothing was submitted; open the terminal or try again.';
    if (text) {
      if (question.typed !== text) await control.paste(text, false);
      let typed = false;
      for (let attempt = 0; attempt < 20 && !typed; attempt++) {
        await new Promise(resolvePause => setTimeout(resolvePause, 60));
        const shown = (await read())?.typed;
        typed = shown !== undefined && text.startsWith(shown);
      }
      if (!typed) return 'Claude Code did not show the typed answer. Nothing was submitted; open the terminal or try again.';
    }
    if ((await read())?.focus !== target) return 'The Claude Code question changed before submission. Open the terminal to continue.';
    await control.keys(['Enter']);
    return undefined;
  }
}
