import type { NativeStatus } from '@contracts';
import {
  AppError, findBackgroundBands, promptInputLeft, readSurface, rowBand, rowStartsDim, sliceGrid,
  surfaceFrameFromString, SurfaceSession,
  type CellGrid, type DraftCodec, type GridSlice, type PasteStep, type SurfaceAnchor, type SurfaceBinding,
  type SurfaceComposer, type SurfaceReading, type SurfaceTracker, type SurfaceWatchOptions, type SurfaceZone,
  type TerminalSurfaceFrame, type TuiSurfaceProfile,
} from '@riffet/plugin-api/kit';
import type { AgentTerminalControl, AgentTerminals } from '@riffet/plugin-api/experimental/agent';
import {
  cursorComposerHoldsChunks, cursorComposerHoldsPrompt, cursorPasteText, splitCursorPasteChunks,
} from '../cli-adapter.js';
import { readCursorFollowUpTray, summarizeCursorFollowUps, type CursorFollowUpTray, type FollowUps } from './follow-ups.js';

export type { FollowUps } from './follow-ups.js';

export interface ScreenState extends Omit<NativeStatus, 'phase'> {
  phase: 'busy' | 'idle' | 'attention';
  /** Whether the status/workspace footer is on screen; it is absent while the CLI is still booting. */
  footer: boolean;
  /**
   * The pane shows a subagent's own transcript (opened from the TUI) instead of the conversation.
   * Its footer hides the prompt bar and the busy hint, so the phase is only `working` or unknown.
   */
  subview?: { working: boolean };
  /** The error the CLI printed under the footer when a turn failed on Cursor's side; see [cliError]. */
  error?: string;
}

/**
 * The subagent view's last line, wrapped or not:
 *
 *     ⠠⠛ Working
 *     Subagent · <first words of its prompt>  ·  esc to go back
 *
 * and, once the subagent is done:
 *
 *     This subagent's live transcript is no longer available.
 *     esc to go back
 */
const SUBVIEW_TITLE = /^\s*Subagent\s+·/;
const SUBVIEW_BACK = /(?:·|^)\s*esc to go back\s*$/i;
const SUBVIEW_GONE = /^\s*This subagent's live transcript is no longer available\b/;
const SUBVIEW_WORKING = /^\s*[\u2800-\u28ff]+\s+Working\b/;

function parseSubview(tail: readonly string[]): ScreenState['subview'] {
  if (!SUBVIEW_BACK.test(tail.at(-1) ?? '')) return undefined;
  if (SUBVIEW_GONE.test(tail.at(-2) ?? '')) return { working: false };
  // A long prompt in a narrow pane wraps the title over several lines.
  const title = tail.findLastIndex(line => SUBVIEW_TITLE.test(line));
  if (title < 0) return undefined;
  return { working: tail.slice(Math.max(0, title - 3), title).some(line => SUBVIEW_WORKING.test(line)) };
}

/**
 * A turn that fails on Cursor's side (a gateway timeout, a dropped stream) ends with the prompt bar
 * back and the reason printed under the workspace line, wrapped over a few lines:
 *
 *     /path/to/project · main
 *     Error: Something went wrong. Please try again.
 *     [deadline_exceeded] bidi_append_deadline_exceeded: append seqno=0 (33932 bytes) exceeded 60518ms
 *     deadline
 *
 * Without it the turn just looks finished, with the answer missing.
 *
 * Some errors (a model outside the plan) are followed by the dialog options the CLI leaks as
 * `hideIcon: true` / `hideKeybindings: true`; the reason ends before them.
 */
const CLI_ERROR = /^\s*Error:\s/;
const CLI_ERROR_LINES = 4;
const CLI_OPTION_LINE = /^\s*[a-z]+[A-Z]\w*:\s/;

function cliError(below: readonly string[]): string | undefined {
  const start = below.findIndex(line => CLI_ERROR.test(line));
  if (start < 0) return undefined;
  const lines = below.slice(start, start + CLI_ERROR_LINES);
  const end = lines.findIndex(line => CLI_OPTION_LINE.test(line));
  const text = (end < 0 ? lines : lines.slice(0, end)).map(line => line.trim()).filter(Boolean).join(' ').replace(/^Error:\s*/, '');
  return text.length > 300 ? `${text.slice(0, 299)}…` : text;
}

const WORKSPACE_LINE = /^\s{1,4}(?:~(?=$|\s|\/)|\/(?![/*])\S)/;
const WORKSPACE_BRANCH = /\s·\s+\S/;
const PROMPT_BAR = /^\s*→(\s|$)/;

/**
 * The spinner the CLI keeps right above the prompt bar while a turn is on, a tip line at most
 * between them:
 *
 *      ⠘⠆ Working
 *      ⠰⠳ Running  66 tokens
 *     → Add a follow-up                      ctrl+c to stop
 *
 * `ctrl+c to stop` alone does not say a turn is on: it is the prompt bar's placeholder, so it is
 * gone whenever the bar holds a draft, and it only appears once the request is in flight, a second
 * or more after the spinner. That earlier moment is a turn too: the CLI takes no prompt in it.
 */
const SPINNER_LINE = /^\s*[\u2800-\u28ff]{1,3}\s+\S/;
const BUSY_STATUS = /^\s*(?:Working|Running|Thinking)\b.*\s+ctrl\+c\s+to\s+stop\s*$/i;

/**
 * For about two seconds after a Ctrl+C the CLI prints this in place of the model and workspace
 * lines, while the prompt bar and the busy hint above it stay as they were:
 *
 *     → Add a follow-up                      ctrl+c to stop
 *     Press Ctrl+C again to exit
 *
 * Another Ctrl+C while it shows quits the CLI.
 */
const EXIT_HINT = /^\s*Press Ctrl\+C again to exit\s*$/i;
const BOX_EDGE = /^\s*[┌╭└╰][─━]+[┐╮┘╯]\s*$/;
const MAX_COMPOSER_TAIL_ROWS = 16;
const FULLSCREEN_OVERLAY_ROWS = 14;

/**
 * The splash a cursor-agent without credentials stops at, under its name and version:
 *
 *     Press any key to log in...
 */
const LOGIN_PROMPT = /^\s*Press any key to log in/im;

/** What a key would do to the CLI right now, read from the bottom of the screen like [parseScreen]. */
export interface TurnControls {
  /**
   * `ctrl+c to stop` is on the prompt bar: the CLI is processing and a Ctrl+C cancels the turn.
   * Before that hint (the moment after a submit) a Ctrl+C cancels nothing and only arms the exit.
   */
  stoppable: boolean;
  /** The CLI waits for a second Ctrl+C to quit; one now would close it. */
  exitArmed: boolean;
  followUps?: FollowUps;
}

/**
 * Skipping a shell approval (the option "Skip & tell the agent what to do instead", or Esc on the
 * approval) swaps the dialog for a one-line feedback box in the prompt bar's place, with no footer:
 *
 *     → Tell the agent what to do instead (Enter to send, empty to skip, Esc to       ctrl+c to stop
 *       cancel)
 *
 * Enter on it sends the feedback (empty skips), Esc cancels back out.
 */
const FEEDBACK_PROMPT = /^\s*→\s*Tell the agent what to do instead\b/;

const EMPTY_PROMPT = /^(?:Add a follow-up(?:\s+—\s+\/plan to review and build)?|Plan, search, build anything)$/;
const BELOW_COMPOSER = /^\s*(?:ctrl\+r to review changed files|\d+ tasks?(?: · Enter to view jobs)?|(?:Plan|Ask) \(shift\+tab to cycle\))\s*$/i;
const STOP_HINT = /\s{2,}ctrl\+c\s+to\s+stop\s*$/i;
const APPROVAL_CHOICE = /^\s*→\s+(?:Proceed \(y\)|Reject & propose changes\b|Add .+ to allowlist\?|Run Everything \(shift\+tab\))/;
const OVERLAY = /^\s*(?:│\s*)?(?:Question \d+ of \d+\b|Run this command(?: outside the sandbox)?\?|Write to this file\?|Do you want to run\b|Allow (?:this |command\b)|Type to filter\s+•\s+Enter to select|Tasks \(\d+ tasks?\))|[↑↓]\/[^\s]*[↑↓] options? · Esc to skip\b/i;

/**
 * A draft that starts with `/` swaps the footer for the CLI's command menu, the match the next
 * Enter runs marked with an arrow:
 *
 *     → /summarize
 *
 *      → /summarize                Summarize the conversation to reduce context
 *        /sdk                      Guide users building apps, scripts, CI pipelines, …
 *
 * The prompt bar is still the composer; without the footer the menu is what ends it.
 */
const SELECTED_COMMAND_ROW = /^ +→ +\/([\w:.-]+)(?: +.*)?$/;
const UNSELECTED_COMMAND_ROW = /^ {4,}\/[\w:.-]+(?:\s.*)?$/;
const WRAPPED_COMMAND_DESC = /^ {12,}\S/;
const COMMAND_DRAFT = /^ *→ +(\/[\w:.-]+)(?: +.*)?$/;

interface PaneRow {
  readonly y: number;
  readonly text: string;
}

interface FooterSpan {
  /** First row of the status block (`workspace - 1` on wide panes; earlier when wrapped on narrow panes). */
  readonly statusStart: number;
  /** Index of the workspace path line in the inspected row list. */
  readonly workspace: number;
}

interface CommandMenuSpan {
  readonly menuTop: number;
  readonly selected: number;
}

interface VisualComposerBox {
  readonly bandTop: number;
  readonly bandBottom: number;
  readonly promptY: number;
  readonly inputBottom: number;
}

interface BelowComposerInfo {
  readonly rows: readonly PaneRow[];
  readonly lines: readonly string[];
  readonly exitArmed: boolean;
  readonly selectedCommand: string | undefined;
  readonly footer: FooterSpan | undefined;
}

function tailRows(grid: CellGrid, end = grid.rows, count = 24): PaneRow[] {
  const tail: PaneRow[] = [];
  for (let y = end - 1; y >= 0 && tail.length < count; y--) {
    const text = grid.rowText(y)?.trimEnd();
    if (text?.trim()) tail.push({ y, text });
  }
  return tail.reverse();
}

function sliceBand(slice: GridSlice, top: number, bottom = slice.bottom): SurfaceZone {
  return { left: 0, right: slice.cols, top, bottom };
}

function hintOffset(text: string): number | undefined {
  const suffix = STOP_HINT.exec(text);
  if (suffix && EMPTY_PROMPT.test(text.slice(0, suffix.index).replace(PROMPT_BAR, '').trim())) return suffix.index;
}

function isDraftBlocker(text: string): boolean {
  return SPINNER_LINE.test(text) || BUSY_STATUS.test(text) || BOX_EDGE.test(text)
    || CLI_ERROR.test(text) || SUBVIEW_TITLE.test(text) || SUBVIEW_GONE.test(text);
}

/**
 * Walk upward from `afterComposer` to locate the live `→` prompt bar, skipping optional below-composer
 * hints (`ctrl+r`, `N tasks`) and stopping before unrelated transcript chrome (spinners, box edges, errors).
 */
function findComposerPrompt(tail: readonly PaneRow[], afterComposer: number): number {
  let end = afterComposer - 1;
  while (end >= 0 && BELOW_COMPOSER.test(tail[end]!.text)) end -= 1;
  const floor = Math.max(0, end - MAX_COMPOSER_TAIL_ROWS);
  for (let index = end; index >= floor; index -= 1) {
    const text = tail[index]!.text;
    if (PROMPT_BAR.test(text)) return index;
    if (isDraftBlocker(text)) return -1;
  }
  return -1;
}

/**
 * Expand a wrapped status row upward when a narrow pane (e.g. 45 cols) wraps the model/permission
 * status bar over 2–5 physically contiguous rows separated from the composer by a blank row or hint.
 * A complete single-line status row (left/right separated by 3+ spaces) never walks upward, so
 * multiline drafts with blank lines or attachment paths directly above it are never absorbed.
 */
function resolveStatusStart(
  grid: CellGrid,
  rows: readonly PaneRow[],
  workspace: number,
  topSeparated = false,
): number {
  const direct = workspace - 1;
  const directText = rows[direct]!.text.trim();
  if (/\S\s{3,}\S/.test(directText)) return direct;
  const indent = /^(\s*)/.exec(rows[workspace]!.text)?.[1] ?? '';
  const directDim = grid.styleAvailable && rowStartsDim(grid, rows[direct]!.y);
  let top = direct;
  while (top > 0 && workspace - top < 5) {
    const prev = rows[top - 1]!;
    const curr = rows[top]!;
    if (prev.y !== curr.y - 1) break;
    if (indent && !prev.text.startsWith(indent)) break;
    if (grid.styleAvailable && directDim && !rowStartsDim(grid, prev.y)) break;
    if (PROMPT_BAR.test(prev.text) || BELOW_COMPOSER.test(prev.text)
      || WORKSPACE_LINE.test(prev.text)
      || SPINNER_LINE.test(prev.text) || BUSY_STATUS.test(prev.text)
      || OVERLAY.test(prev.text) || FEEDBACK_PROMPT.test(prev.text)) break;
    top -= 1;
  }
  if (top === direct) return direct;
  if (top === 0 && topSeparated) return 0;
  const above = top > 0 ? rows[top - 1] : undefined;
  return above && (above.y < rows[top]!.y - 1 || BELOW_COMPOSER.test(above.text)) ? top : direct;
}

/** Only wrapped branch continuations or a trailing CLI `Error:` block may follow the workspace line. */
function validFooterTail(rows: readonly PaneRow[], workspace: number): boolean {
  const after = rows.slice(workspace + 1);
  if (!after.length) return true;
  if (after.some(row => PROMPT_BAR.test(row.text) || OVERLAY.test(row.text)
    || FEEDBACK_PROMPT.test(row.text) || LOGIN_PROMPT.test(row.text)
    || SELECTED_COMMAND_ROW.test(row.text))) return false;
  const errorIndex = after.findIndex(row => CLI_ERROR.test(row.text));
  if (errorIndex >= 0) {
    return errorIndex <= 2 && after.length - errorIndex <= CLI_ERROR_LINES + 4;
  }
  return after.length <= 2
    && after.every((row, i) => row.y === (i === 0 ? rows[workspace]!.y : after[i - 1]!.y) + 1);
}

function isMenuCompanion(line: string): boolean {
  return UNSELECTED_COMMAND_ROW.test(line) || WRAPPED_COMMAND_DESC.test(line);
}

/**
 * Find the highlighted command below its draft, supporting single-result menus, non-first highlights,
 * and narrow-pane wrapped descriptions. When `draftLine` is supplied, `lines` is strictly the slice
 * below the composer so transcript rows never participate.
 */
function commandMenu(lines: readonly string[], draftLine?: string): CommandMenuSpan | undefined {
  const floor = draftLine === undefined ? 1 : 0;
  const selected = lines.findLastIndex(line => SELECTED_COMMAND_ROW.test(line));
  if (selected < floor) return undefined;
  if (lines.slice(selected + 1).some(line => !isMenuCompanion(line))) return undefined;
  let menuTop = selected;
  while (menuTop > floor && isMenuCompanion(lines[menuTop - 1]!)) menuTop -= 1;
  if (draftLine !== undefined && menuTop !== 0) return undefined;
  const draft = COMMAND_DRAFT.exec(draftLine ?? lines[menuTop - 1]!);
  const item = SELECTED_COMMAND_ROW.exec(lines[selected]!);
  return draft && item && `/${item[1]}`.startsWith(draft[1]!) ? { menuTop, selected } : undefined;
}

/**
 * Locate the status+workspace footer.
 * - `slice`: rows strictly below `composer.bottom`; only optional `BELOW_COMPOSER` hints may precede the status block.
 * - `anchored`: rows strictly below an anchored `promptY`; continuation rows are validated by the caller.
 * - `tail`: bottom-anchored plain-text fallback when neither a visual box nor a settled anchor is available.
 */
function findFooter(
  grid: CellGrid,
  rows: readonly PaneRow[],
  mode: 'slice' | 'anchored' | 'tail',
  topSeparated = mode === 'slice',
): FooterSpan | undefined {
  const lines = rows.map(row => row.text);
  const accept = (ws: number, statusStart: number, requirePrompt: boolean): boolean => {
    if (statusStart < 0) return false;
    if (mode === 'slice') return rows.slice(0, statusStart).every(row => BELOW_COMPOSER.test(row.text));
    if (mode === 'anchored') return true;
    return findComposerPrompt(rows, statusStart) >= 0 || (!requirePrompt && WORKSPACE_BRANCH.test(lines[ws]!));
  };
  const prevInvalid = (line: string) => /^\s*→/.test(line) || (mode !== 'tail' && BELOW_COMPOSER.test(line));
  const error = lines.findLastIndex(line => CLI_ERROR.test(line));
  if (error >= 2 && !lines.slice(error + 1).some(line => PROMPT_BAR.test(line))
    && lines.length - error <= CLI_ERROR_LINES + 4) {
    for (let ws = error - 1; ws >= Math.max(1, error - 3); ws -= 1) {
      if (!WORKSPACE_LINE.test(lines[ws]!) || prevInvalid(lines[ws - 1]!)) continue;
      const statusStart = resolveStatusStart(grid, rows, ws, topSeparated);
      if (accept(ws, statusStart, true)) return { statusStart, workspace: ws };
    }
  }
  for (let index = lines.length - 2; index >= 0; index -= 1) {
    const ws = index + 1;
    if (!WORKSPACE_LINE.test(lines[ws]!) || prevInvalid(lines[index]!)) continue;
    if (!validFooterTail(rows, ws)) continue;
    const statusStart = resolveStatusStart(grid, rows, ws, topSeparated);
    if (accept(ws, statusStart, false)) return { statusStart, workspace: ws };
  }
  return undefined;
}

function parseBelowComposer(grid: CellGrid, below: GridSlice, promptText: string): BelowComposerInfo {
  const rows = below.nonEmptyRows();
  const lines = rows.map(row => row.text);
  const exitArmed = rows.length > 0
    && EXIT_HINT.test(lines.at(-1)!)
    && rows.slice(0, -1).every(row => BELOW_COMPOSER.test(row.text));
  const menu = !exitArmed ? commandMenu(lines, promptText) : undefined;
  const footer = !exitArmed && !menu ? findFooter(grid, rows, 'slice') : undefined;
  const selectedCommand = menu ? SELECTED_COMMAND_ROW.exec(lines[menu.selected]!)?.[1] : undefined;
  return { rows, lines, exitArmed, selectedCommand, footer };
}

function buildComposer(
  grid: CellGrid,
  bandTop: number,
  bandBottom: number,
  promptY: number,
  inputBottom: number,
): SurfaceComposer | undefined {
  const promptText = (grid.rowText(promptY) ?? '').trimEnd();
  const match = PROMPT_BAR.exec(promptText);
  if (!match) return undefined;
  const left = promptInputLeft(grid, promptY, match[0].indexOf('→'));
  if (left === undefined) return undefined;
  const right = inputBottom === promptY + 1 ? hintOffset(promptText) ?? grid.cols : grid.cols;
  if (left >= right) return undefined;
  const bounds = rowBand(grid, bandTop, bandBottom);
  if (!bounds) return undefined;
  return {
    ...bounds,
    input: { left, right, top: promptY, bottom: inputBottom },
    continuationLeft: 0,
    hint: { x: left, y: promptY },
    legacyFocus: true,
  };
}

function bandHasSoftwareCursor(grid: CellGrid, top: number, bottom: number): boolean {
  for (let y = top; y < bottom; y += 1) {
    if (grid.styledRuns(y).some(run => run.style.inverse)) return true;
  }
  return false;
}

/**
 * Layer 1 (Visual-First): locate Cursor's solid RGB background composer box directly from
 * `findBackgroundBands`, isolating transcript rows `[0, band.top)` from footer/menu/overlay parsing.
 */
function findVisualComposerBox(grid: CellGrid, anchor: SurfaceAnchor | undefined): VisualComposerBox | undefined {
  const bands = findBackgroundBands(grid);
  for (let index = bands.length - 1; index >= 0; index -= 1) {
    const band = bands[index]!;
    let firstNonEmptyY = -1;
    for (let y = band.top; y < band.bottom; y += 1) {
      if ((grid.rowText(y) ?? '').trim()) {
        firstNonEmptyY = y;
        break;
      }
    }
    if (firstNonEmptyY < 0) continue;
    const promptText = (grid.rowText(firstNonEmptyY) ?? '').trimEnd();
    if (!PROMPT_BAR.test(promptText)) continue;

    const lastY = band.bottom - 1;
    const hasBottomPadding = lastY > firstNonEmptyY
      && !(grid.rowText(lastY) ?? '').trim()
      && !grid.styledRuns(lastY).some(run => run.style.inverse);
    const inputBottom = hasBottomPadding ? lastY : band.bottom;

    // Guard against historical user bubbles that happened to start with `→ ` when no live composer sits below.
    const below = sliceGrid(grid, band.bottom, grid.rows);
    const belowRows = below.nonEmptyRows();
    const belowLines = belowRows.map(row => row.text);
    if (belowLines.some(line => LOGIN_PROMPT.test(line)) || parseSubview(belowLines)) continue;

    if (FEEDBACK_PROMPT.test(promptText) || APPROVAL_CHOICE.test(promptText)) {
      // A live feedback/approval box never sits above another prompt bar or arbitrary transcript prose.
      if (belowRows.some(row => PROMPT_BAR.test(row.text))) continue;
      if (belowRows.length > 0 && !belowRows.every(row => BELOW_COMPOSER.test(row.text))) {
        const info = parseBelowComposer(grid, below, promptText);
        if (!info.footer && !info.exitArmed && !belowRows.slice(0, 2).some(row => OVERLAY.test(row.text))) continue;
      }
      return { bandTop: band.top, bandBottom: band.bottom, promptY: firstNonEmptyY, inputBottom };
    }

    if (belowRows.length === 0 || belowRows.every(row => BELOW_COMPOSER.test(row.text))) {
      // Without a footer/menu/exit-hint below, require live-composer evidence inside the box so an
      // unstyled historical `→ ...` user message bubble cannot pose as an active composer.
      const promptBody = promptText.replace(PROMPT_BAR, '').replace(STOP_HINT, '').trim();
      const liveBox = bandHasSoftwareCursor(grid, firstNonEmptyY, inputBottom)
        || EMPTY_PROMPT.test(promptBody)
        || anchor?.composer.input.top === firstNonEmptyY;
      if (!liveBox) continue;
    } else {
      const info = parseBelowComposer(grid, below, promptText);
      const hasImmediateOverlay = belowRows.slice(0, 2).some(row => FEEDBACK_PROMPT.test(row.text) || OVERLAY.test(row.text));
      if (!info.exitArmed && info.selectedCommand === undefined && !info.footer && !hasImmediateOverlay) continue;
    }
    return { bandTop: band.top, bandBottom: band.bottom, promptY: firstNonEmptyY, inputBottom };
  }
  return undefined;
}

/**
 * Layer 2 (Temporal Continuity): on unstyled / bg-less frames, inherit the settled `SurfaceAnchor`
 * when its prompt row still holds `PROMPT_BAR` at the exact anchored `left` column (not swapped to
 * approval/feedback or under an overlay title) and the slice below contains a valid menu/footer/exit-hint
 * or transient blank redraw.
 */
function locateAnchoredComposer(grid: CellGrid, anchor: SurfaceAnchor | undefined): SurfaceComposer | undefined {
  if (!anchor) return undefined;
  const promptY = anchor.composer.input.top;
  if (promptY < 0 || promptY >= grid.rows) return undefined;
  const rowId = grid.row(promptY)?.rowId;
  const promptText = (grid.rowText(promptY) ?? '').trimEnd();
  if (typeof rowId === 'string' && rowId.length > 0
    && anchor.transcriptRows?.some(row => row.rowId === rowId && row.text === promptText)) {
    return undefined;
  }
  if (!PROMPT_BAR.test(promptText) || APPROVAL_CHOICE.test(promptText) || FEEDBACK_PROMPT.test(promptText)) return undefined;
  const match = PROMPT_BAR.exec(promptText)!;
  const left = promptInputLeft(grid, promptY, match[0].indexOf('→'));
  if (left === undefined || left !== anchor.composer.input.left) return undefined;

  const afterRows = sliceGrid(grid, promptY + 1, grid.rows).nonEmptyRows();
  if (afterRows.length === 0 || afterRows.every(row => BELOW_COMPOSER.test(row.text))) {
    // Reject footerless dialogs/pickers whose focused `→` option happened to land on the old promptY.
    const above = tailRows(grid, promptY, 6);
    if (above.some(row => OVERLAY.test(row.text) || LOGIN_PROMPT.test(row.text))) return undefined;
    return buildComposer(grid, promptY, promptY + 1, promptY, promptY + 1);
  }
  const afterLines = afterRows.map(row => row.text);
  const exitArmed = EXIT_HINT.test(afterLines.at(-1)!);
  const menu = !exitArmed ? commandMenu(afterLines, promptText) : undefined;
  const footer = !exitArmed && !menu
    ? findFooter(grid, afterRows, 'anchored', afterRows[0]!.y > promptY + 1)
    : undefined;
  const afterIdx = exitArmed ? afterRows.length - 1 : menu ? menu.menuTop : footer ? footer.statusStart : -1;
  if (afterIdx < 0) return undefined;

  const between = afterRows.slice(0, afterIdx);
  const reviewHint = between.findIndex(row => BELOW_COMPOSER.test(row.text));
  const draftContinuations = reviewHint < 0 ? between : between.slice(0, reviewHint);
  if (draftContinuations.some(row =>
    PROMPT_BAR.test(row.text) || isDraftBlocker(row.text)
    || OVERLAY.test(row.text) || FEEDBACK_PROMPT.test(row.text) || LOGIN_PROMPT.test(row.text)
  )) return undefined;
  if (reviewHint >= 0 && !between.slice(reviewHint).every(row => BELOW_COMPOSER.test(row.text))) return undefined;
  const inputBottom = draftContinuations.length > 0 ? draftContinuations.at(-1)!.y + 1 : promptY + 1;
  if (inputBottom - promptY > MAX_COMPOSER_TAIL_ROWS) return undefined;
  return buildComposer(grid, promptY, inputBottom, promptY, inputBottom);
}

/** Layer 3: Bottom-anchored plain-text fallback for single-frame unstyled or legacy captures. */
function locateFallbackComposer(grid: CellGrid): SurfaceComposer | undefined {
  const tail = tailRows(grid);
  const lines = tail.map(row => row.text);
  const exitArmed = EXIT_HINT.test(lines.at(-1) ?? '');
  const menu = !exitArmed ? commandMenu(lines) : undefined;
  const footer = !exitArmed && !menu ? findFooter(grid, tail, 'tail') : undefined;
  const afterComposer = exitArmed ? tail.length - 1 : menu ? menu.menuTop : footer ? footer.statusStart : -1;
  const bar = afterComposer < 0 ? -1 : findComposerPrompt(tail, afterComposer);
  if (bar < 0) return undefined;
  const prompt = tail[bar]!;
  const reviewHint = tail.findIndex((row, index) => row.y > prompt.y && index < afterComposer && BELOW_COMPOSER.test(row.text));
  const inputBottom = tail[(reviewHint < 0 ? afterComposer : reviewHint) - 1]!.y + 1;
  return buildComposer(grid, prompt.y, inputBottom, prompt.y, inputBottom);
}

function locateComposer(grid: CellGrid, anchor?: SurfaceAnchor): SurfaceComposer | undefined {
  const visual = findVisualComposerBox(grid, anchor);
  if (visual) {
    return buildComposer(grid, visual.bandTop, visual.bandBottom, visual.promptY, visual.inputBottom);
  }
  return locateAnchoredComposer(grid, anchor) ?? locateFallbackComposer(grid);
}

export const CURSOR_SURFACE_PROFILE: TuiSurfaceProfile = {
  supportedBuffers: ['normal'],
  locateComposer,
  locateStatus(grid, composer) {
    const status = tailRows(grid, composer.top, 3)
      .findLast(row => SPINNER_LINE.test(row.text) || BUSY_STATUS.test(row.text));
    return status && rowBand(grid, status.y, status.y + 1);
  },
  overlayRegions: [
    {
      region: 'composer_head',
      detect(slice) {
        const head = slice.rowText(slice.top) ?? '';
        if (FEEDBACK_PROMPT.test(head)) return { zone: sliceBand(slice, slice.top), tag: 'feedback' };
        if (APPROVAL_CHOICE.test(head)) return { zone: sliceBand(slice, slice.top), tag: 'dialog' };
      },
    },
    {
      region: 'below_composer',
      detect(slice) {
        const rows = slice.nonEmptyRows();
        const feedback = rows.find(row => FEEDBACK_PROMPT.test(row.text));
        if (feedback) return { zone: sliceBand(slice, feedback.y), tag: 'feedback' };
        const dialog = rows.find(row => OVERLAY.test(row.text));
        if (dialog) return { zone: sliceBand(slice, dialog.y), tag: 'dialog' };
      },
    },
    {
      region: 'fullscreen_absent',
      maxRows: FULLSCREEN_OVERLAY_ROWS,
      detect(slice) {
        const rows = slice.nonEmptyRows();
        if (!rows.length) return undefined;
        if (parseSubview(rows.map(row => row.text))) {
          return { zone: sliceBand(slice, rows.at(-1)!.y), tag: 'subview' };
        }
        const tail10 = rows.slice(-10);
        const feedback = tail10.slice(-5).find(row => FEEDBACK_PROMPT.test(row.text));
        if (feedback) return { zone: sliceBand(slice, feedback.y), tag: 'feedback' };
        const dialog = tail10.find(row => OVERLAY.test(row.text));
        if (dialog) return { zone: sliceBand(slice, dialog.y), tag: 'dialog' };
        const login = tail10.slice(-4).find(row => LOGIN_PROMPT.test(row.text));
        if (login) return { zone: sliceBand(slice, login.y), tag: 'login' };
      },
    },
  ],
  foreground(grid, { composer }) {
    if (!composer) return 'unknown';
    const prompt = grid.rowText(composer.input.top) ?? '';
    const above = tailRows(grid, composer.top, 3);
    return hintOffset(prompt) !== undefined || above.some(row => SPINNER_LINE.test(row.text) || BUSY_STATUS.test(row.text)) ? 'busy' : 'ready';
  },
  background(grid, { footer }) {
    if (!footer) return 'unknown';
    return sliceGrid(grid, footer.top, footer.bottom).nonEmptyRows()
      .some(row => /^\s*\d+ tasks?\b/.test(row.text)) ? 'present' : 'none';
  },
  allowSoftwareCursor: true,
  focusWithoutCursor: true,
  placeholderStyles: ['dim', 'inverse_then_dim'],
  plainPlaceholder: text => EMPTY_PROMPT.test(text),
  unstyledPlaceholder: text => EMPTY_PROMPT.test(text),
  isOpaqueDraft: text => /\[(?:Pasted text|Image) #\d+\b/i.test(text),
};

export interface CursorSurface {
  readonly reading: SurfaceReading;
  readonly state: ScreenState;
  readonly controls: TurnControls;
  readonly login: boolean;
  readonly feedback: boolean;
  readonly followUpTray: CursorFollowUpTray;
  readonly selectedCommand?: string;
  /** Physical composer rows, used by Cursor's paste and attachment receipt checks. */
  readonly barLines?: string[];
}

const legacyContext = { nativeTurnOpen: false, allowPlainPlaceholder: true };

export function inspectCursorSurface(
  frame: TerminalSurfaceFrame,
  tracker?: SurfaceTracker,
  observe = false,
  nativeTurnOpen = false,
  expectedOwnedText?: string,
): CursorSurface {
  const context = {
    ...legacyContext,
    nativeTurnOpen,
    ...(expectedOwnedText !== undefined ? { expectedOwnedText } : {}),
  };
  const reading = tracker
    ? observe ? tracker.observe(frame, context) : tracker.readCurrent(frame, context)
    : readSurface(frame, CURSOR_SURFACE_PROFILE, context);
  const phase = reading.foreground === 'ready' ? 'idle' : reading.foreground === 'busy' ? 'busy' : 'attention';
  const { grid } = frame;
  if (frame.truncated || grid.truncated || frame.paneInMode || frame.paneDead || frame.passwordInput || frame.alternateScreen
    || reading.reason === 'geometry_unknown' || reading.reason === 'stale_frame') {
    return { reading, state: { phase: 'attention', footer: false }, controls: { exitArmed: false, stoppable: false }, login: false, feedback: false, followUpTray: { kind: 'unknown' } };
  }
  const { composer } = reading.zones;
  const atComposer = reading.keyboard === 'main_composer' && composer !== undefined;
  const feedback = reading.overlayTag === 'feedback';
  const login = reading.overlayTag === 'login';
  const subview = reading.overlayTag === 'subview'
    ? parseSubview(tailRows(grid, grid.rows, FULLSCREEN_OVERLAY_ROWS).map(row => row.text))
    : undefined;
  const promptText = composer ? (grid.rowText(composer.input.top) ?? '').trimEnd() : '';
  const below = composer
    ? parseBelowComposer(grid, sliceGrid(grid, composer.bottom, grid.rows), promptText)
    : undefined;
  const exitArmed = below ? below.exitArmed : EXIT_HINT.test(tailRows(grid, grid.rows, 1)[0]?.text ?? '');
  const footer = below?.footer;
  const selectedCommand = below?.selectedCommand;
  const barLines = atComposer ? Array.from({ length: composer.input.bottom - composer.input.top },
    (_, index) => (grid.rowText(composer.input.top + index) ?? '').trimEnd()) : undefined;
  const abovePrompt = composer ? tailRows(grid, composer.top, 40).map(row => row.text) : undefined;
  const queue = atComposer && abovePrompt ? summarizeCursorFollowUps(abovePrompt) : undefined;
  const followUpTray = abovePrompt ? readCursorFollowUpTray(abovePrompt) : { kind: 'unknown' } as const;
  const controls: TurnControls = {
    exitArmed,
    stoppable: !exitArmed && barLines !== undefined && hintOffset(barLines[0]!) !== undefined,
    ...(queue ? { followUps: queue } : {}),
  };
  const state: ScreenState = { phase, footer: footer !== undefined && !exitArmed, ...(subview ? { subview } : {}) };
  if (state.footer && footer && below) {
    const statusText = footer.workspace - footer.statusStart === 1
      ? below.lines[footer.statusStart]!.trim()
      : below.lines.slice(footer.statusStart, footer.workspace).map(line => line.trim()).join(' ');
    const [left, right] = statusText.split(/\s{3,}/);
    const model = left?.replace(/\s·\s\d+(?:\.\d+)?%(?:\s·.*)?$/, '').trim();
    const permission = right?.trim();
    const error = cliError(below.lines.slice(footer.workspace + 1));
    if (model) state.model = model;
    if (permission) state.permission = permission;
    if (error) state.error = error;
  }
  return { reading, state, controls, login, feedback, followUpTray, ...(barLines ? { barLines } : {}),
    ...(atComposer && selectedCommand ? { selectedCommand: `/${selectedCommand}` } : {}) };
}

export function cursorComposerEmpty(surface: CursorSurface): boolean {
  return surface.reading.keyboard === 'main_composer'
    && (surface.reading.draft === 'empty' || surface.reading.draft === 'placeholder');
}

const COMPACT_PASTE_CHIP = /\[Pastedtext#\d+\+\d+lines?\]/i;
const COMPACT_PASTE_CHIP_GLOBAL = /\[Pastedtext#\d+\+\d+lines?\]/gi;

function composerBarLines(frame: TerminalSurfaceFrame, reading: SurfaceReading): string[] | undefined {
  const composer = reading.zones.composer;
  if (reading.keyboard !== 'main_composer' || !composer) return undefined;
  return Array.from({ length: composer.input.bottom - composer.input.top },
    (_, index) => (frame.grid.rowText(composer.input.top + index) ?? '').trimEnd());
}

/** Split Cursor input around bare bracketed-paste tokens and verify each staged prefix (plus slash menus). */
export function cursorPasteChunks(rawText: string): readonly PasteStep<CursorSurface>[] {
  const chunks = splitCursorPasteChunks(rawText);
  return chunks.map((chunk, index) => {
    const prefix = chunks.slice(0, index + 1);
    const finalChunk = index === chunks.length - 1;
    return {
      kind: 'text' as const,
      text: chunk,
      verify: (frame, _reading, _accumulated, state) => {
        const surface = state ?? inspectCursorSurface(frame);
        if (!surface.barLines || surface.state.phase !== 'idle' || surface.controls.followUps) return false;
        if (!rawText) return true;
        const matched = finalChunk
          ? cursorComposerHoldsPrompt(surface.barLines, rawText)
          : cursorComposerHoldsChunks(surface.barLines, prefix);
        if (!matched) return false;
        // The draft can paint before the native command menu replaces the footer.
        return !finalChunk || (rawText !== '/summarize' && rawText !== '/clear') || surface.selectedCommand === rawText;
      },
    };
  });
}

/** Match Cursor's collapsed paste chips, attachments, wrapped rows, and 6-row scrolled tail. */
export function cursorDraftMatches(frame: TerminalSurfaceFrame, reading: SurfaceReading, expectedText: string): boolean {
  const barLines = composerBarLines(frame, reading);
  if (!barLines?.length) return false;
  if (!expectedText.trim()) return reading.draft === 'empty' || reading.draft === 'placeholder';
  return cursorComposerHoldsPrompt(barLines, expectedText);
}

/** The paste began at an empty, leased composer; accept fragments or collapsed chips that came from this prompt. */
export function isOwnedCursorPasteDraft(draftText: string | undefined, attemptedText: string): boolean {
  const draft = draftText?.replace(/\s+/g, '');
  const prompt = splitCursorPasteChunks(attemptedText).join('').replace(/\s+/g, '');
  if (!draft || !prompt) return false;
  if (prompt.includes(draft)) return true;
  if (!COMPACT_PASTE_CHIP.test(draft)) return false;
  return draft.split(COMPACT_PASTE_CHIP_GLOBAL).every(part => !part || prompt.includes(part));
}

export const CURSOR_DRAFT_CODEC: DraftCodec<CursorSurface> = {
  // Defer binding through a closure to avoid a circular-module TDZ with `cli-adapter.ts`.
  normalize: rawText => cursorPasteText(rawText),
  chunk: rawText => cursorPasteChunks(rawText),
  matchChip: (draftText, expectedText, frame, reading) =>
    /\[(?:Pasted text|Image) #\d+\b/i.test(draftText) && cursorDraftMatches(frame, reading, expectedText),
  matchCustom: (frame, reading, expectedText) => cursorDraftMatches(frame, reading, expectedText),
  isOwnedPrefix: (draftText, attemptedText, _frame, reading) =>
    reading.keyboard === 'main_composer' && isOwnedCursorPasteDraft(draftText, attemptedText),
};

export function matchesCursorBinding(frame: TerminalSurfaceFrame, binding: SurfaceBinding): boolean {
  if (frame.terminalId !== binding.id || frame.epoch !== binding.epoch) return false;
  if (binding.paneId !== undefined && frame.paneId !== binding.paneId) return false;
  if (binding.streamId !== undefined && frame.streamId !== binding.streamId) return false;
  return true;
}

/**
 * Consume a host-pushed or captured `TerminalSurfaceFrame` directly after verifying its terminal binding/epoch.
 * Returns `undefined` when the frame belongs to a stale lease so callers fall back to a fresh capture.
 */
export function observeCursorSurfaceFrame(
  frame: TerminalSurfaceFrame,
  binding: SurfaceBinding,
  tracker?: SurfaceTracker,
  nativeTurnOpen = false,
): CursorSurface | undefined {
  if (!matchesCursorBinding(frame, binding)) return undefined;
  return inspectCursorSurface(frame, tracker, true, nativeTurnOpen);
}

export interface CursorControlSample {
  readonly frame: TerminalSurfaceFrame;
  readonly surface: CursorSurface;
}

const SURFACE_SESSION_OPTIONS = {
  allowPlainPlaceholder: true,
  staleError: () => new AppError('TERMINAL_INTERACTION_STALE', 'The terminal changed during the interaction', 409),
} as const;

const terminalSessions = new WeakMap<AgentTerminals, SurfaceSession>();
const controlSession = new SurfaceSession({}, CURSOR_SURFACE_PROFILE, SURFACE_SESSION_OPTIONS);

function cursorSurfaceSession(terminals: AgentTerminals): SurfaceSession {
  let session = terminalSessions.get(terminals);
  if (!session) {
    session = new SurfaceSession(terminals, CURSOR_SURFACE_PROFILE, SURFACE_SESSION_OPTIONS);
    terminalSessions.set(terminals, session);
  }
  return session;
}

let legacyFrameId = 0;

function legacyFrame(text: string): TerminalSurfaceFrame {
  return surfaceFrameFromString(text, {
    styleAvailable: /\x1b\[[0-9;:]*m/.test(text),
    capturedAt: Date.now(), frameId: ++legacyFrameId,
  });
}

/** Subscribes to live pushed surface frames via the unified `SurfaceSession`, or returns `undefined` when unsupported. */
export function watchCursorSurface(
  terminals: AgentTerminals,
  terminalId: string,
  onFrame: (frame: TerminalSurfaceFrame, reason?: string) => void,
  options?: SurfaceWatchOptions,
): (() => void) | undefined {
  if (!terminals.watchSurface || terminals.supportsSurfaceWatch?.(terminalId) === false) return undefined;
  return cursorSurfaceSession(terminals).watch(terminalId, onFrame, options);
}

/** Returns a `waitFor`-compatible wake callback backed by `watchSurface` when the host exposes it. */
export function createCursorSurfaceWake(
  terminals: AgentTerminals,
  terminalId: string,
  options?: SurfaceWatchOptions,
): ((notify: () => void) => () => void) | undefined {
  return cursorSurfaceSession(terminals).createWake(terminalId, options);
}

/** Legacy hosts may omit atomic capture. A failed atomic capture carries no usable input evidence. */
export async function captureCursorPane(terminals: AgentTerminals, binding: SurfaceBinding, fresh = false): Promise<TerminalSurfaceFrame | undefined> {
  return cursorSurfaceSession(terminals).capture(binding, { fresh });
}

export async function captureCursorControl(
  control: AgentTerminalControl,
  binding: SurfaceBinding,
  terminals?: AgentTerminals,
): Promise<TerminalSurfaceFrame | undefined> {
  const session = terminals ? cursorSurfaceSession(terminals) : controlSession;
  return session.capture(binding, { control, throwOnStale: true });
}

export async function readCursorControlSample(
  control: AgentTerminalControl,
  binding: SurfaceBinding,
  tracker?: SurfaceTracker,
  expectedOwnedText?: string,
  terminals?: AgentTerminals,
): Promise<CursorControlSample | undefined> {
  const frame = await captureCursorControl(control, binding, terminals);
  return frame && { frame, surface: inspectCursorSurface(frame, tracker, false, false, expectedOwnedText) };
}

export async function readCursorControl(
  control: AgentTerminalControl,
  binding: SurfaceBinding,
  tracker?: SurfaceTracker,
  terminals?: AgentTerminals,
): Promise<CursorSurface | undefined> {
  return (await readCursorControlSample(control, binding, tracker, undefined, terminals))?.surface;
}

/** String-only entry points used by warmup and the host's dialog settle check. */
export function readLegacyCursorSurface(text: string): CursorSurface {
  return inspectCursorSurface(legacyFrame(text));
}

export function parseScreen(text: string): ScreenState {
  return readLegacyCursorSurface(text).state;
}

export function promptSettled(text: string): boolean {
  const { footer, phase } = parseScreen(text);
  return footer && (phase === 'idle' || phase === 'busy');
}

export function cursorLoginPrompt(text: string): boolean {
  return LOGIN_PROMPT.test(text);
}

export function cursorFeedbackPrompt(text: string): boolean {
  return text.split('\n').filter(line => line.trim()).slice(-3).some(line => FEEDBACK_PROMPT.test(line));
}

export function turnControls(text: string): TurnControls {
  return readLegacyCursorSurface(text).controls;
}
