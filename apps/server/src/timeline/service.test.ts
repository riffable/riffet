import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type FoldChat } from './fold.js';
import { turnMetaId } from '../journal/ingest.js';
import { WorkspaceService } from '../workspace/index.js';
import { SessionMedia } from './media.js';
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
  it('joins historical Claude clear echoes across native chats and preserves a later terminal clear', async () => {
    let chat: FoldChat = { nativeSessionId: 'chat-1' };
    const options = { chat: () => chat, stepRows: 1 };
    const newTopic = (id: string, nativeSessionId: string) => nativeRun(id, 'completed', '/new', {
      backendId: 'claude', nativeSessionId, delivery: 'input_sent', slashCommand: true, renderedText: '/clear',
      timings: { dispatchAt: Date.parse(stamp(tick + 1)), inputSentAt: Date.parse(stamp(tick + 4)) },
    });
    let env = open(undefined, options);
    const first = newTopic('new-1', 'chat-1');
    env.setRun(first);
    const firstClear = user('claude:chat-4:first:0', 'first', '/clear');
    commit(env, firstClear);
    await env.ready();

    // A rebuild can stamp every echo with the same latest native chat, even through repeated /new.
    tick += 5;
    const second = newTopic('new-2', 'chat-2');
    env.setRun(second);
    const secondClear = user('claude:chat-4:second:0', 'second', '/clear');
    commit(env, secondClear);
    // Historical literal `/new` sends that did not wait for rebind can record `/clear` right after inputSentAt.
    tick += 5;
    const literalNew = nativeRun('new-literal', 'completed', '/new', {
      backendId: 'claude', nativeSessionId: 'chat-2b', delivery: 'input_sent', slashCommand: true, renderedText: '/new',
      timings: { dispatchAt: Date.parse(stamp(tick)), inputSentAt: Date.parse(stamp(tick)) + 150 },
    });
    env.setRun(literalNew);
    const literalClear = user('claude:chat-4:literal:0', 'literal', '/clear');
    commit(env, literalClear);
    tick += 6;
    const unrecorded = newTopic('new-3', 'chat-3');
    chat = { nativeSessionId: 'chat-4', previousNativeSessionIds: ['chat-1', 'chat-2', 'chat-2b', 'chat-3'] };
    env.setRun(unrecorded);
    tick += 5;
    const manualClear = user('claude:chat-4:manual:0', 'manual', '/clear');
    commit(env, manualClear);
    await env.ready();

    const rows = env.all();
    expect(rows.flatMap(row => row.kind === 'user' ? [[row.text, row.event.nativeId, row.runId]] : [])).toEqual([
      ['/new', firstClear.nativeId, first.id], ['/new', secondClear.nativeId, second.id],
      ['/new', literalClear.nativeId, literalNew.id], ['/new', undefined, unrecorded.id],
      ['/clear', manualClear.nativeId, undefined],
    ]);
    expect(withoutSeq(rows)).toEqual(foldedFromScratch(env));
    env.close();

    env = open(undefined, options);
    env.runs.push(first, second, literalNew, unrecorded);
    try {
      await env.ready();
      expect(env.all()).toEqual(rows);
    } finally { env.close(); }
  });

  it('merges a falsely split continuation back into its original turn across restart', async () => {
    let env = open(undefined, { stepRows: 1 });
    commit(env, user('original', 't1', 'work'));
    env.writer.turnEnded('t1', 'failed', stamp(++tick), 'transient error');
    const continued = answer('continued', 't2', 'still working');
    commit(env, continued);
    const head = await env.ready();
    env.writer.transaction(() => {
      env.writer.turnReopened('t1', stamp(++tick));
      env.writer.commit({ events: [{ ...continued, nativeTurnId: 't1' }], retire: [turnMetaId('t2', 'started'), turnMetaId('t2', 'ended')], cursor: String(++cursor) });
    });
    await env.ready();
    expect(env.journal.projection(S)).toMatchObject({ state: 'running', activeTurnId: 't1', turnCount: 1 });
    expect(env.journal.projection(S).turns[0]?.events).toBe(2);
    expect(env.service.outline(S, 'main').turns).toHaveLength(1);
    expect(env.service.outline(S, 'main').turns[0]).toMatchObject({ turnId: 't1', status: 'running' });
    env.writer.turnEnded('t1', 'completed', stamp(++tick));
    await env.ready();
    const rows = env.all();
    env.close();
    env = open();
    expect((await env.ready()).generation).toBe(head.generation);
    expect(env.all()).toEqual(rows);
    expect(env.service.outline(S, 'main').turns).toHaveLength(1);
    env.close();
  });

  it('serves an image only when a tool call of the session named its path, and only if its bytes are an image', async () => {
    const env = open();
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]), Buffer.from('IHDR'), Buffer.from([0, 0, 0, 1, 0, 0, 0, 1])]);
    const named = join(dir, 'named.png'), viaContent = join(dir, 'content.png'), unnamed = join(dir, 'unnamed.png'), notImage = join(dir, 'notes.png');
    await Promise.all([named, viaContent, unnamed].map(path => writeFile(path, png)));
    await writeFile(notImage, 'not an image');
    env.writer.turnStarted('t1', stamp(++tick));
    commit(env, user('u1', 't1', 'look'), tool('k1', 't1', 'call-1', 'completed', { locations: [{ path: named }, { path: notImage }] }),
      tool('k2', 't1', 'call-2', 'completed', { content: [{ type: 'content', content: { type: 'image', path: viaContent } }] }));
    env.writer.turnEnded('t1', 'completed', stamp(++tick));
    await env.ready();

    const workspace = new WorkspaceService({ stateDir: join(dir, '.state') });
    const mediaFor = (project: string) => new SessionMedia(id => env.service.namedPaths(id), id => env.service.revision(id), () => env.ready(), (_id, path, allowOutside) => workspace.readPreviewImage(project, path, { allowOutside }));
    const media = mediaFor(dir);
    expect(await media.read(S, named, false)).toMatchObject({ type: 'image/png' });
    expect(await media.read(S, viaContent, false)).toMatchObject({ type: 'image/png' });
    // An image the conversation never named, a named file that is no image, and another conversation's path are all absent.
    expect(await media.read(S, unnamed, false)).toBeUndefined();
    expect(await media.read(S, notImage, false)).toBeUndefined();
    expect(await media.read('other-session', named, false)).toBeUndefined();
    expect(await media.read(S, `${dir}/../${dir.split('/').at(-1)}/named.png`, false)).toBeUndefined();
    // A named file outside the project is read only where the request may read outside it.
    await mkdir(join(dir, 'project'));
    const inside = mediaFor(join(dir, 'project'));
    expect(await inside.read(S, named, false)).toBeUndefined();
    expect(await inside.read(S, named, true)).toMatchObject({ type: 'image/png' });
    // An image named after the set was built is found without waiting.
    const later = join(dir, 'later.png');
    await writeFile(later, png);
    expect(await media.read(S, later, false)).toBeUndefined();
    env.writer.turnStarted('t2', stamp(++tick));
    commit(env, user('u2', 't2', 'again'), tool('k3', 't2', 'call-3', 'completed', { locations: [{ path: later }] }));
    env.writer.turnEnded('t2', 'completed', stamp(++tick));
    expect(await media.read(S, later, false)).toMatchObject({ type: 'image/png' });
    env.close();
  });

  it('numbers every changed or deleted row with the next lane seq, contiguous across appends, versions and deletes', async () => {
    const env = open();
    env.writer.turnStarted('t1', stamp(++tick));
    commit(env, user('u1', 't1', 'hello'), tool('k1', 't1', 'call-1', 'in_progress'));
    const start = await env.ready();
    env.listen();
    commit(env, tool('k1', 't1', 'call-1', 'completed'));
    await env.ready();
    commit(env, answer('a1', 't1', 'draft answer'));
    await env.ready();
    env.writer.commit({ events: [answer('a2', 't1', 'final answer')], retire: ['a1'], cursor: String(++cursor) });
    const head = await env.ready();

    expectContiguous(env.frames, head.headSeq, start.headSeq + 1);
    const rows = env.frames.flatMap(frame => frame.type === 'rows' ? frame.upserts : []);
    expect(rows.filter(row => row.key === 'tool:call-1').map(row => [row.rev, (row.event.data as { status: string }).status])).toEqual([[2, 'completed']]);
    expect(env.frames.flatMap(frame => frame.type === 'rows' ? frame.deletes : [])).toEqual(['event:a1']);
    // A delta from any seq the client held is the rows that changed since, ending at the head.
    const delta = env.service.changes(S, 'main', { generation: head.generation, after: 2 });
    expect(delta).toMatchObject({ mode: 'delta', from: 3, to: head.headSeq, deletes: ['event:a1'] });
    expect(withoutSeq(env.all())).toEqual(foldedFromScratch(env));
    // A stale generation, or more changes than twice the budget, is answered with a snapshot.
    expect(env.service.changes(S, 'main', { generation: 'stale', after: 2 }).mode).toBe('snapshot');
    env.close();
  });

  it('keeps rows and seqs across a restart and folds only the open turn again', async () => {
    let env = open();
    for (let index = 1; index <= 4; index += 1) turn(env, index);
    env.writer.turnStarted('t5', stamp(++tick));
    commit(env, user('u5', 't5', 'open question'), answer('a5', 't5', 'thinking about it'));
    const before = await env.ready();
    const rows = env.all();
    const outline = env.service.outline(S, 'main');
    expect(outline.turns.map(item => [item.turnId, item.status, item.rows])).toEqual([
      ['t1', 'completed', 3], ['t2', 'completed', 3], ['t3', 'completed', 3], ['t4', 'completed', 3], ['t5', 'running', 2],
    ]);
    const foldedThrough = (env.db.prepare('SELECT folded_through FROM timeline_heads WHERE session_id=? AND lane=?').get(S, 'main') as { folded_through: number }).folded_through;
    // The window moved to the open turn: everything before its prompt is folded for good.
    expect(foldedThrough).toBe(env.journal.locate(S, 'u5')!.identity - 1);
    env.close();

    env = open();
    const after = await env.ready();
    expect(after).toEqual(before);
    expect(env.all()).toEqual(rows);
    expect(Math.min(...env.ranges)).toBeGreaterThanOrEqual(foldedThrough);
    // A restart then carries on numbering where it was.
    commit(env, answer('a6', 't5', 'done'));
    const next = await env.ready();
    expect(next.headSeq).toBe(before.headSeq + 1);
    expect(withoutSeq(env.all())).toEqual(foldedFromScratch(env));
    env.close();
  });

  it('keeps a revised answer joinable and reprojects when a tail revision changes its target', async () => {
    const env = open();
    try {
      env.writer.turnStarted('t1', stamp(++tick));
      const append = async (...events: ReturnType<typeof ev>[]) => {
        commit(env, ...events);
        await env.ready();
        expect(withoutSeq(env.all())).toEqual(foldedFromScratch(env));
      };
      await append(user('u1', 't1', 'question'), answer('1:a:0', 't1', 'hel'));
      await append(answer('1:a:0', 't1', 'hello'), answer('1:a:1', 't1', ' there'));
      await append(answer('1:a:1', 't1', ' world'));
      await append(tool('k1', 't1', 'call-1', 'in_progress'), tool('k2', 't1', 'call-2', 'in_progress'));
      await append(tool('k2', 't1', 'call-1', 'completed'));
      await append(answer('1:a:2', 't1', 'more'));
      await append(ev('1:a:2', 'agent_message_chunk', { phase: 'final_answer', content: { type: 'text', text: '' } }, 't1'));
    } finally { env.close(); }
  });

  it('restores a reopened turn and its live draft in place, including a frozen turn after restart', async () => {
    let env = open();
    const run = nativeRun('r1', 'interrupted', 'question', { nativeMessageId: 'u1', nativeSessionId: 'chat-1', nativeTurnId: 't1' });
    env.runs.push(run);
    env.writer.turnStarted('t1', stamp(++tick), 'r1');
    commit(env, user('u1', 't1', 'question'));
    env.writer.commit({ events: [], drafts: [{ finalId: 'a1', event: answer('a1', 't1', 'working') }], cursor: String(++cursor) });
    const head = await env.ready();
    const first = env.all().find(row => row.key === 'event:a1')!;
    expect(first).toBeDefined();
    env.writer.turnEnded('t1', 'interrupted', stamp(++tick));
    await env.ready();
    expect(env.all().some(row => row.key === first.key)).toBe(false);
    expect(env.service.outline(S, 'main').turns[0]?.status).toBe('interrupted');

    // No new draft row is needed: a replay of the same native chunk is deduplicated by the journal.
    env.writer.turnReopened('t1', stamp(++tick));
    await env.ready();
    expect(env.all().find(row => row.key === first.key)).toMatchObject({ key: first.key, pos: first.pos, text: 'working' });
    const resumed = env.service.outline(S, 'main').turns[0]!;
    expect(resumed.status).toBe('running');
    expect(resumed).not.toHaveProperty('endedAt');
    expect(resumed).not.toHaveProperty('endPos');
    env.writer.commit({ events: [], drafts: [{ finalId: 'a1', event: answer('a1', 't1', 'still working') }], cursor: String(++cursor) });
    await env.ready();
    expect(env.all().find(row => row.key === first.key)).toMatchObject({ pos: first.pos, text: 'still working' });
    const rows = env.all();
    const beforeRestart = await env.ready();
    env.close();

    env = open();
    env.runs.push(run);
    expect(await env.ready()).toEqual(beforeRestart);
    expect(env.all()).toEqual(rows);
    env.writer.turnEnded('t1', 'completed', stamp(++tick));
    commit(env, user('u2', 't2', 'next question'));
    await env.ready();
    const foldedThrough = (env.db.prepare('SELECT folded_through FROM timeline_heads WHERE session_id=? AND lane=?').get(S, 'main') as { folded_through: number }).folded_through;
    expect(env.journal.locate(S, 'u1')!.identity).toBeLessThanOrEqual(foldedThrough);
    env.close();

    // A restart must invalidate an already frozen outline without changing the lane's generation.
    env = open(undefined, { stepRows: 1 });
    env.runs.push(run);
    env.writer.turnReopened('t1', stamp(++tick));
    env.writer.commit({ events: [], drafts: [{ finalId: 'a1', event: answer('a1', 't1', 'recovered') }], cursor: String(++cursor) });
    const recovered = await env.ready();
    expect(recovered.generation).toBe(head.generation);
    expect(env.all().find(row => row.key === first.key)).toMatchObject({ pos: first.pos, text: 'recovered' });
    expect(env.service.outline(S, 'main').turns.find(turn => turn.turnId === 't1')).toMatchObject({ status: 'running' });
    env.close();
  });

  it('retains an interruption reason once across restart and removes it when the turn reopens', async () => {
    let env = open(undefined, { stepRows: 1 });
    env.writer.turnStarted('t1', stamp(++tick));
    commit(env, user('u1', 't1', 'question'), ev('cancelled', 'run_cancelled', {}, 't1'));
    env.writer.turnEnded('t1', 'interrupted', stamp(++tick), 'runtime and child work ended');
    await env.ready();
    const rows = env.all().filter(row => row.kind === 'status');
    expect(rows).toHaveLength(1);
    expect(rows[0].event.data).toMatchObject({ reason: 'runtime and child work ended' });
    const run = nativeRun('forced', 'interrupted', 'question', { nativeSessionId: 'chat-1', nativeTurnId: 't1',
      diagnostic: { code: 'NATIVE_STOP_FORCED', message: 'forced stop scope', at: stamp(++tick) } });
    env.setRun(run);
    await env.ready();
    const forcedRows = env.all().filter(row => row.kind === 'status');
    expect(forcedRows).toHaveLength(1);
    expect(forcedRows[0].event.data).toMatchObject({ reason: 'runtime and child work ended\nforced stop scope' });
    env.close();
    env = open(undefined, { stepRows: 1 });
    env.runs.push(run);
    await env.ready();
    expect(env.all().filter(row => row.kind === 'status')).toEqual(forcedRows);
    env.writer.turnReopened('t1', stamp(++tick));
    await env.ready();
    expect(env.all().filter(row => row.kind === 'status')).toEqual([]);
    env.close();
  });

  it('derives one durable failure per native turn, including autonomous turns, frozen corrections and reopening', async () => {
    let env = open(undefined, { stepRows: 1 });
    env.writer.turnStarted('t1', stamp(++tick));
    commit(env, user('u1', 't1', 'CLI question'));
    const endedAt = stamp(++tick);
    env.writer.turnEnded('t1', 'failed', endedAt, 'provider failed');
    const firstHead = await env.ready();
    const failure = env.all().find(row => row.kind === 'status')!;
    expect(failure).toMatchObject({ kind: 'status', text: 'provider failed', turn: `native:${S}:t1`, event: { nativeTurnId: 't1' } });
    // Riffet command/steer outcomes settle runs but do not repeat the turn's failure.
    commit(env, ev('outcome-1', 'run_failed', { error: 'provider failed' }, 't1'), ev('outcome-2', 'run_failed', { error: 'provider failed' }, 't1'));
    await env.ready();
    expect(env.all().filter(row => row.kind === 'status')).toHaveLength(1);
    turn(env, 2);
    const before = await env.ready();
    const oldRows = env.all();
    env.close();
    env = open(undefined, { stepRows: 1 });
    expect(await env.ready()).toEqual(before);
    expect(env.all()).toEqual(oldRows);
    env.writer.turnEnded('t1', 'failed', endedAt, 'specific provider failure');
    await env.ready();
    expect(env.all().filter(row => row.kind === 'status')).toEqual([expect.objectContaining({ key: failure.key, pos: failure.pos, text: 'specific provider failure' })]);
    const stable = await env.ready();
    env.writer.turnEnded('t1', 'failed', endedAt, 'specific provider failure');
    expect(await env.ready()).toEqual(stable);
    env.writer.turnReopened('t1', stamp(++tick));
    await env.ready();
    // Reopened turn has no terminal error, including legacy outcomes read from its former end.
    expect(env.all().filter(row => row.kind === 'status')).toEqual([]);
    env.writer.turnEnded('t1', 'completed', stamp(++tick));
    const completed = await env.ready();
    expect(completed.generation).toBe(firstHead.generation);
    expect(env.service.outline(S, 'main').turns.find(turn => turn.turnId === 't1')?.status).toBe('completed');

    // The original end identity survives an interrupted -> reopened -> failed execution.
    env.writer.turnStarted('t3', stamp(++tick));
    commit(env, user('u3', 't3', 'resume after interruption'));
    commit(env, ev('cancelled-3', 'run_cancelled', { reason: 'interrupted' }, 't3'));
    env.writer.turnEnded('t3', 'interrupted', stamp(++tick));
    await env.ready();
    expect(env.all().filter(row => row.kind === 'status')).toHaveLength(1);
    env.writer.turnReopened('t3', stamp(++tick));
    await env.ready();
    expect(env.all().filter(row => row.kind === 'status')).toEqual([]);
    commit(env, answer('a3-resumed', 't3', 'new content after the original end'));
    const failedAgainAt = stamp(++tick);
    env.writer.turnEnded('t3', 'failed', failedAgainAt, 'resumed provider failure');
    await env.ready();
    const resumedRows = env.all();
    const resumedContent = resumedRows.find(row => row.key === 'event:a3-resumed')!;
    const resumedFailure = resumedRows.find(row => row.kind === 'status')!;
    expect(resumedRows.filter(row => row.kind === 'status')).toHaveLength(1);
    expect(resumedFailure).toMatchObject({ text: 'resumed provider failure', turn: resumedContent.turn });
    expect(Number.isInteger(resumedFailure.pos)).toBe(true);
    expect(resumedFailure.pos).toBeGreaterThan(resumedContent.pos);
    // Later turn metadata and a text-only error correction must not move the historical failure.
    turn(env, 4);
    await env.ready();
    env.writer.turnEnded('t3', 'failed', failedAgainAt, 'resumed provider failure detail');
    const correctedHead = await env.ready();
    expect(env.all().find(row => row.key === resumedFailure.key)).toMatchObject({ pos: resumedFailure.pos, text: 'resumed provider failure detail' });
    const correctedRows = env.all();
    env.close();
    env = open(undefined, { stepRows: 1 });
    expect(await env.ready()).toEqual(correctedHead);
    expect(env.all()).toEqual(correctedRows);
    env.close();
  });

  it('projects a bare failed end after its tools and recovers the exact owner Run error after reopening', async () => {
    let env = open(undefined, { stepRows: 1 });
    const owner = nativeRun('owner', 'running', 'run the tool', {
      nativeSessionId: 'chat-1', nativeTurnId: 't1', nativeMessageId: 'u1',
    });
    env.setRun(owner);
    commit(env, user('u1', 't1', owner.prompt), tool('k1', 't1', 'call-1', 'completed'));
    const endedAt = stamp(++tick);
    env.writer.turnEnded('t1', 'failed', endedAt);
    await env.ready();
    const bare = env.all().find(row => row.kind === 'status');
    expect(bare).toMatchObject({ kind: 'status', tone: 'danger', text: '任务失败', turn: 'run:owner' });
    const storedBare = env.db.prepare('SELECT payload,digest,bytes FROM timeline_rows WHERE session_id=? AND key=?')
      .get(S, bare!.key) as { payload: string; digest: string; bytes: number };

    const error = 'Network Error\nThe model provider did not respond.';
    const failed = { ...owner, state: 'failed' as const, error, native: { ...owner.native!, delivery: 'failed' as const, stage: 'provider_failed' as const } };
    env.setRun(failed);
    await env.ready();
    const rows = env.all().filter(row => row.turn === 'run:owner');
    expect(rows.map(row => row.kind)).toEqual(['user', 'tool', 'status']);
    expect(rows.at(-1)).toMatchObject({ key: bare!.key, pos: bare!.pos, text: 'Network Error', detail: error, event: { data: { error }, nativeTurnId: 't1' } });
    turn(env, 2);
    await env.ready();

    // A steering Run and an older chat cannot supply this native turn's error.
    env.setRun({ ...nativeRun('steer', 'failed', 'keep working', { ...failed.native, nativeMessageId: 'steer-message', intent: 'steer', ownerRunId: owner.id }), error: 'steering failed' });
    env.setRun({ ...nativeRun('other-chat', 'failed', 'old question', { ...failed.native, nativeMessageId: 'old-message', nativeSessionId: 'chat-0' }), error: 'other chat failed' });
    env.setRun({ ...nativeRun('unsent', 'failed', 'could not send', { nativeSessionId: 'chat-1', delivery: 'failed' }), error: 'send failed' });
    await env.ready();
    expect(env.all().filter(row => row.kind === 'status')).toEqual([expect.objectContaining({ key: bare!.key, detail: error })]);

    // A previously folded cache omitted this row altogether. Reopening derives it from the Run.
    env.db.prepare('DELETE FROM timeline_rows WHERE key=?').run(bare!.key);
    env.db.prepare("UPDATE timeline_heads SET generation='old-fold',fold_version=10 WHERE session_id=? AND lane='main'").run(S);
    env.close();
    env = open(undefined, { stepRows: 1 });
    env.runs.push(failed);
    await env.ready();
    const replayed = env.all().filter(row => row.turn === 'run:owner');
    expect(replayed.map(row => row.kind)).toEqual(['user', 'tool', 'status']);
    expect(replayed.at(-1)).toMatchObject({ key: bare!.key, pos: bare!.pos, detail: error });
    env.close();

    // Restore a current-generation cache whose frozen failure was written before the Run error.
    env = open();
    env.db.prepare('UPDATE timeline_rows SET payload=?,digest=?,bytes=? WHERE session_id=? AND key=?')
      .run(storedBare.payload, storedBare.digest, storedBare.bytes, S, bare!.key);
    env.runs.push(failed);
    await env.ready();
    expect(env.all().filter(row => row.kind === 'status')).toEqual([expect.objectContaining({ key: bare!.key, pos: bare!.pos, detail: error })]);
    // A later journal failure takes precedence over the Run without duplicating or moving the row.
    commit(env, ev('late-provider-failure', 'run_failed', { error: 'More specific provider failure' }, 't1'), ev('bare-command-end', 'run_failed', {}, 't1'));
    const legacyHead = await env.ready();
    expect(env.all().filter(row => row.kind === 'status')).toEqual([expect.objectContaining({ key: bare!.key, pos: bare!.pos, text: 'More specific provider failure' })]);
    env.close();

    env = open();
    env.runs.push(failed);
    expect(await env.ready()).toEqual(legacyHead);
    expect(env.ranges[0]).toBeGreaterThan(env.journal.locate(S, turnMetaId('t1', 'started'))!.identity);
    env.close();
  });

  it('folds a long log a bounded step per turn of the event loop, to the same rows, and resumes a fold cut short by a restart', async () => {
    const path = join(dir, 'state.db');
    let env = open(path, { stepRows: 7 });
    for (let index = 1; index <= 12; index += 1) turn(env, index);
    env.writer.turnStarted('t13', stamp(++tick));
    commit(env, user('u13', 't13', 'open question'), answer('a13', 't13', 'thinking'));
    env.listen();
    // The first step folds part of the log and the rest follows; nobody waiting is answered before the end.
    let steps = 0;
    const range = env.journal.range.bind(env.journal);
    env.journal.range = (key, after, limit) => { steps += 1; return range(key, after, limit); };
    const head = await env.ready();
    expect(steps).toBeGreaterThan(5);
    expect(head.headSeq).toBeGreaterThan(0);
    expectContiguous(env.frames, head.headSeq);
    expect(withoutSeq(env.all())).toEqual(foldedFromScratch(env));
    env.close();

    // A restart in the middle of a fold: the stored head says how far it got, the next open goes on from there.
    env = open(path, { stepRows: 7 });
    for (let index = 14; index <= 20; index += 1) turn(env, index);
    env.service.subscribe(S, 'main', () => undefined);
    await new Promise(resolve => setImmediate(resolve));
    env.close();
    env = open(path, { stepRows: 7 });
    await env.ready();
    expect(withoutSeq(env.all())).toEqual(foldedFromScratch(env));
    env.close();
  });

  it('announces the turn of a queued message replaced by its steer as gone, with no rows', async () => {
    const env = open();
    env.writer.turnStarted('t1', stamp(++tick));
    commit(env, user('u1', 't1', 'hello'));
    env.runs.push(nativeRun('r0', 'running', 'hello', { nativeMessageId: 'u1', nativeSessionId: 'chat-1', nativeTurnId: 't1' }));
    await env.ready();
    env.listen();
    let queued = nativeRun('q0', 'queued', 'again', { delivery: 'queued' });
    env.setRun(queued);
    await env.ready();
    // Each steer replaces the queued row and, not reaching the turn, comes back as the next message (`requeueSteer`).
    for (const id of ['s1', 's2']) {
      const steer = nativeRun(id, 'queued', 'again', { intent: 'steer', delivery: 'queued', stage: 'steer_pending', nativeSessionId: 'chat-1', nativeTurnId: 't1', sourceRunId: queued.id });
      env.setRun(steer);
      env.setRun({ ...queued, state: 'cancelled', updatedAt: stamp(++tick), native: { ...queued.native!, delivery: 'cancelled', stage: 'steer_replaced' } });
      await env.ready();
      queued = { ...steer, updatedAt: stamp(++tick), native: { ...steer.native!, intent: undefined, nativeTurnId: undefined, delivery: 'queued', stage: 'steer_fallback' } };
      env.setRun(queued);
      await env.ready();
    }
    const announced = new Map<string, number>();
    for (const frame of env.frames) if (frame.type === 'outline') for (const turn of frame.turns) announced.set(turn.turn, turn.rows);
    expect(Object.fromEntries(announced)).toMatchObject({ 'run:q0': 0, 'run:s1': 0 });
    expect(announced.get('run:s2')).toBeGreaterThan(0);
    expect(env.service.outline(S, 'main').turns.map(turn => turn.turn)).toEqual(['run:r0', 'run:s2']);
    env.close();
  });

  it('takes up a run that changed while the lane was not folded (a restart) even in a turn folded for good', async () => {
    const path = join(dir, 'state.db');
    let env = open(path);
    for (let index = 1; index <= 3; index += 1) turn(env, index);
    await env.ready();
    const foldedThrough = (env.db.prepare('SELECT folded_through FROM timeline_heads WHERE session_id=? AND lane=?').get(S, 'main') as { folded_through: number }).folded_through;
    expect(env.journal.locate(S, 'u1')!.identity).toBeLessThanOrEqual(foldedThrough);
    expect(env.all().some(row => row.runId)).toBe(false);
    env.close();

    // The first prompt's receipt was recorded before the timeline came back up (`recoverInterruptedRuns`, a
    // debounce cut short by the shutdown): its row, in a turn folded for good, now belongs to the run.
    env = open(path);
    const reference = {
      sessionId: 'source-session', title: 'Database research', backendId: 'claude' as const, projectName: 'Riffet',
      capturedAt: stamp(tick), snapshotRef: 'a'.repeat(64), excerpt: 'SQLite keeps the data local.',
      coverage: { source: 'journal' as const, completeness: 'partial' as const, messages: 2, bytes: 90 },
    };
    env.runs.push({ ...nativeRun('r1', 'completed', 'The original user request', {
      nativeMessageId: 'u1', nativeSessionId: 'chat-1', nativeTurnId: 't1', contextSnapshots: [reference],
    }), updatedAt: new Date(Date.now() + 1000).toISOString() });
    await env.ready();
    const referenced = env.all().find(row => row.runId === 'r1');
    expect(referenced).toMatchObject({ text: 'The original user request', references: [reference] });
    expect(referenced?.event.data.content).not.toHaveProperty('text');
    expect(withoutSeq(env.all())).toEqual(foldedFromScratch(env));
    env.close();
    // The stored row owns the reference even when the recent Run list no longer carries this message.
    env = open(path);
    expect(env.all().find(row => row.runId === 'r1')).toMatchObject({ references: [reference] });
    env.close();
  });

  it('folds back into a finished turn when something reaches it, and patches an activity in place', async () => {
    const env = open();
    turn(env, 1);
    env.writer.turnStarted('t2', stamp(++tick));
    env.writer.activities.apply({ id: 'claude:c1', kind: 'background_task', status: 'running', title: 'npm test', startedAt: stamp(++tick) });
    commit(env, user('u2', 't2', 'second'));
    env.writer.turnEnded('t2', 'completed', stamp(++tick));
    env.writer.turnStarted('t3', stamp(++tick));
    commit(env, user('u3', 't3', 'third'), answer('a3', 't3', 'on it'));
    await env.ready();
    // Late: a new version of turn 1's tool card, and the activity of turn 2 finishing.
    commit(env, tool('k1', 't1', 'call-1', 'failed'));
    env.writer.activities.apply({ id: 'claude:c1', kind: 'background_task', status: 'completed', title: 'npm test', startedAt: stamp(tick), endedAt: stamp(++tick) });
    await env.ready();
    const rows = env.all();
    expect(rows.find(row => row.key === 'tool:call-1')?.event.data.status).toBe('failed');
    expect(rows.find(row => row.kind === 'activity')).toMatchObject({ activity: { status: 'completed' } });
    expect(withoutSeq(rows)).toEqual(foldedFromScratch(env));
    env.close();
  });

  it('keeps a compaction Claude logged before its `/compact` when the window moves to that command', async () => {
    const env = open();
    turn(env, 1);
    // Claude 2.1.322: the compaction (its hook, boundary, summary) is logged before the command, which keeps when it was typed.
    const typed = stamp(++tick);
    env.writer.activities.apply({ id: 'claude:compaction:c1', kind: 'compaction', status: 'running', title: 'compact', startedAt: stamp(++tick), compaction: { trigger: 'manual' } });
    env.writer.activities.apply({ id: 'claude:compaction:c1', kind: 'compaction', status: 'completed', title: 'compact', startedAt: stamp(tick), endedAt: stamp(++tick), compaction: { trigger: 'manual' } });
    env.writer.turnStarted('t2', typed);
    commit(env, { ...user('u2', 't2', '/compact'), createdAt: typed });
    env.writer.turnEnded('t2', 'completed', stamp(++tick));
    await env.ready();
    const rows = env.all();
    expect(rows.slice(-2).map(row => [row.kind, row.turn])).toEqual([['user', 'native:session-1:t2'], ['activity', 'native:session-1:t2']]);
    expect(withoutSeq(rows)).toEqual(foldedFromScratch(env));
    env.close();
  });
});
