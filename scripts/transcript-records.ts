import { closeSync, constants, fstatSync, openSync, readSync, statSync, type Stats } from 'node:fs';
import { SERVER_BUDGET } from '../packages/contracts/src/budgets.js';

export interface TranscriptCursor {
  stamp: Stats;
  offset: number;
  line: number;
}

interface Options {
  cursor?: TranscriptCursor;
  end?: number;
  includeUnterminated?: boolean;
  requireAppend?: boolean;
  visit(text: string, line: number, terminated: boolean): void;
}

function canAppend(before: Stats, after: Stats): boolean {
  return after.isFile() && before.dev === after.dev && before.ino === after.ino
    && (after.size > before.size || (after.size === before.size && after.mtimeMs === before.mtimeMs && after.ctimeMs === before.ctimeMs));
}

/** The probes sample before delivering a hook or status frame. Keep those reads synchronous and bounded. */
export function readTranscriptRecords(file: string, options: Options): { cursor: TranscriptCursor; reset: boolean } {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stamp = fstatSync(fd);
    const changed = () => new Error(`Transcript changed during sampling: ${file}`);
    const named = statSync(file);
    if (!stamp.isFile() || !canAppend(stamp, named)) throw changed();
    const prior = options.cursor;
    const reset = prior !== undefined && !canAppend(prior.stamp, stamp);
    if (reset && options.requireAppend) throw changed();
    let offset = reset ? 0 : prior?.offset ?? 0;
    let line = reset ? 0 : prior?.line ?? 0;
    const end = options.end ?? stamp.size;
    if (end > stamp.size || offset > end) throw changed();
    if (offset === end) return { cursor: { stamp, offset, line }, reset };
    const chunk = Buffer.allocUnsafe(64 * 1024);
    const deadline = performance.now() + SERVER_BUDGET.transcriptReadMs;
    let committed = offset;
    let parts: Buffer[] = [];
    let bytes = 0;
    while (offset < end) {
      if (performance.now() > deadline) throw new Error(`Transcript sampling timed out: ${file}`);
      const count = readSync(fd, chunk, 0, Math.min(chunk.length, end - offset), offset);
      if (!count) throw changed();
      const block = chunk.subarray(0, count);
      for (let left = 0; left < count;) {
        const lf = block.indexOf(0x0a, left);
        const part = block.subarray(left, lf < 0 ? count : lf);
        bytes += part.length;
        if (bytes > SERVER_BUDGET.transcriptLineBytes) throw new Error(`Transcript line ${line + 1} exceeds the sample budget: ${file}`);
        if (lf < 0) {
          if (part.length) parts.push(Buffer.from(part));
          break;
        }
        const text = parts.length ? Buffer.concat([...parts, part], bytes).toString('utf8') : part.toString('utf8');
        options.visit(text, line++, true);
        committed = offset + lf + 1;
        parts = [];
        bytes = 0;
        left = lf + 1;
      }
      offset += count;
    }
    if (options.includeUnterminated && bytes) options.visit(Buffer.concat(parts, bytes).toString('utf8'), line, false);
    const observed = fstatSync(fd);
    if (!canAppend(named, observed) || !canAppend(observed, statSync(file))) throw changed();
    return { cursor: { stamp, offset: committed, line }, reset };
  } finally { closeSync(fd); }
}
