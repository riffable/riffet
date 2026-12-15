import { AppError } from '../../errors.js';
import {
  isAfterWriteReceipt, matchScrolledTailOffset, navigateSurface, readSurfaceNode, wipeOwnedComposer,
  type CellGrid, type DraftCodec, type SurfaceComposer, type SurfaceNavigationOptions, type SurfaceNavigationResult,
  type TerminalSurfaceFrame, type TerminalWriteReceipt,
} from '@riffet/plugin-api/kit';
import type { NativeStopRequest, TerminalInfo } from '../../../../../packages/contracts/src/index.js';
import {
  CLAUDE_CODE_PASTE_PLACEHOLDER_PATTERN, CLAUDE_SURFACE_PROFILE, claudeComposerClipped, claudeComposerHiddenRows, claudeStringFrame,
} from '../../adapters/cli/claude-code.js';
import type { TerminalInteractionControl } from '../../terminal/service.js';
import { waitFor } from '../shared/wait-for.js';
import type { NativeBackendHost } from '../types.js';
import { pause } from './launch.js';
import type { ClaudeSurfaceReader } from './surface.js';
import { CLAUDE_FORM_NAVIGATION_GRAPH, CLAUDE_FREE_TEXT_LABEL, CLAUDE_NAVIGATION_GRAPH, readClaudeQuestion, type ClaudeNavigationNode } from './surface-navigation.js';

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
/** Narrow bottom-window watch for composer/footer/dialog interactions (steady-state watch stays full-screen). */
const COMPOSER_WATCH_OPTIONS = {
  mode: 'sync_or_quiet', quietMs: 25, maxIntervalMs: 60, deltaOnly: true, watchRowsFromBottom: 18,
} as const;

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

const claudePasteText = (text: string) => text.replace(/\r\n/g, '\n').replace(/\n+$/, '').replace(/\t/g, '    ');

/** Normalize a sent prompt to what Claude renders inside the composer (tabs expanded, trailing newlines stripped, leading `!` consumed by bash mode). */
export function claudeExpectedDraft(text: string, frame?: TerminalSurfaceFrame, composer?: SurfaceComposer): string {
  const normalized = claudePasteText(text);
  if (!normalized.startsWith('!') || !frame) return normalized;
  const box = composer ?? CLAUDE_SURFACE_PROFILE.locateComposer(frame.grid);
  if (!box) return normalized;
  const topLine = frame.grid.rowText(box.input.top) ?? '';
  const scrolled = claudeComposerClipped(box) || claudeComposerHiddenRows(frame.grid.rowText(box.top) ?? '') > 0;
  const bashMode = /^\s*!/.test(topLine) || (scrolled && !/^\s*[❯>]/.test(topLine));
  return bashMode ? normalized.slice(1) : normalized;
}

export type PasteBlock = 'composer_missing' | 'composer_keyboard' | 'draft_empty'
  | 'draft_unreadable' | 'paste_chip_mismatch' | 'wrapped_draft_mismatch' | 'image_draft_mismatch';

function inputEndColumn(grid: CellGrid, composer: SurfaceComposer, y: number): number {
  const left = y === composer.input.top ? composer.input.left : (composer.continuationLeft ?? composer.input.left);
  let end = composer.input.right;
  while (end > left) {
    const cell = grid.cell(end - 1, y);
    if (cell?.continuation || cell?.char.trim()) break;
    end--;
  }
  return end;
}

function wrappedDraftPrefix(grid: CellGrid, composer: SurfaceComposer, shown: string, expected: string): string | undefined {
  const lines = shown.split('\n');
  const { input, continuationLeft = input.left } = composer;
  let offset = 0;
  for (const [index, line] of lines.entries()) {
    if (!expected.startsWith(line, offset)) return undefined;
    offset += line.length;
    if (index === lines.length - 1) break;
    let afterSpaces = offset;
    while (expected[afterSpaces] === ' ') afterSpaces++;
    if (expected[afterSpaces] === '\n') {
      offset = afterSpaces + 1;
      continue;
    }
    const y = input.top + index;
    const row = grid.row(y);
    const nextLine = lines[index + 1]!;
    if (row?.softWrapped === true && input.right === grid.cols && line.length > 0 && nextLine.length > 0) {
      if (expected[offset] === ' ' && !expected.startsWith(nextLine, offset) && expected.startsWith(nextLine, offset + 1)) {
        offset++;
      }
      continue;
    }
    const left = index === 0 ? input.left : continuationLeft;
    const end = inputEndColumn(grid, composer, y);
    // Ink leaves two columns beside editable text on 2.1.332. Retain the full-width
    // layout when the row actually extends into that margin.
    const wrapRight = end <= input.right - 2 ? input.right - 2 : input.right;
    const room = wrapRight - end;
    // A word can wrap before the edge only when a space separates it and it cannot fit in the room left.
    if (expected[offset] === ' ') {
      let wordEnd = continuationLeft;
      while (wordEnd < input.right) {
        const cell = grid.cell(wordEnd, y + 1);
        if (!cell?.continuation && !cell?.char.trim()) break;
        wordEnd++;
      }
      if (wordEnd === continuationLeft || wordEnd - continuationLeft + 1 <= room) return undefined;
      offset++;
    } else {
      const next = grid.cell(continuationLeft, y + 1);
      // A wide character moves to the next row when only one column remains.
      if (end === left || !next?.char.trim() || next.width <= room) return undefined;
    }
  }
  return expected.slice(0, offset);
}

function imageDraftMatches(shown: string, text: string): boolean {
  const lines = text.split('\n');
  if (!lines.some(line => ATTACHMENT_LINE.test(line))) return false;
  // Ink can reflow the whitespace around an image chip. Keep the rest of the draft exact.
  const rendered = lines.map(line => ATTACHMENT_LINE.test(line) ? '\0' : line).join('\n');
  const collapseChipSpacing = (value: string) => value.replace(/[ \t\n]*\0[ \t\n]*/g, '\0');
  return collapseChipSpacing(shown.replace(IMAGE_CHIP, '\0')) === collapseChipSpacing(rendered);
}

function claudeScrolledOrClipped(frame: TerminalSurfaceFrame, composer: SurfaceComposer): { clipped: boolean; hidden: number } {
  return {
    clipped: claudeComposerClipped(composer),
    hidden: claudeComposerHiddenRows(frame.grid.rowText(composer.top) ?? ''),
  };
}

function matchClaudePasteChip(shown: string, expected: string): boolean {
  if (!PASTE_CHIP.test(shown)) return false;
  const breaks = expected.split('\n').length - 1;
  const chipLines = / \+(\d+) lines?/.exec(shown);
  return chipLines ? breaks > 0 && Number(chipLines[1]) === breaks : breaks === 0 && expected.length > 800;
}

function matchClaudeScrolledDraft(frame: TerminalSurfaceFrame, composer: SurfaceComposer, shown: string, expected: string, hidden: number): boolean {
  const lines = shown.split('\n');
  // Match the visible suffix backward from the end of `expected` at the end caret,
  // with enough preceding text to account for the hidden rows.
  const endY = composer.input.bottom - 1;
  const endX = inputEndColumn(frame.grid, composer, endY);
  const endCursor = frame.cursorVisible
    ? frame.cursorY === endY && frame.cursorX >= endX
    : Boolean(frame.grid.cell(endX, endY)?.style.inverse);
  if (!endCursor || lines.join('').trim().length < 16) return false;
  const offset = matchScrolledTailOffset(lines, expected);
  if (offset === undefined || offset < Math.max(1, hidden)) return false;
  const remaining = expected.slice(offset);
  return wrappedDraftPrefix(frame.grid, composer, shown, remaining) === remaining;
}

/** Claude composer draft codec: bash `!` normalization, paste chips, Ink 2-col wrap matching, image chips, and scrolled tails. */
export const CLAUDE_DRAFT_CODEC: DraftCodec = {
  normalize: claudePasteText,
  matchChip: (shown, expectedText, frame, reading) =>
    matchClaudePasteChip(shown, claudeExpectedDraft(expectedText, frame, reading.zones.composer)),
  matchCustom: (frame, reading, expectedText) => {
    const composer = reading.zones.composer;
    const shown = reading.draftText;
    if (!composer || !shown) return false;
    const expected = claudeExpectedDraft(expectedText, frame, composer);
    const { clipped, hidden } = claudeScrolledOrClipped(frame, composer);
    if (hidden || clipped) return matchClaudeScrolledDraft(frame, composer, shown, expected, hidden);
    if (wrappedDraftPrefix(frame.grid, composer, shown, expected) === expected) return true;
    return shown.search(IMAGE_CHIP) !== -1 && imageDraftMatches(shown, expected);
  },
  isOwnedPrefix: (draftText, attemptedText, frame, reading) => {
    const composer = reading.zones.composer;
    if (!composer || reading.keyboard !== 'main_composer') return false;
    const { clipped, hidden } = claudeScrolledOrClipped(frame, composer);
    if (hidden || clipped) return false;
    const expected = claudeExpectedDraft(attemptedText, frame, composer);
    if (reading.draft === 'ownedDraft') return true;
    if (reading.draft === 'foreignDraft' && draftText && !PASTE_CHIP.test(draftText) && draftText.search(IMAGE_CHIP) === -1) {
      return wrappedDraftPrefix(frame.grid, composer, draftText, expected) !== undefined;
    }
    return false;
  },
};

async function writeControlKeys(
  control: Pick<TerminalInteractionControl, 'keys' | 'writeKeys'>,
  keys: string[],
  frame?: TerminalSurfaceFrame,
): Promise<TerminalWriteReceipt | undefined> {
  const opts = frame?.surfaceEpoch !== undefined ? { expectSurfaceEpoch: frame.surfaceEpoch } : undefined;
  if (control.writeKeys) return opts ? control.writeKeys(keys, opts) : control.writeKeys(keys);
  await (opts ? control.keys(keys, opts) : control.keys(keys));
  return undefined;
}

async function writeControlPaste(
  control: Pick<TerminalInteractionControl, 'paste' | 'writePaste'>,
  text: string,
  frame?: TerminalSurfaceFrame,
): Promise<TerminalWriteReceipt | undefined> {
  const opts = frame?.modes?.bracketedPaste === true || frame?.surfaceEpoch !== undefined
    ? {
        ...(frame.modes?.bracketedPaste === true ? { requireBracketedPaste: true } : {}),
        ...(frame.surfaceEpoch !== undefined ? { expectSurfaceEpoch: frame.surfaceEpoch } : {}),
      }
    : undefined;
  if (control.writePaste) return opts ? control.writePaste(text, false, opts) : control.writePaste(text, false);
  await (opts ? control.paste(text, false, opts) : control.paste(text, false));
  return undefined;
}

export interface ScreenAnswer { text: string; choice: number }

type ClaudeWalkOptions = Omit<SurfaceNavigationOptions<ClaudeNavigationNode>, 'graph' | 'capture' | 'press' | 'version'>;
type ClaudeWalkResult = SurfaceNavigationResult<ClaudeNavigationNode>;

interface QuestionControl {
  screen(): Promise<string | undefined>;
  surfaceFrame?(): Promise<TerminalSurfaceFrame | undefined>;
  keys(keys: string[], options?: { expectSurfaceEpoch?: number }): Promise<void>;
  paste(text: string, submit: boolean, options?: { requireBracketedPaste?: boolean; expectSurfaceEpoch?: number }): Promise<void>;
  writeKeys?(keys: string[], options?: { expectSurfaceEpoch?: number }): Promise<TerminalWriteReceipt | undefined>;
  writePaste?(text: string, submit: boolean, options?: { requireBracketedPaste?: boolean; expectSurfaceEpoch?: number }): Promise<TerminalWriteReceipt | undefined>;
}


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
    /** The version of this bound CLI process, supplied by the runtime. */
    cliVersion?(terminalId?: string): Promise<string | undefined>;
    /** Recheck the stop target before sending the key for the focused task. */
    fenceBackgroundStop?(terminal: TerminalInfo, label: string, expectedStop?: NativeStopRequest): Promise<void>;
  }) {}

  private surfaceWatch(terminalId: string | undefined): ((listener: (frame: TerminalSurfaceFrame) => void) => () => void) | undefined {
    if (!terminalId || !this.deps.terminal.watchSurface) return undefined;
    if (this.deps.terminal.supportsSurfaceWatch && !this.deps.terminal.supportsSurfaceWatch(terminalId)) return undefined;
    return listener => this.deps.surfaceReader.watch(terminalId, frame => listener(frame), COMPOSER_WATCH_OPTIONS);
  }

  private async walk(terminal: TerminalInfo, control: TerminalInteractionControl, options: ClaudeWalkOptions): Promise<ClaudeWalkResult> {
    return navigateSurface({
      watch: this.surfaceWatch(terminal.id),
      ...options,
      graph: CLAUDE_NAVIGATION_GRAPH,
      version: await this.deps.cliVersion?.(terminal.id),
      capture: () => this.deps.surfaceReader.capture(terminal, { fresh: true }, control),
      press: (key, keyOpts) => (keyOpts ? control.keys([key], keyOpts) : control.keys([key])),
      ...(control.writeKeys ? { writeKeys: control.writeKeys } : {}),
      ...(control.writePaste ? { writePaste: control.writePaste } : {}),
    });
  }

  /** Paste text into the composer with bracketed-paste & surface-epoch guards, returning the host write receipt. */
  writePaste(control: TerminalInteractionControl, text: string, frame?: TerminalSurfaceFrame): Promise<TerminalWriteReceipt | undefined> {
    return writeControlPaste(control, text, frame);
  }

  /** Give the main composer the keyboard before a send. */
  async focusMainComposer(control: TerminalInteractionControl, terminal: TerminalInfo, frame: TerminalSurfaceFrame): Promise<TerminalSurfaceFrame> {
    const result = await this.walk(terminal, control, {
      target: { node: 'main' },
      validate: (_state, current) => {
        if (current.terminalId !== frame.terminalId || current.paneId !== frame.paneId || current.epoch !== frame.epoch
          || current.streamId !== frame.streamId || current.frameId <= frame.frameId) throw new Error('Terminal binding changed');
      },
    });
    if (result.status === 'reached') return result.frame;
    throw new AppError('CLI_BUSY', 'Claude Code is showing a background agent and could not be switched back to the main agent. Check the terminal.', 409);
  }

  /**
   * Unwind an idle local TUI overlay stack (e.g. `/usage`, 2-level `/mcp`, `/help`, `Background`) back
   * to `main_composer` using bounded physical `Escape` steps. Driven solely by physical redraw evidence
   * and caller-supplied safety gates — never by menu-text regexes.
   */
  async unwindToMainComposer<S extends { kind: string }>(
    control: TerminalInteractionControl,
    terminal: TerminalInfo,
    initialFrame: TerminalSurfaceFrame,
    inspect: (frame: TerminalSurfaceFrame | undefined, terminal: TerminalInfo) => S,
    canContinue: (surface: S) => boolean,
  ): Promise<{ reached: true; frame: TerminalSurfaceFrame; steps: number } | { reached: false; frame?: TerminalSurfaceFrame; reason: 'no_effect' | 'hard_gate' | 'max_steps' | 'binding_changed' }> {
    const MAX_UNWIND_STEPS = 3;
    const UNWIND_STEP_TIMEOUT_MS = 650;
    const UNWIND_POLL_MS = 50;
    let current = initialFrame;
    for (let step = 1; step <= MAX_UNWIND_STEPS; step += 1) {
      const beforeText = current.grid.plainText();
      const receipt = control.writeKeys
        ? await control.writeKeys(['Escape'], { ...(current.surfaceEpoch !== undefined ? { expectSurfaceEpoch: current.surfaceEpoch } : {}) })
        : (await control.keys(['Escape']), undefined);
      const wake = this.deps.surfaceReader.createWake(terminal.id, COMPOSER_WATCH_OPTIONS);
      let latestFrame: TerminalSurfaceFrame | undefined;
      const next = await waitFor<TerminalSurfaceFrame | undefined>(async () => {
        const candidate = await this.deps.surfaceReader.capture(terminal, { fresh: true }, control).catch(() => undefined);
        if (!candidate) return undefined;
        if (candidate.terminalId !== initialFrame.terminalId || candidate.paneId !== initialFrame.paneId
          || candidate.epoch !== initialFrame.epoch || candidate.streamId !== initialFrame.streamId) {
          latestFrame = candidate;
          return candidate;
        }
        if (receipt && !isAfterWriteReceipt(candidate, receipt)) return undefined;
        if (candidate.syncActive === true) return undefined;
        latestFrame = candidate;
        if (candidate.grid.plainText() !== beforeText || inspect(candidate, terminal).kind === 'composer') return candidate;
        return undefined;
      }, { timeoutMs: UNWIND_STEP_TIMEOUT_MS, intervalMs: UNWIND_POLL_MS, wake, maxStallAllowanceMs: 0 });
      const settled = next ?? latestFrame ?? await this.deps.surfaceReader.capture(terminal, { fresh: true }, control).catch(() => undefined);
      if (!settled) return { reached: false, reason: 'no_effect' };
      if (settled.terminalId !== initialFrame.terminalId || settled.paneId !== initialFrame.paneId
        || settled.epoch !== initialFrame.epoch || settled.streamId !== initialFrame.streamId) {
        return { reached: false, frame: settled, reason: 'binding_changed' };
      }
      const nextSurface = inspect(settled, terminal);
      if (nextSurface.kind === 'composer') return { reached: true, frame: settled, steps: step };
      if (!canContinue(nextSurface)) return { reached: false, frame: settled, reason: 'hard_gate' };
      if (settled.grid.plainText() === beforeText) return { reached: false, frame: settled, reason: 'no_effect' };
      current = settled;
    }
    return { reached: false, frame: current, reason: 'max_steps' };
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
  async submitPaste(control: TerminalInteractionControl, terminal: TerminalInfo, pending: PendingSend,
    canSubmit: (frame: TerminalSurfaceFrame | undefined) => boolean, pasteReceipt?: TerminalWriteReceipt): Promise<boolean> {
    const wake = this.deps.surfaceReader.createWake(terminal.id, COMPOSER_WATCH_OPTIONS);
    return (await waitFor(async () => await this.submitVisiblePaste(control, terminal, pending, canSubmit, pasteReceipt)
      || pending.received || pending.promptSeen || undefined,
      { timeoutMs: SUBMIT_VISIBLE_TIMEOUT_MS, intervalMs: SUBMIT_POLL_MS, wake, maxStallAllowanceMs: 0 })) === true;
  }

  /** Each Enter requires a fresh, changed main composer containing the complete prompt. */
  async submitVisiblePaste(control: TerminalInteractionControl, terminal: TerminalInfo, pending: PendingSend,
    canSubmit: (frame: TerminalSurfaceFrame | undefined) => boolean, pasteReceipt?: TerminalWriteReceipt): Promise<boolean> {
    checkSendInterrupt(pending);
    if (pending.submittedAt !== undefined || pending.received || pending.promptSeen) return false;
    const frame = await this.deps.surfaceReader.capture(terminal, { fresh: true }, control);
    if (frame && (!isAfterWriteReceipt(frame, pasteReceipt) || frame.syncActive === true)) return false;
    if (!canSubmit(frame)) return false;
    if (!frame) return false;
    checkSendInterrupt(pending);
    if (pending.submittedAt !== undefined || pending.received || pending.promptSeen) return false;
    pending.submittedAt = Date.now();
    try {
      await writeControlKeys(control, ['Enter'], frame);
    } catch (error) {
      if ((error as { code?: unknown } | undefined)?.code === 'SURFACE_EPOCH_MISMATCH') {
        pending.submittedAt = undefined;
        return false;
      }
      throw error;
    }
    return true;
  }

  /** The first reason the frame cannot prove that this paste holds the complete prompt. */
  pasteBlock(frame: TerminalSurfaceFrame, terminal: Pick<TerminalInfo, 'id' | 'epoch'>, text: string): PasteBlock | undefined {
    const { reading } = this.deps.surfaceReader.resolve(frame, terminal, false, text);
    const shown = reading.draftText;
    const composer = reading.zones.composer;
    if (!composer) return 'composer_missing';
    if (reading.keyboard !== 'main_composer') return 'composer_keyboard';
    if (reading.draft === 'unknown') return 'draft_unreadable';
    if (reading.draft === 'empty' || reading.draft === 'placeholder') return 'draft_empty';
    const { clipped, hidden } = claudeScrolledOrClipped(frame, composer);
    if (!hidden && !clipped && reading.draft === 'ownedDraft') return;
    if (!shown) return 'draft_empty';
    if (reading.draft !== 'foreignDraft') return 'draft_unreadable';
    const expected = claudeExpectedDraft(text, frame, composer);
    if (PASTE_CHIP.test(shown)) return matchClaudePasteChip(shown, expected) ? undefined : 'paste_chip_mismatch';
    if (hidden || clipped) return matchClaudeScrolledDraft(frame, composer, shown, expected, hidden) ? undefined : 'wrapped_draft_mismatch';
    if (wrappedDraftPrefix(frame.grid, composer, shown, expected) === expected) return;
    if (shown.search(IMAGE_CHIP) === -1) return 'wrapped_draft_mismatch';
    return imageDraftMatches(shown, expected) ? undefined : 'image_draft_mismatch';
  }

  ownsDraft(frame: TerminalSurfaceFrame, terminal: Pick<TerminalInfo, 'id' | 'epoch'>, text: string): boolean {
    const expected = claudeExpectedDraft(text, frame);
    return this.draftPrefix(frame, terminal, text, expected) === expected;
  }

  private draftPrefix(frame: TerminalSurfaceFrame, terminal: Pick<TerminalInfo, 'id' | 'epoch'>, rawText: string, expected = rawText): string | undefined {
    const { reading } = this.deps.surfaceReader.resolve(frame, terminal, false, rawText);
    const { draft, draftText, keyboard, zones: { composer } } = reading;
    if (keyboard !== 'main_composer') return undefined;
    if (composer && (claudeComposerClipped(composer) || claudeComposerHiddenRows(frame.grid.rowText(composer.top) ?? ''))) return undefined;
    if (draft === 'ownedDraft') return expected;
    if (draft === 'foreignDraft' && draftText && composer && !PASTE_CHIP.test(draftText) && draftText.search(IMAGE_CHIP) === -1) {
      return wrappedDraftPrefix(frame.grid, composer, draftText, expected);
    }
    return undefined;
  }

  /** Stop each uniquely focused running task and leave the empty Background panel. */
  async stopBackgroundTasks(terminalId: string, expectedStop?: NativeStopRequest): Promise<void> {
    const refuse = (message: string) => new AppError('NATIVE_INTERRUPT_UNCONFIRMED', message, 409);
    const fence = this.deps.fenceBackgroundStop;
    if (!fence) throw refuse('Claude Code background tasks have to be stopped in its terminal');
    await this.interact(terminalId, async control => {
      const terminal = await this.deps.terminal.get(terminalId);
      const initial = await this.deps.surfaceReader.capture(terminal, { fresh: true }, control);
      const start = initial && readSurfaceNode(CLAUDE_NAVIGATION_GRAPH, initial);
      if (!initial || !start || (start.node !== 'main' && start.node !== 'tasks-entry')) {
        throw refuse('Claude Code must show its main input box and background tasks entry before stopping background tasks');
      }
      const validate = async () => { if (expectedStop) await this.deps.assertExpectedStop(expectedStop, terminalId); };
      const checked = async (options: ClaudeWalkOptions) => {
        const result = await this.walk(terminal, control, { ...options, validate });
        if (result.status === 'reached') return result.state;
        if (result.status === 'stopped' && result.reason === 'validation_failed' && result.error instanceof AppError
          && !result.error.code.startsWith('TERMINAL_')) throw result.error;
        throw refuse(result.status === 'unconfirmed' ? 'Claude Code did not confirm that the background task stopped. Check the terminal.'
          : 'Claude Code background tasks have to be stopped in its terminal');
      };
      let view = await checked({ target: { node: 'background-list' }, rollback: true });
      for (let stopped = 0; view.node === 'background-list' && stopped < MAX_BACKGROUND_STOPS; stopped++) {
        const label = view.focus;
        if (!label) throw refuse('Claude Code did not show a focused running background task. Check the terminal.');
        view = await checked({ target: { node: 'background-list', focus: label }, commit: 'stop-focused-task',
          beforeCommit: async () => { await fence(terminal, label, expectedStop); } });
        // On 2.1.332 the list can show a new marker after a stop while its stop key still acts on the old row.
        if (view.node === 'background-list' && stopped + 1 < MAX_BACKGROUND_STOPS) {
          await checked({ target: { node: 'main' } });
          view = await checked({ target: { node: 'background-list' } });
        }
      }
      if (view.node !== 'background-empty') throw refuse('Claude Code did not confirm that all background tasks stopped. Check the terminal.');
      await checked({ target: { node: 'main' } });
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
    const bash = text.startsWith('!');
    let latest: TerminalSurfaceFrame | undefined;
    let owned: string | undefined;
    let verifiedInitial = false;
    const read = async () => {
      const frame = await this.deps.surfaceReader.capture(terminal, { fresh: true }, control);
      latest = frame;
      if (!frame) return { frame: undefined, reading: undefined };
      const raw = verifiedInitial && owned !== undefined ? (bash ? `!${owned}` : owned) : text;
      return this.deps.surfaceReader.resolve(frame, terminal, false, raw);
    };
    await wipeOwnedComposer({
      control: {
        keys: async keys => {
          if (beforeWrite) await beforeWrite();
          await writeControlKeys(control, keys, latest);
        },
      },
      read,
      isEmpty: sample => Boolean(sample.frame && sample.reading?.keyboard === 'main_composer'
        && (sample.reading.draft === 'empty' || sample.reading.draft === 'placeholder')),
      mayErase: sample => {
        if (!sample.frame) return false;
        if (!verifiedInitial) {
          const expected = claudeExpectedDraft(text, sample.frame);
          if (!expected || this.draftPrefix(sample.frame, terminal, text, expected) !== expected) return false;
          owned = expected;
          verifiedInitial = true;
          return true;
        }
        // Claude clears a wrapped draft one screen line at a time. Continue only while the fresh
        // frame shows an exact, possibly reflowed prefix of what this same lease just edited.
        if (!owned) return false;
        const remaining = this.draftPrefix(sample.frame, terminal, bash ? `!${owned}` : owned, owned);
        if (!remaining) return false;
        owned = remaining;
        return true;
      },
      draftText: sample => sample.reading?.draftText,
      wake: this.deps.surfaceReader.createWake(terminal.id, COMPOSER_WATCH_OPTIONS),
      keys: ['C-u', 'C-k', 'BSpace'],
      keyPauseMs: 50,
      afterKeyWaitMs: 60,
      forbidCtrlC: true,
      maxRounds: MAX_WIPE_ROUNDS,
    });
    return latest;
  }

  /** Move a form's focus to its Continue row via closed-loop frame navigation before confirming. */
  async focusConfirmRow(
    control: TerminalInteractionControl,
    terminal: TerminalInfo,
    stillCurrent: (frame: string) => boolean,
    maxSteps = 12,
  ): Promise<TerminalSurfaceFrame> {
    const capture = async () => {
      const frame = await this.deps.surfaceReader.capture(terminal, { fresh: true }, control);
      if (!frame) return undefined;
      const { reading } = this.deps.surfaceReader.resolve(frame, terminal);
      if (frame.paneInMode || frame.paneDead || frame.truncated || frame.grid.truncated
        || reading.reason === 'alt_screen' || reading.reason === 'stale_frame' || reading.reason === 'geometry_unknown') return undefined;
      return frame;
    };
    const result = await navigateSurface({
      graph: CLAUDE_FORM_NAVIGATION_GRAPH,
      version: await this.deps.cliVersion?.(terminal.id),
      target: { node: 'confirm-focused' },
      capture,
      press: (key, keyOpts) => (keyOpts ? control.keys([key], keyOpts) : control.keys([key])),
      ...(control.writeKeys ? { writeKeys: control.writeKeys } : {}),
      ...(control.writePaste ? { writePaste: control.writePaste } : {}),
      watch: this.surfaceWatch(terminal.id),
      maxSteps,
      validate: (_state, frame) => {
        if (!stillCurrent(frame.grid.plainText())) {
          throw new AppError('NATIVE_INTERACTION_STALE', 'The Claude Code form changed while moving to Continue.', 409);
        }
      },
    });
    if (result.status === 'reached') return result.frame;
    if (result.status === 'stopped' && result.reason === 'validation_failed' && result.error instanceof AppError) throw result.error;
    throw new AppError('NATIVE_INTERACTION_STALE', 'Claude Code’s Continue row could not be focused.', 409);
  }

  /** Move to the answer label, recheck the dialog and send Enter once. */
  async answerScreenQuestion(control: QuestionControl, { text, choice }: ScreenAnswer, stillCurrent: (frame: string) => boolean): Promise<string | undefined> {
    const stale = 'Claude Code’s question is no longer on screen. Nothing was submitted; sync the state.';
    const needTerminal = 'Claude Code’s answer could not be sent from this view. Open the terminal to answer.';
    let frameId = 0;
    const capture = async () => {
      if (control.surfaceFrame) return control.surfaceFrame();
      const raw = await control.screen();
      return raw === undefined ? undefined : claudeStringFrame(raw, { frameId: ++frameId });
    };
    const initial = await capture();
    if (!initial || !stillCurrent(initial.grid.plainText())) return stale;
    const question = readClaudeQuestion(initial);
    if (!question) return stale;
    const label = text ? CLAUDE_FREE_TEXT_LABEL : question.question.options[choice]?.label;
    if (label === undefined) return needTerminal;
    const terminalId = initial.terminalId || undefined;
    const watch = this.surfaceWatch(terminalId);
    const wake = terminalId
      ? this.deps.surfaceReader.createWake(terminalId, { ...COMPOSER_WATCH_OPTIONS, maxIntervalMs: 40 })
      : undefined;
    const verifyQuestion = (frame: TerminalSurfaceFrame) => {
      const current = readClaudeQuestion(frame);
      return current && current.identity === question.identity && stillCurrent(frame.grid.plainText()) ? current : undefined;
    };
    const result = await navigateSurface({
      graph: CLAUDE_NAVIGATION_GRAPH,
      version: await this.deps.cliVersion?.(terminalId),
      target: { node: 'question', focus: label },
      commit: 'submit-answer',
      capture,
      press: (key, keyOpts) => (keyOpts ? control.keys([key], keyOpts) : control.keys([key])),
      ...(control.writeKeys ? { writeKeys: control.writeKeys } : {}),
      ...(control.writePaste ? { writePaste: control.writePaste } : {}),
      watch,
      validate: (_state, frame) => {
        if (!verifyQuestion(frame)) throw new Error(stale);
      },
      beforeCommit: async (_state, frame) => {
        // respondScreenDialog already persisted the request receipt before entering this method.
        if (!text) return;
        const current = verifyQuestion(frame);
        if (!current || current.focus !== label) throw new Error(stale);
        if (current.question.typed !== text) {
          if (current.question.typed !== undefined) throw new Error(needTerminal);
          const pasteReceipt = await writeControlPaste(control, text, frame);
          const shown = await waitFor(async () => {
            const next = await capture();
            if (!next || !isAfterWriteReceipt(next, pasteReceipt) || next.syncActive === true) return false;
            const value = verifyQuestion(next);
            return value?.focus === label && value.question.typed === text;
          }, { timeoutMs: 1800, intervalMs: 40, wake, maxStallAllowanceMs: 0 });
          if (!shown) throw new Error('Claude Code did not show the typed answer. Open the terminal to answer.');
        }
      },
      verifyCommit: (_state, frame) => {
        const current = verifyQuestion(frame);
        if (!current || text && current.question.typed !== text) throw new Error(stale);
        return true;
      },
    });
    if (result.status === 'reached') return undefined;
    if (result.status === 'unconfirmed') return 'Claude Code did not confirm the answer. Sync the state or open the terminal.';
    if (result.status === 'stopped' && result.reason === 'validation_failed' && result.error instanceof Error) return result.error.message;
    return needTerminal;
  }
}
