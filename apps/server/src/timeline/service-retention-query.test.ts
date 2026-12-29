import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SERVER_BUDGET } from '../../../../packages/contracts/src/index.js';
import { PENDING_ROW_POS, SYNC_BUDGET, type TimelineRow } from '../../../../packages/contracts/src/sync.js';
import { JournalLaneWriter, subagentMetaId } from '../journal/ingest.js';
import { LaneFinder } from './find.js';
import { TimelineTables } from './tables.js';
import { createTimelineKit, type TimelineClock } from '../../../../tests/helpers/timeline-service-harness.js';

let dir = '';
let tick = 0;
let cursor = 0;
const clock: TimelineClock = {
  get dir() { return dir; }, set dir(value: string) { dir = value; },
  get tick() { return tick; }, set tick(value: number) { tick = value; },
  get cursor() { return cursor; }, set cursor(value: number) { cursor = value; },
};
const { S, stamp, open, ev, user, answer, tool, nativeRun, commit, turn, foldedFromScratch, withoutSeq, expectContiguous } = createTimelineKit(clock);

beforeEach(async () => { dir = await realpath(await mkdtemp(join(tmpdir(), 'riffet-timeline-'))); tick = 0; });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe('timeline service', () => {
  it('drops the rows of a cold session, and refolds them from the journal under another generation', async () => {
    let env = open(join(dir, 'state.db'), { idleSince: stamp(0) });
    for (let index = 1; index <= 3; index += 1) turn(env, index);
    const before = await env.ready();
    const rows = withoutSeq(env.all());
    const now = Date.now() + 8 * 86_400_000;
    // A lane held in memory is kept; after a restart nothing holds it and it is dropped.
    expect(await env.service.sweepCold(now)).toBe(0);
    env.close();
    env = open(join(dir, 'state.db'), { idleSince: stamp(0) });
    expect(await env.service.sweepCold(now)).toBe(1);
    expect(env.db.prepare('SELECT COUNT(*) AS n FROM timeline_rows').get()).toEqual({ n: 0 });
    env.close();

    env = open(join(dir, 'state.db'), { idleSince: stamp(0) });
    const after = await env.ready();
    expect(after.generation).not.toBe(before.generation);
    expect(withoutSeq(env.all())).toEqual(rows);
    expect(env.service.changes(S, 'main', { generation: before.generation, after: before.headSeq }).mode).toBe('snapshot');
    expect(env.service.changes(S, 'main', { generation: after.generation, after: after.headSeq }).mode).toBe('delta');
    env.close();
  });

  it('drops both main and subagent lanes when cold, and refolds main with persisted subagent summaries intact', async () => {
    let env = open(join(dir, 'state.db'), { idleSince: stamp(0) });
    const now = Date.now() + 8 * 86_400_000;
    expect(await env.service.sweepCold(now)).toBe(0); // nothing folded yet
    env.writer.turnStarted('t1', stamp(++tick));
    commit(env, user('u1', 't1', 'review'), tool('k1', 't1', 'task-1', 'in_progress'));
    const child = env.writer.child('task-1', 'agent-7');
    child.turnStarted('c1', stamp(++tick));
    child.commit({ events: [answer('c-a1', 'c1', 'looking'), tool('c-t1', 'c1', 'sh-1', 'failed', { content: [{ type: 'diff', path: '/repo/a.ts', oldText: 'one', newText: 'two', observed: true }] }), tool('c-t2', 'c1', 'task-2', 'completed')], cursor: '1' });
    const nested = child.child('task-2', 'agent-8');
    nested.turnStarted('n1', stamp(++tick));
    nested.commit({ events: [tool('n-t', 'n1', 'sh-2', 'completed', { content: [{ type: 'diff', path: '/repo/b.ts', oldText: 'one', newText: 'three', observed: true }] })], cursor: '1' });
    nested.turnEnded('n1', 'completed', stamp(++tick));
    child.turnEnded('c1', 'completed', stamp(++tick));
    env.writer.commit({ events: [tool('k1', 't1', 'task-1', 'completed')], cursor: '2' });
    env.writer.turnEnded('t1', 'completed', stamp(++tick));
    await env.ready('sub:task-2');
    await env.ready('sub:task-1');
    const before = await env.ready();
    const parent = () => withoutSeq(env.all()).find(row => row.kind === 'tool' && row.event.data.toolCallId === 'task-1');
    const summary = parent();
    expect(summary).toMatchObject({ subagent: { rows: 3, changes: [{ path: '/repo/a.ts' }, { path: '/repo/b.ts' }] } });
    env.close();

    env = open(join(dir, 'state.db'), { idleSince: stamp(0) });
    expect(await env.service.sweepCold(now)).toBe(1);
    // Both main and subagent lanes are cold-dropped; the subagent summary persists on its head.
    expect(env.db.prepare("SELECT COUNT(*) AS n FROM timeline_rows WHERE lane='main'").get()).toEqual({ n: 0 });
    expect(env.db.prepare("SELECT COUNT(*) AS n FROM timeline_rows WHERE lane='sub:task-1'").get()).toEqual({ n: 0 });
    env.close();

    env = open(join(dir, 'state.db'), { idleSince: stamp(0) });
    const after = await env.ready();
    expect(after.generation).not.toBe(before.generation);
    expect(parent()).toEqual(summary);
    expect(env.service.outputs(S).items).toMatchObject([
      { path: '/repo/b.ts', added: 1, removed: 1 },
      { path: '/repo/a.ts', added: 1, removed: 1 },
    ]);
    env.close();
  });

  it('hides partial metadata and resumes releasing old truncated blobs after a cold sweep restart', async () => {
    const dbPath = join(dir, 'old-truncated.db');
    let env = open(dbPath, { idleSince: stamp(0) });
    turn(env, 1);
    await env.ready();
    const tables = new TimelineTables(env.db);
    const first = env.journal.putSessionBlob(S, Buffer.from('first legacy row'));
    const last = env.journal.putSessionBlob(S, Buffer.from('last legacy row'));
    tables.tx(() => {
      for (let i = 0; i <= SERVER_BUDGET.coldTimelineDeleteRows; i++) {
        const hash = i === 0 ? first : i === SERVER_BUDGET.coldTimelineDeleteRows ? last : undefined;
        const payload = JSON.stringify(hash ? { truncated: { blobRef: hash } } : {});
        const key = `legacy:${String(i).padStart(6, '0')}`;
        tables.putRow(S, 'main', {
          key, pos: i + 10, turn: key, seq: i + 10,
          rev: 1, deleted: false, kind: 'tool', digest: 'fixture', bytes: Buffer.byteLength(payload),
        }, payload);
        tables.putTurn(S, 'main', { turn: key, turnId: key, startPos: i + 10, status: 'completed', rows: 1, at: stamp(0) }, null);
        tables.putRowOutputs(S, 'main', key, i + 10, [{ path: 'notes.txt', created: false, added: 1, removed: 0, status: 'modified', accuracy: 'estimated' }]);
      }
    });
    env.close();

    const now = Date.now() + 8 * 86_400_000;
    env = open(dbPath, { idleSince: stamp(0), busy: () => {
      if ((env.db.prepare("SELECT epoch FROM timeline_heads WHERE lane='main'").get() as { epoch: number }).epoch > 0) env.service.close();
      return false;
    } });
    try {
      expect(await env.service.sweepCold(now)).toBe(0);
      expect((env.db.prepare('SELECT COUNT(*) AS n FROM timeline_turns').get() as { n: number }).n).toBeGreaterThan(0);
      expect(env.service.outline(S, 'main').turnCount).toBe(0);
      expect(env.service.outputs(S).items).toEqual([]);
    } finally {
      env.close();
    }

    env = open(dbPath, { idleSince: stamp(0) });
    try {
      expect(await env.service.sweepCold(now)).toBe(1);
      expect(env.db.prepare('SELECT COUNT(*) AS n FROM timeline_rows').get()).toEqual({ n: 0 });
      expect(env.db.prepare('SELECT COUNT(*) AS n FROM timeline_turns').get()).toEqual({ n: 0 });
      expect(env.db.prepare('SELECT COUNT(*) AS n FROM timeline_row_outputs').get()).toEqual({ n: 0 });
      expect(env.journal.sessionBlob(S, first)).toBeUndefined();
      expect(env.journal.sessionBlob(S, last)).toBeUndefined();
    } finally {
      env.close();
    }
  });

  it('evicts the oldest idle sessions when folded timeline rows exceed the byte quota, even within the TTL window', async () => {
    const dbPath = join(dir, 'quota.db');
    const activities = new Map<string, { at: string; running: boolean }>([
      ['s-old', { at: stamp(1), running: false }],
      ['s-mid', { at: stamp(2), running: false }],
      ['s-new', { at: stamp(3), running: false }],
    ]);
    let env = open(dbPath, { activity: id => activities.get(id) });
    const seed = async (id: string, body: string) => {
      const w = JournalLaneWriter.open(env.journal, id);
      w.turnStarted('t1', stamp(++tick));
      w.commit({ events: [user('u1', 't1', 'q'), answer('a1', 't1', body)], cursor: '1' });
      w.turnEnded('t1', 'completed', stamp(++tick));
      await env.service.ready(id, 'main');
    };
    const body = 'x'.repeat(2000);
    await seed('s-old', body);
    await seed('s-mid', body);
    await seed('s-new', body);
    const perSession = (env.db.prepare("SELECT SUM(bytes) AS b FROM timeline_rows WHERE session_id='s-old'").get() as { b: number }).b;
    expect(perSession).toBeGreaterThan(1500);
    env.close();

    // Reopen with nothing held in memory; now is well within coldTimelineDays, yet quota forces LRU eviction of oldest first.
    env = open(dbPath, { activity: id => activities.get(id) });
    const dropped = await env.service.sweepCold(Date.now(), Math.floor(perSession * 1.5));
    expect(dropped).toBe(2);
    expect(env.db.prepare("SELECT COUNT(*) AS n FROM timeline_rows WHERE session_id='s-old'").get()).toEqual({ n: 0 });
    expect(env.db.prepare("SELECT COUNT(*) AS n FROM timeline_rows WHERE session_id='s-mid'").get()).toEqual({ n: 0 });
    expect((env.db.prepare("SELECT COUNT(*) AS n FROM timeline_rows WHERE session_id='s-new'").get() as { n: number }).n).toBeGreaterThan(0);
    env.close();
  });

  it('changes generation only when the log is rebuilt, a scratch window is promoted, or the fold rules change', async () => {
    let env = open();
    turn(env, 1);
    const first = await env.ready();
    env.listen();
    commit(env, answer('a9', 't1', 'more'));
    expect((await env.ready()).generation).toBe(first.generation);
    env.writer.rebuild('identity-changed');
    turn(env, 2);
    const rebuilt = await env.ready();
    expect(rebuilt.generation).not.toBe(first.generation);
    expect(env.frames.filter(frame => frame.type === 'reset')).toEqual([{ type: 'reset', generation: rebuilt.generation, reason: 'rebuilt' }]);
    expect(env.all().map(row => row.seq)).toEqual(env.all().map((_, index) => index + 1));
    env.close();

    // A fold rule change: the lane's rows were folded under another FOLD_VERSION.
    env = open();
    env.db.prepare("UPDATE timeline_heads SET generation='old', fold_version=0 WHERE session_id=?").run(S);
    env.listen();
    const refolded = await env.ready();
    expect(refolded.generation).not.toBe(rebuilt.generation); // every rebuild moves the epoch: a generation is never issued twice
    expect(env.frames).toEqual([{ type: 'reset', generation: refolded.generation, reason: 'fold' }]);
    env.close();

    // A first import served from a scratch tail, then promoted: one more generation, once.
    env = open(join(dir, 'scratch.db'));
    const scratch = env.writer.openScratch();
    scratch.commit({ events: [user('u2', 't2', 'tail question')], cursor: 'tail' });
    const tail = await env.ready();
    env.listen();
    commit(env, user('u1', 't1', 'old question'), user('u2', 't2', 'tail question'));
    expect((await env.ready()).generation).toBe(tail.generation);
    env.writer.promote();
    const promoted = await env.ready();
    expect(promoted.generation).not.toBe(tail.generation);
    expect(env.frames).toEqual([{ type: 'reset', generation: promoted.generation, reason: 'promoted' }]);
    expect(env.all().map(row => row.kind === 'user' && row.text)).toEqual(['old question', 'tail question']);
    env.close();
  });

  it('defers folding an empty rebuilt log and holds reset until multi-step refold catches up', async () => {
    const env = open(undefined, { stepRows: 2, rebuildSettleMs: 120 });
    turn(env, 1);
    await env.ready();
    env.listen();

    // Rebuilding empties the log before the source asynchronously writes replacement turns.
    env.writer.rebuild('identity-changed');
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(env.frames).toEqual([]);

    // Re-import writes multiple turns; with stepRows=2, folding takes multiple turns of the event loop,
    // and clients receive one `reset` only after every replacement row is folded (never an empty/partial snapshot).
    let rowsAtReset = -1;
    const stop = env.service.subscribe(S, 'main', change => {
      if (change.type === 'reset') rowsAtReset = env.all().length;
    });
    turn(env, 2);
    turn(env, 3);
    const rebuilt = await env.ready();
    stop();
    expect(env.frames).toEqual([{ type: 'reset', generation: rebuilt.generation, reason: 'rebuilt' }]);
    expect(rowsAtReset).toBe(env.all().length);
    expect(rowsAtReset).toBeGreaterThanOrEqual(4);

    // A rebuild that genuinely stays empty still emits `reset` once the grace window elapses.
    env.frames.length = 0;
    env.writer.rebuild('identity-changed');
    await new Promise(resolve => setTimeout(resolve, 180));
    expect(env.frames).toEqual([{ type: 'reset', generation: env.service.head(S, 'main')!.generation, reason: 'rebuilt' }]);
    expect(env.all()).toEqual([]);
    env.close();
  });

  it('files a run the transcript has not echoed after every row, and moves that row in place when the echo arrives', async () => {
    const env = open();
    turn(env, 1);
    await env.ready();
    env.listen();
    env.setRun(nativeRun('r2', 'queued', 'follow up', { delivery: 'queued' }));
    await new Promise(resolve => setTimeout(resolve, 30));
    const pending = env.all().at(-1)!;
    expect(pending).toMatchObject({ key: 'user:cmd-r2', kind: 'user', pending: 'queued', pos: PENDING_ROW_POS, runId: 'r2' });
    env.setRun(nativeRun('r2', 'running', 'follow up', { nativeMessageId: 'u2', nativeSessionId: 'chat-1', nativeTurnId: 't2' }));
    env.writer.turnStarted('t2', stamp(++tick), 'r2');
    commit(env, user('u2', 't2', 'follow up'));
    await new Promise(resolve => setTimeout(resolve, 30));
    const head = await env.ready();
    const echoed = env.all().find(row => row.key === 'user:cmd-r2')!;
    expect(echoed.pos).toBeLessThan(PENDING_ROW_POS);
    expect(echoed).not.toHaveProperty('pending');
    expect(echoed.rev).toBeGreaterThan(pending.rev);
    expect(env.frames.flatMap(frame => frame.type === 'rows' ? frame.deletes : [])).toEqual([]);
    expect(env.all().filter(row => row.kind === 'user')).toHaveLength(2);
    expectContiguous(env.frames, head.headSeq, pending.seq);
    env.close();
  });

  // docs/TURN-LIFECYCLE.md §1: a is stopped before the CLI records it, b replaces it and is echoed later,
  // stamped by the CLI's own clock after a was sent. Each was recorded in the journal at its write fence (T1).
  it('keeps a sent message the CLI never recorded when the next one replaces its turn', async () => {
    const env = open();
    const a = nativeRun('a', 'interrupted', 'review the change', { delivery: 'cancelled', stage: 'interrupted', nativeSessionId: 'chat-1' });
    const b = nativeRun('b', 'running', 'the change link', { nativeMessageId: 'ub', nativeSessionId: 'chat-1', nativeTurnId: 'tb' });
    env.setRun({ ...a, native: { ...a.native!, inputEntry: env.writer.inputSent('a', a.commandId, a.createdAt) } });
    env.setRun({ ...b, native: { ...b.native!, inputEntry: env.writer.inputSent('b', b.commandId, b.createdAt) } });
    env.writer.turnStarted('tb', stamp(++tick), 'b');
    commit(env, user('ub', 'tb', 'the change link'), answer('ab', 'tb', 'reading it'));
    await env.ready();
    await new Promise(resolve => setTimeout(resolve, 30));
    await env.ready();
    expect(env.all().filter(row => row.kind === 'user').map(row => row.key)).toEqual(['user:cmd-a', 'user:cmd-b']);
    env.close();
  });

  // A transcript written in batches: the turn before flushes its last rows after the next message's write fence.
  it('files a sent message after the rows of the turn before it, however late the log took them in', async () => {
    const env = open();
    env.writer.turnStarted('t1', stamp(++tick));
    commit(env, user('u1', 't1', 'first'), answer('a1', 't1', 'part one'));
    const c = nativeRun('c', 'running', 'next', { delivery: 'input_sent', nativeSessionId: 'chat-1' });
    env.setRun({ ...c, native: { ...c.native!, inputEntry: env.writer.inputSent('c', c.commandId, c.createdAt) } });
    commit(env, answer('a1b', 't1', 'part two'));
    await env.ready();
    await new Promise(resolve => setTimeout(resolve, 30));
    await env.ready();
    const keys = env.all().map(row => row.key);
    expect(keys.indexOf('user:cmd-c')).toBeGreaterThan(keys.indexOf('event:a1b'));
    env.close();
  });

  // Manual /compact sent via Riffet: PreCompact arrives after meta.input while /compact is still unechoed.
  // Compaction must stay below /compact both while running and after completion (whether or not the CLI echoes /compact).
  it('keeps a manual /compact above its compaction while running and after completion without unfreezing prior turns', async () => {
    const env = open();
    turn(env, 1);
    turn(env, 2);
    await env.ready();
    const compact = nativeRun('compact', 'running', '/compact', { delivery: 'input_sent', nativeSessionId: 'chat-1' });
    const entry = env.writer.inputSent('compact', compact.commandId, compact.createdAt);
    env.setRun({ ...compact, native: { ...compact.native!, inputEntry: entry } });
    const startedAt = stamp(++tick);
    env.writer.activities.apply({ id: 'claude:compaction:c1', kind: 'compaction', status: 'running', title: '上下文压缩', startedAt, compaction: { trigger: 'manual' } });
    await env.ready();

    // While running: /compact is above the running compaction and does not carry the prior turn's nativeTurnId.
    const during = env.all();
    const compactRow = during.find(row => row.key === 'user:cmd-compact')!;
    const activityRow = during.find(row => row.key === 'activity:claude:compaction:c1')!;
    expect(during.indexOf(compactRow)).toBeLessThan(during.indexOf(activityRow));
    expect(activityRow.event.nativeTurnId).toBeUndefined();
    expect(activityRow.turn).toBe(compactRow.turn);

    // After completion (even if the echoed /compact has a slightly later clock than startedAt): order stays stable via inputEntry.
    env.writer.activities.apply({ id: 'claude:compaction:c1', kind: 'compaction', status: 'completed', title: '上下文压缩', startedAt, endedAt: stamp(++tick), compaction: { trigger: 'manual', preTokens: 500, postTokens: 100 } });
    env.writer.turnStarted('t3', stamp(++tick));
    commit(env, { ...user('u3', 't3', '/compact'), data: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '/compact' }, commandId: compact.commandId }, createdAt: stamp(++tick) });
    env.writer.turnEnded('t3', 'completed', stamp(++tick));
    env.setRun({ ...compact, state: 'completed', native: { ...compact.native!, inputEntry: entry, delivery: 'observed', nativeMessageId: 'u3', nativeTurnId: 't3' } });
    await env.ready();

    const after = env.all();
    expect(after.slice(-2).map(row => [row.key, row.kind, row.turn])).toEqual([
      ['user:cmd-compact', 'user', 'run:compact'],
      ['activity:claude:compaction:c1', 'activity', 'run:compact'],
    ]);
    expect(withoutSeq(after)).toEqual(foldedFromScratch(env));
    env.close();
  });

  it('keeps a row within budget: long text as a preview with the whole row in a blob, tool output cut, images as blob URLs; the model output whole', async () => {
    const env = open();
    const long = 'x'.repeat(40 * 1024);
    const output40 = (fill: string) => ({ content: [{ type: 'content', content: { type: 'text', text: fill.repeat(40 * 1024) } }] });
    env.writer.turnStarted('t1', stamp(++tick));
    commit(env,
      user('u1', 't1', long),
      answer('a1', 't1', long),
      tool('k1', 't1', 'call-1', 'completed', output40('y')),
      ev('i1', 'agent_message_chunk', { content: { type: 'image', data: Buffer.from('png-bytes').toString('base64'), mimeType: 'image/png' } }, 't1'),
    );
    await env.ready();
    const rows = env.all();
    // The model's answer is the turn's output: sent whole, past the row budget.
    const answerRow = rows.find(row => row.key === 'event:a1') as Extract<TimelineRow, { kind: 'assistant' }>;
    expect(answerRow.text).toBe(long);
    expect(answerRow.truncated).toBeUndefined();
    for (const row of rows) if (row.kind !== 'assistant') expect(Buffer.byteLength(JSON.stringify(row))).toBeLessThanOrEqual(SYNC_BUDGET.rowBytes);
    const text = rows.find(row => row.kind === 'user') as Extract<TimelineRow, { kind: 'user' }>;
    expect(Buffer.byteLength(text.text)).toBe(SYNC_BUDGET.previewBytes);
    // Truncated journal-backed rows are expanded on demand without duplicating full row JSON into `blobs`.
    expect(env.journal.getBlob(text.truncated!.blobRef)).toBeUndefined();
    expect(JSON.parse(env.journal.sessionBlob(S, text.truncated!.blobRef)!.bytes().toString('utf8')).text).toBe(long);
    const output = rows.find(row => row.key === 'tool:call-1')!;
    expect(Buffer.byteLength(JSON.stringify(output.event.data))).toBeLessThan(SYNC_BUDGET.toolOutputBytes + 1024);
    expect(output.truncated).toBeDefined();
    expect(env.journal.getBlob(output.truncated!.blobRef)).toBeUndefined();
    expect(JSON.parse(env.journal.sessionBlob(S, output.truncated!.blobRef)!.bytes().toString('utf8')).event.data.content[0].content.text).toBe('y'.repeat(40 * 1024));
    const image = rows.find(row => row.kind === 'image') as Extract<TimelineRow, { kind: 'image' }>;
    const hash = image.src.split('/').at(-1)!;
    expect(image.src).toBe(`/api/sessions/${S}/blobs/${hash}`);
    expect(env.journal.sessionBlob(S, hash)?.bytes().toString()).toBe('png-bytes');
    expect(JSON.stringify(image.event.data)).not.toContain(Buffer.from('png-bytes').toString('base64'));
    // A cut row that changes invalidates its old truncated hash and expands to the new content, while images stay persisted.
    commit(env, tool('k1', 't1', 'call-1', 'completed', output40('z')));
    await env.ready();
    const next = env.all().find(row => row.key === 'tool:call-1')!;
    expect(next.truncated!.blobRef).not.toBe(output.truncated!.blobRef);
    expect(env.journal.sessionBlob(S, output.truncated!.blobRef)).toBeUndefined();
    expect(env.journal.getBlob(output.truncated!.blobRef)).toBeUndefined();
    expect(JSON.parse(env.journal.sessionBlob(S, next.truncated!.blobRef)!.bytes().toString('utf8')).event.data.content[0].content.text).toBe('z'.repeat(40 * 1024));
    expect(env.journal.sessionBlob(S, hash)?.bytes().toString()).toBe('png-bytes');
    env.close();
  });

  it('folds a burst of run and job changes once, after the debounce', async () => {
    const env = open(undefined, { debounceMs: 40 });
    env.writer.turnStarted('t1', stamp(++tick));
    commit(env, user('u1', 't1', 'run the suite'), tool('k1', 't1', 'bash-1', 'in_progress'));
    const head = await env.ready();
    env.listen();
    await env.ready();
    for (const status of ['running', 'succeeded'] as const) env.setJob({ toolCallId: 'bash-1', title: 'npm test', command: 'npm test', status });
    env.setRun(nativeRun('r2', 'queued', 'a', { delivery: 'queued' }));
    env.setRun(nativeRun('r3', 'queued', 'b', { delivery: 'queued' }));
    await new Promise(resolve => setTimeout(resolve, 15));
    expect(env.frames).toEqual([]);
    await new Promise(resolve => setTimeout(resolve, 60));
    const rows = env.frames.filter(frame => frame.type === 'rows');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ from: head.headSeq + 1 });
    expect(env.all().find(row => row.key === 'tool:bash-1')).toMatchObject({ job: { status: 'succeeded' } });
    expect(env.all().filter(row => row.kind === 'user' && row.pending === 'queued')).toHaveLength(2);
    env.close();
  });

  it('summarises a subagent lane on its tool row, including a resumed execution after the parent was frozen and restarted', async () => {
    let env = open(undefined, { debounceMs: 5 });
    env.writer.turnStarted('t1', stamp(++tick));
    commit(env, user('u1', 't1', 'review'), tool('k1', 't1', 'task-1', 'in_progress'));
    let child = env.writer.child('task-1', 'agent-7');
    const startedAt = stamp(++tick);
    child.turnStarted('c1', startedAt);
    env.writer.activities.apply({ id: 'claude:agent-7', kind: 'background_task', status: 'running', title: 'review', toolCallId: 'task-1', task: { kind: 'agent' }, startedAt, stop: { via: 'session' } });
    // A failed command that was seen changing a file: the change counts toward the parent row's summary.
    const changed = tool('c-t1', 'c1', 'sh-1', 'failed', { content: [{ type: 'diff', path: '/repo/a.ts', oldText: 'one\ntwo', newText: 'one\nTWO\nthree', observed: true }] });
    child.commit({ events: [answer('c-a1', 'c1', 'looking'), changed, answer('c-a2', 'c1', 'found it')], cursor: '1' });
    await env.ready('sub:task-1');
    await env.ready();
    expect(env.all().find(row => row.key === 'tool:task-1')).toMatchObject({
      subagent: { lane: 'sub:task-1', agentId: 'agent-7', turnId: 'c1', status: 'running', startedAt, running: true, rows: 3, changes: [{ path: '/repo/a.ts', added: 2, removed: 1, created: false }] },
      activity: { id: 'claude:agent-7', status: 'running', stop: { via: 'session' } },
    });
    expect(env.service.outline(S, 'main').turns[0]).toMatchObject({ hasUserMessage: true, hasAttachments: false });
    expect(env.service.outline(S, 'sub:task-1').turns[0]).toMatchObject({ hasUserMessage: false, hasAttachments: false });
    expect(withoutSeq(env.all('sub:task-1'))).toEqual(foldedFromScratch(env, 'sub:task-1'));

    const failedAt = stamp(++tick);
    child.turnEnded('c1', 'failed', failedAt);
    env.writer.activities.apply({ id: 'claude:agent-7', kind: 'background_task', status: 'failed', title: 'review', endedAt: failedAt });
    env.writer.turnEnded('t1', 'completed', stamp(++tick));
    turn(env, 2); // The parent tool now lives before the fold's open window.
    await env.ready('sub:task-1');
    await env.ready();
    expect(env.all().find(row => row.key === 'tool:task-1')).toMatchObject({ subagent: { status: 'failed', running: false }, activity: { status: 'failed' } });
    env.close();

    env = open();
    await env.ready();
    child = env.writer.child('task-1', 'agent-7');
    const resumedAt = stamp(++tick);
    child.turnStarted('c2', resumedAt); // No visible child rows yet: the start alone must update the parent.
    child.commit({ events: [answer('late-c1', 'c1', 'late old result')], cursor: '2' });
    await env.ready('sub:task-1');
    await env.ready();
    const resumed = env.all().find(row => row.key === 'tool:task-1');
    expect(resumed).toMatchObject({ subagent: { turnId: 'c2', status: 'running', startedAt: resumedAt, running: true, rows: 5 } });
    expect(resumed).toMatchObject({ activity: { id: 'claude:agent-7', status: 'failed', endedAt: failedAt } }); // The link retains the actual activity; a wake must not invent a live one.
    child.turnEnded('c2', 'completed', stamp(++tick));
    await env.ready('sub:task-1');
    await env.ready();
    expect(env.all().find(row => row.key === 'tool:task-1')).toMatchObject({ subagent: { turnId: 'c2', status: 'completed', running: false } });
    // Retract only a disproven binding/activity, retaining the actual tool and stored child history.
    env.writer.commit({ events: [], retire: [subagentMetaId('task-1'), 'claude:agent-7'], cursor: env.writer.cursor });
    await env.ready();
    expect(env.all().find(row => row.key === 'tool:task-1')).not.toHaveProperty('subagent');
    expect(env.all().find(row => row.key === 'tool:task-1')).not.toHaveProperty('activity');
    env.close();
    env = open();
    await env.ready();
    expect(env.all().find(row => row.key === 'tool:task-1')).not.toHaveProperty('subagent');
    expect(env.all().find(row => row.key === 'tool:task-1')).not.toHaveProperty('activity');
    env.writer.child('task-1', 'agent-7'); // Later authoritative metadata can establish the binding again.
    env.writer.activities.apply({ id: 'claude:agent-7', kind: 'background_task', status: 'completed', title: 'review', toolCallId: 'task-1', task: { kind: 'agent' }, startedAt, endedAt: stamp(++tick) });
    await env.ready();
    expect(env.all().find(row => row.key === 'tool:task-1')).toHaveProperty('subagent');
    env.close();
    env = open();
    await env.ready();
    expect(env.all().find(row => row.key === 'tool:task-1')).toHaveProperty('subagent');
    expect(env.all().find(row => row.key === 'tool:task-1')).toHaveProperty('activity');
    env.close();
  });

  it('links a shell background task to the tool row that started it, including after that row was frozen', async () => {
    const env = open();
    env.writer.turnStarted('t1', stamp(++tick));
    commit(env, user('u1', 't1', 'serve'), tool('k1', 't1', 'bash-1', 'completed'));
    const task = { id: 'claude:bg-1', kind: 'background_task', title: 'npm run dev', toolCallId: 'bash-1', task: { kind: 'shell', command: 'npm run dev' }, startedAt: stamp(++tick), stop: { via: 'protocol' } } as const;
    env.writer.activities.apply({ ...task, status: 'running' });
    await env.ready();
    const linked = env.all().find(row => row.key === 'tool:bash-1');
    expect(linked).toMatchObject({ activity: { id: 'claude:bg-1', status: 'running' } });
    expect(linked).not.toHaveProperty('subagent');
    env.writer.turnEnded('t1', 'completed', stamp(++tick));
    turn(env, 2); // The tool row now lives before the fold's open window.
    await env.ready();
    env.writer.activities.apply({ ...task, status: 'completed', endedAt: stamp(++tick) });
    await env.ready();
    const rows = env.all();
    expect(rows.find(row => row.key === 'tool:bash-1')).toMatchObject({ activity: { id: 'claude:bg-1', status: 'completed' } });
    // Its own row stays: a client hides it only while the linked tool row is loaded.
    expect(rows.find(row => row.kind === 'activity')).toMatchObject({ activity: { id: 'claude:bg-1', status: 'completed' } });
    env.close();
  });

  it('pages by place and cuts a snapshot into frames read one at a time', async () => {
    const env = open();
    for (let index = 1; index <= 40; index += 1) turn(env, index);
    const head = await env.ready();
    const all = env.all();
    // More changes than twice the budget: a snapshot of the newest rows instead of a delta.
    expect(env.service.changes(S, 'main', { generation: head.generation, after: 0, rows: 50 })).toMatchObject({ mode: 'snapshot', rows: all.slice(-50), hasBefore: true });
    expect(env.service.changes(S, 'main', { generation: head.generation, after: head.headSeq - 3, rows: 50 })).toMatchObject({ mode: 'delta', from: head.headSeq - 2, to: head.headSeq });
    const snapshot = env.service.snapshot(S, 'main', { rows: 50 });
    const parts = [...snapshot.parts()];
    expect(parts.at(-1)!.final).toBe(true);
    expect(parts.flatMap(part => part.rows)).toEqual(all.slice(-50));
    expect(snapshot.hasBefore).toBe(true);
    const page = env.service.page(S, 'main', { before: all.at(-50)!.pos, rows: 10 });
    expect(page.rows).toEqual(all.slice(-60, -50));
    expect(page).toMatchObject({ hasBefore: true, hasAfter: true });
    const around = env.service.page(S, 'main', { around: all[20]!.pos, rows: 10 });
    expect(around.rows).toEqual(all.slice(15, 25));
    env.close();
  });

  it('finds a query across the whole lane in place order, by what each row shows, and follows the lane as it changes', async () => {
    const env = open();
    for (let index = 1; index <= 30; index += 1) turn(env, index);
    env.writer.turnStarted('t31', stamp(++tick));
    commit(env, user('u31', 't31', 'Where is NEEDLE?'), answer('a31', 't31', '**Needle** one, `needle` two'),
      tool('k31', 't31', 'call-31', 'completed', { title: 'Read /work/app/needle.ts', locations: [{ path: '/work/app/needle.ts' }] }));
    env.writer.turnEnded('t31', 'completed', stamp(++tick));
    const head = await env.ready();
    const found = await env.service.find(S, 'main', 'needle', '/work/app');
    expect(found).toMatchObject({ generation: head.generation, headSeq: head.headSeq, total: 4 });
    expect(found.hits.map(hit => hit.count)).toEqual([1, 2, 1]);
    expect(found.hits.map(hit => hit.pos)).toEqual([...found.hits.map(hit => hit.pos)].sort((a, b) => a - b));
    // Markdown syntax is not what the page shows, and a path shows under the project root.
    expect((await env.service.find(S, 'main', '**needle', '/work/app')).total).toBe(0);
    expect((await env.service.find(S, 'main', '/work/app', '/work/app')).total).toBe(0);
    expect((await env.service.find(S, 'main', '   ')).hits).toEqual([]);
    // A hit far from the newest rows is reached by paging around its place.
    const early = await env.service.find(S, 'main', 'question 2');
    expect(early.hits.length).toBeGreaterThan(1);
    expect(env.service.page(S, 'main', { around: early.hits[0]!.pos, rows: 10 }).rows.some(row => row.key === early.hits[0]!.key)).toBe(true);
    // Rows added since the last find are counted on the next.
    env.writer.turnStarted('t32', stamp(++tick));
    commit(env, user('u32', 't32', 'needle again'));
    env.writer.turnEnded('t32', 'completed', stamp(++tick));
    await env.ready();
    expect((await env.service.find(S, 'main', 'NEEDLE', '/work/app')).total).toBe(5);
    env.writer.commit({ events: [answer('a31', 't31', 'changed')], retire: ['u32'], cursor: String(++cursor) });
    const revised = await env.ready();
    expect(await env.service.find(S, 'main', 'needle', '/work/app')).toMatchObject({ headSeq: revised.headSeq, total: 2 });
    env.close();
  });

  it('drops cached and in-flight searches even for runs with no journal generation', async () => {
    const env = open();
    try {
      env.setRun(nativeRun('r1', 'completed', 'needle', {}));
      await env.ready();
      expect((await env.service.find(S, 'main', 'needle')).total).toBe(1);
      const tables = new TimelineTables(env.db);
      const head = tables.head(S, 'main')!;
      const row = env.all()[0]!;
      const state = tables.rowState(S, 'main', row.key)!;
      const pending = ['needle', 'need'].map(query => env.service.find(S, 'main', query, '/work'));
      env.service.drop(S);
      const empty = env.service.find(S, 'main', 'needle');
      tables.putHead(head);
      tables.putRow(S, 'main', state, JSON.stringify({ ...row, text: 'new' }));
      const rebuilt = env.service.find(S, 'main', 'new', '/work');
      await Promise.all(pending.map(search => expect(search).rejects.toMatchObject({ code: 'SYNC_GENERATION_CHANGED' })));
      expect(await empty).toMatchObject({ headSeq: 0, total: 0, hits: [] });
      expect(await rebuilt).toMatchObject({ headSeq: head.headSeq, total: 1 });
      expect((await env.service.find(S, 'main', 'needle', '/work')).total).toBe(0);
    } finally { env.close(); }
  });

  it('catches up a concurrent find whose requested head advanced after the shared page was read', async () => {
    const env = open();
    try {
      turn(env, 1);
      const head = await env.ready();
      const tables = new TimelineTables(env.db);
      const finder = new LaneFinder(tables);
      const row = env.all().find(row => row.kind === 'assistant')!;
      const first = finder.find(S, 'main', head, 'answer');
      const next = { ...tables.head(S, 'main')!, headSeq: head.headSeq + 1 };
      const state = tables.rowState(S, 'main', row.key)!;
      tables.putRow(S, 'main', { ...state, seq: next.headSeq, rev: state.rev + 1, deleted: true, bytes: 0 }, '');
      tables.putHead(next);
      const second = finder.find(S, 'main', next, 'answer');
      expect(await first).toMatchObject({ headSeq: head.headSeq, total: 1 });
      expect(await second).toMatchObject({ headSeq: next.headSeq, total: 0 });
    } finally { env.close(); }
  });

  it('shares a paged search but never joins rows from different generations', async () => {
    const env = open();
    try {
      turn(env, 1);
      const head = await env.ready();
      const tables = new TimelineTables(env.db);
      const finder = new LaneFinder(tables, 1);
      const searches = ['question', 'answer'].map(query => finder.find(S, 'main', head, query));
      const rebuilt = { ...tables.head(S, 'main')!, generation: 'rebuilt' };
      tables.putHead(rebuilt);
      await Promise.all(searches.map(search => expect(search).rejects.toMatchObject({ code: 'SYNC_GENERATION_CHANGED' })));
      expect(await finder.find(S, 'main', rebuilt, 'answer')).toMatchObject({ generation: 'rebuilt', total: 1 });
    } finally { env.close(); }
  });

  it('returns window-independent toolSummaries including evicted subagent briefs and prioritizes running items when capped', async () => {
    const env = open();
    env.writer.turnStarted('t0', stamp(++tick));
    const longPrompt = 'p'.repeat(700);
    commit(env, user('u0', 't0', 'delegate'), tool('k0', 't0', 'task-early', 'in_progress', {
      rawInput: { description: '  Inspect parser  ', prompt: `  ${longPrompt}  ` },
    }));
    const child = env.writer.child('task-early', 'agent-early');
    child.turnStarted('c0', stamp(++tick));
    child.commit({ events: [answer('ca0', 'c0', 'working')], cursor: '1' });
    env.writer.activities.apply({
      id: 'claude:agent-early', kind: 'background_task', status: 'running', title: 'Inspect parser',
      toolCallId: 'task-early', task: { kind: 'agent' }, startedAt: stamp(++tick),
    });
    env.writer.turnEnded('t0', 'completed', stamp(++tick));
    // Push the spawning tool row far before a 50-row snapshot window, adding two completed jobs after it.
    for (let index = 1; index <= 25; index += 1) turn(env, index);
    await env.ready('sub:task-early');
    await env.ready();
    env.setJob({ toolCallId: 'call-24', title: 'done-1', command: 'echo 1', status: 'succeeded' });
    env.setJob({ toolCallId: 'call-25', title: 'done-2', command: 'echo 2', status: 'succeeded' });
    await new Promise(resolve => setTimeout(resolve, 25));
    await env.ready();

    const snap = [...env.service.snapshot(S, 'main', { rows: 50 }).parts()].flatMap(p => p.rows);
    expect(snap.some(row => row.key === 'tool:task-early')).toBe(false);

    const summaries = env.service.toolSummaries(S, 'main');
    expect(summaries.map(s => s.toolCallId)).toEqual(['task-early', 'call-24', 'call-25']);
    expect(summaries[0]).toMatchObject({
      key: 'tool:task-early',
      toolCallId: 'task-early',
      subagent: { lane: 'sub:task-early', agentId: 'agent-early', running: true },
      activity: { id: 'claude:agent-early', status: 'running' },
      brief: { title: 'Inspect parser', detail: 'p'.repeat(500) },
    });

    // When capped to 2, the running subagent is kept alongside the newest completed job.
    expect(env.service.toolSummaries(S, 'main', 2).map(s => s.toolCallId)).toEqual(['task-early', 'call-25']);
    env.close();
  });
});
