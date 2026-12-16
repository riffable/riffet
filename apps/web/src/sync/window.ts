import { LANE_WINDOW, PENDING_ROW_POS, type TimelinePage, type TimelineRow } from '@contracts';

/** docs/SYNC-V3.md 预算, 客户端窗口: what one lane keeps in memory on the web. */
export const WINDOW_LIMIT = LANE_WINDOW.web;
export interface WindowLimit { readonly rows: number; readonly bytes: number }

/**
 * How a page goes in. `before` and `from` extend the window up or down; `around` (a jump) and
 * `latest` (back to the live end) replace it.
 */
export type PageMode = 'before' | 'from' | 'around' | 'latest';

const order = (a: TimelineRow, b: TimelineRow) => a.pos - b.pos || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

/** Structural UTF-8 JSON byte size of a string (quotes and JSON escapes included), without allocating. */
function estimateStringBytes(text: string): number {
  let bytes = 2;
  const length = text.length;
  for (let index = 0; index < length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) {
      if (code >= 0x20) {
        bytes += code === 0x22 || code === 0x5c ? 2 : 1;
      } else {
        bytes += code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d ? 2 : 6;
      }
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 6;
      }
    } else if (code >= 0xd800 && code <= 0xdfff) {
      bytes += 6;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** Structural UTF-8 JSON byte estimator for wire rows; avoids per-frame JSON.stringify + TextEncoder allocations. */
function estimateJsonBytes(value: unknown, depth = 0): number {
  if (value === null) return 4;
  if (depth > 64) return 4;
  switch (typeof value) {
    case 'string':
      return estimateStringBytes(value);
    case 'number': {
      if (!Number.isFinite(value)) return 4;
      if (Number.isInteger(value) && value >= -9_007_199_254_740_991 && value <= 9_007_199_254_740_991) {
        if (value === 0) return 1;
        let n = value < 0 ? -value : value;
        let digits = value < 0 ? 2 : 1;
        while (n >= 10) {
          n = Math.floor(n / 10);
          digits += 1;
        }
        return digits;
      }
      return String(value).length;
    }
    case 'boolean':
      return value ? 4 : 5;
    case 'object': {
      if (Array.isArray(value)) {
        let total = 2;
        for (let index = 0; index < value.length; index += 1) {
          if (index > 0) total += 1;
          const item = value[index];
          total += item === undefined || typeof item === 'function' || typeof item === 'symbol'
            ? 4
            : estimateJsonBytes(item, depth + 1);
        }
        return total;
      }
      let total = 2;
      let first = true;
      for (const key in value as Record<string, unknown>) {
        if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
        const prop = (value as Record<string, unknown>)[key];
        if (prop === undefined || typeof prop === 'function' || typeof prop === 'symbol') continue;
        if (!first) total += 1;
        first = false;
        total += estimateStringBytes(key) + 1 + estimateJsonBytes(prop, depth + 1);
      }
      return total;
    }
    default:
      return 0;
  }
}

const sizeOf = (row: TimelineRow) => estimateJsonBytes(row);
export const isRow = (row: unknown): row is TimelineRow => {
  const value = row as Partial<TimelineRow> | undefined;
  return typeof value?.key === 'string' && typeof value.pos === 'number' && Number.isFinite(value.pos) && typeof value.seq === 'number' && typeof value.kind === 'string';
};
const pendingRow = (row: TimelineRow) => row.pos >= PENDING_ROW_POS;

/** Display-only metadata carried through the row-to-item spread and omitted from JSON. */
const rowExpansionRelease = Symbol('rowExpansionRelease');
export function releaseRowExpansionOf(row: object): (() => void) | undefined {
  return (row as { [rowExpansionRelease]?: () => void })[rowExpansionRelease];
}

/**
 * The rows of one lane this tab holds: a contiguous run of the lane's rows by `pos`, plus the pending
 * prompts after them. `hasBefore` / `hasAfter` say whether the lane goes on past either end. A window
 * that has the lane's end (`!hasAfter`) takes every new row; one the reader moved away from (paged up
 * past the limit, or jumped) takes only the rows that land inside it, and pages to come back.
 *
 * Over the limit it gives up rows from the end away from the reader, whichever way the rows came in:
 * `readerAtEnd` says which end that is. The direction of a request is not the reader's position — a
 * prefetch of older rows while the reader follows the live end must not drop the rows being read. A
 * place (`pos`) is always given up whole, because a page asks for the rows strictly before the first one.
 */
export class LaneWindow {
  hasBefore = false;
  hasAfter = false;
  /** The reader is nearer the window's bottom than its top; set by the view, true until it says otherwise. */
  readerAtEnd = true;
  /** The last page of older rows did not fit beside the reader's end; asking again would only repeat that. */
  olderFull = false;
  private placed: TimelineRow[] = [];
  private pending: TimelineRow[] = [];
  private byKey = new Map<string, { row: TimelineRow; bytes: number; release?: () => void }>();
  private baseBytes = 0;
  /** Bounded LRU overlay of full rows expanded from truncated previews; oldest revert to preview first. */
  private expanded = new Map<string, { row: TimelineRow; bytes: number }>();
  private expandedBytes = 0;
  private view: readonly TimelineRow[] | undefined;
  /** While a page is on its way: the newest change the stream made to each key meanwhile. */
  private recent: Map<string, { seq: number; row?: TimelineRow }> | undefined;
  private requests = 0;

  constructor(readonly limit: WindowLimit = WINDOW_LIMIT, private readonly releaseExpansion?: (key: string) => void) {}

  get bytes(): number { return this.baseBytes + this.expandedBytes; }

  /** Every row, in order; the same array until something changes. */
  rows(): readonly TimelineRow[] {
    if (this.view) return this.view;
    const base = this.pending.length ? [...this.placed, ...this.pending] : this.placed.slice();
    if (this.expanded.size) {
      for (let index = 0; index < base.length; index += 1) {
        const full = this.expanded.get(base[index]!.key);
        if (full) base[index] = full.row;
      }
    }
    return this.view = base;
  }

  get count(): number { return this.placed.length + this.pending.length; }
  get first(): TimelineRow | undefined {
    const row = this.placed[0];
    return row ? this.expanded.get(row.key)?.row ?? row : undefined;
  }
  get last(): TimelineRow | undefined {
    const row = this.placed.at(-1);
    return row ? this.expanded.get(row.key)?.row ?? row : undefined;
  }
  get(key: string): TimelineRow | undefined { return this.expanded.get(key)?.row ?? this.byKey.get(key)?.row; }

  clear(): void {
    this.placed = [];
    this.pending = [];
    this.byKey.clear();
    this.baseBytes = 0;
    this.expanded.clear();
    this.expandedBytes = 0;
    this.hasBefore = false;
    this.hasAfter = false;
    this.view = undefined;
  }

  /** The window becomes [rows]. `keepPending` holds on to the pending prompts, which a page from the middle of the lane does not carry. */
  replace(rows: readonly TimelineRow[], edges: { hasBefore: boolean; hasAfter: boolean }, keepPending = false): void {
    const pending = keepPending ? this.pending.map((row) => this.byKey.get(row.key)!.row) : [];
    this.clear();
    this.olderFull = false;
    for (const row of rows) if (isRow(row) && !this.byKey.has(row.key)) this.insert(row);
    for (const row of pending) if (!this.byKey.has(row.key)) this.insert(row);
    this.hasBefore = edges.hasBefore;
    this.hasAfter = edges.hasAfter;
    this.evict('top');
  }

  /**
   * A rows frame. `seq` is the frame's `to`, the date of its deletes. A row outside the window is left
   * out; the page that later covers its place brings it as it is then. Returns whether anything shown changed.
   */
  apply(upserts: readonly TimelineRow[], deletes: readonly string[], seq: number): boolean {
    let changed = false;
    for (const key of deletes) {
      this.note(key, seq);
      if (this.remove(key)) changed = true;
    }
    for (const row of upserts) {
      if (!isRow(row)) continue;
      this.note(row.key, row.seq, row);
      const held = this.byKey.get(row.key);
      if (held && held.row.seq > row.seq) continue;
      if (held && held.row.pos === row.pos && pendingRow(held.row) === pendingRow(row) && this.covers(row.pos) && this.updateInPlace(held, row)) {
        changed = true;
        continue;
      }
      if (held) { this.remove(row.key); changed = true; }
      if (this.covers(row.pos)) { this.insert(row); changed = true; }
    }
    if (changed) this.evict(this.awayFromReader());
    return changed;
  }

  /** A page request starts; until the last one ends, the stream's changes are noted so an older page cannot undo them. */
  begin(): void {
    if (this.requests++ === 0) this.recent = new Map();
  }

  end(): void {
    if (this.requests > 0 && --this.requests === 0) this.recent = undefined;
  }

  /**
   * Takes a page in, newest version of each row winning. `added` counts the rows it added that the
   * budget then kept; `full` is a page whose rows the budget gave up again to keep the reader's end.
   */
  merge(page: TimelinePage, mode: PageMode): { added: number; full: boolean } {
    const incoming = new Map<string, TimelineRow>();
    for (const row of page.rows) if (isRow(row)) incoming.set(row.key, row);
    const placedIn = page.rows.filter((row) => isRow(row) && !pendingRow(row));
    // The places the page answers for; the stream's changes there since it was cut are laid over it.
    const low = mode === 'from' ? this.last?.pos ?? Number.NEGATIVE_INFINITY : page.hasBefore ? placedIn[0]?.pos ?? Number.NEGATIVE_INFINITY : Number.NEGATIVE_INFINITY;
    const high = mode === 'before' ? this.first?.pos ?? Number.POSITIVE_INFINITY : page.hasAfter ? placedIn.at(-1)?.pos ?? Number.POSITIVE_INFINITY : Number.POSITIVE_INFINITY;
    for (const [key, change] of this.recent ?? []) {
      const known = incoming.get(key);
      if (known && known.seq >= change.seq) continue;
      if (!change.row) { incoming.delete(key); continue; }
      const inside = pendingRow(change.row) ? mode !== 'before' : change.row.pos >= low && change.row.pos <= high;
      if (inside) incoming.set(key, change.row);
      else incoming.delete(key);
    }
    if (mode === 'around' || mode === 'latest') {
      const before = new Set(this.byKey.keys());
      this.replace([...incoming.values()].sort(order), { hasBefore: page.hasBefore, hasAfter: page.hasAfter }, mode === 'around');
      return { added: [...this.byKey.keys()].filter((key) => !before.has(key)).length, full: false };
    }
    const added: string[] = [];
    for (const row of incoming.values()) {
      const held = this.byKey.get(row.key);
      if (held && held.row.seq >= row.seq) continue;
      if (held) this.remove(row.key);
      else added.push(row.key);
      this.insert(row);
    }
    if (mode === 'before') this.hasBefore = page.hasBefore;
    else this.hasAfter = page.hasAfter;
    const edge = mode === 'before' ? this.placed[0] : this.placed.at(-1);
    this.evict(this.awayFromReader());
    const kept = added.filter((key) => this.byKey.has(key)).length;
    // The page's far end was given up again: the window is at its budget and the reader is at the other side.
    const full = kept === 0 && (mode === 'before' ? this.placed[0] !== edge : this.placed.at(-1) !== edge);
    if (mode === 'before') this.olderFull = full;
    return { added: kept, full };
  }

  /** The end a window over its budget gives up. */
  private awayFromReader(): 'top' | 'bottom' {
    return this.readerAtEnd ? 'top' : 'bottom';
  }

  /**
   * The newest rows within [limit], for a copy that only has to paint the first screen: the pending
   * prompts and the placed rows from the end, giving up whole places like the window does.
   * Uses only the base (preview) rows and never exceeds [limit].
   */
  tail(limit: WindowLimit): { rows: readonly TimelineRow[]; hasBefore: boolean } {
    let rows = this.pending.length;
    let bytes = this.pending.reduce((sum, row) => sum + this.byKey.get(row.key)!.bytes, 0);
    if (rows > limit.rows || bytes > limit.bytes) return { rows: [], hasBefore: this.placed.length > 0 || this.hasBefore };
    let start = this.placed.length;
    while (start > 0) {
      const pos = this.placed[start - 1]!.pos;
      let from = start;
      let cost = 0;
      while (from > 0 && this.placed[from - 1]!.pos === pos) { from -= 1; cost += this.byKey.get(this.placed[from]!.key)!.bytes; }
      if (rows + start - from > limit.rows || bytes + cost > limit.bytes) break;
      rows += start - from;
      bytes += cost;
      start = from;
    }
    return {
      rows: [...this.placed.slice(start), ...this.pending].map((row) => this.byKey.get(row.key)!.row),
      hasBefore: start > 0 || this.hasBefore,
    };
  }

  /** The whole of a row that was sent cut, unless the row has changed since it was asked for. */
  expand(key: string, seq: number, full: Record<string, unknown>): boolean {
    const held = this.byKey.get(key);
    if (!held || held.row.seq !== seq || full.kind !== held.row.kind) return false;
    const { truncated: _truncated, ...rest } = full;
    const next = { ...rest, key, pos: held.row.pos, turn: held.row.turn, seq: held.row.seq, rev: held.row.rev } as TimelineRow;
    const bytes = sizeOf(next);
    if (!this.canExpand(bytes)) return false;
    if (held.release) Object.assign(next, { [rowExpansionRelease]: held.release });
    this.dropExpanded(key);
    this.expanded.set(key, { row: next, bytes });
    this.expandedBytes += bytes;
    this.view = undefined;
    this.trimExpanded();
    return true;
  }

  /** Expanding a row may replace older expanded overlays; it must keep all the preview rows and their places. */
  canExpand(bytes: number): boolean {
    return Number.isFinite(bytes) && bytes >= 0 && !this.over(this.count, this.baseBytes + bytes);
  }

  /** Drops an expanded full row so the window returns to its compact preview. */
  collapse(key: string): boolean {
    return this.dropExpanded(key);
  }

  private over(rows: number, bytes: number): boolean {
    return rows > this.limit.rows || bytes > this.limit.bytes;
  }

  private trimExpanded(): void {
    if (this.bytes <= this.limit.bytes) return;
    for (const key of this.expanded.keys()) {
      if (this.bytes <= this.limit.bytes) break;
      this.dropExpanded(key);
    }
  }

  private dropExpanded(key: string): boolean {
    const held = this.expanded.get(key);
    if (!held) return false;
    this.expanded.delete(key);
    this.expandedBytes -= held.bytes;
    this.view = undefined;
    return true;
  }

  private evict(from: 'top' | 'bottom'): void {
    this.trimExpanded();
    const list = this.placed;
    let rows = this.count;
    let bytes = this.bytes;
    let cut = 0;
    // At least one place stays, so the window keeps its place in the lane.
    while (cut < list.length - 1 && this.over(rows, bytes)) {
      const at = (offset: number) => list[from === 'top' ? offset : list.length - 1 - offset]!;
      const pos = at(cut).pos;
      let groupEnd = cut;
      let groupBytes = 0;
      while (groupEnd < list.length && at(groupEnd).pos === pos) {
        const rowKey = at(groupEnd).key;
        groupBytes += this.byKey.get(rowKey)!.bytes + (this.expanded.get(rowKey)?.bytes ?? 0);
        groupEnd += 1;
      }
      if (groupEnd >= list.length) break;
      rows -= groupEnd - cut;
      bytes -= groupBytes;
      cut = groupEnd;
    }
    if (!cut) return;
    const gone = from === 'top' ? list.splice(0, cut) : list.splice(list.length - cut, cut);
    for (const row of gone) {
      this.dropExpanded(row.key);
      this.baseBytes -= this.byKey.get(row.key)!.bytes;
      this.byKey.delete(row.key);
    }
    if (from === 'top') this.hasBefore = true;
    else this.hasAfter = true;
    this.view = undefined;
  }

  private covers(pos: number): boolean {
    if (pos >= PENDING_ROW_POS) return true;
    const first = this.placed[0];
    const last = this.placed.at(-1);
    if (!first || !last) return !this.hasAfter;
    return (!this.hasBefore || pos >= first.pos) && (!this.hasAfter || pos <= last.pos);
  }

  private note(key: string, seq: number, row?: TimelineRow): void {
    const held = this.recent?.get(key);
    if (this.recent && (!held || held.seq <= seq)) this.recent.set(key, { seq, ...(row ? { row } : {}) });
  }

  private makeRelease(row: TimelineRow): (() => void) | undefined {
    if (!row.truncated || !this.releaseExpansion) return undefined;
    const release = () => {
      if (this.byKey.get(row.key)?.release === release) this.releaseExpansion?.(row.key);
    };
    return release;
  }

  private updateInPlace(held: { row: TimelineRow; bytes: number; release?: () => void }, row: TimelineRow): boolean {
    const list = pendingRow(row) ? this.pending : this.placed;
    let index = list.length - 1;
    if (index < 0 || list[index]!.key !== row.key) {
      let low = 0;
      let high = list.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (order(list[middle]!, row) < 0) low = middle + 1;
        else high = middle;
      }
      index = low;
    }
    if (index >= list.length || list[index]!.key !== row.key) return false;
    if (held.row.seq !== row.seq || !row.truncated) this.dropExpanded(row.key);
    const nextBytes = sizeOf(row);
    const release = this.makeRelease(row);
    list[index] = release ? Object.assign({ ...row }, { [rowExpansionRelease]: release }) : row;
    this.baseBytes += nextBytes - held.bytes;
    held.row = row;
    held.bytes = nextBytes;
    held.release = release;
    this.view = undefined;
    return true;
  }

  private insert(row: TimelineRow): void {
    const list = pendingRow(row) ? this.pending : this.placed;
    let low = 0;
    let high = list.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (order(list[middle]!, row) < 0) low = middle + 1;
      else high = middle;
    }
    const release = this.makeRelease(row);
    list.splice(low, 0, release ? Object.assign({ ...row }, { [rowExpansionRelease]: release }) : row);
    const bytes = sizeOf(row);
    this.byKey.set(row.key, { row, bytes, release });
    this.baseBytes += bytes;
    this.view = undefined;
  }

  private remove(key: string): boolean {
    const held = this.byKey.get(key);
    if (!held) return false;
    this.dropExpanded(key);
    const list = pendingRow(held.row) ? this.pending : this.placed;
    let low = 0;
    let high = list.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (list[middle]!.pos < held.row.pos) low = middle + 1;
      else high = middle;
    }
    while (low < list.length && list[low]!.key !== key) low += 1;
    if (low < list.length) list.splice(low, 1);
    this.byKey.delete(key);
    this.baseBytes -= held.bytes;
    this.view = undefined;
    return true;
  }
}
