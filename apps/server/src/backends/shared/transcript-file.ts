import { constants, type Stats } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { SERVER_BUDGET } from '../../../../../packages/contracts/src/budgets.js';
import type { Session } from '../../../../../packages/contracts/src/index.js';
import { AppError } from '../../errors.js';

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

const READ_CHUNK = 64 * 1024;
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
  return before.dev === current.dev && before.ino === current.ino
    && ((allowAppend && current.size > before.size)
      || (before.size === current.size && before.mtimeMs === current.mtimeMs && before.ctimeMs === current.ctimeMs));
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
