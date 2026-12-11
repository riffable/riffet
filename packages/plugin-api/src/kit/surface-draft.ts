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

const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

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
    maxRounds = DEFAULT_MAX_WIPE_ROUNDS,
    maxStalls = DEFAULT_MAX_STALLS,
    draftText = defaultDraftText,
  } = options;
  let current = await read();
  let stalled = 0;
  for (let round = 0; round < maxRounds; round++) {
    const before = draftText(current);
    for (const key of keys) {
      if (abortCheck && (await abortCheck())) return { cleared: false, aborted: true };
      if (isEmpty(current)) return { cleared: true, aborted: false };
      if (!mayErase(current)) return { cleared: false, aborted: false };
      await control.keys([key]);
      if (keyPauseMs > 0) await pause(keyPauseMs);
      current = await read();
    }
    if (draftText(current) !== before) stalled = 0;
    else if (++stalled >= maxStalls) break;
  }
  if (abortCheck && (await abortCheck())) return { cleared: false, aborted: true };
  return { cleared: isEmpty(current), aborted: false };
}
