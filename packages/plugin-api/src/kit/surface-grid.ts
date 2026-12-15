export type CellColor =
  | 'default'
  | { readonly kind: 'indexed'; readonly value: number }
  | { readonly kind: 'rgb'; readonly r: number; readonly g: number; readonly b: number };

export interface CellStyle {
  readonly fg: CellColor;
  readonly bg: CellColor;
  readonly dim: boolean;
  readonly bold: boolean;
  readonly inverse: boolean;
  readonly underline: boolean;
}

export interface Cell {
  readonly char: string;
  readonly width: 0 | 1 | 2;
  readonly continuation: boolean;
  readonly style: CellStyle;
}

export interface CellStyleRun {
  readonly start: number;
  /** Exclusive end in physical columns. */
  readonly end: number;
  readonly style: CellStyle;
}

export interface CellGridRow {
  readonly text: string;
  readonly geometryUnknown?: boolean;
  /** True when this physical row soft-wrapped onto the following row (natively reported by riffet-mux). */
  readonly softWrapped?: boolean;
  /** Native physical row identity reported by the terminal host, used to separate scroll growth from in-place updates. */
  readonly rowId?: string;
  /** True when the terminal host marked this physical row repainted in the latest update. */
  readonly dirty?: boolean;
}

export interface TerminalSurfaceModes {
  readonly bracketedPaste: boolean;
  readonly applicationCursor: boolean;
  readonly focusReporting: boolean;
  readonly kittyKeyboardFlags: number;
}

export interface CellGrid {
  readonly cols: number;
  readonly rows: number;
  readonly styleAvailable: boolean;
  readonly truncated: boolean;
  row(y: number): CellGridRow | undefined;
  cell(x: number, y: number): Cell | undefined;
  rowText(y: number): string | undefined;
  styledRuns(y: number): readonly CellStyleRun[];
  plainText(): string;
}

export interface TerminalWriteReceipt {
  /** The host finished writing this operation to the PTY. Absent on queue-only hosts. */
  readonly writeComplete?: boolean;
  readonly bytesWritten?: number;
  readonly outputRevision?: number;
  readonly surfaceEpoch?: number;
}

export interface TerminalSurfaceFrame {
  readonly terminalId: string;
  readonly paneId: string;
  readonly epoch: number;
  readonly streamId?: string;
  readonly frameId: number;
  readonly outputRevision?: number;
  readonly capturedAt: number;
  readonly lastOutputAt?: number;
  readonly quietMs?: number;
  readonly coverage: 'continuous' | 'gap' | 'detached';
  readonly cols: number;
  readonly rows: number;
  readonly cursorX: number;
  readonly cursorY: number;
  readonly cursorVisible: boolean;
  readonly alternateScreen: boolean;
  readonly paneInMode: boolean;
  readonly paneDead: boolean;
  readonly truncated?: boolean;
  readonly grid: CellGrid;
  readonly dirty?: 'none' | 'partial' | 'full';
  readonly passwordInput?: boolean;
  readonly surfaceEpoch?: number;
  readonly syncActive?: boolean;
  readonly modes?: TerminalSurfaceModes;
  readonly cursorVisualStyle?: 'bar' | 'block' | 'underline' | 'block_hollow';
  readonly overscanAbove?: number;
  readonly overscanBelow?: number;
  /** Captured physical rows above the viewport when overscanAbove > 0 (oldest to newest). */
  readonly overscanAboveRows?: readonly CellGridRow[];
  /** Captured physical rows below the viewport when overscanBelow > 0 (top to bottom). */
  readonly overscanBelowRows?: readonly CellGridRow[];
}

interface DecodeOptions {
  readonly cols: number;
  readonly rows: number;
  readonly styled: boolean;
  readonly maxCells?: number;
}

interface DecodedRow extends CellGridRow {
  readonly columns: number;
  readonly textColumns: number;
  readonly offsets?: Int32Array;
  readonly runs: readonly CellStyleRun[];
}

const MAX_CELLS = 250_000;
const MAX_INPUT_UNITS = 512 * 1024; // UTF-16 code units scanned, including control strings
const MAX_SGR_SEQUENCES = 16_384;
const MAX_SGR_PARAMETERS = 128; // maximum length of one parameter string
const CONTINUATION = -1;
const DEFAULT_STYLE: CellStyle = Object.freeze({
  fg: 'default', bg: 'default', dim: false, bold: false, inverse: false, underline: false,
});
const NO_RUNS: readonly CellStyleRun[] = Object.freeze([]);
const BLANK_CELL: Cell = Object.freeze({ char: ' ', width: 1, continuation: false, style: DEFAULT_STYLE });
const MARK = /\p{Mark}/u;
const EMOJI_PRESENTATION = /\p{Emoji_Presentation}/u;

function indexed(value: number): CellColor {
  return Object.freeze({ kind: 'indexed', value });
}

function byte(input: string | undefined): number | undefined {
  if (input === undefined || !/^\d{1,3}$/.test(input)) return undefined;
  const value = Number(input);
  return value <= 255 ? value : undefined;
}

function extendedColor(mode: string | undefined, values: readonly string[]): CellColor | undefined {
  if (mode === '5') {
    const value = byte(values[0]);
    return value === undefined ? undefined : indexed(value);
  }
  if (mode === '2') {
    const [r, g, b] = values.map(byte);
    if (r !== undefined && g !== undefined && b !== undefined) return Object.freeze({ kind: 'rgb', r, g, b });
  }
  return undefined;
}

function sameColor(a: CellColor, b: CellColor): boolean {
  if (a === b) return true;
  if (a === 'default' || b === 'default') return false;
  if (a.kind === 'indexed') return b.kind === 'indexed' && a.value === b.value;
  return b.kind === 'rgb' && a.r === b.r && a.g === b.g && a.b === b.b;
}

function sameStyle(a: CellStyle, b: CellStyle): boolean {
  return a === b || (a.dim === b.dim && a.bold === b.bold && a.inverse === b.inverse &&
    a.underline === b.underline && sameColor(a.fg, b.fg) && sameColor(a.bg, b.bg));
}

function applySgr(pen: CellStyle, parameters: string): CellStyle {
  if (parameters === '' || parameters === '0') return DEFAULT_STYLE;
  let { fg, bg, dim, bold, inverse, underline } = pen;
  const fields = parameters.split(';');
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    const subparameters = field.includes(':') ? field.split(':') : undefined;
    const code = Number(subparameters?.[0] ?? field);
    switch (code) {
      case 0:
        ({ fg, bg, dim, bold, inverse, underline } = DEFAULT_STYLE);
        break;
      case 1: bold = true; break;
      case 2: dim = true; break;
      case 4: underline = subparameters?.[1] !== '0'; break;
      case 7: inverse = true; break;
      case 22: bold = false; dim = false; break;
      case 24: underline = false; break;
      case 27: inverse = false; break;
      case 39: fg = 'default'; break;
      case 49: bg = 'default'; break;
      case 38:
      case 48:
      case 58: { // Underline color is outside CellStyle but still consumes its parameters.
        let color: CellColor | undefined;
        if (subparameters) {
          const mode = subparameters[1];
          const start = mode === '2' && subparameters.length === 6 ? 3 : 2;
          const count = mode === '2' ? 3 : 1;
          if (subparameters.length === start + count) color = extendedColor(mode, subparameters.slice(start));
        } else {
          const mode = fields[++i];
          const count = mode === '2' ? 3 : mode === '5' ? 1 : 0;
          color = extendedColor(mode, fields.slice(i + 1, i + 1 + count));
          i += count;
        }
        if (color !== undefined) {
          if (code === 38) fg = color;
          else if (code === 48) bg = color;
        }
        break;
      }
      default:
        if (code >= 30 && code <= 37) fg = indexed(code - 30);
        else if (code >= 40 && code <= 47) bg = indexed(code - 40);
        else if (code >= 90 && code <= 97) fg = indexed(code - 90 + 8);
        else if (code >= 100 && code <= 107) bg = indexed(code - 100 + 8);
    }
  }
  const next = { fg, bg, dim, bold, inverse, underline };
  if (sameStyle(next, pen)) return pen;
  if (sameStyle(next, DEFAULT_STYLE)) return DEFAULT_STYLE;
  return Object.freeze(next);
}

/** The fixed-width East Asian ranges used for terminal columns. */
function isEastAsianWide(code: number): boolean {
  return (code >= 0x1100 && code <= 0x115f) ||
    code === 0x2329 || code === 0x232a ||
    (code >= 0x2e80 && code <= 0x3247 && code !== 0x303f) ||
    (code >= 0x3250 && code <= 0xa4cf) ||
    (code >= 0xa960 && code <= 0xa97c) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe10 && code <= 0xfe19) ||
    (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff01 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x16fe0 && code <= 0x18dff) ||
    (code >= 0x1aff0 && code <= 0x1b2ff) ||
    (code >= 0x1d300 && code <= 0x1d356) ||
    (code >= 0x1d360 && code <= 0x1d376) ||
    (code >= 0x1f200 && code <= 0x1f251) ||
    (code >= 0x1f260 && code <= 0x1f265) ||
    (code >= 0x20000 && code <= 0x3fffd);
}

function appendRun(runs: CellStyleRun[], start: number, end: number, style: CellStyle): void {
  if (start < end) runs.push(Object.freeze({ start, end, style }));
}

function styleAt(runs: readonly CellStyleRun[], column: number): CellStyle {
  let low = 0;
  let high = runs.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const run = runs[middle];
    if (column < run.start) high = middle;
    else if (column >= run.end) low = middle + 1;
    else return run.style;
  }
  return DEFAULT_STYLE;
}

class CapturedGrid implements CellGrid {
  readonly #decodedRows: readonly DecodedRow[];

  constructor(
    readonly cols: number,
    readonly rows: number,
    readonly styleAvailable: boolean,
    readonly truncated: boolean,
    decodedRows: readonly DecodedRow[],
  ) {
    this.#decodedRows = decodedRows;
    Object.freeze(this);
  }

  row(y: number): CellGridRow | undefined {
    const row = this.#decodedRows[y];
    if (row) return row.geometryUnknown ? { text: row.text, geometryUnknown: true } : { text: row.text };
  }

  cell(x: number, y: number): Cell | undefined {
    const row = this.#decodedRows[y];
    if (!row || !Number.isInteger(x) || x < 0 || x >= row.columns) return undefined;
    if (x >= row.textColumns) return BLANK_CELL;
    const { text, offsets, runs } = row;
    const offset = offsets ? offsets[x] : x;
    const style = styleAt(runs, x);
    if (offset === CONTINUATION) return { char: '', width: 0, continuation: true, style };
    const next = offsets ? offsets[x + 1] : x + 1;
    const width = next === CONTINUATION ? 2 : 1;
    return {
      char: text.slice(offset, width === 2 ? offsets![x + 2] : next),
      width, continuation: false, style,
    };
  }

  rowText(y: number): string | undefined {
    return this.#decodedRows[y]?.text;
  }

  styledRuns(y: number): readonly CellStyleRun[] {
    return this.#decodedRows[y]?.runs ?? NO_RUNS;
  }

  plainText(): string {
    return this.#decodedRows.map(row => row.text).join('\n');
  }
}

/** Decode a tmux capture. Each input string is a physical row with octal escapes already decoded. */
export function decodeSurfaceGrid(rawLines: readonly string[], { cols, rows, styled, maxCells }: DecodeOptions): CellGrid {
  cols = Number.isSafeInteger(cols) && cols > 0 ? cols : 0;
  rows = Number.isSafeInteger(rows) && rows > 0 ? rows : 0;
  let cellsLeft = maxCells !== undefined && Number.isSafeInteger(maxCells)
    ? Math.max(0, Math.min(maxCells, MAX_CELLS))
    : MAX_CELLS;
  let inputLeft = MAX_INPUT_UNITS;
  let sgrLeft = MAX_SGR_SEQUENCES;
  let pen = DEFAULT_STYLE;
  let stringControl: 'osc' | 'st' | undefined;
  let truncated = false;
  let exhaustedStyles = false;
  const decodedRows: DecodedRow[] = [];
  for (let y = 0; y < rows && y < rawLines.length && cols > 0 && cellsLeft > 0 && inputLeft > 0; y++) {
    const raw = rawLines[y];
    const limit = Math.min(raw.length, inputLeft);
    const columns = Math.min(cols, cellsLeft);
    const runs: CellStyleRun[] = [];
    let runStart = 0;
    let runStyle = DEFAULT_STYLE;
    let geometryUnknown = false;
    let overflow = false;
    let text = '';
    let x = 0;
    let offsets: Int32Array | undefined;
    const ensureMapping = () => {
      if (offsets) return offsets;
      offsets = new Int32Array(columns + 1);
      for (let column = 0; column < x; column++) offsets[column] = column;
      return offsets;
    };
    const startRun = () => {
      if (styled && !sameStyle(runStyle, pen)) {
        appendRun(runs, runStart, x, runStyle);
        runStart = x;
        runStyle = pen;
      }
    };
    for (let i = 0; i < limit;) {
      const code = raw.charCodeAt(i);
      if (stringControl) {
        if (code === 0x9c || (stringControl === 'osc' && code === 0x07)) {
          stringControl = undefined;
        } else if (code === 0x1b && i + 1 < limit && raw.charCodeAt(i + 1) === 0x5c) {
          stringControl = undefined;
          i++;
        }
        i++;
        continue;
      }
      if (code === 0x1b || (code >= 0x80 && code <= 0x9f)) {
        // Give the 7-bit ESC form the same dispatch as the corresponding C1 control.
        const escaped = code === 0x1b;
        const control = escaped && i + 1 < limit ? raw.charCodeAt(i + 1) + 0x40 : code;
        i += escaped && i + 1 < limit ? 2 : 1;
        if (control === 0x9d) stringControl = 'osc';
        else if (control === 0x90 || control === 0x98 || control === 0x9e || control === 0x9f) stringControl = 'st';
        else if (control === 0x9b) {
          const start = i;
          while (i < limit && raw.charCodeAt(i) >= 0x20 && raw.charCodeAt(i) <= 0x3f) i++;
          const final = i < limit ? raw.charCodeAt(i) : -1;
          if (final === 0x6d) {
            if (styled) {
              if (sgrLeft-- === 0 || i - start > MAX_SGR_PARAMETERS) {
                exhaustedStyles = true;
                break;
              }
              const parameters = raw.slice(start, i);
              if (/^[\d:;]*$/.test(parameters)) pen = applySgr(pen, parameters);
            }
          } else {
            geometryUnknown = true;
          }
          if (final >= 0x40 && final <= 0x7e) i++;
        } else if (escaped && control >= 0x60 && control <= 0x6f) {
          // Charset designators such as ESC ( 0 have one or more intermediate bytes.
          while (i < limit && raw.charCodeAt(i) >= 0x20 && raw.charCodeAt(i) <= 0x2f) i++;
          if (i < limit && raw.charCodeAt(i) >= 0x30 && raw.charCodeAt(i) <= 0x7e) i++;
          geometryUnknown = true;
        } else if (control !== 0x9c) {
          geometryUnknown = true;
        }
        continue;
      }
      if (code >= 0x20 && code <= 0x7e) {
        const start = i;
        const end = overflow || x === columns ? limit : Math.min(limit, i + columns - x);
        while (i < end && raw.charCodeAt(i) >= 0x20 && raw.charCodeAt(i) <= 0x7e) i++;
        if (overflow || x === columns) {
          overflow = true;
          continue;
        }
        startRun();
        if (offsets) for (let offset = 0; offset < i - start; offset++) offsets[x + offset] = text.length + offset;
        text += raw.slice(start, i);
        x += i - start;
        continue;
      }
      if (code === 0x0e || code === 0x0f) geometryUnknown = true;
      if ((code < 0x20 && code !== 0x09) || code === 0x7f) {
        i++;
        continue;
      }
      const point = raw.codePointAt(i)!;
      const length = point > 0xffff ? 2 : 1;
      if (i + length > limit) break; // input ceiling bisected a surrogate pair
      const char = raw.slice(i, i + length);
      i += length;
      const emoji = point > 0xff && EMOJI_PRESENTATION.test(char);
      const joins = point === 0x200c || point === 0x200d || (point >= 0x1f3fb && point <= 0x1f3ff) ||
        (point >= 0xe0020 && point <= 0xe007f);
      const combining = joins || (point > 0xff && MARK.test(char));
      if (code === 0x09 || emoji || joins || point === 0xfe0e || point === 0xfe0f || point === 0x20e3 ||
          (combining && x === 0) || (point >= 0xd800 && point <= 0xdfff)) geometryUnknown = true;
      if (overflow) continue;
      if (combining && x > 0) {
        ensureMapping();
        text += char;
        continue;
      }
      const width = isEastAsianWide(point) || emoji ? 2 : 1;
      if (x + width > columns) {
        overflow = true;
        // Preserve the visible prefix and still read SGR for the next row.
        continue;
      }
      startRun();
      if (offsets || length !== 1 || width === 2) {
        const mapping = ensureMapping();
        mapping[x] = text.length;
        if (width === 2) mapping[x + 1] = CONTINUATION;
      }
      text += char;
      x += width;
    }
    // Only full input rows can claim implicit blank cells to their right.
    const budgetTruncated = limit < raw.length || exhaustedStyles || stringControl !== undefined;
    const rowIncomplete = overflow || budgetTruncated;
    const representedColumns = rowIncomplete ? x : columns;
    if (styled) {
      if (runStyle === DEFAULT_STYLE) appendRun(runs, runStart, representedColumns, runStyle);
      else {
        appendRun(runs, runStart, x, runStyle);
        appendRun(runs, x, representedColumns, DEFAULT_STYLE);
      }
    }
    if (offsets) offsets[x] = text.length;
    truncated ||= budgetTruncated || columns < cols;
    decodedRows.push({
      text, columns: representedColumns, textColumns: x, offsets,
      runs: runs.length > 0 ? Object.freeze(runs) : NO_RUNS,
      ...(geometryUnknown || rowIncomplete ? { geometryUnknown: true } : {}),
    });
    cellsLeft -= columns;
    inputLeft -= limit;
    if (exhaustedStyles) break;
  }
  return new CapturedGrid(cols, rows, styled, truncated || decodedRows.length < rows, decodedRows);
}
