import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'vitest';
import { checkSession } from './testing/ingest-checks.js';
import { closeGrokStores } from './store/session-store.js';
import { FakeOutcomes, inputFor, SyntheticSession } from './testing/build-session.js';
import { FakeLaneWriter, FakeLanes, pullLane } from './testing/fake-lane-writer.js';
import { GrokTranscriptSource, readGrokHistory } from './transcript.js';
import { userRowNativeId } from './turns.js';

const fixture = (name: string): any[] => JSON.parse(readFileSync(new URL(`./fixtures/store/${name}.json`, import.meta.url), 'utf8'));
const signal = new AbortController().signal;

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'grok-transcript-')); });
afterEach(() => { closeGrokStores(); rmSync(root, { recursive: true, force: true }); });

const requestIds = (messages: any[]) => messages.flatMap(m => (m.providerOptions?.cursor?.requestId ? [m.providerOptions.cursor.requestId as string] : []));
const kinds = (writer: FakeLaneWriter) => writer.rows.filter(row => !row.kind.startsWith('meta.') && row.kind !== 'draft' && row.kind !== 'tombstone');

function setup(messages: unknown[], pending?: unknown) {
  const session = new SyntheticSession(root);
  session.append(messages, pending);
  const outcomes = new FakeOutcomes(session.id);
  const source = new GrokTranscriptSource(inputFor(session, outcomes));
  const lanes = new FakeLanes();
  const writer = FakeLaneWriter.open(lanes);
  return { session, outcomes, source, lanes, writer };
}

describe('GrokTranscriptSource', () => {
  it('maps a multi-turn session with tool calls, diffs and a failed Read', async () => {
    const messages = fixture('multi-turn');
    const [first, second] = requestIds(messages);
    const { source, writer, lanes, outcomes } = setup(messages);
    outcomes.set(first!, 'completed');
    outcomes.set(second!, 'completed');
    assert.equal(source.identity(), 'grok:00000000-0000-4000-8000-000000000001');
    assert.deepEqual(await pullLane(source, writer, signal), { caughtUp: true });
    checkSession(lanes);
    assert.equal(writer.entity(userRowNativeId(first!))?.kind, 'user_message_chunk');
    assert.equal(writer.entity(userRowNativeId(first!))?.turnId, first);
    assert.equal(writer.turnEndStatus(first!), 'completed');
    // Read of a missing file fails; Write's diff comes from outputDigest; Shell reports its exit code and stdout.
    const calls = kinds(writer).map(row => (row.payload as any).data);
    const update = (id: string) => calls.find(data => data.sessionUpdate === 'tool_call_update' && data.toolCallId === id);
    assert.equal(update('call_dijzZ79424ALVPiRGmuVYtCq').status, 'failed');
    const write = update('call_CaAykMNupzXSwvtLiBFEHUV3');
    assert.equal(write.content[0].type, 'diff');
    assert.equal(write.content[0].newText, "print('hi')\n");
    const shell = update('call_RIallpAq83Z6lNd0XHyS18v3');
    assert.equal(shell.jobResult.exitCode, undefined);
    assert.equal(shell.jobResult.status, 'succeeded');
    assert.match(shell.content[0].content.text, /hi/);
    const edit = update('call_weeLois6biSGoZgLAt0T5WFp');
    assert.equal(edit.content[0].oldText, "print('hi')\n");
    assert.equal(edit.content[0].newText, "print('hello')\n");
  });

  it('reads a failed Shell exit code and a Task agent id from outputDigest', async () => {
    const messages = fixture('task-shell');
    const { source, writer, outcomes } = setup(messages);
    outcomes.set(requestIds(messages)[0]!, 'completed');
    await pullLane(source, writer, signal);
    const data = kinds(writer).map(row => (row.payload as any).data);
    const shell = data.find(d => d.sessionUpdate === 'tool_call_update' && d.toolCallId === 'call_O9hKP3BNpsokmnp0xZKCg7Bq');
    assert.equal(shell.jobResult.exitCode, 3);
    assert.equal(shell.jobResult.status, 'failed');
    assert.match(shell.content[0].content.text, /oops[\s\S]*\[exit 3\]/);
    const task = data.find(d => d.sessionUpdate === 'tool_call_update' && d.toolCallId === 'call_5VHGpCD7m0VGs0LVEq8wz1p1');
    assert.equal(task.subagentResult.agentId, '4246c3f4-fd75-4a09-a6ac-9271c4cfa6cb');
  });

  it('ends an interrupted turn only through its outcome or a later prompt, never because the store is idle', async () => {
    const messages = fixture('interrupted');
    const [turn] = requestIds(messages);
    const { source, writer, outcomes } = setup(messages);
    await pullLane(source, writer, signal);
    const aborted = kinds(writer).map(row => (row.payload as any).data).find(d => d.sessionUpdate === 'tool_call_update');
    assert.equal(aborted.status, 'failed');
    assert.equal(writer.turnEndStatus(turn!), undefined);
    await pullLane(source, writer, signal);
    assert.equal(writer.turnEndStatus(turn!), undefined);
    outcomes.set(turn!, 'cancelled');
    await pullLane(source, writer, signal);
    assert.equal(writer.turnEndStatus(turn!), 'cancelled');
    checkSession(writer.lanes);

    // Without an outcome, the next prompt ends the stopped turn as interrupted.
    closeGrokStores();
    const other = setup(messages);
    await pullLane(other.source, other.writer, signal);
    const next = structuredClone(fixture('multi-turn')[0]);
    other.session.append([next]);
    await pullLane(other.source, other.writer, signal);
    assert.equal(other.writer.turnEndStatus(turn!), 'interrupted');
  });

  it('settles a turn end from outside the transcript', async () => {
    const messages = fixture('multi-turn').slice(0, 9);
    const [turn] = requestIds(messages);
    const { source, writer } = setup(messages);
    assert.equal(await source.settleTurnEnd(writer, { turnId: 'unknown', status: 'completed', at: '2026-12-08T09:31:00.000Z' }), false);
    assert.equal(await source.settleTurnEnd(writer, { turnId: turn!, status: 'failed', at: '2026-12-08T09:31:00.000Z', error: 'boom' }), true);
    assert.deepEqual(writer.turnEnd(turn!), { status: 'failed', at: '2026-12-08T09:31:00.000Z', error: 'boom' });
  });

  it('writes nothing on a re-pull, and only the new rows for a new root', async () => {
    const messages = fixture('multi-turn');
    const [first, second] = requestIds(messages);
    const head = messages.slice(0, messages.findIndex(m => m.providerOptions?.cursor?.requestId === second));
    const { source, writer, session, outcomes, lanes } = setup(head);
    outcomes.set(first!, 'completed');
    await pullLane(source, writer, signal);
    const rows = writer.rows.length;
    const cursor = writer.cursor;
    // A restarted service: a new source and writer over the same lanes.
    const again = new GrokTranscriptSource(inputFor(session, outcomes));
    const restarted = FakeLaneWriter.open(lanes);
    await pullLane(again, restarted, signal);
    assert.equal(restarted.rows.length, rows);
    assert.equal(restarted.cursor, cursor);
    session.append(messages.slice(head.length));
    outcomes.set(second!, 'completed');
    await pullLane(again, restarted, signal);
    const added = restarted.rows.slice(rows);
    assert.ok(added.length > 0);
    assert.ok(added.every(row => row.rev === 1), 'earlier rows are not rewritten');
    assert.equal(restarted.turnEndStatus(second!), 'completed');
    checkSession(lanes);
  });

  it('writes the step in flight as drafts that its message replaces', async () => {
    const { prompt, pending } = JSON.parse(readFileSync(new URL('./fixtures/store/pending.json', import.meta.url), 'utf8'));
    const { source, writer, session, outcomes } = setup([prompt], pending);
    await pullLane(source, writer, signal);
    assert.ok(writer.rows.some(row => row.kind === 'draft'));
    session.append([pending, fixture('interrupted')[2]]);
    outcomes.set(requestIds([prompt])[0]!, 'cancelled');
    await pullLane(source, writer, signal);
    assert.equal(writer.entity('1:0')?.kind, 'tool_call');
  });

  it('starts the lane over when the stored history is rewritten', async () => {
    const messages = fixture('multi-turn');
    const { source, writer, session } = setup(messages);
    await pullLane(source, writer, signal);
    const generation = writer.generation;
    session.rewrite(fixture('task-shell'));
    await pullLane(source, writer, signal);
    assert.notEqual(writer.generation, generation);
    assert.ok(writer.entity(userRowNativeId(requestIds(fixture('task-shell'))[0]!)));
  });

  it('has nothing to read without a session or a store', async () => {
    const outcomes = new FakeOutcomes('x');
    const none = new GrokTranscriptSource({ nativeSessionId: () => undefined, sessionDir: () => undefined, outcomes });
    const writer = FakeLaneWriter.open(new FakeLanes());
    assert.equal(none.identity(), undefined);
    assert.deepEqual(await none.pull(writer, signal), { caughtUp: true });
    const empty = new GrokTranscriptSource({ nativeSessionId: () => 'x', sessionDir: () => join(root, 'missing'), outcomes });
    assert.deepEqual(await empty.pull(writer, signal), { caughtUp: true });
    assert.equal(writer.rows.length, 0);
  });
});

describe('readGrokHistory', () => {
  it('reads every turn without a lane and honours a selection', async () => {
    const messages = fixture('multi-turn');
    const [first, second] = requestIds(messages);
    const session = new SyntheticSession(root);
    session.append(messages);
    const input = inputFor(session, new FakeOutcomes(session.id));
    const all = await readGrokHistory(input);
    assert.deepEqual(all.turns?.map(turn => turn.id), [first, second]);
    assert.ok(all.events.some(event => event.nativeId === userRowNativeId(second!)));
    const only = await readGrokHistory(input, { selection: { mode: 'recent', count: 1 } });
    assert.ok(only.events.every(event => event.nativeTurnId === second));
    assert.deepEqual((await readGrokHistory(input, { catalogOnly: true })).events, []);
  });
});
