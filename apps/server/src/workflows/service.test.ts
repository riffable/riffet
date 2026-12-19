import { setImmediate as dispatched } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NativeRunInput, SessionOrigin, WorkflowStep } from '../../../../packages/contracts/src/index.js';
import { resultReady, turnState } from '../agent-calls/state.js';
import { ensureStatsSchema } from '../stats/schema.js';
import { Store } from '../store.js';
import { seedNativeRun, seedRun } from '../store/testing.js';
import { verdictOf } from './context.js';
import { WorkflowEngine } from './engine.js';
import { WorkflowService } from './service.js';

const step = (id: string, fields: Partial<WorkflowStep> = {}): WorkflowStep => ({ id, title: id, prompt: id, agent: 'test', ...fields });

/** Use the real native submission and lifecycle. Only the external backend launch, answer and interrupt are simulated. */
function harness() {
  const store = new Store(':memory:');
  ensureStatsSchema(store.db);
  const project = store.createProject('/tmp/workflow', 'Workflow');
  const spec = (steps: WorkflowStep[]) => ({ requestId: 'request', projectId: project.id, input: 'topic', plan: { name: 'Review', steps } });
  const answers = new Map<string, string>();
  const errors: unknown[] = [];
  const stop = vi.fn();
  const submitted: Array<{ id: string; sessionId: string; prompt: string; input: NativeRunInput }> = [];
  function submit(ids: { sessionId: string; commandId: string }, origin: SessionOrigin, prompt: string | NativeRunInput) {
    const nativeInput: NativeRunInput = typeof prompt === 'string' ? { text: prompt, attachmentIds: [], context: [] } : prompt;
    const { run } = store.createNativeSubmission(ids.sessionId, {
      projectId: project.id, backendId: 'codex', origin,
    }, ids.commandId, nativeInput);
    submitted.push({ id: run.id, sessionId: run.sessionId, prompt: nativeInput.text, input: nativeInput });
    return run;
  }
  function open() {
    return new WorkflowService({
      store, resultReady, turnState,
      target: async projectId => ({ projectId }),
      launch: async (_input, prompt, origin, ids, guard) => { guard(); return submit(ids, origin, prompt); },
      answer: async (_sessionId, runId) => answers.get(runId) ?? '',
      stop, workItem: () => ({ projectId: project.id }), pinned: () => [],
      worktree: async () => { throw new Error('Unexpected worktree'); },
      log: error => errors.push(error),
    });
  }
  return {
    store, open, spec, submit, submitted, errors, stop,
    session: (index: number) => store.getSession(submitted[index].sessionId),
    finish(index: number, answer: string) {
      const { id } = submitted[index];
      answers.set(id, answer);
      seedRun(store, id, { state: 'completed' });
    },
  };
}

describe('WorkflowService', () => {
  let h: ReturnType<typeof harness>;
  let service: WorkflowService;
  beforeEach(() => { h = harness(); service = h.open(); });
  afterEach(async () => {
    await service.close();
    h.store.close();
    expect(h.errors).toEqual([]);
  });

  it('reconnects a submission accepted before bind and waits for an uncertain receipt rather than dispatching it again', async () => {
    const engine = new WorkflowEngine(h.store);
    const { id } = engine.start(h.spec([step('collect'), step('publish', { dependsOn: ['collect'] })]));
    const [attempt] = engine.claim(id);
    const native = h.submit(attempt, { kind: 'call', groupId: id }, 'collect');
    seedNativeRun(h.store, native.id, ['queued'], { delivery: 'uncertain', stage: 'confirmation' }, { state: 'interrupted' });
    service.recover();
    await dispatched();
    expect(service.get(id).attempts).toMatchObject([{ runId: native.id, status: 'running' }]);
    await service.close();
    service = h.open();
    service.recover();
    await dispatched();
    expect(h.submitted).toHaveLength(1);
    seedNativeRun(h.store, native.id, ['uncertain'], { delivery: 'observed', nativeMessageId: 'late' }, { state: 'running' });
    h.finish(0, 'original report');
    await dispatched();
    expect(h.submitted).toHaveLength(2);
    expect(h.submitted[1].prompt).toContain('original report');
    h.finish(1, 'published');
    await dispatched();
    expect(service.get(id).status).toBe('completed');
  });

  it('persists an owner decision, dispatches only the matching branch, and stops exactly the active run', async () => {
    const { id } = service.start(h.spec([
      step('choose', { agent: undefined }),
      step('write', { mode: 'work', when: { stepId: 'choose', verdict: 'pass' } }),
      step('skip', { when: { stepId: 'choose', verdict: 'fail' } }),
    ]));
    await dispatched();
    const gate = service.get(id).attempts[0];
    expect(gate.status).toBe('waiting');
    await service.close();
    service = h.open();
    service.recover();
    const vote = { kind: 'decide' as const, stepId: gate.stepId, attemptId: gate.id, verdict: 'pass' as const };
    service.act(id, vote);
    expect(() => service.act(id, vote)).toThrow();
    await dispatched();
    expect(h.submitted).toHaveLength(1);
    expect(service.get(id).attempts).toMatchObject([{ status: 'completed' }, { status: 'running' }, { status: 'skipped' }]);
    const stopped = service.act(id, { kind: 'cancel' });
    expect(stopped.attempts[1].pendingStop).toBe(true);
    expect(h.stop).toHaveBeenCalledExactlyOnceWith(h.session(0).id, h.submitted[0].id);
    h.finish(0, 'late');
    await dispatched();
    expect(service.get(id).status).toBe('cancelled');
    expect(service.get(id).attempts[1].pendingStop).toBeUndefined();
  });

  it('keeps messages within their original group and attempt, and limits dynamic expansion to the authorized agent', async () => {
    const { id } = service.start(h.spec([
      step('lead', { group: 'blue', dynamic: true }),
      step('peer', { group: 'blue' }),
      step('outside', { group: 'red' }),
    ]));
    await dispatched();
    const peer = h.session(1);
    const msg = 'workflow_message';
    const waiting = service.tool(peer, msg, { wait: 1 });
    await service.tool(h.session(0), msg, { to: 'peer', text: 'update' });
    await expect(waiting).resolves.toMatchObject({ messages: [{ from: 'lead', text: 'update' }] });
    await expect(service.tool(h.session(2), msg, {})).resolves.toEqual({ messages: [] });
    await expect(service.tool(h.session(2), msg, { to: 'peer', text: 'blocked' })).rejects.toThrow();
    const append = { steps: [step('new', { agent: 'another', mode: 'work', dynamic: true })] };
    await expect(service.tool(peer, 'workflow_expand', append)).rejects.toThrow();
    await service.tool(h.session(0), 'workflow_expand', append);
    const run = service.get(id);
    expect(run.plan.steps.at(-1)).toEqual({ ...step('new'), mode: 'consult', dependsOn: ['lead'] });
    service.act(id, { kind: 'stop', stepId: 'peer', attemptId: run.attempts[1].id });
    await expect(service.tool(peer, msg, {})).rejects.toThrow();
    service.act(id, { kind: 'retry', stepId: 'peer', attemptId: run.attempts[1].id });
    await dispatched();
    await expect(service.tool(h.session(3), msg, {})).resolves.toEqual({ messages: [] });
    h.finish(0, 'lead findings');
    await dispatched();
    expect(h.submitted).toHaveLength(5);
    expect(h.submitted[4].prompt).toContain('lead findings');
  });

  it('joins dynamic evidence before a dependent summary and preserves it across a restart', async () => {
    const { id } = service.start(h.spec([step('lead', { dynamic: true }), step('summary', { dependsOn: ['lead'] })]));
    await dispatched();
    await service.tool(h.session(0), 'workflow_expand', { steps: [step('trace'), step('check')] });
    h.finish(0, 'scope');
    await dispatched();
    expect(h.submitted).toHaveLength(3);
    h.finish(1, 'trace detail');
    await dispatched();
    await service.close();
    service = h.open();
    service.recover();
    await dispatched();
    expect(h.submitted).toHaveLength(3);
    h.finish(2, 'independent evidence');
    await dispatched();
    expect(h.submitted).toHaveLength(4);
    expect(h.submitted[3].prompt).toContain('trace detail');
    expect(h.submitted[3].prompt).toContain('independent evidence');
    h.finish(3, 'summary');
    await dispatched();
    expect(service.get(id).status).toBe('completed');
  });

  it('prevents a missing verdict from silently bypassing a conditional check', async () => {
    const { id } = service.start(h.spec([step('review'), step('write', { when: { stepId: 'review', verdict: 'fail' } })]));
    await dispatched();
    h.finish(0, 'Quoted text: WORKFLOW_RESULT pass');
    await dispatched();
    const failed = service.get(id);
    expect(failed.status).toBe('failed');
    expect(h.submitted).toHaveLength(1);
    service.act(id, { kind: 'retry', stepId: 'review', attemptId: failed.attempts[0].id });
    await dispatched();
    h.finish(1, 'Review needs work\nWORKFLOW_RESULT fail');
    await dispatched();
    expect(h.submitted).toHaveLength(3);
  });

  it('prefers structured workflow_report verdict over text marker and hardens verdictOf wrappers', async () => {
    expect(verdictOf('Done\n**WORKFLOW_RESULT pass**\n\n')).toBe('pass');
    expect(verdictOf('Done\n`WORKFLOW_RESULT fail`\n```')).toBe('fail');
    const { id } = service.start(h.spec([
      step('review'),
      step('fix', { when: { stepId: 'review', verdict: 'fail' } }),
    ]));
    await dispatched();
    await service.tool(h.session(0), 'workflow_report', { verdict: 'fail', summary: 'Found regression' });
    h.finish(0, 'Looks good\nWORKFLOW_RESULT pass');
    await dispatched();
    expect(service.get(id).attempts[0]).toMatchObject({ status: 'completed', verdict: 'fail', reportedVerdict: 'fail', reportedSummary: 'Found regression' });
    expect(h.submitted).toHaveLength(2);
  });

  it('fails and stops a running step that exceeds timeoutMs without waiting for completion', async () => {
    vi.useFakeTimers();
    try {
      const { id } = service.start(h.spec([step('slow', { timeoutMs: 1_000 })]));
      await vi.advanceTimersByTimeAsync(0);
      expect(h.submitted).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1_050);
      const run = service.get(id);
      expect(run.status).toBe('failed');
      expect(run.attempts[0]).toMatchObject({ status: 'failed', timedOut: true, error: 'Step timed out after 1s' });
      expect(h.stop).toHaveBeenCalledExactlyOnceWith(h.session(0).id, h.submitted[0].id);
      // Late completion cannot overwrite the timed-out attempt.
      h.finish(0, 'late answer');
      await vi.advanceTimersByTimeAsync(0);
      expect(service.get(id).attempts[0]).toMatchObject({ status: 'failed', timedOut: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('forwards attachments, context and references to entry workflow steps', async () => {
    const start = {
      ...h.spec([step('entry'), step('next', { dependsOn: ['entry'] })]),
      attachments: [{ id: 'att-1' }],
      context: [{ path: 'src/index.ts', line: 10 }],
      references: [{ kind: 'session' as const, sessionId: 'ref-1' }],
    };
    service.start(start);
    await dispatched();
    expect(h.submitted[0].input).toMatchObject({
      attachmentIds: ['att-1'],
      context: [{ path: 'src/index.ts', line: 10 }],
      references: [{ kind: 'session', sessionId: 'ref-1' }],
    });
    h.finish(0, 'entry done');
    await dispatched();
    expect(h.submitted[1].input.attachmentIds).toEqual([]);
  });

  it('retains timeout timers on newly claimed attempts and does not time out paused unlaunched attempts', async () => {
    vi.useFakeTimers();
    try {
      const engine = new WorkflowEngine(h.store);
      const started = engine.start(h.spec([step('paused-step', { timeoutMs: 1_000 })]));
      engine.claim(started.id);
      engine.act(started.id, { kind: 'pause' });
      service.recover();
      await vi.advanceTimersByTimeAsync(1_500);
      expect(service.get(started.id).status).toBe('paused');
      expect(service.get(started.id).attempts[0]).toMatchObject({ status: 'running' });
      expect(service.get(started.id).attempts[0].timedOut).toBeUndefined();
      expect(h.stop).not.toHaveBeenCalled();

      service.act(started.id, { kind: 'resume' });
      await vi.advanceTimersByTimeAsync(0);
      expect(h.submitted).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1_050);
      expect(service.get(started.id).status).toBe('failed');
      expect(service.get(started.id).attempts[0]).toMatchObject({ status: 'failed', timedOut: true });
    } finally {
      vi.useRealTimers();
    }
  });
});
