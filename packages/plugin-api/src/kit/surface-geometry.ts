import type { Cell, CellColor, CellGrid, CellGridRow, CellStyleRun } from './surface-grid.js';

/** Engine-authorized row sub-range of a `CellGrid`; out-of-range rows are physically unreadable. */
export interface GridSlice {
  readonly cols: number;
  readonly top: number;
  readonly bottom: number;
  readonly styleAvailable: boolean;
  row(y: number): CellGridRow | undefined;
  cell(x: number, y: number): Cell | undefined;
  rowText(y: number): string | undefined;
  styledRuns(y: number): readonly CellStyleRun[];
  nonEmptyRows(): ReadonlyArray<{ readonly y: number; readonly text: string }>;
}

/** Contiguous physical row block sharing a dominant non-default background color. */
export interface BackgroundBand {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
  readonly bg: Exclude<CellColor, 'default'>;
}

const MIN_BAND_COVERAGE = 0.75;
const MAX_BAND_GAP_COLS = 4;
const EMPTY_RUNS: readonly CellStyleRun[] = Object.freeze([]);

type NonDefaultColor = Exclude<CellColor, 'default'>;

function colorKey(color: NonDefaultColor): string {
  return color.kind === 'indexed' ? `i:${color.value}` : `r:${color.r},${color.g},${color.b}`;
}

function sameColor(a: CellColor, b: CellColor): boolean {
  if (a === b) return true;
  if (a === 'default' || b === 'default') return false;
  if (a.kind === 'indexed') return b.kind === 'indexed' && a.value === b.value;
  return b.kind === 'rgb' && a.r === b.r && a.g === b.g && a.b === b.b;
}

/** Restrict a `CellGrid` to physical rows `[top, bottom)`, clamping to `[0, grid.rows]`. */
export function sliceGrid(grid: CellGrid, top: number, bottom: number): GridSlice {
  const clampedTop = Math.max(0, Math.min(grid.rows, Number.isNaN(top) ? 0 : Math.trunc(top)));
  const clampedBottom = Math.max(clampedTop, Math.min(grid.rows, Number.isNaN(bottom) ? clampedTop : Math.trunc(bottom)));
  const inRange = (y: number): boolean => Number.isInteger(y) && y >= clampedTop && y < clampedBottom;
  const slice: GridSlice = {
    cols: grid.cols,
    top: clampedTop,
    bottom: clampedBottom,
    styleAvailable: grid.styleAvailable,
    row: (y: number) => (inRange(y) ? grid.row(y) : undefined),
    cell: (x: number, y: number) => (inRange(y) ? grid.cell(x, y) : undefined),
    rowText: (y: number) => (inRange(y) ? grid.rowText(y) : undefined),
    styledRuns: (y: number) => (inRange(y) ? grid.styledRuns(y) : EMPTY_RUNS),
    nonEmptyRows() {
      const rows: Array<{ readonly y: number; readonly text: string }> = [];
      for (let y = clampedTop; y < clampedBottom; y++) {
        const text = (grid.rowText(y) ?? '').trimEnd();
        if (text.trim().length > 0) rows.push({ y, text });
      }
      return rows;
    },
  };
  return Object.freeze(slice);
}

function findRowBackgroundBand(
  grid: CellGrid,
  y: number,
  minWidth: number,
): { readonly bg: NonDefaultColor; readonly left: number; readonly right: number } | undefined {
  const runs = grid.styledRuns(y);
  if (runs.length === 0) return undefined;
  const totals = new Map<string, { bg: NonDefaultColor; width: number; left: number; right: number }>();
  for (const run of runs) {
    const { bg } = run.style;
    if (bg === 'default') continue;
    const start = Math.max(0, run.start);
    const end = Math.min(grid.cols, run.end);
    if (end <= start) continue;
    const key = colorKey(bg);
    const entry = totals.get(key);
    if (entry) {
      entry.width += end - start;
      if (start < entry.left) entry.left = start;
      if (end > entry.right) entry.right = end;
    } else {
      totals.set(key, { bg, width: end - start, left: start, right: end });
    }
  }
  let dominant: { bg: NonDefaultColor; width: number; left: number; right: number } | undefined;
  for (const entry of totals.values()) {
    if (!dominant || entry.width > dominant.width) dominant = entry;
  }
  if (!dominant) return undefined;
  const { bg, width, left, right } = dominant;
  const span = right - left;
  if (span < minWidth || width / span < MIN_BAND_COVERAGE) return undefined;

  let cursor = left;
  let nonInverseGap = 0;
  for (const run of runs) {
    const start = Math.max(left, run.start);
    const end = Math.min(right, run.end);
    if (end <= start) continue;
    if (start > cursor) {
      nonInverseGap += start - cursor;
      if (nonInverseGap > MAX_BAND_GAP_COLS) return undefined;
    }
    if (sameColor(run.style.bg, bg) || run.style.inverse) {
      nonInverseGap = 0;
    } else {
      nonInverseGap += end - start;
      if (nonInverseGap > MAX_BAND_GAP_COLS) return undefined;
    }
    cursor = end;
  }
  if (right > cursor && nonInverseGap + (right - cursor) > MAX_BAND_GAP_COLS) return undefined;
  return { bg, left, right };
}

/** Detect contiguous physical row bands sharing a dominant non-default background color. */
export function findBackgroundBands(
  grid: CellGrid,
  options?: { readonly minWidth?: number; readonly minWidthRatio?: number },
): BackgroundBand[] {
  if (!grid.styleAvailable || grid.cols <= 0 || grid.rows <= 0) return [];
  const minWidth = Math.max(1, options?.minWidth ?? Math.max(4, Math.floor(grid.cols * (options?.minWidthRatio ?? 0.6))));
  const bands: BackgroundBand[] = [];
  for (let y = 0; y < grid.rows; y++) {
    const row = findRowBackgroundBand(grid, y, minWidth);
    if (!row) continue;
    const prev = bands.at(-1);
    if (
      prev
      && prev.bottom === y
      && sameColor(prev.bg, row.bg)
      && Math.abs(prev.left - row.left) <= 1
      && Math.abs(prev.right - row.right) <= 1
    ) {
      const left = Math.max(prev.left, row.left);
      const right = Math.min(prev.right, row.right);
      if (left < right) {
        bands[bands.length - 1] = { top: prev.top, bottom: y + 1, left, right, bg: prev.bg };
        continue;
      }
    }
    bands.push({ top: y, bottom: y + 1, left: row.left, right: row.right, bg: row.bg });
  }
  return bands;
}

/** Whether the first non-whitespace cell on row `y` carries SGR dim (false when styles are unavailable). */
export function rowStartsDim(grid: CellGrid, y: number): boolean {
  if (!grid.styleAvailable || !Number.isInteger(y) || y < 0 || y >= grid.rows) return false;
  for (let x = 0; x < grid.cols; x++) {
    const cell = grid.cell(x, y);
    if (!cell || cell.continuation || !cell.char.trim()) continue;
    return cell.style.dim;
  }
  return false;
}
