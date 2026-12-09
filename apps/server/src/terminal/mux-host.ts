import { readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type {
  TerminalAppearance,
  TerminalGridDiagnostics,
  TerminalInfo,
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
  readonly geometryUnknown: boolean;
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
    geometryUnknown: Boolean(wire.geometryUnknown),
  });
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

  constructor(payload: Pick<MuxSurfaceFramePayload, 'cols' | 'rows' | 'styleAvailable' | 'truncated' | 'rowsData'>) {
    this.cols = payload.cols;
    this.rows = payload.rows;
    this.styleAvailable = payload.styleAvailable ?? true;
    this.truncated = Boolean(payload.truncated);

    const rowsData: StoredMuxRow[] = [];
    const emptyRow: StoredMuxRow = Object.freeze({
      text: '',
      columns: payload.cols,
      textColumns: 0,
      runs: NO_RUNS,
      geometryUnknown: false,
    });
    for (let y = 0; y < payload.rows; y += 1) {
      const wireRow = payload.rowsData[y];
      rowsData.push(wireRow ? buildStoredRow(wireRow, payload.cols) : emptyRow);
    }
    this.rowsData = Object.freeze(rowsData);
    Object.freeze(this);
  }

  row(y: number): CellGridRow | undefined {
    if (!Number.isInteger(y) || y < 0 || y >= this.rows) return undefined;
    const stored = this.rowsData[y];
    if (!stored) return undefined;
    return Object.freeze({
      text: stored.text,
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

/** Builds a frozen `TerminalSurfaceFrame` directly from a `riffet-mux` payload without reparsing VT. */
export function buildMuxSurfaceFrame(
  terminalId: string,
  epoch: number,
  payload: MuxSurfaceFramePayload,
  nextFrameId: () => number,
  runtime?: TerminalRuntime,
): { frame: TerminalSurfaceFrame; raw: readonly string[] } | undefined {
  const { cols, rows, cursorY } = payload;
  if (!Number.isSafeInteger(cols) || !Number.isSafeInteger(rows) || cols < 1 || rows < 1) return undefined;
  // Map Ghostty's `(cols - 1, cursorPendingWrap=true)` onto the shared contract's `cursorX === cols`.
  const cursorX = payload.cursorPendingWrap && payload.cursorX === cols - 1 ? cols : payload.cursorX;
  if (!Number.isSafeInteger(cursorX) || cursorX < 0 || cursorX > cols || !Number.isSafeInteger(cursorY) || cursorY < 0 || cursorY >= rows) {
    return undefined;
  }

  const grid = new MuxCellGrid(payload);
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
    grid,
  });
  const raw = payload.rowsData.map(row => row.text ?? '');
  return { frame, raw };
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
  constructor(private readonly deps: MuxHostDeps) {}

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
    options: { wantSeed: boolean; maxScrollbackRows?: number },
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
    };
    const normalize = ({ meta: res, bytes }: { meta: SubscribeMeta; bytes: Buffer }): MuxSubscribeResult => ({
      seq: res.seq ?? 0,
      cols: res.cols ?? 80,
      rows: res.rows ?? 24,
      ...(options.wantSeed ? { seed: bytes } : {}),
      ...(res.cwd ? { cwd: res.cwd } : {}),
      ...(res.foregroundCommand || res.fgCommand ? { foregroundCommand: res.foregroundCommand ?? res.fgCommand } : {}),
      ...(res.paneTitle || res.title ? { paneTitle: res.paneTitle ?? res.title } : {}),
      ...(res.commandRunning !== undefined ? { commandRunning: res.commandRunning } : {}),
    });

    const raw = await client.requestBytes<SubscribeMeta>('subscribe', {
      wantSeed: options.wantSeed,
      maxScrollbackRows: options.maxScrollbackRows ?? TERMINAL_SCROLLBACK_ROWS,
    }, 10_000, onWireResult ? frame => onWireResult(normalize(frame)) : undefined);

    return normalize(raw);
  }

  async unsubscribe(client: MuxSessionClient): Promise<void> {
    if (client.isClosed) return;
    await client.requestJson('unsubscribe', {}, 2_000).catch(() => undefined);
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
    await this.request(terminalId, 'resize', { cols, rows }, 5_000);
  }

  async setAppearance(terminalId: string, appearance: TerminalAppearance | undefined): Promise<void> {
    await this.request(terminalId, 'set_appearance', appearance
      ? { fg: appearance.foreground, bg: appearance.background, scheme: terminalAppearanceTone(appearance) }
      : { reset: true }, 5_000);
  }

  async surfaceFrame(
    terminalId: string,
    epoch: number,
    nextFrameId: () => number,
    runtime?: TerminalRuntime,
  ): Promise<{ frame: TerminalSurfaceFrame; raw: readonly string[] } | undefined> {
    const res = await this.request<{ frame?: MuxSurfaceFramePayload } | MuxSurfaceFramePayload>(terminalId, 'surface_frame', {}, 5_000);
    const payload = res && typeof res === 'object' && 'frame' in res && res.frame ? res.frame : (res as MuxSurfaceFramePayload);
    return buildMuxSurfaceFrame(terminalId, epoch, payload, nextFrameId, runtime);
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

  async status(terminalId: string, timeoutMs = 2_000): Promise<MuxStatus | undefined> {
    try {
      return await this.request<MuxStatus>(terminalId, 'status', {}, timeoutMs);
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
    try {
      await this.request(terminalId, 'kill', { signal, graceMs }, Math.max(3_000, graceMs + 2_000));
      await this.request(terminalId, 'ack_destroy', {}, 2_000).catch(() => undefined);
    } catch (error) {
      if (!muxTargetMissing(error)) throw error;
    } finally {
      this.cleanupSocketFile(this.socketPath(terminalId));
    }
  }

  async ackDestroy(terminalId: string): Promise<void> {
    try {
      await this.request(terminalId, 'ack_destroy', {}, 2_000);
    } catch (error) {
      if (!muxTargetMissing(error)) {
        // Best-effort destruction; do not mask terminal exit completion.
      }
    } finally {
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
