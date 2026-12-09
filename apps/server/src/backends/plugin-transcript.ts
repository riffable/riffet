import type { AgentEvent, AgentTranscript, AgentTranscriptBatch, AgentTranscriptSource } from '@riffet/plugin-api/experimental/agent';
import type { NativeWorkbenchEvent } from '../../../../packages/contracts/src/index.js';
import type { LaneWriter, TranscriptSource } from '../journal/ingest.js';

/** Batches one `pull` reads before it hands control back; a long first import continues on the next pull. */
const MAX_BATCHES = 64;

/** What the journal stores: it numbers the event and stamps the session, so the plugin supplies neither. */
export const stamped = (sessionId: string, event: AgentEvent, sequence = 0): NativeWorkbenchEvent => ({ ...event, sequence, sessionId });

/** The conversation as the journal reads it: the plugin's batches written through the lane writer. */
export class PluginTranscriptSource implements TranscriptSource {
  constructor(private readonly options: {
    transcript: AgentTranscript; sessionId: string; nativeSessionId(): string | undefined; transaction<T>(fn: () => T): T;
    /** False once the plugin was turned off: a source still held by the journal's follow must not call it again. */
    active(): boolean;
  }) {}

  identity(): string | undefined { return this.options.nativeSessionId(); }

  pull(w: LaneWriter, signal: AbortSignal): Promise<{ caughtUp: boolean }> { return this.read(w, signal); }

  /** What is stored goes into the log that serves, after any read in flight. */
  async drain(w: LaneWriter): Promise<void> {
    for (let attempt = 0; attempt < 4; attempt += 1) if ((await this.read(w.scratch ?? w, new AbortController().signal)).caughtUp) return;
  }

  private async read(w: LaneWriter, signal: AbortSignal): Promise<{ caughtUp: boolean }> {
    const nativeSessionId = this.identity();
    if (!nativeSessionId || !this.options.active()) return { caughtUp: true };
    for (let step = 0; step < MAX_BATCHES; step += 1) {
      const batch = await this.options.transcript.read({ nativeSessionId, cursor: w.cursor }, signal);
      // A conversation switched meanwhile belongs to the next read, which starts the lane over.
      if (signal.aborted || this.identity() !== nativeSessionId) return { caughtUp: false };
      writeBatch(w, this.options.sessionId, batch, this.options.transaction);
      if (batch.caughtUp) return { caughtUp: true };
    }
    return { caughtUp: false };
  }
}

/**
 * A source the plugin wrote against the lane writer, handed to the journal as it is, except that once the
 * plugin is turned off nothing in it is called again: the journal may still hold the source in a follow.
 */
export class PluginLaneSource implements TranscriptSource {
  readonly watch: TranscriptSource['watch'];
  readonly settleTurnEnd: TranscriptSource['settleTurnEnd'];
  private lastIdentity: string | undefined;

  constructor(readonly inner: AgentTranscriptSource, private readonly active: () => boolean) {
    if (inner.watch) this.watch = (w, wake) => this.active() ? inner.watch!(w, wake) : () => undefined;
    if (inner.settleTurnEnd) this.settleTurnEnd = (w, end) => this.active() ? inner.settleTurnEnd!(w, end) : Promise.resolve(false);
  }

  identity(): string | undefined { return this.active() ? (this.lastIdentity = this.inner.identity()) : this.lastIdentity; }
  async pull(w: LaneWriter, signal: AbortSignal): Promise<{ caughtUp: boolean }> { return this.active() ? this.inner.pull(w, signal) : { caughtUp: true }; }
  async drain(w: LaneWriter): Promise<void> { if (this.active()) await this.inner.drain(w); }
}

/** Rows, cursor and turn edges in one transaction: a restart never holds one without the others. */
export function writeBatch(w: LaneWriter, sessionId: string, batch: AgentTranscriptBatch, transaction: <T>(fn: () => T) => T): void {
  const drafts = batch.drafts?.map(({ finalId, event }) => ({ finalId, event: stamped(sessionId, event) }));
  transaction(() => {
    if (batch.events.length || drafts?.length || batch.retire?.length || batch.cursor !== w.cursor) {
      w.commit({ events: batch.events.map(event => stamped(sessionId, event)), ...(drafts?.length ? { drafts } : {}), ...(batch.retire?.length ? { retire: batch.retire } : {}), cursor: batch.cursor });
    }
    for (const turn of batch.turns ?? []) {
      if (turn.edge === 'started') w.turnStarted(turn.turnId, turn.at, turn.runId);
      else if (turn.edge === 'continued') w.turnContinued(turn.turnId, turn.from, turn.at);
      else w.turnEnded(turn.turnId, turn.status, turn.at, turn.error);
    }
  });
}
