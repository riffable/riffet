import type { Run } from '../../../../packages/contracts/src/index.js';
import type { Store } from '../store.js';
import { agree, lifecycleOf } from '../store/run-lifecycle.js';
import type { TranscriptIngest } from './ingest.js';

/**
 * T1 (docs/TURN-LIFECYCLE.md): every message sent through Riffet goes into its session's journal where
 * its write fence was committed, and the run keeps that place (`NativeRunDetails.inputEntry`).
 *
 * Every send path commits its fence as the run's move to `dispatching`, and the store reports a run
 * change synchronously after the commit, so this runs before the CLI is written to. A failed record
 * only loses the place: the timeline then files the message the way it files runs from before.
 */
export function journalSentInputs(store: Store, ingest: TranscriptIngest): () => void {
  const offRebuilt = ingest.onRebuilt(sessionId => rejournal(store, ingest, sessionId));
  const offRuns = store.onRunChanged(run => {
    const native = run.native;
    const life = native && lifecycleOf(run);
    if (!native || agree('sync/sent-input.journalSentInputs', native.delivery !== 'dispatching',
      life ? !(life.ingress.kind === 'fenced' && life.ingress.phase === 'writing') : native.delivery !== 'dispatching') || native.inputEntry) return;
    let entry: NonNullable<NonNullable<Run['native']>['inputEntry']>;
    try {
      // The record itself is written now, before the CLI is: the place is taken here.
      const writer = ingest.writer(run.sessionId);
      entry = (writer.scratch ?? writer).inputSent(run.id, run.commandId, fencedAt(run));
    } catch (error) {
      console.warn(`[riffet] recording the sent input of ${run.sessionId}/${run.id} failed`, error);
      return;
    }
    // The run is told its place once the store has told every listener of the fence: a write from inside
    // a listener would reach the listeners after this one ahead of the change they are still to be told.
    queueMicrotask(() => {
      try {
        const current = store.getRun(run.id).native;
        if (current && !current.inputEntry) store.annotateNativeRun(run.id, { inputEntry: entry });
      } catch { /* the run is gone */ }
    });
  });
  return () => { offRebuilt(); offRuns(); };
}

const awaitingEcho = (run: Run): boolean => {
  const native = run.native;
  const legacy = Boolean(
    native
    && !native.queueReleasedAt
    && (run.state === 'queued' || run.state === 'running')
    && (native.delivery === 'dispatching' || native.delivery === 'input_sent'),
  );
  const life = lifecycleOf(run);
  return agree('sync/sent-input.awaitingEcho', legacy, life ? life.ingress.kind === 'fenced' : legacy);
};

/**
 * T10: the session's log started over (`identity-changed`) and has been read up to the present again. A message
 * still in flight lost its place with the old log, so it is recorded again: after the history the reread wrote,
 * which is where a message the CLI has not echoed yet belongs. Historical uncertain/released and already-observed
 * runs keep the older placement (or a source-reconstructed position) so they never jump below newer turns.
 */
function rejournal(store: Store, ingest: TranscriptIngest, sessionId: string): void {
  let writer: ReturnType<TranscriptIngest['writer']>;
  try { writer = ingest.writer(sessionId); } catch { return; }
  for (const run of store.listRuns(sessionId)) {
    const native = run.native;
    if (!native?.inputEntry || native.inputEntry.generation === writer.generation) continue;
    try {
      // A source can reconstruct the original byte-fence position while importing. If it cannot,
      // only an input still in flight awaiting echo belongs after the newly imported history.
      const entry = writer.inputPosition(run.id)
        ?? (awaitingEcho(run) ? writer.inputSent(run.id, run.commandId, fencedAt(run)) : undefined);
      if (entry) store.annotateNativeRun(run.id, { inputEntry: entry });
    } catch (error) {
      console.warn(`[riffet] recording the sent input of ${sessionId}/${run.id} again failed`, error);
    }
  }
}

const fencedAt = (run: Run): string => {
  const at = run.native?.timings?.dispatchAt;
  return new Date(typeof at === 'number' && Number.isFinite(at) ? at : Date.now()).toISOString();
};
