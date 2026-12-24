import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { assistantRunBrief } from '../prompts/index.js';
import { Store } from '../store.js';
import { Consolidation } from './consolidation.js';
import { AssistantDelegations } from './delegations.js';

/*
 * The 助理's background runs (docs/ASSISTANT.md §7): one run per piece of work, and what a run found reaches the
 * owner once, across a restart.
 */

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); vi.restoreAllMocks(); });

async function boot(stateDir: string) {
  const booted = await createApp({ stateDir, auth: false, cliPath: '/nonexistent/cursor-agent' });
  vi.spyOn(booted.dispatch, 'kick').mockImplementation(() => undefined);
  vi.spyOn(booted.nativeBackends, 'assertAvailable').mockImplementation(() => undefined);
  // Avoid spawning real CLI availability probes across all backends on every test boot.
  vi.spyOn(booted.nativeBackends.catalog, 'listBackends').mockResolvedValue([
    { backendId: 'claude', label: 'Claude Code', available: true, models: [], profiles: [], capabilities: {} },
    { backendId: 'codex', label: 'Codex', available: false, models: [], profiles: [], capabilities: {} },
  ] as never);
  const pushes: string[] = [];
  vi.spyOn(booted.push, 'notice').mockImplementation(async (_sessionId, body) => { pushes.push(body); return true; });
  return { ...booted, pushes };
}

async function settled(check: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !check()) await new Promise(resolve => setTimeout(resolve, 10));
  expect(check()).toBe(true);
}

async function mcpOf(server: Awaited<ReturnType<typeof boot>>, sessionId: string) {
  const { credential } = JSON.parse(await readFile(server.riffetMcp.server(sessionId)!.args.at(-1)!, 'utf8')) as { credential: string };
  return async (method: 'tools/list' | 'tools/call', params?: { name: string; arguments: Record<string, unknown> }) => {
    const response = await server.app.inject({
      method: 'POST', url: '/api/riffet-mcp', headers: { host: '127.0.0.1:4317', authorization: `Bearer ${credential}` },
      payload: { method, params },
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json().result;
  };
}

describe('assistant background runs', () => {
  it('keeps an ended or replaced delegation when its old fetch fails', async () => {
    const store = new Store(':memory:');
    let failFetch: ((error: Error) => void) | undefined;
    const fire = vi.fn();
    const delegations = new AssistantDelegations({
      store, nextCron: () => undefined, timeZone: () => 'UTC', fire, expired: vi.fn(),
      taskStatuses: {
        baseline: () => ({ workItemId: 'task-id', taskNumber: 1, cursor: 'new-baseline' }),
        events: () => [], subscribe: () => () => {},
      },
      fetch: () => new Promise<Response>((_resolve, reject) => { failFetch = reject; }),
    });
    try {
      for (const change of [
        (id: string) => delegations.end(id, 'assistant'),
        (id: string) => delegations.update(id, { trigger: { kind: 'task-status', task: 1, status: 'review' } }),
      ]) {
        const watch = delegations.create({ goal: 'Watch page', attention: 'Notice changes', trigger: { kind: 'page', url: 'https://example.invalid' } }, 'member-1');
        const check = delegations.tick();
        const updated = change(watch.id);
        failFetch!(new Error('Old source unavailable'));
        await check;
        expect(delegations.get(watch.id)).toEqual(updated);
      }
      expect(fire).not.toHaveBeenCalled();
    } finally { store.close(); }
  });


  it('starts one run per key, writes its note with its outcome, and pushes an ask once across a restart', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'riffet-assistant-runs-'));
    cleanups.push(() => rm(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const first = await boot(stateDir);
    const member = await first.team.create({ name: '个人助理', scope: { kind: 'global' } });
    const runs = first.assistantRuns!;
    const brief = { goal: 'Watch releases', attention: 'Anything', trigger: '{}', until: '2027-01-01', cursor: 'v1', reason: 'v2 is out.', payload: 'notes' };
    // A run starts only while what it is for is still there.
    const d1 = first.assistantDelegations.create({ goal: 'Watch releases', attention: 'Anything', trigger: { kind: 'schedule', cron: '0 9 * * 5' } }, member.id).id;
    const run = runs.enqueue('delegation', `delegation:${d1}:v2`, brief, d1, member.id);
    // The same change again starts nothing new.
    expect(runs.enqueue('delegation', `delegation:${d1}:v2`, brief, d1, member.id).id).toBe(run.id);
    const made = () => { const id = runs.get(run.id)?.sessionId; try { return Boolean(id && first.store.getSession(id)); } catch { return false; } };
    await settled(() => made() || runs.get(run.id)?.state !== 'running');
    expect(runs.get(run.id)?.error).toBeUndefined();
    expect(made()).toBe(true);
    const sessionId = runs.get(run.id)!.sessionId!;
    const session = first.store.getSession(sessionId);
    expect(session.origin).toMatchObject({ kind: 'assistant', job: 'delegation', assistantRunId: run.id });
    expect(session.projectId).toBe(member.projectId);
    expect(session.approval).toBe('dontAsk');

    // A launch prompt can arrive before the first dispatch. It must keep the task reachable
    // while its owner is away, with one link to the waiting conversation across sweeps.
    first.store.updateSession(sessionId, { state: 'waiting' });
    await runs.sweep();
    await runs.sweep();
    expect(runs.get(run.id)).toMatchObject({ state: 'running', setupWaitAt: expect.any(Number) });
    expect(first.store.getSession(sessionId).archivedAt).toBeUndefined();
    expect(first.notices.list(sessionId)).toHaveLength(1);
    first.store.updateSession(sessionId, { state: 'idle' });
    await runs.sweep();
    expect(runs.get(run.id)?.setupWaitAt).toBeUndefined();

    // A main conversation for the note to reach, opened as a client opens it.
    const status = await first.app.inject({ method: 'GET', url: '/api/auth/status', headers: { host: '127.0.0.1:4317' } });
    const headers = { host: '127.0.0.1:4317', cookie: String(status.headers['set-cookie']).split(';')[0]!, 'x-csrf-token': (status.json() as { csrfToken: string }).csrfToken };
    // Not on an agent that does not isolate it: it would run with the owner's own configuration.
    const elsewhere = await first.app.inject({ method: 'POST', url: '/api/sessions', headers, payload: { kind: 'native', projectId: session.projectId, backendId: 'dsh', clientSessionId: 'elsewhere', initialMessage: { commandId: 'e1', text: 'hello' } } });
    expect(elsewhere.json()).toMatchObject({ error: { code: 'ASSISTANT_BACKEND_UNSUPPORTED' } });
    const opened = await first.app.inject({ method: 'POST', url: '/api/sessions', headers, payload: { kind: 'native', projectId: session.projectId, backendId: 'claude', clientSessionId: 'main', initialMessage: { commandId: 'm1', text: 'hello' } } });
    expect(opened.statusCode, opened.body).toBe(202);
    expect(first.team.latestPrivateSession(member.id)?.id).toBe('main');
    // The push is held back, as if the server stopped before it went out.
    let releasePush!: (value: boolean) => void;
    vi.mocked(first.push.notice).mockImplementationOnce(() => new Promise(resolve => { releasePush = resolve; }));
    const reported = await first.assistant!.call('run_report', { outcome: 'ask', text: 'v2 changes the parser API.' }, { sessionId });
    expect(reported).toMatchObject({ reported: 'ask' });
    // A second report of the same run changes nothing.
    await first.assistant!.call('run_report', { outcome: 'silent' }, { sessionId });
    expect(runs.get(run.id)).toMatchObject({ outcome: 'ask', text: 'v2 changes the parser API.', pushed: false });
    expect(runs.offerPending(member.id).map(note => note.text)).toEqual(['v2 changes the parser API.']);
    runs.settlePending(false, member.id);
    await first.app.close();
    releasePush(false);

    const second = await boot(stateDir);
    await second.assistantRuns!.sweep();
    expect(second.pushes).toEqual(['v2 changes the parser API.']);
    expect(second.assistantRuns!.get(run.id)?.pushed).toBe(true);
    await second.assistantRuns!.sweep();
    expect(second.pushes).toHaveLength(1);
    // The note was never carried by a turn that ended well, so it is still there.
    expect(second.assistantRuns!.offerPending(member.id)).toHaveLength(1);
    second.assistantRuns!.settlePending(true, member.id);
    expect(second.assistantRuns!.offerPending(member.id)).toHaveLength(0);
    await second.app.close();
  // Two servers boot here, and each first catalog read probes the agents' CLIs.
  }, 60_000);

  it('replays a committed task transition once when delegation consumption rolled back before restart', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'riffet-assistant-task-watch-'));
    let first: Awaited<ReturnType<typeof boot>> | undefined;
    let second: Awaited<ReturnType<typeof boot>> | undefined;
    cleanups.push(async () => {
      await first?.app.close();
      await second?.app.close();
      await rm(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });
    first = await boot(stateDir);
    const task = first.workItems.create({ title: 'Review deployment' });
    const other = first.workItems.create({ title: 'Unrelated task' });
    first.workItems.patch(task.id, { status: 'review' });
    const coordinator = await first.team.create({ name: '个人助理', scope: { kind: 'global' } });
    const assistant = first.store.getProject(coordinator.projectId);
    const status = await first.app.inject({ method: 'GET', url: '/api/auth/status', headers: { host: '127.0.0.1:4317' } });
    const headers = { host: '127.0.0.1:4317', cookie: String(status.headers['set-cookie']).split(';')[0]!, 'x-csrf-token': (status.json() as { csrfToken: string }).csrfToken };
    const opened = await first.app.inject({ method: 'POST', url: '/api/sessions', headers, payload: {
      kind: 'native', projectId: assistant.id, backendId: 'claude', clientSessionId: 'main',
      initialMessage: { commandId: 'subscribe', text: 'Notify me when this task is ready for review' },
    } });
    expect(opened.statusCode, opened.body).toBe(202);
    const ownerMcp = await mcpOf(first, 'main');
    const create = await ownerMcp('tools/call', { name: 'delegation_create', arguments: {
      goal: 'Review deployment', attention: 'Notify me every time it enters review',
      trigger: { kind: 'task-status', task: `#${task.number}`, status: 'review' },
    } });
    const { id } = create.structuredContent.created as { id: string };
    expect(first.assistantDelegations.get(id).trigger).toEqual({ kind: 'task-status', workItemId: task.id, taskNumber: task.number, status: 'review' });
    await first.assistantDelegations.tick(new Date(), true);
    first.workItems.patch(other.id, { status: 'review' });
    first.workItems.patch(task.id, { status: 'doing' });
    expect(first.assistantRuns!.recent()).toEqual([]);

    const baseline = first.assistantDelegations.get(id).cursor;
    const enqueue = first.assistantRuns!.enqueue.bind(first.assistantRuns!);
    vi.spyOn(first.assistantRuns!, 'enqueue').mockImplementationOnce((...args) => {
      enqueue(...args);
      throw new Error('Simulated failure before consumption commits');
    });
    first.workItems.patch(task.id, { status: 'review' });
    const event = first.workItems.events(task.id).at(-1)!;
    expect(event).toMatchObject({ kind: 'status', from: 'doing', to: 'review' });
    expect(first.assistantDelegations.get(id).cursor).toBe(baseline);
    expect(first.assistantRuns!.recent()).toEqual([]);
    await first.app.close();
    first = undefined;

    second = await boot(stateDir);
    await second.assistantDelegations.tick(new Date(), true);
    const restored = second;
    await settled(() => {
      const current = restored.assistantRuns!.recent()[0];
      if (!current?.sessionId) return false;
      try { restored.store.getSession(current.sessionId); return true; } catch { return false; }
    });
    const [run] = second.assistantRuns!.recent();
    expect(run).toMatchObject({ subject: id, key: `delegation-task-status:${id}:${event.id}`, brief: { payload: expect.stringContaining(event.id) } });
    expect(second.assistantDelegations.get(id).cursor).toBe(event.id);

    const project = second.store.createProject(stateDir, 'Work');
    const taskSession = second.store.createSession({ projectId: project.id, kind: 'native', backendId: 'claude', workItemId: task.id });
    const otherSession = second.store.createSession({ projectId: project.id, kind: 'native', backendId: 'claude', workItemId: other.id });
    const watchMcp = await mcpOf(second, run!.sessionId!);
    const watchTools = (await watchMcp('tools/list')).tools.map((tool: { name: string }) => tool.name);
    expect(watchTools).toEqual(expect.arrayContaining(['task_get', 'session_read', 'run_report']));
    for (const name of ['task_list', 'session_list', 'history_search', 'task_continue']) expect(watchTools).not.toContain(name);
    const call = (name: string, args: Record<string, unknown>) => watchMcp('tools/call', { name, arguments: args });
    expect(await call('task_get', { task: `#${task.number}` })).toMatchObject({ structuredContent: { task: task.number, title: task.title, status: 'review' } });
    expect(await call('task_get', { task: other.id })).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/^WORK_ITEM_NOT_FOUND:/) }] });
    expect(await call('session_read', { session: taskSession.id })).toMatchObject({ structuredContent: { id: taskSession.id, task: task.number } });
    const deniedSession = await call('session_read', { session: otherSession.id });
    expect(deniedSession).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/^INVALID_ARGUMENT:/) }] });
    const unknownSessionId = '00000000-0000-4000-8000-000000000000';
    const deniedUnknown = await call('session_read', { session: unknownSessionId });
    expect(deniedUnknown).toEqual({ isError: true, content: [{ type: 'text', text: deniedSession.content[0].text.replace(otherSession.id, unknownSessionId) }] });
    expect(await call('task_continue', { text: 'Continue' })).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/^TOOL_NOT_AVAILABLE:/) }] });

    second.assistantRuns!.report(run!.sessionId!, 'ask', 'Task ready for review.', 'main');
    second.assistantRuns!.report(run!.sessionId!, 'ask', 'Repeated result.', 'main');
    await second.assistantDelegations.tick(new Date(), true);
    second.workItems.patch(task.id, { status: 'review' });
    expect(second.assistantRuns!.recent()).toHaveLength(1);
    expect(second.notices.list('main').map(notice => notice.body)).toEqual(['Task ready for review.']);

    const orphan = second.store.createSession({ projectId: assistant.id, kind: 'native', backendId: 'claude', origin: { kind: 'assistant', job: 'supervise' } });
    const orphanMcp = await mcpOf(second, orphan.id);
    expect((await orphanMcp('tools/list')).tools).not.toContainEqual(expect.objectContaining({ name: 'task_continue' }));

    second.settings.setSettings({ workItems: { supervisor: coordinator.id } });
    const supervised = second.assistantRuns!.enqueue('supervise', `supervise:${task.id}:${taskSession.updatedAt}`, {
      number: task.number, title: task.title, status: 'review', criteria: 'Check the deployment', submission: '',
      sessionId: taskSession.id, agent: 'Claude Code', state: taskSession.state, stopNote: '', messages: '',
    }, task.id, coordinator.id);
    await settled(() => {
      const sessionId = restored.assistantRuns!.get(supervised.id)?.sessionId;
      if (!sessionId) return false;
      try { restored.store.getSession(sessionId); return true; } catch { return false; }
    });
    expect(second.assistantRuns!.get(supervised.id)?.error).toBeUndefined();
    const supervisionMcp = await mcpOf(second, second.assistantRuns!.get(supervised.id)!.sessionId!);
    expect((await supervisionMcp('tools/list')).tools).toContainEqual(expect.objectContaining({ name: 'task_continue' }));
    expect(await supervisionMcp('tools/call', { name: 'task_continue', arguments: { text: 'Continue the deployment review.' } })).toMatchObject({ structuredContent: { sent: task.number } });
  }, 60_000);

  it('isolates delegations, plugin-event runs, pending notes, and self-only history_search per team member', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'riffet-member-runs-'));
    const server = await boot(stateDir);
    cleanups.push(async () => { await server.app.close(); await rm(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
    vi.spyOn(server.plugins, 'assistantEventDeclared').mockImplementation(topic => topic === 'personal.finance/alert');

    const advisor = await server.team.create({
      name: '投资理财顾问',
      scope: { kind: 'personal' },
      capabilities: { delegations: true, orchestrate: false, workspace: false, workbenchAdmin: false },
    });
    const advisorMain = server.store.createSession({
      id: 'advisor-main', projectId: advisor.projectId, agentMemberId: advisor.id, kind: 'native', backendId: 'claude',
    });

    const chief = await server.team.create({
      name: '协调员',
      scope: { kind: 'global' },
    });
    const otherDelegation = server.assistantDelegations.create({
      goal: 'Chief member watch', attention: 'Chief only', trigger: { kind: 'schedule', cron: '0 9 * * 1' },
    }, chief.id);

    const advisorMcp = await mcpOf(server, advisorMain.id);
    const advisorTools = (await advisorMcp('tools/list')).tools.map((tool: { name: string }) => tool.name);
    expect(advisorTools).toEqual(expect.arrayContaining(['delegation_create', 'delegation_list', 'delegation_end', 'history_search', 'session_list', 'session_send']));
    expect(advisorTools).not.toContain('task_list');
    expect(advisorTools).not.toContain('session_read');

    // Member without 调度 may search its own conversation, never another session.
    const otherProj = server.store.createProject(stateDir, 'PrivateCode');
    const otherSession = server.store.createSession({ projectId: otherProj.id, kind: 'native', backendId: 'claude' });
    server.store.indexMessages([
      { sessionId: advisorMain.id, messageId: 'm1', kind: 'user', text: 'advisor-secret-token-42', at: new Date().toISOString() },
      { sessionId: otherSession.id, messageId: 'm2', kind: 'user', text: 'private-code-secret-99', at: new Date().toISOString() },
    ]);
    expect(await advisorMcp('tools/call', { name: 'history_search', arguments: { query: 'advisor-secret-token-42', session: 'self' } })).toMatchObject({
      structuredContent: { hits: [expect.objectContaining({ session: advisorMain.id })] },
    });
    expect(await advisorMcp('tools/call', { name: 'history_search', arguments: { query: 'private-code-secret-99' } })).toMatchObject({
      structuredContent: { hits: [] },
    });
    // Without 调度 or riffet.sessions, session_list stays scoped to @-referenced sessions only.
    expect(await advisorMcp('tools/call', { name: 'session_list', arguments: {} })).toMatchObject({
      structuredContent: { sessions: [] },
    });
    expect(await advisorMcp('tools/call', { name: 'history_search', arguments: { query: 'private-code-secret-99', session: otherSession.id } })).toMatchObject({
      isError: true,
      content: [{ text: expect.stringMatching(/^INVALID_ARGUMENT:/) }],
    });

    // Project-scoped member with 调度 cannot search outside its bound project or read personal members' history.
    const boundProj = server.store.createProject(join(stateDir, 'bound'), 'BoundCode');
    const qa = await server.team.create({ name: 'QA', scope: { kind: 'project', projectIds: [boundProj.id] } });
    const qaSession = server.store.createSession({ projectId: boundProj.id, agentMemberId: qa.id, kind: 'native', backendId: 'claude' });
    const qaMcp = await mcpOf(server, qaSession.id);
    expect(await qaMcp('tools/call', { name: 'history_search', arguments: { query: 'advisor-secret-token-42' } })).toMatchObject({ structuredContent: { hits: [] } });
    expect(await qaMcp('tools/call', { name: 'history_search', arguments: { query: 'private-code-secret-99' } })).toMatchObject({ structuredContent: { hits: [] } });

    // Member without 调度 cannot create task-status delegations.
    const task = server.workItems.create({ title: 'Secret task', assignee: { kind: 'agent', backendId: 'claude' }, projectId: otherProj.id });
    expect(await advisorMcp('tools/call', {
      name: 'delegation_create',
      arguments: { goal: 'Probe task', attention: 'Any', trigger: { kind: 'task-status', task: task.number, status: 'review' } },
    })).toMatchObject({
      isError: true,
      content: [{ text: expect.stringMatching(/^TOOL_NOT_AVAILABLE:/) }],
    });

    // Cross-member delegation mutation is denied.
    expect(await advisorMcp('tools/call', { name: 'delegation_end', arguments: { delegation: otherDelegation.id } })).toMatchObject({
      isError: true,
      content: [{ text: expect.stringMatching(/^DELEGATION_NOT_FOUND:/) }],
    });

    // Advisor creates a plugin-event delegation owned by itself.
    const created = await advisorMcp('tools/call', {
      name: 'delegation_create',
      arguments: { goal: '盯盘异常分诊', attention: '止损或逻辑失效时通知', trigger: { kind: 'plugin-event', topic: 'personal.finance/alert' } },
    });
    const delegationId = (created.structuredContent as { created: { id: string } }).created.id;
    expect(server.assistantDelegations.get(delegationId).memberId).toBe(advisor.id);

    // HTTP member delegations route returns only this member's delegations.
    const authStatus = await server.app.inject({ method: 'GET', url: '/api/auth/status', headers: { host: '127.0.0.1:4317' } });
    const cookie = String(authStatus.headers['set-cookie']).split(';')[0]!;
    const routeRes = await server.app.inject({ method: 'GET', url: `/api/team/members/${advisor.id}/delegations`, headers: { host: '127.0.0.1:4317', cookie } });
    expect(routeRes.statusCode).toBe(200);
    expect((routeRes.json() as { delegations: Array<{ id: string }> }).delegations.map(d => d.id)).toEqual([delegationId]);

    // Plugin event fans out to the subscribed advisor member, not default.
    expect(server.assistantDelegations.pluginEvent('personal.finance/alert', { symbol: '00700.HK', price: 347.8 }, 'evt-1')).toEqual({ delegations: 1 });
    await settled(() => {
      const current = server.assistantRuns!.recent(10, advisor.id)[0];
      if (!current?.sessionId) return false;
      try { server.store.getSession(current.sessionId); return true; } catch { return false; }
    });
    const [advisorRun] = server.assistantRuns!.recent(10, advisor.id);
    expect(advisorRun?.memberId).toBe(advisor.id);
    const runSession = server.store.getSession(advisorRun!.sessionId!);
    expect(runSession.projectId).toBe(advisor.projectId);
    expect(runSession.agentMemberId).toBe(advisor.id);

    // Background run can search its owning member's main conversation via session: "self", never others.
    const runMcp = await mcpOf(server, runSession.id);
    expect(await runMcp('tools/call', { name: 'history_search', arguments: { query: 'advisor-secret-token-42', session: 'self' } })).toMatchObject({
      structuredContent: { hits: [expect.objectContaining({ session: advisorMain.id })] },
    });
    expect(await runMcp('tools/call', { name: 'history_search', arguments: { query: 'private-code-secret-99' } })).toMatchObject({
      structuredContent: { hits: [] },
    });
    expect(await runMcp('tools/call', { name: 'run_report', arguments: { outcome: 'ask', text: '00700.HK 跌破逻辑失效位' } })).toMatchObject({ structuredContent: { reported: 'ask' } });
    expect(server.notices.list(advisorMain.id).map(n => n.body)).toEqual(['00700.HK 跌破逻辑失效位']);
    expect(server.assistantRuns!.offerPending(advisor.id).map(n => n.text)).toEqual(['00700.HK 跌破逻辑失效位']);
    expect(server.assistantRuns!.offerPending(chief.id)).toEqual([]);

    // Deleting the member ends its active delegations, clears pending notes, and stops future plugin-event fanout.
    server.team.delete(advisor.id);
    expect(server.assistantDelegations.get(delegationId).state).toBe('ended');
    expect(server.assistantRuns!.offerPending(advisor.id)).toEqual([]);
    expect(server.assistantDelegations.pluginEvent('personal.finance/alert', { symbol: '00700.HK' }, 'evt-2')).toEqual({ delegations: 0 });
  }, 60_000);

  it('launches cursor background consolidation with dontAsk and drops phantom sessionIds on pre-session launch failure', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'riffet-cursor-runs-'));
    const server = await boot(stateDir);
    await server.plugins.update('riffet.cursor', { enablement: 'on' });
    cleanups.push(async () => {
      await server.app.close();
      await rm(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    vi.mocked(server.nativeBackends.catalog.listBackends).mockResolvedValue([
      { backendId: 'cursor', label: 'Cursor', available: true, models: [], profiles: [], capabilities: { supportsStandingMember: true } },
    ] as never);

    const pm = await server.team.create({
      name: '产品经理',
      scope: { kind: 'personal' },
      target: { backendId: 'cursor' },
    });
    const enqueueConsolidation = (member: typeof pm) => {
      const session = server.store.createSession({ projectId: member.projectId, agentMemberId: member.id, kind: 'native', backendId: 'cursor' });
      server.store.indexMessages([{ sessionId: session.id, messageId: 'user-1', kind: 'user', text: '记住发布节奏', at: '2026-11-27T10:00:00.000Z' }]);
      return server.consolidation.trigger(member.id).latest!;
    };
    const run = enqueueConsolidation(pm);
    await settled(() => {
      const current = server.assistantRuns!.get(run.id);
      if (!current) return false;
      if (current.state === 'failed') return true;
      return Boolean(current.sessionId && server.store.findSession(current.sessionId));
    });
    const launched = server.assistantRuns!.get(run.id)!;
    expect(launched.error).toBeUndefined();
    expect(launched.sessionId).toBeTruthy();
    expect(server.store.findSession(launched.sessionId!)).toMatchObject({ backendId: 'cursor', approval: 'dontAsk', agentMemberId: pm.id });

    // If launch fails before creating a session, no dangling sessionId is stored or returned in summaries.
    vi.mocked(server.nativeBackends.catalog.listBackends).mockResolvedValue([]);
    const unavailableMember = await server.team.create({
      name: '不可用成员',
      scope: { kind: 'personal' },
      target: { backendId: 'cursor' },
    });
    const failed = enqueueConsolidation(unavailableMember);
    await settled(() => server.assistantRuns!.get(failed.id)?.state !== 'queued', 2_000);
    expect(server.assistantRuns!.get(failed.id)).toMatchObject({ state: 'failed' });
    expect(server.assistantRuns!.get(failed.id)?.sessionId).toBeUndefined();
    expect(server.assistantRuns!.recentSummaries(10, unavailableMember.id).find(item => item.id === failed.id)).toMatchObject({
      state: 'failed',
      error: expect.any(String),
    });
    expect(server.assistantRuns!.recentSummaries(10, unavailableMember.id).find(item => item.id === failed.id)?.sessionId).toBeUndefined();

    // Historical records that already carry a nonexistent sessionId also omit it from summaries.
    const orphanId = 'historical-orphan-run';
    server.store.db.prepare('INSERT INTO assistant_runs(id,key,state,session_id,created_at,json) VALUES(?,?,?,?,?,?)').run(
      orphanId, `consolidate:${pm.id}:2026-11-26`, 'failed', 'assistant-run-missing', Date.now() - 1000,
      JSON.stringify({ id: orphanId, memberId: pm.id, job: 'consolidate', key: `consolidate:${pm.id}:2026-11-26`, state: 'failed', brief: {}, sessionId: 'assistant-run-missing', error: 'Choose a permission setting supported by this backend', createdAt: new Date(Date.now() - 1000).toISOString() }),
    );
    expect(server.assistantRuns!.recentSummaries(10, pm.id).find(item => item.id === orphanId)?.sessionId).toBeUndefined();
  }, 60_000);

  it('resolves replyLanguage and uses English brief labels for consolidation and delegations', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'riffet-run-locale-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const store = new Store(join(dir, 'workbench.db'));
    cleanups.push(async () => { store.close(); });

    store.setSetting('member-memory-v2-started-at', '2026-01-01T00:00:00.000Z');
    const project = store.createProject(dir, 'Assistant');
    const zhSession = store.createSession({ projectId: project.id, kind: 'native' });
    const enSession = store.createSession({ projectId: project.id, kind: 'native' });
    const codeOnlySession = store.createSession({ projectId: project.id, kind: 'native' });
    store.indexMessages([
      { sessionId: zhSession.id, messageId: 'm1', kind: 'user', text: '记住每周五检查发布', at: '2026-12-01T10:00:00.000Z' },
      { sessionId: enSession.id, messageId: 'm2', kind: 'user', text: 'Remember to check releases on Friday', at: '2026-12-01T10:00:00.000Z' },
      { sessionId: codeOnlySession.id, messageId: 'm3', kind: 'user', text: '```\nconst x = 1;\n```', at: '2026-12-01T10:00:00.000Z' },
    ]);

    const enqueued: Array<{ memberId: string; brief: Record<string, string | number> }> = [];
    let ownerLocale: string | undefined = 'zh-Hans';
    const consolidation = new Consolidation({
      store,
      timeZone: () => 'UTC',
      locale: () => ownerLocale,
      targets: () => [
        { memberId: 'm-zh', cwd: dir, sessionIds: [zhSession.id], enabled: true },
        { memberId: 'm-en', cwd: dir, sessionIds: [enSession.id], enabled: true },
        { memberId: 'm-code', cwd: dir, sessionIds: [codeOnlySession.id], enabled: true },
      ],
      latest: () => undefined,
      enqueue: (batch, brief) => { enqueued.push({ memberId: batch.memberId, brief }); },
    });
    consolidation.nightly(new Date('2026-12-01T05:00:00.000Z'));
    expect(enqueued.find(e => e.memberId === 'm-zh')?.brief).toMatchObject({ replyLanguage: 'Simplified Chinese', note: 'nightly consolidation' });
    expect(enqueued.find(e => e.memberId === 'm-en')?.brief).toMatchObject({ replyLanguage: 'English', note: 'nightly consolidation' });
    expect(enqueued.find(e => e.memberId === 'm-code')?.brief).toMatchObject({ replyLanguage: 'Simplified Chinese' });
    expect(assistantRunBrief('consolidate', enqueued[0]!.brief)).toContain('in Simplified Chinese');

    const fired: Array<{ reason: string; replyLanguage: string }> = [];
    const delegations = new AssistantDelegations({
      store,
      timeZone: () => 'UTC',
      locale: () => ownerLocale,
      nextCron: () => new Date('2026-12-02T09:00:00.000Z'),
      taskStatuses: { baseline: () => ({ workItemId: 'w1', taskNumber: 1, cursor: 'c0' }), events: () => [], subscribe: () => () => {} },
      pluginEvents: { declared: () => true, backlog: () => 0 },
      fire: event => { fired.push({ reason: event.reason, replyLanguage: event.replyLanguage }); },
      expired: () => undefined,
    });
    delegations.create({ goal: '关注发布进度', attention: '版本发布时提醒', trigger: { kind: 'plugin-event', topic: 'test/event' } }, 'm-zh');
    delegations.create({ goal: 'Watch release status', attention: 'Notify on release', trigger: { kind: 'plugin-event', topic: 'test/event' } }, 'm-en');
    delegations.pluginEvent('test/event', { ok: true }, 'k1');
    expect(fired).toEqual([
      { reason: 'Plugin event test/event.', replyLanguage: 'Simplified Chinese' },
      { reason: 'Plugin event test/event.', replyLanguage: 'English' },
    ]);
  });
});
