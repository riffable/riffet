import { afterEach, describe, expect, it } from 'vitest';
import { laneKey } from '../journal/journal.js';
import { inputMetaId } from '../journal/ingest.js';
import { Store } from '../store.js';
import { TranscriptIngest } from './ingest.js';
import { journalSentInputs } from './sent-input.js';

const config = { model: 'sim', mode: 'agent' };

describe('sent inputs in the journal (docs/TURN-LIFECYCLE.md T1)', () => {
  const stores: Store[] = [];
  afterEach(() => { for (const store of stores.splice(0)) store.close(); });

  it('records a message once, when its write fence is committed and before anything the CLI echoes', async () => {
    const store = new Store(':memory:');
    stores.push(store);
    const ingest = new TranscriptIngest({ journal: store.journal, source: () => undefined });
    const stop = journalSentInputs(store, ingest);
    const project = store.createProject('/tmp/sent-input', 'Sent input');
    const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'cursor', model: config.model, mode: config.mode, nativeSessionId: 'chat-1' });
    const run = store.acceptNativeRun(session.id, 'command-1', { text: 'hello', attachmentIds: [], context: [] }, config, 0);
    const key = laneKey(session.id, 'main');

    store.transitionNativeRun(run.id, ['queued'], { delivery: 'preparing' });
    expect(store.journal.locate(key, inputMetaId(run.id))).toBeUndefined();

    // The fence: the CLI is written to only after this returns.
    store.transitionNativeRun(run.id, ['preparing'], { delivery: 'dispatching', timings: { dispatchAt: Date.parse('2026-11-27T09:34:48.135Z') } });
    await Promise.resolve();
    const recorded = store.getRun(run.id).native!.inputEntry!;
    const row = store.journal.locate(key, inputMetaId(run.id))!;
    expect(recorded).toEqual({ generation: store.journal.head(key).generation, seq: row.identity });
    expect(row.kind).toBe('meta.input');
    const echo = store.journal.append(key, [{ kind: 'user_message_chunk', nativeId: 'echo-1', at: '2026-11-27T09:35:00.000Z', payload: { type: 'user_message_chunk', data: {} } }]);
    expect(echo.rows[0]!.seq).toBeGreaterThan(recorded.seq);

    // Later moves of the same run neither write it again nor move it.
    store.transitionNativeRun(run.id, ['dispatching'], { delivery: 'input_sent' });
    store.transitionNativeRun(run.id, ['input_sent'], { delivery: 'observed' });
    expect(store.getRun(run.id).native!.inputEntry).toEqual(recorded);
    expect(store.journal.head(key).lastSeq).toBe(echo.rows[0]!.seq);
    stop();
    ingest.close();
  });

  it('re-records only in-flight runs awaiting echo after a journal rebuild, leaving released uncertain and observed runs in place', async () => {
    const store = new Store(':memory:');
    stores.push(store);
    let generationChanged = false;
    const ingest = new TranscriptIngest({
      journal: store.journal,
      source: () => ({
        identity: () => 'chat-1',
        async pull(writer, _signal) {
          if (!generationChanged) return { caughtUp: true };
          generationChanged = false;
          writer.rebuild('identity-changed');
          writer.commit({
            events: [{
              sequence: 1,
              sessionId: session.id,
              runId: 'turn:1',
              type: 'user_message_chunk',
              nativeId: 'echo-current',
              nativeTurnId: 'turn-current',
              createdAt: '2026-12-10T03:25:00.000Z',
              data: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'current task' } },
            }],
            cursor: '1',
          });
          return { caughtUp: true };
        },
        async drain(writer) {
          await this.pull(writer, new AbortController().signal);
        },
        close() {},
      }),
    });
    const stop = journalSentInputs(store, ingest);
    const project = store.createProject('/tmp/sent-input-rebuild', 'Sent input rebuild');
    const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'cursor', model: config.model, mode: config.mode, nativeSessionId: 'chat-1' });
    const key = laneKey(session.id, 'main');

    const oldUncertain = store.acceptNativeRun(session.id, 'cmd-old-uncertain', { text: 'push to main', attachmentIds: [], context: [] }, config, 0);
    store.transitionNativeRun(oldUncertain.id, ['queued'], { delivery: 'preparing' });
    store.transitionNativeRun(oldUncertain.id, ['preparing'], { delivery: 'dispatching', timings: { dispatchAt: Date.parse('2026-12-04T03:28:48.000Z') } });
    await Promise.resolve();
    store.transitionNativeRun(oldUncertain.id, ['dispatching'], { delivery: 'uncertain', stage: 'confirmation', queueReleasedAt: '2026-12-04T04:04:28.000Z' }, { state: 'interrupted' });

    const observed = store.acceptNativeRun(session.id, 'cmd-observed', { text: 'current task', attachmentIds: [], context: [] }, config, 0);
    store.transitionNativeRun(observed.id, ['queued'], { delivery: 'preparing' });
    store.transitionNativeRun(observed.id, ['preparing'], { delivery: 'dispatching', timings: { dispatchAt: Date.parse('2026-12-10T03:25:08.000Z') } });
    await Promise.resolve();
    store.transitionNativeRun(observed.id, ['dispatching'], { delivery: 'observed', stage: 'executing', nativeMessageId: 'echo-current' }, { state: 'running' });

    const inFlight = store.acceptNativeRun(session.id, 'cmd-in-flight', { text: 'awaiting echo', attachmentIds: [], context: [] }, config, 0);
    store.transitionNativeRun(inFlight.id, ['queued'], { delivery: 'preparing' });
    store.transitionNativeRun(inFlight.id, ['preparing'], { delivery: 'dispatching', timings: { dispatchAt: Date.parse('2026-12-10T03:25:35.000Z') } });
    await Promise.resolve();
    store.transitionNativeRun(inFlight.id, ['dispatching'], { delivery: 'input_sent', stage: 'confirmation' }, { state: 'queued' });

    const oldGeneration = store.journal.head(key).generation;
    const oldUncertainEntry = store.getRun(oldUncertain.id).native!.inputEntry!;
    const observedEntry = store.getRun(observed.id).native!.inputEntry!;
    expect(oldUncertainEntry.generation).toBe(oldGeneration);

    generationChanged = true;
    const unfollow = ingest.follow(session.id);
    await ingest.read(session.id);
    unfollow();

    const newGeneration = store.journal.head(key).generation;
    expect(newGeneration).not.toBe(oldGeneration);
    expect(store.getRun(oldUncertain.id).native!.inputEntry).toEqual(oldUncertainEntry);
    expect(store.getRun(observed.id).native!.inputEntry).toEqual(observedEntry);
    expect(store.getRun(inFlight.id).native!.inputEntry?.generation).toBe(newGeneration);
    expect(store.journal.locate(key, inputMetaId(oldUncertain.id))).toBeUndefined();
    expect(store.journal.locate(key, inputMetaId(observed.id))).toBeUndefined();
    expect(store.journal.locate(key, inputMetaId(inFlight.id))).toBeDefined();
    stop();
    ingest.close();
  });
});
