import { constants, type Stats } from 'node:fs';
import { open, stat, type FileHandle } from 'node:fs/promises';
import { SERVER_BUDGET } from '@riffet/contracts';
import type { Session } from '@riffet/contracts';
import { AppError } from './errors.js';

export type TranscriptFileStamp = Pick<Stats, 'dev' | 'ino' | 'size' | 'mtimeMs' | 'ctimeMs'>;

/**
 * Where the conversation's own rows begin in the transcript of `nativeSessionId`: after the copy a
 * native fork made of its source (`Session.inheritedHistory`), else at the start. A file shorter
 * than the copy is not the one the fork wrote, and is read whole.
 */
export function inheritedBytes(session: Pick<Session, 'inheritedHistory'>, nativeSessionId: string | undefined, size = Infinity): number {
  const inherited = session.inheritedHistory;
  return nativeSessionId && inherited?.nativeSessionId === nativeSessionId && inherited.bytes <= size ? inherited.bytes : 0;
}

interface TranscriptReadOptions {
  stamp?: TranscriptFileStamp;
  start?: number;
  /** Exclusive, clipped to the captured file size. */
  end?: number;
  signal?: AbortSignal;
  /** Only for live native journals whose writer appends without modifying the existing prefix. */
  allowAppend?: boolean;
}

interface TranscriptLineOptions extends TranscriptReadOptions {
  maxLineBytes?: number;
  includeUnterminated?: boolean;
  probeBytes?: number;
}

export interface TranscriptLine {
  text: string | undefined;
  /** Initial bytes of an oversized row, so the caller can distinguish unrelated record types. */
  prefix?: string;
  /** Original bytes at the end of this line, including LF when present. */
  tail?: Buffer;
  start: number;
  /** Exclusive, including LF when the row is committed. */
  end: number;
  terminated: boolean;
}

const READ_CHUNK = SERVER_BUDGET.transcriptChunkBytes;
const PREFIX_BYTES = 4 * 1024;

function changed(): AppError {
  return new AppError('NATIVE_HISTORY_CHANGED', 'The native conversation history changed while reading', 409);
}

function regularFile(info: Stats): TranscriptFileStamp {
  if (!info.isFile()) throw new AppError('NATIVE_HISTORY_UNAVAILABLE', 'The native conversation history is not a regular file', 409);
  const { dev, ino, size, mtimeMs, ctimeMs } = info;
  return { dev, ino, size, mtimeMs, ctimeMs };
}

export async function captureTranscriptFile(path: string): Promise<TranscriptFileStamp> {
  return regularFile(await stat(path));
}

function matches(before: TranscriptFileStamp, current: TranscriptFileStamp, allowAppend: boolean): boolean {
  if (before.dev !== current.dev || before.ino !== current.ino) return false;
  if (allowAppend) {
    // Append-only native journals may grow or receive metadata-only updates (e.g. chmod updating ctime)
    // without modifying the already-written prefix; same-size mtime changes or truncation still fail.
    return current.size > before.size || (current.size === before.size && before.mtimeMs === current.mtimeMs);
  }
  return before.size === current.size && before.mtimeMs === current.mtimeMs && before.ctimeMs === current.ctimeMs;
}

/** Read the captured prefix on one file descriptor. Check identity even when the caller stops at a cutoff. */
export async function* transcriptChunks(path: string, options: TranscriptReadOptions = {}): AsyncGenerator<Buffer> {
  const timeout = AbortSignal.timeout(SERVER_BUDGET.transcriptReadMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const allowAppend = options.allowAppend ?? false;
  signal.throwIfAborted();
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = regularFile(await file.stat());
    const stamp = options.stamp ?? info;
    if (!matches(stamp, info, allowAppend)) throw changed();
    let offset = options.start ?? 0;
    const end = Math.min(options.end ?? stamp.size, stamp.size);
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(end) || offset < 0 || offset > end) throw changed();
    const initialName = await captureTranscriptFile(path).catch(() => undefined);
    if (!initialName || !matches(info, initialName, allowAppend)) throw changed();
    try {
      while (offset < end) {
        signal.throwIfAborted();
        const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK, end - offset));
        const { bytesRead } = await file.read(chunk, 0, chunk.length, offset);
        signal.throwIfAborted();
        if (!bytesRead) throw changed();
        offset += bytesRead;
        yield chunk.subarray(0, bytesRead);
      }
    } finally {
      signal.throwIfAborted();
      const current = regularFile(await file.stat());
      const named = await captureTranscriptFile(path).catch(() => undefined);
      if (!named || !matches(initialName, current, allowAppend) || !matches(current, named, allowAppend)) throw changed();
      signal.throwIfAborted();
    }
  } finally { await file.close(); }
}

/** Buffer at most one line and emit its offsets even if its payload exceeds the per-line limit. */
export async function* transcriptLines(path: string, options: TranscriptLineOptions = {}): AsyncGenerator<TranscriptLine> {
  const maxLineBytes = options.maxLineBytes ?? SERVER_BUDGET.transcriptLineBytes;
  const probeBytes = options.probeBytes ?? 0;
  let start = options.start ?? 0;
  let offset = start;
  let length = 0;
  let parts: Buffer[] = [];
  let prefix: string | undefined;
  let tail: Buffer | undefined;
  const retain = (part: Buffer) => {
    if (!part.length || prefix !== undefined) return;
    if (length + part.length <= maxLineBytes) {
      length += part.length;
      parts.push(part);
      return;
    }
    const head: Buffer[] = [];
    let bytes = 0;
    for (const item of [...parts, part]) {
      const segment = item.subarray(0, PREFIX_BYTES - bytes);
      head.push(segment);
      bytes += segment.length;
      if (bytes === PREFIX_BYTES) break;
    }
    prefix = Buffer.concat(head, bytes).toString('utf8');
    parts = [];
    length = 0;
  };
  const finish = (end: number, terminated: boolean): TranscriptLine => ({
    text: prefix === undefined ? (parts.length === 1 ? parts[0]! : Buffer.concat(parts, length)).toString('utf8') : undefined,
    ...(prefix !== undefined ? { prefix } : {}),
    ...(tail ? { tail } : {}),
    start, end, terminated,
  });
  for await (const chunk of transcriptChunks(path, options)) {
    for (let left = 0; left < chunk.length;) {
      const newline = chunk.indexOf(0x0a, left);
      const right = newline < 0 ? chunk.length : newline;
      retain(chunk.subarray(left, right));
      if (probeBytes) {
        const end = newline < 0 ? right : right + 1;
        const last = chunk.subarray(Math.max(left, end - probeBytes), end);
        tail = last.length === probeBytes || !tail ? Buffer.from(last) : Buffer.concat([tail, last]).subarray(-probeBytes);
      }
      if (newline >= 0) {
        const end = offset + newline + 1;
        yield finish(end, true);
        start = end;
        parts = [];
        length = 0;
        prefix = undefined;
        tail = undefined;
      }
      left = right + 1;
    }
    offset += chunk.length;
  }
  if (options.includeUnterminated && start < offset) yield finish(offset, false);
}

export type JsonlTailLineAction = 'prompt' | 'count' | 'skip';

export interface JsonlTailStartOptions {
  /** Lowest byte offset allowed (e.g. `inheritedBytes`), assumed to be a record boundary. Defaults to 0. */
  floor?: number;
  /** Return `floor` immediately when `size - floor <= minSeekBytes`. Defaults to 0. */
  minSeekBytes?: number;
  /** Target bytes to cover before stopping at a prompt boundary. */
  targetBytes: number;
  /** Target counted rows to cover before stopping at a prompt boundary. Defaults to Infinity. */
  targetRows?: number;
  /** Maximum bytes before EOF to inspect. Defaults to `SERVER_BUDGET.backgroundReadBytes`. */
  maxWindowBytes?: number;
  /** Maximum single-line length decoded before skipping an oversized record. Defaults to `SERVER_BUDGET.transcriptLineBytes`. */
  maxLineBytes?: number;
  /**
   * When to stop once a prompt has been found:
   * - `'target'` (default): stop at a prompt once counted rows >= `targetRows` or counted bytes >= `targetBytes`.
   * - `'span'`: stop once `size - offset` passes `targetBytes` (keeping the earliest prompt inside `targetBytes`, or the first prompt before it).
   */
  stopOn?: 'target' | 'span';
  /**
   * Offset returned when no prompt is found inside `maxWindowBytes`:
   * - `'floor'` (default): return `floor`.
   * - `'next-line'`: return the first complete record inside the inspected window (or EOF if none; `floor` when the window reached `floor`).
   */
  fallback?: 'floor' | 'next-line';
  /** Yield to the event loop between lines after this many ms. Defaults to 25. */
  stepMs?: number;
  /**
   * Classify a complete LF-terminated line (bytes `[start, end)`, including its trailing LF).
   * Return `'prompt'` (or `true`) for a turn-starting prompt, `'count'` for a counted row, or `'skip'` (or `false`) to ignore.
   */
  classify(line: Buffer, start: number, end: number): JsonlTailLineAction | boolean;
  /** Abort signal. */
  signal?: AbortSignal;
  /** Return `floor` instead of throwing when the file is missing/non-regular or the signal aborts. Defaults to false. */
  softAbort?: boolean;
}

const TAIL_READ_CHUNK = 256 * 1024;
const EMPTY_BUFFER = Buffer.alloc(0);

function assembleLine(
  head: Buffer,
  tailParts: Buffer[],
  tailBytes: number,
  oversized: boolean,
  maxLineBytes: number,
): Buffer | undefined {
  if (oversized || head.length + tailBytes > maxLineBytes) return undefined;
  if (!tailParts.length) return head;
  const parts = head.length ? [head, ...tailParts.reverse()] : tailParts.reverse();
  return parts.length === 1 ? parts[0]! : Buffer.concat(parts, head.length + tailBytes);
}

/**
 * Scan complete LF-terminated JSONL records backwards from EOF to find a tail window start offset
 * `>= floor` on a prompt boundary (or a clean record boundary per `fallback`).
 *
 * Reads backwards in bounded chunks so peak memory stays small and only touches the suffix needed.
 * Splitting raw bytes on `0x0a` is UTF-8-safe because `0x0a` never appears inside multi-byte UTF-8 sequences.
 */
export async function findJsonlTailStart(path: string, options: JsonlTailStartOptions): Promise<number> {
  const floor = Math.max(0, options.floor ?? 0);
  const softAbort = options.softAbort ?? false;
  if (!Number.isSafeInteger(floor)) return 0;
  if (options.signal?.aborted) {
    if (softAbort) return floor;
    options.signal.throwIfAborted();
  }
  const timeout = AbortSignal.timeout(SERVER_BUDGET.transcriptReadMs);
  const deadline = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const aborted = () => {
    if (softAbort) return floor;
    deadline.throwIfAborted();
    return floor;
  };

  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    if (softAbort && (error as NodeJS.ErrnoException).code === 'ENOENT') return floor;
    throw error;
  }

  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      if (softAbort) return floor;
      regularFile(info);
    }
    const { size } = info;
    const minSeekBytes = options.minSeekBytes ?? 0;
    if (size <= floor || size - floor <= minSeekBytes) return floor;

    const maxWindowBytes = Math.max(0, options.maxWindowBytes ?? SERVER_BUDGET.backgroundReadBytes);
    if (maxWindowBytes === 0) return floor;
    const limit = Math.max(floor, size - maxWindowBytes);
    const maxLineBytes = options.maxLineBytes ?? SERVER_BUDGET.transcriptLineBytes;
    const targetBytes = options.targetBytes;
    const targetRows = options.targetRows ?? Infinity;
    const stopOn = options.stopOn ?? 'target';
    const fallback = options.fallback ?? 'floor';
    const stepMs = options.stepMs ?? 25;

    let rows = 0;
    let bytes = 0;
    let earliest: number | undefined;
    let earliestNewline: number | undefined;
    let sawNewline = false;
    let tailParts: Buffer[] = [];
    let tailBytes = 0;
    let tailEnd = 0;
    let oversized = false;
    let since = performance.now();

    const finalize = () => {
      if (deadline.aborted) return aborted();
      if (earliest !== undefined) return earliest;
      if (fallback === 'next-line' && limit > floor) {
        return earliestNewline !== undefined ? earliestNewline + 1 : size;
      }
      return floor;
    };

    const handleLine = async (lineBuf: Buffer | undefined, lineStart: number, lineEnd: number): Promise<boolean> => {
      if (performance.now() - since > stepMs) {
        await new Promise<void>(resolve => setImmediate(resolve));
        since = performance.now();
      }
      if (deadline.aborted) return true;
      if (stopOn === 'span' && earliest !== undefined && size - lineStart > targetBytes) return true;
      if (lineBuf === undefined) return false;
      const verdict = options.classify(lineBuf, lineStart, lineEnd);
      const action: JsonlTailLineAction = verdict === true ? 'prompt' : verdict === false ? 'skip' : verdict;
      if (action === 'prompt') {
        rows += 1;
        bytes += lineBuf.length;
        earliest = lineStart;
        if (stopOn === 'span') return size - lineStart >= targetBytes;
        return rows >= targetRows || bytes >= targetBytes;
      }
      if (action === 'count') {
        rows += 1;
        bytes += lineBuf.length;
      }
      return false;
    };

    for (let pos = size; pos > limit;) {
      if (deadline.aborted) return aborted();
      if (stopOn === 'span' && earliest !== undefined && size - pos > targetBytes) return finalize();
      const len = Math.min(TAIL_READ_CHUNK, pos - limit);
      const chunkStart = pos - len;
      const chunk = Buffer.allocUnsafe(len);
      let filled = 0;
      while (filled < len) {
        if (deadline.aborted) return aborted();
        const { bytesRead } = await handle.read(chunk, filled, len - filled, chunkStart + filled);
        if (deadline.aborted) return aborted();
        if (!bytesRead) break;
        filled += bytesRead;
      }
      if (filled < len) {
        if (softAbort) return floor;
        throw changed();
      }
      pos = chunkStart;

      let segEnd = len;
      let searchFrom = len - 1;
      if (!sawNewline) {
        const lastNl = chunk.lastIndexOf(0x0a);
        if (lastNl < 0) continue;
        sawNewline = true;
        earliestNewline = chunkStart + lastNl;
        tailEnd = chunkStart + lastNl + 1;
        segEnd = lastNl + 1;
        searchFrom = lastNl - 1;
      }

      while (searchFrom >= 0) {
        const nl = chunk.lastIndexOf(0x0a, searchFrom);
        if (nl < 0) break;
        earliestNewline = chunkStart + nl;
        const head = chunk.subarray(nl + 1, segEnd);
        const lineStart = chunkStart + nl + 1;
        const lineBuf = assembleLine(head, tailParts, tailBytes, oversized, maxLineBytes);
        const lineEnd = tailEnd;
        tailParts = [];
        tailBytes = 0;
        oversized = false;
        tailEnd = chunkStart + nl + 1;
        segEnd = nl + 1;
        searchFrom = nl - 1;
        if (await handleLine(lineBuf, lineStart, lineEnd)) return finalize();
      }

      if (segEnd > 0 && !oversized) {
        const piece = chunk.subarray(0, segEnd);
        if (tailBytes + piece.length > maxLineBytes) {
          tailParts = [];
          tailBytes = 0;
          oversized = true;
        } else {
          tailParts.push(piece);
          tailBytes += piece.length;
        }
      }
    }

    if (sawNewline && limit === floor && tailEnd > floor) {
      const lineBuf = assembleLine(EMPTY_BUFFER, tailParts, tailBytes, oversized, maxLineBytes);
      await handleLine(lineBuf, floor, tailEnd);
    }
    return finalize();
  } finally {
    await handle.close();
  }
}
