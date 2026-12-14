import type { NativeActivity, NativeStatus, Session } from '../../../../../packages/contracts/src/index.js';
import { activityId, isLiveActivity } from '../../journal/activity.js';
import { servingKey, turnMetaId, type TurnEndStatus } from '../../journal/ingest.js';
import { laneKey } from '../../journal/journal.js';
import type { NativeBackendHost } from '../types.js';
import { cursorTurn, decode } from './lane-read.js';
import { ClaudeTranscriptSource } from './transcript-source.js';
import type { ClaudeHookState, ClaudeSignal } from './session-state.js';

/** The current file's serving cursor, including the tail window of a history import. */
export function servingClaudeCursor(host: NativeBackendHost, session: Session, nativeSessionId = session.nativeSessionId): string | undefined {
  const journal = host.journal;
  if (!journal || !nativeSessionId) return undefined;
  const { key, scratch } = servingKey(journal, session.id, 'main');
  const head = journal.peek(key);
  const identity = scratch ? journal.peek(laneKey(session.id, 'main'))?.identity : head?.identity;
  return identity === [...(session.previousNativeSessionIds ?? []), nativeSessionId].join(' ') ? head?.ingestCursor ?? undefined : undefined;
}

interface ClaudeTranscriptReadsDeps {
  host: NativeBackendHost;
  nativeSessionId: string;
  session(): Session;
  disposed(): boolean;
  state(): ClaudeHookState;
  dispatchSignal(signal: ClaudeSignal): void;
  compactionStarted(): void;
  changed(): void;
}

/** The runtime's view of the committed main cursor and the serving Journal ledger. */
export class ClaudeTranscriptReads {
  private cached?: { value: string; cursor: ReturnType<typeof decode> };
  private file?: string;

  constructor(private readonly deps: ClaudeTranscriptReadsDeps) {}

  get path(): string | undefined { return this.file; }
  setFile(path: string): void { this.file = path; }

  private get cursor() {
    const session = this.deps.session();
    const value = servingClaudeCursor(this.deps.host, session, this.deps.nativeSessionId);
    if (!value) return undefined;
    if (value !== this.cached?.value) this.cached = { value, cursor: decode(value) };
    const cursor = this.cached.cursor;
    return cursor?.f === (session.previousNativeSessionIds?.length ?? 0) ? cursor : undefined;
  }

  get state(): NonNullable<NativeStatus['transcript']> { return this.cursor ? 'ok' : 'unavailable'; }
  get metadata() { return this.cursor?.s.metadata; }
  get tailPosition(): { file: number; offset: number; inode?: number } | undefined {
    const cursor = this.cursor;
    return cursor && { file: cursor.f, offset: cursor.o, inode: cursor.i };
  }
  get turn() { const state = this.cursor?.s; return state && cursorTurn(state); }
  turnEnd(turnId: string): { status: TurnEndStatus; error?: string } | undefined {
    const journal = this.deps.host.journal;
    if (!journal || !this.cursor) return undefined;
    const { key } = servingKey(journal, this.deps.session().id, 'main');
    const row = journal.entity(key, turnMetaId(turnId, 'ended'));
    return row?.kind === 'meta.turn_ended' ? row.payload as { status: TurnEndStatus; error?: string } : undefined;
  }

  endStatus(turnId: string): TurnEndStatus | undefined { return this.turnEnd(turnId)?.status; }

  get journalTurn() {
    const turn = this.turn;
    return turn?.open ? { turnId: turn.k, promptId: turn.p } : undefined;
  }

  hasTurnOutput(promptId: string | undefined): boolean {
    const turn = this.turn;
    if (!promptId || !turn || (turn.k !== promptId && turn.p !== promptId)) return false;
    if (turn.output) return true;
    const journal = this.deps.host.journal;
    if (!journal) return false;
    const { key } = servingKey(journal, this.deps.session().id, 'main');
    return ['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update']
      .some(kind => !journal.turnEntitiesNewestFirst(key, turn.k, kind).next().done);
  }

  openToolUses(promptId?: string): { id: string; name: string; input: Record<string, unknown> }[] {
    const cursor = this.cursor;
    const turn = cursor && cursorTurn(cursor.s);
    if (!cursor || !turn?.open || (promptId !== undefined && turn.p !== promptId && turn.k !== promptId)) return [];
    return (cursor.s.m.c ?? []).flatMap(([id, call]) =>
      call.matchInput && (call.matchTurn ?? call.nativeTurnId ?? call.runId) === (turn.p ?? turn.k)
        ? [{ id, name: call.name, input: call.matchInput }] : []);
  }

  hasToolCall(id: string): boolean { return this.openToolUses().some(call => call.id === id); }

  activities(): NativeActivity[] {
    const ledger = this.deps.host.transcript?.activities(this.deps.session().id);
    return ledger?.list?.() ?? ledger?.live() ?? [];
  }

  async publishActivity(activity: NativeActivity, options?: { restored?: boolean }): Promise<void> {
    await this.deps.host.transcript?.withSource(this.deps.session().id, (source, w) => {
      if (!(source instanceof ClaudeTranscriptSource) || source.session().nativeSessionId !== this.deps.nativeSessionId) return;
      source.publishActivity(w, activity, options);
      this.deps.changed();
    });
  }

  async compactionHooked(trigger: 'manual' | 'auto', deliveryId: string, promptId: string | undefined): Promise<void> {
    const at = new Date().toISOString();
    if (this.deps.disposed() || this.deps.state().process === 'exited') return;
    if (trigger === 'manual') this.deps.compactionStarted();
    const host = this.deps.host.transcript;
    const id = this.deps.session().id;
    const outcome = await host?.withSource(id, (source, w) => {
      if (source instanceof ClaudeTranscriptSource && source.session().nativeSessionId === this.deps.nativeSessionId) {
        return source.compactionHooked(w, activityId('claude', `compaction:${deliveryId}`), trigger, at, promptId);
      }
    });
    if (outcome !== 'ended') this.deps.dispatchSignal({ type: 'compact_start' });
    this.deps.changed();
  }

  settleCompactions(status: 'failed' | 'stopped'): void {
    const ids = this.activities().filter(activity => activity.kind === 'compaction' && isLiveActivity(activity)).map(activity => activity.id);
    if (!ids.length) return;
    void this.deps.host.transcript?.withSource(this.deps.session().id, async (source, writer) => {
      if (source instanceof ClaudeTranscriptSource && source.session().nativeSessionId === this.deps.nativeSessionId) {
        await source.settleCompactions(writer, ids, status, new Date().toISOString());
        this.deps.changed();
      }
    });
  }

  async refreshTranscript(_follow?: boolean): Promise<void> {
    if (this.deps.disposed()) return;
    const host = this.deps.host.transcript;
    const id = this.deps.session().id;
    if (host?.pullMainTail) await host.pullMainTail(id);
    else await host?.withSource(id, (source, writer) => source.pullMainTail?.(writer));
    if (!this.deps.disposed()) this.deps.changed();
  }
}
