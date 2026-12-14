import type { CellGrid } from './surface-grid.js';
import type { SurfaceComposer } from './surface.js';

/** Each captured row omits blank cells at its right edge, including a word-wrap separator. */
export function matchWrappedRows(rows: readonly string[], text: string): boolean {
  let offset = 0;
  for (const [index, line] of rows.entries()) {
    if (!text.startsWith(line, offset)) return false;
    offset += line.length;
    if (index === rows.length - 1) return offset === text.length;
    let afterSpaces = offset;
    while (text[afterSpaces] === ' ') afterSpaces++;
    if (text[afterSpaces] === '\n') offset = afterSpaces + 1;
    else if (!text.startsWith(rows[index + 1]!, offset)) offset = afterSpaces;
  }
  return false;
}

interface ExtractedComposerRow {
  readonly raw: string;
  readonly trimmed: string;
  readonly startsWide: boolean;
  readonly softWrapped?: boolean;
}

function extractComposerRows(grid: CellGrid, composer: SurfaceComposer): ExtractedComposerRow[] | undefined {
  const { input, continuationLeft = input.left } = composer;
  if (input.top >= input.bottom || input.left >= input.right) return undefined;
  const rows: ExtractedComposerRow[] = [];
  for (let y = input.top; y < input.bottom; y++) {
    const left = y === input.top ? input.left : continuationLeft;
    const gridRow = grid.row(y);
    if (!gridRow || left < 0 || left >= input.right) return undefined;
    let raw = '';
    let startsWide = false;
    for (let x = left; x < input.right; x++) {
      const cell = grid.cell(x, y);
      if (!cell || (x === left && cell.continuation) || (x === input.right - 1 && cell.width === 2)) return undefined;
      if (x === left && cell.width === 2) startsWide = true;
      if (!cell.continuation) raw += cell.char;
    }
    rows.push({
      raw,
      trimmed: raw.replace(/\s+$/u, ''),
      startsWide,
      softWrapped: gridRow.softWrapped,
    });
  }
  return rows;
}

/**
 * Match composer input rows against `expected`, natively honoring `CellGridRow.softWrapped === true`
 * when reported by the terminal host (e.g. `riffet-mux`), and falling back to `matchWrappedRows`
 * when no row reports `softWrapped: true`.
 */
export function matchGridWrappedRows(grid: CellGrid, composer: SurfaceComposer, expected: string): boolean {
  const rows = extractComposerRows(grid, composer);
  if (!rows || rows.length === 0) return false;
  const target = expected.replace(/\r\n/g, '\n');
  const hasSoftWrap = rows.some((row, index) => index < rows.length - 1 && row.softWrapped === true);
  if (!hasSoftWrap) {
    return matchWrappedRows(rows.map(row => row.trimmed), target);
  }
  const stride = target.length + 1;
  const visited = new Set<number>();
  const matchFrom = (index: number, offset: number): boolean => {
    const key = index * stride + offset;
    if (visited.has(key)) return false;
    visited.add(key);
    const row = rows[index]!;
    if (index === rows.length - 1) {
      if (target.startsWith(row.trimmed, offset) && offset + row.trimmed.length === target.length) return true;
      return row.raw !== row.trimmed && target.startsWith(row.raw, offset) && offset + row.raw.length === target.length;
    }
    if (row.softWrapped === true) {
      // 1. Exact physical line (including trailing spaces that filled up to the wrap margin).
      if (target.startsWith(row.raw, offset) && matchFrom(index + 1, offset + row.raw.length)) {
        return true;
      }
      if (row.raw === row.trimmed || !target.startsWith(row.trimmed, offset)) return false;
      const end = offset + row.trimmed.length;
      const nextRow = rows[index + 1]!;
      // 2. Right-margin blank cell left when a width-2 character wrapped onto the next row.
      if (nextRow.startsWide && row.raw.length - row.trimmed.length === 1 && matchFrom(index + 1, end)) {
        return true;
      }
      // 3. Space-collapsed wrap (only when next row does not start with a space, never across '\n').
      if (!nextRow.trimmed.startsWith(' ')) {
        let afterSpaces = end;
        while (target[afterSpaces] === ' ') afterSpaces++;
        if (afterSpaces > end && target[afterSpaces] !== '\n' && matchFrom(index + 1, afterSpaces)) {
          return true;
        }
      }
      return false;
    }
    // Non-soft-wrapped row: either an explicit newline or TUI-managed word wrap.
    if (!target.startsWith(row.trimmed, offset)) return false;
    const end = offset + row.trimmed.length;
    let afterSpaces = end;
    while (target[afterSpaces] === ' ') afterSpaces++;
    if (target[afterSpaces] === '\n') return matchFrom(index + 1, afterSpaces + 1);
    if (afterSpaces > end && matchFrom(index + 1, afterSpaces)) return true;
    return matchFrom(index + 1, end);
  };
  return matchFrom(0, 0);
}

/**
 * Match the visible scrolled tail backward from the end of `text` and return the start offset of `rows[0]`.
 * Each captured row omits trailing spaces (before `\n` or at a word-wrap break).
 */
export function matchScrolledTailOffset(rows: readonly string[], text: string): number | undefined {
  let end = text.length;
  for (let i = rows.length - 1; i >= 0; i--) {
    const line = rows[i]!;
    const start = end - line.length;
    if (start < 0 || text.slice(start, end) !== line) return undefined;
    if (i === 0) return !line && text[start - 1] !== '\n' ? undefined : start;
    if (start === 0) return undefined;
    if (text[start - 1] === '\n') {
      end = start - 1;
      while (end > 0 && text[end - 1] === ' ') end--;
    } else {
      if (!line) return undefined;
      end = start;
      while (end > 0 && text[end - 1] === ' ') end--;
    }
  }
  return undefined;
}

export interface WipeOwnedComposerControl {
  keys(keys: string[]): Promise<void>;
}

export interface WipeOwnedComposerOptions<T> {
  readonly control: WipeOwnedComposerControl;
  readonly read: () => Promise<T>;
  readonly isEmpty: (sample: T) => boolean;
  readonly mayErase: (sample: T) => boolean;
  /** Comparable draft text used to detect stalled rounds; defaults to `draftText` or `reading.draftText`. */
  readonly draftText?: (sample: T) => string | undefined;
  readonly abortCheck?: () => Promise<boolean> | boolean;
  readonly keys?: readonly string[];
  readonly keyPauseMs?: number;
  /** Event-driven wake source (e.g. `watchSurface`) that cuts the post-key pause short on redraw. */
  readonly wake?: (listener: () => void) => () => void;
  /** Max wait after each key press when `wake` is used (falls back to `keyPauseMs`). */
  readonly afterKeyWaitMs?: number;
  /** Rejects Ctrl-C in `keys` by default because several CLIs exit on Ctrl-C. */
  readonly forbidCtrlC?: boolean;
  readonly maxRounds?: number;
  readonly maxStalls?: number;
}

export interface WipeOwnedComposerResult {
  readonly cleared: boolean;
  readonly aborted: boolean;
}

const DEFAULT_WIPE_KEYS = ['C-u', 'C-k', 'BSpace'] as const;
const DEFAULT_WIPE_KEY_PAUSE_MS = 40;
const DEFAULT_MAX_WIPE_ROUNDS = 20;
const DEFAULT_MAX_STALLS = 2;
const CTRL_C_KEY = /^(?:c-c|ctrl[-+]c|\x03)$/i;

const pause = (ms: number) => new Promise<void>(resolve => {
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
});

function defaultDraftText(sample: unknown): string | undefined {
  if (!sample || typeof sample !== 'object') return undefined;
  if ('draftText' in sample && typeof sample.draftText === 'string') return sample.draftText;
  if ('reading' in sample && sample.reading && typeof sample.reading === 'object'
    && 'draftText' in sample.reading && typeof sample.reading.draftText === 'string') {
    return sample.reading.draftText;
  }
  return undefined;
}

/**
 * Under an existing interaction lock, erase an owned draft without Ctrl-C.
 * Re-checks `abortCheck`, `isEmpty`, and `mayErase` before every key, and stops early if the draft stalls.
 */
export async function wipeOwnedComposer<T>(options: WipeOwnedComposerOptions<T>): Promise<WipeOwnedComposerResult> {
  const {
    control,
    read,
    isEmpty,
    mayErase,
    abortCheck,
    keys = DEFAULT_WIPE_KEYS,
    keyPauseMs = DEFAULT_WIPE_KEY_PAUSE_MS,
    wake,
    afterKeyWaitMs,
    forbidCtrlC = true,
    maxRounds = DEFAULT_MAX_WIPE_ROUNDS,
    maxStalls = DEFAULT_MAX_STALLS,
    draftText = defaultDraftText,
  } = options;
  if (forbidCtrlC && keys.some(key => CTRL_C_KEY.test(key.trim()))) {
    throw new Error('wipeOwnedComposer forbids C-c unless forbidCtrlC is explicitly false');
  }
  const waitMs = afterKeyWaitMs ?? keyPauseMs;
  let wakeSeq = 0;
  let woken: (() => void) | undefined;
  const unregister = wake?.(() => {
    wakeSeq += 1;
    woken?.();
  });
  const waitAfterKey = async (seqBefore: number): Promise<void> => {
    if (waitMs <= 0) return;
    if (!wake) {
      await pause(waitMs);
      return;
    }
    if (wakeSeq !== seqBefore) return;
    await new Promise<void>(resolve => {
      const done = () => {
        clearTimeout(timer);
        woken = undefined;
        resolve();
      };
      const timer = setTimeout(done, waitMs);
      timer.unref?.();
      woken = done;
    });
  };
  try {
    let current = await read();
    let stalled = 0;
    for (let round = 0; round < maxRounds; round++) {
      const before = draftText(current);
      for (const key of keys) {
        if (abortCheck && (await abortCheck())) return { cleared: false, aborted: true };
        if (isEmpty(current)) return { cleared: true, aborted: false };
        if (!mayErase(current)) return { cleared: false, aborted: false };
        const seqBefore = wakeSeq;
        await control.keys([key]);
        await waitAfterKey(seqBefore);
        current = await read();
      }
      if (draftText(current) !== before) stalled = 0;
      else if (++stalled >= maxStalls) break;
    }
    if (abortCheck && (await abortCheck())) return { cleared: false, aborted: true };
    return { cleared: isEmpty(current), aborted: false };
  } finally {
    unregister?.();
  }
}
