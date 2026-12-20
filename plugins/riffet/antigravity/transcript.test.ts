import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import type { AgentHost, AgentLaneWriter } from '@riffet/plugin-api/experimental/agent';
import { agyStepIdentity, AntigravityTranscriptSource, mapAgySnapshot, readAgyHistory } from './transcript.js';
import { AgyRunMetrics } from './run-metrics.js';
import type { AgySnapshot } from './protocol.js';
const cid = '11111111-1111-1111-1111-111111111111',
  tid = '22222222-2222-2222-2222-222222222222';
function snapshot(): AgySnapshot {
  return {
    conversationId: cid,
    trajectoryId: tid,
    steps: [
      {
        type: 'CORTEX_STEP_TYPE_USER_INPUT',
        status: 'CORTEX_STEP_STATUS_DONE',
        metadata: md('run-a', 0),
        userInput: { userResponse: 'Same', clientMessageId: 'replayed-client-id' },
      },
      {
        type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
        status: 'CORTEX_STEP_STATUS_GENERATING',
        metadata: md('run-a', 1),
        plannerResponse: { messageId: 'message-a', response: 'Par' },
      },
    ],
    executors: [],
  };
}
function md(executionId: string, stepIndex: number) {
  return { executionId, createdAt: '2026-11-13T00:00:00Z', sourceTrajectoryStepInfo: { trajectoryId: tid, stepIndex, cascadeId: cid } };
}
function writer() {
  const batches: any[] = [],
    lifecycle: any[] = [],
    ended = new Map();
  const w = {
    lane: 'main',
    generation: 'original',
    cursor: null as string | null,
    commit(batch: any) {
      batches.push(batch);
      w.cursor = batch.cursor;
    },
    turnStarted(...args: any[]) {
      lifecycle.push(['started', ...args]);
    },
    turnEnded(id: string, status: string, ...args: any[]) {
      ended.set(id, status);
      lifecycle.push(['ended', id, status, ...args]);
    },
    turnEndStatus(id: string) {
      return ended.get(id);
    },
    turnReopened(id: string) {
      ended.delete(id);
      lifecycle.push(['reopened', id]);
    },
    turnContinued(id: string, from: string, at: string) {
      lifecycle.push(['continued', id, from, at]);
    },
    retireSubagent() {},
    rebuild() {
      throw new Error('unexpected generation rebuild');
    },
  };
  return { w: w as unknown as AgentLaneWriter, batches, lifecycle };
}
function source(read: () => AgySnapshot) {
  return new AntigravityTranscriptSource({
    sessionId: 'session',
    nativeId: () => cid,
    geminiDir: () => '/tmp/riffet-agy-nonexistent-unit-root',
    live: read,
    watch: () => () => {},
  });
}
it('replays idempotently and settles a streamed draft under the same message identity', async () => {
  const s = snapshot(),
    f = writer(),
    reader = source(() => s),
    signal = new AbortController().signal;
  await reader.pull(f.w, signal);
  const before = f.batches.length,
    life = f.lifecycle.length;
  const draft = f.batches.flatMap(b => b.drafts ?? [])[0];
  await reader.pull(f.w, signal);
  expect(f.batches).toHaveLength(before);
  expect(f.lifecycle).toHaveLength(life);
  s.steps[1].status = 'CORTEX_STEP_STATUS_DONE';
  s.steps[1].plannerResponse.response = 'Partial done';
  s.executors.push({ executionId: 'run-a', lastStepIdx: 1, terminationReason: 'EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL' });
  await reader.pull(f.w, signal);
  expect(
    f.batches
      .slice(before)
      .flatMap(b => b.events)
      .find(e => e.type === 'agent_message_chunk').nativeId,
  ).toBe(draft.finalId);
  expect(f.lifecycle.find(l => l[0] === 'ended')).toEqual(expect.arrayContaining(['run-a', 'completed']));
});
it('preserves a journaled outcome when agy resumes with the steps but omits their executor', async () => {
  const s = snapshot();
  s.steps[1].status = 'CORTEX_STEP_STATUS_DONE';
  s.executors.push({ executionId: 'run-a', lastStepIdx: 1, terminationReason: 'EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL' });
  const { w, lifecycle } = writer();
  const signal = new AbortController().signal;
  await source(() => s).pull(w, signal);
  expect(w.turnEndStatus('run-a')).toBe('completed');

  s.executors[0].terminationReason = 'EXECUTOR_TERMINATION_REASON_UNSPECIFIED';
  const restarted = source(() => s);
  await restarted.pull(w, signal);
  expect(w.turnEndStatus('run-a')).toBe('completed');
  s.executors = [];
  s.status = 'CASCADE_RUN_STATUS_IDLE';
  await restarted.pull(w, signal);
  await restarted.settleTurnEnd(w, { turnId: 'run-a', status: 'interrupted', at: '2026-11-13T00:01:00Z' });
  s.steps.push({ ...s.steps[0], metadata: md('run-b', 2) });
  s.status = 'CASCADE_RUN_STATUS_RUNNING';
  await restarted.pull(w, signal);
  expect(w.turnEndStatus('run-a')).toBe('completed');
  expect(w.turnEndStatus('run-b')).toBeUndefined();
  expect(lifecycle.filter(([edge]) => edge === 'reopened')).toEqual([]);
});

it('restores a proven historical end once and carries it through a same-conversation rebuild', async () => {
  const s = snapshot();
  s.steps[1].status = 'CORTEX_STEP_STATUS_DONE';
  s.steps.push({ ...s.steps[0], metadata: md('run-b', 2) });
  const { w, lifecycle } = writer();
  const signal = new AbortController().signal;
  const reader = source(() => s);
  await reader.pull(w, signal); // Cursor left by the version that retracted run-a's end.
  const end = { status: 'failed' as const, at: '2026-11-13T00:00:14.000Z', error: 'model unavailable' };
  const proof = vi.fn((id, later) => id === 'run-a' && later === 'run-b' ? end : undefined);
  w.priorTurnEnd = proof;
  await reader.pull(w, signal);
  await reader.pull(w, signal);
  const recorded = ['ended', 'run-a', end.status, end.at, end.error];
  expect(lifecycle.filter(([edge]) => edge === 'ended')).toEqual([recorded]);
  expect(proof).toHaveBeenCalledTimes(1);

  w.turnEnd = id => id === 'run-a' && w.turnEndStatus(id) ? end : undefined;
  w.rebuild = vi.fn(() => { w.turnReopened('run-a', end.at); });
  s.steps.splice(1, 0, {
    ...s.steps[1], metadata: md('run-a', 99), plannerResponse: { messageId: 'inserted', response: 'More detail' },
  });
  await reader.pull(w, signal);
  expect(w.rebuild).toHaveBeenCalledOnce();
  expect(lifecycle.filter(([edge]) => edge === 'ended')).toEqual([recorded, recorded]);
});

it('keeps the live view over a store it cannot read, and reads nothing yet as caught up', async () => {
  const root = mkdtempSync(join(tmpdir(), 'riffet-agy-store-'));
  try {
    mkdirSync(join(root, 'antigravity-cli', 'conversations'), { recursive: true });
    writeFileSync(join(root, 'antigravity-cli', 'conversations', `${cid}.db`), 'not a database');
    const open = (live: () => AgySnapshot | undefined, nativeId: () => string | undefined = () => cid) =>
      new AntigravityTranscriptSource({ sessionId: 'session', nativeId, geminiDir: () => root, live, watch: () => () => {} });
    const signal = new AbortController().signal;
    const f = writer();
    // The store only fills in envelopes of live steps; refusing it must not stop the conversation view.
    expect(await open(() => snapshot()).pull(f.w, signal)).toEqual({ caughtUp: true });
    expect(f.batches.flatMap(b => b.events ?? []).some(e => e.type === 'user_message_chunk')).toBe(true);
    // Without a live snapshot the store is the only source, and its refusal stands.
    await expect(open(() => undefined).pull(writer().w, signal)).rejects.toThrow();
    // Before agy names a conversation there is nothing to read; `false` would have the host pull again at once.
    expect(await open(() => undefined, () => undefined).pull(writer().w, signal)).toEqual({ caughtUp: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
it('retains ancestor identities and retires removed turn end before its start on rewind', async () => {
  const s = snapshot();
  s.steps[1].status = 'CORTEX_STEP_STATUS_DONE';
  s.steps.push({
    type: 'CORTEX_STEP_TYPE_USER_INPUT',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: md('run-b', 2),
    userInput: { userResponse: 'Same', clientMessageId: 'replayed-client-id' },
  });
  const f = writer(),
    reader = source(() => s),
    signal = new AbortController().signal;
  expect(
    mapAgySnapshot(s)
      .events.filter(e => e.type === 'user_message_chunk')
      .map(e => e.nativeId),
  ).toHaveLength(2);
  await reader.pull(f.w, signal);
  const before = f.batches.length,
    ancestor = mapAgySnapshot(s).events[0].nativeId;
  s.steps.splice(2);
  s.trajectoryId = '33333333-3333-3333-3333-333333333333';
  await reader.pull(f.w, signal);
  const retired = f.batches.slice(before).flatMap(b => b.retire ?? []);
  expect(retired.slice(0, 2)).toEqual(['meta:turn:run-b:ended', 'meta:turn:run-b:started']);
  expect(retired).not.toContain(ancestor);
  expect(f.w.generation).toBe('original');
});
it('uses executor outcomes and real call IDs without treating handled tool failures or idle as completed', () => {
  const s = snapshot();
  s.steps[1].status = 'CORTEX_STEP_STATUS_DONE';
  s.steps[1].plannerResponse.toolCalls = [{ id: 'call-real', name: 'run_command', argumentsJson: '{"command":"false"}' }];
  s.steps.push({
    type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
    status: 'CORTEX_STEP_STATUS_ERROR',
    metadata: { ...md('run-a', 2), toolCall: { id: 'call-real', name: 'run_command', argumentsJson: '{}' } },
    error: { shortError: 'denied' },
    runCommand: {},
  });
  s.fullyIdle = true;
  let m = mapAgySnapshot(s);
  expect(m.turns[0].status).toBeUndefined();
  expect(m.events.filter(e => e.type === 'tool_call')).toHaveLength(1);
  expect(m.events.find(e => e.type === 'tool_call_update')?.data).toMatchObject({ toolCallId: 'call-real', status: 'failed' });
  s.steps[2].error = { modelErrorMessage: 'Internal retry instructions' };
  const result = mapAgySnapshot(s).events.find(e => e.type === 'tool_call_update')!;
  expect(result.data.status).toBe('failed');
  expect(JSON.stringify(result.data.content)).not.toContain('Internal retry instructions');
  s.executors = [{ executionId: 'run-a', lastStepIdx: 2, terminationReason: 'EXECUTOR_TERMINATION_REASON_USER_CANCELED' }];
  expect(mapAgySnapshot(s).turns[0].status).toBe('cancelled');
  s.executors[0].terminationReason = 'EXECUTOR_TERMINATION_REASON_ERROR';
  s.executors[0].executionError = 'provider failed';
  expect(mapAgySnapshot(s).turns[0]).toMatchObject({ status: 'failed', error: 'provider failed' });
  // Any reason but UNSPECIFIED ends the turn; one this mapping does not know must not leave the run open.
  s.executors[0] = { executionId: 'run-a', lastStepIdx: 2, terminationReason: 'EXECUTOR_TERMINATION_REASON_UNSPECIFIED' };
  expect(mapAgySnapshot(s).turns[0].status).toBeUndefined();
  s.executors[0].terminationReason = 'EXECUTOR_TERMINATION_REASON_CHAINED';
  expect(mapAgySnapshot(s).turns[0].status).toBeUndefined();
  s.executors[0].terminationReason = 'EXECUTOR_TERMINATION_REASON_UNKNOWN_99';
  s.executors[0].lastStepIdx = 9;
  expect(mapAgySnapshot(s).turns[0].status).toBe('interrupted');
});

it('does not end a chained execution but continues it as the next execution, which settles normally', async () => {
  const s = snapshot();
  s.steps[1].status = 'CORTEX_STEP_STATUS_DONE';
  s.steps.push({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: md('run-b', 2),
    plannerResponse: { messageId: 'message-b', response: 'Next' },
  });
  s.executors = [{ executionId: 'run-a', lastStepIdx: 1, terminationReason: 'EXECUTOR_TERMINATION_REASON_CHAINED' }];
  const f = writer(),
    reader = source(() => s),
    signal = new AbortController().signal;
  await reader.pull(f.w, signal);
  expect(f.lifecycle.filter(l => l[0] === 'ended')).toEqual([]);
  expect(f.lifecycle.filter(l => l[0] === 'continued').map(l => l.slice(0, 3))).toEqual([['continued', 'run-b', 'run-a']]);
  // Rereading the same snapshot writes nothing more.
  const life = f.lifecycle.length;
  await reader.pull(f.w, signal);
  expect(f.lifecycle).toHaveLength(life);
  s.executors.push({ executionId: 'run-b', lastStepIdx: 2, terminationReason: 'EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL' });
  await reader.pull(f.w, signal);
  expect(f.lifecycle.filter(l => l[0] === 'ended').map(l => l.slice(0, 3))).toEqual([['ended', 'run-b', 'completed']]);
  // A changed turn may restate its continuation; the core writes nothing for a repeat.
  expect(new Set(f.lifecycle.filter(l => l[0] === 'continued').map(l => l.slice(1, 3).join('<')))).toEqual(new Set(['run-b<run-a']));
});

it('separates executions at reused source coordinates and retains ancestor identity across branch changes', () => {
  const s = snapshot(),
    user = s.steps[0],
    original = agyStepIdentity(s, user, 0);
  expect(agyStepIdentity({ ...s, trajectoryId: '33333333-3333-3333-3333-333333333333' }, user, 0)).toBe(original);
  expect(agyStepIdentity(s, { ...user, metadata: { ...user.metadata, executionId: 'run-b' } }, 0)).not.toBe(original);
});

it('rebuilds when a step is inserted ahead of existing steps and commits in snapshot step order', async () => {
  const s = snapshot();
  s.steps[1].status = 'CORTEX_STEP_STATUS_DONE';
  const batches: any[] = [];
  let rebuilds = 0;
  const w = {
    lane: 'main',
    generation: 'g1',
    cursor: null as string | null,
    commit(batch: any) {
      batches.push(batch);
      w.cursor = batch.cursor;
    },
    turnStarted() {},
    turnEnded() {},
    turnEndStatus() { return undefined; },
    turnReopened() {},
    retireSubagent() {},
    rebuild() {
      rebuilds += 1;
      w.generation = `g${rebuilds + 1}`;
      w.cursor = null;
      batches.length = 0;
    },
  };
  const reader = source(() => s),
    signal = new AbortController().signal;
  await reader.pull(w as unknown as AgentLaneWriter, signal);
  expect(rebuilds).toBe(0);

  // Insert a user-facing notice before a previously committed planner response.
  s.steps.splice(1, 0, {
    type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: { createdAt: '2026-11-13T00:00:00Z', sourceTrajectoryStepInfo: { trajectoryId: tid, stepIndex: 99, cascadeId: cid } },
    systemMessage: { message: 'For the model', renderInfo: { title: 'Review ready', markdown: 'Open the review.' } },
  });
  await reader.pull(w as unknown as AgentLaneWriter, signal);
  expect(rebuilds).toBe(1);
  const committedIds = batches.flatMap(b => (b.events ?? []).map((e: any) => e.nativeId));
  expect(committedIds).toEqual(mapAgySnapshot(s).order);
});

it('projects only user-facing notices and retires an already published system envelope on replay', async () => {
  const s = snapshot();
  const internal = '[Message] sender=system content=[Notice] Previous background tasks stopped';
  const presentation = { title: 'Review ready', contentBlocks: [{ markdown: 'Open the review.' }] };
  s.steps[0].userInput.userResponse = internal; // A user can quote the exact same text.
  const step = (payload: Record<string, unknown>) => ({
    status: 'CORTEX_STEP_STATUS_DONE', metadata: md('run-a', s.steps.length), ...payload,
  });
  s.steps.push(step({ systemMessage: { message: internal, renderInfo: { ...presentation, hidden: true } } }));
  const publishedId = `antigravity:${agyStepIdentity(s, s.steps[2], 2)}:notice`;
  s.steps.push(step({ systemMessage: { message: internal, renderInfo: presentation, agentMessage: { hideFromUser: true } } }));
  s.steps.push(step({ systemMessage: { message: internal } }));
  s.steps.push(step({ systemMessage: { message: internal, renderInfo: { showOnError: true } } }));
  s.steps.push(step({ ephemeralMessage: { content: internal } }));
  s.steps.push(step({ type: 'CORTEX_STEP_TYPE_NEW_INTERNAL_STEP' }));
  s.steps.push(step({ systemMessage: { message: internal, renderInfo: presentation } }));
  s.steps.push(step({ notifyUser: { notificationContent: 'Ready for feedback.' } }));
  s.steps.push(step({ status: 'CORTEX_STEP_STATUS_WAITING', notifyUser: { notificationContent: 'Review pending.' } }));
  s.steps.push(step({ status: 'CORTEX_STEP_STATUS_CANCELED', notifyUser: { notificationContent: 'Review withdrawn.' } }));
  s.steps.push(step({ errorMessage: { shouldShowModel: true, error: {} }, error: { userErrorMessage: internal } }));
  s.steps.push(step({ errorMessage: { shouldShowUser: true, error: { shortError: 'Diagnostics' } }, error: { userErrorMessage: 'Reconnect to continue.' } }));
  s.steps.push(step({ error: { shortError: 'Rate limited.' } }));
  s.steps.push(step({ error: { modelErrorMessage: 'Internal retry.' } }));

  const mapped = mapAgySnapshot(s);
  expect(mapped.events[0].data.content).toEqual({ type: 'text', text: internal });
  expect(mapped.events.slice(1).map(e => [e.type, e.data.title, e.data.detail, e.data.status])).toEqual([
    ['task_notification', 'Review ready', 'Open the review.', 'completed'],
    ['task_notification', 'Ready for feedback.', undefined, 'completed'],
    ['task_notification', 'Review withdrawn.', undefined, 'cancelled'],
    ['task_notification', 'Reconnect to continue.', undefined, 'failed'],
    ['task_notification', 'Rate limited.', undefined, 'failed'],
  ]);
  expect(mapped.drafts.filter(d => d.event.type === 'task_notification').map(d => d.event.data.status)).toEqual(['running']);
  expect(mapped.warnings).toEqual(['Unmapped Antigravity step CORTEX_STEP_TYPE_NEW_INTERNAL_STEP.']);

  const f = writer(), reader = source(() => s), signal = new AbortController().signal;
  // Older versions persisted the hidden step as a local_command activity.
  f.w.commit({ events: [], cursor: JSON.stringify({
    version: 1, conversationId: cid, events: [[publishedId, 'old-digest']], drafts: [], turns: [], children: [],
  }) });
  await reader.pull(f.w, signal);
  expect(f.batches.flatMap(b => b.retire ?? [])).toEqual([publishedId]);
  const count = f.batches.length;
  await reader.pull(f.w, signal);
  expect(f.batches).toHaveLength(count);
});

function viEnc(n: number): Buffer {
  const out: number[] = [];
  do {
    out.push((n & 127) | (n > 127 ? 128 : 0));
    n = Math.floor(n / 128);
  } while (n);
  return Buffer.from(out);
}
function pbScalar(n: number, value: number): Buffer {
  return Buffer.concat([viEnc(n * 8), viEnc(value)]);
}
function pbBytes(n: number, value: string | Buffer): Buffer {
  const b = typeof value === 'string' ? Buffer.from(value) : value;
  return Buffer.concat([viEnc(n * 8 + 2), viEnc(b.length), b]);
}
function createAgyDb(
  root: string,
  conversationId: string,
  trajectoryId: string,
  steps: Array<{ type: number; status: number; metadata?: Buffer; field: number; body: Buffer }>,
  metaBlob?: Buffer,
) {
  const dir = join(root, 'antigravity-cli', 'conversations');
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, `${conversationId}.db`));
  try {
    db.exec(`PRAGMA user_version=1;
      CREATE TABLE trajectory_meta(trajectory_id TEXT,cascade_id TEXT);
      CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type INTEGER,status INTEGER,has_subtrajectory INTEGER,metadata BLOB,error_details BLOB,permissions BLOB,task_details BLOB,render_info BLOB,step_payload BLOB,step_format INTEGER);
      CREATE TABLE executor_metadata(idx INTEGER PRIMARY KEY,data BLOB);
      CREATE TABLE trajectory_metadata_blob(id TEXT,data BLOB);`);
    db.prepare('INSERT INTO trajectory_meta VALUES(?,?)').run(trajectoryId, conversationId);
    const ins = db.prepare('INSERT INTO steps VALUES(?,?,?,0,?,NULL,NULL,NULL,NULL,?,0)');
    steps.forEach((step, idx) => {
      const mdBuf = step.metadata ?? Buffer.alloc(0);
      const parts = [pbScalar(1, step.type), pbScalar(4, step.status), ...(step.metadata ? [pbBytes(5, mdBuf)] : []), pbBytes(step.field, step.body)];
      ins.run(idx, step.type, step.status, step.metadata ?? null, Buffer.concat(parts));
    });
    if (metaBlob) db.prepare('INSERT INTO trajectory_metadata_blob VALUES(?,?)').run('main', metaBlob);
  } finally {
    db.close();
  }
}

it('backfills the recorded FileEdit into its settled tool row and replays the same diff from disk', async () => {
  const root = mkdtempSync(join(tmpdir(), 'riffet-agy-edit-'));
  try {
    const toolCall = { id: 'edit-1', name: 'edit_file', argumentsJson: '{}' };
    const step = { type: 'CORTEX_STEP_TYPE_GENERIC', status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { ...md('run-a', 0), toolCall }, generic: { result: { result: 'Edited', payload: { '@type': 'type.googleapis.com/exa.cortex.core.tools.FileEdit' } } } };
    const snapshot = { conversationId: cid, trajectoryId: tid, steps: [step], executors: [] };
    const { w, batches, lifecycle } = writer();
    const open = () => new AntigravityTranscriptSource({
      sessionId: 'session', nativeId: () => cid, geminiDir: () => root, live: () => snapshot, watch: () => () => {},
    });
    const signal = new AbortController().signal;
    const old = open();
    await old.pull(w, signal);
    await old.settleTurnEnd(w, { turnId: 'run-a', status: 'interrupted', at: '2026-11-13T00:01:00Z' });
    const prior = batches.length;

    const { value } = JSON.parse(readFileSync(new URL('./fixtures/file-edit.json', import.meta.url), 'utf8'));
    const payload = Buffer.concat([pbBytes(1, 'type.googleapis.com/exa.cortex.core.tools.FileEdit'), pbBytes(2, Buffer.from(value, 'hex'))]);
    const tool = Buffer.concat([pbBytes(1, toolCall.id), pbBytes(2, toolCall.name), pbBytes(3, toolCall.argumentsJson)]);
    const metadata = Buffer.concat([pbBytes(4, tool), pbBytes(12, 'run-a'), pbBytes(20, Buffer.concat([pbBytes(1, tid), pbBytes(4, cid)]))]);
    createAgyDb(root, cid, tid, [{ type: 132, status: 3, field: 140, metadata,
      body: pbBytes(2, Buffer.concat([pbBytes(1, 'Edited'), pbBytes(6, payload)])) }]);

    const reopened = open();
    await reopened.pull(w, signal);
    const updates = batches.slice(prior).flatMap(batch => batch.events);
    expect(updates.map(e => e.nativeId)).toEqual(['agy:tool:edit-1:result']);
    expect(updates[0].data.content).toEqual([
      { type: 'content', content: { type: 'text', text: 'Edited' } },
      { type: 'diff', path: '/workspace/project/notes.txt', oldText: 'line 1\n', newText: 'line 2\n', status: 'modified',
        added: 1, removed: 1, lineOffset: 0, newLineOffset: 0 },
    ]);
    expect(readAgyHistory(root, cid).events.find(e => e.type === 'tool_call_update')?.data.content).toEqual(updates[0].data.content);
    expect(w.turnEndStatus('run-a')).toBe('interrupted');
    expect(lifecycle.filter(([edge]) => edge === 'reopened')).toEqual([]);
    const count = batches.length;
    await reopened.pull(w, signal);
    expect(batches).toHaveLength(count);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('reads confirmed live FileEdit hunks with separate old and new line offsets', () => {
  const s = snapshot();
  const lines = (type: string, ...texts: string[]) => texts.map(text => ({ text, type: `UNIFIED_DIFF_LINE_TYPE_${type}` }));
  const payload = { '@type': 'type.googleapis.com/exa.cortex.core.tools.FileEdit', kind: 'OVERWRITE', path: '/work/notes',
    diff: { unifiedDiff: { lines: [...lines('INSERT', 'first'), ...lines('UNCHANGED', ...Array(10).fill('same')), ...lines('DELETE', 'last')] } } };
  const edit = { type: 'CORTEX_STEP_TYPE_GENERIC', status: 'CORTEX_STEP_STATUS_DONE', metadata: { ...md('run-a', 2),
    toolCall: { id: 'write-1', name: 'write_file', argumentsJson: '{}' } }, generic: { result: { payload } } };
  s.steps.push(edit);
  const result = () => mapAgySnapshot(s).events.find(e => e.type === 'tool_call_update')?.data.content;
  expect(result()).toMatchObject([
    { type: 'diff', status: 'modified', added: 1, removed: 0, lineOffset: 0, newLineOffset: 0, newText: 'first\nsame\nsame\nsame' },
    { type: 'diff', status: 'modified', added: 0, removed: 1, lineOffset: 7, newLineOffset: 8, oldText: 'same\nsame\nsame\nlast' },
  ]);
  payload.kind = 'CREATE';
  payload.diff.unifiedDiff.lines = lines('INSERT', 'created');
  expect(result()).toMatchObject([{ status: 'created', oldText: '', newText: 'created' }]);
  edit.status = 'CORTEX_STEP_STATUS_ERROR';
  expect(result()).toEqual([]);
});

it('hydrates persisted GENERIC steps with live snapshots without triggering identity-changed rebuilds', async () => {
  const root = mkdtempSync(join(tmpdir(), 'riffet-agy-generic-'));
  try {
    const md0 = Buffer.concat([pbBytes(12, 'run-a'), pbBytes(20, Buffer.concat([pbBytes(1, tid), pbScalar(2, 0), pbBytes(4, cid)]))]);
    const toolBuf = Buffer.concat([pbBytes(1, 'call-1'), pbBytes(2, 'run_command'), pbBytes(3, '{"command":"echo hi"}')]);
    const md1 = Buffer.concat([pbBytes(12, 'run-a'), pbBytes(4, toolBuf), pbBytes(20, Buffer.concat([pbBytes(1, tid), pbScalar(2, 1), pbBytes(4, cid)]))]);
    const runCmd = Buffer.concat([pbBytes(6, 'echo hi'), pbBytes(7, '/tmp')]);
    const genericBody = pbBytes(2, Buffer.concat([pbBytes(1, 'hi'), pbBytes(6, Buffer.concat([pbBytes(1, 'type.googleapis.com/exa.cortex.core.tools.RunCommand'), pbBytes(2, runCmd)]))]));
    createAgyDb(root, cid, tid, [
      { type: 14, status: 3, metadata: md0, field: 19, body: pbBytes(2, 'Run it') },
      { type: 132, status: 3, metadata: md1, field: 140, body: genericBody },
    ]);

    const liveSnap: AgySnapshot = {
      conversationId: cid,
      trajectoryId: tid,
      steps: [
        { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', metadata: md('run-a', 0), userInput: { userResponse: 'Run it' } },
        // Live stream carries CORTEX_STEP_TYPE_GENERIC without the persisted runCommand envelope.
        { type: 'CORTEX_STEP_TYPE_GENERIC', status: 'CORTEX_STEP_STATUS_DONE', metadata: { ...md('run-a', 1), toolCall: { id: 'call-1', name: 'run_command', argumentsJson: '{"command":"echo hi"}' } }, generic: { result: { result: 'hi' } } },
      ],
      executors: [],
    };
    const f = writer();
    const reader = new AntigravityTranscriptSource({
      sessionId: 'session',
      nativeId: () => cid,
      geminiDir: () => root,
      live: () => liveSnap,
      watch: () => () => {},
    });
    const signal = new AbortController().signal;
    await reader.pull(f.w, signal);
    await reader.pull(f.w, signal);
    expect(f.w.generation).toBe('original');
    const resultEvent = f.batches.flatMap(b => b.events ?? []).find(e => e.type === 'tool_call_update');
    expect(resultEvent?.data).toMatchObject({ toolCallId: 'call-1', status: 'completed' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('does not rebuild when plannerResponse streams thinking/toolCalls before late answer or late messageId and preserves inputTokens with cache', async () => {
  const s: AgySnapshot = {
    conversationId: cid,
    trajectoryId: tid,
    steps: [
      { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', metadata: md('run-a', 0), userInput: { userResponse: 'Check' } },
      {
        type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
        status: 'CORTEX_STEP_STATUS_GENERATING',
        metadata: md('run-a', 1),
        plannerResponse: { thinking: 'Checking…', toolCalls: [{ id: 'tool-1', name: 'view_file', argumentsJson: '{"path":"a.ts"}' }] },
      },
    ],
    executors: [],
  };
  const f = writer(),
    reader = source(() => s),
    signal = new AbortController().signal;
  await reader.pull(f.w, signal);

  // Frame 2: messageId arrives late AND answer arrives ahead of the already-committed tool_call.
  s.steps[1].plannerResponse.messageId = 'late-msg-1';
  s.steps[1].plannerResponse.response = 'Reading file';
  await reader.pull(f.w, signal);
  const answerDraft = f.batches.flatMap(b => b.drafts ?? []).find(d => d.event.type === 'agent_message_chunk')!;
  expect(answerDraft).toBeDefined();

  // Frame 3: step settles with cached + input tokens; answer keeps the exact same nativeId without rebuild.
  s.steps[1].status = 'CORTEX_STEP_STATUS_DONE';
  s.steps[1].plannerResponse.response = 'Reading file done';
  s.steps[1].metadata.modelUsage = { inputTokens: 120, cacheReadTokens: 80, outputTokens: 30 };
  const beforeSettle = f.batches.length;
  await reader.pull(f.w, signal);
  const settledAnswer = f.batches.slice(beforeSettle).flatMap(b => b.events ?? []).find(e => e.type === 'agent_message_chunk');
  expect(settledAnswer?.nativeId).toBe(answerDraft.finalId);
  expect(f.w.generation).toBe('original');

  const mapped = mapAgySnapshot(s);
  expect(mapped.usage[0]?.usage).toMatchObject({ inputTokens: 120, cacheReadTokens: 80, outputTokens: 30 });
});

it('publishes run metrics once per settled step and not for turns already ended when first read', async () => {
  const step = (run: string, index: number, output: number) => ({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: { ...md(run, index), startedAt: '2026-11-13T00:00:00Z', finishedGeneratingAt: '2026-11-13T00:00:02Z', modelUsage: { inputTokens: 10, outputTokens: output } },
    plannerResponse: { response: `answer ${index}` },
  });
  const s: AgySnapshot = {
    conversationId: cid,
    trajectoryId: tid,
    steps: [
      { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', metadata: md('old', 0), userInput: { userResponse: 'Old' } },
      step('old', 1, 500),
      { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', metadata: md('run-b', 2), userInput: { userResponse: 'New' } },
      step('run-b', 3, 40),
    ],
    executors: [],
  } as AgySnapshot;
  const sent: any[] = [];
  const saved: any[] = [];
  const host = {
    stats: { observeEvents: () => {}, recordUsage: () => {}, saveRunMetrics: (id: string, m: unknown) => saved.push([id, m]) },
    emit: (_id: string, m: any) => sent.push(m),
    view: { runsOfTurn: (_s: string, _n: string, turn: string) => (turn === 'run-b' ? [{ id: 'riffet-run-b', intent: 'steer' }, { id: 'riffet-run-b0' }] : []) },
  } as unknown as AgentHost;
  const reader = new AntigravityTranscriptSource({ sessionId: 'session', nativeId: () => cid, geminiDir: () => '/tmp/riffet-agy-nonexistent-unit-root', live: () => s, watch: () => () => {}, host });
  const f = writer();
  const signal = new AbortController().signal;
  await reader.pull(f.w, signal);
  // The first read of a turn that already ended is history; the open turn publishes its settled step.
  const metrics = sent.filter(m => m.type === 'metrics');
  expect(metrics.map(m => [m.runId, m.run.outputTokens, m.metrics.live])).toEqual([['riffet-run-b0', 40, false]]);
  expect(saved.map(x => x[0])).toEqual(['riffet-run-b0']);
  await reader.pull(f.w, signal);
  expect(sent.filter(m => m.type === 'metrics')).toHaveLength(1);
});

it('measures live stream TPS and falls back to createdAt->finishedGeneratingAt for hidden thinking or tool calls', async () => {
  const step = (status: string, thinking: string, response: string, opts?: { withUsage?: boolean; toolCalls?: any[]; out?: number; reason?: number; createdAt?: string; endedAt?: string }): any => ({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status,
    metadata: {
      ...md('run-live', 1),
      ...(opts?.createdAt ? { createdAt: opts.createdAt } : {}),
      ...(opts?.withUsage ? {
        startedAt: opts.endedAt ?? '2026-12-19T13:30:38.268Z',
        finishedGeneratingAt: opts.endedAt ?? '2026-12-19T13:30:38.268Z',
        completedAt: opts.endedAt ?? '2026-12-19T13:30:38.268Z',
        modelUsage: { inputTokens: 100, outputTokens: opts.out ?? 10, thinkingOutputTokens: opts.reason ?? 0 },
      } : {}),
    },
    plannerResponse: {
      ...(thinking ? { thinking } : {}),
      ...(response ? { response } : {}),
      ...(opts?.toolCalls ? { toolCalls: opts.toolCalls } : {}),
    },
  });
  const base = (planner: any): AgySnapshot => ({
    conversationId: cid,
    trajectoryId: tid,
    steps: [
      { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', metadata: md('run-live', 0), userInput: { userResponse: 'Hi' } },
      planner,
    ],
    executors: [],
  });
  const sent: any[] = [];
  const saved: any[] = [];
  let boundRunId: string | undefined = 'riffet-run-live';
  const host = {
    stats: { observeEvents: () => {}, recordUsage: () => {}, saveRunMetrics: (id: string, m: unknown) => saved.push([id, m]) },
    emit: (_id: string, m: any) => sent.push(m),
    view: { runsOfTurn: () => (boundRunId ? [{ id: boundRunId }] : []) },
  } as unknown as AgentHost;
  const runMetrics = new AgyRunMetrics();
  // Frame 0: empty generating step (before TTFT ends) must not anchor firstDeltaAt.
  runMetrics.observe(host, 'session', base(step('CORTEX_STEP_STATUS_GENERATING', '', '')), agyStepIdentity, { isBaseline: true, now: 1_000 });
  // Frame 1: first thinking token arrives at 2200ms (after 1200ms TTFT).
  runMetrics.observe(host, 'session', base(step('CORTEX_STEP_STATUS_GENERATING', 'thought 1 ', '')), agyStepIdentity, { isBaseline: false, now: 2_200 });
  // Frame 2: response arrives at 3200ms (1000ms stream span) -> emits live estimated stream rate.
  runMetrics.observe(host, 'session', base(step('CORTEX_STEP_STATUS_GENERATING', 'thought 1 ', 'hello world ')), agyStepIdentity, { isBaseline: false, now: 3_200 });
  // Frame 3: purely visible step settles with identical metadata timestamps -> uses observed [2200, 3200] stream span.
  const settled = base(step('CORTEX_STEP_STATUS_DONE', 'thought 1 ', 'hello world ', { withUsage: true, out: 12, reason: 4 }));
  runMetrics.observe(host, 'session', settled, agyStepIdentity, { isBaseline: false, now: 3_400 });
  runMetrics.publish(host, 'session', cid, mapAgySnapshot(settled, 'session'), false);

  const metrics = sent.filter(m => m.type === 'metrics');
  expect(metrics.map(m => [m.metrics.live, m.metrics.tokens, m.metrics.window, m.metrics.durationMs, m.metrics.outputTokens])).toEqual([
    [true, 'estimated', 'stream', 1_000, expect.any(Number)],
    [false, 'provider', 'stream', 1_000, 12],
  ]);
  expect(saved.map(([id, m]) => [id, m.tokens, m.window, m.outputTokens, m.durationMs])).toEqual([
    ['riffet-run-live', 'estimated', 'stream', expect.any(Number), 1_000],
    ['riffet-run-live', 'provider', 'stream', 12, 1_000],
  ]);

  // Step with tool calls and hidden thinking (like gemini-helium) falls back to createdAt -> finishedGeneratingAt
  // instead of dividing total provider tokens by the short visible-text span.
  sent.length = 0;
  saved.length = 0;
  const hiddenMetrics = new AgyRunMetrics();
  const hSnap = (status: string, th: string, withUsage = false): AgySnapshot => ({
    conversationId: cid,
    trajectoryId: tid,
    steps: [
      { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', metadata: md('run-hidden', 0), userInput: { userResponse: 'Hi' } },
      {
        type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
        status,
        metadata: {
          ...md('run-hidden', 1),
          createdAt: '2026-12-19T14:37:48.000Z',
          ...(withUsage ? {
            startedAt: '2026-12-19T14:38:00.000Z',
            finishedGeneratingAt: '2026-12-19T14:38:00.000Z',
            completedAt: '2026-12-19T14:38:00.000Z',
            modelUsage: { inputTokens: 100, outputTokens: 1260, thinkingOutputTokens: 981 },
          } : {}),
        },
        plannerResponse: {
          thinking: th,
          ...(withUsage ? { toolCalls: [{ id: 'tc-1', name: 'run_command', argumentsJson: '{}' }] } : {}),
        },
      },
    ],
    executors: [],
  });
  hiddenMetrics.observe(host, 'session', hSnap('CORTEX_STEP_STATUS_GENERATING', 'short '), agyStepIdentity, { isBaseline: false, now: 8_000 });
  hiddenMetrics.observe(host, 'session', hSnap('CORTEX_STEP_STATUS_GENERATING', 'short summary'), agyStepIdentity, { isBaseline: false, now: 11_000 });
  const hiddenSettled = hSnap('CORTEX_STEP_STATUS_DONE', 'short summary', true);
  hiddenMetrics.observe(host, 'session', hiddenSettled, agyStepIdentity, { isBaseline: false, now: 12_000 });
  hiddenMetrics.publish(host, 'session', cid, mapAgySnapshot(hiddenSettled, 'session'), false);
  expect(sent.filter(m => m.type === 'metrics').at(-1)).toMatchObject({
    metrics: { live: false, tokens: 'provider', window: 'transcript', outputTokens: 1260, durationMs: 12_000 },
  });

  // Native-terminal turn with no Riffet runId still emits live/settled rate without calling saveRunMetrics.
  sent.length = 0;
  saved.length = 0;
  boundRunId = undefined;
  const termMetrics = new AgyRunMetrics();
  const termStep = (status: string, text: string, withUsage = false): AgySnapshot => ({
    conversationId: cid,
    trajectoryId: tid,
    steps: [
      { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', metadata: md('term-turn', 0), userInput: { userResponse: 'Hi' } },
      {
        type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
        status,
        metadata: { ...md('term-turn', 1), ...(withUsage ? { startedAt: '2026-12-19T13:30:38.268Z', finishedGeneratingAt: '2026-12-19T13:30:38.268Z', modelUsage: { inputTokens: 10, outputTokens: 10 } } : {}) },
        plannerResponse: { response: text },
      },
    ],
    executors: [],
  });
  termMetrics.observe(host, 'session', termStep('CORTEX_STEP_STATUS_GENERATING', 'first '), agyStepIdentity, { isBaseline: false, now: 1_000 });
  termMetrics.observe(host, 'session', termStep('CORTEX_STEP_STATUS_GENERATING', 'first second '), agyStepIdentity, { isBaseline: false, now: 2_000 });
  const termSettled = termStep('CORTEX_STEP_STATUS_DONE', 'first second ', true);
  termMetrics.observe(host, 'session', termSettled, agyStepIdentity, { isBaseline: false, now: 2_100 });
  termMetrics.publish(host, 'session', cid, mapAgySnapshot(termSettled, 'session'), false);
  expect(sent.filter(m => m.type === 'metrics').map(m => [m.runId, m.metrics.live, m.metrics.tokens, m.metrics.durationMs, m.metrics.outputTokens])).toEqual([
    [undefined, true, 'estimated', 1_000, expect.any(Number)],
    [undefined, false, 'provider', 1_000, 10],
  ]);
  expect(saved).toEqual([]);
});

it('settles open drafts atomically before turnEnded via settleTurnEnd and does not falsely reopen on subsequent pull', async () => {
  const s = snapshot();
  const txOps: string[] = [];
  const f = writer();
  const baseCommit = f.w.commit.bind(f.w);
  const baseEnded = f.w.turnEnded.bind(f.w);
  let inTx = 0;
  f.w.transaction = (task: () => void) => {
    inTx += 1;
    txOps.push('tx:start');
    try {
      task();
    } finally {
      txOps.push('tx:end');
      inTx -= 1;
    }
  };
  f.w.commit = (batch: any) => {
    expect(inTx).toBeGreaterThan(0);
    if (batch.events?.some((e: any) => e.type === 'agent_message_chunk')) txOps.push('commit:answer');
    baseCommit(batch);
  };
  f.w.turnEnded = (id: string, status: any, at: string, err?: string) => {
    expect(inTx).toBeGreaterThan(0);
    txOps.push(`ended:${id}:${status}`);
    baseEnded(id, status, at, err);
  };

  let statsCalls = 0;
  const host = {
    stats: { observeEvents: () => { statsCalls += 1; }, recordUsage: () => {} },
    emit: () => {},
  } as unknown as AgentHost;
  const reader = new AntigravityTranscriptSource({
    sessionId: 'session',
    nativeId: () => cid,
    geminiDir: () => '/tmp/riffet-agy-nonexistent-unit-root',
    live: () => s,
    watch: () => () => {},
    host,
  });
  const signal = new AbortController().signal;
  await reader.pull(f.w, signal);
  expect(statsCalls).toBe(1);
  // Idle pull does not re-emit stats.
  await reader.pull(f.w, signal);
  expect(statsCalls).toBe(1);

  txOps.length = 0;
  expect(await reader.settleTurnEnd(f.w, { turnId: 'unknown-turn', status: 'interrupted', at: '2026-11-13T00:01:00.000Z' })).toBe(false);
  expect(await reader.settleTurnEnd(f.w, { turnId: 'run-a', status: 'interrupted', at: '2026-11-13T00:01:00.000Z' })).toBe(true);
  // Draft promoted to committed event BEFORE turnEnded inside one transaction (D1).
  expect(txOps).toEqual(['tx:start', 'commit:answer', 'ended:run-a:interrupted', 'tx:end']);

  const batchesAfterSettle = f.batches.length;
  const lifeAfterSettle = f.lifecycle.length;
  const statsAfterSettle = statsCalls;
  // Next pull with unchanged snapshot must NOT reopen the settled turn or commit anything.
  await reader.pull(f.w, signal);
  expect(f.batches).toHaveLength(batchesAfterSettle);
  expect(f.lifecycle).toHaveLength(lifeAfterSettle);
  expect(f.lifecycle.some(l => l[0] === 'reopened')).toBe(false);
  expect(statsCalls).toBe(statsAfterSettle);

  // If Antigravity genuinely resumes and appends new output, the turn reopens.
  s.steps[1].plannerResponse.response = 'Par resumed';
  await reader.pull(f.w, signal);
  expect(f.lifecycle.some(l => l[0] === 'reopened' && l[1] === 'run-a')).toBe(true);
});

it('binds multiple subagents for one tool call, skips unchanged child stores, isolates corrupt children, and does not register a 750ms timer', async () => {
  const root = mkdtempSync(join(tmpdir(), 'riffet-agy-children-'));
  try {
    const child1 = '44444444-4444-4444-4444-444444444444';
    const child2 = '55555555-5555-5555-5555-555555555555';
    const badChild = '66666666-6666-6666-6666-666666666666';
    const childTid1 = '77777777-7777-7777-7777-777777777777';
    const childTid2 = '88888888-8888-8888-8888-888888888888';
    createAgyDb(
      root,
      child1,
      childTid1,
      [{ type: 14, status: 3, metadata: pbBytes(12, 'sub-1'), field: 19, body: pbBytes(2, 'Task 1') }],
      pbBytes(5, cid),
    );
    createAgyDb(
      root,
      child2,
      childTid2,
      [{ type: 14, status: 3, metadata: pbBytes(12, 'sub-2'), field: 19, body: pbBytes(2, 'Task 2') }],
      pbBytes(5, cid),
    );
    writeFileSync(join(root, 'antigravity-cli', 'conversations', `${badChild}.db`), 'corrupt');

    const s: AgySnapshot = {
      conversationId: cid,
      trajectoryId: tid,
      steps: [
        { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', metadata: md('run-a', 0), userInput: { userResponse: 'Spawn' } },
        {
          type: 'CORTEX_STEP_TYPE_GENERIC',
          status: 'CORTEX_STEP_STATUS_DONE',
          metadata: { ...md('run-a', 1), toolCall: { id: 'call-sub', name: 'invoke_subagent', argumentsJson: '{}' } },
          invokeSubagent: {
            subagents: [{ role: 'Alpha' }, { role: 'Beta' }, { role: 'Corrupt' }, { role: 'Missing' }],
            results: [{ conversationId: child1 }, { conversationId: child2 }, { conversationId: badChild }, {}],
          },
        },
      ],
      executors: [],
    };
    const mapped = mapAgySnapshot(s);
    expect(mapped.warnings).toEqual([]);
    expect(mapped.children.map(c => [c.toolCallId, c.agentId, c.title])).toEqual([
      ['call-sub', child1, 'Alpha'],
      ['call-sub:1', child2, 'Beta'],
      ['call-sub:2', badChild, 'Corrupt'],
    ]);

    const childCalls: string[] = [];
    const childLanes = new Map<string, ReturnType<typeof writer>>();
    const f = writer();
    (f.w as any).child = (toolCallId: string, agentId: string) => {
      childCalls.push(`${toolCallId}:${agentId}`);
      let lane = childLanes.get(toolCallId);
      if (!lane) {
        lane = writer();
        childLanes.set(toolCallId, lane);
      }
      return lane.w;
    };
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const reader = new AntigravityTranscriptSource({
      sessionId: 'session',
      nativeId: () => cid,
      geminiDir: () => root,
      live: () => s,
      watch: () => () => {},
    });
    const stop = reader.watch(f.w, () => {});
    stop();
    expect(setIntervalSpy).not.toHaveBeenCalled();
    setIntervalSpy.mockRestore();

    const signal = new AbortController().signal;
    await reader.pull(f.w, signal);
    expect(childCalls).toEqual([`call-sub:${child1}`, `call-sub:1:${child2}`]);
    // Second pull with unchanged child DBs skips w.child() entirely.
    childCalls.length = 0;
    await reader.pull(f.w, signal);
    expect(childCalls).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('filters readAgyHistory by selection, extracts modelInfo/turnModels, and respects abort signal', () => {
  const root = mkdtempSync(join(tmpdir(), 'riffet-agy-history-'));
  try {
    const child1 = '44444444-4444-4444-4444-444444444444';
    const childTid = '77777777-7777-7777-7777-777777777777';
    createAgyDb(
      root,
      child1,
      childTid,
      [{ type: 14, status: 3, metadata: pbBytes(12, 'sub-run'), field: 19, body: pbBytes(2, 'Sub work') }],
      pbBytes(5, cid),
    );
    const stepMd = (exec: string, idx: number, extra: Buffer[] = []) =>
      Buffer.concat([pbBytes(12, exec), pbBytes(20, Buffer.concat([pbBytes(1, tid), pbScalar(2, idx), pbBytes(4, cid)])), ...extra]);
    const usage = (inp: number, out: number) => pbBytes(9, Buffer.concat([pbScalar(2, inp), pbScalar(3, out)]));
    const model = (name: string) => pbBytes(24, pbBytes(12, name));
    const toolMd = pbBytes(4, Buffer.concat([pbBytes(1, 'call-sub'), pbBytes(2, 'invoke_subagent'), pbBytes(3, '{}')]));
    const invokeGeneric = pbBytes(
      2,
      pbBytes(
        6,
        Buffer.concat([
          pbBytes(1, 'type.googleapis.com/exa.cortex.core.tools.InvokeSubagent'),
          pbBytes(2, Buffer.concat([pbBytes(1, pbBytes(2, 'Helper')), pbBytes(2, pbBytes(1, child1))])),
        ]),
      ),
    );
    createAgyDb(root, cid, tid, [
      { type: 14, status: 3, metadata: stepMd('run-1', 0), field: 19, body: pbBytes(2, 'First') },
      { type: 15, status: 3, metadata: stepMd('run-1', 1, [usage(10, 5), model('gemini-2.5-pro')]), field: 20, body: pbBytes(1, 'Answer 1') },
      { type: 132, status: 3, metadata: stepMd('run-1', 2, [toolMd]), field: 140, body: invokeGeneric },
      { type: 14, status: 3, metadata: stepMd('run-2', 3), field: 19, body: pbBytes(2, 'Second') },
      { type: 15, status: 3, metadata: stepMd('run-2', 4, [usage(20, 8), model('gemini-2.5-flash')]), field: 20, body: pbBytes(1, 'Answer 2') },
    ]);

    const full = readAgyHistory(root, cid, 'session');
    expect(full.turns?.map(t => t.id)).toEqual(['run-1', 'run-2']);
    expect(full.selectedTurnIds).toEqual(['run-1', 'run-2']);
    expect(full.subagents).toHaveLength(1);
    expect(full.turnModels).toEqual({
      'run-1': { model: 'gemini-2.5-pro', source: 'history' },
      'run-2': { model: 'gemini-2.5-flash', source: 'history' },
    });
    const ans2Id = full.events.find(e => e.nativeTurnId === 'run-2' && e.type === 'agent_message_chunk')!.nativeId;
    expect(full.modelInfo?.[ans2Id]).toEqual({ model: 'gemini-2.5-flash', source: 'history' });

    const selected = readAgyHistory(root, cid, 'session', { selection: { mode: 'selected', turnIds: ['run-2'] } });
    expect(selected.selectedTurnIds).toEqual(['run-2']);
    expect(selected.events.every(e => e.nativeTurnId === 'run-2')).toBe(true);
    expect(selected.subagents).toEqual([]);
    expect(selected.turnModels).toEqual({ 'run-2': { model: 'gemini-2.5-flash', source: 'history' } });

    const recent = readAgyHistory(root, cid, 'session', { selection: { mode: 'recent', count: 1 } });
    expect(recent.selectedTurnIds).toEqual(['run-2']);

    const catalog = readAgyHistory(root, cid, 'session', { catalogOnly: true });
    expect(catalog.events).toEqual([]);
    expect(catalog.turns?.map(t => t.id)).toEqual(['run-1', 'run-2']);

    expect(() => readAgyHistory(root, cid, 'session', { selection: { mode: 'selected', turnIds: ['missing'] } })).toThrow();
    const aborted = new AbortController();
    aborted.abort(new Error('aborted'));
    expect(() => readAgyHistory(root, cid, 'session', { signal: aborted.signal })).toThrow('aborted');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('excludes blocking foreground run_command from jobs and settles emitted running jobs when finished or rewound', async () => {
  const s: AgySnapshot = {
    conversationId: cid,
    trajectoryId: tid,
    status: 'CASCADE_RUN_STATUS_RUNNING',
    steps: [
      { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', metadata: md('run-a', 0), userInput: { userResponse: 'Run' } },
      {
        type: 'CORTEX_STEP_TYPE_GENERIC',
        status: 'CORTEX_STEP_STATUS_RUNNING',
        metadata: {
          ...md('run-a', 1),
          toolCall: { id: 'fg-1', name: 'run_command', argumentsJson: '{"CommandLine":"rg foo","WaitMsBeforeAsync":5000}' },
        },
        generic: { args: { CommandLine: 'rg foo', WaitMsBeforeAsync: '5000' } },
      },
    ],
    executors: [],
  };
  const emitted: Array<{ type: string; job?: any }> = [];
  const host = {
    stats: { observeEvents: () => {}, recordUsage: () => {} },
    emit: (_id: string, msg: any) => {
      if (msg.type === 'job') emitted.push(msg);
    },
  } as unknown as AgentHost;
  const f = writer();
  const reader = new AntigravityTranscriptSource({
    sessionId: 'session',
    nativeId: () => cid,
    geminiDir: () => '/tmp/riffet-agy-nonexistent-unit-root',
    live: () => s,
    watch: () => () => {},
    host,
  });
  const signal = new AbortController().signal;

  // Blocking foreground run_command while turn is running must NOT emit a background job.
  await reader.pull(f.w, signal);
  expect(emitted).toEqual([]);

  // Foreground settles cleanly without touching jobs.
  s.steps[1].status = 'CORTEX_STEP_STATUS_DONE';
  s.steps[1].generic.result = { result: 'matched' };
  await reader.pull(f.w, signal);
  expect(emitted).toEqual([]);

  // Command exceeding wait timeout and outliving the turn surfaces as running, then settles when DONE even without blocking=false.
  s.steps.push({
    type: 'CORTEX_STEP_TYPE_GENERIC',
    status: 'CORTEX_STEP_STATUS_RUNNING',
    metadata: {
      ...md('run-a', 2),
      toolCall: { id: 'bg-detached', name: 'run_command', argumentsJson: '{"CommandLine":"sleep 30","WaitMsBeforeAsync":5000}' },
    },
    generic: { args: { CommandLine: 'sleep 30', WaitMsBeforeAsync: '5000' } },
  });
  s.status = 'CASCADE_RUN_STATUS_IDLE';
  s.executors.push({ executionId: 'run-a', lastStepIdx: 2, terminationReason: 'EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL' });
  await reader.pull(f.w, signal);
  expect(emitted.map(m => [m.job.toolCallId, m.job.status])).toEqual([['bg-detached', 'running']]);

  // Repeating an unchanged pull does not re-emit identical jobs.
  await reader.pull(f.w, signal);
  expect(emitted).toHaveLength(1);

  // When the detached GENERIC command finishes, a terminal status must still be emitted.
  s.steps[2].status = 'CORTEX_STEP_STATUS_DONE';
  s.steps[2].generic.result = { result: 'done' };
  await reader.pull(f.w, signal);
  expect(emitted.map(m => [m.job.toolCallId, m.job.status])).toEqual([
    ['bg-detached', 'running'],
    ['bg-detached', 'succeeded'],
  ]);

  // Explicit WaitMsBeforeAsync=0 starts as running immediately and settles as unknown if rewound before finishing.
  s.status = 'CASCADE_RUN_STATUS_RUNNING';
  s.steps.push({
    type: 'CORTEX_STEP_TYPE_GENERIC',
    status: 'CORTEX_STEP_STATUS_RUNNING',
    metadata: {
      ...md('run-b', 3),
      toolCall: { id: 'bg-zero', name: 'run_command', argumentsJson: '{"CommandLine":"tail -f a","WaitMsBeforeAsync":0}' },
    },
    generic: { args: { CommandLine: 'tail -f a', WaitMsBeforeAsync: '0' } },
  });
  await reader.pull(f.w, signal);
  s.steps.splice(3, 1);
  s.trajectoryId = '33333333-3333-3333-3333-333333333333';
  await reader.pull(f.w, signal);
  expect(emitted.slice(2).map(m => [m.job.toolCallId, m.job.status])).toEqual([
    ['bg-zero', 'running'],
    ['bg-zero', 'unknown'],
  ]);
});
