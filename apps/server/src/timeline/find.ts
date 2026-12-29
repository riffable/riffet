import { FIND_MAX_ROWS, type LaneFind, type LaneFindHit, type SyncLane, type TimelineRow } from '../../../../packages/contracts/src/sync.js';
import { countOccurrences, findableText, findNeedle, markdownShown } from '../../../../packages/timeline/src/findText.js';
import { AppError } from '../errors.js';
import { nativeProseAvailable, visibleTextNative } from '../prose/index.js';
import { rowOf, type TimelineTables } from './tables.js';

/*
 * 会话内查找 over a whole lane (`GET /api/v3/sessions/:id/find`): the rows a client has not loaded are
 * counted as well as the ones it has, each by what it shows folded (`findableText`), so the client can
 * step to a hit anywhere and page in the rows around it by place.
 *
 * A row's text is derived once per revision and kept for the few lanes found in last, so a find typed
 * key by key reads only the rows whose lane seq advanced since the last find.
 * The first read of a lane is the expensive one — its payloads are mostly tool output, on pages no
 * reader has touched lately (about a second for 6k rows, 39 MB) — so it reads a slice of rows per turn
 * of the event loop, once however many finds ask meanwhile.
 */

interface Text { pos: number; turn: string; text: string }
interface LaneTexts { generation: string; headSeq: number; root: string | undefined; rows: Map<string, Text>; dropped?: boolean }

/** Lanes whose texts are kept between finds: one reader's conversation and the few they switch between. */
const KEPT_LANES = 6;
/** Rows a first read takes per turn of the event loop: a few tens of milliseconds of cold reads at most. */
const STEP_ROWS = 250;

const yieldLoop = () => new Promise<void>(resolve => setImmediate(resolve));

function shownMarkdown(text: string): string {
  if (nativeProseAvailable) {
    const native = visibleTextNative(text);
    if (native !== undefined) return native;
  }
  return markdownShown(text);
}

function rowFindableText(row: TimelineRow, root?: string): string {
  if (!nativeProseAvailable) return findableText(row, root);
  if (row.kind === 'assistant') return shownMarkdown(row.text).toLowerCase();
  if (row.kind === 'thought' && row.channel === 'narration') return shownMarkdown(row.text).toLowerCase();
  if (row.kind === 'task_notification' && row.status === 'failed' && row.detail && row.taskKind === 'subagent') {
    return [row.command && row.title.trim() === row.command.trim() ? undefined : row.title, row.command, shownMarkdown(row.detail)]
      .filter(Boolean).join('\n').toLowerCase();
  }
  return findableText(row, root);
}

export class LaneFinder {
  private readonly lanes = new Map<string, LaneTexts>();
  private readonly reading = new Map<string, { texts: LaneTexts; done: Promise<void> }>();

  constructor(private readonly tables: TimelineTables, private readonly stepRows = STEP_ROWS) {}

  forget(sessionId: string): void {
    const prefix = `${sessionId}\n`;
    for (const [id, texts] of this.lanes) if (id.startsWith(prefix)) {
      texts.dropped = true;
      this.lanes.delete(id);
    }
    // A run-only lane can be recreated with the same generation before a pending find resumes.
    for (const [at, read] of this.reading) if (at.startsWith(prefix)) {
      read.texts.dropped = true;
      this.reading.delete(at);
    }
  }

  /** The lane's rows holding [query] as of [head]; nothing is counted for a blank query. */
  async find(sessionId: string, lane: SyncLane, head: { generation: string; headSeq: number }, query: string, root?: string): Promise<LaneFind> {
    const needle = findNeedle(query);
    if (!needle || head.headSeq === 0) return { generation: head.generation, headSeq: head.headSeq, total: 0, hits: [] };
    const { generation } = head;
    const id = `${sessionId}\n${lane}`;
    const at = `${id}\n${generation}\n${root ?? ''}`;
    const cached = this.lanes.get(id);
    // A new generation may reuse keys at lower revisions, and a new root shortens paths differently.
    let texts: LaneTexts = cached && cached.generation === generation && cached.root === root
      ? cached : { generation, headSeq: 0, root, rows: new Map() };
    for (;;) {
      const shared = this.reading.get(at);
      if (!shared && texts.headSeq >= head.headSeq) break;
      const read = shared ?? { texts, done: this.read(sessionId, lane, texts, head.headSeq) };
      if (!shared) this.reading.set(at, read);
      try { await read.done; }
      finally { if (!shared && !read.texts.dropped) this.reading.delete(at); }
      texts = read.texts;
      head = this.currentHead(sessionId, lane, texts);
      // A newer query may have arrived after the shared page was read. Only its owner
      // returns the original snapshot; waiters catch up before consuming the map.
      if (!shared) break;
    }
    this.lanes.delete(id);
    this.lanes.set(id, texts);
    while (this.lanes.size > KEPT_LANES) this.lanes.delete(this.lanes.keys().next().value!);
    // Consume the map before another read can start updating it in place.
    return this.matches(texts, needle);
  }

  private matches(texts: LaneTexts, needle: string): LaneFind {
    const hits: LaneFindHit[] = [];
    let total = 0;
    for (const [key, entry] of texts.rows) {
      const count = countOccurrences(entry.text, needle);
      if (!count) continue;
      total += count;
      hits.push({ key, pos: entry.pos, turn: entry.turn, count });
    }
    hits.sort((left, right) => left.pos - right.pos || (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
    const truncated = hits.length > FIND_MAX_ROWS;
    return { generation: texts.generation, headSeq: texts.headSeq, total, hits: truncated ? hits.slice(0, FIND_MAX_ROWS) : hits, ...(truncated ? { truncated } : {}) };
  }

  private currentHead(sessionId: string, lane: SyncLane, texts: LaneTexts) {
    const head = this.tables.head(sessionId, lane);
    if (texts.dropped || !head || head.generation !== texts.generation) {
      throw new AppError('SYNC_GENERATION_CHANGED', 'The lane started over under a new generation', 409, { generation: head?.generation });
    }
    return head;
  }

  /** The latest version of each key has its own lane seq, including moves and deletions. A row
   * changed while a page yields moves ahead of the cursor and will be read again. */
  private async read(sessionId: string, lane: SyncLane, texts: LaneTexts, headSeq: number): Promise<void> {
    for (;;) {
      const slice = this.tables.findRows(sessionId, lane, texts.headSeq, this.stepRows);
      for (const entry of slice) {
        if (entry.payload === null) texts.rows.delete(entry.key);
        else {
          const row = rowOf(entry.payload, entry.seq, entry.rev);
          texts.rows.set(entry.key, { pos: row.pos, turn: row.turn, text: rowFindableText(row, texts.root) });
        }
      }
      texts.headSeq = slice.at(-1)?.seq ?? headSeq;
      if (texts.headSeq >= headSeq || slice.length < this.stepRows) return;
      await yieldLoop();
      headSeq = this.currentHead(sessionId, lane, texts).headSeq;
    }
  }
}
