import { readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type {
  TerminalAppearance,
  TerminalCommandBlock,
  TerminalGridDiagnostics,
  TerminalInfo,
  TerminalProgress,
} from '../../../../packages/contracts/src/index.js';
import { TERMINAL_BUDGET, TERMINAL_SCROLLBACK_ROWS } from '../../../../packages/contracts/src/index.js';
import type {
  Cell,
  CellColor,
  CellGrid,
  CellGridRow,
  CellStyle,
  CellStyleRun,
  TerminalSurfaceFrame,
} from '../../../../packages/plugin-api/src/kit/surface-grid.js';
import { AppError } from '../errors.js';
import { stopProcessGroup } from '../backends/shared/codex-app-server.js';
import { terminalAppearanceTone } from './appearance.js';
import { normalizeTerminalKeys } from './key-names.js';
import { muxExecutable } from './mux-bin.js';
import {
  MUX_PROTOCOL_VERSION,
  MuxSessionClient,
  muxRequestBytesOnce,
  muxRequestOnce,
  muxSocketPath,
  muxTargetMissing,
  spawnMuxDaemon,
  type MuxSessionHandlers,
} from './mux-client.js';
import {
  PANE_HANGUP_GRACE_MS,
  isAgentTerminal,
  surfaceFrameTiming,
  terminalName,
  trimTrailingBlankLines,
  type TerminalRuntime,
} from './shared.js';

export interface MuxCreateOptions {
  terminalId: string;
  kind: TerminalInfo['kind'];
  command: string;
  args: string[];
  cwd: string;
  cols: number;
  rows: number;
  env?: Record<string, string>;
  secretEnv?: Record<string, string>;
  appearance?: TerminalAppearance;
  launchMarker?: string;
}

export interface MuxStatus {
  terminalId?: string;
  paneId?: string;
  daemonPid?: number;
  childPid?: number;
  cols: number;
  rows: number;
  alive?: boolean;
  dead?: boolean;
  paneDead?: boolean;
  exitCode?: number | null;
  signal?: number | string | null;
  createdAt?: number;
  lastOutputAt?: number;
  lastOutputAtMs?: number;
  outputSeq?: number;
  outputRevision?: number;
  quietMs?: number;
  cwd?: string;
  foregroundCommand?: string;
  fgCommand?: string;
  paneTitle?: string;
  title?: string;
  commandRunning?: boolean;
  passwordInput?: boolean;
  progress?: TerminalProgress | null;
  meta?: Record<string, string>;
}

export interface MuxSubscribeResult {
  seq: number;
  cols: number;
  rows: number;
  seed?: Buffer;
  cwd?: string;
  foregroundCommand?: string;
  paneTitle?: string;
  commandRunning?: boolean;
  passwordInput?: boolean;
  progress?: TerminalProgress | null;
}

const COMMAND_BLOCK_STATUSES = new Set<TerminalCommandBlock['status']>([
  'prompt',
  'input',
  'running',
  'completed',
  'failed',
]);

/** Normalizes a `riffet-mux` OSC 9;4 progress payload (`{ state, progress? }`) into a `TerminalProgress` or `undefined` on remove/invalid. */
export function normalizeMuxProgress(raw: unknown): TerminalProgress | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const candidate = raw as { state?: unknown; progress?: unknown; value?: unknown };
  const state = candidate.state;
  if (state !== 'set' && state !== 'error' && state !== 'indeterminate' && state !== 'pause') {
    return undefined;
  }
  const rawValue = typeof candidate.progress === 'number' ? candidate.progress : candidate.value;
  if (typeof rawValue === 'number' && Number.isFinite(rawValue) && rawValue >= 0) {
    return { state, value: Math.min(100, Math.round(rawValue)) };
  }
  return { state };
}

/** Normalizes a `riffet-mux` OSC 133 command block payload into a `TerminalCommandBlock`. */
export function normalizeMuxCommandBlock(raw: unknown): TerminalCommandBlock | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== 'number' || !Number.isFinite(obj.id) || obj.id < 0) return undefined;
  if (typeof obj.status !== 'string' || !COMMAND_BLOCK_STATUSES.has(obj.status as TerminalCommandBlock['status'])) {
    return undefined;
  }
  if (typeof obj.startedAtMs !== 'number' || !Number.isFinite(obj.startedAtMs)) return undefined;
  return {
    id: Math.trunc(obj.id),
    cwd: typeof obj.cwd === 'string' ? obj.cwd : '',
    status: obj.status as TerminalCommandBlock['status'],
    startedAtMs: Math.trunc(obj.startedAtMs),
    ...(typeof obj.command === 'string' ? { command: obj.command } : {}),
    ...(typeof obj.finishedAtMs === 'number' && Number.isFinite(obj.finishedAtMs) ? { finishedAtMs: Math.trunc(obj.finishedAtMs) } : {}),
    ...(typeof obj.durationMs === 'number' && Number.isFinite(obj.durationMs) ? { durationMs: Math.max(0, Math.trunc(obj.durationMs)) } : {}),
    ...(typeof obj.exitCode === 'number' && Number.isFinite(obj.exitCode) ? { exitCode: Math.trunc(obj.exitCode) } : {}),
  };
}

export type MuxReadTextMode = 'plain_trimmed' | 'styled' | 'joined' | 'tail';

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
  overscanAbove?: number;
  overscanBelow?: number;
  rowsData: readonly MuxWireRow[];
}

export interface MuxSurfaceWatchOptions {
  mode?: 'sync_or_quiet' | 'sync_only' | 'quiet_only';
  quietMs?: number;
  maxIntervalMs?: number;
  deltaOnly?: boolean;
  overscanAbove?: number;
  overscanBelow?: number;
}

export interface MuxScrollbackRangeOptions {
  screen?: 'primary' | 'alternate';
  startRow: number;
  rowCount: number;
  mode?: 'vt' | 'plain';
  unwrap?: boolean;
  trim?: boolean;
}

export interface MuxScrollbackRangeResult {
  screen: string;
  startRow: number;
  returnedRows: number;
  totalScrollbackRows: number;
  bytes: Buffer;
}

export interface MuxSearchMatch {
  startRow: number;
  startCol: number;
  endRow: number;
  endCol: number;
  viewportStartRow?: number | null;
  viewportEndRow?: number | null;
}

export interface MuxSearchResult {
  needle: string;
  totalMatches: number;
  activeScreen: string;
  truncated: boolean;
  matches: MuxSearchMatch[];
}

export interface MuxSurfaceCaptureOptions {
  overscanAbove?: number;
  overscanBelow?: number;
  forceFull?: boolean;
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

function buildStoredRow(wire: MuxWireRow, frameCols: number): StoredMuxRow {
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
  });
}

function partitionMuxRows(
  payload: Pick<MuxSurfaceFramePayload, 'cols' | 'rows' | 'rowsData'>,
): { viewportRows: readonly StoredMuxRow[]; overscanAboveRows?: readonly CellGridRow[] } {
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
  for (const wireRow of payload.rowsData) {
    const vy = wireRow.viewportY;
    if (typeof vy !== 'number' || !Number.isInteger(vy)) continue;
    if (vy < 0) {
      above.push({
        vy,
        row: Object.freeze({
          text: wireRow.text ?? '',
          ...(wireRow.softWrapped ? { softWrapped: true } : {}),
          ...(wireRow.geometryUnknown ? { geometryUnknown: true } : {}),
        }),
      });
    } else if (vy < payload.rows) {
      viewportRows[vy] = buildStoredRow(wireRow, payload.cols);
    }
  }
  above.sort((a, b) => a.vy - b.vy);
  return {
    viewportRows: Object.freeze(viewportRows),
    ...(above.length > 0 ? { overscanAboveRows: Object.freeze(above.map(entry => entry.row)) } : {}),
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

function validatePayloadGeometry(payload: MuxSurfaceFramePayload): { cols: number; rows: number; cursorX: number; cursorY: number } | undefined {
  const { cols, rows, cursorY } = payload;
  if (!Number.isSafeInteger(cols) || !Number.isSafeInteger(rows) || cols < 1 || rows < 1) return undefined;
  // Map Ghostty's `(cols - 1, cursorPendingWrap=true)` onto the shared contract's `cursorX === cols`.
  const cursorX = payload.cursorPendingWrap && payload.cursorX === cols - 1 ? cols : payload.cursorX;
  if (!Number.isSafeInteger(cursorX) || cursorX < 0 || cursorX > cols || !Number.isSafeInteger(cursorY) || cursorY < 0 || cursorY >= rows) {
    return undefined;
  }
  return { cols, rows, cursorX, cursorY };
}

function assembleMuxSurfaceFrame(
  terminalId: string,
  epoch: number,
  payload: MuxSurfaceFramePayload,
  geometry: { cols: number; rows: number; cursorX: number; cursorY: number },
  grid: MuxCellGrid,
  overscanAboveRows: readonly CellGridRow[] | undefined,
  nextFrameId: () => number,
  runtime?: TerminalRuntime,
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
  const paneId = payload.paneId?.trim() || runtime?.pane || `mux:${terminalName(terminalId)}`;
  const frame: TerminalSurfaceFrame = Object.freeze({
    terminalId,
    paneId,
    epoch,
    ...(runtime ? { streamId: runtime.streamId } : {}),
    frameId: nextFrameId(),
    ...timing,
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
    ...(typeof payload.overscanAbove === 'number' && Number.isFinite(payload.overscanAbove) ? { overscanAbove: payload.overscanAbove } : {}),
    ...(typeof payload.overscanBelow === 'number' && Number.isFinite(payload.overscanBelow) ? { overscanBelow: payload.overscanBelow } : {}),
    ...(overscanAboveRows && overscanAboveRows.length > 0 ? { overscanAboveRows } : {}),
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
  const { viewportRows, overscanAboveRows } = partitionMuxRows(payload);
  const grid = MuxCellGrid.fromStoredRows(
    geometry.cols,
    geometry.rows,
    payload.styleAvailable ?? true,
    Boolean(payload.truncated),
    viewportRows,
  );
  return assembleMuxSurfaceFrame(terminalId, epoch, payload, geometry, grid, overscanAboveRows, nextFrameId, runtime);
}

interface CachedMuxSurface {
  readonly epoch: number;
  readonly outputRevision?: number;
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
  readonly grid: MuxCellGrid;
}

export interface MuxHostDeps {
  stateDir: string;
  socketDirectory: string;
  runtime: Map<string, TerminalRuntime>;
  getTerminalIds(): Map<string, TerminalInfo>;
}

/**
 * Node-side host adapter driving per-terminal `riffet-mux` daemons over Unix domain sockets.
 */
export class MuxHost {
  private readonly lastSurface = new Map<string, CachedMuxSurface>();

  constructor(private readonly deps: MuxHostDeps) {}

  private getLastSurface(terminalId: string): CachedMuxSurface | undefined {
    const entry = this.lastSurface.get(terminalId);
    if (!entry) return undefined;
    this.lastSurface.delete(terminalId);
    this.lastSurface.set(terminalId, entry);
    return entry;
  }

  private setLastSurface(terminalId: string, entry: CachedMuxSurface): void {
    this.lastSurface.delete(terminalId);
    while (this.lastSurface.size >= TERMINAL_BUDGET.surfaceCachedFrames) {
      const oldest = this.lastSurface.keys().next().value;
      if (oldest === undefined) break;
      this.lastSurface.delete(oldest);
    }
    this.lastSurface.set(terminalId, entry);
  }

  invalidateSurfaceCache(terminalId: string): void {
    this.lastSurface.delete(terminalId);
  }

  socketPath(terminalId: string): string {
    return muxSocketPath(this.deps.socketDirectory, terminalId);
  }

  private activeClient(terminalId: string): MuxSessionClient | undefined {
    const rt = this.deps.runtime.get(terminalId);
    return rt?.mux && !rt.mux.isClosed ? rt.mux : undefined;
  }

  private async request<T>(terminalId: string, method: string, params: Record<string, unknown> = {}, timeoutMs = 5_000): Promise<T> {
    const active = this.activeClient(terminalId);
    if (active) return active.requestJson<T>(method, params, timeoutMs);
    return muxRequestOnce<T>(this.socketPath(terminalId), method, params, timeoutMs);
  }

  private async requestBytes<M = Record<string, unknown>>(terminalId: string, method: string, params: Record<string, unknown> = {}, timeoutMs = 5_000): Promise<{ meta: M; bytes: Buffer }> {
    const active = this.activeClient(terminalId);
    if (active) return active.requestBytes<M>(method, params, timeoutMs);
    return muxRequestBytesOnce<M>(this.socketPath(terminalId), method, params, timeoutMs);
  }

  /** Spawns a detached `riffet-mux` daemon for `options.terminalId` and executes `hello` + `create`. */
  async create(options: MuxCreateOptions): Promise<{ daemonPid: number; childPid?: number; paneId: string }> {
    const bin = muxExecutable();
    if (!bin) {
      throw new AppError('MUX_MISSING', 'riffet-mux binary is not installed or not executable', 503);
    }
    const sockPath = this.socketPath(options.terminalId);
    const { pid: daemonPid } = await spawnMuxDaemon({
      bin,
      socketPath: sockPath,
      stateDir: this.deps.stateDir,
      terminalId: options.terminalId,
      deadRetentionMs: TERMINAL_BUDGET.muxDeadRetentionMs,
    });

    let client: MuxSessionClient | undefined;
    try {
      client = await MuxSessionClient.connect(sockPath, {}, 5_000);
      await client.requestJson('hello', { protocol: MUX_PROTOCOL_VERSION, role: 'server' }, 5_000);
      const agent = isAgentTerminal(options.kind);
      const created = await client.requestJson<{ paneId?: string; pid?: number; childPid?: number }>('create', {
        terminalId: options.terminalId,
        command: options.command,
        args: options.args,
        cwd: options.cwd,
        cols: options.cols,
        rows: options.rows,
        env: options.env ?? {},
        ...(options.secretEnv && Object.keys(options.secretEnv).length ? { secretEnv: options.secretEnv } : {}),
        ...(options.appearance ? {
          appearance: {
            fg: options.appearance.foreground,
            bg: options.appearance.background,
            scheme: terminalAppearanceTone(options.appearance),
          },
        } : {}),
        scrollbackMaxBytes: agent ? TERMINAL_BUDGET.muxScrollbackBytesAgent : TERMINAL_BUDGET.muxScrollbackBytesShell,
        scrollbackMaxLines: agent ? TERMINAL_BUDGET.muxScrollbackLinesAgent : TERMINAL_BUDGET.muxScrollbackLinesShell,
        ...(options.launchMarker ? { meta: { launchMarker: options.launchMarker } } : {}),
      }, 10_000);
      const childPid = created.childPid ?? created.pid;
      if (options.launchMarker && childPid && childPid > 0) {
        await client.requestJson('set_meta', {
          entries: { launchMarker: options.launchMarker, launchPid: String(childPid) },
        }, 2_000).catch(() => undefined);
      }
      return {
        daemonPid,
        ...(childPid ? { childPid } : {}),
        paneId: created.paneId?.trim() || `mux:${terminalName(options.terminalId)}`,
      };
    } catch (error) {
      if (client && !client.isClosed) {
        await client.requestJson('kill', { signal: 'SIGKILL', graceMs: 0 }, 2_000).catch(() => undefined);
        await client.requestJson('ack_destroy', {}, 2_000).catch(() => undefined);
        client.close();
      } else {
        await muxRequestOnce(sockPath, 'kill', { signal: 'SIGKILL', graceMs: 0 }, 2_000).catch(() => undefined);
        await muxRequestOnce(sockPath, 'ack_destroy', {}, 2_000).catch(() => undefined);
      }
      if (Number.isSafeInteger(daemonPid) && daemonPid > 0) {
        try {
          process.kill(daemonPid, 'SIGTERM');
        } catch (killError) {
          if ((killError as NodeJS.ErrnoException).code !== 'ESRCH') {
            // Best-effort cleanup; preserve original create error.
          }
        }
      }
      this.cleanupSocketFile(sockPath);
      throw error;
    } finally {
      client?.close();
    }
  }

  /** Connects a persistent `MuxSessionClient` and completes the `hello` handshake. */
  async connect(terminalId: string, handlers: MuxSessionHandlers): Promise<MuxSessionClient> {
    const client = await MuxSessionClient.connect(this.socketPath(terminalId), handlers, 5_000);
    try {
      await client.requestJson('hello', { protocol: MUX_PROTOCOL_VERSION, role: 'server' }, 5_000);
      return client;
    } catch (error) {
      client.close();
      throw error;
    }
  }

  async subscribe(
    client: MuxSessionClient,
    options: {
      wantSeed: boolean;
      maxScrollbackRows?: number;
      streamMode?: 'raw' | 'sync_paced';
      paceMs?: number;
      maxHoldMs?: number;
    },
    onWireResult?: (result: MuxSubscribeResult) => void,
  ): Promise<MuxSubscribeResult> {
    type SubscribeMeta = {
      seq?: number;
      cols?: number;
      rows?: number;
      cwd?: string;
      foregroundCommand?: string;
      fgCommand?: string;
      paneTitle?: string;
      title?: string;
      commandRunning?: boolean;
      passwordInput?: boolean;
      progress?: unknown;
    };
    const normalize = ({ meta: res, bytes }: { meta: SubscribeMeta; bytes: Buffer }): MuxSubscribeResult => {
      const progress = normalizeMuxProgress(res.progress);
      return {
        seq: res.seq ?? 0,
        cols: res.cols ?? 80,
        rows: res.rows ?? 24,
        ...(options.wantSeed ? { seed: bytes } : {}),
        ...(res.cwd ? { cwd: res.cwd } : {}),
        ...(res.foregroundCommand || res.fgCommand ? { foregroundCommand: res.foregroundCommand ?? res.fgCommand } : {}),
        ...(res.paneTitle || res.title ? { paneTitle: res.paneTitle ?? res.title } : {}),
        ...(res.commandRunning !== undefined ? { commandRunning: res.commandRunning } : {}),
        ...(typeof res.passwordInput === 'boolean' ? { passwordInput: res.passwordInput } : {}),
        ...(res.progress !== undefined ? { progress: progress ?? null } : {}),
      };
    };

    const raw = await client.requestBytes<SubscribeMeta>('subscribe', {
      wantSeed: options.wantSeed,
      maxScrollbackRows: options.maxScrollbackRows ?? TERMINAL_SCROLLBACK_ROWS,
      ...(options.streamMode !== undefined ? { streamMode: options.streamMode } : {}),
      ...(options.paceMs !== undefined ? { paceMs: options.paceMs } : {}),
      ...(options.maxHoldMs !== undefined ? { maxHoldMs: options.maxHoldMs } : {}),
    }, 10_000, onWireResult ? frame => onWireResult(normalize(frame)) : undefined);

    return normalize(raw);
  }

  async unsubscribe(client: MuxSessionClient): Promise<void> {
    if (client.isClosed) return;
    await client.requestJson('unsubscribe', {}, 2_000).catch(() => undefined);
  }

  async watchSurface(
    client: MuxSessionClient,
    options: MuxSurfaceWatchOptions = {},
  ): Promise<{ outputRevision?: number }> {
    const params: Record<string, unknown> = {
      ...(options.mode !== undefined ? { mode: options.mode } : {}),
      ...(options.quietMs !== undefined ? { quietMs: options.quietMs } : {}),
      ...(options.maxIntervalMs !== undefined ? { maxIntervalMs: options.maxIntervalMs } : {}),
      ...(options.deltaOnly !== undefined ? { deltaOnly: options.deltaOnly } : {}),
      ...(options.overscanAbove !== undefined ? { overscanAbove: options.overscanAbove } : {}),
      ...(options.overscanBelow !== undefined ? { overscanBelow: options.overscanBelow } : {}),
    };
    const res = await client.requestJson<{ outputRevision?: number }>('watch_surface', params, 5_000);
    return typeof res?.outputRevision === 'number' ? { outputRevision: res.outputRevision } : {};
  }

  async unwatchSurface(client: MuxSessionClient): Promise<void> {
    if (client.isClosed) return;
    await client.requestJson('unwatch_surface', {}, 2_000).catch(() => undefined);
  }

  writeInput(terminalId: string, bytes: Uint8Array): void {
    const active = this.activeClient(terminalId);
    if (!active) throw new AppError('TERMINAL_DETACHED', 'Terminal is reconnecting; input was not sent', 409);
    active.writeInput(bytes);
  }

  async paste(terminalId: string, text: string): Promise<void> {
    const payload = text.replace(/\x1b\[20[01]~/g, '');
    if (!payload) return;
    await this.request(terminalId, 'paste', { text: payload }, 5_000);
  }

  async sendKeys(terminalId: string, keys: readonly string[]): Promise<void> {
    if (!keys.length) return;
    await this.request(terminalId, 'send_keys', { keys: normalizeTerminalKeys(keys) }, 5_000);
  }

  async resize(terminalId: string, cols: number, rows: number): Promise<void> {
    this.invalidateSurfaceCache(terminalId);
    try {
      await this.request(terminalId, 'resize', { cols, rows }, 5_000);
    } finally {
      this.invalidateSurfaceCache(terminalId);
    }
  }

  async setAppearance(terminalId: string, appearance: TerminalAppearance | undefined): Promise<void> {
    this.invalidateSurfaceCache(terminalId);
    try {
      await this.request(terminalId, 'set_appearance', appearance
        ? { fg: appearance.foreground, bg: appearance.background, scheme: terminalAppearanceTone(appearance) }
        : { reset: true }, 5_000);
    } finally {
      this.invalidateSurfaceCache(terminalId);
    }
  }

  /**
   * Applies a full or incremental `riffet-mux` surface payload against this terminal's cached baseline.
   * Updates `lastSurface` only for regular viewport frames without overscan.
   */
  applySurfacePayload(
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
    const prev = !hasOverscan && !forceFull ? this.getLastSurface(terminalId) : undefined;
    const prevMatches = prev !== undefined
      && prev.epoch === epoch
      && prev.cols === cols
      && prev.rows === rows
      && prev.alternateScreen === Boolean(payload.alternateScreen);

    let grid: MuxCellGrid;
    let overscanAboveRows: readonly CellGridRow[] | undefined;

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
    );

    if (!hasOverscan) {
      this.setLastSurface(terminalId, {
        epoch,
        ...(built.frame.outputRevision !== undefined ? { outputRevision: built.frame.outputRevision } : {}),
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
        grid,
      });
    }

    return built;
  }

  private reuseUnchangedSurface(
    terminalId: string,
    epoch: number,
    prev: CachedMuxSurface,
    outputRevision: number | undefined,
    quietMs: number | undefined,
    nextFrameId: () => number,
    runtime?: TerminalRuntime,
  ): { frame: TerminalSurfaceFrame; raw: readonly string[] } {
    const rev = typeof outputRevision === 'number' && Number.isFinite(outputRevision)
      ? outputRevision
      : prev.outputRevision;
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
      grid: prev.grid,
    });
    if (this.lastSurface.get(terminalId) === prev) {
      this.setLastSurface(terminalId, prev);
    }
    return { frame, raw: prev.grid.storedRows().map(row => row.text) };
  }

  async surfaceFrame(
    terminalId: string,
    epoch: number,
    nextFrameId: () => number,
    runtime?: TerminalRuntime,
    options?: MuxSurfaceCaptureOptions,
  ): Promise<{ frame: TerminalSurfaceFrame; raw: readonly string[] } | undefined> {
    const overscanAbove = options?.overscanAbove && options.overscanAbove > 0 ? options.overscanAbove : 0;
    const overscanBelow = options?.overscanBelow && options.overscanBelow > 0 ? options.overscanBelow : 0;
    const hasOverscan = overscanAbove > 0 || overscanBelow > 0;
    const prev = !hasOverscan && !options?.forceFull ? this.getLastSurface(terminalId) : undefined;
    const canIncremental = prev !== undefined && prev.epoch === epoch && prev.outputRevision !== undefined;

    const params: Record<string, unknown> = {
      ...(canIncremental ? { sinceRevision: prev.outputRevision, deltaOnly: true } : {}),
      ...(overscanAbove > 0 ? { overscanAbove } : {}),
      ...(overscanBelow > 0 ? { overscanBelow } : {}),
    };

    type SurfaceFrameResponse =
      | { unchanged: true; outputRevision?: number; quietMs?: number }
      | { frame?: MuxSurfaceFramePayload }
      | MuxSurfaceFramePayload;

    const res = await this.request<SurfaceFrameResponse>(terminalId, 'surface_frame', params, 5_000);
    if (res && typeof res === 'object' && 'unchanged' in res && res.unchanged === true) {
      if (canIncremental) {
        return this.reuseUnchangedSurface(terminalId, epoch, prev, res.outputRevision, res.quietMs, nextFrameId, runtime);
      }
      const fullRes = await this.request<{ frame?: MuxSurfaceFramePayload } | MuxSurfaceFramePayload>(terminalId, 'surface_frame', {}, 5_000);
      const fullPayload = fullRes && typeof fullRes === 'object' && 'frame' in fullRes && fullRes.frame
        ? fullRes.frame
        : (fullRes as MuxSurfaceFramePayload);
      return this.applySurfacePayload(terminalId, epoch, fullPayload, nextFrameId, runtime, true);
    }

    const payload = res && typeof res === 'object' && 'frame' in res && res.frame
      ? res.frame
      : (res as MuxSurfaceFramePayload);
    const applied = this.applySurfacePayload(terminalId, epoch, payload, nextFrameId, runtime, options?.forceFull);
    if (!applied && payload?.delta) {
      const fullRes = await this.request<{ frame?: MuxSurfaceFramePayload } | MuxSurfaceFramePayload>(
        terminalId,
        'surface_frame',
        {
          ...(overscanAbove > 0 ? { overscanAbove } : {}),
          ...(overscanBelow > 0 ? { overscanBelow } : {}),
        },
        5_000,
      );
      const fullPayload = fullRes && typeof fullRes === 'object' && 'frame' in fullRes && fullRes.frame
        ? fullRes.frame
        : (fullRes as MuxSurfaceFramePayload);
      return this.applySurfacePayload(terminalId, epoch, fullPayload, nextFrameId, runtime, true);
    }
    return applied;
  }

  async readScrollbackRange(
    terminalId: string,
    options: MuxScrollbackRangeOptions,
    timeoutMs = 5_000,
  ): Promise<MuxScrollbackRangeResult> {
    type ScrollbackRangeMeta = {
      screen?: string;
      startRow?: number;
      returnedRows?: number;
      totalScrollbackRows?: number;
    };
    const params: Record<string, unknown> = {
      startRow: options.startRow,
      rowCount: options.rowCount,
      ...(options.screen !== undefined ? { screen: options.screen } : {}),
      ...(options.mode !== undefined ? { mode: options.mode } : {}),
      ...(options.unwrap !== undefined ? { unwrap: options.unwrap } : {}),
      ...(options.trim !== undefined ? { trim: options.trim } : {}),
    };
    const { meta, bytes } = await this.requestBytes<ScrollbackRangeMeta>(
      terminalId,
      'read_scrollback_range',
      params,
      timeoutMs,
    );
    return {
      screen: meta.screen ?? options.screen ?? 'primary',
      startRow: meta.startRow ?? options.startRow,
      returnedRows: meta.returnedRows ?? 0,
      totalScrollbackRows: meta.totalScrollbackRows ?? 0,
      bytes,
    };
  }

  async search(
    terminalId: string,
    needle: string,
    maxMatches?: number,
    timeoutMs = 5_000,
  ): Promise<MuxSearchResult> {
    const params: Record<string, unknown> = {
      needle,
      ...(maxMatches !== undefined ? { maxMatches } : {}),
    };
    const res = await this.request<Partial<MuxSearchResult>>(terminalId, 'search', params, timeoutMs);
    return {
      needle: res.needle ?? needle,
      totalMatches: res.totalMatches ?? 0,
      activeScreen: res.activeScreen ?? 'primary',
      truncated: Boolean(res.truncated),
      matches: Array.isArray(res.matches) ? res.matches : [],
    };
  }

  async readText(terminalId: string, mode: MuxReadTextMode, scrollbackRows?: number, timeoutMs = 5_000): Promise<string | undefined> {
    try {
      const res = await this.request<{ text?: string } | string>(
        terminalId,
        'read_text',
        { mode, ...(scrollbackRows !== undefined ? { scrollbackRows } : {}) },
        timeoutMs,
      );
      const text = typeof res === 'string' ? res : res?.text;
      if (typeof text !== 'string') return undefined;
      return mode === 'plain_trimmed' || mode === 'tail' ? trimTrailingBlankLines(text) : text;
    } catch {
      return undefined;
    }
  }

  async gridDiagnostics(terminalId: string): Promise<TerminalGridDiagnostics> {
    const raw = await this.request<
      | { diagnostics?: { cols: number; rows: number; cursorRow?: number; cursorY?: number; lastContentRow?: number | null } }
      | { cols: number; rows: number; cursorRow?: number; cursorY?: number; lastContentRow?: number | null }
    >(terminalId, 'grid_diagnostics', {}, 5_000);
    const res = raw && typeof raw === 'object' && 'diagnostics' in raw && raw.diagnostics
      ? raw.diagnostics
      : (raw as { cols: number; rows: number; cursorRow?: number; cursorY?: number; lastContentRow?: number | null });
    const cursorRow = res.cursorRow ?? (typeof res.cursorY === 'number' ? res.cursorY + 1 : 1);
    let lastContentRow = res.lastContentRow;
    if (lastContentRow === undefined) {
      const screen = await this.readText(terminalId, 'plain_trimmed', 0, 2_000);
      if (screen !== undefined) {
        const lines = screen.split('\n');
        const idx = lines.findLastIndex(line => line.trim());
        lastContentRow = idx >= 0 ? idx + 1 : null;
      } else {
        lastContentRow = null;
      }
    }
    return {
      cols: res.cols,
      rows: res.rows,
      cursorRow,
      lastContentRow: lastContentRow ?? null,
    };
  }

  async scrollbackStats(terminalId: string): Promise<{ cols: number; rows: number; scrollbackRows: number } | undefined> {
    try {
      const raw = await this.request<
        | { diagnostics?: { cols?: number; rows?: number; scrollbackRows?: number } }
        | { cols?: number; rows?: number; scrollbackRows?: number }
      >(terminalId, 'grid_diagnostics', {}, 5_000);
      const res = raw && typeof raw === 'object' && 'diagnostics' in raw && raw.diagnostics ? raw.diagnostics : (raw as { cols?: number; rows?: number; scrollbackRows?: number });
      if (typeof res.cols !== 'number' || typeof res.rows !== 'number') return undefined;
      return { cols: res.cols, rows: res.rows, scrollbackRows: Math.max(0, res.scrollbackRows ?? 0) };
    } catch {
      return undefined;
    }
  }

  async getMeta(terminalId: string, keys?: readonly string[], timeoutMs = 2_000): Promise<Record<string, string>> {
    const res = await this.request<{ meta?: Record<string, unknown>; values?: Record<string, unknown> } | Record<string, unknown>>(
      terminalId,
      'get_meta',
      keys?.length === 1 ? { key: keys[0] } : {},
      timeoutMs,
    );
    if (!res || typeof res !== 'object') return {};
    if (keys?.length === 1 && 'value' in res) {
      const val = (res as { value?: unknown }).value;
      return typeof val === 'string' ? { [keys[0]!]: val } : {};
    }
    const source = ('meta' in res && res.meta && typeof res.meta === 'object'
      ? res.meta
      : 'values' in res && res.values && typeof res.values === 'object'
        ? res.values
        : res) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(source)) {
      if (keys && !keys.includes(k)) continue;
      if (typeof v === 'string') out[k] = v;
    }
    return out;
  }

  async setMeta(terminalId: string, values: Record<string, string>, timeoutMs = 2_000): Promise<void> {
    await this.request(terminalId, 'set_meta', { entries: values }, timeoutMs);
  }

  async readOutputTail(terminalId: string, maxBytes = TERMINAL_BUDGET.muxOutputTailBytes, timeoutMs = 5_000): Promise<Buffer> {
    const res = await this.requestBytes(terminalId, 'read_output_tail', { maxBytes }, timeoutMs);
    return res.bytes;
  }

  async commandBlocks(terminalId: string, limit = 64, timeoutMs = 5_000): Promise<TerminalCommandBlock[]> {
    const clamped = Number.isFinite(limit) ? Math.max(1, Math.min(256, Math.trunc(limit))) : 64;
    const res = await this.request<{ blocks?: unknown[] } | unknown[]>(
      terminalId,
      'command_blocks',
      { limit: clamped },
      timeoutMs,
    );
    const rawBlocks = Array.isArray(res) ? res : Array.isArray(res?.blocks) ? res.blocks : [];
    const blocks: TerminalCommandBlock[] = [];
    for (const raw of rawBlocks) {
      const normalized = normalizeMuxCommandBlock(raw);
      if (normalized) blocks.push(normalized);
    }
    return blocks;
  }

  async status(terminalId: string, timeoutMs = 2_000): Promise<MuxStatus | undefined> {
    try {
      const raw = await this.request<MuxStatus & { progress?: unknown }>(terminalId, 'status', {}, timeoutMs);
      if (!raw || typeof raw !== 'object') return raw;
      const progress = normalizeMuxProgress(raw.progress);
      return {
        ...raw,
        ...(raw.progress !== undefined ? { progress: progress ?? null } : {}),
      };
    } catch {
      return undefined;
    }
  }

  async hasSession(terminalId: string, timeoutMs = 2_000): Promise<boolean> {
    try {
      await this.request<MuxStatus>(terminalId, 'status', {}, timeoutMs);
      return true;
    } catch (error) {
      if (muxTargetMissing(error)) return false;
      throw error;
    }
  }

  private isDeadStatus(st: MuxStatus): boolean {
    return Boolean(st.paneDead ?? st.dead ?? (st.alive === false));
  }

  async paneExitCode(terminalId: string, timeoutMs = 2_000): Promise<number | null | undefined> {
    const st = await this.status(terminalId, timeoutMs);
    if (!st || !this.isDeadStatus(st)) return undefined;
    if (typeof st.exitCode === 'number') return st.exitCode;
    if (typeof st.signal === 'number' && st.signal > 0) return 128 + st.signal;
    return null;
  }

  async livePanePid(terminalId: string, timeoutMs = 2_000): Promise<number | undefined> {
    const st = await this.status(terminalId, timeoutMs);
    if (!st || this.isDeadStatus(st)) return undefined;
    return typeof st.childPid === 'number' && Number.isSafeInteger(st.childPid) && st.childPid > 0 ? st.childPid : undefined;
  }

  async kill(terminalId: string, signal: 'SIGTERM' | 'SIGKILL' = 'SIGTERM', graceMs = PANE_HANGUP_GRACE_MS): Promise<void> {
    this.invalidateSurfaceCache(terminalId);
    try {
      await this.request(terminalId, 'kill', { signal, graceMs }, Math.max(3_000, graceMs + 2_000));
      await this.request(terminalId, 'ack_destroy', {}, 2_000).catch(() => undefined);
    } catch (error) {
      if (!muxTargetMissing(error)) throw error;
    } finally {
      this.invalidateSurfaceCache(terminalId);
      this.cleanupSocketFile(this.socketPath(terminalId));
    }
  }

  async ackDestroy(terminalId: string): Promise<void> {
    this.invalidateSurfaceCache(terminalId);
    try {
      await this.request(terminalId, 'ack_destroy', {}, 2_000);
    } catch (error) {
      if (!muxTargetMissing(error)) {
        // Best-effort destruction; do not mask terminal exit completion.
      }
    } finally {
      this.invalidateSurfaceCache(terminalId);
      this.cleanupSocketFile(this.socketPath(terminalId));
    }
  }

  /** Lists live `mux` terminal activity timestamps in milliseconds. */
  async paneActivity(timeoutMs = 2_000): Promise<Map<string, number>> {
    const activity = new Map<string, number>();
    const muxTerminals = [...this.deps.getTerminalIds().values()].filter(t => t.host === 'mux' && t.state !== 'exited');
    await Promise.all(muxTerminals.map(async terminal => {
      const st = await this.status(terminal.id, timeoutMs);
      if (!st || this.isDeadStatus(st)) return;
      const ts = st.lastOutputAtMs ?? st.lastOutputAt;
      if (ts && Number.isSafeInteger(ts) && ts > 0) {
        activity.set(terminal.id, ts);
      }
    }));
    return activity;
  }

  /**
   * Probes every non-exited `mux` terminal: returns live `{ terminalId, pid }` entries plus `missingIds`
   * for terminals confirmed absent (socket gone) or dead. Transient timeouts leave a terminal unknown.
   */
  async paneProcessSnapshot(timeoutMs = 2_000): Promise<{ panes: Array<{ terminalId: string; pid: number }>; missingIds: string[] }> {
    const muxTerminals = [...this.deps.getTerminalIds().values()].filter(t => t.host === 'mux' && t.state !== 'exited');
    const panes: Array<{ terminalId: string; pid: number }> = [];
    const missingIds: string[] = [];
    await Promise.all(muxTerminals.map(async terminal => {
      try {
        const st = await this.request<MuxStatus>(terminal.id, 'status', {}, timeoutMs);
        if (this.isDeadStatus(st)) {
          missingIds.push(terminal.id);
          return;
        }
        if (st.childPid && st.childPid > 0) {
          panes.push({ terminalId: terminal.id, pid: st.childPid });
        }
      } catch (error) {
        if (muxTargetMissing(error)) {
          missingIds.push(terminal.id);
        }
      }
    }));
    return { panes, missingIds };
  }

  /** Lists `{ terminalId, pid }` for every live `mux` terminal hosted by this service. */
  async paneProcesses(timeoutMs = 2_000): Promise<Array<{ terminalId: string; pid: number }>> {
    return (await this.paneProcessSnapshot(timeoutMs)).panes;
  }

  /** Reaps stray `cw-*.sock` daemons in `socketDirectory` whose store record is missing or exited. */
  async reapStraySessions(minAgeMs: number, now = Date.now(), timeoutMs = 2_000): Promise<string[]> {
    const entries = this.listSocketFiles();
    if (!entries.length) return [];
    const byName = new Map<string, TerminalInfo>();
    for (const terminal of this.deps.getTerminalIds().values()) {
      byName.set(terminalName(terminal.id), terminal);
    }

    const reaped: string[] = [];
    for (const file of entries) {
      const name = file.slice(0, -'.sock'.length);
      const record = byName.get(name);
      if (record && record.state !== 'exited') continue;
      const sockPath = join(this.deps.socketDirectory, file);
      const sockMtimeMs = (): number | undefined => {
        try {
          const mtime = statSync(sockPath).mtimeMs;
          return Number.isFinite(mtime) && mtime > 0 ? mtime : undefined;
        } catch {
          return undefined;
        }
      };
      let statusMissing = false;
      const st = await muxRequestOnce<MuxStatus>(sockPath, 'status', {}, timeoutMs).catch(error => {
        statusMissing = muxTargetMissing(error);
        return undefined;
      });
      if (!st) {
        const mtime = sockMtimeMs();
        if (mtime === undefined || now - mtime < minAgeMs) continue;
        if (statusMissing) this.cleanupSocketFile(sockPath);
        continue;
      }
      const createdAt = typeof st.createdAt === 'number' && Number.isFinite(st.createdAt) && st.createdAt > 0
        ? st.createdAt
        : sockMtimeMs();
      if (createdAt === undefined || now - createdAt < minAgeMs) continue;
      await muxRequestOnce(sockPath, 'kill', { signal: 'SIGTERM', graceMs: PANE_HANGUP_GRACE_MS }, timeoutMs).catch(() => undefined);
      if (st.childPid && st.childPid > 0) {
        await stopProcessGroup(st.childPid, PANE_HANGUP_GRACE_MS).catch(() => undefined);
      }
      await muxRequestOnce(sockPath, 'ack_destroy', {}, timeoutMs).catch(() => undefined);
      this.cleanupSocketFile(sockPath);
      reaped.push(name);
    }
    return reaped;
  }

  /** Terminates every `riffet-mux` daemon inside this service's socket directory (used for ephemeral instances). */
  async killAllInSocketDir(): Promise<void> {
    this.lastSurface.clear();
    const entries = this.listSocketFiles();
    await Promise.allSettled(entries.map(async file => {
      const sockPath = join(this.deps.socketDirectory, file);
      await muxRequestOnce(sockPath, 'kill', { signal: 'SIGKILL', graceMs: 0 }, 2_000).catch(() => undefined);
      await muxRequestOnce(sockPath, 'ack_destroy', {}, 2_000).catch(() => undefined);
      this.cleanupSocketFile(sockPath);
    }));
  }

  private listSocketFiles(): string[] {
    try {
      return readdirSync(this.deps.socketDirectory).filter(name => name.startsWith('cw-') && name.endsWith('.sock'));
    } catch {
      return [];
    }
  }

  private cleanupSocketFile(sockPath: string): void {
    try { unlinkSync(sockPath); } catch { /* already gone */ }
    try { unlinkSync(`${sockPath}.lock`); } catch { /* already gone */ }
  }
}
