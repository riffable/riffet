import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WORKFLOW_BUDGET, type WorkflowStep } from '../../../../packages/contracts/src/index.js';
import { Store } from '../store.js';
import { WorkflowEngine } from './engine.js';

const step = (id: string, fields: Partial<WorkflowStep> = {}): WorkflowStep => ({ id, title: id, prompt: id, agent: 'test', ...fields });
const projectId = 'project';
const request = (steps: WorkflowStep[], requestId = 'open') => ({ projectId, requestId, input: 'input', plan: { name: 'Review', steps } });

describe('WorkflowEngine', () => {
  let store: Store;
  let engine: WorkflowEngine;
  beforeEach(() => {
    store = new Store(':memory:');
    engine = new WorkflowEngine(store);
  });
  afterEach(() => store.close());

  it('claims parallel work once, keeping both the accepted result and the pending identity across recovery', () => {
    const spec = request([step('a'), step('b'), step('join', { dependsOn: ['a', 'b'] })]);
    const { id } = engine.start(spec);
    const [a, b] = engine.claim(id);
    engine.bind(id, a.id, 'native-a');
    engine.settle(id, a.id, { status: 'completed', tokens: 10, output: 'first' });
    engine = new WorkflowEngine(store);
    expect(engine.start(spec).id).toBe(id);
    expect(() => engine.start({ ...spec, input: 'changed' })).toThrow();
    expect(engine.active()[0].attempts).toMatchObject([{ runId: 'native-a', output: 'first' }, { id: b.id, sessionId: b.sessionId, commandId: b.commandId }]);
    expect(engine.claim(id)).toEqual([]);
    engine.bind(id, b.id, 'native-b');
    engine.act(id, { kind: 'pause' });
    engine.settle(id, b.id, { status: 'completed' });
    expect(engine.claim(id)).toEqual([]);
    engine.act(id, { kind: 'resume' });
    const [join] = engine.claim(id);
    expect(join.stepId).toBe('join');
    expect(new WorkflowEngine(store).claim(id)).toEqual([]);
    expect(engine.settle(id, join.id, { status: 'completed' }).status).toBe('completed');
    expect(engine.active()).toEqual([]);
  });

  it('stops precisely one attempt and rejects stale stops, retries and results', () => {
    const { id } = engine.start(request([step('a'), step('b')]));
    const [a, b] = engine.claim(id);
    const stop = { kind: 'stop' as const, attemptId: a.id, stepId: 'a' };
    engine.act(id, stop);
    const action = { kind: 'retry' as const, stepId: 'a', attemptId: a.id, agent: 'replacement' };
    engine.act(id, action);
    const [retry] = engine.claim(id);
    expect(retry.agent).toBe('replacement');
    expect(() => engine.act(id, stop)).toThrow();
    engine.settle(id, a.id, { status: 'completed', output: 'old' });
    engine.settle(id, retry.id, { status: 'completed', output: 'new' });
    expect(() => engine.act(id, action)).toThrow();
    expect(engine.claim(id)).toEqual([]);
    expect(engine.get(id).attempts).toMatchObject([{ status: 'failed' }, { id: b.id, status: 'running' }, { status: 'completed', output: 'new' }]);
    engine.act(id, { kind: 'cancel' });
    expect(engine.settle(id, b.id, { status: 'completed' }).status).toBe('cancelled');
    expect(engine.claim(id)).toEqual([]);
  });

  it('re-evaluates downstream conditions after a decision changes, without reusing native identities or charging for shared results', () => {
    const spec = request([step('independent'), step('gate', { agent: undefined }), step('write', { when: { stepId: 'gate', verdict: 'pass' } })]);
    const { id } = engine.start(spec);
    const [a] = engine.claim(id);
    engine.report(id, a.id, 'pass', 'Checks completed');
    const wait = engine.settle(id, a.id, { status: 'completed', output: 'evidence', tokens: 42, verdict: 'pass' });
    expect(wait.status).toBe('waiting');
    const vote = { kind: 'decide' as const, stepId: 'gate', attemptId: wait.attempts[1].id, verdict: 'fail' as const };
    engine.act(id, vote);
    expect(engine.claim(id)).toEqual([]);
    expect(engine.get(id).status).toBe('completed');
    const fork = { kind: 'fork' as const, stepId: 'gate', requestId: 'branch' };
    const branch = engine.act(id, fork);
    expect(engine.act(id, fork).id).toBe(branch.id);
    expect(branch.attempts).toMatchObject([{ reportedSummary: 'Checks completed', reportedVerdict: 'pass', output: 'evidence', reusedFrom: id, sessionId: '', commandId: '' }]);
    expect(branch.attempts[0].tokens).toBeUndefined();
    engine.claim(branch.id);
    expect(() => engine.act(branch.id, vote)).toThrow();
    engine.act(branch.id, { ...vote, attemptId: engine.get(branch.id).attempts[1].id, verdict: 'pass' });
    expect(engine.claim(branch.id)).toMatchObject([{ stepId: 'write' }]);
    expect(engine.get(id).attempts.at(-1)?.status).toBe('skipped');
  });

  it('removes deleted evidence through nested forks and never reuses an owner decision in a branch', () => {
    const { id } = engine.start(request([step('source'), step('gate', { agent: undefined }), step('end', { dependsOn: ['gate'] })]));
    const [attempt] = engine.claim(id);
    engine.settle(id, attempt.id, { status: 'completed', output: 'private evidence' });
    engine.act(id, { kind: 'decide', stepId: 'gate', attemptId: engine.get(id).attempts[1].id, verdict: 'pass' });
    const branch = engine.act(id, { kind: 'fork', stepId: 'end', requestId: 'child' });
    const next = engine.act(branch.id, { kind: 'fork', stepId: 'end', requestId: 'grandchild' });
    expect(next.attempts).toMatchObject([{ sourceSessionId: attempt.sessionId, output: 'private evidence' }]);
    engine.forgetSessions([attempt.sessionId]);
    expect(engine.list(projectId).flatMap(run => run.attempts.map(a => a.output))).not.toContain('private evidence');
    expect(engine.get(next.id).attempts[0].status).toBe('failed');
    engine.claim(next.id);
    expect(engine.get(next.id).attempts.at(-1)).toMatchObject({ stepId: 'gate', status: 'waiting' });
  });

  it('rejects a silent skip when a newly appended condition requires a verdict its source never emitted', () => {
    const { id } = engine.start(request([step('a'), step('b')]));
    const [a] = engine.claim(id);
    engine.settle(id, a.id, { status: 'completed', output: 'a report without a verdict' });
    engine.act(id, { kind: 'append', steps: [step('write', { when: { stepId: 'a', verdict: 'pass' } })] });
    expect(engine.claim(id)).toEqual([]);
    expect(engine.get(id).attempts.at(-1)).toMatchObject({ stepId: 'write', status: 'failed' });
  });

  it('bounds rework and preserves independent results, including over a restart', () => {
    const { id } = engine.start(request([step('a'), step('unrelated'), step('check', { dependsOn: ['a'], repeat: { from: 'a', verdict: 'fail', limit: 1 } })]));
    const done = { status: 'completed' as const };
    for (const a of engine.claim(id)) engine.settle(id, a.id, done);
    engine.settle(id, engine.claim(id)[0].id, { ...done, verdict: 'fail' });
    engine = new WorkflowEngine(store);
    const redone = engine.claim(id);
    expect(redone).toMatchObject([{ stepId: 'a' }]);
    engine.settle(id, redone[0].id, done);
    const stopped = engine.settle(id, engine.claim(id)[0].id, { ...done, verdict: 'fail' });
    expect(stopped.status).toBe('failed');
    expect(engine.claim(id)).toEqual([]);
    expect(stopped.attempts.filter(a => a.supersededAt).map(a => a.stepId)).toEqual(['a', 'check']);
  });

  it('serializes writers on one checkout across runs and appends validated steps without partially changing a plan', () => {
    const writer = step('write', { mode: 'work' });
    const first = engine.start(request([writer]));
    const second = engine.start(request([writer, step('isolated', { mode: 'work', worktree: true })], 'second'));
    const [a] = engine.claim(first.id);
    expect(engine.claim(second.id)).toMatchObject([{ stepId: 'isolated' }]);
    expect(engine.claim(second.id)).toEqual([]);
    expect(() => engine.act(second.id, { kind: 'append', steps: [step('bad', { dependsOn: ['bad'] })] })).toThrow();
    const appended = engine.act(second.id, { kind: 'append', steps: [step('later', { dependsOn: ['write'] })] });
    expect(appended.plan.steps.map(s => s.id)).toEqual(['write', 'isolated', 'later']);
    engine.settle(first.id, a.id, { status: 'completed' });
    expect(engine.claim(second.id)).toMatchObject([{ stepId: 'write' }]);
  });

  it('isolates versions by project, keeps snapshots immutable and protects pinned versions from pruning and removal', () => {
    const pinned = [1];
    engine = new WorkflowEngine(store, () => pinned);
    const { plan } = request([step('a')]);
    let def = engine.save({ plan, projectId });
    const start = { projectId, requestId: 'run', definitionId: def.id, input: '' };
    expect(() => engine.start({ ...start, projectId: 'other' })).toThrow();
    const run = engine.start(start);
    for (let n = 0; n < WORKFLOW_BUDGET.keptVersions + 1; n++) {
      def = engine.save({ projectId, plan: { ...plan, name: 'latest' }, id: def.id, version: def.version });
    }
    expect(engine.start(start).version).toBe(1);
    expect(engine.definition(def.id, 1).plan.name).toBe('Review');
    expect(() => engine.definition(def.id, 2)).toThrow();
    expect(() => engine.save({ projectId, plan, id: def.id, version: 1 })).toThrow();
    expect(() => engine.remove(def.id)).toThrow();
    pinned.pop();
    engine.remove(def.id);
    expect(engine.get(run.id).plan.name).toBe('Review');
  });
});
