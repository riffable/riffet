import { SERVER_BUDGET } from '../../../../../packages/contracts/src/budgets.js';
import { projectTranscript, type Projection } from '../shared/context-transcript.js';
import { captureTranscriptFile, transcriptChunks } from '../shared/transcript-file.js';

/**
 * The rows of a rollout, in the shape Codex writes them.
 *
 * TRAE CLI no longer writes model items as `response_item` rows: it wraps them in
 * `history_mutation { operation, items[] }`. `append` adds items; `replace` starts a compacted context
 * window whose items are the summary that replaces the old history. Either way each item is the same
 * payload a `response_item` row carries, so unfolding them lets one parser read both CLIs. A replace
 * does not undo what came before it — a compaction keeps the todo state, as Codex's `compacted` does.
 */
export type RolloutRows = string | Iterable<Record<string, unknown>>;

export function* rolloutRows(content: RolloutRows): Generator<Record<string, unknown>> {
  for (const row of typeof content === 'string' ? parseRows(content) : content) {
    if (row.type !== 'history_mutation') {
      yield row;
      continue;
    }
    const payload = record(row.payload);
    const items = Array.isArray(payload?.items) ? payload.items : [];
    for (const item of items) {
      const itemPayload = record(item);
      if (itemPayload) yield { type: 'response_item', timestamp: row.timestamp, payload: itemPayload };
    }
  }
}

function* parseRows(content: string): Generator<Record<string, unknown>> {
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    let row: Record<string, unknown> | undefined;
    try { row = record(JSON.parse(line)); } catch { continue; }
    if (row) yield row;
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/**
 * The newest `compacted` row of a rollout (Codex writes `{ message, replacement_history }` when it
 * replaces the history with a summary): the summary text, and when it was written.
 */
export const compactionProjection = { type: true, timestamp: true, payload: { message: true } } as const;

export function lastRolloutCompaction(content: RolloutRows): { message?: string; timestamp?: string } | undefined {
  let found: { message?: string; timestamp?: string } | undefined;
  for (const row of rolloutRows(content)) {
    if (row.type !== 'compacted') continue;
    const payload = record(row.payload);
    const message = typeof payload?.message === 'string' && payload.message.trim() ? payload.message : undefined;
    found = { ...(message ? { message } : {}), ...(typeof row.timestamp === 'string' ? { timestamp: row.timestamp } : {}) };
  }
  return found;
}

/** Searches newest records first, spanning large unrelated rows with bounded positional reads. */
export async function readLatestRolloutValue<T>(path: string, marker: string, blockBytes: number, projection: Record<string, Projection>, decode: (rows: RolloutRows) => T | undefined): Promise<T | undefined> {
  const stamp = await captureTranscriptFile(path);
  const signal = AbortSignal.timeout(SERVER_BUDGET.transcriptReadMs);
  const needle = Buffer.from(marker);
  const edgeBytes = needle.length - 1;
  let bytes = 0;
  let parts: Buffer[] = [];
  let marked = false;
  let edge: Buffer = Buffer.alloc(0);
  const retain = (part: Buffer) => {
    if (!part.length) return;
    if (!marked) {
      marked = part.includes(needle) || (edge.length > 0 && Buffer.concat([part.subarray(Math.max(0, part.length - edgeBytes)), edge]).includes(needle));
      edge = part.length >= edgeBytes ? part.subarray(0, edgeBytes) : Buffer.concat([part, edge]).subarray(0, edgeBytes);
    }
    bytes += part.length;
    if (bytes > SERVER_BUDGET.transcriptLineBytes) parts = [];
    else parts.push(part);
  };
  const decodeLine = async (start: number): Promise<T | undefined> => {
    if (parts.length) {
      const line = parts.length === 1 ? parts[0]! : Buffer.concat(parts.reverse(), bytes);
      return decode(line.toString('utf8'));
    }
    // Compaction rows can include a complete replacement history beside a small summary.
    const chunks = transcriptChunks(path, { stamp, signal, start, end: start + bytes, allowAppend: true });
    let value: T | undefined;
    for await (const result of projectTranscript(chunks, projection, { includeUnterminated: true })) {
      if (result.row) value = decode([result.row]);
    }
    return value;
  };
  const reset = () => {
    bytes = 0;
    parts = [];
    marked = false;
    edge = edge.subarray(0, 0);
  };
  for (let end = stamp.size; end > 0;) {
    const start = Math.max(0, end - blockBytes);
    const block = Buffer.allocUnsafe(end - start);
    let written = 0;
    for await (const chunk of transcriptChunks(path, { stamp, signal, start, end, allowAppend: true })) {
      chunk.copy(block, written);
      written += chunk.length;
    }
    let right = block.length, newline = block.lastIndexOf(0x0a);
    while (newline >= 0) {
      retain(block.subarray(newline + 1, right));
      if (marked) {
        const found = await decodeLine(start + newline + 1);
        if (found !== undefined) return found;
      }
      reset();
      right = newline;
      if (!right) break;
      newline = block.lastIndexOf(0x0a, right - 1);
    }
    retain(block.subarray(0, right));
    end = start;
  }
  return marked ? decodeLine(0) : undefined;
}
