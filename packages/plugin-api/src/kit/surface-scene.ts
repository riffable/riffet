import { findBackgroundBands } from './surface-geometry.js';
import type {
  CellColor,
  CellGrid,
  CellStyle,
  TerminalSurfaceFrame,
  TerminalSurfaceModes,
} from './surface-grid.js';
import type { SurfaceZone } from './surface.js';

export type SurfaceBoxKind = 'single' | 'rounded' | 'double' | 'heavy' | 'background_band';

export interface SurfaceBox extends SurfaceZone {
  readonly kind: SurfaceBoxKind;
  readonly title?: string;
  readonly inner: SurfaceZone;
}

export type SurfaceChoiceKind = 'numbered' | 'cursor_prefixed' | 'checkbox' | 'styled_menu';
export type SurfaceChoiceFocusStyle = 'cursor_prefix' | 'inverse' | 'bold' | 'none';

export interface SurfaceChoiceItem {
  readonly index: number;
  readonly row: number;
  readonly text: string;
  readonly selected: boolean;
  readonly checked?: boolean;
  readonly kind: SurfaceChoiceKind;
  readonly focusStyle?: SurfaceChoiceFocusStyle;
}

export interface SurfaceChoiceList {
  readonly zone: SurfaceZone;
  readonly items: readonly SurfaceChoiceItem[];
  readonly selectedIndex?: number;
}

export interface SurfaceFocusInfo {
  readonly kind: 'hardware' | 'software_inverse' | 'highlighted_row' | 'none';
  readonly x?: number;
  readonly y?: number;
  readonly row?: number;
  readonly text?: string;
  readonly cursorVisible: boolean;
  readonly cursorX: number;
  readonly cursorY: number;
  readonly cursorVisualStyle?: TerminalSurfaceFrame['cursorVisualStyle'];
  readonly focused: boolean;
}

export type SurfaceMotionKind =
  | 'unchanged'
  | 'in_place_update'
  | 'scroll_append'
  | 'full_redraw'
  | 'unknown';

export interface SurfaceMotionSummary {
  readonly kind: SurfaceMotionKind;
  readonly dirtyRows: readonly number[];
  readonly appendedRowIds: readonly string[];
}

export interface GenericSurfaceScene {
  readonly cols: number;
  readonly rows: number;
  readonly alternateScreen: boolean;
  readonly passwordInput: boolean;
  readonly syncActive: boolean;
  readonly paneDead: boolean;
  readonly surfaceEpoch?: number;
  readonly outputRevision?: number;
  readonly quietMs?: number;
  readonly coverage: TerminalSurfaceFrame['coverage'];
  readonly modes?: TerminalSurfaceModes;
  readonly cursorVisualStyle?: TerminalSurfaceFrame['cursorVisualStyle'];
  readonly focus: SurfaceFocusInfo;
  readonly boxes: readonly SurfaceBox[];
  readonly choiceLists: readonly SurfaceChoiceList[];
  readonly motion: SurfaceMotionSummary;
  readonly busyHint: boolean;
}

export interface FormatSurfaceSceneOptions {
  readonly maxChars?: number;
  readonly includeViewport?: boolean;
}

export interface BoxCharset {
  readonly kind: Exclude<SurfaceBoxKind, 'background_band'>;
  readonly tl: string;
  readonly tr: string;
  readonly bl: string;
  readonly br: string;
  readonly h: ReadonlySet<string>;
  readonly v: ReadonlySet<string>;
}

export const BOX_CHARSETS: readonly BoxCharset[] = [
  {
    kind: 'single',
    tl: '┌',
    tr: '┐',
    bl: '└',
    br: '┘',
    h: new Set(['─', '┬', '┴', '┼']),
    v: new Set(['│', '├', '┤', '┼']),
  },
  {
    kind: 'rounded',
    tl: '╭',
    tr: '╮',
    bl: '╰',
    br: '╯',
    h: new Set(['─', '┬', '┴', '┼']),
    v: new Set(['│', '├', '┤', '┼']),
  },
  {
    kind: 'double',
    tl: '╔',
    tr: '╗',
    bl: '╚',
    br: '╝',
    h: new Set(['═', '╦', '╩', '╬']),
    v: new Set(['║', '╠', '╣', '╬']),
  },
  {
    kind: 'heavy',
    tl: '┏',
    tr: '┓',
    bl: '┗',
    br: '┛',
    h: new Set(['━', '┳', '┻', '╋']),
    v: new Set(['┃', '┣', '┫', '╋']),
  },
];

const BOX_BY_TL = new Map<string, BoxCharset>(BOX_CHARSETS.map(spec => [spec.tl, spec]));
const PURE_BORDER_LINE = /^[─━═┄┅┈┉╭╮╰╯┌┐└┘╔╗╚╝┏┓┗┛\-]+$/;
const SPINNER_ROW = /^\s*[\u2801-\u28ff◐◓◑◒◴◷◶◵◰◳◲◱]\s+\S/;
const CHECKBOX_CHOICE = /^(?:([❯›>▸▶])\s+)?(\[([ xX✓✔])\]|([☒☑☐]))\s+(\S.*)$/;
const NUMBERED_CHOICE = /^(?:([❯›>▸▶])\s+)?(\d{1,2})[.)]\s+(\S.*)$/;
const CURSOR_CHOICE = /^([❯›>▸▶])\s+(\S.*)$/;
const FOOTER_HINT_LINE = /(?:↑\/↓|\benter\s+(?:to\s+)?(?:confirm|select|toggle|submit)\b|\besc\s+(?:to\s+)?(?:cancel|close)\b)/i;
export const DEFAULT_STYLE: CellStyle = Object.freeze({
  fg: 'default',
  bg: 'default',
  dim: false,
  bold: false,
  inverse: false,
  underline: false,
});

export function sameColor(a: CellColor, b: CellColor): boolean {
  if (a === b) return true;
  if (a === 'default' || b === 'default') return false;
  if (a.kind === 'indexed') return b.kind === 'indexed' && a.value === b.value;
  return b.kind === 'rgb' && a.r === b.r && a.g === b.g && a.b === b.b;
}

export function sameStyle(a: CellStyle, b: CellStyle): boolean {
  return a === b || (
    a.dim === b.dim
    && a.bold === b.bold
    && a.inverse === b.inverse
    && a.underline === b.underline
    && sameColor(a.fg, b.fg)
    && sameColor(a.bg, b.bg)
  );
}

export function isDefaultStyle(style: CellStyle): boolean {
  return sameStyle(style, DEFAULT_STYLE);
}

function sameZone(a: SurfaceZone, b: SurfaceZone): boolean {
  return a.left === b.left && a.right === b.right && a.top === b.top && a.bottom === b.bottom;
}

function readRowSliceText(grid: CellGrid, y: number, left: number, right: number): string {
  if (left === 0 && right === grid.cols) return (grid.rowText(y) ?? '').trimEnd();
  let out = '';
  for (let x = left; x < right; x++) {
    const cell = grid.cell(x, y);
    if (!cell || cell.continuation) continue;
    out += cell.char;
  }
  return out.trimEnd();
}

function extractBorderTitle(grid: CellGrid, y: number, left: number, right: number, hChars: ReadonlySet<string>): string | undefined {
  let start = left + 1;
  let end = right;
  while (start < end) {
    const ch = grid.cell(start, y)?.char ?? '';
    if (ch && !hChars.has(ch) && ch.trim().length > 0) break;
    start += 1;
  }
  while (end > start) {
    const ch = grid.cell(end - 1, y)?.char ?? '';
    if (ch && !hChars.has(ch) && ch.trim().length > 0) break;
    end -= 1;
  }
  if (start >= end) return undefined;
  let title = '';
  for (let x = start; x < end; x++) {
    const cell = grid.cell(x, y);
    if (!cell || cell.continuation) continue;
    title += cell.char;
  }
  const cleaned = title.trim();
  if (!cleaned || PURE_BORDER_LINE.test(cleaned)) return undefined;
  return cleaned;
}

function isHorizontalEdgeValid(grid: CellGrid, y: number, left: number, right: number, hChars: ReadonlySet<string>): boolean {
  const innerSpan = right - left - 1;
  if (innerSpan <= 0) return false;
  let borderCount = 0;
  for (let x = left + 1; x < right; x++) {
    const ch = grid.cell(x, y)?.char ?? '';
    if (hChars.has(ch)) borderCount += 1;
  }
  if (innerSpan <= 2) return borderCount === innerSpan;
  return borderCount >= Math.max(1, Math.floor(innerSpan * 0.25));
}

export function detectDrawnBoxes(grid: CellGrid): SurfaceBox[] {
  const boxes: SurfaceBox[] = [];
  if (grid.cols < 3 || grid.rows < 3) return boxes;
  for (let top = 0; top <= grid.rows - 3; top++) {
    for (let left = 0; left <= grid.cols - 3; left++) {
      const ch = grid.cell(left, top)?.char;
      if (!ch) continue;
      const spec = BOX_BY_TL.get(ch);
      if (!spec) continue;
      for (let rightCol = left + 2; rightCol < grid.cols; rightCol++) {
        if (grid.cell(rightCol, top)?.char !== spec.tr) continue;
        if (!isHorizontalEdgeValid(grid, top, left, rightCol, spec.h)) continue;
        let y = top + 1;
        while (y < grid.rows - 1) {
          const leftCh = grid.cell(left, y)?.char ?? '';
          const rightCh = grid.cell(rightCol, y)?.char ?? '';
          if (!spec.v.has(leftCh) || !spec.v.has(rightCh)) break;
          y += 1;
        }
        const bottomRow = y;
        if (bottomRow <= top + 1 || bottomRow >= grid.rows) continue;
        if (grid.cell(left, bottomRow)?.char !== spec.bl || grid.cell(rightCol, bottomRow)?.char !== spec.br) {
          continue;
        }
        if (!isHorizontalEdgeValid(grid, bottomRow, left, rightCol, spec.h)) continue;
        const title = extractBorderTitle(grid, top, left, rightCol, spec.h);
        boxes.push({
          left,
          right: rightCol + 1,
          top,
          bottom: bottomRow + 1,
          kind: spec.kind,
          ...(title ? { title } : {}),
          inner: { left: left + 1, right: rightCol, top: top + 1, bottom: bottomRow },
        });
        break;
      }
    }
  }
  return boxes;
}

function detectBoxes(grid: CellGrid): SurfaceBox[] {
  const drawn = detectDrawnBoxes(grid);
  const bands = findBackgroundBands(grid);
  const boxes: SurfaceBox[] = [...drawn];
  for (const band of bands) {
    const bandZone: SurfaceZone = {
      left: band.left,
      right: band.right,
      top: band.top,
      bottom: band.bottom,
    };
    const duplicate = drawn.some(box => sameZone(box, bandZone) || sameZone(box.inner, bandZone));
    if (duplicate) continue;
    boxes.push({
      ...bandZone,
      kind: 'background_band',
      inner: bandZone,
    });
  }
  boxes.sort((a, b) => (a.top - b.top) || (a.left - b.left) || (a.bottom - b.bottom));
  return boxes;
}

interface ScannedRow {
  readonly y: number;
  readonly raw: string;
  readonly trimmed: string;
  readonly firstCol: number;
  readonly hasInverse: boolean;
  readonly hasBold: boolean;
  readonly checkbox?: { readonly cursor: boolean; readonly checked: boolean; readonly text: string };
  readonly numbered?: { readonly cursor: boolean; readonly num: number; readonly text: string };
  readonly cursor?: { readonly markerCol: number; readonly labelCol: number; readonly text: string };
}

function scanRowInRange(grid: CellGrid, y: number, left: number, right: number): ScannedRow | undefined {
  const raw = readRowSliceText(grid, y, left, right);
  const trimmed = raw.trim();
  if (!trimmed || PURE_BORDER_LINE.test(trimmed)) return undefined;

  let firstCol = -1;
  let nonSpaceCells = 0;
  let boldCells = 0;
  let inverseNonSpace = 0;
  let maxInverseSpan = 0;

  if (grid.styleAvailable) {
    for (const run of grid.styledRuns(y)) {
      if (!run.style.inverse) continue;
      const start = Math.max(left, run.start);
      const end = Math.min(right, run.end);
      if (end > start) maxInverseSpan = Math.max(maxInverseSpan, end - start);
    }
  }

  for (let x = left; x < right; x++) {
    const cell = grid.cell(x, y);
    if (!cell || cell.continuation) continue;
    if (cell.char.trim().length === 0) continue;
    if (firstCol < 0) firstCol = x;
    nonSpaceCells += 1;
    if (grid.styleAvailable) {
      if (cell.style.bold && !cell.style.dim) boldCells += 1;
      if (cell.style.inverse) inverseNonSpace += 1;
    }
  }
  if (firstCol < 0) return undefined;

  const hasInverse = grid.styleAvailable && maxInverseSpan >= 2 && inverseNonSpace > 0;
  const hasBold = grid.styleAvailable && nonSpaceCells > 0 && boldCells >= Math.ceil(nonSpaceCells * 0.6);

  const cb = CHECKBOX_CHOICE.exec(trimmed);
  if (cb) {
    const bracketChar = cb[3];
    const glyphChar = cb[4];
    const checked = (bracketChar !== undefined && bracketChar !== ' ')
      || glyphChar === '☒'
      || glyphChar === '☑';
    return {
      y,
      raw,
      trimmed,
      firstCol,
      hasInverse,
      hasBold,
      checkbox: { cursor: Boolean(cb[1]), checked, text: cb[5]!.trim() },
    };
  }

  const num = NUMBERED_CHOICE.exec(trimmed);
  if (num) {
    return {
      y,
      raw,
      trimmed,
      firstCol,
      hasInverse,
      hasBold,
      numbered: { cursor: Boolean(num[1]), num: Number(num[2]), text: num[3]!.trim() },
    };
  }

  const cur = CURSOR_CHOICE.exec(trimmed);
  if (cur) {
    let labelCol = firstCol + 1;
    while (labelCol < right) {
      const ch = grid.cell(labelCol, y)?.char ?? '';
      if (ch.trim().length > 0) break;
      labelCol += 1;
    }
    return {
      y,
      raw,
      trimmed,
      firstCol,
      hasInverse,
      hasBold,
      cursor: { markerCol: firstCol, labelCol, text: cur[2]!.trim() },
    };
  }

  return { y, raw, trimmed, firstCol, hasInverse, hasBold };
}

function buildChoiceList(
  zone: SurfaceZone,
  items: readonly SurfaceChoiceItem[],
): SurfaceChoiceList {
  const selected = items.find(item => item.selected);
  return {
    zone,
    items,
    ...(selected !== undefined ? { selectedIndex: selected.index } : {}),
  };
}

function detectChoiceListsInZone(
  grid: CellGrid,
  zone: SurfaceZone,
  claimedRows: Set<number>,
  insideBox: boolean,
): SurfaceChoiceList[] {
  const lists: SurfaceChoiceList[] = [];
  const scannedByRow = new Map<number, ScannedRow>();
  for (let y = zone.top; y < zone.bottom; y++) {
    if (claimedRows.has(y)) continue;
    const row = scanRowInRange(grid, y, zone.left, zone.right);
    if (row) scannedByRow.set(y, row);
  }

  const localClaimed = new Set<number>();
  const isAvailable = (y: number) => scannedByRow.has(y) && !localClaimed.has(y) && !claimedRows.has(y);

  // 1. Checkbox choice lists.
  for (let y = zone.top; y < zone.bottom; y++) {
    if (!isAvailable(y)) continue;
    const first = scannedByRow.get(y)!;
    if (!first.checkbox) continue;
    const group: ScannedRow[] = [first];
    let cur = y + 1;
    while (cur < zone.bottom && isAvailable(cur) && scannedByRow.get(cur)!.checkbox) {
      group.push(scannedByRow.get(cur)!);
      cur += 1;
    }
    const items: SurfaceChoiceItem[] = group.map((entry, index) => {
      const cb = entry.checkbox!;
      const selected = cb.cursor || entry.hasInverse;
      const focusStyle: SurfaceChoiceFocusStyle | undefined = entry.hasInverse
        ? 'inverse'
        : cb.cursor
          ? 'cursor_prefix'
          : entry.hasBold && selected
            ? 'bold'
            : undefined;
      return {
        index,
        row: entry.y,
        text: cb.text,
        selected,
        checked: cb.checked,
        kind: 'checkbox',
        ...(focusStyle ? { focusStyle } : {}),
      };
    });
    for (const entry of group) {
      localClaimed.add(entry.y);
      claimedRows.add(entry.y);
    }
    lists.push(buildChoiceList(
      { left: zone.left, right: zone.right, top: group[0]!.y, bottom: group.at(-1)!.y + 1 },
      items,
    ));
  }

  // 2. Numbered choice lists (>= 2 contiguous strictly increasing items).
  for (let y = zone.top; y < zone.bottom; y++) {
    if (!isAvailable(y)) continue;
    const first = scannedByRow.get(y)!;
    if (!first.numbered) continue;
    const group: ScannedRow[] = [first];
    let cur = y + 1;
    while (cur < zone.bottom && isAvailable(cur)) {
      const candidate = scannedByRow.get(cur)!;
      if (!candidate.numbered || candidate.numbered.num <= group.at(-1)!.numbered!.num) break;
      if (candidate.numbered.num - group.at(-1)!.numbered!.num > 2) break;
      group.push(candidate);
      cur += 1;
    }
    if (group.length < 2) continue;
    const items: SurfaceChoiceItem[] = group.map((entry, index) => {
      const num = entry.numbered!;
      const selected = num.cursor || entry.hasInverse;
      const focusStyle: SurfaceChoiceFocusStyle | undefined = entry.hasInverse
        ? 'inverse'
        : num.cursor
          ? 'cursor_prefix'
          : undefined;
      return {
        index,
        row: entry.y,
        text: num.text,
        selected,
        kind: 'numbered',
        ...(focusStyle ? { focusStyle } : {}),
      };
    });
    for (const entry of group) {
      localClaimed.add(entry.y);
      claimedRows.add(entry.y);
    }
    lists.push(buildChoiceList(
      { left: zone.left, right: zone.right, top: group[0]!.y, bottom: group.at(-1)!.y + 1 },
      items,
    ));
  }

  // 3. Cursor-prefixed choice lists (`❯ Option A` + aligned siblings).
  for (let y = zone.top; y < zone.bottom; y++) {
    if (!isAvailable(y)) continue;
    const anchor = scannedByRow.get(y)!;
    if (!anchor.cursor) continue;
    const { markerCol, labelCol } = anchor.cursor;
    const matchesSibling = (row: ScannedRow): boolean => {
      if (FOOTER_HINT_LINE.test(row.trimmed)) return false;
      if (row.cursor) return Math.abs(row.cursor.markerCol - markerCol) <= 1;
      return Math.abs(row.firstCol - labelCol) <= 1 && row.trimmed.length <= 80;
    };
    const group: ScannedRow[] = [anchor];
    for (let up = y - 1; up >= zone.top && isAvailable(up); up--) {
      const candidate = scannedByRow.get(up)!;
      if (!matchesSibling(candidate)) break;
      group.unshift(candidate);
    }
    for (let down = y + 1; down < zone.bottom && isAvailable(down); down++) {
      const candidate = scannedByRow.get(down)!;
      if (!matchesSibling(candidate)) break;
      group.push(candidate);
    }
    if (group.length < 2) continue;
    const items: SurfaceChoiceItem[] = group.map((entry, index) => {
      const selected = Boolean(entry.cursor) || entry.hasInverse;
      const focusStyle: SurfaceChoiceFocusStyle | undefined = entry.hasInverse
        ? 'inverse'
        : entry.cursor
          ? 'cursor_prefix'
          : undefined;
      return {
        index,
        row: entry.y,
        text: entry.cursor ? entry.cursor.text : entry.trimmed,
        selected,
        kind: 'cursor_prefixed',
        ...(focusStyle ? { focusStyle } : {}),
      };
    });
    for (const entry of group) {
      localClaimed.add(entry.y);
      claimedRows.add(entry.y);
    }
    lists.push(buildChoiceList(
      { left: zone.left, right: zone.right, top: group[0]!.y, bottom: group.at(-1)!.y + 1 },
      items,
    ));
  }

  // 4. Styled (inverse or bold) menu blocks.
  if (grid.styleAvailable) {
    let y = zone.top;
    while (y < zone.bottom) {
      if (!isAvailable(y)) {
        y += 1;
        continue;
      }
      const first = scannedByRow.get(y)!;
      if (FOOTER_HINT_LINE.test(first.trimmed)) {
        y += 1;
        continue;
      }
      const group: ScannedRow[] = [first];
      let cur = y + 1;
      while (cur < zone.bottom && isAvailable(cur)) {
        const candidate = scannedByRow.get(cur)!;
        if (FOOTER_HINT_LINE.test(candidate.trimmed)) break;
        if (Math.abs(candidate.firstCol - first.firstCol) > 1) break;
        group.push(candidate);
        cur += 1;
      }
      y = cur;
      if (group.length < 2) continue;

      const inverseCount = group.filter(row => row.hasInverse).length;
      const boldCount = group.filter(row => row.hasBold).length;
      const useInverse = inverseCount >= 1 && inverseCount < group.length;
      const useBold = !useInverse
        && boldCount >= 1
        && boldCount < group.length
        && (insideBox || group.length >= 3)
        && group.every(row => row.trimmed.length <= 60 && !row.trimmed.endsWith(':'));
      if (!useInverse && !useBold) continue;

      const items: SurfaceChoiceItem[] = group.map((entry, index) => {
        const selected = useInverse ? entry.hasInverse : entry.hasBold;
        const focusStyle: SurfaceChoiceFocusStyle | undefined = selected
          ? (useInverse ? 'inverse' : 'bold')
          : undefined;
        return {
          index,
          row: entry.y,
          text: entry.trimmed,
          selected,
          kind: 'styled_menu',
          ...(focusStyle ? { focusStyle } : {}),
        };
      });
      for (const entry of group) {
        localClaimed.add(entry.y);
        claimedRows.add(entry.y);
      }
      lists.push(buildChoiceList(
        { left: zone.left, right: zone.right, top: group[0]!.y, bottom: group.at(-1)!.y + 1 },
        items,
      ));
    }
  }

  return lists;
}

function detectChoiceLists(grid: CellGrid, boxes: readonly SurfaceBox[]): SurfaceChoiceList[] {
  const claimedRows = new Set<number>();
  const lists: SurfaceChoiceList[] = [];
  // Scan innermost boxes first so bordered menus strip outer box walls cleanly.
  const sortedBoxes = [...boxes].sort((a, b) => {
    const areaA = (a.right - a.left) * (a.bottom - a.top);
    const areaB = (b.right - b.left) * (b.bottom - b.top);
    return areaA - areaB;
  });
  for (const box of sortedBoxes) {
    lists.push(...detectChoiceListsInZone(grid, box.inner, claimedRows, true));
  }
  lists.push(
    ...detectChoiceListsInZone(grid, { left: 0, right: grid.cols, top: 0, bottom: grid.rows }, claimedRows, false),
  );
  lists.sort((a, b) => (a.zone.top - b.zone.top) || (a.zone.left - b.zone.left));
  return lists;
}

function resolveFocus(
  frame: TerminalSurfaceFrame,
  choiceLists: readonly SurfaceChoiceList[],
): SurfaceFocusInfo {
  const { grid, cursorVisible, cursorX, cursorY, cursorVisualStyle } = frame;
  const base = {
    cursorVisible,
    cursorX,
    cursorY,
    ...(cursorVisualStyle !== undefined ? { cursorVisualStyle } : {}),
  };

  if (
    cursorVisible
    && Number.isInteger(cursorX)
    && Number.isInteger(cursorY)
    && cursorY >= 0
    && cursorY < frame.rows
    && cursorX >= 0
    && cursorX <= frame.cols
  ) {
    const text = frame.passwordInput ? undefined : (grid.rowText(cursorY) ?? '').trim();
    return {
      ...base,
      kind: 'hardware',
      x: cursorX,
      y: cursorY,
      row: cursorY,
      ...(text ? { text } : {}),
      focused: cursorVisualStyle !== 'block_hollow',
    };
  }

  if (grid.styleAvailable) {
    const singleCellCursors: Array<{ x: number; y: number }> = [];
    const highlightedRows: Array<{ x: number; y: number; text: string }> = [];

    for (let y = 0; y < grid.rows; y++) {
      const runs = grid.styledRuns(y);
      let rowHasMultiInverse = false;
      let multiStart = -1;
      for (const run of runs) {
        if (!run.style.inverse) continue;
        if (run.end - run.start >= 2) {
          const slice = readRowSliceText(grid, y, run.start, Math.min(grid.cols, run.end)).trim();
          if (slice.length > 0) {
            rowHasMultiInverse = true;
            if (multiStart < 0) multiStart = run.start;
          }
        }
      }
      if (rowHasMultiInverse) {
        const text = (grid.rowText(y) ?? '').trim();
        if (text) highlightedRows.push({ x: multiStart, y, text });
        continue;
      }
      for (const run of runs) {
        if (!run.style.inverse) continue;
        if (run.end - run.start === 1 && grid.cell(run.start, y)?.width === 1) {
          singleCellCursors.push({ x: run.start, y });
        }
      }
    }

    if (singleCellCursors.length === 1) {
      const point = singleCellCursors[0]!;
      const text = frame.passwordInput ? undefined : (grid.rowText(point.y) ?? '').trim();
      return {
        ...base,
        kind: 'software_inverse',
        x: point.x,
        y: point.y,
        row: point.y,
        ...(text ? { text } : {}),
        focused: true,
      };
    }

    for (const list of choiceLists) {
      const item = list.items.find(candidate => candidate.selected && (candidate.focusStyle === 'inverse' || candidate.focusStyle === 'bold'));
      if (item) {
        return {
          ...base,
          kind: 'highlighted_row',
          x: list.zone.left,
          y: item.row,
          row: item.row,
          ...(!frame.passwordInput && item.text ? { text: item.text } : {}),
          focused: true,
        };
      }
    }

    if (highlightedRows.length === 1) {
      const row = highlightedRows[0]!;
      return {
        ...base,
        kind: 'highlighted_row',
        x: row.x,
        y: row.y,
        row: row.y,
        ...(!frame.passwordInput ? { text: row.text } : {}),
        focused: true,
      };
    }
  }

  for (const list of choiceLists) {
    const item = list.items.find(candidate => candidate.selected && candidate.focusStyle === 'cursor_prefix');
    if (item) {
      return {
        ...base,
        kind: 'highlighted_row',
        x: list.zone.left,
        y: item.row,
        row: item.row,
        ...(!frame.passwordInput && item.text ? { text: item.text } : {}),
        focused: true,
      };
    }
  }

  return { ...base, kind: 'none', focused: false };
}

function sameStyledRuns(a: CellGrid, b: CellGrid, y: number): boolean {
  if (!a.styleAvailable || !b.styleAvailable) return true;
  const ra = a.styledRuns(y);
  const rb = b.styledRuns(y);
  if (ra.length !== rb.length) return false;
  for (let i = 0; i < ra.length; i++) {
    const left = ra[i]!;
    const right = rb[i]!;
    if (left.start !== right.start || left.end !== right.end || !sameStyle(left.style, right.style)) {
      return false;
    }
  }
  return true;
}

function collectRowIds(grid: CellGrid): string[] {
  const ids: string[] = [];
  for (let y = 0; y < grid.rows; y++) {
    const id = grid.row(y)?.rowId;
    if (typeof id === 'string' && id.length > 0) ids.push(id);
  }
  return ids;
}

function detectTextScrollAppend(prev: CellGrid, curr: CellGrid): boolean {
  const prevLines: string[] = [];
  const currLines: string[] = [];
  for (let y = 0; y < prev.rows; y++) {
    const text = (prev.rowText(y) ?? '').trimEnd();
    if (text.trim()) prevLines.push(text);
  }
  for (let y = 0; y < curr.rows; y++) {
    const text = (curr.rowText(y) ?? '').trimEnd();
    if (text.trim()) currLines.push(text);
  }
  if (prevLines.length === 0 || currLines.length === 0) return false;
  // Pure append at bottom while earlier lines remain intact.
  if (currLines.length > prevLines.length && prevLines.every((line, i) => currLines[i] === line)) {
    return true;
  }
  // Scroll upward: suffix of prevLines matches prefix of currLines with new lines after it.
  const maxShift = Math.min(prevLines.length - 1, 8);
  for (let shift = 1; shift <= maxShift; shift++) {
    const overlap = prevLines.length - shift;
    if (overlap < 2 || overlap >= currLines.length) continue;
    let matches = true;
    for (let i = 0; i < overlap; i++) {
      if (prevLines[shift + i] !== currLines[i]) {
        matches = false;
        break;
      }
    }
    if (matches) return true;
  }
  return false;
}

function computeMotion(frame: TerminalSurfaceFrame, prev?: TerminalSurfaceFrame): SurfaceMotionSummary {
  const { grid } = frame;
  let hasExplicitRowDirty = false;
  const explicitDirtyRows: number[] = [];
  for (let y = 0; y < grid.rows; y++) {
    const dirty = grid.row(y)?.dirty;
    if (dirty !== undefined) {
      hasExplicitRowDirty = true;
      if (dirty) explicitDirtyRows.push(y);
    }
  }

  if (!prev) {
    if (frame.dirty === 'none') {
      return { kind: 'unchanged', dirtyRows: [], appendedRowIds: [] };
    }
    if (frame.dirty === 'full') {
      const dirtyRows = hasExplicitRowDirty
        ? explicitDirtyRows
        : Array.from({ length: grid.rows }, (_, y) => y);
      return { kind: 'full_redraw', dirtyRows, appendedRowIds: [] };
    }
    if (frame.dirty === 'partial' && explicitDirtyRows.length > 0) {
      return { kind: 'in_place_update', dirtyRows: explicitDirtyRows, appendedRowIds: [] };
    }
    return { kind: 'unknown', dirtyRows: explicitDirtyRows, appendedRowIds: [] };
  }

  const sameScope = prev.terminalId === frame.terminalId
    && prev.paneId === frame.paneId
    && prev.epoch === frame.epoch
    && prev.cols === frame.cols
    && prev.rows === frame.rows
    && prev.alternateScreen === frame.alternateScreen;

  if (!sameScope) {
    const dirtyRows = hasExplicitRowDirty
      ? explicitDirtyRows
      : Array.from({ length: grid.rows }, (_, y) => y);
    return { kind: 'full_redraw', dirtyRows, appendedRowIds: [] };
  }

  if (frame.dirty === 'none') {
    return { kind: 'unchanged', dirtyRows: [], appendedRowIds: [] };
  }

  const changedRows: number[] = [];
  for (let y = 0; y < grid.rows; y++) {
    const sameText = (prev.grid.rowText(y) ?? '') === (grid.rowText(y) ?? '');
    if (!sameText || !sameStyledRuns(prev.grid, grid, y)) changedRows.push(y);
  }
  const dirtyRows = hasExplicitRowDirty ? explicitDirtyRows : changedRows;

  const prevIds = collectRowIds(prev.grid);
  const currIds = collectRowIds(grid);
  if (prevIds.length > 0 && currIds.length > 0) {
    const prevSet = new Set(prevIds);
    let sawPreserved = false;
    let preservedCount = 0;
    const appendedRowIds: string[] = [];
    const newRowIds: string[] = [];
    for (const id of currIds) {
      if (prevSet.has(id)) {
        sawPreserved = true;
        preservedCount += 1;
      } else {
        newRowIds.push(id);
        if (sawPreserved) appendedRowIds.push(id);
      }
    }
    if (appendedRowIds.length > 0) {
      return { kind: 'scroll_append', dirtyRows, appendedRowIds };
    }
    if (preservedCount === 0 && newRowIds.length > 0) {
      return { kind: 'full_redraw', dirtyRows, appendedRowIds: [] };
    }
    if (dirtyRows.length === 0 && changedRows.length === 0) {
      return { kind: 'unchanged', dirtyRows: [], appendedRowIds: [] };
    }
    if (
      frame.dirty === 'full'
      && changedRows.length >= Math.max(2, Math.ceil(grid.rows * 0.75))
    ) {
      return { kind: 'full_redraw', dirtyRows, appendedRowIds: [] };
    }
    if (changedRows.length === 0 && dirtyRows.length > 0) {
      return { kind: 'unchanged', dirtyRows, appendedRowIds: [] };
    }
    return { kind: 'in_place_update', dirtyRows, appendedRowIds: [] };
  }

  if (changedRows.length === 0) {
    return { kind: 'unchanged', dirtyRows: [], appendedRowIds: [] };
  }
  if (detectTextScrollAppend(prev.grid, grid)) {
    return { kind: 'scroll_append', dirtyRows, appendedRowIds: [] };
  }
  if (
    frame.dirty === 'full'
    || (grid.rows >= 4 && changedRows.length >= Math.ceil(grid.rows * 0.8))
  ) {
    return { kind: 'full_redraw', dirtyRows, appendedRowIds: [] };
  }
  return { kind: 'in_place_update', dirtyRows, appendedRowIds: [] };
}

function detectBusyHint(frame: TerminalSurfaceFrame, motion: SurfaceMotionSummary): boolean {
  if (frame.paneDead || frame.passwordInput) return false;
  if (motion.kind === 'in_place_update') return true;
  const { grid } = frame;
  for (const y of motion.dirtyRows) {
    if (SPINNER_ROW.test(grid.rowText(y) ?? '')) return true;
  }
  // Check bottom-most non-empty rows for an active spinner line on single-frame snapshots.
  let seenNonEmpty = 0;
  for (let y = grid.rows - 1; y >= 0 && seenNonEmpty < 8; y--) {
    const line = grid.rowText(y) ?? '';
    if (!line.trim()) continue;
    seenNonEmpty += 1;
    if (SPINNER_ROW.test(line)) return true;
  }
  return false;
}

/**
 * CLI-agnostic Layer 1 semantic extraction from a `TerminalSurfaceFrame` (with optional previous frame
 * for `rowId` / `row.dirty` motion classification).
 */
export function extractSurfaceScene(
  frame: TerminalSurfaceFrame,
  prev?: TerminalSurfaceFrame,
): GenericSurfaceScene {
  const passwordInput = Boolean(frame.passwordInput);
  const syncActive = Boolean(frame.syncActive);
  const boxes = passwordInput ? [] : detectBoxes(frame.grid);
  const choiceLists = passwordInput ? [] : detectChoiceLists(frame.grid, boxes);
  const focus = resolveFocus(frame, choiceLists);
  const motion = computeMotion(frame, prev);
  const busyHint = detectBusyHint(frame, motion);

  return {
    cols: frame.cols,
    rows: frame.rows,
    alternateScreen: frame.alternateScreen,
    passwordInput,
    syncActive,
    paneDead: frame.paneDead,
    ...(frame.surfaceEpoch !== undefined ? { surfaceEpoch: frame.surfaceEpoch } : {}),
    ...(frame.outputRevision !== undefined ? { outputRevision: frame.outputRevision } : {}),
    ...(frame.quietMs !== undefined ? { quietMs: frame.quietMs } : {}),
    coverage: frame.coverage,
    ...(frame.modes !== undefined ? { modes: frame.modes } : {}),
    ...(frame.cursorVisualStyle !== undefined ? { cursorVisualStyle: frame.cursorVisualStyle } : {}),
    focus,
    boxes,
    choiceLists,
    motion,
    busyHint,
  };
}

