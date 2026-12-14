import { createHash, type Hash } from 'node:crypto';
import { GROK_SESSION_BUDGET } from '@contracts';
import type { NativeWorkbenchEvent, ShareTurn } from '@contracts';
import { AppError } from '@riffet/plugin-api/kit';
import type {
  AgentHistory, AgentHistoryOptions, AgentLaneWriter, AgentTranscriptSource, AgentTurnStatus,
} from '@riffet/plugin-api/experimental/agent';
import { GrokSessionReader } from './store/session-store.js';
import { SessionMapper, type MapEnv, type MapState, type TurnEnd, type TurnState } from './store/session-map.js';
import type { GrokTranscriptSourceInput } from './turns.js';

/*
 * Grok Build's transcript as the session journal reads it (docs/GROK.md §3.3). `session.sqlite` is read only.
 *
 * - A row is `<position>:<part>`, its message's place in the root's message list and its place among that message's
 *   events; a turn's first prompt is `userRowNativeId(requestId)`. A turn is the prompt's request id.
 * - A turn ends from outside the store (the hook outcome in `input.outcomes`, or `settleTurnEnd`), or when a later
 *   prompt arrives while it has none. A store that looks idle ends nothing.
 * - The cursor is the reader's whole state: the root read, how many messages of it with the digest of that prefix (a
 *   rewound history no longer matches), the mapper's state and the step in flight. A replay from it writes nothing new.
 * - The step in flight (root field 4) is written as drafts under the ids its message will have.
 * - Subagents are not followed (P1): the Task call and result render in the parent.
 */

const CURSOR_VERSION = 1;
const SLICE_MESSAGES = 256;

interface Cursor {
  v: number;
  root: string;
  n: number;
  digest: string;
  map: MapState;
  draft?: { position: number; count: number };
}

function parseCursor(text: string | null): Cursor | undefined {
  if (!text) return undefined;
  try {
    const value = JSON.parse(text) as Cursor;
    return value?.v === CURSOR_VERSION && typeof value.root === 'string' && Number.isSafeInteger(value.n) && typeof value.digest === 'string' && value.map ? value : undefined;
  } catch { return undefined; }
}

const iso = (ms: number | undefined): string | undefined => (ms === undefined || !Number.isFinite(ms) ? undefined : new Date(ms).toISOString());

function envFor(reader: GrokSessionReader, sessionId: string, input: GrokTranscriptSourceInput, sink: Pick<MapEnv, 'onEvent' | 'onEnd' | 'onReopen'>): MapEnv {
  const nativeId = input.nativeSessionId() ?? '';
  const ends = reader.turnEnds();
  const created = iso(reader.manifest()?.createdAtMs);
  return {
    sessionId,
    outcome: turnId => input.outcomes.outcome(nativeId, turnId),
    promptAt: (index, previous) => (previous && ends.get(previous.id)) ?? (index === 0 ? created : undefined) ?? new Date().toISOString(),
    endedAt: turnId => ends.get(turnId),
    ...sink,
  };
}

export class GrokTranscriptSource implements AgentTranscriptSource {
  constructor(private readonly input: GrokTranscriptSourceInput) {}

  identity(): string | undefined {
    const id = this.input.nativeSessionId();
    return id ? `grok:${id}` : undefined;
  }

  async pull(w: AgentLaneWriter, signal: AbortSignal): Promise<{ caughtUp: boolean }> {
    return { caughtUp: await this.read(w, signal) };
  }

  async drain(w: AgentLaneWriter): Promise<void> {
    await this.read(w, new AbortController().signal);
  }

  async settleTurnEnd(w: AgentLaneWriter, end: { turnId: string; status: AgentTurnStatus; at: string; error?: string }): Promise<boolean> {
    let settled = false;
    await this.read(w, new AbortController().signal, { ...end, ...(end.error ? { error: end.error } : {}) }, () => { settled = true; });
    return settled;
  }

  /** Polls the size and change time of `session.sqlite` and its WAL: the main file does not move while a turn runs. */
  watch(_w: AgentLaneWriter, wake: () => void): () => void {
    let last: string | undefined;
    const timer = setInterval(() => {
      const dir = this.input.sessionDir();
      if (!dir) return;
      let signature: string;
      try { signature = new GrokSessionReader(dir).signature(); } catch { return; }
      if (last !== undefined && signature !== last) wake();
      last = signature;
    }, GROK_SESSION_BUDGET.watchPollMs);
    timer.unref();
    return () => clearInterval(timer);
  }

  /** Reads what is on disk into `w`; true when everything there is in the log. */
  private async read(w: AgentLaneWriter, signal: AbortSignal, forced?: TurnEnd & { turnId: string }, onForced?: () => void): Promise<boolean> {
    const nativeId = this.input.nativeSessionId();
    const dir = this.input.sessionDir();
    if (!nativeId || !dir) return true;
    const reader = new GrokSessionReader(dir);
    const snapshot = reader.snapshot();
    // The root may be committed before its blob is visible; the next change brings it.
    if (!snapshot) return true;
    const ids = snapshot.messageIds;

    let saved = parseCursor(w.cursor);
    const hash = createHash('sha1');
    if (saved) {
      for (let i = 0; i < Math.min(saved.n, ids.length); i += 1) hash.update(ids[i]!).update(',');
      if (ids.length < saved.n || hash.copy().digest('hex') !== saved.digest) {
        // The history no longer starts with what was read (a rewind): start over under a new generation.
        w.rebuild('identity-changed');
        saved = undefined;
      }
    }
    const fresh = !saved;
    const base: Hash = fresh ? createHash('sha1') : hash;
    let n = saved?.n ?? 0;

    let events: NativeWorkbenchEvent[] = [];
    let drafts: Array<{ finalId: string; event: NativeWorkbenchEvent }> = [];
    let retire: string[] = [];
    let position = 0;
    const produced = new Map<number, number>();
    const flush = (cursor: string | null) => {
      if (!events.length && !drafts.length && !retire.length && cursor === w.cursor) return;
      const batch = { events, drafts, retire, cursor };
      events = []; drafts = []; retire = [];
      w.commit(batch);
    };
    const sm: SessionMapper = new SessionMapper(saved?.map, envFor(reader, nativeId, this.input, {
      onEvent: event => { events.push(event); produced.set(position, (produced.get(position) ?? 0) + 1); },
      onEnd: (turn, end) => { flush(w.cursor); w.turnEnded(turn.id, end.status, end.at, end.error); },
      onReopen: (turn: TurnState) => { flush(w.cursor); w.turnReopened(turn.id, new Date().toISOString()); },
    }));
    let draft = saved?.draft;
    const encode = (count: number, hashed: Hash, step = draft): string => JSON.stringify({
      v: CURSOR_VERSION, root: snapshot.rootId, n: count, digest: hashed.copy().digest('hex'), map: sm.snapshot(), ...(step ? { draft: step } : {}),
    } satisfies Cursor);

    let complete = true;
    const run = async () => {
      let sinceYield = 0;
      while (n < ids.length) {
        if (signal.aborted) { complete = false; return; }
        const result = reader.readMessage(ids[n]!);
        if (result.status === 'missing') break;
        position = n;
        if (result.status === 'ok') sm.feed(n, result.message);
        base.update(ids[n]!).update(',');
        n += 1;
        if (++sinceYield >= SLICE_MESSAGES) {
          sinceYield = 0;
          flush(encode(n, base));
          await new Promise<void>(resolve => setImmediate(resolve));
        }
      }
      // A message whose blob is not readable yet stops the read without asking for an immediate re-pull: a corrupt
      // store would otherwise spin, and the WAL change that brings the blob wakes `watch`.
      // The drafts of the step that is stored now are its real rows; what the draft had beyond them goes.
      if (draft && draft.position < n) {
        for (let part = produced.get(draft.position) ?? draft.count; part < draft.count; part += 1) retire.push(`${draft.position}:${part}`);
        draft = undefined;
      }
      if (forced && sm.finish(forced)) {
        onForced?.();
        if (forced.status === 'completed' && draft) {
          for (let part = 0; part < draft.count; part += 1) retire.push(`${draft.position}:${part}`);
          draft = undefined;
        }
      }
      sm.settleTail();
      if (n === ids.length && snapshot.pending) {
        const rows = sm.draft(n, snapshot.pending);
        if (rows.length) {
          drafts = rows.map(event => ({ finalId: event.nativeId, event }));
          if (draft && draft.position === n) for (let part = rows.length; part < draft.count; part += 1) retire.push(`${n}:${part}`);
          draft = { position: n, count: rows.length };
        }
      } else if (n === ids.length && draft) {
        const open = sm.state.turn && !sm.state.turn.ended;
        // The step finished without a message of its own and the turn went on or ended: nothing is in flight.
        if (!open || sm.state.turn?.owes !== true) {
          for (let part = 0; part < draft.count; part += 1) retire.push(`${draft.position}:${part}`);
          draft = undefined;
        }
      }
    };
    await run();
    // Reading in slices commits as it goes; the closing writes (rows, drafts, cursor) are atomic.
    if (w.transaction) w.transaction(() => flush(encode(n, base)));
    else flush(encode(n, base));
    return complete;
  }
}

/* ---------------------------------------------------------------- stored history */

function chooseTurns(turns: ShareTurn[], selection: AgentHistoryOptions['selection']): string[] {
  if (!selection || selection.mode === 'all') return turns.map(turn => turn.id);
  if (selection.mode === 'recent') {
    if (!Number.isSafeInteger(selection.count) || selection.count < 1) {
      throw new AppError('SHARE_SELECTION_INVALID', 'The number of shared turns is invalid', 400, undefined, { reason: 'count' });
    }
    return turns.slice(-selection.count).map(turn => turn.id);
  }
  const wanted = new Set(selection.turnIds), known = new Set(turns.map(turn => turn.id));
  if (!wanted.size || [...wanted].some(id => !known.has(id))) {
    throw new AppError('SHARE_SELECTION_INVALID', 'The selected messages changed; select them again', 409, undefined, { reason: 'changed' });
  }
  return turns.filter(turn => wanted.has(turn.id)).map(turn => turn.id);
}

/** The whole stored conversation, for shares and search. Reads the store only; no process is started. */
export async function readGrokHistory(input: GrokTranscriptSourceInput, options?: AgentHistoryOptions): Promise<AgentHistory> {
  const nativeId = input.nativeSessionId();
  const dir = input.sessionDir();
  const reader = dir ? new GrokSessionReader(dir) : undefined;
  const snapshot = nativeId ? reader?.snapshot() : undefined;
  if (!nativeId || !reader || !snapshot) return { events: [], subagents: [], warnings: ['Grok Build history is unavailable.'] };
  const collected: NativeWorkbenchEvent[] = [];
  const sm = new SessionMapper(undefined, envFor(reader, '', input, { onEvent: event => { collected.push(event); }, onEnd: () => {}, onReopen: () => {} }));
  for (let i = 0; i < snapshot.messageIds.length; i += 1) {
    options?.signal?.throwIfAborted();
    const result = reader.readMessage(snapshot.messageIds[i]!);
    if (result.status === 'ok') sm.feed(i, result.message);
  }
  const turns: ShareTurn[] = collected.filter(event => event.type === 'user_message_chunk' && event.nativeTurnId).map(event => ({
    id: event.nativeTurnId!, createdAt: event.createdAt,
    text: String((event.data.content as { text?: unknown } | undefined)?.text ?? ''),
  }));
  const selectedTurnIds = chooseTurns(turns, options?.selection);
  if (options?.catalogOnly) return { events: [], subagents: [], turns, selectedTurnIds };
  const selected = options?.selection && options.selection.mode !== 'all' ? new Set(selectedTurnIds) : undefined;
  const model = reader.model();
  const turnModels = model ? Object.fromEntries(turns.filter(turn => !selected || selected.has(turn.id)).map(turn => [turn.id, { model, source: 'history' as const }])) : undefined;
  return {
    events: collected.filter(event => !selected || (event.nativeTurnId !== undefined && selected.has(event.nativeTurnId)))
      .map(({ sequence: _sequence, sessionId: _session, raw: _raw, ...event }) => event),
    ...(turnModels && Object.keys(turnModels).length ? { turnModels } : {}),
    subagents: [],
    turns,
    selectedTurnIds,
  };
}
