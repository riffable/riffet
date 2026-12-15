import { redactSensitiveText } from './error-diagnostics.js';
import type { CellColor, CellGrid, CellStyle, TerminalSurfaceFrame } from './surface-grid.js';
import {
  BOX_CHARSETS,
  DEFAULT_STYLE,
  detectDrawnBoxes,
  isDefaultStyle,
  sameColor,
  sameStyle,
  type FormatSurfaceSceneOptions,
  type GenericSurfaceScene,
} from './surface-scene.js';
import {
  borderColumns,
  lastRowMatching,
  promptInputLeft,
  type SurfaceAnchor,
  type SurfaceComposer,
} from './surface.js';

export interface LocateBoxedPromptOptions {
  readonly promptGlyphs: readonly string[];
  readonly topBorder?: RegExp;
  readonly bottomBorder?: RegExp;
  readonly excludeRightScrollbar?: boolean;
  readonly maxHeight?: number;
  readonly anchor?: SurfaceAnchor;
}

const DEFAULT_RULE_BORDER = /^\s*[─━═]{8,}\s*$/;
const SCROLLBAR_GLYPH = /^[▁▂▃▄▅▆▇█▀░▒▓]$/;
const PRIVATE_KEY_BLOCK = /-----BEGIN[^\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END[^\r\n]*PRIVATE KEY-----|$)/g;
const MULTILINE_REDACTED = '[REDACTED: multiline credentials require the native editor]';

function redactLineSafe(line: string): string {
  const redacted = redactSensitiveText(line);
  if (redacted !== MULTILINE_REDACTED) return redacted;
  const field = line.match(/^(\s*(?:-\s*)?[\w.\-"']+\s*[:=][ \t]*).*$/);
  return field ? `${field[1]}[REDACTED]` : '[REDACTED]';
}

function redactBlockSafe(text: string): string {
  const withoutKeys = text.replace(PRIVATE_KEY_BLOCK, '[REDACTED]');
  return withoutKeys.split('\n').map(redactLineSafe).join('\n');
}

/**
 * Produces a compact, token-efficient, password-safe semantic snapshot suitable for
 * MCP `terminal_read({ mode: 'surface' })`.
 */
export function formatSurfaceSceneForAgent(
  scene: GenericSurfaceScene,
  frame: TerminalSurfaceFrame,
  options: FormatSurfaceSceneOptions = {},
): Record<string, unknown> {
  const base: Record<string, unknown> = {
    cols: scene.cols,
    rows: scene.rows,
    alternateScreen: scene.alternateScreen,
    passwordInput: scene.passwordInput,
    syncActive: scene.syncActive,
    paneDead: scene.paneDead,
    coverage: scene.coverage,
    ...(scene.surfaceEpoch !== undefined ? { surfaceEpoch: scene.surfaceEpoch } : {}),
    ...(scene.outputRevision !== undefined ? { outputRevision: scene.outputRevision } : {}),
    ...(scene.quietMs !== undefined ? { quietMs: scene.quietMs } : {}),
    ...(scene.modes !== undefined ? { modes: scene.modes } : {}),
    ...(scene.cursorVisualStyle !== undefined ? { cursorVisualStyle: scene.cursorVisualStyle } : {}),
    motion: scene.motion,
    busyHint: scene.passwordInput ? false : scene.busyHint,
  };

  if (scene.passwordInput) {
    return {
      ...base,
      handoffRequired: true,
    };
  }

  const maxChars = Math.max(128, options.maxChars ?? 4_000);
  const includeViewport = options.includeViewport ?? true;

  const focus: Record<string, unknown> = {
    kind: scene.focus.kind,
    focused: scene.focus.focused,
    cursorVisible: scene.focus.cursorVisible,
    cursorX: scene.focus.cursorX,
    cursorY: scene.focus.cursorY,
    ...(scene.focus.x !== undefined ? { x: scene.focus.x } : {}),
    ...(scene.focus.y !== undefined ? { y: scene.focus.y } : {}),
    ...(scene.focus.row !== undefined ? { row: scene.focus.row } : {}),
    ...(scene.focus.cursorVisualStyle !== undefined ? { cursorVisualStyle: scene.focus.cursorVisualStyle } : {}),
    ...(scene.focus.text !== undefined ? { text: redactLineSafe(scene.focus.text) } : {}),
  };

  const boxes = scene.boxes.map(box => ({
    left: box.left,
    right: box.right,
    top: box.top,
    bottom: box.bottom,
    kind: box.kind,
    ...(box.title !== undefined ? { title: redactLineSafe(box.title) } : {}),
    inner: box.inner,
  }));

  const choiceLists = scene.choiceLists.map(list => ({
    zone: list.zone,
    ...(list.selectedIndex !== undefined ? { selectedIndex: list.selectedIndex } : {}),
    items: list.items.map(item => ({
      index: item.index,
      row: item.row,
      text: redactLineSafe(item.text),
      selected: item.selected,
      ...(item.checked !== undefined ? { checked: item.checked } : {}),
      kind: item.kind,
      ...(item.focusStyle !== undefined ? { focusStyle: item.focusStyle } : {}),
    })),
  }));

  const out: Record<string, unknown> = {
    ...base,
    focus,
    boxes,
    choiceLists,
  };

  if (includeViewport) {
    const lines: string[] = [];
    for (let y = 0; y < frame.grid.rows; y++) {
      lines.push((frame.grid.rowText(y) ?? '').trimEnd());
    }
    while (lines.length > 0 && lines.at(-1) === '') lines.pop();
    const redactedViewport = redactBlockSafe(lines.join('\n'));
    if (redactedViewport.length > maxChars) {
      out.viewport = redactedViewport.slice(-maxChars);
      out.viewportTruncated = true;
    } else {
      out.viewport = redactedViewport;
      out.viewportTruncated = false;
    }
  }

  return out;
}

function isUntouchedTranscriptRow(grid: CellGrid, y: number, anchor?: SurfaceAnchor): boolean {
  if (!anchor?.transcriptRows?.length || anchor.cols !== grid.cols || anchor.rows !== grid.rows) {
    return false;
  }
  const rowId = grid.row(y)?.rowId;
  if (typeof rowId !== 'string' || rowId.length === 0) return false;
  const text = (grid.rowText(y) ?? '').trimEnd();
  return anchor.transcriptRows.some(row => row.rowId === rowId && row.text === text);
}

function matchPromptGlyph(
  grid: CellGrid,
  y: number,
  innerLeft: number,
  innerRight: number,
  glyphs: readonly string[],
): number {
  for (let x = innerLeft; x < innerRight; x++) {
    const cell = grid.cell(x, y);
    if (!cell || cell.continuation) continue;
    if (!cell.char.trim()) continue;
    for (const glyph of glyphs) {
      if (cell.char === glyph) return x;
    }
    return -1;
  }
  return -1;
}

function hasRightScrollbar(grid: CellGrid, top: number, bottom: number, innerRight: number): boolean {
  for (let y = top; y < bottom; y++) {
    if (innerRight >= 2) {
      const bar = grid.cell(innerRight - 2, y)?.char ?? '';
      const pad = grid.cell(innerRight - 1, y)?.char ?? '';
      if (SCROLLBAR_GLYPH.test(bar) && !pad.trim()) return true;
    }
    if (innerRight >= 1) {
      const edge = grid.cell(innerRight - 1, y)?.char ?? '';
      if (SCROLLBAR_GLYPH.test(edge)) return true;
    }
  }
  return false;
}

function buildBoxedCandidate(
  grid: CellGrid,
  zoneLeft: number,
  zoneRight: number,
  top: number,
  bottom: number,
  innerLeft: number,
  innerRight: number,
  options: LocateBoxedPromptOptions,
): SurfaceComposer | undefined {
  const promptRow = top + 1;
  if (promptRow >= bottom) return undefined;
  if (isUntouchedTranscriptRow(grid, promptRow, options.anchor)) return undefined;
  const promptX = matchPromptGlyph(grid, promptRow, innerLeft, innerRight, options.promptGlyphs);
  if (promptX < 0) return undefined;
  const inputLeft = promptInputLeft(grid, promptRow, promptX, innerRight);
  if (inputLeft === undefined) return undefined;

  let inputRight = innerRight;
  if (options.excludeRightScrollbar && hasRightScrollbar(grid, promptRow, bottom, innerRight)) {
    const padChar = innerRight >= 2 ? (grid.cell(innerRight - 1, promptRow)?.char ?? '') : '';
    const candidateRight = !padChar.trim() && innerRight - 2 > inputLeft
      ? innerRight - 2
      : innerRight - 1 > inputLeft
        ? innerRight - 1
        : innerRight;
    inputRight = candidateRight;
  }

  return {
    left: zoneLeft,
    right: zoneRight,
    top,
    bottom: bottom + 1,
    input: { left: inputLeft, right: inputRight, top: promptRow, bottom },
    continuationLeft: inputLeft,
    hint: { x: inputLeft, y: promptRow },
  };
}

/**
 * Reusable locator for boxed or horizontal-rule-framed TUI prompts (`╭─╮│╰─╯`, `┌─┐│└─┘`,
 * `╔═╗║╚═╝`, `┏━┓┃┗━┛`, or custom `topBorder`/`bottomBorder` rules).
 */
export function locateBoxedPrompt(
  grid: CellGrid,
  options: LocateBoxedPromptOptions,
): SurfaceComposer | undefined {
  if (options.promptGlyphs.length === 0 || grid.rows < 3 || grid.cols < 3) return undefined;
  const maxHeight = options.maxHeight ?? Math.max(12, Math.floor(grid.rows * 0.6));
  const candidates: SurfaceComposer[] = [];

  if (options.topBorder || options.bottomBorder) {
    const topPattern = options.topBorder ?? DEFAULT_RULE_BORDER;
    const bottomPattern = options.bottomBorder ?? DEFAULT_RULE_BORDER;
    let searchBefore = grid.rows;
    while (searchBefore >= 3) {
      const bottom = lastRowMatching(grid, bottomPattern, searchBefore);
      if (bottom < 2) break;
      searchBefore = bottom;
      const top = lastRowMatching(grid, topPattern, bottom);
      if (top < 0 || bottom - top < 2 || bottom - top + 1 > maxHeight) continue;

      let matchedBox: SurfaceComposer | undefined;
      for (const spec of BOX_CHARSETS) {
        const topCols = borderColumns(grid, top, spec.tl, spec.tr);
        const bottomCols = borderColumns(grid, bottom, spec.bl, spec.br);
        if (!topCols || !bottomCols || topCols.left !== bottomCols.left || topCols.right !== bottomCols.right) {
          continue;
        }
        let wallsOk = true;
        for (let y = top + 1; y < bottom; y++) {
          const leftCh = grid.cell(topCols.left, y)?.char ?? '';
          const rightCh = grid.cell(topCols.right, y)?.char ?? '';
          if (!spec.v.has(leftCh) || !spec.v.has(rightCh)) {
            wallsOk = false;
            break;
          }
        }
        if (!wallsOk) continue;
        matchedBox = buildBoxedCandidate(
          grid,
          topCols.left,
          topCols.right + 1,
          top,
          bottom,
          topCols.left + 1,
          topCols.right,
          options,
        );
        if (matchedBox) break;
      }

      if (!matchedBox) {
        matchedBox = buildBoxedCandidate(grid, 0, grid.cols, top, bottom, 0, grid.cols, options);
      }
      if (matchedBox) candidates.push(matchedBox);
    }
  } else {
    const drawn = detectDrawnBoxes(grid);
    for (let i = drawn.length - 1; i >= 0; i--) {
      const box = drawn[i]!;
      if (box.bottom - box.top > maxHeight) continue;
      const candidate = buildBoxedCandidate(
        grid,
        box.left,
        box.right,
        box.top,
        box.bottom - 1,
        box.inner.left,
        box.inner.right,
        options,
      );
      if (candidate) candidates.push(candidate);
    }
    if (candidates.length === 0) {
      let searchBefore = grid.rows;
      while (searchBefore >= 3) {
        const bottom = lastRowMatching(grid, DEFAULT_RULE_BORDER, searchBefore);
        if (bottom < 2) break;
        searchBefore = bottom;
        const top = lastRowMatching(grid, DEFAULT_RULE_BORDER, bottom);
        if (top < 0 || bottom - top < 2 || bottom - top + 1 > maxHeight) continue;
        const candidate = buildBoxedCandidate(grid, 0, grid.cols, top, bottom, 0, grid.cols, options);
        if (candidate) candidates.push(candidate);
      }
    }
  }

  if (candidates.length === 0) return undefined;
  const anchor = options.anchor;
  if (anchor && anchor.cols === grid.cols && anchor.rows === grid.rows && candidates.length > 1) {
    let best = candidates[0]!;
    let bestDist = Math.abs(best.top - anchor.composer.top);
    for (let i = 1; i < candidates.length; i++) {
      const dist = Math.abs(candidates[i]!.top - anchor.composer.top);
      if (dist < bestDist) {
        best = candidates[i]!;
        bestDist = dist;
      }
    }
    return best;
  }
  return candidates[0];
}

function colorSgrCode(color: CellColor, isBg: boolean): string {
  if (color === 'default') return isBg ? '49' : '39';
  if (color.kind === 'indexed') {
    const v = color.value;
    if (v >= 0 && v <= 7) return String((isBg ? 40 : 30) + v);
    if (v >= 8 && v <= 15) return String((isBg ? 100 : 90) + (v - 8));
    return `${isBg ? 48 : 38};5;${v}`;
  }
  return `${isBg ? 48 : 38};2;${color.r};${color.g};${color.b}`;
}

function styleCodesFromDefault(style: CellStyle): string[] {
  const codes: string[] = [];
  if (style.bold) codes.push('1');
  if (style.dim) codes.push('2');
  if (style.underline) codes.push('4');
  if (style.inverse) codes.push('7');
  if (style.fg !== 'default') codes.push(colorSgrCode(style.fg, false));
  if (style.bg !== 'default') codes.push(colorSgrCode(style.bg, true));
  return codes;
}

function encodeSgrTransition(prev: CellStyle, next: CellStyle): string {
  if (sameStyle(prev, next)) return '';
  if (isDefaultStyle(next)) return '\x1b[0m';

  const delta: string[] = [];
  if ((prev.bold && !next.bold) || (prev.dim && !next.dim)) {
    delta.push('22');
    if (next.bold) delta.push('1');
    if (next.dim) delta.push('2');
  } else {
    if (!prev.bold && next.bold) delta.push('1');
    if (!prev.dim && next.dim) delta.push('2');
  }
  if (prev.underline !== next.underline) delta.push(next.underline ? '4' : '24');
  if (prev.inverse !== next.inverse) delta.push(next.inverse ? '7' : '27');
  if (!sameColor(prev.fg, next.fg)) delta.push(colorSgrCode(next.fg, false));
  if (!sameColor(prev.bg, next.bg)) delta.push(colorSgrCode(next.bg, true));

  const deltaSeq = `\x1b[${delta.join(';')}m`;
  if (isDefaultStyle(prev)) return deltaSeq;
  const resetSeq = `\x1b[0;${styleCodesFromDefault(next).join(';')}m`;
  return resetSeq.length < deltaSeq.length ? resetSeq : deltaSeq;
}

/**
 * Losslessly encodes each `CellGrid` row's text + `styledRuns(y)` into minimal ANSI SGR lines
 * (`\x1b[...m`) when `grid.styleAvailable` is true, or plain `rowText(y)` when false.
 */
export function serializeGridRowsWithSgr(grid: CellGrid): string[] {
  const lines: string[] = [];
  for (let y = 0; y < grid.rows; y++) {
    const plain = grid.rowText(y) ?? '';
    if (!grid.styleAvailable) {
      lines.push(plain);
      continue;
    }
    const runs = grid.styledRuns(y);
    let lastNonDefaultEnd = 0;
    for (const run of runs) {
      if (!isDefaultStyle(run.style)) {
        lastNonDefaultEnd = Math.max(lastNonDefaultEnd, Math.min(grid.cols, run.end));
      }
    }
    if (lastNonDefaultEnd === 0) {
      lines.push(plain);
      continue;
    }

    let textEndCol = 0;
    let plainChars = 0;
    while (textEndCol < grid.cols && plainChars < plain.length) {
      const cell = grid.cell(textEndCol, y);
      if (!cell) break;
      if (cell.continuation) {
        textEndCol += 1;
        continue;
      }
      plainChars += cell.char.length;
      textEndCol += cell.width === 2 ? 2 : 1;
    }
    const emitEnd = Math.min(grid.cols, Math.max(textEndCol, lastNonDefaultEnd));

    let out = '';
    let pen: CellStyle = DEFAULT_STYLE;
    for (let x = 0; x < emitEnd;) {
      const cell = grid.cell(x, y);
      if (!cell) break;
      if (cell.continuation) {
        x += 1;
        continue;
      }
      if (!sameStyle(pen, cell.style)) {
        out += encodeSgrTransition(pen, cell.style);
        pen = cell.style;
      }
      out += cell.char;
      x += cell.width === 2 ? 2 : 1;
    }
    if (!isDefaultStyle(pen)) {
      out += '\x1b[0m';
    }
    lines.push(out);
  }
  return lines;
}
