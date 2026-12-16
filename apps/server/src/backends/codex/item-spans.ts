import { SERVER_BUDGET } from '../../../../../packages/contracts/src/budgets.js';
import { projectTranscript } from '../shared/context-transcript.js';
import { captureTranscriptFile, transcriptChunks, transcriptLines, type TranscriptFileStamp } from '../shared/transcript-file.js';
import { rolloutRows } from './rollout-records.js';
import { findCodexRollout } from './rollout-usage.js';
import { subagentToolCallId, type ItemSpan } from './transcript.js';
import type { RpcItem } from './types.js';
import { asRecord, finiteToken, str, toIso } from './util.js';

/*
 * When each item of a Codex thread happened.
 *
 * The app-server's history (`thread/turns/list`) states no time for an item, so every row of a turn
 * would carry the turn's start. The rollout does: each `item_completed` line is stamped when the item
 * finished and, for commands and tool calls, says how long it took. A live notification states both
 * ends itself. A row's `createdAt` is the item's start and the result of a tool call is stamped with
 * its end, which the timeline folds into the row's `lastAt`.
 *
 * Journal rows are compared by content, never by `createdAt`, so the small difference between a
 * live time and the rollout's does not make a new version of a row; what a row was first written
 * with stays.
 */

export type ItemSpans = (item: RpcItem) => ItemSpan | undefined;

/** A live `item/started` or `item/completed` notification's own times. */
export function notificationSpan(method: string, params: Record<string, unknown>, item: RpcItem): ItemSpan | undefined {
  const started = method === 'item/started';
  const at = toIso(finiteToken(started ? params.startedAtMs : params.completedAtMs));
  if (!at) return undefined;
  const duration = started ? undefined : durationMs(item);
  return { startedAt: duration ? new Date(Date.parse(at) - duration).toISOString() : at, completedAt: at };
}

function durationMs(item: Record<string, unknown>): number {
  const direct = finiteToken(item.durationMs);
  if (direct !== undefined) return Math.max(0, Math.round(direct));
  const native = asRecord(item.duration);
  const secs = finiteToken(native?.secs), nanos = finiteToken(native?.nanos);
  return secs === undefined ? 0 : Math.max(0, Math.round(secs * 1000 + (nanos ?? 0) / 1e6));
}

interface RolloutTimes {
  stamp?: TranscriptFileStamp;
  /** Bytes read so far; always the end of a whole line. */
  offset: number;
  /** Item id to when it completed and how long it ran, in milliseconds. */
  items: Map<string, [completedMs: number, durationMs: number]>;
  /** Reads of one file follow each other, so none counts a line twice. */
  chain: Promise<unknown>;
}

const FILES_KEPT = 8;
// perf-rules: allow bounded to FILES_KEPT (8) rollout paths with FIFO eviction in rolloutItemSpans
const files = new Map<string, RolloutTimes>();

const TIMING_PROJECTION = {
  type: true, timestamp: true,
  payload: { type: true, item: { id: true, durationMs: true, duration: { secs: true, nanos: true } } },
} as const;

/** Reads a validated append before publishing the new timings and cursor. */
async function advance(path: string, file: RolloutTimes): Promise<void> {
  const stamp = await captureTranscriptFile(path);
  const prior = file.stamp;
  const sameFile = prior && stamp.ino === prior.ino && stamp.dev === prior.dev;
  if (sameFile && stamp.size === prior.size && stamp.mtimeMs === prior.mtimeMs && stamp.ctimeMs === prior.ctimeMs) return;
  const append = sameFile && stamp.size > prior.size;
  const read = new Map<string, [number, number]>();
  const absorb = (row: Record<string, unknown>) => {
    const payload = asRecord(row.payload);
    if (row.type !== 'event_msg' || payload?.type !== 'item_completed') return;
    const item = asRecord(payload.item);
    const id = str(item?.id);
    const at = Date.parse(String(row.timestamp ?? ''));
    // The first line of an item is its completion; a later one naming it again is not.
    if (!item || !id || id.length > SERVER_BUDGET.transcriptIdChars || !Number.isFinite(at) || read.has(id) || (append && file.items.has(id))) return;
    keepTiming(read, id, [at, durationMs(item)]);
  };
  const signal = AbortSignal.timeout(SERVER_BUDGET.transcriptReadMs);
  let offset = append ? file.offset : 0;
  for await (const line of transcriptLines(path, { stamp, start: offset, signal, allowAppend: true })) {
    offset = line.end;
    if (line.text === undefined) {
      const chunks = transcriptChunks(path, { stamp, signal, start: line.start, end: line.end, allowAppend: true });
      for await (const result of projectTranscript(chunks, TIMING_PROJECTION)) if (result.row) absorb(result.row);
    } else if (line.text.includes('"item_completed"')) {
      for (const row of rolloutRows(line.text)) absorb(row);
    }
  }
  if (append) {
    for (const [id, timing] of read) keepTiming(file.items, id, timing);
  } else file.items = read;
  file.stamp = stamp;
  file.offset = offset;
}

function keepTiming(items: RolloutTimes['items'], id: string, timing: [number, number]): void {
  items.set(id, timing);
  if (items.size > SERVER_BUDGET.transcriptIndexEntries) items.delete(items.keys().next().value!);
}

/**
 * The times of a thread's items from its rollout (a subagent's thread has a rollout of its own), or
 * undefined when it has none. Only what the file gained since the last call is read, so a poll of a
 * rollout of tens of megabytes costs a `stat`. The lookup it returns is for items already read:
 * call this again to see the ones a running turn has written since.
 */
export async function rolloutItemSpans(codexHome: string, threadId: string): Promise<ItemSpans | undefined> {
  try {
    const path = await findCodexRollout(codexHome, threadId);
    if (!path) return undefined;
    let file = files.get(path);
    if (!file) {
      file = { offset: 0, items: new Map(), chain: Promise.resolve() };
      files.set(path, file);
      if (files.size > FILES_KEPT) files.delete(files.keys().next().value!);
    }
    const known = file;
    const read = known.chain.then(() => advance(path, known));
    known.chain = read.catch(() => undefined);
    await read;
    return item => {
      const id = subagentToolCallId(item);
      const found = id ? known.items.get(id) : undefined;
      return found ? { startedAt: new Date(found[0] - found[1]).toISOString(), completedAt: new Date(found[0]).toISOString() } : undefined;
    };
  } catch {
    // The rollout is an optional source of times: unreadable or half-written, rows keep their turn's start.
    return undefined;
  }
}
