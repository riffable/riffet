import { createHash } from 'node:crypto';
import { SYNC_BUDGET } from '../../../../packages/contracts/src/sync.js';
import { computeAlignment, contentDiffStats } from '../../../../packages/timeline/src/lineDiff.js';
import type { RowContent } from '../../../../packages/timeline/src/rows.js';

/*
 * The row budget (docs/SYNC-V3.md, 预算): a row is at most 64KB. Text over 32KB is sent as a 16KB preview;
 * a tool's output and its diffs keep 16KB each, diffs by whole hunks (`fittedDiffs`); inline images become blob URLs. A row that was cut names
 * the blob holding all of it (`truncated`), so a client can fetch the rest when it is opened.
 * The model's own output (answers and thinking) is exempt: it is what the turn produced, and the model's
 * output limit already bounds it, so it is always sent whole.
 *
 * When `persistTruncated` is false (the default for rows reconstructible from the journal), the full row
 * JSON is NOT duplicated into the `blobs` table: its SHA-256 hash is returned in `truncated.blobRef` and
 * expanded on demand from the journal when a client requests `/api/sessions/:id/blobs/:hash`.
 */

/** Stores bytes a session's clients fetch from `/api/sessions/:id/blobs/:hash`; returns the hash. */
export type BlobWriter = (sessionId: string, bytes: Buffer, type: string) => string;

/** Strings no longer than this are kept whole wherever they are: ids, titles, statuses. */
const SHORT = 512;
const GUARD_STRING = 2048;
const GUARD_ITEMS = 200;
const GUARD_SOURCES = 64;
const TEXT_KINDS = new Set(['user', 'status']);
/** Rows the model wrote: never cut, whatever their size. */
const MODEL_KINDS = new Set(['assistant', 'thought']);

export const blobUrl = (sessionId: string, hash: string): string => `/api/sessions/${encodeURIComponent(sessionId)}/blobs/${hash}`;

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** `text` cut to at most `bytes` of UTF-8, never inside a character. */
export function utf8Prefix(text: string, bytes: number): string {
  if (text.length <= bytes / 3 || Buffer.byteLength(text) <= bytes) return text;
  return Buffer.from(text).subarray(0, bytes).toString('utf8').replace(/\uFFFD+$/, '');
}

interface Fit { sessionId: string; put: BlobWriter; cut: boolean }

const DATA_URL = /^data:(image\/[\w.+-]+);base64,(.*)$/s;

function imageBlob(fit: Fit, mimeType: string, base64: string): string {
  return blobUrl(fit.sessionId, fit.put(fit.sessionId, Buffer.from(base64, 'base64'), mimeType));
}

/** Inline images anywhere under `value` become `{ type: 'image', mimeType, uri }`; nothing else changes. */
function withoutInlineImages(value: unknown, fit: Fit): unknown {
  if (Array.isArray(value)) {
    let copy: unknown[] | undefined;
    value.forEach((item, index) => { const next = withoutInlineImages(item, fit); if (next !== item) (copy ??= [...value])[index] = next; });
    return copy ?? value;
  }
  if (!isRecord(value)) return value;
  if (value.type === 'image' && typeof value.data === 'string' && typeof value.mimeType === 'string' && value.mimeType.startsWith('image/')) {
    const { data, ...rest } = value;
    return { ...rest, uri: imageBlob(fit, value.mimeType, data as string) };
  }
  let copy: Record<string, unknown> | undefined;
  for (const [key, item] of Object.entries(value)) {
    const next = withoutInlineImages(item, fit);
    if (next !== item) (copy ??= { ...value })[key] = next;
  }
  return copy ?? value;
}

/**
 * Replaces inline images inside `row` with `/api/sessions/:id/blobs/:hash` URLs without mutating storage
 * when `put` is read-only (e.g. during on-demand row expansion).
 */
export function materializeRowImages(row: RowContent, sessionId: string, put: BlobWriter): RowContent {
  const fit: Fit = { sessionId, put, cut: false };
  let full = row as RowContent & Record<string, unknown>;
  if (full.kind === 'image') {
    const match = DATA_URL.exec(full.src);
    if (match) full = { ...full, src: imageBlob(fit, match[1]!, match[2]!) };
  }
  const data = withoutInlineImages(full.event.data, fit) as Record<string, unknown>;
  if (data !== full.event.data) full = { ...full, event: { ...full.event, data } };
  return full;
}

type Allowance = { output: number; diff: number };

/** Long strings under `value` cut so that together they stay within the output allowance; diffs draw on their own (`fittedDiffs`). */
function clipped(value: unknown, fit: Fit, allowance: Allowance): unknown {
  if (typeof value === 'string') {
    const bytes = Buffer.byteLength(value);
    if (bytes <= SHORT) return value;
    const keep = Math.min(bytes, Math.max(0, allowance.output));
    allowance.output -= keep;
    if (keep === bytes) return value;
    fit.cut = true;
    return utf8Prefix(value, keep);
  }
  if (Array.isArray(value)) {
    const list = value.some(isDiff) ? fittedDiffs(value, fit, allowance) : value;
    return list.map(item => isDiff(item) ? item : clipped(item, fit, allowance));
  }
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clipped(item, fit, allowance)]));
}

const isDiff = (value: unknown): value is Record<string, unknown> => isRecord(value) && value.type === 'diff';
const diffText = (diff: Record<string, unknown>, side: 'oldText' | 'newText') => typeof diff[side] === 'string' ? diff[side] : '';
const diffCost = (diff: Record<string, unknown>) => Buffer.byteLength(diffText(diff, 'oldText')) + Buffer.byteLength(diffText(diff, 'newText'));
/** A file's first hunk is previewed from what is left only when at least this much is. */
const MIN_DIFF_PREVIEW = 1024;

/** The lines `diffs` add and remove, as the counts they carry or else as their texts align. */
function diffCounts(diffs: readonly Record<string, unknown>[]): { added: number; removed: number } {
  const stats = contentDiffStats(diffs);
  return { added: stats?.added ?? 0, removed: stats?.removed ?? 0 };
}

/**
 * A hunk cut to its first lines within `bytes`, both sides as they line up (so an insertion near the top does not
 * show the old side's next lines as removed); a single line longer than that is cut inside it. It keeps the whole
 * hunk's counts, says it was cut (`clipped`) and drops `trailingLines`, which describe what follows the whole hunk.
 */
function previewHunk(diff: Record<string, unknown>, bytes: number): { item: Record<string, unknown>; cost: number } | undefined {
  const oldText = diffText(diff, 'oldText'), newText = diffText(diff, 'newText');
  const aligned = computeAlignment(oldText, newText);
  const before: string[] = [], after: string[] = [];
  let used = 0;
  if (aligned) {
    for (const line of aligned.full) {
      const cost = (Buffer.byteLength(line.text) + 1) * (line.type === 'same' ? 2 : 1);
      if (used + cost > bytes) break;
      used += cost;
      if (line.type !== 'add') before.push(line.text);
      if (line.type !== 'del') after.push(line.text);
    }
  } else {
    // Too large to align: the same number of leading lines from each side.
    const a = oldText.split('\n'), b = newText.split('\n');
    for (let line = 0; line < Math.max(a.length, b.length); line += 1) {
      const cost = (line < a.length ? Buffer.byteLength(a[line]!) + 1 : 0) + (line < b.length ? Buffer.byteLength(b[line]!) + 1 : 0);
      if (used + cost > bytes) break;
      used += cost;
      if (line < a.length) before.push(a[line]!);
      if (line < b.length) after.push(b[line]!);
    }
  }
  const share = oldText && newText ? Math.floor(bytes / 2) : bytes;
  const cut = before.length || after.length
    ? { oldText: before.join('\n'), newText: after.join('\n') }
    : { oldText: utf8Prefix(oldText.split('\n')[0] ?? '', share), newText: utf8Prefix(newText.split('\n')[0] ?? '', share) };
  if (!cut.oldText && !cut.newText) return undefined;
  const { trailingLines: _trailing, ...rest } = diff;
  const counts = aligned && (typeof diff.added !== 'number' || typeof diff.removed !== 'number') ? { added: aligned.added, removed: aligned.removed } : diffCounts([diff]);
  const item = { ...rest, ...cut, ...counts, clipped: true };
  return { item, cost: diffCost(item) };
}

/** What an item standing for a file's left-out hunks keeps of the first of them: enough to name the file and its change. */
const OMITTED_FIELDS = ['type', 'path', 'status', 'created', 'binary', 'observed'] as const;

/**
 * `items` with their diffs fitted to the diff allowance. A hunk is kept whole or left out, never emptied. Every file
 * first gets its first hunk: whole where it fits, else cut short (`previewHunk`) from an equal share of what is left,
 * one share kept back;
 * then the allowance goes round the files, each file's next hunk in turn. The hunks a file leaves out become one item
 * in their place that names how many they were and what they add and remove (`omittedHunks`, `added`, `removed`), so
 * the file and its counts still show; the whole row is a fetch away.
 */
function fittedDiffs(items: readonly unknown[], fit: Fit, allowance: Allowance): unknown[] {
  const files = new Map<string, number[]>();
  items.forEach((item, index) => {
    if (!isDiff(item)) return;
    const key = typeof item.path === 'string' && item.path ? item.path : `\0${index}`;
    const hunks = files.get(key) ?? [];
    hunks.push(index);
    files.set(key, hunks);
  });
  const diff = (index: number) => items[index] as Record<string, unknown>;
  const shown = new Map<number, Record<string, unknown>>();
  // A file whose shown hunks end in a cut one shows nothing after it.
  const stopped = new Set<number[]>();
  let left = allowance.diff;
  const take = (hunks: number[], round: number) => {
    const index = hunks[round];
    if (index === undefined || stopped.has(hunks)) return false;
    const cost = diffCost(diff(index));
    if (cost > left) { stopped.add(hunks); return false; }
    shown.set(index, diff(index));
    left -= cost;
    return true;
  };
  for (const hunks of files.values()) take(hunks, 0);
  const unseen = [...files.values()].filter(hunks => !shown.has(hunks[0]!));
  // One share more than there are previews is kept back for the files' later hunks.
  unseen.forEach((hunks, order) => {
    const share = Math.floor(left / (unseen.length - order + 1));
    if (share < MIN_DIFF_PREVIEW) return;
    const preview = previewHunk(diff(hunks[0]!), share);
    if (!preview) return;
    shown.set(hunks[0]!, preview.item);
    left -= preview.cost;
    fit.cut = true;
  });
  for (let round = 1, advanced = true; advanced; round += 1) {
    advanced = false;
    for (const hunks of files.values()) if (take(hunks, round)) advanced = true;
  }
  allowance.diff = Math.max(0, left);
  // The hunks a file leaves out are the ones after those it shows; their item stands where the first of them was.
  const omitted = new Map<number, Record<string, unknown>>();
  for (const hunks of files.values()) {
    const rest = hunks.filter(index => !shown.has(index));
    if (!rest.length) continue;
    fit.cut = true;
    const first = diff(rest[0]!);
    const kept = Object.fromEntries(OMITTED_FIELDS.flatMap(key => key in first ? [[key, first[key]]] : []));
    omitted.set(rest[0]!, { ...kept, oldText: '', newText: '', ...diffCounts(rest.map(diff)), omittedHunks: rest.length });
  }
  return items.flatMap((item, index) => !isDiff(item) ? [item] : shown.get(index) ?? omitted.get(index) ?? []);
}

/** A text over the text limit becomes its preview. */
function previewed(text: string, fit: Fit): string {
  if (Buffer.byteLength(text) <= SYNC_BUDGET.textBytes) return text;
  fit.cut = true;
  return utf8Prefix(text, SYNC_BUDGET.previewBytes);
}

function textsPreviewed(value: unknown, fit: Fit): unknown {
  if (typeof value === 'string') return previewed(value, fit);
  if (Array.isArray(value)) return value.map(item => textsPreviewed(item, fit));
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, textsPreviewed(item, fit)]));
}

/** Last resort for a row still over budget: every string and list under `value` short. */
function guarded(value: unknown): unknown {
  if (typeof value === 'string') return utf8Prefix(value, GUARD_STRING);
  if (Array.isArray(value)) return value.slice(0, GUARD_ITEMS).map(guarded);
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, guarded(item)]));
}

/** What survives of an event's data when the row is still too big: its short scalar fields. */
function scalars(data: Record<string, unknown>): Record<string, unknown> {
  const kept: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if ((typeof value === 'string' && Buffer.byteLength(value) <= SHORT) || typeof value === 'number' || typeof value === 'boolean') kept[key] = value;
  }
  return { ...kept, truncated: true };
}

const sizeOf = (row: unknown) => Buffer.byteLength(JSON.stringify(row));

/**
 * `row` fitted to the row budget: the payload to store and its size. Inline images are always persisted
 * via `put`. When `persistTruncated` is false, a cut row records its content hash in `truncated.blobRef`
 * without duplicating the full JSON into the `blobs` table.
 */
export function fitRow(
  row: RowContent,
  sessionId: string,
  put: BlobWriter,
  options: { persistTruncated?: boolean | 'auto' } = {},
): { row: RowContent; json: string; bytes: number; persistedTruncated: boolean } {
  const fit: Fit = { sessionId, put, cut: false };
  // Internal per-file snapshot hashes are persisted into `timeline_row_outputs` before `fitRow`; strip them from wire rows.
  const stripped = 'fileSnapshots' in row.event.data
    ? { ...row, event: { ...row.event, data: Object.fromEntries(Object.entries(row.event.data).filter(([k]) => k !== 'fileSnapshots')) } } as RowContent
    : row;
  const full = materializeRowImages(stripped, sessionId, put) as RowContent & Record<string, unknown>;
  const fullJson = JSON.stringify(full);
  const fullBytes = Buffer.byteLength(fullJson);
  // Most rows are small and have nothing long: they are sent as they are, as is all of the model's output.
  if (fullBytes <= SYNC_BUDGET.toolOutputBytes || MODEL_KINDS.has(full.kind)) return { row: full, json: fullJson, bytes: fullBytes, persistedTruncated: false };

  // A text row's text is cut only past the text limit; anything else's long strings share the output and diff allowances.
  const text = TEXT_KINDS.has(full.kind);
  const allowance: Allowance = { output: SYNC_BUDGET.toolOutputBytes, diff: SYNC_BUDGET.diffBytes };
  const fitValue = (value: unknown) => text ? textsPreviewed(value, fit) : clipped(value, fit, allowance);
  const { key, pos, turn, kind, event, ...fields } = full;
  let fitted = {
    key, pos, turn, kind, ...(fitValue(fields) as Record<string, unknown>), event: { ...event, data: fitValue(event.data) as Record<string, unknown> },
  } as RowContent & Record<string, unknown>;
  let fallbackGuarded = false;
  if (sizeOf(fitted) > SYNC_BUDGET.rowBytes) {
    fit.cut = true;
    fallbackGuarded = true;
    fitted = { ...fitted, event: { ...fitted.event, data: scalars(fitted.event.data), sourceIds: fitted.event.sourceIds.slice(0, GUARD_SOURCES) } };
  }
  if (sizeOf(fitted) > SYNC_BUDGET.rowBytes) {
    fallbackGuarded = true;
    const { key: k, pos: p, turn: t, kind: kd, event: e, ...rest } = fitted;
    fitted = { key: k, pos: p, turn: t, kind: kd, ...(guarded(rest) as Record<string, unknown>), event: guarded(e) as RowContent['event'] } as RowContent & Record<string, unknown>;
  }
  if (!fit.cut) return { row: full, json: fullJson, bytes: fullBytes, persistedTruncated: false };
  // In 'auto' mode, persist only when last-resort guarding truncated `sourceIds` or metadata so on-demand
  // journal reconstruction can never return a partial row under the full content hash.
  const mode = options.persistTruncated ?? true;
  const persist = mode === true || (mode === 'auto' && fallbackGuarded);
  const fullBuffer = Buffer.from(fullJson);
  const blobRef = persist ? put(sessionId, fullBuffer, 'application/json') : createHash('sha256').update(fullBuffer).digest('hex');
  const result = { ...fitted, truncated: { blobRef, bytes: fullBytes } } as RowContent;
  const json = JSON.stringify(result);
  return { row: result, json, bytes: Buffer.byteLength(json), persistedTruncated: persist };
}
