import {
  lastRowMatching, promptInputLeft, readSurface, sliceGrid, surfaceFrameFromString,
  type CellGrid, type GridSlice, type SurfaceComposer, type SurfaceOverlayRule, type SurfaceZone, type TuiSurfaceProfile,
} from '@riffet/plugin-api/kit';
import type { TuiScreenMarkers } from './types.js';

/*
 * What Riffet reads off Claude Code's screen: the input box, the footer's agent list and tasks entry, and the
 * "Background" task list. Its dialogs and questions are read in `backends/claude/screen-dialog.ts`. Everything
 * else (turns, tools, permissions, questions while their hook is held) comes from hooks and the transcript.
 *
 * The TUI is no contract, so every reader is checked against real captures of each version it was verified on,
 * `backends/claude/fixtures/screens/<version>/` (`screen-fixtures.test.ts`). Walking a screen over several keys
 * runs only on a version up to `CLAUDE_CLI_VERSIONS.testedThrough`. To verify a new version:
 *
 *   node --import tsx scripts/probe-claude-e2e.ts [--source <id> | --profile <name>] --capture apps/server/src/backends/claude/fixtures/screens
 *
 * then make `screen-fixtures.test.ts` pass on the new captures and raise `testedThrough`.
 */

/**
 * Claude Code's legacy interrupt hint — kept for older CLIs. Since 2.1.302 Claude no longer draws this
 * hint and instead renders a live spinner above the composer (`✽ Noodling… (6m 22s · ↓ 21.2k tokens)`).
 * Bare words such as "thinking" or "working" also appear in replies and in the footer's cwd.
 */
export const CLAUDE_CODE_BUSY_PATTERN = /esc(?:ape)?\s+to\s+interrupt|ctrl\+c\s+to\s+interrupt/i;

/**
 * Live spinner line drawn directly above the composer (2.1.302 / 2.1.322+): a spinner glyph at column 0
 * followed by status text carrying an ellipsis (`✽ Noodling… (3s · ↓ 9 tokens)`, `✶ Recombobulating…`,
 * `✽ Compacting conversation… (0s)`). Finished turn summaries (`✻ Worked for 17s · done 11:25 PM`,
 * `✻ Waiting for 1 background agent to finish`) have no ellipsis and do not match.
 */
const CLAUDE_SPINNER_LINE_PATTERN = /^[·✢✳✶✻✽]\s+\S[^\n]*…(?:\s*\([^\n]*\))?\s*$/;

/** Retry countdowns have no ellipsis and can remain static during a delayed request. */
const CLAUDE_API_RETRY_LINE_PATTERN = /^[·✢✳✶✻✽]\s+(?:API error|Overloaded)[^\n]*·\s+retrying in\b/i;

/** Tool execution status hanging directly above the composer (`  ⎿  Running… (10s)`, `Waiting…`, `Initializing…`). */
const CLAUDE_TOOL_BUSY_LINE_PATTERN = /^ {2}⎿\s+(?:Running|Waiting|Initializing)…/;
/** Drawn once the main turn's Stop hook and `turn_duration` are through (`fixtures/transcript-hooks/2.1.322/subagent.jsonl`). */
const CLAUDE_BACKGROUND_WAIT_PATTERN = /^✻ Waiting for \d+ background agents? to finish\s*$/;
const CLAUDE_TURN_SUMMARY_PATTERN = /^✻\s+(?:Worked for \d+[hms](?:\s+\d+[hms])*\s*$|\p{Letter}+ for \d+[hms](?:\s+\d+[hms])*\s+· done \d{1,2}:\d{2}\b)/u;

/** Trailing TUI chrome that may sit between an active spinner/answer and the composer's top rule. */
const CLAUDE_TIP_LINE_PATTERN = /^ {2}⎿\s+Tip:/;
const CLAUDE_TIP_CONTINUATION_PATTERN = /^ {5}\S/;
const CLAUDE_TMUX_NOTICE_PATTERN = /^ {2}tmux\s+/;
const CLAUDE_EFFORT_BADGE_PATTERN = /^\s+[◉●]\s+.*\/effort\s*$/;
/** A right-aligned shortcut hint in the badge's place (`ctrl+y to paste deleted text`, frames of 2.1.332). */
const CLAUDE_KEY_HINT_PATTERN = /^\s{20,}(?:ctrl|shift|alt|meta)\+\S+ to \S[^\n]*$/;
/** A right-aligned update notice sitting directly above the composer's top rule. */
const CLAUDE_UPDATE_NOTICE_PATTERN = /^\s+✔ Update installed · Restart to apply\s*$/;
/** What an interrupted turn leaves above the restored box. */
const CLAUDE_INTERRUPTED_PATTERN = /^ {2}⎿\s+Interrupted · What should Claude do instead\?\s*$/;
const CLAUDE_MODEL_WARNING_PATTERN = /^⚠ Model "[^"\n]+" isn't recognized · context assumed to be /;

export interface ClaudeSurface {
  keyboard: 'main_composer' | 'subagent_composer' | 'footer' | 'dialog' | 'terminal_blocker' | 'unknown';
  foreground: 'busy' | 'ready' | 'unknown';
  background: 'present' | 'none' | 'unknown';
  draft: boolean;
}

const RECOVERY_PLACEHOLDER = 'Resend your message to try again';
const SUGGESTION_PLACEHOLDER = /^Try "[^"\n]+"$/;
const STYLED_CAPTURE = /\u001b\[[0-9:;]*m/;

/** Adapt screen-only callers and captures without inventing tmux focus or style metadata. */
export function claudeStringFrame(styled: string, options?: Omit<Parameters<typeof surfaceFrameFromString>[1], 'styleAvailable'>) {
  return surfaceFrameFromString(styled, { ...options, styleAvailable: STYLED_CAPTURE.test(styled) });
}

type ScreenRows = (row: number) => string | undefined;

/** The last content row above the active composer, skipping blank rows and known chrome. */
function composerTailIndex(rowText: ScreenRows, top: number): number {
  let end = top - 1;
  while (end >= 0) {
    const line = rowText(end) ?? '';
    // An open diff panel drops below the transcript when the pane becomes too narrow.
    // Its three-row size notice can cover a spinner as well as an idle turn summary.
    if (/^╰─+╯\s*$/.test(line)
      && /^│ Resize your terminal to at least \d+ columns to show the diff panel +│\s*$/.test(rowText(end - 1) ?? '')
      && /^╭─+✕─╮\s*$/.test(rowText(end - 2) ?? '')) {
      end -= 3;
      continue;
    }
    if (!line.trim() || CLAUDE_TMUX_NOTICE_PATTERN.test(line) || CLAUDE_EFFORT_BADGE_PATTERN.test(line) || CLAUDE_KEY_HINT_PATTERN.test(line)
      || CLAUDE_UPDATE_NOTICE_PATTERN.test(line) || CLAUDE_TIP_LINE_PATTERN.test(line)) {
      end -= 1;
      continue;
    }
    if (CLAUDE_TIP_CONTINUATION_PATTERN.test(line)) {
      let probe = end - 1;
      while (probe >= 0 && CLAUDE_TIP_CONTINUATION_PATTERN.test(rowText(probe) ?? '')) probe -= 1;
      if (probe >= 0 && CLAUDE_TIP_LINE_PATTERN.test(rowText(probe) ?? '')) {
        end = probe - 1;
        continue;
      }
    }
    return end;
  }
  return -1;
}

export function claudeSurface(styled: string): ClaudeSurface {
  const reading = readSurface(claudeStringFrame(styled), CLAUDE_SURFACE_PROFILE, { nativeTurnOpen: false, allowPlainPlaceholder: true });
  return {
    keyboard: reading.keyboard,
    foreground: reading.foreground,
    background: reading.background,
    draft: reading.draft === 'ownedDraft' || reading.draft === 'foreignDraft',
  };
}

/**
 * The composer: a `❯` (or `>` on terminals without the powerline glyph) opening the input box.
 *
 * A bare prompt is not enough to recognise it by. Claude seeds an empty composer with a greyed
 * suggestion — `❯ Try "write a test for Timeline.tsx"` — which is indistinguishable from typed
 * text, so a prompt alone on its line only covers a composer that has already been used once.
 * The box's own top rule is the reliable marker: the first composer line always sits directly
 * under it, and a prompt character quoted inside transcript text never does.
 *
 * Claude keeps the box drawn and accepts typing during a turn, so this checks visibility only.
 * `claudeSurface` reads the live status next to the box separately.
 */
export const CLAUDE_CODE_READY_PATTERN = /(?:^|\n)[^\S\n]*(?:❯|>)[^\S\n]*$|(?:^|\n)[─━]{3,}[^\n]*\n[^\S\n]*(?:❯|>)/m;

/**
 * Screen-level markers only. Claude Code's turn state comes from its transcript and hooks
 * (`backends/claude/session-state.ts`); the screen shows whether the input box is drawn.
 */
export const claudeCodeScreenMarkers: TuiScreenMarkers = {
  readyPattern: CLAUDE_CODE_READY_PATTERN,
  busyPattern: CLAUDE_CODE_BUSY_PATTERN,
};

/** The bottom edge is always a plain rule. */
const COMPOSER_RULE_PATTERN = /^[^\S\n]*[─━]{3,}[^\S\n]*$/;

/**
 * The top edge may carry text drawn into the rule: fast mode's glyph (`──── ↯ ─`) and, since Claude
 * Code 2.1.252, the session name (`──── fix-transcript-runtime-state ─`). Both ends keep a run of
 * rule characters, so a line of prose that merely starts with dashes is not taken for it.
 */
const COMPOSER_TOP_PATTERN = /^[^\S\n]*(?:[─━]{3,}(?:[^\S\n]+\S[^\n]*?[^\S\n]+[─━]+)?|[─━]+[^\S\n]+↯[^\S\n]+[─━]+)[^\S\n]*$/;
const COMPOSER_SCROLL_TOP = /^\s*[─━]+ ↑ ([1-9]\d*) more [─━]+\s*$/;

export function claudeComposerHiddenRows(line: string): number {
  return Number(COMPOSER_SCROLL_TOP.exec(line)?.[1] ?? 0);
}

/** Terminal columns a line occupies: East Asian wide and fullwidth characters take two. */
export function cellWidth(line: string): number {
  let width = 0;
  for (const char of line) {
    const code = char.codePointAt(0)!;
    width += (code >= 0x1100 && code <= 0x115f) || (code >= 0x2e80 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7a3)
      || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe30 && code <= 0xfe6f) || (code >= 0xff00 && code <= 0xff60)
      || (code >= 0xffe0 && code <= 0xffe6) || (code >= 0x1f300 && code <= 0x1faff) || (code >= 0x20000 && code <= 0x3fffd) ? 2 : 1;
  }
  return width;
}

interface ComposerBounds { top: number; bottom: number }

/** Only a complete pair of rules containing the input prompt is a composer. */
function boxedBounds(rows: number, rowText: ScreenRows, width: (y: number) => number): ComposerBounds | undefined {
  let bottom = rows - 1;
  while (bottom >= 0 && !COMPOSER_RULE_PATTERN.test(rowText(bottom) ?? '')) bottom -= 1;
  if (bottom < 2) return undefined;
  const bottomWidth = width(bottom);
  for (let top = bottom - 1; top >= 0; top -= 1) {
    const line = rowText(top) ?? '';
    if (!COMPOSER_TOP_PATTERN.test(line)) continue;
    // In older captures a title glyph's display width can differ from its width in the pane.
    const slack = COMPOSER_RULE_PATTERN.test(line) ? 0 : 2;
    if (Math.abs(width(top) - bottomWidth) > slack) continue;
    // The closest matching rule ends the search, including when a later panel has replaced the composer.
    if (bottom - top < 2 || (!claudeComposerHiddenRows(line) && !/^[^\S\n]*[❯>!]/.test(rowText(top + 1) ?? ''))) return undefined;
    return { top, bottom };
  }
  return undefined;
}

export function claudeComposerBounds(lines: string[]): ComposerBounds | undefined {
  return boxedBounds(lines.length, y => lines[y], y => cellWidth(lines[y]!.trim()));
}

type CellGridLike = Pick<CellGrid, 'cols' | 'cell'>;

function firstContentColumn(grid: CellGridLike, y: number): number {
  let x = 0;
  while (x < grid.cols && !grid.cell(x, y)?.char.trim()) x += 1;
  return x;
}

function endContentColumn(grid: CellGridLike, y: number): number {
  let x = grid.cols - 1;
  while (x >= 0) {
    const cell = grid.cell(x, y);
    if (cell?.continuation || cell?.char.trim()) return x + 1;
    x -= 1;
  }
  return 0;
}

function composerGeometry(grid: CellGrid, top: number, bottom: number, promptY: number, inputBottom: number, left: number, right: number): SurfaceComposer | undefined {
  const promptX = firstContentColumn(grid, promptY);
  const prompt = grid.cell(promptX, promptY);
  if (!prompt || promptX < left || !/^[❯>!]$/.test(prompt.char)) return undefined;
  const inputLeft = promptInputLeft(grid, promptY, promptX, right);
  if (inputLeft === undefined || endContentColumn(grid, promptY) > right) return undefined;
  for (let y = promptY + 1; y < inputBottom; y += 1) {
    if (firstContentColumn(grid, y) < inputLeft || endContentColumn(grid, y) > right) return undefined;
  }
  return {
    top, bottom, left, right,
    input: { top: promptY, bottom: inputBottom, left: inputLeft, right },
    hint: prompt.char === '!' ? undefined : { x: inputLeft, y: promptY },
    legacyFocus: true,
  };
}

function gridBoxedBounds(grid: CellGrid): ComposerBounds | undefined {
  return boxedBounds(grid.rows, y => grid.rowText(y), y => endContentColumn(grid, y) - firstContentColumn(grid, y));
}

function locateBoxedComposer(grid: CellGrid): SurfaceComposer | undefined {
  const bounds = gridBoxedBounds(grid);
  if (!bounds) return undefined;
  const left = firstContentColumn(grid, bounds.bottom);
  const right = endContentColumn(grid, bounds.bottom);
  if (left !== 0 || right - left < Math.min(grid.cols, 16)) return undefined;
  if (firstContentColumn(grid, bounds.top) !== left || endContentColumn(grid, bounds.top) !== right) return undefined;
  if (claudeComposerHiddenRows(grid.rowText(bounds.top) ?? '')) {
    const inputLeft = left + 2;
    for (let y = bounds.top + 1; y < bounds.bottom; y++) {
      if (firstContentColumn(grid, y) < inputLeft || endContentColumn(grid, y) > right) return undefined;
    }
    return { ...bounds, bottom: bounds.bottom + 1, left, right,
      input: { top: bounds.top + 1, bottom: bounds.bottom, left: inputLeft, right } };
  }
  return composerGeometry(grid, bounds.top, bounds.bottom + 1, bounds.top + 1, bounds.bottom, left, right);
}

function lastContentRow(grid: CellGrid, end = grid.rows): number {
  return lastRowMatching(grid, /\S/, end);
}

/** A full-screen draft can push the top rule and prompt glyph beyond the captured viewport. */
function locateClippedComposer(grid: CellGrid): SurfaceComposer | undefined {
  const footer = lastContentRow(grid);
  const bottom = footer - 1;
  if (bottom < 2 || bottom < grid.rows - 4 || !COMPOSER_RULE_PATTERN.test(grid.rowText(bottom) ?? '')
    || endContentColumn(grid, bottom) !== grid.cols || firstContentColumn(grid, bottom) !== 0) return;
  const hint = grid.rowText(footer) ?? '';
  if (!/\(shift\+tab to cycle\)|\? for shortcuts/.test(hint) && !CLAUDE_EFFORT_BADGE_PATTERN.test(hint)) return;
  const topPrompt = /^[❯>!][^\S\n]/.test(grid.rowText(0) ?? '');
  const start = topPrompt ? 1 : 0;
  let nonBlank = 0;
  for (let y = start; y < bottom; y++) {
    const first = firstContentColumn(grid, y);
    if (first < 2) return;
    const line = grid.rowText(y) ?? '';
    if (CLAUDE_EFFORT_BADGE_PATTERN.test(line) || CLAUDE_KEY_HINT_PATTERN.test(line)
      || CLAUDE_UPDATE_NOTICE_PATTERN.test(line) || CLAUDE_TIP_LINE_PATTERN.test(line)
      || CLAUDE_TOOL_BUSY_LINE_PATTERN.test(line)
      || CLAUDE_INTERRUPTED_PATTERN.test(line) || CLAUDE_TMUX_NOTICE_PATTERN.test(line)) return;
    if (first < grid.cols) nonBlank += 1;
  }
  const hasContent = (y: number) => y >= 0 && y < bottom && firstContentColumn(grid, y) < grid.cols;
  if (nonBlank === 0 || (!topPrompt && !hasContent(0) && !hasContent(1))
    || (!hasContent(bottom - 1) && !hasContent(bottom - 2))) return;
  if (topPrompt) return composerGeometry(grid, 0, bottom + 1, 0, bottom, 0, grid.cols);
  return { left: 0, right: grid.cols, top: 0, bottom: bottom + 1,
    input: { left: 2, right: grid.cols, top: 0, bottom } };
}

export function claudeComposerClipped(composer: SurfaceComposer): boolean {
  return composer.top === 0 && composer.input.top === 0 && composer.input.bottom < composer.bottom && !composer.hint;
}

function locateComposer(grid: CellGrid): SurfaceComposer | undefined {
  const boxed = locateBoxedComposer(grid) ?? locateClippedComposer(grid);
  if (boxed) return boxed;
  const y = lastContentRow(grid);
  if (!/^[❯>!]$/.test(grid.rowText(y)?.trim() ?? '')) return undefined;
  return composerGeometry(grid, y, y + 1, y, y + 1, firstContentColumn(grid, y), grid.cols);
}

function rowRange(grid: CellGrid, zone: SurfaceZone | undefined): string[] {
  if (!zone) return [];
  return Array.from({ length: zone.bottom - zone.top }, (_, index) => grid.rowText(zone.top + index) ?? '');
}

function statusRow(grid: CellGrid, y: number, right = grid.cols): string {
  if (right === grid.cols) return grid.rowText(y) ?? '';
  let text = '';
  for (let x = 0; x < right; x++) text += grid.cell(x, y)?.char ?? '';
  return text;
}

function statusRight(grid: CellGrid, top: number): number {
  // In fullscreen Claude draws the diff beside the transcript and above the full-width
  // composer. A dim divider continues through blank transcript rows into the status area.
  const isDivider = (x: number, y: number) => {
    const cell = grid.cell(x, y);
    return cell?.char === '│' && cell.style?.dim === true;
  };
  if (top < 3) return grid.cols;
  for (let x = 1; x < grid.cols - 1; x++) {
    if (isDivider(x, top - 1) && isDivider(x, top - 2) && isDivider(x, top - 3)
      && Math.max(endContentColumn(grid, top - 2), endContentColumn(grid, top - 3)) > x + 1) return x;
  }
  return grid.cols;
}

function locateStatus(grid: CellGrid, composer: SurfaceComposer): SurfaceZone | undefined {
  const right = statusRight(grid, composer.top);
  const row = (y: number) => statusRow(grid, y, right);
  const tail = composerTailIndex(row, composer.top);
  if (tail < 0) return undefined;
  let top = tail;
  // Include the contiguous block's header, but stop at a blank before unrelated output.
  while (top > 0 && /^ {2,}\S/.test(row(top)) && row(top - 1).trim()) top -= 1;
  return { top, bottom: tail + 1, left: 0, right };
}

const OVERLAY_HINT_CLAUSE = /^(?:Enter|Esc(?:\/\w+)*|Space|Tab|Shift\+Tab|Tab\/Arrow keys|ctrl\+\w|↑\/↓|←\/→|←|→|x|n) to [\w]+(?:[ /-]+[\w]+)*$/i;
const OVERLAY_RULE_PATTERN = /^\s*[─━▔]{3,}\s*$/;

function isOverlayHintLine(line: string): boolean {
  const clauses = line.trim().split(/\s+·\s+/);
  return clauses.length > 0 && clauses.every(clause => OVERLAY_HINT_CLAUSE.test(clause));
}

const CLAUDE_OVERLAY_REGIONS: readonly SurfaceOverlayRule[] = [
  {
    region: 'above_composer_card',
    maxRows: 60,
    maxGap: 2,
    maxInternalBlanks: 3,
    cardRow: text => !/^(?:⏺|●|❯\s)/.test(text.trimStart()),
    detect(slice, { composer }) {
      if (!composer) return undefined;
      const endRow = slice.nonEmptyRows().at(-1);
      if (!endRow) return undefined;
      const footer = endRow.text.trim();
      if (
        !isOverlayHintLine(footer)
        || !/(?:^| · )Enter to (?:apply|confirm|continue|stay)\b/i.test(footer)
        || !/(?:^| · )Esc to (?:cancel|close|go back)\b/i.test(footer)
      ) return undefined;
      // A stacked panel preserves the underlying composer. Require its own matching width rule inside the slice.
      for (let y = endRow.y - 1; y >= slice.top; y -= 1) {
        if (!OVERLAY_RULE_PATTERN.test(slice.rowText(y) ?? '')) continue;
        const left = firstContentColumn(slice, y);
        const right = endContentColumn(slice, y);
        if (left === composer.left && right === composer.right) {
          return { zone: { top: y, bottom: endRow.y + 1, left, right }, tag: 'stacked_panel' };
        }
        return undefined;
      }
      return undefined;
    },
  },
  {
    region: 'fullscreen_absent',
    maxRows: 200,
    detect(slice) {
      const endRow = slice.nonEmptyRows().at(-1);
      if (!endRow) return undefined;
      const footer = endRow.text.trim();
      const bgPanel = readBackgroundPanelSlice(slice);
      const hintLine = isOverlayHintLine(footer)
        && /(?:^| · )(?:Esc(?:\/\w+)* to (?:cancel|close|go back)|x to stop)(?: · |$)/i.test(footer);
      if (!hintLine && !bgPanel) return undefined;
      for (let y = endRow.y - 1; y >= slice.top; y -= 1) {
        if (!OVERLAY_RULE_PATTERN.test(slice.rowText(y) ?? '')) continue;
        const left = firstContentColumn(slice, y);
        const right = endContentColumn(slice, y);
        return { zone: { top: y, bottom: endRow.y + 1, left, right }, tag: bgPanel ? 'background_panel' : 'dialog' };
      }
      return undefined;
    },
  },
];

export const CLAUDE_SURFACE_PROFILE: TuiSurfaceProfile = {
  supportedBuffers: ['normal', 'alternate'],
  locateComposer,
  locateStatus,
  overlayRegions: CLAUDE_OVERLAY_REGIONS,
  allowSoftwareCursor: true,
  placeholderStyles: ['inverse_then_dim', 'dim', 'muted_fg'],
  plainPlaceholder: (text, grid, zones) => SUGGESTION_PLACEHOLDER.test(text)
    || (text === RECOVERY_PLACEHOLDER && /^⏺ API Error:/.test(statusRow(grid, zones.status?.top ?? -1, zones.status?.right))),
  unstyledPlaceholder: (text, grid, zones, frame) => Boolean(frame.cursorVisible && zones.composer
    && frame.cursorX === zones.composer.input.left && frame.cursorY === zones.composer.input.top
    && (SUGGESTION_PLACEHOLDER.test(text)
      || (text === RECOVERY_PLACEHOLDER && /^⏺ API Error:/.test(statusRow(grid, zones.status?.top ?? -1, zones.status?.right))))),
  isOpaqueDraft: text => CLAUDE_CODE_PASTE_PLACEHOLDER_PATTERN.test(text) || CLAUDE_CODE_IMAGE_PLACEHOLDER_PATTERN.test(text),
  keyboard(grid, { composer, footer }, context) {
    if (!composer) return undefined;
    const controls = claudeComposerControls(grid, composer.input.top, footer);
    const prompt = grid.rowText(composer.input.top) ?? '';
    if (controls.footerFocused) return 'footer';
    if (controls.subagent) return 'subagent_composer';
    const clipped = claudeComposerClipped(composer);
    const hidden = claudeComposerHiddenRows(grid.rowText(composer.top) ?? '');
    const bashPrompt = !hidden && (!clipped ? /^\s*!/.test(prompt) : /^![^\S\n]/.test(prompt));
    if (bashPrompt && !context?.expectedOwnedText?.startsWith('!')) return 'terminal_blocker';
    return undefined;
  },
  foreground(grid, { composer, status, footer }) {
    if (!composer || composer.input.bottom === composer.bottom) return 'unknown'; // Bare launch prompt without a box.
    const row = (y: number) => statusRow(grid, y, status?.right);
    const tail = row((status?.bottom ?? 0) - 1);
    if (CLAUDE_SPINNER_LINE_PATTERN.test(tail) || CLAUDE_API_RETRY_LINE_PATTERN.test(tail) || CLAUDE_TOOL_BUSY_LINE_PATTERN.test(tail)
      || rowRange(grid, footer).some(line => CLAUDE_CODE_BUSY_PATTERN.test(line))) return 'busy';
    // `/clear` runs no turn and leaves no summary: its echo is all the emptied pane shows
    // (`fixtures/transcript-hooks/<version>/clear.jsonl`).
    if (!status || COMPOSER_RULE_PATTERN.test(tail) || CLAUDE_TURN_SUMMARY_PATTERN.test(tail)
      || CLAUDE_BACKGROUND_WAIT_PATTERN.test(tail) || CLAUDE_INTERRUPTED_PATTERN.test(tail) || /^❯ \/clear\s*$/.test(tail)) return 'ready';

    // These notices can wrap beside an idle box. Live replies can have the same indentation.
    const header = statusRow(grid, status.top, status.right);
    if (/^❯\s+\/diff\s*$/.test(header)) {
      const notice = Array.from({ length: status.bottom - status.top - 1 },
        (_, i) => row(status.top + i + 1).trim()).join(' ');
      if (/^⎿\s+(?:Diff panel (?:shown|hidden)|Resize your terminal to at least \d+ columns to show the diff panel)$/.test(notice)) return 'ready';
    }
    if (/^❯\s+\/tui fullscreen\s*$/.test(header) && /^ {2}⎿\s+Already using the fullscreen renderer\.\s*$/.test(tail)) return 'ready';
    if (/^※ recap:\s/.test(header)) {
      const notice = Array.from({ length: status.bottom - status.top }, (_, i) => row(status.top + i).trim()).join(' ');
      if (/\(disable recaps in \/config\)$/.test(notice)) return 'ready';
    }
    // During startup Ink paints the logo in stages. Its version, model and cwd occupy three rows,
    // and a partial logo can leave the cwd indented like a wrapped answer.
    const banner = /^[▀-▟\s]*(?:\/|~\/|[A-Za-z]:\\)/.test(tail)
      && /^\s*[▀-▟][▀-▟\s]*Claude Code v\d+(?:\.\d+)+\s*$/.test(statusRow(grid, status.bottom - 3, status.right));
    if (banner || /^⏺ API Error:/.test(header) || CLAUDE_MODEL_WARNING_PATTERN.test(header)) return 'ready';
    // A reply bullet (including a single line) can still be streaming.
    return 'ambiguous';
  },
  background(grid, { composer, footer, overlay }) {
    if (overlay || !composer || composer.input.bottom === composer.bottom) return 'unknown';
    const controls = claudeComposerControls(grid, composer.input.top, footer);
    if (controls.tasksShown || (controls.agents.some(row => row.name === 'main') && controls.agents.some(row => row.name !== 'main'))) return 'present';
    const visible = rowRange(grid, footer).some(line => line.trim() && !CLAUDE_TMUX_NOTICE_PATTERN.test(line) && !CLAUDE_EFFORT_BADGE_PATTERN.test(line));
    return visible && !controls.subagent && !controls.footerFocused ? 'none' : 'unknown';
  },
};

/** The input box is drawn. Says nothing about whether a turn runs: Claude keeps it up and takes typing throughout. */
export function claudeComposerVisible(screen?: string): boolean {
  if (!screen) return false;
  // tmux captures the entire pane, including unused rows below a fresh composer.
  const last = screen.trimEnd().split(/\r?\n/).slice(-8).join('\n');
  return claudeComposerBounds(screen.split(/\r?\n/)) !== undefined || CLAUDE_CODE_READY_PATTERN.test(last);
}

/**
 * How much of a prompt is compared against the composer. Long enough that a match cannot be a
 * coincidence, short enough that a narrow pane's wrap still shows it.
 */
const COMPOSER_PROMPT_CHARS = 16;

/**
 * A paste the CLI has not submitted yet. A paste of three or more line breaks, or over 800 characters,
 * is collapsed into this placeholder — the text itself never reaches the composer, which is why the box
 * has to be read for it as well as for the prompt (`❯ [Pasted text #1 +3 lines]`, or `❯ [Pasted text #2]`
 * for a long single line, `[...Truncated text #3 +40 lines...]` for a very long one; the box clears the
 * moment the message is taken).
 */
export const CLAUDE_CODE_PASTE_PLACEHOLDER_PATTERN = /\[(?:Pasted text #\d+(?: \+\d+ lines?)?|\.\.\.Truncated text #\d+ \+\d+ lines?\.\.\.)\]/;

/**
 * The composer's own lines: everything between the rule above the input box and the rule below it.
 *
 * `CLAUDE_CODE_READY_PATTERN` gets away with reading a few trailing lines because all it asks is
 * whether the box is drawn. A submission check has to read the box itself: Claude echoes a prompt it
 * has taken back into the transcript with the same `❯` prefix, so the text alone cannot say whether
 * the message is still waiting in the composer or already running above it.
 */
export function claudeComposer(screen: string): string | undefined {
  const lines = screen.split(/\r?\n/);
  const bounds = claudeComposerBounds(lines);
  return bounds ? lines.slice(bounds.top + 1, bounds.bottom).join('\n') : undefined;
}

/**
 * Whether the composer still holds a prompt that was pasted into it.
 *
 * A prompt the CLI has taken — running, or queued behind the turn in flight — leaves the box empty,
 * so a box that still shows the paste is one that never submitted. Both renderings count: a short
 * single-line paste sits in the box verbatim, and a multi-line one sits there as the placeholder
 * above. Whitespace is ignored on both sides, because the TUI re-wraps a long paste to the pane
 * width. The greyed suggestion an untouched composer shows (`❯ Try "…"`) is neither, so it is not
 * mistaken for a message waiting to go out.
 */
export function claudeComposerHoldsPrompt(screen: string, text: string): boolean {
  const box = claudeComposer(screen);
  if (!box) return false;
  if (CLAUDE_CODE_PASTE_PLACEHOLDER_PATTERN.test(box)) return true;
  const flat = box.replace(/\s+/g, '');
  const prompt = text.replace(/\s+/g, '').slice(0, COMPOSER_PROMPT_CHARS);
  if (prompt.length > 0 && flat.includes(prompt)) return true;
  // The attachment paths a prompt ends with are drawn as `[Image #N]`, so its first characters may be a path the box no
  // longer shows. Then the text before the paths has to be there (an image-only prompt is only the placeholders).
  const lines = text.split(/\r?\n/);
  if (CLAUDE_CODE_IMAGE_PLACEHOLDER_PATTERN.test(box) && lines.some(line => ATTACHMENT_PATH_LINE.test(line))) {
    const own = lines.filter(line => !ATTACHMENT_PATH_LINE.test(line)).join('').replace(/\s+/g, '').slice(0, COMPOSER_PROMPT_CHARS);
    // An image-only prompt has nothing of its own to recognise; a box with an image in it may be anyone's.
    return own.length > 0 && flat.includes(own);
  }
  return false;
}

/** An attached image the CLI draws as `[Image #1]`, and the absolute-path line of the rendered prompt it stands for. */
const CLAUDE_CODE_IMAGE_PLACEHOLDER_PATTERN = /\[Image #\d+\]/;
const ATTACHMENT_PATH_LINE = /^\s*\/[^\s/]+\/\S+\s*$/;

/**
 * One row of the agent list Claude Code draws under its footer while background agents exist:
 * `⏺` marks the agent the composer talks to, `◯` the others, and a leading
 * `❯` the row the list's own cursor is on. Sub-agents of sub-agents hang off `├`/`└`.
 *
 *   ❯ ◯ main
 *     ⏺ general-purpose  Sleep 600 seconds        12s · ↓ 243 tokens
 */
const AGENT_ROW_PATTERN = /^(❯)?[^\S\n]*(?:[├└│][^\S\n]*)*([⏺●◯○])[^\S\n]+(\S+)/;

export interface ClaudeAgentRow { name: string; focused: boolean; selected: boolean }

function gridComposerControls(grid: CellGrid) {
  const bounds = gridBoxedBounds(grid);
  const footer = bounds && { top: bounds.bottom + 1, bottom: grid.rows, left: 0, right: grid.cols };
  return claudeComposerControls(grid, bounds ? bounds.top + 1 : -1, footer);
}

function stringComposerControls(screen: string) {
  return gridComposerControls(claudeStringFrame(screen).grid);
}

/** Read control labels from the same composer and footer zones as the profile. */
export function claudeComposerControls(grid: CellGrid, promptRow: number, footer: SurfaceZone | undefined) {
  const lines = rowRange(grid, footer);
  const agents = agentRows(lines);
  const inverseTasks = tasksEntryFocused(grid, footer);
  const footerHint = footerFocused(lines);
  const tasksFocused = lines.some(line => /Enter to view tasks/i.test(line)) || inverseTasks;
  return {
    agents, tasksShown: tasksEntryShown(lines), tasksFocused,
    subagent: viewsSubagent(grid.rowText(promptRow) ?? '', agents),
    footerHint, footerFocused: footerHint || inverseTasks,
  };
}

export function claudeAgentRows(screen: string): ClaudeAgentRow[] {
  return stringComposerControls(screen).agents;
}

function agentRows(lines: string[]): ClaudeAgentRow[] {
  const rows: ClaudeAgentRow[] = [];
  for (const line of lines) {
    const match = AGENT_ROW_PATTERN.exec(line);
    if (match) rows.push({ name: match[3]!, focused: match[2] === '⏺' || match[2] === '●', selected: match[1] !== undefined });
  }
  return rows;
}

/**
 * The composer talks to a background agent: the reader opened its view. Whatever is typed there goes to
 * that agent (its transcript records "resumed by the user"), never into the main transcript. An empty
 * box also says so in its placeholder, `Message @general-purpose…`.
 */
export function claudeViewsSubagent(screen: string): boolean {
  return stringComposerControls(screen).subagent;
}

function viewsSubagent(prompt: string, rows: ClaudeAgentRow[]): boolean {
  if (/^[^\S\n]*(?:❯|>)[^\S\n]*Message @\S/.test(prompt)) return true;
  // The list always starts with `main`; without it a lone `●` (the footer's effort badge) is no agent.
  const main = rows.find(row => row.name === 'main');
  return main !== undefined && !main.focused && rows.some(row => row.focused);
}

/**
 * The keyboard is on the footer, not the composer: its agent list (`↑/↓ to select`) or the background
 * tasks entry above it (`Enter to view tasks`). A paste still lands in the box, but the Enter that
 * should submit it is taken by the footer. 2.1.302 marks a focused tasks entry in reverse video only,
 * which a plain capture does not carry; that focus goes unseen here.
 */
export function claudeFooterFocused(screen: string): boolean {
  return stringComposerControls(screen).footerHint;
}

function footerFocused(lines: string[]): boolean {
  return lines.some(line => /↑\/↓ to select|Enter to view tasks/i.test(line));
}

/**
 * What the input box holds with its prompt glyph, frame and whitespace taken out: `''` for an empty box (or one
 * showing the CLI's greyed suggestion, which reads the same as typed text), `undefined` when no box is drawn.
 */
export function claudeComposerText(screen: string | undefined): string | undefined {
  return screen === undefined ? undefined : claudeComposer(screen)?.replace(/[❯>│|\s]/g, '');
}

/** The footer's count of background work (`1 shell`, `2 monitors`): the entry that opens the "Background" list. */
const TASKS_ENTRY = /\d+\s+(?:shells?|monitors?|workflows?|tasks?)\b/;

/**
 * The keyboard is on the footer's tasks entry. 2.1.302 marks that focus in reverse video only (`ESC[7m` before
 * `1 shell`), so this reads a styled capture (`capture-pane -e`). While it has the keyboard a bracketed paste is
 * dropped and Enter opens the entry; Up gives the keyboard back to the box.
 */
export function claudeTasksEntryFocused(styled: string): boolean {
  const { grid } = claudeStringFrame(styled);
  const composer = locateBoxedComposer(grid);
  return composer !== undefined && tasksEntryFocused(grid, { top: composer.bottom, bottom: grid.rows, left: 0, right: grid.cols });
}

function tasksEntryFocused(grid: CellGrid, footer: SurfaceZone | undefined): boolean {
  if (!grid.styleAvailable || !footer) return false;
  for (let y = footer.top; y < footer.bottom; y += 1) {
    let inverse = '';
    for (const run of grid.styledRuns(y)) {
      if (!run.style.inverse) {
        if (TASKS_ENTRY.test(inverse)) return true;
        inverse = '';
        continue;
      }
      for (let x = run.start; x < run.end; x += 1) inverse += grid.cell(x, y)?.char ?? '';
    }
    if (TASKS_ENTRY.test(inverse)) return true;
  }
  return false;
}

/**
 * The footer counts the shells and monitors running in the background (`⏵⏵ … · 1 shell`); that count is the entry
 * Down reaches first from the input box, and Enter opens the "Background" list from (its focus: `claudeTasksEntryFocused`).
 */
export function claudeTasksEntryShown(screen: string | CellGrid): boolean {
  return (typeof screen === 'string' ? stringComposerControls(screen) : gridComposerControls(screen)).tasksShown;
}

const TASKS_FOOTER_ENTRY = new RegExp(`(?:^|·)\\s*${TASKS_ENTRY.source}`);

function tasksEntryShown(lines: string[]): boolean {
  return lines.some(line => TASKS_FOOTER_ENTRY.test(line));
}

/**
 * The "Background" list or one task's details, drawn in place of the input box under a full-width rule:
 *
 *   Background                            Shell details
 *   2 active shells                       Status:   running
 *   ❯ ⏺ sleep 600   running               Command:  sleep 600
 *   ↑/↓ to select · Enter to view ·       ← to go back · Esc/Enter/Space to close · x to stop
 *     x to stop · Esc to close
 *
 * Only the lines under the last rule are read, and never while an input box is drawn: the footer's agent list
 * prints the same `↑/↓ to select`.
 */
export type ClaudeBackgroundScreen =
  | { kind: 'list'; active?: number; closable: boolean }
  | { kind: 'task'; closable: boolean }
  | { kind: 'empty'; closable: boolean };

function dialogCloseHint(footer: string): boolean {
  return /\bEsc(?:\/\w+)* to close\b/i.test(footer);
}

export function claudeBackgroundScreen(screen: string | CellGrid | undefined): ClaudeBackgroundScreen | undefined {
  if (screen === undefined) return undefined;
  return readBackgroundPanel(typeof screen === 'string' ? claudeStringFrame(screen).grid : screen)?.view;
}

function readBackgroundPanelSlice(slice: GridSlice): { view: ClaudeBackgroundScreen; panel: string[]; footer: string } | undefined {
  const rows = slice.nonEmptyRows();
  let ruleIndex = rows.length - 1;
  while (ruleIndex >= 0 && !COMPOSER_RULE_PATTERN.test(rows[ruleIndex]!.text)) ruleIndex -= 1;
  if (ruleIndex < 0) return undefined;
  const panel = rows.slice(ruleIndex + 1).map(row => row.text.trim());
  const footer = panel.at(-1) ?? '';
  const closable = dialogCloseHint(footer);
  if (panel.some(line => /^No tasks currently running/.test(line))) return { view: { kind: 'empty', closable }, panel, footer };
  if (!/\bx to stop\b/.test(footer)) {
    // A task's page cut short by the pane: since 2.1.322 a monitor's output box pushes the hints below a short one. The
    // page is still known by its title and status, and keeps its keys (x stops it, Esc closes it).
    return /^\S+ details$/.test(panel[0] ?? '') && /^Status:\s+\S/.test(panel[1] ?? '')
      ? { view: { kind: 'task', closable: true }, panel, footer } : undefined;
  }
  if (/↑\/↓ to (?:select|navigate)/.test(footer) && panel[0] === 'Background') {
    const active = /^(\d+) (?:active|shells?|monitors?|workflows?|tasks?)\b/.exec(panel[1] ?? '')?.[1];
    return { view: { kind: 'list', ...(active ? { active: Number(active) } : {}), closable }, panel, footer };
  }
  return { view: { kind: 'task', closable }, panel, footer };
}

function readBackgroundPanel(grid: CellGrid): { view: ClaudeBackgroundScreen; panel: string[]; footer: string } | undefined {
  if (gridBoxedBounds(grid)) return undefined;
  return readBackgroundPanelSlice(sliceGrid(grid, 0, grid.rows));
}

/** Stronger evidence for sending keys than the legacy panel classification. */
export function claudeBackgroundControls(grid: CellGrid) {
  const parsed = readBackgroundPanel(grid);
  if (!parsed) return undefined;
  const { view, panel, footer } = parsed;
  if (view.kind === 'empty') return panel[0] === 'Background' && panel[1] === 'No tasks currently running' && view.closable ? view : undefined;
  if (view.kind === 'task') {
    const commands = panel.slice(0, 6).flatMap(line => /^Command:\s+(\S.*)$/.exec(line)?.[1] ?? []);
    return commands.length === 1 && panel.slice(0, 4).some(line => /^Status:\s+running$/.test(line)) && /← to go back · x to stop/.test(footer)
      ? { ...view, command: commands[0]! } : undefined;
  }
  const rows = panel.slice(2, -1).flatMap(line => {
    const row = /^(?:(❯)\s+)?[⏺●◯○]\s+(\S.*?)\s{2,}running$/.exec(line);
    return row ? [{ label: row[2]!, selected: Boolean(row[1]) }] : [];
  });
  const selected = rows.filter(row => row.selected);
  return rows.length === view.active && selected.length === 1 && view.closable && /Enter to view/i.test(footer)
    ? { ...view, labels: rows.map(row => row.label), focus: selected[0]!.label } : undefined;
}
