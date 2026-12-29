import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChangesDiff } from '../changes/client.js';
import { assistantRunBrief } from '../prompts/index.js';
import { Supervision } from './supervision.js';
import { verdictOf } from './verification.js';
import { isSystemCommand, WorkItemService } from './service.js';
import { Store } from '../store.js';
import { createApp } from '../app.js';
import { CLIENT_LOCALE_HEADER, TEAM_BUDGET, type AgentMember, type Session, type WorkItem, type WorkItemEvent } from '../../../../packages/contracts/src/index.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

async function boot() {
  const stateDir = await mkdtemp(join(tmpdir(), 'riffet-work-items-'));
  const projectDir = await mkdtemp(join(tmpdir(), 'riffet-work-items-project-'));
  writeFileSync(join(stateDir, 'plugins.json'), JSON.stringify({ version: 1, items: { 'riffet.cursor': { enablement: 'on' } } }), { mode: 0o600 });
  const { app, store, settings, dispatch, nativeBackends, workItems, riffetMcp, assistant } = await createApp({ stateDir, auth: false, cliPath: '/nonexistent/cursor-agent' });
  cleanups.push(async () => { await app.close(); await rm(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); await rm(projectDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  vi.spyOn(dispatch, 'kick').mockImplementation(() => undefined);
  vi.spyOn(nativeBackends, 'assertAvailable').mockImplementation(() => undefined);
  const status = await app.inject({ method: 'GET', url: '/api/auth/status', headers: { host: '127.0.0.1:4317' } });
  const cookie = String(status.headers['set-cookie']).split(';')[0]!;
  const csrf = (status.json() as { csrfToken: string }).csrfToken;
  const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: unknown, extra: Record<string, string> = {}) =>
    app.inject({ method, url, headers: { host: '127.0.0.1:4317', cookie, 'x-csrf-token': csrf, ...extra }, ...(payload === undefined ? {} : { payload: payload as object }) });
  const project = store.createProject(projectDir, 'Tasks');
  const create = (id: string, text = 'Fix the login\nthen more', commandId = `c-${id}`, extra: object = {}) =>
    call('POST', '/api/sessions', { kind: 'native', projectId: project.id, backendId: 'cursor', clientSessionId: id, initialMessage: { commandId, text }, ...extra });
  const items = async () => (await call('GET', '/api/work-items')).json() as { items: WorkItem[] };
  return { store, settings, call, project, projectDir, create, items, workItems, riffetMcp, assistant: assistant!, stateDir };
}

describe('work items', () => {
  it('starts only the task a new conversation names; a composer conversation opens none', async () => {
    const { store, call, create, items, workItems, settings } = await boot();
    const first = await create('s1');
    expect(first.statusCode, first.body).toBe(202);
    expect((await items()).items).toHaveLength(0);
    expect(store.getSession('s1').workItemId).toBeUndefined();

    // Tasks composer conversations opened before 2026-11-16 go at startup, unless something happened on them.
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-11-14T00:00:00Z'));
    const idle = workItems.create({ title: 'Idle', status: 'doing' }, { source: 'composer', originSessionId: 's1' });
    workItems.attachSession('s1', idle.id);
    const discussed = workItems.create({ title: 'Discussed', status: 'doing' }, { source: 'composer' });
    vi.useRealTimers();
    workItems.addComment(discussed.id, 'keep this');
    workItems.dropComposerItems();
    expect((await items()).items).toHaveLength(2); // startup already ran it: it runs once
    store.setSetting('work-items:composer-dropped', false);
    workItems.dropComposerItems();
    expect((await items()).items.map(entry => entry.id)).toEqual([discussed.id]);
    expect(store.getSession('s1').workItemId).toBeUndefined();
    workItems.delete(discussed.id);

    // With 新建会话即任务 on, a composer conversation opens a task on its agent, and a retry finds the same one.
    settings.setSettings({ workItems: { composerSessions: true } });
    expect((await create('s2', 'Fix the login\nthen more')).statusCode).toBe(202);
    expect((await create('s2', 'Fix the login\nthen more')).statusCode).toBe(202);
    const made = (await items()).items;
    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({ title: 'Fix the login', status: 'doing', source: 'composer', titleSessionId: 's2', assignee: { kind: 'agent', backendId: 'cursor' } });
    expect(store.getSession('s2').workItemId).toBe(made[0]!.id);
    settings.setSettings({ workItems: { composerSessions: null } as never });
    expect((await create('s4', 'Another')).statusCode).toBe(202);
    expect(store.getSession('s4').workItemId).toBeUndefined();
    workItems.delete(made[0]!.id);

    // 开始 on the board: a conversation named for an item joins it and moves it to doing.
    const todo = (await call('POST', '/api/work-items', { id: 'w-todo', title: 'Later', assignee: { kind: 'agent', backendId: 'cursor' } })).json() as WorkItem;
    expect((await create('s3', 'Later', 'c-s3', { workItemId: todo.id })).statusCode).toBe(202);
    expect(store.getSession('s3').workItemId).toBe(todo.id);
    expect((await items()).items.find(entry => entry.id === todo.id)?.status).toBe('doing');
    expect((await items()).items).toHaveLength(1);

    // A quick chat never belongs to a task.
    const chat = store.updateProject(store.createProject('/tmp/riffet-work-items-chat', 'Chat').id, { system: 'quick-chat' });
    const quick = store.createSession({ projectId: chat.id, kind: 'native', backendId: 'cursor', title: 'Chat' });
    expect((await call('POST', `/api/sessions/${quick.id}/work-item`, { workItemId: 'new' })).statusCode).toBe(409);
    expect((await items()).items).toHaveLength(1);
  });

  it('uses the member preference only for new member conversations and keeps the member as the assignee', async () => {
    const { call, create, project, items, settings, store, riffetMcp } = await boot();
    const addMember = async (scope: AgentMember['scope']) =>
      (await call('POST', '/api/team/members', { name: scope.kind, scope })).json() as AgentMember;
    const personal = await addMember({ kind: 'personal' });
    const developer = await addMember({ kind: 'project', projectIds: [project.id] });
    const start = (id: string, member: AgentMember) =>
      create(id, 'Check the release', 'first', { agentMemberId: member.id, backendId: 'claude', projectId: member.projectId });

    settings.setSettings({ workItems: { composerSessions: true } });
    const plain = await start('manual', personal);
    expect(plain.statusCode, plain.body).toBe(202);
    expect(store.getSession('manual').workItemId).toBeUndefined();
    const converted = await call('POST', '/api/sessions/manual/work-item', { workItemId: 'new' });
    expect(converted.statusCode, converted.body).toBe(200);
    const manual = converted.json().workItem as WorkItem;
    expect(manual).toMatchObject({ source: 'session', assignee: { kind: 'member', memberId: personal.id } });
    expect(manual.projectId).toBeUndefined();
    const updated = await call('PATCH', `/api/work-items/${manual.id}`, { status: 'done' });
    expect(updated.json()).toMatchObject({ id: store.getSession('manual').workItemId, status: 'done' });
    const retried = await call('POST', '/api/sessions/manual/work-item', { workItemId: 'new' });
    expect(retried.json().workItem).toMatchObject({ id: manual.id, status: 'done' });

    settings.setSettings({ workItems: { composerSessions: false, memberComposerSessions: true } });
    expect((await create('ordinary')).statusCode).toBe(202);
    expect(store.getSession('ordinary').workItemId).toBeUndefined();
    for (const member of [personal, developer]) {
      const response = await start(member.id, member);
      expect(response.statusCode, response.body).toBe(202);
      const taskId = response.json().session.workItemId;
      expect(taskId).toBeTruthy();
      expect((await start(member.id, member)).json().session.workItemId).toBe(taskId);
      const task = (await items()).items.find(item => item.id === taskId)!;
      expect(task).toMatchObject({ status: 'doing', source: 'composer', assignee: { kind: 'member', memberId: member.id } });
      expect(task.projectId).toBe(member === developer ? project.id : undefined);
      expect(riffetMcp.tools(store.getSession(member.id)).map(tool => tool.name)).toContain('task_submit');
    }
    expect((await items()).items).toHaveLength(3);
  });

  it('attaches a conversation, moving todo to doing with its events, and gives a fork or handoff a task of its own', async () => {
    const { store, call, project } = await boot();
    const item = (await call('POST', '/api/work-items', { id: 'w1', title: '  Ship it  ', labels: ['a', 'a', 'b'] })).json() as WorkItem;
    expect(item).toMatchObject({ title: 'Ship it', status: 'todo', labels: ['a', 'b'], number: 1 });
    expect((await call('POST', '/api/work-items', { id: 'w1', title: 'other' })).json()).toMatchObject({ title: 'Ship it' });
    const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'cursor', title: 'Work' });
    const attached = (await call('POST', `/api/sessions/${session.id}/work-item`, { workItemId: 'w1' })).json() as { session: Session; workItem: WorkItem };
    expect(attached.session.workItemId).toBe('w1');
    expect(attached.workItem.status).toBe('doing');
    const events = (await call('GET', '/api/work-items/w1/events')).json() as WorkItemEvent[];
    expect(events.map(event => event.kind)).toEqual(['created', 'session', 'status']);
    expect((await call('PATCH', '/api/work-items/w1', { title: 'Renamed', status: 'review' })).json()).toMatchObject({ title: 'Renamed', status: 'review' });
    expect((await call('POST', '/api/work-items/w1/comments', { id: 'k1', text: 'hi' })).statusCode).toBe(200);
    expect((await call('POST', '/api/work-items/w1/comments', { id: 'k1', text: 'hi' })).statusCode).toBe(200);
    expect((await call('GET', '/api/work-items/w1/events')).json()).toHaveLength(5);

    // A fork is a task of its own: the source's status moving does not move it.
    const fork = (await call('POST', `/api/sessions/${session.id}/fork`, { clientSessionId: 'fork-1', commandId: 'c1' })).json() as { session: Session };
    const forked = fork.session.workItemId!;
    expect(forked).toBeDefined();
    expect(forked).not.toBe('w1');
    expect((await call('PATCH', '/api/work-items/w1', { status: 'done' })).json()).toMatchObject({ status: 'done' });
    expect(((await call('GET', '/api/work-items')).json() as { items: WorkItem[] }).items.find(entry => entry.id === forked)).toMatchObject({ status: 'doing', titleSessionId: 'fork-1' });
    expect((await call('POST', `/api/sessions/${session.id}/fork`, { clientSessionId: 'fork-1', commandId: 'c1' })).json()).toMatchObject({ session: { workItemId: forked } });

    // A handoff also gets a task of its own rather than inheriting the source's (even when the source task is already done).
    const handoffBody = { clientSessionId: 'handoff-1', commandId: 'c2', target: { backendId: 'cursor' }, text: 'Continue here' };
    const handoff = (await call('POST', `/api/sessions/${session.id}/handoff`, handoffBody)).json() as { session: Session };
    const handedOff = handoff.session.workItemId!;
    expect(handedOff).toBeDefined();
    expect(handedOff).not.toBe('w1');
    expect(handedOff).not.toBe(forked);
    expect(((await call('GET', '/api/work-items')).json() as { items: WorkItem[] }).items.find(entry => entry.id === handedOff)).toMatchObject({ status: 'doing', titleSessionId: 'handoff-1' });
    expect((await call('POST', `/api/sessions/${session.id}/handoff`, handoffBody)).json()).toMatchObject({ session: { workItemId: handedOff } });
    // Store-level creation with a handoff origin does not inherit the source's workItemId either.
    const rawHandoff = store.createNativeSubmission('handoff-raw', { projectId: project.id, backendId: 'cursor', origin: { kind: 'handoff', sessionId: session.id } }, 'c3', { text: 'go', attachmentIds: [], context: [] });
    expect(rawHandoff.session.workItemId).toBeUndefined();

    expect((await call('DELETE', '/api/work-items/w1')).statusCode).toBe(204);
    expect(store.getSession(session.id).workItemId).toBeUndefined();
    expect(store.getSession('fork-1').workItemId).toBe(forked);
    expect(store.getSession('handoff-1').workItemId).toBe(handedOff);
    expect((await call('GET', '/api/work-items/w1/events')).statusCode).toBe(404);
  });

  it('answers 304 for a matching ETag and moves the revision on writes', async () => {
    const { store, call } = await boot();
    const first = await call('GET', '/api/work-items');
    const etag = String(first.headers.etag);
    expect((await call('GET', '/api/work-items', undefined, { 'if-none-match': etag })).statusCode).toBe(304);
    const before = store.workItemsRevision;
    const created = (await call('POST', '/api/work-items', { title: 'One' })).json() as WorkItem;
    expect(store.workItemsRevision).toBeGreaterThan(before);
    expect((await call('GET', '/api/work-items', undefined, { 'if-none-match': etag })).statusCode).toBe(200);
    const bootRes = (await call('GET', '/api/bootstrap')).json() as { workItemSummaries: unknown[]; revisions: { workItems: number } };
    expect(bootRes.revisions.workItems).toBe(store.workItemsRevision);
    expect(bootRes.workItemSummaries).toEqual([{ id: created.id, number: created.number, status: created.status }]);
  });

  it('takes a submission with evidence read from the conversation, and sends an answer once', async () => {
    const { store, call, create, projectDir, workItems, riffetMcp } = await boot();
    const id = ((await call('POST', '/api/work-items', { id: 'w-login', title: 'Fix the login', assignee: { kind: 'agent', backendId: 'cursor' } })).json() as WorkItem).id;
    expect((await create('s1', 'Fix the login', 'c-s1', { workItemId: id })).statusCode).toBe(202);
    expect((await call('PATCH', `/api/work-items/${id}`, { criteria: ['Tests pass', '  Lint is clean '] })).json()).toMatchObject({ criteria: ['Tests pass', 'Lint is clean'] });
    expect(riffetMcp.tools(store.getSession('s1')).map(tool => tool.name)).toContain('task_submit');

    // What the conversation ran and edited, as its CLI recorded it.
    // A call's start says what it was, its update how it ended; a subagent's lane counts as the conversation's own.
    const iso = (offset: number) => new Date(Date.now() + 1000 + offset).toISOString();
    const tool = (lane: string, callId: string, offset: number, start: object, end: object) => store.journal.append(lane, [
      { kind: 'tool_call', nativeId: `${callId}:start`, at: iso(offset), payload: { type: 'tool_call', data: { toolCallId: callId, status: 'in_progress', ...start } } },
      { kind: 'tool_call_update', nativeId: `${callId}:end`, at: iso(offset + 1), payload: { type: 'tool_call_update', data: { toolCallId: callId, ...end } } },
    ]);
    tool('s1', 't1', 0, { kind: 'execute', command: 'pnpm test' }, { status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'Exit code 1\nfail' } }] });
    tool('s1#sub:agent-1', 't2', 2, { kind: 'edit', locations: [{ path: join(projectDir, 'src/rejected.ts') }] }, { status: 'rejected' });
    tool('s1', 't3', 4, { kind: 'execute', command: 'pnpm test' }, {
      status: 'completed', exitCode: 0,
      fileSnapshots: [{ path: join(projectDir, 'src/login.ts'), status: 'created', preHash: null, postHash: 'body', added: 1, removed: 0, observed: true }],
    });

    // The agent's word is recorded beside the evidence, not instead of it.
    const submitted = workItems.submit('s1', { summary: 'Fixed it; all green', criteria: [{ met: true, note: 'pnpm test' }] });
    expect(submitted.status).toBe('review');
    expect(submitted.submission).toMatchObject({
      summary: 'Fixed it; all green',
      criteria: [{ text: 'Tests pass', met: true, note: 'pnpm test' }, { text: 'Lint is clean' }],
      evidence: {
        files: ['src/login.ts'],
        fileGroups: [{ files: [{ path: 'src/login.ts', observed: true }] }],
        commands: [{ command: 'pnpm test', result: 'ok', exitCode: 0, sessionId: 's1' }],
      },
    });

    // An answer reaches the conversation once, however often it is retried.
    const question = workItems.ask('s1', { question: 'Keep the old endpoint?', options: ['Yes', 'No'] });
    const runs = store.listRuns('s1').length;
    for (let i = 0; i < 2; i++) expect((await call('POST', `/api/work-items/${id}/questions/${question.id}/answer`, { text: 'No', commandId: 'a1' })).statusCode).toBe(200);
    expect(store.listRuns('s1')).toHaveLength(runs + 1);
    expect((await call('GET', '/api/work-items')).json().items[0].questions).toBeUndefined();

    // Rework goes back to doing and sends the reasons once.
    for (let i = 0; i < 2; i++) expect((await call('POST', `/api/work-items/${id}/rework`, { text: 'Lint still fails', commandId: 'r1' })).json()).toMatchObject({ status: 'doing' });
    expect(store.listRuns('s1')).toHaveLength(runs + 2);
    expect((await call('GET', '/api/work-items')).json().items[0].questions).toBeUndefined();
    expect((await call('GET', `/api/work-items/${id}/brief`)).json().text).toContain('Fixed it; all green');

    // A stale task question can be dismissed without messaging the conversation, and closing the task clears remaining ones.
    const dismissed = workItems.ask('s1', { question: 'Still relevant?' });
    const runsBeforeDismiss = store.listRuns('s1').length;
    expect((await call('DELETE', `/api/work-items/${id}/questions/${dismissed.id}`)).statusCode).toBe(200);
    expect(store.listRuns('s1')).toHaveLength(runsBeforeDismiss);
    expect((await call('GET', '/api/work-items')).json().items[0].questions).toBeUndefined();

    workItems.ask('s1', { question: 'Leftover before done?' });
    expect((await call('PATCH', `/api/work-items/${id}`, { status: 'done' })).json().questions).toBeUndefined();
  });

  it('accepts explicit checks of text submissions without file versions', async () => {
    const { store, project, workItems } = await boot();
    const item = workItems.create({ title: 'Review a proposal', projectId: project.id });
    const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'cursor' });
    workItems.attachSession(session.id, item.id);
    const submission = workItems.submit(session.id, { summary: 'Proposed a rollout.' }).submission!;
    const check = store.createSession({ projectId: project.id, kind: 'native', backendId: 'cursor', origin: { kind: 'call', sessionId: session.id } });
    workItems.beginVerification(item.id, { at: submission.at, submittedAt: submission.at, submissionId: submission.id,
      backendId: 'cursor', state: 'running', sessionId: check.id });
    expect(workItems.finishVerification(item.id, check.id, { state: 'done', verdict: 'pass' })?.verification?.verdict).toBe('pass');
  });

  it('retains task snapshots and only serves them to the active verifier of the submission', async () => {
    const { store, project, projectDir } = await boot();
    const changes = {
      freeze: vi.fn(async () => ({ id: 'version-1', workspaceId: 'workspace', rootHash: 'root', complete: true })),
      retain: vi.fn(async () => {}),
      release: vi.fn(async () => {}),
      diff: vi.fn(async (): Promise<ChangesDiff> => ({ path: 'output.ts', before: null, after: 'answer\n' })),
    };
    const workItems = new WorkItemService(store, undefined, undefined, changes);
    cleanups.unshift(async () => workItems.close());
    const item = workItems.create({ title: 'Freeze delivery', projectId: project.id });
    const source = store.createSession({ projectId: project.id, kind: 'native', backendId: 'cursor', title: 'Source' });
    workItems.attachSession(source.id, item.id);
    const at = new Date().toISOString();
    const hash = store.journal.putSessionBlob(source.id, Buffer.from('answer\n'));
    store.journal.append(source.id, [{ kind: 'tool_call', nativeId: 'write', at, payload: {
      type: 'tool_call',
      data: { kind: 'edit', toolCallId: 'write', status: 'completed', fileSnapshots: [
        { path: join(projectDir, 'output.ts'), status: 'created', preHash: null, postHash: hash, added: 1, removed: 0 },
      ] },
    } }]);
    const pending = workItems.submit(source.id, { summary: 'Generated output.ts' });
    expect(pending.submission?.snapshotState).toBe('pending');
    await vi.waitFor(() => expect(changes.retain).toHaveBeenCalledOnce());
    const submission = workItems.get(item.id).submission!;
    expect(submission).toMatchObject({ snapshotState: 'complete', versions: [{ id: 'version-1', projectId: project.id }] });
    const makeCall = () => store.createSession({ projectId: project.id, kind: 'native', backendId: 'cursor', origin: { kind: 'call', sessionId: source.id } });
    const reviewer = makeCall();
    const other = makeCall();
    const grant = { at, submittedAt: submission.at, submissionId: submission.id, backendId: 'cursor', state: 'running', sessionId: reviewer.id } as const;
    const args = { versionId: 'version-1', path: 'output.ts' };
    const pass = { state: 'done', verdict: 'pass', text: 'Verdict: pass' } as const;
    const empty = makeCall();
    expect(workItems.beginVerification(item.id, { ...grant, sessionId: empty.id })).toBe(true);
    changes.diff.mockResolvedValueOnce({ files: [], total: 1 });
    await workItems.readVerificationVersion(empty, 'changes_list', { versionId: args.versionId, offset: 100 });
    const unchecked = workItems.finishVerification(item.id, empty.id, pass)!.verification!;
    expect(unchecked.verdict).toBe('unclear');
    expect(unchecked.text).not.toContain('Verdict: pass');
    expect(unchecked.reviewedVersionIds ?? []).toEqual([]);

    expect(workItems.beginVerification(item.id, grant)).toBe(true);
    expect(workItems.canReadVerificationVersions(reviewer)).toBe(true);
    expect(workItems.canReadVerificationVersions(other)).toBe(false);
    await expect(workItems.readVerificationVersion(other, 'changes_diff', args)).rejects.toMatchObject({ code: 'AGENT_NOT_ALLOWED' });
    await expect(workItems.readVerificationVersion(reviewer, 'changes_diff', { ...args, versionId: 'unknown' })).rejects.toMatchObject({ code: 'AGENT_NOT_ALLOWED' });
    await expect(workItems.readVerificationVersion(reviewer, 'changes_diff', args)).resolves.toMatchObject({ after: 'answer\n' });

    expect(workItems.finishVerification(item.id, reviewer.id, pass)?.verification?.verdict).toBe('pass');

    // A superseded or deleted source revokes reads, including one waiting on the native daemon.
    const late = makeCall();
    expect(workItems.beginVerification(item.id, { ...grant, sessionId: late.id })).toBe(true);
    await workItems.readVerificationVersion(late, 'changes_diff', args);
    let resolve!: (value: { path: string; before: null; after: string }) => void;
    const waiting = new Promise<{ path: string; before: null; after: string }>(done => { resolve = done; });
    changes.diff.mockImplementationOnce(() => waiting);
    const read = workItems.readVerificationVersion(late, 'changes_diff', args);
    store.deleteSessions(source.id, [source.id]);
    resolve({ path: 'output.ts', before: null, after: 'answer\n' });
    await expect(read).rejects.toMatchObject({ code: 'AGENT_NOT_ALLOWED' });
    expect(workItems.get(item.id).submission?.versions).toEqual([]);
    expect(workItems.finishVerification(item.id, late.id, pass)?.verification?.verdict).toBe('unclear');
    await vi.waitFor(() => expect(changes.release).toHaveBeenCalledOnce());
  });

  it('recovers a pending submission without restoring a deleted source from its old freeze receipt', async () => {
    const { store, project, projectDir } = await boot();
    const receipts = new Map<string, { id: string; workspaceId: string; rootHash: string; complete: boolean }>();
    const changes = {
      freeze: vi.fn(async (input: { requestId: string; workspaceId: string }) => {
        const receipt = { id: `version-${receipts.size + 1}`, workspaceId: input.workspaceId, rootHash: 'root', complete: true };
        receipts.set(input.requestId, receipt);
        return receipt;
      }),
      lookupRequest: vi.fn(async (_workspace: string, id: string) => receipts.get(id)),
      retain: vi.fn(async () => {}),
      release: vi.fn(async () => {}),
    };
    let acknowledge!: () => void;
    const waiting = new Promise<void>(resolve => { acknowledge = resolve; });
    changes.freeze.mockImplementationOnce(async input => {
      const receipt = { id: 'stopped-version', workspaceId: input.workspaceId, rootHash: 'root', complete: true };
      receipts.set(input.requestId, receipt);
      await waiting;
      return receipt;
    });
    const beforeRestart = new WorkItemService(store, undefined, undefined, changes);
    cleanups.unshift(async () => beforeRestart.close());
    const item = beforeRestart.create({ title: 'Keep only surviving sources', projectId: project.id });
    const source = store.createSession({ projectId: project.id, kind: 'native', backendId: 'cursor', title: 'Source' });
    const removed = store.createSession({ projectId: project.id, kind: 'native', backendId: 'cursor', title: 'Removed' });
    for (const [session, name] of [[source, 'own.txt'], [removed, 'gone.txt']] as const) {
      beforeRestart.attachSession(session.id, item.id);
      const hash = store.journal.putSessionBlob(session.id, Buffer.from(name));
      store.journal.append(session.id, [{ kind: 'tool_call', nativeId: 'write', payload: {
        type: 'tool_call',
        data: { kind: 'edit', toolCallId: 'write', status: 'completed', fileSnapshots: [
          { path: join(projectDir, name), status: 'created', preHash: null, postHash: hash, added: 1, removed: 0 },
        ] },
      } }]);
    }
    beforeRestart.submit(source.id, { summary: 'Saved both files' });
    await vi.waitFor(() => expect(changes.freeze).toHaveBeenCalledOnce());
    beforeRestart.close();
    store.deleteSessions(removed.id, [removed.id]);
    acknowledge();

    const restored = new WorkItemService(store, undefined, undefined, changes);
    cleanups.unshift(async () => restored.close());
    await vi.waitFor(() => expect(changes.release).toHaveBeenCalledOnce());
    expect(changes.freeze).toHaveBeenCalledTimes(2);
    expect(changes.freeze.mock.calls[0]![0].requestId).not.toBe(changes.freeze.mock.calls[1]![0].requestId);
    expect(changes.release.mock.calls[0]).toContain('stopped-version');
    expect(restored.get(item.id).submission).toMatchObject({
      snapshotState: 'partial',
      versions: [{ id: 'version-2', sourceSessionIds: [source.id] }],
    });
  });

  it('records what held the owner up, from the conversations\' own state changes', async () => {
    const { store, call, project, workItems } = await boot();
    const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'cursor', title: 'Work' });
    const parallel = store.createSession({ projectId: project.id, kind: 'native', backendId: 'cursor', title: 'Parallel' });
    const idleChat = store.createSession({ projectId: project.id, kind: 'native', backendId: 'cursor', title: 'Idle chat' });
    const task = workItems.create({ title: 'Work', projectId: project.id });
    workItems.attachSession(session.id, task.id);
    const at = (iso: string, state: Session['state'], id = session.id) => { vi.setSystemTime(new Date(iso)); store.updateSession(id, { state }); };
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      at('2026-11-10T02:00:00Z', 'running');
      at('2026-11-10T02:01:00Z', 'waiting'); // an approval
      at('2026-11-10T02:03:00Z', 'running');
      at('2026-11-10T02:10:00Z', 'idle'); // the turn ends
      // A parallel conversation stopped during [02:20, 02:35] overlaps [02:10, 02:40] and must not double-count.
      at('2026-11-10T02:15:00Z', 'running', parallel.id);
      at('2026-11-10T02:20:00Z', 'idle', parallel.id);
      at('2026-11-10T02:35:00Z', 'running', parallel.id);
      at('2026-11-10T02:40:00Z', 'running'); // the owner comes back half an hour later
      at('2026-11-10T02:50:00Z', 'idle');
      vi.setSystemTime(new Date('2026-11-10T03:00:00Z'));
      workItems.patch(task.id, { status: 'done' }); // the owner settles it ten minutes later
      at('2026-11-13T09:00:00Z', 'running'); // coming back days later is not a wait
      // An unarchived conversation resumed 20 hours later is an idle hiatus, not a 20-hour wait.
      at('2026-11-10T04:00:00Z', 'running', idleChat.id);
      at('2026-11-10T04:05:00Z', 'idle', idleChat.id);
      at('2026-11-11T00:05:00Z', 'running', idleChat.id);
    } finally { vi.useRealTimers(); }
    const report = (await call('GET', '/api/work-items/north-star?from=2026-11-10T00:00:00Z&to=2026-11-11T00:00:00Z&tz=UTC')).json() as { days: Array<{ date: string; decisions: number; waitMs: number }> };
    expect(report.days.find(day => day.date === '2026-11-10')).toMatchObject({ decisions: 1, waitMs: 2 * 60_000 + 30 * 60_000 + 10 * 60_000 });
  });

  it('lets the assistant plan and start tasks, each start opening one conversation', async () => {
    const { store, call, project, items, riffetMcp, assistant } = await boot();
    const member = (await call('POST', '/api/team/members', { name: '个人助理', scope: { kind: 'global' } })).json() as AgentMember;
    const home = store.getProject(member.projectId);
    // The assistant's own conversation is not a task, and only it is given the board tools.
    const mainReply = await call('POST', '/api/sessions', { kind: 'native', projectId: home.id, backendId: 'claude', clientSessionId: 'a1', initialMessage: { commandId: 'c-a1', text: 'Fix the login and add a test' } });
    expect(mainReply.statusCode, mainReply.body).toBe(202);
    expect(store.getSession('a1').workItemId).toBeUndefined();
    expect(riffetMcp.tools(store.getSession('a1')).map(tool => tool.name)).toContain('task_create');
    // A scheduled task would open conversations in its project that no list shows; it wakes itself instead.
    expect(riffetMcp.tools(store.getSession('a1')).map(tool => tool.name)).not.toContain('schedule_task');
    expect(riffetMcp.tools(store.getSession('a1')).map(tool => tool.name)).toContain('schedule_wakeup');
    expect((await call('POST', '/api/sessions', { kind: 'native', projectId: project.id, backendId: 'cursor', clientSessionId: 's1', initialMessage: { commandId: 'c-s1', text: 'Other work' } })).statusCode).toBe(202);
    expect(riffetMcp.tools(store.getSession('s1')).map(tool => tool.name)).not.toContain('task_create');
    expect(riffetMcp.tools(store.getSession('s1')).map(tool => tool.name)).not.toContain('session_read');

    // A member can open multiple parallel conversations in its own project.
    const another = await call('POST', '/api/sessions', { kind: 'native', projectId: home.id, backendId: 'claude', clientSessionId: 'a2', initialMessage: { commandId: 'c-a2', text: 'Another' } });
    expect(another.statusCode, another.body).toBe(202);
    // It sees the owner's conversations, never its own project's or another system project's.
    const listed = await assistant.call('session_list', {}, { sessionId: 'a1' }) as { sessions: Array<{ id: string }> };
    expect(listed.sessions.map(session => session.id)).toEqual(['s1']);
    await expect(assistant.call('session_read', { session: 'a1' }, { sessionId: 'a1' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    // A planned change waits for the owner; starting it opens one conversation that carries the brief.
    const planned = await assistant.call('task_create', { title: 'Fix the login', criteria: ['Tests pass'], project: 'Tasks', agent: 'cursor', start: false }, { sessionId: 'a1' }) as { created: { task: number; status: string } };
    expect(planned.created).toMatchObject({ status: 'todo' });
    const item = (await items()).items.find(entry => entry.number === planned.created.task)!;
    expect(item).toMatchObject({ source: 'assistant', sourceSessionId: 'a1', projectId: project.id, assignee: { kind: 'agent', backendId: 'cursor' } });
    const before = store.listSessions().length;
    const [first, second] = await Promise.allSettled([call('POST', `/api/work-items/${item.id}/start`), assistant.call('task_start', { task: `#${item.number}` })]);
    expect([first, second].filter(result => result.status === 'fulfilled' && (!('statusCode' in result.value) || (result.value as { statusCode: number }).statusCode === 200))).toHaveLength(1);
    const opened = store.listSessions().filter(session => session.workItemId === item.id);
    expect(store.listSessions()).toHaveLength(before + 1);
    expect(opened).toHaveLength(1);
    expect(store.listRuns(opened[0]!.id)[0]!.prompt).toContain('Fix the login');
    expect(opened[0]!.title).toBe('Fix the login');
    expect((await items()).items.find(entry => entry.id === item.id)!.status).toBe('doing');
  });

  it('lets a member plan for another member, which works its task as itself and plans only sub-tasks for Agents under it', async () => {
    const { store, call, project, items, assistant } = await boot();
    const chiefRes = await call('POST', '/api/team/members', { name: '协调员', scope: { kind: 'global' } });
    expect(chiefRes.statusCode, chiefRes.body).toBe(201);
    const chief = chiefRes.json() as AgentMember;
    const created = await call('POST', '/api/team/members', { name: 'QA', scope: { kind: 'project', projectIds: [project.id] } });
    expect(created.statusCode, created.body).toBe(201);
    const qa = created.json() as AgentMember;
    // The member that plans a task follows it up (docs/TASK-BOARD.md §5.2).
    const planned = await assistant.call('task_create', { title: 'Check the release', project: 'Tasks', member: 'QA', start: false }, { sessionId: 'a1', memberId: chief.id }) as { created: { task: number } };
    const item = (await items()).items.find(entry => entry.number === planned.created.task)!;
    expect(item).toMatchObject({ assignee: { kind: 'member', memberId: qa.id }, supervisorMemberId: chief.id, projectId: project.id });
    const started = await call('POST', `/api/work-items/${item.id}/start`);
    expect(started.statusCode, started.body).toBe(200);
    const lead = store.listSessions().find(session => session.workItemId === item.id)!;
    expect(lead).toMatchObject({ agentMemberId: qa.id, projectId: project.id });

    // Leading it, QA plans for Agents only, under its task, in its project, and follows them up itself.
    await expect(assistant.call('task_create', { title: 'Ask someone', member: '协调员', start: false }, { sessionId: lead.id, memberId: qa.id })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    const sub = await assistant.call('task_create', { title: 'Run the suite', agent: 'cursor', start: false }, { sessionId: lead.id, memberId: qa.id }) as { created: { task: number } };
    expect((await items()).items.find(entry => entry.number === sub.created.task)).toMatchObject({ parentId: item.id, projectId: project.id, supervisorMemberId: qa.id, assignee: { kind: 'agent', backendId: 'cursor' } });
    for (let index = 1; index < TEAM_BUDGET.leaderOpenTasks; index++) await assistant.call('task_create', { title: `Sub ${index}`, agent: 'cursor', start: false }, { sessionId: lead.id, memberId: qa.id });
    await expect(assistant.call('task_create', { title: 'One too many', agent: 'cursor', start: false }, { sessionId: lead.id, memberId: qa.id })).rejects.toMatchObject({ code: 'LEADER_TASK_LIMIT' });

    // Bound to its project, it neither sees nor touches a task elsewhere (docs/TEAM.md §4.1).
    const elsewhere = (await call('POST', '/api/work-items', { title: 'Somewhere else', assignee: { kind: 'agent', backendId: 'cursor' } })).json() as WorkItem;
    const scoped = { sessionId: lead.id, memberId: qa.id, allowedProjectIds: [project.id] };
    const listed = await assistant.call('task_list', {}, scoped) as { tasks: Array<{ task: number }> };
    expect(listed.tasks.map(entry => entry.task)).not.toContain(elsewhere.number);
    expect(listed.tasks.map(entry => entry.task)).toContain(item.number);
    for (const tool of ['task_get', 'task_start', 'task_comment']) {
      await expect(assistant.call(tool, { task: elsewhere.number, text: 'hi' }, scoped)).rejects.toMatchObject({ code: 'WORK_ITEM_NOT_FOUND' });
    }
  });

  it("keeps the owner's edit of a team member's instructions and resets to template on null", async () => {
    const { call, stateDir } = await boot();
    expect((await call('GET', '/api/assistant/instructions')).statusCode).toBe(404);
    const member = (await call('POST', '/api/team/members', { name: '笔记助手', scope: { kind: 'personal' } })).json() as AgentMember;
    const read = async () => (await call('GET', `/api/team/members/${member.id}/instructions`)).json() as { text: string; custom: boolean };
    const initial = await read();
    expect(readFileSync(join(stateDir, 'team', member.id, 'CLAUDE.md'), 'utf8')).toBe('@AGENTS.md\n@USER.md\n'); // privacy: allow Claude Code file imports
    expect((await call('PUT', `/api/team/members/${member.id}/instructions`, { text: 'Answer in one line.' })).json()).toEqual({ text: 'Answer in one line.\n', custom: true });
    expect(readFileSync(join(stateDir, 'team', member.id, 'AGENTS.md'), 'utf8')).toBe('Answer in one line.\n');
    expect((await call('PUT', `/api/team/members/${member.id}/instructions`, { text: null })).json()).toEqual(initial);
  });

  it("shows the owner a team member's memory and nothing a link in it points at", async () => {
    const { call, stateDir, projectDir } = await boot();
    const member = (await call('POST', '/api/team/members', { name: '记忆助手', scope: { kind: 'personal' } })).json() as AgentMember;
    const read = async () => (await call('GET', `/api/team/members/${member.id}/memory`)).json() as { profile: string; index: string; entries: Array<{ name: string; text: string }> };
    const home = join(stateDir, 'team', member.id);
    await read();
    writeFileSync(join(projectDir, 'secret.md'), 'outside');
    writeFileSync(join(home, 'memory', 'tea.md'), 'Longjing');
    symlinkSync(join(projectDir, 'secret.md'), join(home, 'memory', 'linked.md'));
    expect((await read()).entries).toEqual([expect.objectContaining({ name: 'tea.md', text: 'Longjing' })]);
    // The directory itself replaced by a link is no longer its memory.
    rmSync(join(home, 'memory'), { recursive: true });
    mkdirSync(join(projectDir, 'elsewhere'));
    writeFileSync(join(projectDir, 'elsewhere', 'MEMORY.md'), 'outside');
    writeFileSync(join(projectDir, 'elsewhere', 'note.md'), 'outside');
    symlinkSync(join(projectDir, 'elsewhere'), join(home, 'memory'));
    expect(await read()).toMatchObject({ index: '', entries: [] });
  });

  it("lets supervision push a stopped task twice, then only the owner's word moves it on", async () => {
    const { store, call, create, workItems } = await boot();
    const id = ((await call('POST', '/api/work-items', { id: 'w-push', title: 'Ship it', assignee: { kind: 'agent', backendId: 'cursor' } })).json() as WorkItem).id;
    expect((await create('s1', 'Ship it', 'c-s1', { workItemId: id })).statusCode).toBe(202);
    const sent = () => store.listRuns('s1').filter(run => run.commandId.startsWith('supervise-')).length;
    workItems.nudge(id, '继续', 'supervise-r1-0');
    // The same message again sends nothing new.
    workItems.nudge(id, '继续', 'supervise-r1-0');
    workItems.superviseRework(id, 'The tests still fail', 'supervise-r2-0');
    expect(sent()).toBe(2);
    expect(() => workItems.nudge(id, '继续', 'supervise-r3-0')).toThrow(/pushed twice/);
    workItems.markStuck(id, 'Needs a decision on the API');
    expect(workItems.get(id).stuck?.note).toBe('Needs a decision on the API');
    // The owner answers in the conversation: supervision may push again, and it is no longer stuck once the conversation runs.
    expect((await call('POST', '/api/sessions/s1/native/send', { commandId: 'owner-1', text: 'Use the new API' })).statusCode).toBeLessThan(300);
    workItems.nudge(id, '继续', 'supervise-r4-0');
    expect(sent()).toBe(3);
    workItems.clearStuck(id);
    expect(workItems.get(id).stuck).toBeUndefined();
  });

  it('supports watching with snooze/delegation, skips supervision while watching, and settles on cancel', async () => {
    const { store, call, create, workItems } = await boot();
    const id = ((await call('POST', '/api/work-items', { id: 'w-watch', title: 'Watch rollout', assignee: { kind: 'agent', backendId: 'cursor' } })).json() as WorkItem).id;
    expect((await create('s1', 'Watch rollout', 'c-s1', { workItemId: id })).statusCode).toBe(202);
    const until = new Date(Date.now() + 86_400_000).toISOString();
    const watched = (await call('PATCH', `/api/work-items/${id}`, { status: 'watching', watch: { until, note: 'Observe canary error rate' } })).json() as WorkItem;
    expect(watched).toMatchObject({ status: 'watching', watch: { until, note: 'Observe canary error rate' } });
    // Bootstrap summary carries watchUntil for inbox badge calculations.
    const bootRes = (await call('GET', '/api/bootstrap')).json() as { workItemSummaries: Array<{ id: string; status: string; watchUntil?: string }> };
    expect(bootRes.workItemSummaries.find(entry => entry.id === id)).toMatchObject({ status: 'watching', watchUntil: until });

    // Without any delegation-capable team member, watch-delegation fails with 409 NO_DELEGATION_MEMBER.
    const noMember = await call('POST', `/api/work-items/${id}/watch-delegation`, {
      attention: 'Alert on new release',
      trigger: { kind: 'github-release', repo: 'riffet/riffet' },
    });
    expect(noMember.statusCode).toBe(409);
    expect(noMember.json()).toMatchObject({ error: { code: 'NO_DELEGATION_MEMBER' } });

    // Create a delegation-capable member and attach a delegation from the board.
    const watcher = (await call('POST', '/api/team/members', { name: '发布盯盘', scope: { kind: 'personal' }, capabilities: { delegations: true } })).json() as AgentMember;
    const linked = (await call('POST', `/api/work-items/${id}/watch-delegation`, {
      attention: 'Alert on new release',
      trigger: { kind: 'github-release', repo: 'riffet/riffet' },
    })).json() as { item: WorkItem; delegation: { id: string; state: string; memberId?: string } };
    expect(linked.delegation.state).toBe('active');
    expect(linked.delegation.memberId).toBe(watcher.id);
    expect(linked.item.watch?.delegationId).toBe(linked.delegation.id);

    // Leaving watching clears watch metadata and ends the linked delegation.
    const closed = (await call('PATCH', `/api/work-items/${id}`, { status: 'cancelled' })).json() as WorkItem;
    expect(closed.status).toBe('cancelled');
    expect(closed.watch).toBeUndefined();
    const delegations = (await call('GET', '/api/team/delegations')).json() as { delegations: Array<{ id: string; state: string }> };
    expect(delegations.delegations.find(entry => entry.id === linked.delegation.id)?.state).toBe('ended');
    // Closed tasks cannot be started.
    expect((await call('POST', `/api/work-items/${id}/start`)).statusCode).toBe(409);
  });

  it('starts a task once when its last prerequisite is done, and sends it to the inbox when one is dropped', async () => {
    const { store, call, project, workItems } = await boot();
    const agent = { kind: 'agent', backendId: 'cursor' };
    const make = async (id: string, title: string, extra: object = {}) => (await call('POST', '/api/work-items', { id, title, assignee: agent, projectId: project.id, ...extra })).json() as WorkItem;
    const api = await make('w-api', 'Define the API');
    const ui = await make('w-ui', 'Build the screen', { blockedBy: [api.id] });
    // Waiting on each other, or on itself, is refused.
    expect((await call('PATCH', `/api/work-items/${api.id}`, { blockedBy: [ui.id] })).statusCode).toBe(400);
    expect((await call('PATCH', `/api/work-items/${ui.id}`, { blockedBy: [ui.id] })).statusCode).toBe(400);
    const opened = () => store.listSessions().filter(session => session.workItemId === ui.id);

    // 开始 while the API is open: in progress with no conversation.
    const queued = (await call('POST', `/api/work-items/${ui.id}/start`)).json() as { item: WorkItem; sessionId?: string };
    expect(queued.sessionId).toBeUndefined();
    expect(queued.item.status).toBe('doing');
    expect(opened()).toHaveLength(0);

    // The API delivered and is done: the screen starts once, its brief carrying what the API delivered.
    expect((await call('POST', '/api/sessions', { kind: 'native', projectId: project.id, backendId: 'cursor', clientSessionId: 's-api', workItemId: api.id, initialMessage: { commandId: 'c-api', text: 'Define the API' } })).statusCode).toBe(202);
    workItems.submit('s-api', { summary: 'Added GET /api/screen' });
    expect((await call('PATCH', `/api/work-items/${api.id}`, { status: 'done' })).statusCode).toBe(200);
    await vi.waitFor(() => expect(opened()).toHaveLength(1));
    expect(store.listRuns(opened()[0]!.id)[0]!.prompt).toContain('Added GET /api/screen');
    // Reopened and done again, it starts nothing new.
    await call('PATCH', `/api/work-items/${api.id}`, { status: 'doing' });
    await call('PATCH', `/api/work-items/${api.id}`, { status: 'done' });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(opened()).toHaveLength(1);

    // Moved to 进行中 by hand rather than started: it does not start by itself.
    const docs = await make('w-docs', 'Write the docs', { blockedBy: [ui.id] });
    await call('PATCH', `/api/work-items/${docs.id}`, { status: 'doing' });
    await call('PATCH', `/api/work-items/${ui.id}`, { status: 'done' });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(store.listSessions().filter(session => session.workItemId === docs.id)).toHaveLength(0);

    // A prerequisite cancelled: the waiting task does not start and asks the owner.
    const spec = await make('w-spec', 'Write the spec');
    const impl = await make('w-impl', 'Implement the spec', { blockedBy: [spec.id] });
    await call('POST', `/api/work-items/${impl.id}/start`);
    await call('PATCH', `/api/work-items/${spec.id}`, { status: 'cancelled' });
    await vi.waitFor(() => expect(workItems.get(impl.id).stuck?.note).toContain(`#${spec.number}`));
    expect(store.listSessions().filter(session => session.workItemId === impl.id)).toHaveLength(0);
    // The owner drops the prerequisite: it starts.
    expect((await call('PATCH', `/api/work-items/${impl.id}`, { blockedBy: null })).statusCode).toBe(200);
    await vi.waitFor(() => expect(store.listSessions().filter(session => session.workItemId === impl.id)).toHaveLength(1));
  });

  it('resolves taskPart language via locale.ts across create, brief, start, answer, and rework', async () => {
    const { store, call, create, project, workItems } = await boot();

    // 1. Code-only task created under zh-Hans UI resolves brief to Chinese even on later unattended reads.
    const zhCodeItem = (await call(
      'POST',
      '/api/work-items',
      { title: '`pnpm test`', projectId: project.id, assignee: { kind: 'agent', backendId: 'cursor' } },
      { [CLIENT_LOCALE_HEADER]: 'zh-Hans' },
    )).json() as WorkItem;
    expect((await call('GET', `/api/work-items/${zhCodeItem.id}/brief`)).json().text).toContain(`# 任务 #${zhCodeItem.number}：`);

    // 2. Predominantly English prose quoting a short Chinese error on an English UI stays English on start, answer, and rework.
    const enMixedItem = (await call(
      'POST',
      '/api/work-items',
      { title: 'Explain why 连接超时 happens when connecting to the server', projectId: project.id, assignee: { kind: 'agent', backendId: 'cursor' } },
      { [CLIENT_LOCALE_HEADER]: 'en' },
    )).json() as WorkItem;
    const started = (await call('POST', `/api/work-items/${enMixedItem.id}/start`, undefined, { [CLIENT_LOCALE_HEADER]: 'en' })).json() as { item: WorkItem; sessionId: string };
    expect(store.listRuns(started.sessionId)[0]!.prompt).toContain(`# Task #${enMixedItem.number}:`);

    const q = workItems.ask(started.sessionId, { question: 'Need retry?' });
    await call(
      'POST',
      `/api/work-items/${enMixedItem.id}/questions/${q.id}/answer`,
      { text: 'Explain why 连接超时 happens again on retry', commandId: 'ans-en-mixed' },
      { [CLIENT_LOCALE_HEADER]: 'en' },
    );
    expect(store.listRuns(started.sessionId).at(-1)!.prompt).toContain('About your question "Need retry?", the answer:');

    await call(
      'POST',
      `/api/work-items/${enMixedItem.id}/rework`,
      { text: 'Explain why 连接超时 still happens under load', commandId: 'rew-en-mixed' },
      { [CLIENT_LOCALE_HEADER]: 'en' },
    );
    expect(store.listRuns(started.sessionId).at(-1)!.prompt).toContain('The work was not accepted. Change it as below, then deliver it again:');

    // 3. Explicit Chinese rework text overrides English UI header.
    await call(
      'POST',
      `/api/work-items/${enMixedItem.id}/rework`,
      { text: '请补充连接超时的重试日志与边界测试', commandId: 'rew-zh' },
      { [CLIENT_LOCALE_HEADER]: 'en' },
    );
    expect(store.listRuns(started.sessionId).at(-1)!.prompt).toContain('验收没有通过，请按下面的意见修改，改完再交付：');

    // 4. Unattended brief without headers respects text -> ownerLocale -> 'en'.
    await create('s-plain');
    const ownerItem = workItems.create({ title: '`npm run lint`', projectId: project.id });
    expect(workItems.brief(ownerItem.id, { ownerLocale: 'zh-Hans' })).toContain(`# 任务 #${ownerItem.number}：`);
    expect(workItems.brief(ownerItem.id)).toContain(`# Task #${ownerItem.number}:`);
  });
});

it('excludes peer- and workflow- commands from owner presence checks', () => {
  expect(isSystemCommand('peer-abc123456789-session')).toBe(true);
  expect(isSystemCommand('workflow-1234')).toBe(true);
  expect(isSystemCommand('user-command-1')).toBe(false);
});

it('records recovered workflow deliveries once, only on the original task, without accepting them', () => {
  const store = new Store(':memory:');
  const board = new WorkItemService(store);
  try {
    const project = store.createProject('/tmp', 'Workflow');
    const session = store.createSession({ projectId: project.id, kind: 'native' });
    const item = board.create({ title: 'Test', projectId: project.id, status: 'doing' });
    board.attachSession(session.id, item.id);
    const run = { id: 'workflow-1', projectId: project.id, sessionId: session.id, workItemId: item.id, status: 'completed' as const, updatedAt: new Date().toISOString() };
    const connect = () => board.connectWorkflows({ onChange: () => () => {}, getWorkItemRuns: () => [run] });
    connect();
    connect();
    expect(board.get(item.id)).toMatchObject({ status: 'doing' });
    expect(board.events(item.id).filter(e => e.kind === 'comment')).toHaveLength(1);
    expect(board.submit(session.id, { summary: 'Ready' }).submission?.workflowRunIds).toEqual([run.id]);
    expect(board.submit(session.id, { summary: 'Again' }).submission?.workflowRunIds).toBeUndefined();
    board.attachSession(session.id, undefined);
    run.id = 'workflow-2';
    connect();
    expect(board.events(item.id).filter(e => e.kind === 'comment')).toHaveLength(1);
  } finally {
    board.close();
    store.close();
  }
});

it('parses English and legacy Chinese verdicts and computes supervision replyLanguage', () => {
  expect(verdictOf('Verdict: pass\nAll good.')).toBe('pass');
  expect(verdictOf('The checks did not pass.')).toBe('unclear');
  expect(verdictOf('Verdict: pass or fail?')).toBe('unclear');
  expect(verdictOf('**Verdict:** pass')).toBe('pass');
  expect(verdictOf('还不能确认是否通过')).toBe('unclear');
  expect(verdictOf('Verdict: fail\nTests failed.')).toBe('fail');
  expect(verdictOf('Verdict: fail (tests did not pass)')).toBe('fail');
  expect(verdictOf('Verdict: unclear\nMissing test logs.')).toBe('unclear');
  expect(verdictOf('Verdict: unclear (not sure if it passes)')).toBe('unclear');
  expect(verdictOf('结论：通过\n全部满足')).toBe('pass');
  expect(verdictOf('结论：不通过\n测试失败')).toBe('fail');
  expect(verdictOf('结论：无法判断')).toBe('unclear');

  vi.useFakeTimers();
  const store = new Store(':memory:');
  const board = new WorkItemService(store);
  try {
    const project = store.createProject('/tmp', 'Sup');
    const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'claude' });
    const item = board.create({ title: '排查同步延迟', projectId: project.id, criteria: ['确认根因'], status: 'doing' });
    board.attachSession(session.id, item.id);
    store.indexMessages([{ sessionId: session.id, messageId: 'u1', kind: 'user', text: '查一下为什么延迟', at: new Date().toISOString() }]);
    const queued: Array<Record<string, string | number>> = [];
    const sup = new Supervision({
      store,
      workItems: board,
      supervisor: () => 'default',
      enqueue: (_key, brief) => { queued.push(brief); },
      pending: () => false,
      agentLabel: () => 'Claude Code',
      locale: () => 'en',
    });
    const stop = sup.start();
    try {
      store.updateSession(session.id, { state: 'running' });
      store.updateSession(session.id, { state: 'idle' });
      vi.advanceTimersByTime(31_000);
    } finally {
      stop();
    }
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({
      status: 'doing',
      state: 'idle',
      submission: '(no submission yet)',
      replyLanguage: 'Simplified Chinese',
    });
    expect(assistantRunBrief('supervise', queued[0]!)).toContain('in Simplified Chinese');
  } finally {
    vi.useRealTimers();
    board.close();
    store.close();
  }
});
