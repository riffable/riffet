import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { Store } from '../store.js';
import { StatsLedger } from '../stats/ledger.js';
import { Consolidation, type ConsolidationBatch } from './consolidation.js';
import { AssistantRuns } from './runs.js';

const stamp = '2026-11-01T00:00:00.000Z';
const memberId = 'member';

it('consumes bounded, attributed batches once on explicit report, across failure, restart and late versions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'riffet-consolidation-'));
  const path = join(dir, 'workbench.db');
  const sessions: string[] = [];
  let enabled = true;
  let allowWrite = true;
  let written = 0;
  let revision = '1';
  const withdrawn = new Set<string>();
  let limit = 200;
  let store = new Store(path);
  store.setSetting('member-memory-v2-started-at', '2026-01-01T00:00:00.000Z');
  const a = store.createProject(dir, 'A');
  const b = store.createProject(dir, 'B');
  const first = store.createSession({ projectId: a.id, agentMemberId: memberId, kind: 'native' });
  const other = store.createSession({ projectId: b.id, agentMemberId: memberId, kind: 'native' });
  const append = (sessionId: string, nativeId: string, text: string) => store.journal.append(sessionId, [{
    kind: 'user_message_chunk', nativeId, at: stamp,
    payload: { type: 'user_message_chunk', data: { content: { type: 'text', text } } },
  }]);
  for (let i = 1; i <= 30; ++i) append(first.id, `message-${i}`, `start-${i} ${'X'.repeat(1980)} end-${i}`);
  store.journal.append(first.id, [{kind:'user_message_chunk', nativeId:'hidden', at: stamp,
    payload:{type:'user_message_chunk',data:{hidden:true,content:{type:'text',text:'Hidden system reminder'}}}}]);
  const syntheticSecret = 'sk-proj-syntheticcredential12345678';
  append(first.id, 'long', `${'L'.repeat(52_000)} END-OF-LONG-MESSAGE ${syntheticSecret}`);
  append(other.id, 'different-project', 'Check only links');
  for (let i = 0; i < 50; ++i) sessions.push(store.createSession({ projectId: a.id, agentMemberId: memberId, kind: 'native' }).id);
  sessions.push(first.id, other.id);
  // The search index can hold a clipped copy. The original journal body wins.
  store.indexMessages([{ sessionId: first.id, messageId: 'long', kind: 'user', text: 'CLIPPED', at: stamp }]);

  function connect() {
    new StatsLedger(store);
    let consolidation: Consolidation;
    const launches: string[] = [];
    const runs = new AssistantRuns({
      store, settings: () => ({}), backends: async () => [],
      resolveMember: () => ({ memberId, project: a, choice: { backendId: 'claude' }, dailyRuns: limit }),
      dailyLimit: () => limit,
      start: async (_body, text, origin, ids) => {
        launches.push(text);
        const { session } = store.createIdleNativeSession(ids.sessionId, { projectId: a.id, agentMemberId: memberId, backendId: 'claude', origin }, ids.commandId);
        const command = store.createRun(session.id, ids.commandId, text);
        store.updateRun(command.id, { state: 'running' });
        return session;
      },
      archive: id => { store.updateSession(id, { archivedAt: stamp, state: 'archived' }); },
      remove: () => {},
      markStuck: () => {},
      notice: () => {},
      push: async () => false,
      wanted: run => !!run.memoryBatch && consolidation.validate(run.memoryBatch),
      renderMemory: batch => consolidation.render(batch),
      completeMemory: (run, report) => {
        if (!run.memoryBatch || !consolidation.validate(run.memoryBatch)) throw new Error('stale batch');
        consolidation.confirm(run.memoryBatch);
        if (!allowWrite) throw new Error('write failed');
        if (report.result === 'updated') written++;
      },
    });
    consolidation = new Consolidation({
      store, targets: () => [{ memberId, cwd: dir, sessionIds: sessions, enabled }],
      timeZone: () => 'UTC', revision: () => revision, latest: id => runs.latestConsolidation(id),
      withdrawn: (_member, _session, message) => withdrawn.has(message),
      atLimit: id => runs.atLimit(id),
      enqueue: (batch, { messages: _messages, ...brief }, attempt) => { runs.enqueue('consolidate', batch.id, brief, undefined, batch.memberId, { batch, attempt }); },
    });
    const start = async () => {
      const { latest } = consolidation.trigger(memberId);
      expect(latest?.id).toBeDefined();
      await vi.waitFor(() => {
        const run = runs.get(latest!.id);
        expect(store.findSession(run?.sessionId ?? ''), run?.error ?? run?.state).toBeDefined();
      });
      return runs.get(latest!.id)!;
    };
    const finish = async (id: string, commandId: string, state: 'completed' | 'cancelled') => {
      const command = store.findRunByCommand(id, commandId)!;
      store.updateRun(command.id, { state });
      await runs.sweep();
    };
    return { consolidation, runs, start, finish, launches };
  }

  try {
    let app = connect();
    enabled = false;
    app.consolidation.compacting(first.id);
    app.consolidation.nightly(new Date('2026-11-01T05:00:00.000Z'));
    expect(app.consolidation.trigger(memberId).state).toBe('disabled');
    expect(app.runs.recent()).toEqual([]);

    enabled = true;
    const failed = await app.start();
    expect(app.consolidation.status(memberId).pending).toBe(32);
    expect(() => app.runs.report(failed.sessionId!, 'silent', undefined)).toThrow('explicit result');
    await app.finish(failed.sessionId!, `assistant-run-${failed.id}`, 'cancelled');
    expect(app.runs.get(failed.id)?.state).toBe('failed');
    expect(app.runs.get(failed.id)?.memoryResult).toBeUndefined();
    expect(() => app.runs.report(failed.sessionId!, 'silent', undefined, undefined, { result: 'unchanged' })).toThrow('no longer report');

    store.close();
    store = new Store(path);
    app = connect();
    expect(app.consolidation.status(memberId)).toMatchObject({ state: 'failed', pending: 32 });
    const restarted = await app.start();
    expect(restarted.memoryBatch?.sources).toEqual(failed.memoryBatch?.sources);
    allowWrite = false;
    expect(() => app.runs.report(restarted.sessionId!, 'silent', undefined, undefined, { result: 'updated' })).toThrow('write failed');
    expect(app.consolidation.status(memberId).pending).toBe(32);
    allowWrite = true;
    revision = '2';
    expect(() => app.runs.report(restarted.sessionId!, 'silent', undefined, undefined, { result: 'updated' })).toThrow('stale batch');
    await app.finish(restarted.sessionId!, `assistant-run-${restarted.id}`, 'completed');

    let approvals = 0;
    const pieces = new Set<string>();
    while (app.consolidation.status(memberId).pending > 0) {
      const run = await app.start();
      for (const source of run.memoryBatch!.sources) {
        const key = JSON.stringify([source.sessionId, source.messageId, source.version, source.start, source.end]);
        expect(pieces.has(key)).toBe(false);
        pieces.add(key);
      }
      const result = approvals++ === 0 ? 'updated' : 'unchanged';
      app.runs.report(run.sessionId!, 'silent', undefined, undefined, { result });
      app.runs.report(run.sessionId!, 'silent', undefined, undefined, { result });
      await app.finish(run.sessionId!, `assistant-run-${run.id}`, 'completed');
      expect(approvals).toBeLessThan(10);
    }
    const input = app.launches.join('\n');
    expect(input).toContain('END-OF-LONG-MESSAGE');
    expect(input).toContain('end-30');
    expect(input).not.toContain('CLIPPED');
    expect(input).not.toContain(syntheticSecret);
    expect(input).toContain('[REDACTED:api-key]');
    expect(input).toContain(JSON.stringify({ memberId, projectId: a.id, sessionId: first.id, title: first.title }));
    expect(input).toContain(JSON.stringify({ memberId, projectId: b.id, sessionId: other.id, title: other.title }));
    expect(written).toBe(1);

    append(first.id, 'arrived-late', 'Appended after success, with the same timestamp');
    append(other.id, 'different-project', 'Later correction');
    append(other.id, 'revoked', 'Do not derive from this message again');
    expect(app.consolidation.status(memberId).pending).toBe(3);
    withdrawn.add('revoked');
    store.setSetting(`member-memory-receipt:${memberId}`, 'withdrawn');
    limit = 0;
    expect(app.consolidation.trigger(memberId)).toMatchObject({ state: 'budget', pending: 2 });
    limit = 200;
    const late = await app.start();
    expect(late.memoryBatch!.sources.map(source => source.messageId).sort()).toEqual(['arrived-late', 'different-project']);
    const evidence = late.memoryBatch!.sources.find(source => source.messageId === 'different-project')!;
    expect(app.consolidation.quoted(evidence, 'Later correction')).toBe(true);
    expect(app.consolidation.quoted(evidence, 'Check only links')).toBe(false);
    app.runs.report(late.sessionId!, 'silent', undefined, undefined, { result: 'unchanged' });
    await app.finish(late.sessionId!, `assistant-run-${late.id}`, 'completed');
    store.close();
    rmSync(join(dir, 'derived.db'), { force: true });
    store = new Store(path);
    app = connect();
    expect(app.consolidation.trigger(memberId)).toMatchObject({ state: 'idle', pending: 0 });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('seeds the legacy timestamp fence with current versions without preventing late messages or crossing session scope', () => {
  const store = new Store(':memory:');
  try {
    store.setSetting('member-memory-v2-started-at', '2026-01-01T00:00:00.000Z');
    const project = store.createProject('/tmp', 'Private');
    const a = store.createSession({ projectId: project.id, kind: 'native' });
    const b = store.createSession({ projectId: project.id, kind: 'native' });
    const old = { sessionId: a.id, messageId: 'old', at: stamp, kind: 'user' as const, text: 'already consolidated' };
    store.indexMessages([old, { ...old, sessionId: b.id, messageId: 'b' }]);
    store.setSetting(`member-consolidated-through:${memberId}:${a.id}`, stamp);
    const enqueued: ConsolidationBatch[] = [];
    const consolidation = new Consolidation({
      store, targets: () => [{ memberId, cwd: '/tmp', sessionIds: [a.id, b.id], enabled: true }],
      timeZone: () => 'UTC', latest: () => undefined,
      enqueue: batch => enqueued.push(batch),
    });
    expect(consolidation.status(memberId).pending).toBe(1);
    store.indexMessages([{ ...old, messageId: 'late', text: 'new same-time message' }]);
    consolidation.compacting(a.id);
    expect(enqueued[0]?.sources.map(({ sessionId, messageId }) => ({ sessionId, messageId }))).toEqual([
      { sessionId: a.id, messageId: 'late' },
    ]);
    store.transaction(() => consolidation.confirm(enqueued[0]!));
    consolidation.nightly(new Date('2026-11-02T05:00:00.000Z'));
    expect(enqueued[1]?.sources.map(({ sessionId, messageId }) => ({ sessionId, messageId }))).toEqual([
      { sessionId: b.id, messageId: 'b' },
    ]);
  } finally {
    store.close();
  }
});

it('does not automatically replay pre-upgrade conversations with no legacy checkpoint', () => {
  const store = new Store(':memory:');
  try {
    const project = store.createProject('/tmp', 'Private');
    const session = store.createSession({ projectId: project.id, kind: 'native' });
    const historical = { sessionId: session.id, messageId: 'old', at: stamp, kind: 'user' as const, text: 'Historical conversation' };
    store.indexMessages([historical]);
    const enqueue = vi.fn();
    const consolidation = new Consolidation({
      store, targets: () => [{ memberId, cwd: '/tmp', sessionIds: [session.id], enabled: true }],
      timeZone: () => 'UTC', latest: () => undefined, enqueue,
    });
    const upgradedAt = store.getSetting<string>('member-memory-v2-started-at', '');
    const tomorrow = new Date(Date.parse(upgradedAt) + 86_400_000);
    tomorrow.setUTCHours(5);
    consolidation.nightly(tomorrow);
    expect(enqueue).not.toHaveBeenCalled();
    store.indexMessages([{ ...historical, messageId: 'new', at: new Date(Date.parse(upgradedAt) + 1).toISOString(), text: 'A new decision' }]);
    consolidation.nightly(tomorrow);
    expect(enqueue.mock.calls[0]?.[0].sources.map((source: { messageId: string }) => source.messageId)).toEqual(['new']);
  } finally {
    store.close();
  }
});
