import { TERMINAL_BUDGET } from '../../../../packages/contracts/src/index.js';
import type {
  Cell,
  CellColor,
  CellGrid,
  CellGridRow,
  CellStyle,
  CellStyleRun,
  TerminalSurfaceFrame,
  TerminalSurfaceModes,
} from '../../../../packages/plugin-api/src/kit/surface-grid.js';
import { surfaceFrameTiming, terminalName, type TerminalRuntime } from './shared.js';

/** Wire representation of a color returned by `riffet-mux surface_frame`. */
export type MuxWireColor =
  | 'default'
  | null
  | undefined
  | number
  | readonly [number, number, number]
  | { kind: 'default' }
  | { kind: 'indexed'; value: number }
  | { kind: 'rgb'; r: number; g: number; b: number };

export interface MuxWireStyle {
  fg?: MuxWireColor;
  bg?: MuxWireColor;
  dim?: boolean;
  bold?: boolean;
  inverse?: boolean;
  underline?: boolean;
}

/**
 * Compact 7-tuple emitted by `crates/riffet-mux/src/surface.rs`:
 * `[startCol, endCol, fgType, fgVal, bgType, bgVal, flags]`
 * where `type` is `0=default | 1=palette | 2=rgb(0xRRGGBB)` and `flags` is
 * `1=bold | 2=dim | 4=inverse | 8=underline`.
 */
export type MuxWireStyleRunTuple = readonly [number, number, number, number, number, number, number];

export type MuxWireStyleRun =
  | MuxWireStyleRunTuple
  | {
      start: number;
      end: number;
      style: MuxWireStyle;
    };

export interface MuxWireRow {
  text: string;
  /**
   * Either the per-column UTF-16 offset table emitted by `crates/riffet-mux/src/surface.rs`
   * (`-1` for wide-char trailing spacer, omitted when pure ASCII 1:1), or an explicit column count.
   */
  columns?: number | readonly number[];
  textColumns?: number;
  /** Optional explicit per-column offset into `text` (`-1` marks wide-character continuation cells). */
  offsets?: readonly number[];
  offsetUnit?: 'utf16' | 'utf8';
  runs?: readonly MuxWireStyleRun[];
  softWrapped?: boolean;
  geometryUnknown?: boolean;
  viewportY?: number;
  rowId?: string;
  dirty?: boolean;
}

export interface MuxWireSurfaceModes {
  bracketedPaste?: boolean;
  applicationCursor?: boolean;
  focusReporting?: boolean;
  kittyKeyboardFlags?: number;
}

export interface MuxSurfaceFramePayload {
  paneId?: string;
  cols: number;
  rows: number;
  cursorX: number;
  cursorY: number;
  cursorVisible: boolean;
  cursorPendingWrap?: boolean;
  alternateScreen: boolean;
  paneDead: boolean;
  outputRevision?: number;
  surfaceEpoch?: number;
  capturedAtMs?: number;
  lastOutputAtMs?: number;
  quietMs?: number;
  syncActive?: boolean;
  styleAvailable?: boolean;
  truncated?: boolean;
  dirty?: 'none' | 'partial' | 'full';
  delta?: boolean;
  passwordInput?: boolean;
  cursorVisualStyle?: 'bar' | 'block' | 'underline' | 'block_hollow';
  modes?: MuxWireSurfaceModes;
  overscanAbove?: number;
  overscanBelow?: number;
  rowsData: readonly MuxWireRow[];
}

const DEFAULT_STYLE: CellStyle = Object.freeze({
  fg: 'default',
  bg: 'default',
  dim: false,
  bold: false,
  inverse: false,
  underline: false,
});

const BLANK_CELL: Cell = Object.freeze({
  char: ' ',
  width: 1,
  continuation: false,
  style: DEFAULT_STYLE,
});

const NO_RUNS: readonly CellStyleRun[] = Object.freeze([]);

function normalizeColor(wire: MuxWireColor): CellColor {
  if (wire === undefined || wire === null || wire === 'default') return 'default';
  if (typeof wire === 'number') return Object.freeze({ kind: 'indexed', value: wire & 0xff });
  if (Array.isArray(wire)) {
    return Object.freeze({ kind: 'rgb', r: (wire[0] ?? 0) & 0xff, g: (wire[1] ?? 0) & 0xff, b: (wire[2] ?? 0) & 0xff });
  }
  if (typeof wire === 'object' && 'kind' in wire) {
    if (wire.kind === 'indexed') return Object.freeze({ kind: 'indexed', value: wire.value & 0xff });
    if (wire.kind === 'rgb') return Object.freeze({ kind: 'rgb', r: wire.r & 0xff, g: wire.g & 0xff, b: wire.b & 0xff });
  }
  return 'default';
}

function normalizeStyle(wire: MuxWireStyle | undefined): CellStyle {
  if (!wire) return DEFAULT_STYLE;
  const fg = normalizeColor(wire.fg);
  const bg = normalizeColor(wire.bg);
  const dim = Boolean(wire.dim);
  const bold = Boolean(wire.bold);
  const inverse = Boolean(wire.inverse);
  const underline = Boolean(wire.underline);
  if (fg === 'default' && bg === 'default' && !dim && !bold && !inverse && !underline) {
    return DEFAULT_STYLE;
  }
  return Object.freeze({ fg, bg, dim, bold, inverse, underline });
}

function decodePackedColor(type: number, value: number): CellColor {
  if (type === 1) return Object.freeze({ kind: 'indexed', value: value & 0xff });
  if (type === 2) {
    return Object.freeze({
      kind: 'rgb',
      r: (value >>> 16) & 0xff,
      g: (value >>> 8) & 0xff,
      b: value & 0xff,
    });
  }
  return 'default';
}

function normalizeStyleRun(wire: MuxWireStyleRun): CellStyleRun | undefined {
  if (Array.isArray(wire)) {
    const [start, end, fgType, fgVal, bgType, bgVal, flags] = wire;
    if (!Number.isInteger(start) || !Number.isInteger(end) || end <= start) return undefined;
    const fg = decodePackedColor(fgType, fgVal);
    const bg = decodePackedColor(bgType, bgVal);
    const bold = (flags & 1) !== 0;
    const dim = (flags & 2) !== 0;
    const inverse = (flags & 4) !== 0;
    const underline = (flags & 8) !== 0;
    const style: CellStyle =
      fg === 'default' && bg === 'default' && !bold && !dim && !inverse && !underline
        ? DEFAULT_STYLE
        : Object.freeze({ fg, bg, dim, bold, inverse, underline });
    return Object.freeze({ start, end, style });
  }
  const obj = wire as { start: number; end: number; style: MuxWireStyle };
  if (!Number.isInteger(obj.start) || !Number.isInteger(obj.end) || obj.end <= obj.start) return undefined;
  return Object.freeze({ start: obj.start, end: obj.end, style: normalizeStyle(obj.style) });
}

function styleAt(runs: readonly CellStyleRun[], column: number): CellStyle {
  let low = 0;
  let high = runs.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const run = runs[mid]!;
    if (column < run.start) high = mid - 1;
    else if (column >= run.end) low = mid + 1;
    else return run.style;
  }
  return DEFAULT_STYLE;
}

/** Converts UTF-8 byte offsets (from Rust `String`) to JS UTF-16 code unit offsets without ANSI parsing. */
function utf8OffsetsToUtf16(text: string, offsets: readonly number[]): Int32Array {
  // Build a mapping from UTF-8 byte index -> UTF-16 code unit index in O(text.length).
  const byteToCodeUnit = new Map<number, number>();
  let bytePos = 0;
  for (let i = 0; i < text.length; ) {
    byteToCodeUnit.set(bytePos, i);
    const cp = text.codePointAt(i)!;
    const utf16Len = cp > 0xffff ? 2 : 1;
    const utf8Len = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    i += utf16Len;
    bytePos += utf8Len;
  }
  byteToCodeUnit.set(bytePos, text.length);

  const mapped = new Int32Array(offsets.length);
  for (let i = 0; i < offsets.length; i += 1) {
    const raw = offsets[i]!;
    if (raw < 0) {
      mapped[i] = -1;
    } else {
      mapped[i] = byteToCodeUnit.get(raw) ?? text.length;
    }
  }
  return mapped;
}

interface StoredMuxRow {
  readonly text: string;
  readonly columns: number;
  readonly textColumns: number;
  readonly offsets?: Int32Array;
  readonly runs: readonly CellStyleRun[];
  readonly softWrapped: boolean;
  readonly geometryUnknown: boolean;
  readonly rowId?: string;
  readonly dirty?: boolean;
}

const FROM_STORED_ROWS = Symbol('MuxCellGrid.fromStoredRows');

interface StoredRowsInit {
  readonly [FROM_STORED_ROWS]: true;
  readonly cols: number;
  readonly rows: number;
  readonly styleAvailable: boolean;
  readonly truncated: boolean;
  readonly stored: readonly StoredMuxRow[];
}

function emptyStoredRow(cols: number): StoredMuxRow {
  return Object.freeze({
    text: '',
    columns: cols,
    textColumns: 0,
    runs: NO_RUNS,
    softWrapped: false,
    geometryUnknown: false,
  });
}

function isPlainAscii(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

export function buildStoredRow(wire: MuxWireRow, frameCols: number): StoredMuxRow {
  const text = wire.text ?? '';
  const columnsArray = Array.isArray(wire.columns) ? wire.columns : undefined;
  const columns = typeof wire.columns === 'number' && Number.isInteger(wire.columns) && wire.columns >= 0
    ? wire.columns
    : frameCols;

  const normalizedRuns: CellStyleRun[] = [];
  if (wire.runs?.length) {
    for (const rawRun of wire.runs) {
      const normalized = normalizeStyleRun(rawRun);
      if (normalized) normalizedRuns.push(normalized);
    }
  }
  const runs: readonly CellStyleRun[] = normalizedRuns.length ? Object.freeze(normalizedRuns) : NO_RUNS;

  let offsets: Int32Array | undefined;
  let textColumns: number;
  if (columnsArray) {
    // `crates/riffet-mux/src/surface.rs` emits `columns: Vec<i32>` of length `cols` containing UTF-16 offsets.
    offsets = Int32Array.from(columnsArray);
    textColumns = offsets.length;
  } else if (wire.offsets) {
    offsets = wire.offsetUnit === 'utf8' ? utf8OffsetsToUtf16(text, wire.offsets) : Int32Array.from(wire.offsets);
    textColumns = Number.isInteger(wire.textColumns) ? wire.textColumns! : Math.max(0, offsets.length - 1);
  } else if (isPlainAscii(text)) {
    textColumns = Math.min(text.length, columns);
  } else {
    // Non-ASCII row without explicit column offsets: index codepoints directly (zero VT/ANSI parsing).
    const idx: number[] = [];
    for (let i = 0; i < text.length && idx.length < columns; ) {
      idx.push(i);
      const cp = text.codePointAt(i)!;
      i += cp > 0xffff ? 2 : 1;
    }
    textColumns = idx.length;
    idx.push(text.length);
    offsets = Int32Array.from(idx);
  }

  return Object.freeze({
    text,
    columns,
    textColumns,
    ...(offsets ? { offsets } : {}),
    runs,
    softWrapped: Boolean(wire.softWrapped),
    geometryUnknown: Boolean(wire.geometryUnknown),
    ...(typeof wire.rowId === 'string' && wire.rowId.length > 0 ? { rowId: wire.rowId } : {}),
    ...(typeof wire.dirty === 'boolean' ? { dirty: wire.dirty } : {}),
  });
}

function toOverscanRow(wireRow: MuxWireRow): CellGridRow {
  return Object.freeze({
    text: wireRow.text ?? '',
    ...(wireRow.softWrapped ? { softWrapped: true } : {}),
    ...(wireRow.geometryUnknown ? { geometryUnknown: true } : {}),
    ...(typeof wireRow.rowId === 'string' && wireRow.rowId.length > 0 ? { rowId: wireRow.rowId } : {}),
    ...(typeof wireRow.dirty === 'boolean' ? { dirty: wireRow.dirty } : {}),
  });
}

export function partitionMuxRows(
  payload: Pick<MuxSurfaceFramePayload, 'cols' | 'rows' | 'rowsData'>,
): {
  viewportRows: readonly StoredMuxRow[];
  overscanAboveRows?: readonly CellGridRow[];
  overscanBelowRows?: readonly CellGridRow[];
} {
  const emptyRow = emptyStoredRow(payload.cols);
  const hasViewportY = payload.rowsData.some(row => typeof row.viewportY === 'number');
  if (!hasViewportY) {
    const viewportRows: StoredMuxRow[] = [];
    for (let y = 0; y < payload.rows; y += 1) {
      const wireRow = payload.rowsData[y];
      viewportRows.push(wireRow ? buildStoredRow(wireRow, payload.cols) : emptyRow);
    }
    return { viewportRows: Object.freeze(viewportRows) };
  }

  const viewportRows: StoredMuxRow[] = new Array<StoredMuxRow>(payload.rows).fill(emptyRow);
  const above: Array<{ vy: number; row: CellGridRow }> = [];
  const below: Array<{ vy: number; row: CellGridRow }> = [];
  for (const wireRow of payload.rowsData) {
    const vy = wireRow.viewportY;
    if (typeof vy !== 'number' || !Number.isInteger(vy)) continue;
    if (vy < 0) {
      above.push({ vy, row: toOverscanRow(wireRow) });
    } else if (vy < payload.rows) {
      viewportRows[vy] = buildStoredRow(wireRow, payload.cols);
    } else {
      below.push({ vy, row: toOverscanRow(wireRow) });
    }
  }
  above.sort((a, b) => a.vy - b.vy);
  below.sort((a, b) => a.vy - b.vy);
  return {
    viewportRows: Object.freeze(viewportRows),
    ...(above.length > 0 ? { overscanAboveRows: Object.freeze(above.map(entry => entry.row)) } : {}),
    ...(below.length > 0 ? { overscanBelowRows: Object.freeze(below.map(entry => entry.row)) } : {}),
  };
}

/**
 * Zero-reparse read-only `CellGrid` constructed directly from `riffet-mux` structured row payloads.
 * Conforms strictly to `packages/plugin-api/src/kit/surface-grid.ts#CellGrid`.
 */
export class MuxCellGrid implements CellGrid {
  readonly cols: number;
  readonly rows: number;
  readonly styleAvailable: boolean;
  readonly truncated: boolean;
  private readonly rowsData: readonly StoredMuxRow[];

  constructor(
    payload:
      | Pick<MuxSurfaceFramePayload, 'cols' | 'rows' | 'styleAvailable' | 'truncated' | 'rowsData'>
      | StoredRowsInit,
  ) {
    this.cols = payload.cols;
    this.rows = payload.rows;
    this.styleAvailable = payload.styleAvailable ?? true;
    this.truncated = Boolean(payload.truncated);

    if (FROM_STORED_ROWS in payload) {
      if (payload.stored.length === payload.rows) {
        this.rowsData = Object.isFrozen(payload.stored) ? payload.stored : Object.freeze([...payload.stored]);
      } else {
        const emptyRow = emptyStoredRow(payload.cols);
        const normalized: StoredMuxRow[] = [];
        for (let y = 0; y < payload.rows; y += 1) {
          normalized.push(payload.stored[y] ?? emptyRow);
        }
        this.rowsData = Object.freeze(normalized);
      }
    } else {
      this.rowsData = partitionMuxRows(payload).viewportRows;
    }
    Object.freeze(this);
  }

  static fromStoredRows(
    cols: number,
    rows: number,
    styleAvailable: boolean,
    truncated: boolean,
    rowsData: readonly StoredMuxRow[],
  ): MuxCellGrid {
    return new MuxCellGrid({
      [FROM_STORED_ROWS]: true,
      cols,
      rows,
      styleAvailable,
      truncated,
      stored: rowsData,
    });
  }

  /** Internal read-only row storage for zero-copy incremental delta merges. */
  storedRows(): readonly StoredMuxRow[] {
    return this.rowsData;
  }

  row(y: number): CellGridRow | undefined {
    if (!Number.isInteger(y) || y < 0 || y >= this.rows) return undefined;
    const stored = this.rowsData[y];
    if (!stored) return undefined;
    return Object.freeze({
      text: stored.text,
      ...(stored.softWrapped ? { softWrapped: true } : {}),
      ...(stored.geometryUnknown ? { geometryUnknown: true } : {}),
      ...(stored.rowId !== undefined ? { rowId: stored.rowId } : {}),
      ...(stored.dirty !== undefined ? { dirty: stored.dirty } : {}),
    });
  }

  rowText(y: number): string | undefined {
    if (!Number.isInteger(y) || y < 0 || y >= this.rows) return undefined;
    return this.rowsData[y]?.text;
  }

  styledRuns(y: number): readonly CellStyleRun[] {
    if (!Number.isInteger(y) || y < 0 || y >= this.rows) return NO_RUNS;
    return this.rowsData[y]?.runs ?? NO_RUNS;
  }

  cell(x: number, y: number): Cell | undefined {
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= this.cols || y >= this.rows) {
      return undefined;
    }
    const stored = this.rowsData[y];
    if (!stored) return undefined;
    if (x >= stored.columns) return undefined;

    const style = styleAt(stored.runs, x);
    if (x >= stored.textColumns) {
      return style === DEFAULT_STYLE ? BLANK_CELL : Object.freeze({ char: ' ', width: 1, continuation: false, style });
    }

    if (!stored.offsets) {
      const char = stored.text[x] ?? ' ';
      if (char === ' ' && style === DEFAULT_STYLE) return BLANK_CELL;
      return Object.freeze({ char, width: 1, continuation: false, style });
    }

    const offset = stored.offsets[x];
    if (offset === undefined) {
      return style === DEFAULT_STYLE ? BLANK_CELL : Object.freeze({ char: ' ', width: 1, continuation: false, style });
    }
    if (offset === -1) {
      return Object.freeze({ char: '', width: 0, continuation: true, style });
    }

    let nextCol = x + 1;
    while (nextCol < stored.textColumns && stored.offsets[nextCol] === -1) {
      nextCol += 1;
    }
    const endOffset = nextCol < stored.offsets.length ? stored.offsets[nextCol]! : stored.text.length;
    if (offset >= endOffset) {
      return style === DEFAULT_STYLE ? BLANK_CELL : Object.freeze({ char: ' ', width: 1, continuation: false, style });
    }
    const width: 1 | 2 = nextCol > x + 1 ? 2 : 1;
    const char = stored.text.slice(offset, endOffset) || ' ';
    if (char === ' ' && width === 1 && style === DEFAULT_STYLE) return BLANK_CELL;
    return Object.freeze({ char, width, continuation: false, style });
  }

  plainText(): string {
    return this.rowsData.map(row => row.text).join('\n');
  }
}

export function validatePayloadGeometry(payload: MuxSurfaceFramePayload): { cols: number; rows: number; cursorX: number; cursorY: number } | undefined {
  const { cols, rows, cursorY } = payload;
  if (!Number.isSafeInteger(cols) || !Number.isSafeInteger(rows) || cols < 1 || rows < 1) return undefined;
  // Map Ghostty's `(cols - 1, cursorPendingWrap=true)` onto the shared contract's `cursorX === cols`.
  const cursorX = payload.cursorPendingWrap && payload.cursorX === cols - 1 ? cols : payload.cursorX;
  if (!Number.isSafeInteger(cursorX) || cursorX < 0 || cursorX > cols || !Number.isSafeInteger(cursorY) || cursorY < 0 || cursorY >= rows) {
    return undefined;
  }
  return { cols, rows, cursorX, cursorY };
}

function normalizeSurfaceModes(wire: MuxWireSurfaceModes | undefined): TerminalSurfaceModes | undefined {
  if (!wire || typeof wire !== 'object') return undefined;
  return Object.freeze({
    bracketedPaste: Boolean(wire.bracketedPaste),
    applicationCursor: Boolean(wire.applicationCursor),
    focusReporting: Boolean(wire.focusReporting),
    kittyKeyboardFlags: typeof wire.kittyKeyboardFlags === 'number' && Number.isFinite(wire.kittyKeyboardFlags)
      ? Math.max(0, Math.trunc(wire.kittyKeyboardFlags))
      : 0,
  });
}

export function assembleMuxSurfaceFrame(
  terminalId: string,
  epoch: number,
  payload: MuxSurfaceFramePayload,
  geometry: { cols: number; rows: number; cursorX: number; cursorY: number },
  grid: MuxCellGrid,
  overscanAboveRows: readonly CellGridRow[] | undefined,
  nextFrameId: () => number,
  runtime?: TerminalRuntime,
  overscanBelowRows?: readonly CellGridRow[],
): { frame: TerminalSurfaceFrame; raw: readonly string[] } {
  const { cols, rows, cursorX, cursorY } = geometry;
  const hasHostTiming = typeof payload.outputRevision === 'number'
    || typeof payload.capturedAtMs === 'number'
    || typeof payload.lastOutputAtMs === 'number'
    || typeof payload.quietMs === 'number';
  const fallbackTiming = hasHostTiming ? undefined : surfaceFrameTiming(runtime);
  const capturedAt = typeof payload.capturedAtMs === 'number' && Number.isFinite(payload.capturedAtMs) && payload.capturedAtMs > 0
    ? payload.capturedAtMs
    : fallbackTiming?.capturedAt ?? Date.now();
  const outputRevision = typeof payload.outputRevision === 'number' && Number.isFinite(payload.outputRevision)
    ? payload.outputRevision
    : fallbackTiming?.outputRevision ?? runtime?.outputRevision;
  const lastOutputAt = typeof payload.lastOutputAtMs === 'number' && Number.isFinite(payload.lastOutputAtMs)
    ? (payload.lastOutputAtMs > 0 ? payload.lastOutputAtMs : undefined)
    : fallbackTiming?.lastOutputAt ?? runtime?.lastReceivedByteAt;
  const quietMs = typeof payload.quietMs === 'number' && Number.isFinite(payload.quietMs)
    ? Math.max(0, payload.quietMs)
    : payload.lastOutputAtMs !== undefined
      ? undefined
      : fallbackTiming?.quietMs;
  const timing = {
    capturedAt,
    ...(outputRevision !== undefined ? { outputRevision } : {}),
    ...(lastOutputAt !== undefined ? { lastOutputAt } : {}),
    ...(quietMs !== undefined ? { quietMs } : {}),
    coverage: 'continuous' as const,
  };
  const modes = normalizeSurfaceModes(payload.modes);
  const paneId = payload.paneId?.trim() || runtime?.pane || `mux:${terminalName(terminalId)}`;
  const frame: TerminalSurfaceFrame = Object.freeze({
    terminalId,
    paneId,
    epoch,
    ...(runtime ? { streamId: runtime.streamId } : {}),
    frameId: nextFrameId(),
    ...timing,
    ...(typeof payload.surfaceEpoch === 'number' && Number.isFinite(payload.surfaceEpoch) ? { surfaceEpoch: Math.trunc(payload.surfaceEpoch) } : {}),
    ...(typeof payload.syncActive === 'boolean' ? { syncActive: payload.syncActive } : {}),
    cols,
    rows,
    cursorX,
    cursorY,
    cursorVisible: Boolean(payload.cursorVisible),
    alternateScreen: Boolean(payload.alternateScreen),
    paneInMode: false,
    paneDead: Boolean(payload.paneDead),
    ...(grid.truncated ? { truncated: true } : {}),
    ...(payload.dirty !== undefined ? { dirty: payload.dirty } : {}),
    ...(payload.passwordInput !== undefined ? { passwordInput: Boolean(payload.passwordInput) } : {}),
    ...(payload.cursorVisualStyle !== undefined ? { cursorVisualStyle: payload.cursorVisualStyle } : {}),
    ...(modes !== undefined ? { modes } : {}),
    ...(typeof payload.overscanAbove === 'number' && Number.isFinite(payload.overscanAbove) ? { overscanAbove: payload.overscanAbove } : {}),
    ...(typeof payload.overscanBelow === 'number' && Number.isFinite(payload.overscanBelow) ? { overscanBelow: payload.overscanBelow } : {}),
    ...(overscanAboveRows && overscanAboveRows.length > 0 ? { overscanAboveRows } : {}),
    ...(overscanBelowRows && overscanBelowRows.length > 0 ? { overscanBelowRows } : {}),
    grid,
  });
  const raw = grid.storedRows().map(row => row.text);
  return { frame, raw };
}

/** Builds a frozen `TerminalSurfaceFrame` directly from a `riffet-mux` payload without reparsing VT. */
export function buildMuxSurfaceFrame(
  terminalId: string,
  epoch: number,
  payload: MuxSurfaceFramePayload,
  nextFrameId: () => number,
  runtime?: TerminalRuntime,
): { frame: TerminalSurfaceFrame; raw: readonly string[] } | undefined {
  const geometry = validatePayloadGeometry(payload);
  if (!geometry) return undefined;
  const { viewportRows, overscanAboveRows, overscanBelowRows } = partitionMuxRows(payload);
  const grid = MuxCellGrid.fromStoredRows(
    geometry.cols,
    geometry.rows,
    payload.styleAvailable ?? true,
    Boolean(payload.truncated),
    viewportRows,
  );
  return assembleMuxSurfaceFrame(terminalId, epoch, payload, geometry, grid, overscanAboveRows, nextFrameId, runtime, overscanBelowRows);
}

export interface MuxSurfaceWatchConfig {
  mode?: 'sync_or_quiet' | 'sync_only' | 'quiet_only';
  quietMs?: number;
  maxIntervalMs?: number;
  deltaOnly?: boolean;
  overscanAbove?: number;
  overscanBelow?: number;
  watchRowsFromBottom?: number;
}

/**
 * Merges multiple concurrent `watchSurface` subscriptions on one terminal into the strongest
 * shared watch profile so no watcher loses frames, latency, or viewport coverage.
 */
export function aggregateMuxWatchOptions(
  listeners: Iterable<{ options?: MuxSurfaceWatchConfig }>,
): MuxSurfaceWatchConfig | undefined {
  let hasAnyOptions = false;
  let mode: MuxSurfaceWatchConfig['mode'];
  let quietMs: number | undefined;
  let maxIntervalMs: number | undefined;
  let overscanAbove = 0;
  let overscanBelow = 0;
  let allWantDelta = true;
  let sawDeltaTrue = false;
  let anyFullViewport = false;
  let maxRoi = 0;

  for (const { options } of listeners) {
    if (!options) {
      anyFullViewport = true;
      allWantDelta = false;
      mode = 'sync_or_quiet';
      continue;
    }
    hasAnyOptions = true;
    const m = options.mode ?? 'sync_or_quiet';
    if (!mode) mode = m;
    else if (mode !== m) mode = 'sync_or_quiet';

    if (typeof options.quietMs === 'number' && Number.isFinite(options.quietMs)) {
      quietMs = quietMs === undefined ? options.quietMs : Math.min(quietMs, options.quietMs);
    }
    if (typeof options.maxIntervalMs === 'number' && Number.isFinite(options.maxIntervalMs)) {
      maxIntervalMs = maxIntervalMs === undefined ? options.maxIntervalMs : Math.min(maxIntervalMs, options.maxIntervalMs);
    }
    if (typeof options.overscanAbove === 'number' && options.overscanAbove > 0) {
      overscanAbove = Math.max(overscanAbove, options.overscanAbove);
    }
    if (typeof options.overscanBelow === 'number' && options.overscanBelow > 0) {
      overscanBelow = Math.max(overscanBelow, options.overscanBelow);
    }
    if (options.deltaOnly === true) sawDeltaTrue = true;
    else allWantDelta = false;

    if (typeof options.watchRowsFromBottom === 'number' && options.watchRowsFromBottom > 0) {
      maxRoi = Math.max(maxRoi, options.watchRowsFromBottom);
    } else {
      anyFullViewport = true;
    }
  }

  if (!hasAnyOptions) return undefined;
  const hasOverscan = overscanAbove > 0 || overscanBelow > 0;
  const out: MuxSurfaceWatchConfig = {};
  if (mode !== undefined) out.mode = mode;
  if (quietMs !== undefined) out.quietMs = quietMs;
  if (maxIntervalMs !== undefined) out.maxIntervalMs = maxIntervalMs;
  if (hasOverscan) {
    out.deltaOnly = false;
    if (overscanAbove > 0) out.overscanAbove = overscanAbove;
    if (overscanBelow > 0) out.overscanBelow = overscanBelow;
  } else if (sawDeltaTrue && allWantDelta) {
    out.deltaOnly = true;
  } else if (!allWantDelta) {
    out.deltaOnly = false;
  }
  if (!anyFullViewport && maxRoi > 0) {
    out.watchRowsFromBottom = maxRoi;
  }
  return Object.keys(out).length ? out : undefined;
}

export interface CachedMuxSurface {
  readonly epoch: number;
  readonly outputRevision?: number;
  readonly surfaceEpoch?: number;
  readonly syncActive?: boolean;
  readonly cols: number;
  readonly rows: number;
  readonly paneId: string;
  readonly cursorX: number;
  readonly cursorY: number;
  readonly cursorVisible: boolean;
  readonly alternateScreen: boolean;
  readonly paneDead: boolean;
  readonly lastOutputAt?: number;
  readonly styleAvailable: boolean;
  readonly passwordInput?: boolean;
  readonly cursorVisualStyle?: 'bar' | 'block' | 'underline' | 'block_hollow';
  readonly modes?: TerminalSurfaceModes;
  readonly grid: MuxCellGrid;
}

/** Bounded LRU baseline cache for zero-copy incremental `riffet-mux` surface frame merges. */
export class MuxSurfaceBaselineCache {
  private readonly entries = new Map<string, CachedMuxSurface>();

  get(terminalId: string): CachedMuxSurface | undefined {
    const entry = this.entries.get(terminalId);
    if (!entry) return undefined;
    this.entries.delete(terminalId);
    this.entries.set(terminalId, entry);
    return entry;
  }

  set(terminalId: string, entry: CachedMuxSurface): void {
    this.entries.delete(terminalId);
    while (this.entries.size >= TERMINAL_BUDGET.surfaceCachedFrames) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    this.entries.set(terminalId, entry);
  }

  delete(terminalId: string): void {
    this.entries.delete(terminalId);
  }

  clear(): void {
    this.entries.clear();
  }

  applyPayload(
    terminalId: string,
    epoch: number,
    payload: MuxSurfaceFramePayload,
    nextFrameId: () => number,
    runtime?: TerminalRuntime,
    forceFull?: boolean,
  ): { frame: TerminalSurfaceFrame; raw: readonly string[] } | undefined {
    const geometry = validatePayloadGeometry(payload);
    if (!geometry) return undefined;
    const { cols, rows } = geometry;
    const hasOverscan = (payload.overscanAbove ?? 0) > 0
      || (payload.overscanBelow ?? 0) > 0
      || payload.rowsData.some(row => typeof row.viewportY === 'number' && (row.viewportY < 0 || row.viewportY >= rows));
    const prev = !hasOverscan && !forceFull ? this.get(terminalId) : undefined;
    const prevMatches = prev !== undefined
      && prev.epoch === epoch
      && prev.cols === cols
      && prev.rows === rows
      && prev.alternateScreen === Boolean(payload.alternateScreen);

    if (prevMatches && !forceFull
      && typeof payload.outputRevision === 'number' && Number.isFinite(payload.outputRevision)
      && prev.outputRevision !== undefined && payload.outputRevision < prev.outputRevision) {
      return undefined;
    }

    let grid: MuxCellGrid;
    let overscanAboveRows: readonly CellGridRow[] | undefined;
    let overscanBelowRows: readonly CellGridRow[] | undefined;

    if (payload.delta === true) {
      if (!prevMatches || hasOverscan) return undefined;
      if (payload.dirty === 'none' && payload.rowsData.length === 0) {
        grid = prev.grid;
      } else {
        const merged = [...prev.grid.storedRows()];
        for (const wireRow of payload.rowsData) {
          const vy = wireRow.viewportY;
          if (typeof vy === 'number' && Number.isInteger(vy) && vy >= 0 && vy < rows) {
            merged[vy] = buildStoredRow(wireRow, cols);
          }
        }
        grid = MuxCellGrid.fromStoredRows(
          cols,
          rows,
          payload.styleAvailable ?? prev.styleAvailable,
          Boolean(payload.truncated),
          merged,
        );
      }
    } else {
      const partitioned = partitionMuxRows(payload);
      overscanAboveRows = partitioned.overscanAboveRows;
      overscanBelowRows = partitioned.overscanBelowRows;
      grid = MuxCellGrid.fromStoredRows(
        cols,
        rows,
        payload.styleAvailable ?? true,
        Boolean(payload.truncated),
        partitioned.viewportRows,
      );
    }

    const built = assembleMuxSurfaceFrame(
      terminalId,
      epoch,
      payload,
      geometry,
      grid,
      overscanAboveRows,
      nextFrameId,
      runtime,
      overscanBelowRows,
    );

    if (!hasOverscan) {
      this.set(terminalId, {
        epoch,
        ...(built.frame.outputRevision !== undefined ? { outputRevision: built.frame.outputRevision } : {}),
        ...(built.frame.surfaceEpoch !== undefined ? { surfaceEpoch: built.frame.surfaceEpoch } : {}),
        ...(built.frame.syncActive !== undefined ? { syncActive: built.frame.syncActive } : {}),
        cols,
        rows,
        paneId: built.frame.paneId,
        cursorX: built.frame.cursorX,
        cursorY: built.frame.cursorY,
        cursorVisible: built.frame.cursorVisible,
        alternateScreen: built.frame.alternateScreen,
        paneDead: built.frame.paneDead,
        ...(built.frame.lastOutputAt !== undefined ? { lastOutputAt: built.frame.lastOutputAt } : {}),
        styleAvailable: grid.styleAvailable,
        ...(built.frame.passwordInput !== undefined ? { passwordInput: built.frame.passwordInput } : {}),
        ...(built.frame.cursorVisualStyle !== undefined ? { cursorVisualStyle: built.frame.cursorVisualStyle } : {}),
        ...(built.frame.modes !== undefined ? { modes: built.frame.modes } : {}),
        grid,
      });
    }

    return built;
  }

  reuseUnchanged(
    terminalId: string,
    epoch: number,
    prev: CachedMuxSurface,
    outputRevision: number | undefined,
    quietMs: number | undefined,
    surfaceEpoch: number | undefined,
    nextFrameId: () => number,
    runtime?: TerminalRuntime,
  ): { frame: TerminalSurfaceFrame; raw: readonly string[] } {
    const rev = typeof outputRevision === 'number' && Number.isFinite(outputRevision)
      ? outputRevision
      : prev.outputRevision;
    const resolvedSurfaceEpoch = typeof surfaceEpoch === 'number' && Number.isFinite(surfaceEpoch)
      ? Math.trunc(surfaceEpoch)
      : prev.surfaceEpoch;
    const resolvedQuietMs = typeof quietMs === 'number' && Number.isFinite(quietMs)
      ? Math.max(0, quietMs)
      : undefined;
    const frame: TerminalSurfaceFrame = Object.freeze({
      terminalId,
      paneId: prev.paneId,
      epoch,
      ...(runtime ? { streamId: runtime.streamId } : {}),
      frameId: nextFrameId(),
      capturedAt: Date.now(),
      ...(rev !== undefined ? { outputRevision: rev } : {}),
      ...(resolvedSurfaceEpoch !== undefined ? { surfaceEpoch: resolvedSurfaceEpoch } : {}),
      ...(prev.syncActive !== undefined ? { syncActive: prev.syncActive } : {}),
      ...(prev.lastOutputAt !== undefined ? { lastOutputAt: prev.lastOutputAt } : {}),
      ...(resolvedQuietMs !== undefined ? { quietMs: resolvedQuietMs } : {}),
      coverage: 'continuous' as const,
      cols: prev.cols,
      rows: prev.rows,
      cursorX: prev.cursorX,
      cursorY: prev.cursorY,
      cursorVisible: prev.cursorVisible,
      alternateScreen: prev.alternateScreen,
      paneInMode: false,
      paneDead: prev.paneDead,
      ...(prev.grid.truncated ? { truncated: true } : {}),
      dirty: 'none' as const,
      ...(prev.passwordInput !== undefined ? { passwordInput: prev.passwordInput } : {}),
      ...(prev.cursorVisualStyle !== undefined ? { cursorVisualStyle: prev.cursorVisualStyle } : {}),
      ...(prev.modes !== undefined ? { modes: prev.modes } : {}),
      grid: prev.grid,
    });
    if (this.entries.get(terminalId) === prev) {
      this.set(terminalId, prev);
    }
    return { frame, raw: prev.grid.storedRows().map(row => row.text) };
  }
}
