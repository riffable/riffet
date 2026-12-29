import { SERVER_BUDGET, SESSION_REFERENCE_BUDGET } from '@riffet/contracts';
import { AppError } from './errors.js';
import { captureTranscriptFile, transcriptChunks, type TranscriptFileStamp } from './transcript-file.js';

type Row = Record<string, unknown>;

/** Object keys select fields, `*` selects array elements, and `''` allows a scalar value too. */
export type Projection = true | 'url' | { readonly [key: string]: Projection };
type Fields = Exclude<Projection, true | 'url'>;
type LineProjection = Fields | ((line: number) => Fields | undefined);
type Frame =
  | { value: Row; fields: Fields; state: 'key-or-end' | 'key' | 'colon' | 'value' | 'separator'; key?: string }
  | { value: unknown[]; field?: Projection; state: 'value-or-end' | 'value' | 'separator' };
type Token = { kind: 'key' | 'string' | 'bare'; field?: Projection; parts: string[]; escaped: boolean; bytes?: number; ignored?: boolean };

const EMPTY: Fields = {};
const STRING_CONTROL = /["\\]/g;
const BARE_END = /[\s,}\]]/g;
const CONTAINER_CONTROL = /["[{\]}]/g;
const URL_PREFIX = /^"data:/i;
// Even when every character is a JSON Unicode escape, a field larger than this has no projection.
const MAX_KEY_BYTES = SERVER_BUDGET.transcriptIdChars * 6 + 2;

// A complete, unescaped ASCII string is already decoded. Limit this probe to short tokens.
function simpleStringEnd(chunk: string, start: number): number {
  const limit = Math.min(chunk.length, start + MAX_KEY_BYTES - 1);
  for (let i = start; i < limit; i++) {
    const byte = chunk.charCodeAt(i);
    if (byte === 34) return i;
    if (byte === 92 || byte < 32 || byte > 127) break;
  }
  return -1;
}

/** Retain the selected JSON shape while scanning past unselected values in the original bytes. */
class ProjectedLine {
  private root?: Row;
  private frames: Frame[] = [];
  private token?: Token;
  private ignoredDepth = 0;
  private invalid = false;
  private overflow = false;
  private size = 0;
  private entries = 0;

  constructor(private readonly schema: Fields, private readonly maxBytes: number) {}

  private charge(bytes: number): void {
    this.size += bytes;
    if (this.size > this.maxBytes) this.overflow = true;
  }

  private append(token: Token, bytes: string): void {
    if (token.kind === 'key') {
      if (token.ignored) return;
      token.bytes = (token.bytes ?? 0) + bytes.length;
      if (token.bytes > MAX_KEY_BYTES) {
        token.ignored = true;
        token.parts = [];
      } else token.parts.push(bytes);
      return;
    }
    if (!token.field) return;
    // An inline data URL can be arbitrarily long. Its prefix suffices to omit its contents.
    if (token.field === 'url') {
      const prefix = token.parts.join('') + bytes.slice(0, 6);
      if (URL_PREFIX.test(prefix)) {
        token.parts = [];
        token.field = undefined;
        return;
      }
      if (prefix.length >= 6) token.field = true;
    }
    this.charge(bytes.length);
    if (!this.overflow) token.parts.push(bytes);
  }

  private finishToken(token: Token): void {
    this.token = undefined;
    if (this.ignoredDepth) return;
    const frame = this.frames.at(-1);
    if (token.kind === 'key' && token.ignored && frame && 'fields' in frame) {
      frame.key = undefined;
      frame.state = 'colon';
      return;
    }
    const retained = token.kind === 'key' || token.field !== undefined;
    const raw = retained ? token.parts.join('') : '';
    let value: unknown = null;
    if (retained) {
      try {
        value = JSON.parse(/[^\x00-\x7f]/.test(raw) ? Buffer.from(raw, 'latin1').toString('utf8') : raw);
      } catch { this.invalid = true; return; }
    }
    if (token.kind === 'key' && frame && 'fields' in frame && typeof value === 'string') {
      frame.key = Object.hasOwn(frame.fields, value) ? value : undefined;
      frame.state = 'colon';
    } else this.store(value, retained);
  }

  private store(value: unknown, retained: boolean): void {
    const frame = this.frames.at(-1);
    if (!frame) { this.invalid = true; return; }
    if ((retained || Array.isArray(frame.value)) && ++this.entries > SERVER_BUDGET.transcriptIndexEntries) {
      this.overflow = true;
      return;
    }
    if ('fields' in frame) {
      if (frame.key !== undefined) {
        if (retained) {
          this.charge(Buffer.byteLength(frame.key) + 3);
          if (!this.overflow) frame.value[frame.key] = value;
        } else delete frame.value[frame.key];
      }
    } else {
      this.charge(8);
      if (!this.overflow) frame.value.push(retained ? value : null);
    }
    frame.state = 'separator';
  }

  private startValue(chunk: string, index: number, projection?: Projection): number {
    const byte = chunk[index - 1]!;
    const fields = typeof projection === 'object' ? projection : undefined;
    if (byte === '[' || byte === '{') {
      const selected = byte === '[' ? fields?.['*'] : fields;
      const value = byte === '[' ? [] : {};
      this.store(value, selected !== undefined);
      if (!selected) { this.ignoredDepth = 1; return index; }
      this.charge(24);
      if (Array.isArray(value)) this.frames.push({ value, field: selected, state: 'value-or-end' });
      else this.frames.push({ value, fields: fields ?? EMPTY, state: 'key-or-end' });
      return index;
    }
    const scalar = fields ? fields[''] : projection;
    // Complete scalars need no token or parts array. Parse from the source to preserve number
    // syntax and avoid retaining an entire input chunk through a slice of a projected string.
    if (scalar === true) {
      BARE_END.lastIndex = index;
      const end = byte === '"' ? simpleStringEnd(chunk, index) + 1 : BARE_END.exec(chunk)?.index;
      if (end && this.size + end - index + 1 <= this.maxBytes) {
        const bytes = end - index + 1;
        this.charge(bytes);
        let value: unknown;
        try { value = JSON.parse(chunk.slice(index - 1, end)); }
        catch { this.invalid = true; return end; }
        this.store(value, true);
        return end;
      }
    }
    const token: Token = { kind: byte === '"' ? 'string' : 'bare', field: scalar, escaped: false, parts: [] };
    this.token = token;
    this.append(token, byte);
    return index;
  }

  push(chunk: string): void {
    let index = 0;
    while (index < chunk.length && !this.overflow && !this.invalid) {
      const token = this.token;
      if (token?.kind === 'bare') {
        BARE_END.lastIndex = index;
        const end = BARE_END.exec(chunk)?.index ?? chunk.length;
        this.append(token, chunk.slice(index, end));
        if (end < chunk.length) this.finishToken(token);
        index = end;
        continue;
      }
      if (token) {
        const start = index;
        while (index < chunk.length) {
          if (token.escaped) { token.escaped = false; index++; continue; }
          STRING_CONTROL.lastIndex = index;
          const control = STRING_CONTROL.exec(chunk);
          if (!control) { index = chunk.length; break; }
          index = control.index + 1;
          if (control[0] === '"') {
            this.append(token, chunk.slice(start, index));
            this.finishToken(token);
            break;
          }
          token.escaped = true;
        }
        if (this.token) this.append(token, chunk.slice(start, index));
        continue;
      }
      if (this.ignoredDepth) {
        CONTAINER_CONTROL.lastIndex = index;
        const control = CONTAINER_CONTROL.exec(chunk);
        if (!control) return;
        index = control.index + 1;
        if (control[0] === '"') this.token = { kind: 'string', parts: [], escaped: false };
        else this.ignoredDepth += control[0] === '{' || control[0] === '[' ? 1 : -1;
        continue;
      }
      const byte = chunk[index++]!;
      if (byte === ' ' || byte === '\t' || byte === '\r') continue;
      const frame = this.frames.at(-1);
      if (!frame) {
        if (this.root || byte !== '{') { this.invalid = true; continue; }
        this.root = {};
        this.frames.push({ value: this.root, fields: this.schema, state: 'key-or-end' });
        continue;
      }
      if (frame.state === 'separator') {
        if (byte === ('fields' in frame ? '}' : ']')) this.frames.pop();
        else if (byte === ',') frame.state = 'fields' in frame ? 'key' : 'value';
        else this.invalid = true;
        continue;
      }
      if ('fields' in frame) {
        if (frame.state === 'key-or-end' && byte === '}') this.frames.pop();
        else if ((frame.state === 'key-or-end' || frame.state === 'key') && byte === '"') {
          const end = simpleStringEnd(chunk, index);
          if (end >= 0) {
            const key = chunk.slice(index, end);
            frame.key = Object.hasOwn(frame.fields, key) ? key : undefined;
            frame.state = 'colon';
            index = end + 1;
            continue;
          }
          const token: Token = { kind: 'key', parts: [], escaped: false };
          this.token = token;
          this.append(token, byte);
        } else if (frame.state === 'colon' && byte === ':') frame.state = 'value';
        else if (frame.state === 'value') {
          const key = frame.key;
          index = this.startValue(chunk, index, key !== undefined ? frame.fields[key] : undefined);
        } else this.invalid = true;
      } else if (frame.state === 'value-or-end' && byte === ']') this.frames.pop();
      else index = this.startValue(chunk, index, frame.field);
    }
  }

  end(line: number, start: number, end: number): ProjectedRow | undefined {
    if (this.overflow) return { line, start, end, bytes: this.size, overflow: true };
    return this.root && !this.invalid && !this.token && !this.ignoredDepth && !this.frames.length
      ? { row: this.root, line, bytes: this.size }
      : undefined;
  }
}

export type ProjectedRow = { row: Row; line: number; bytes: number; overflow?: never }
  | { row?: never; line: number; start: number; end: number; bytes: number; overflow: true };

// Internal to the server's reader. A null slot leaves that exact record to ProjectedLine.
export type ProjectJsonLines = (chunk: Buffer, schema: Buffer, maxBytes: number, maxEntries: number, maxKeyBytes: number) => string | undefined;
let nativeProject: ProjectJsonLines | undefined;

/** Only a server loading the native module installs this. An isolated SDK remains self-contained. */
export function setTranscriptProjector(project?: ProjectJsonLines): void {
  nativeProject = project;
}

type ProjectedBatch = Array<[Row, number] | null>;
// Below eight complete records per file chunk the extra encoding costs more than streaming.
const MIN_BATCH_ROWS = 8;

function batchRows(project: ProjectJsonLines, chunk: Buffer, config: Buffer, maxBytes: number): ProjectedBatch | undefined {
  let end = -1;
  for (let i = 0; i < MIN_BATCH_ROWS; i++) {
    end = chunk.indexOf(10, end + 1);
    if (end < 0) return undefined;
  }
  try {
    const result = project(chunk, config, maxBytes, SERVER_BUDGET.transcriptIndexEntries, MAX_KEY_BYTES);
    return result ? JSON.parse(result) as ProjectedBatch : undefined;
  } catch { return undefined; }
}

/** Retained fields alone occupy the row buffer. Chunk boundaries can fall inside UTF-8 or JSON escapes. */
export async function* projectTranscript(chunks: AsyncIterable<Buffer>, schema: LineProjection, options: { includeUnterminated?: boolean; maxRowBytes?: number } = {}): AsyncGenerator<ProjectedRow> {
  const batch = nativeProject;
  const maxBytes = options.maxRowBytes ?? SESSION_REFERENCE_BUDGET.snapshotBytes;
  let config: Buffer | undefined;
  if (batch && typeof schema !== 'function' && Number.isSafeInteger(maxBytes) && maxBytes >= 0 && maxBytes <= 0xffff_ffff) {
    // A plugin may select recursively nested fields with a self-referencing projection.
    try { config = Buffer.from(JSON.stringify(schema)); }
    catch { /* ProjectedLine follows the schema directly. */ }
  }
  const projectLine = (line: number) => {
    const fields = typeof schema === 'function' ? schema(line) : schema;
    return fields && new ProjectedLine(fields, maxBytes);
  };
  let line = 0, offset = 0, lineStart = 0, projected = projectLine(0);
  for await (const buffer of chunks) {
    const chunk = buffer.toString('latin1');
    // The leading partial line and the trailing unterminated one stay on the same streaming parser.
    const first = lineStart < offset ? chunk.indexOf('\n') + 1 : 0;
    const last = config ? chunk.lastIndexOf('\n') : -1;
    const rows = batch && config && last >= first && buffer.length <= SERVER_BUDGET.transcriptChunkBytes
      && buffer.buffer instanceof ArrayBuffer
      ? batchRows(batch, buffer.subarray(first, last + 1), config, maxBytes) : undefined;
    let start = 0, end: number, slot = 0;
    while ((end = chunk.indexOf('\n', start)) >= 0) {
      const selected = start >= first ? rows?.[slot++] : undefined;
      const lineEnd = offset + end + 1;
      if (!selected) projected?.push(chunk.slice(start, end));
      const result = selected ? { row: selected[0], bytes: selected[1], line } : projected?.end(line, lineStart, lineEnd);
      lineStart = lineEnd;
      projected = projectLine(++line);
      if (result) yield result;
      start = end + 1;
    }
    projected?.push(chunk.slice(start));
    offset += buffer.length;
  }
  const result = options.includeUnterminated && lineStart < offset ? projected?.end(line, lineStart, offset) : undefined;
  if (result) yield result;
}

export interface ContextScanBudget { bytes: number; rows: number }

interface ContextReadOptions {
  maxBytes: number;
  signal: AbortSignal;
  stamp?: TranscriptFileStamp;
  includeUnterminated?: boolean;
  allowAppend?: boolean;
  /** The fields used by keep(), without the body that may have exceeded the projected row budget. */
  overflowProjection?: Fields;
}

export async function* contextTranscriptRows(file: string, schema: LineProjection, options: ContextReadOptions, budget: ContextScanBudget = { bytes: 0, rows: 0 }, keep: (row: Row) => boolean = () => true): AsyncGenerator<{ row: Row; line: number }> {
  options.signal.throwIfAborted();
  const stamp = options.stamp ?? await captureTranscriptFile(file);
  const read = { stamp, signal: options.signal, allowAppend: options.allowAppend };
  const projection = { includeUnterminated: options.includeUnterminated };
  for await (const result of projectTranscript(transcriptChunks(file, read), schema, projection)) {
    if (result.overflow) {
      if (options.overflowProjection) {
        const chunks = transcriptChunks(file, { ...read, start: result.start, end: result.end });
        let excluded = false;
        for await (const identity of projectTranscript(chunks, options.overflowProjection, projection)) {
          excluded = identity.row !== undefined && !keep(identity.row);
        }
        if (excluded) continue;
      }
      throw new AppError('SESSION_REFERENCE_TOO_LARGE', 'A native record exceeds the projected transcript limit', 413);
    }
    if (!keep(result.row)) continue;
    budget.bytes += result.bytes;
    if (++budget.rows > SESSION_REFERENCE_BUDGET.scanRows || budget.bytes > options.maxBytes) {
      throw new AppError('SESSION_REFERENCE_UNAVAILABLE', 'The native transcript projection exceeds the scan budget', 409);
    }
    yield result;
  }
}
