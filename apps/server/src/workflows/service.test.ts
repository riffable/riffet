import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate as dispatched } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NativeRunInput, SessionOrigin, WorkflowStep } from '../../../../packages/contracts/src/index.js';
import { resultReady, turnState } from '../agent-calls/state.js';
import { ChangesClient, changesExecutable } from '../changes/client.js';
import { GitService } from '../git/index.js';
import { ensureStatsSchema } from '../stats/schema.js';
import { Store } from '../store.js';
import { seedNativeRun, seedRun } from '../store/testing.js';
import { changesTransport, indexSocketPath } from '../workspace/index-client.js';
import { verdictOf } from './context.js';
import { WorkflowEngine } from './engine.js';
import { WorkflowService } from './service.js';
import { workflowHost } from '../plugins/workflows.js';

const step = (id: string, fields: Partial<WorkflowStep> = {}): WorkflowStep => ({ id, title: id, prompt: id, agent: 'test', ...fields });

/** Use the real native submission and lifecycle. Only the external backend launch, answer and interrupt are simulated. */
function harness(workspace?: { cwd: string; git: GitService; changes?: ChangesClient }) {
  const store = new Store(':memory:');
  ensureStatsSchema(store.db);
  const project = store.createProject(workspace?.cwd ?? '/tmp/workflow', 'Workflow');
  const spec = (steps: WorkflowStep[]) => ({ requestId: 'request', projectId: project.id, input: 'topic', plan: { name: 'Review', steps } });
  const answers = new Map<string, string>();
  const errors: unknown[] = [];
  const stop = vi.fn();
  const submitted: Array<{ id: string; sessionId: string; prompt: string; input: NativeRunInput }> = [];
  let worktreeCount = 0;
  function submit(ids: { sessionId: string; commandId: string }, origin: SessionOrigin, prompt: string | NativeRunInput, projectId = project.id) {
    const nativeInput: NativeRunInput = typeof prompt === 'string' ? { text: prompt, attachmentIds: [], context: [] } : prompt;
    const { run } = store.createNativeSubmission(ids.sessionId, {
      projectId, backendId: 'codex', origin,
    }, ids.commandId, nativeInput);
    submitted.push({ id: run.id, sessionId: run.sessionId, prompt: nativeInput.text, input: nativeInput });
    return run;
  }
  function open() {
    return new WorkflowService({
      store, resultReady, turnState, git: workspace?.git, changes: workspace?.changes,
      target: async projectId => ({ projectId }),
      launch: async (input, prompt, origin, ids, guard) => { guard(); return submit(ids, origin, prompt, input.projectId); },
      answer: async (_sessionId, runId) => answers.get(runId) ?? '',
      stop, workItem: () => ({ projectId: project.id }), pinned: () => [],
      worktree: async () => {
        if (!workspace) throw new Error('Unexpected worktree');
        const branch = 'workflow-delivery-' + ++worktreeCount;
        const created = await workspace.git.createWorktree(project, { branch });
        return { project: store.createProject(created.path, branch, { originProjectId: project.id, branch }), head: created.head };
      },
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

  const bin = changesExecutable();
  it.runIf(Boolean(bin))('binds reviewers to what they actually read and compares real frozen Git deliveries after restart', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'riffet-workflow-delivery-'));
    const cwd = path.join(root, 'repo');
    await mkdir(cwd);
    const stateDir = path.join(root, 'state');
    await mkdir(stateDir);
    const client = () => new ChangesClient(changesTransport(stateDir, bin!, true), true);
    let changes = client();
    const git = new GitService({ stateDir });
    const command = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString('utf8').trim();
    try {
      command('init', '-b', 'main');
      command('config', 'user.email', 'test@example.invalid');
      command('config', 'user.name', 'Riffet Test');
      command('config', 'commit.gpgSign', 'false');
      await writeFile(path.join(cwd, 'file.txt'), 'start\n');
      await writeFile(path.join(cwd, 'rename-from.txt'), 'unchanged file bytes\n');
      command('add', '.');
      command('commit', '-m', 'start');
      const start = command('rev-parse', 'HEAD');
      await service.close();
      h.store.close();
      h = harness({ cwd, changes, git });
      service = h.open();
      const { projectId, plan } = h.spec([
        step('write', { mode: 'work', worktree: true }),
        step('peer', { mode: 'work', worktree: true, dependsOn: ['write'] }),
        step('review', { dependsOn: ['write', 'peer'], repeat: { from: 'review', verdict: 'fail', limit: 1 } }),
      ]);
      const plugin = workflowHost(() => service, 'acme.review', new AbortController().signal);
      const saved = service.save({ projectId, plan: { ...plan, allowedPlugins: ['acme.review'], deliveryPlugins: ['acme.review'] } });
      const { id } = plugin.start({ projectId, definitionId: saved.id, version: saved.version, requestId: 'request', input: 'topic' });
      await vi.waitFor(() => expect(h.submitted).toHaveLength(1));
      const original = service.get(id).attempts[0];
      const workspace = h.store.getProject(original.worktreeProjectId!);
      expect(original.worktreeBase).toBe(start);
      await writeFile(path.join(workspace.cwd, 'file.txt'), 'A\n');
      const at = new Date().toISOString();
      // A complete turn imported in one batch can end before the receipt binds its start.
      const startRow = { kind: 'meta.turn_started', nativeId: 'meta:turn:work:started', turnId: 'work', at };
      h.store.journal.append(original.sessionId, [
        { ...startRow, payload: { turnId: 'work' } },
        { kind: 'user_message_chunk', nativeId: 'prompt', turnId: 'work', at,
          payload: { runId: 'provider-run', data: { commandId: original.commandId } } },
        ...['work', 'other'].map(turnId => ({
          kind: 'tool_call', nativeId: turnId, turnId, at,
          payload: { type: 'tool_call', runId: 'provider-run', data: { toolCallId: turnId, kind: 'execute', command: 'pnpm test ' + turnId, status: 'failed', exitCode: 2 } },
        })),
      ]);
      seedNativeRun(h.store, original.runId!, ['queued'], { delivery: 'observed', nativeMessageId: 'prompt', nativeTurnId: 'work' }, { state: 'running' });
      h.finish(0, 'first delivery');
      await vi.waitFor(() => expect(h.submitted).toHaveLength(2));
      const a = service.get(id).attempts[0].delivery!;
      const peer = h.store.getProject(service.get(id).attempts[1].worktreeProjectId!);
      await writeFile(path.join(peer.cwd, 'file.txt'), 'P\n');
      h.finish(1, 'peer delivery');
      await vi.waitFor(() => expect(h.submitted).toHaveLength(3));
      const p = service.get(id).attempts[1].delivery!;
      const reviewer = h.session(2);
      expect(h.submitted[2].prompt).toContain(a.versionId);
      await expect(service.tool(reviewer, 'changes_conflicts', { leftId: a.versionId, rightId: p.versionId, path: 'missing.txt' }))
        .resolves.toMatchObject({ status: 'no_overlap' });
      await expect(service.tool(reviewer, 'changes_list', { versionId: a.versionId, offset: 100 }))
        .resolves.toMatchObject({ files: [] });
      await expect(service.tool(reviewer, 'changes_compare', { versionId: a.versionId, baseVersionId: p.versionId, offset: 100 }))
        .resolves.toMatchObject({ files: [] });
      expect(service.get(id).attempts[2].reviewedVersionIds ?? []).toEqual([]);
      await expect(service.tool(reviewer, 'workflow_report', { verdict: 'pass' })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
      await expect(service.tool(reviewer, 'changes_diff', { versionId: a.versionId, path: 'file.txt' }))
        .resolves.toMatchObject({ before: 'start\n', after: 'A\n' });
      await expect(service.tool(reviewer, 'changes_history', { path: 'file.txt' }))
        .resolves.toMatchObject({ versions: [{ delivery: { versionId: a.versionId }, known: true }, { delivery: { versionId: p.versionId }, known: true }], total: 2 });
      await expect(service.tool(reviewer, 'changes_compare', { versionId: a.versionId, baseVersionId: p.versionId, path: 'file.txt' }))
        .resolves.toMatchObject({ before: 'P\n', after: 'A\n' });
      await expect(service.tool(reviewer, 'changes_conflicts', { leftId: a.versionId, rightId: p.versionId, path: 'file.txt' }))
        .resolves.toMatchObject({ path: 'file.txt', status: 'overlap', leftRanges: [{ beforeStart: 0, beforeEnd: 1 }], rightRanges: [{ beforeStart: 0, beforeEnd: 1 }] });

      await expect(service.tool(reviewer, 'workflow_report', { verdict: 'pass', summary: 'Original version passed' })).resolves.toMatchObject({ recorded: true });
      await writeFile(path.join(workspace.cwd, 'file.txt'), 'start\n');
      const { delivery: b } = await service.refreshDelivery(projectId, id, original.id);
      expect(b.files).toBe(0);
      const page = (versionId: string) => service.deliveries.diff(projectId, id, original.id, versionId, { includeCommands: true });
      const imported = (await page(a.versionId)).commands;
      expect(imported).toMatchObject([{ command: 'pnpm test work', exitCode: 2, result: 'failed' }]);
      h.store.journal.append(original.sessionId, [{ ...startRow, payload: { runId: 'another-run' } }]);
      expect((await page(a.versionId)).commands).toBeUndefined();
      h.store.journal.append(original.sessionId, [{ ...startRow, payload: { runId: original.runId } }]);
      expect((await page(a.versionId)).commands).toEqual(imported);
      expect((await page(b.versionId)).commands).toBeUndefined();
      expect((await service.deliveries.diff(projectId, id, original.id, a.versionId, {})).commands).toBeUndefined();
      await expect(service.tool(reviewer, 'workflow_report', { verdict: 'pass' })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
      await service.tool(reviewer, 'workflow_report', { verdict: 'unclear' });
      expect(service.get(id).attempts[2].reportedSummary).toBeUndefined();
      await expect(service.tool(reviewer, 'changes_list', { versionId: b.versionId })).rejects.toMatchObject({ code: 'AGENT_NOT_ALLOWED' });
      await expect(service.tool(reviewer, 'changes_compare', { versionId: b.versionId, baseVersionId: a.versionId })).rejects.toMatchObject({ code: 'AGENT_NOT_ALLOWED' });
      await expect(service.tool(reviewer, 'changes_conflicts', { leftId: a.versionId, rightId: b.versionId, path: 'file.txt' })).rejects.toMatchObject({ code: 'AGENT_NOT_ALLOWED' });
      expect(service.get(id).attempts[2].reviewedVersionIds).toEqual([a.versionId, p.versionId]);
      await expect(service.deliveries.diff(projectId, id, original.id, b.versionId, { baseVersionId: a.versionId, path: 'file.txt' }))
        .resolves.toMatchObject({ before: 'A\n', after: 'start\n' });
      const lateRead = service.tool(reviewer, 'changes_diff', { versionId: a.versionId, path: 'file.txt' });
      h.finish(2, 'completed');
      await expect(lateRead).rejects.toMatchObject({ code: 'AGENT_NOT_ALLOWED' });
      await vi.waitFor(() => expect(service.get(id).status).toBe('completed'));
      expect(plugin.get(id).outputs.find(item => item.stepId === 'peer')?.deliveryVersionId).toBe(p.versionId);
      await expect(plugin.deliveryFiles!(id, p.versionId)).resolves.toMatchObject({ files: [{ path: 'file.txt' }], total: 1 });
      await expect(plugin.deliveryDiff!(id, p.versionId, 'file.txt')).resolves.toMatchObject({ after: 'P\n' });
      await expect(plugin.deliveryFiles!(id, b.versionId)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      const reading = plugin.deliveryDiff!(id, p.versionId, 'file.txt');
      service.save({ projectId, id: saved.id, plan: { ...plan, allowedPlugins: ['acme.review'] } });
      await expect(reading).rejects.toMatchObject({ code: 'NOT_FOUND' });
      service.act(id, { kind: 'retry', stepId: 'write', attemptId: original.id });
      await vi.waitFor(() => expect(h.submitted).toHaveLength(4));
      const repeated = service.get(id).attempts[3];
      const second = h.store.getProject(repeated.worktreeProjectId!);
      await writeFile(path.join(second.cwd, 'file.txt'), 'C\n');
      await rename(path.join(second.cwd, 'rename-from.txt'), path.join(second.cwd, 'rename-to.txt'));
      h.finish(3, 'new delivery');
      await vi.waitFor(() => expect(h.submitted).toHaveLength(5));
      const c = service.get(id).attempts[3].delivery!;
      await expect(service.deliveries.diff(projectId, id, repeated.id, c.versionId, {}))
        .resolves.toMatchObject({ files: expect.arrayContaining([expect.objectContaining({ path: 'rename-to.txt', renamedFrom: 'rename-from.txt' })]) });
      await expect(service.deliveries.diff(projectId, id, repeated.id, c.versionId, { baseVersionId: a.versionId, path: 'file.txt' }))
        .resolves.toMatchObject({ before: 'A\n', after: 'C\n' });
      await expect(service.deliveries.preview(projectId, id, original.id, b.versionId, 'merge', false))
        .rejects.toMatchObject({ code: 'DELIVERY_STALE' });

      const preview = await service.deliveries.preview(projectId, id, repeated.id, c.versionId, 'merge', true);
      const result = await service.deliveries.merge(second.id, { runId: id, attemptId: repeated.id, requestId: 'confirmed', preview },
        { commitPending: 'Delivery C', removeWorktree: true });
      expect(result.removedWorktree).toBe(true);
      h.store.updateProject(second.id, { archivedAt: new Date().toISOString() });
      await service.close();
      await changes.close();
      await vi.waitFor(() => expect(existsSync(indexSocketPath(stateDir, 'changes'))).toBe(false));
      changes = client();
      await expect(changes.diff(second.id, c.versionId, { path: 'file.txt' })).resolves.toMatchObject({ before: 'start\n', after: 'C\n' });
    } finally {
      await service.close();
      await changes.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);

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

  it('rechecks a claimed but not yet submitted step when the reviewed version changed', async () => {
    const engine = new WorkflowEngine(h.store);
    const { id } = engine.start(h.spec([
      step('write', { mode: 'work', worktree: true }),
      step('review', { dependsOn: ['write'] }),
      step('next', { when: { stepId: 'review', verdict: 'pass' } }),
    ]));
    const [write] = engine.claim(id);
    const delivery = { versionId: 'A', files: 1, complete: true, createdAt: write.createdAt,
      base: 'base', branch: 'branch', head: 'head', indexTree: 'index', indexHash: 'hash', tree: 'tree', pending: true };
    engine.execution.receive(id, write.id, a => { a.worktreeProjectId = 'worktree'; });
    engine.settle(id, write.id, { status: 'completed', delivery });
    const [review] = engine.claim(id);
    engine.execution.receive(id, review.id, a => {
      a.inputDeliveries = [{ attemptId: write.id, workspaceId: 'worktree', sessionId: write.sessionId, delivery }];
      a.reviewedVersionIds = ['A'];
    });
    engine.settle(id, review.id, { status: 'completed', verdict: 'pass' });
    expect(engine.claim(id)).toMatchObject([{ stepId: 'next' }]);
    engine.execution.update(id, run => { run.attempts[0].delivery = { ...delivery, versionId: 'B' }; });
    service.recover();
    await dispatched();
    expect(h.submitted).toHaveLength(0);
    expect(service.get(id).attempts[2].status).toBe('failed');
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

  it('does not advance a review when capturing the worktree failed', async () => {
    const git = new GitService({ stateDir: tmpdir() });
    vi.spyOn(git, 'createWorktree').mockResolvedValue({ path: '/tmp/workflow-peer', head: '1'.repeat(40), branch: 'peer' });
    await service.close();
    h.store.close();
    h = harness({ cwd: '/tmp/workflow', git });
    service = h.open();
    vi.spyOn(service.deliveries, 'capture').mockRejectedValueOnce(new Error('capture failed'));
    const { id } = service.start(h.spec([
      step('write', { mode: 'work', worktree: true }),
      step('review', { dependsOn: ['write'] }),
      step('next', { when: { stepId: 'review', verdict: 'pass' } }),
    ]));
    await dispatched();
    h.finish(0, 'implemented');
    await vi.waitFor(() => expect(h.submitted).toHaveLength(2));
    expect(service.get(id).attempts[0].deliveryError).toBe('capture failed');
    await expect(service.tool(h.session(1), 'workflow_report', { verdict: 'pass' })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    h.finish(1, 'WORKFLOW_RESULT pass');
    await vi.waitFor(() => expect(service.get(id).status).toBe('failed'));
    expect(service.get(id).attempts[1].verdict).toBeUndefined();
    expect(h.submitted).toHaveLength(2);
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
