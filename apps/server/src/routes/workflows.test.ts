import { readFile } from 'node:fs/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { createAppHarness } from '../../../../tests/helpers/app-harness.js';
import { seedNativeRun } from '../store/testing.js';

const { boot, cleanup } = createAppHarness();
afterEach(cleanup);

it('drafts without dispatch, scopes reviews to a project, and never reopens a duplicate run', async () => {
  const { call, projectDir, stateDir, store, riffetMcp } = await boot();
  const project = store.createProject(projectDir, 'review');
  const other = store.createProject(stateDir, 'other');
  const session = store.createSession({ projectId: project.id, kind: 'native' });
  const { credential } = JSON.parse(await readFile(riffetMcp.server(session.id)!.credentialFile, 'utf8'));
  const plan = { name: 'Draft', steps: [{ id: 'question', title: 'Review', prompt: 'Is this complete?' }] };
  const draft = await riffetMcp.handle('Bearer ' + credential, 'tools/call', { name: 'workflow_draft', arguments: { plan } });
  expect(draft).toMatchObject({ structuredContent: { started: false } });
  const base = '/api/projects/' + project.id + '/workflows';
  const remote = '/api/projects/' + other.id + '/workflows';
  expect((await call('GET', base)).json()).toMatchObject({ drafts: [{ plan }], runs: [] });
  const feed = async (id: string) => (await call('GET', '/api/sessions/' + id + '/workflows')).json();
  expect(await feed(session.id)).toEqual({ draft: { projectId: project.id, sessionId: session.id, plan, input: '', createdAt: expect.any(String) }, runs: [] });
  expect(await feed(store.createSession({ projectId: project.id, kind: 'native' }).id)).toEqual({ runs: [] });
  const { createdAt } = (await feed(session.id)).draft;
  const adopt = { plan, sourceDraft: { sessionId: session.id, createdAt } };
  expect((await call('POST', remote, adopt)).statusCode).toBe(409);
  expect((await call('POST', base, { plan, sourceDraft: { ...adopt.sourceDraft, createdAt: '2000-01-01T00:00:00.000Z' } })).statusCode).toBe(409);
  const saved = (await call('POST', base, adopt)).json();
  expect((await call('POST', base, adopt)).statusCode).toBe(409);
  expect(await feed(session.id)).toEqual({ runs: [] });
  expect((await call('GET', base)).json()).toMatchObject({ drafts: [], definitions: [saved], runs: [] });
  await riffetMcp.handle('Bearer ' + credential, 'tools/call', { name: 'workflow_draft', arguments: { plan } });
  const edit = { plan, id: saved.id, sourceDraft: { sessionId: session.id, createdAt: (await feed(session.id)).draft.createdAt } };
  expect((await call('POST', base, { ...edit, version: saved.version + 1 })).statusCode).toBe(409);
  expect((await feed(session.id)).draft).toMatchObject(edit.sourceDraft);
  expect((await call('POST', base, { ...edit, version: saved.version })).json()).toMatchObject({ id: saved.id, version: saved.version + 1 });
  expect(await feed(session.id)).toEqual({ runs: [] });
  const input = { definitionId: saved.id, version: saved.version, input: '', requestId: 'demo' };
  expect((await call('POST', remote + '/runs', input)).statusCode).toBe(404);
  expect((await call('POST', base + '/runs', { ...input, sessionId: store.createSession({ projectId: other.id, kind: 'native' }).id })).statusCode).toBe(409);
  const { id } = (await call('POST', base + '/runs', input)).json();
  const detail = base + '/runs/' + id;
  const { run } = (await call('GET', detail)).json();
  expect(run).toMatchObject({ status: 'waiting', attempts: [{ status: 'waiting' }] });
  expect((await call('GET', remote + '/runs/' + id)).statusCode).toBe(404);
  const decision = { kind: 'decide', stepId: 'question', attemptId: run.attempts[0].id, verdict: 'pass' };
  expect((await call('POST', detail + '/actions', decision)).json().status).toBe('completed');
  expect((await call('POST', base + '/runs', input)).json()).toMatchObject({ id, status: 'completed' });
  expect((await call('POST', detail + '/actions', decision)).statusCode).toBe(409);
});

it('dispatches to an isolated native session with consultation permissions and preserves its run identity', async () => {
  const { call, dispatch, projectDir, store, nativeBackends, riffetMcp } = await boot();
  await dispatch.close();
  const catalog = nativeBackends.catalog;
  const backends = await catalog.listBackends();
  vi.spyOn(catalog, 'listBackends').mockResolvedValue(backends.map(item => ({ ...item, available: true })));
  const project = store.createProject(projectDir, 'review');
  const base = '/api/projects/' + project.id + '/workflows/runs';
  const step = { id: 'review', title: 'Review', prompt: 'Read the code', agent: 'codex', group: 'peers' };
  const next = { id: 'summary', title: 'Summary', prompt: 'Check the evidence', agent: 'codex', dependsOn: ['review'] };
  const input = { plan: { name: 'Review', steps: [step, next] }, input: 'test', requestId: 'first' };
  const { id } = (await call('POST', base, input)).json();
  const read = async () => (await call('GET', base + '/' + id)).json().run;
  await vi.waitFor(async () => expect((await read()).attempts[0]).toMatchObject({ status: 'running', runId: expect.any(String) }));
  const a = (await read()).attempts[0];
  const session = store.getSession(a.sessionId);
  expect(session.origin).toMatchObject({ kind: 'call', groupId: id });
  expect(session.approval).toBe('read-only');
  expect(riffetMcp.tools(session).map(tool => tool.name)).toContain('workflow_message');
  expect(riffetMcp.tools(session).map(tool => tool.name)).not.toContain('agent_call');
  expect(store.findRunByCommand(a.sessionId, a.commandId)?.id).toBe(a.runId);
  const createdAt = new Date().toISOString();
  store.journal.append(a.sessionId, [
    { kind: 'user_message_chunk', nativeId: 'task', turnId: 't', at: createdAt, payload: {
      type: 'user_message_chunk', nativeId: 'task', nativeTurnId: 't', runId: a.runId, createdAt,
      data: { content: { type: 'text', text: 'Read the code' } },
    } },
    { kind: 'agent_message_chunk', nativeId: 'report', turnId: 't', at: createdAt, payload: {
      type: 'agent_message_chunk', nativeId: 'report', nativeTurnId: 't', runId: a.runId, createdAt,
      data: { content: { type: 'text', text: 'Review evidence' } },
    } },
  ]);
  seedNativeRun(store, a.runId, ['queued'], { delivery: 'observed', nativeMessageId: 'task', nativeTurnId: 't' }, { state: 'completed' });
  await vi.waitFor(async () => expect((await read()).attempts).toMatchObject([
    { status: 'completed', output: 'Review evidence' }, { status: 'running', runId: expect.any(String) },
  ]));
  const downstream = (await read()).attempts[1];
  expect(store.getRun(downstream.runId).prompt).toContain('Review evidence');
  seedNativeRun(store, downstream.runId, ['queued'], { delivery: 'failed' }, { state: 'failed' });
  await vi.waitFor(async () => expect((await read()).status).toBe('failed'));
});

it('keeps collaboration templates reusable while binding tasks and participants to the current project', async () => {
  const { store, projectDir, stateDir, call } = await boot();
  const origin = store.createProject(projectDir, 'Author');
  const target = store.createProject(stateDir, 'Reader');
  const base = (id: string) => '/api/projects/' + id + '/workflows';
  const template = { name: 'Team review', scope: 'global', steps: [
    { id: 'review', title: 'Review', agent: '@mention/1', prompt: 'Review the selected work' },
  ] };
  const saved = await call('POST', base(origin.id), { plan: template });
  expect(saved.statusCode, saved.body).toBe(200);
  await call('POST', base(origin.id), { plan: { ...template, name: 'Private', scope: 'project' } });
  expect((await call('GET', base(target.id))).json().definitions).toMatchObject([{ plan: template }]);
  expect((await call('GET', base(target.id) + '?plans=1')).json()).toMatchObject({ definitions: [{ plan: template }] });
  expect((await call('GET', '/api/workflows')).json().definitions).toHaveLength(2);
  expect((await call('POST', base(origin.id), { plan: { ...template, allowedPlugins: ['plugin'] } })).statusCode).toBe(400);
  expect((await call('POST', base(target.id) + '/validate', template)).json()).toEqual(template);
  expect((await call('POST', base(target.id) + '/runs', { requestId: 'unbound', plan: template, input: '' })).statusCode).toBe(400);
  const body = { kind: 'native', projectId: target.id, clientSessionId: 'test-source-session', title: 'Review', backendId: 'codex' };
  const created = await call('POST', '/api/sessions', body);
  expect(created.json().id, created.body).toBe(body.clientSessionId);
  expect((await call('POST', '/api/sessions', body)).json().id).toBe(body.clientSessionId);
  expect((await call('POST', '/api/sessions', { ...body, projectId: origin.id })).statusCode).toBe(409);
  const input = { requestId: 'bound', sessionId: body.clientSessionId, input: 'Original request',
    plan: { name: 'Check', steps: [{ id: 'stop', title: 'Owner', prompt: 'Decision' }] } };
  const started = await call('POST', base(target.id) + '/runs', input);
  expect(started.statusCode, started.body).toBe(200);
  const history = await call('GET', '/api/sessions/' + body.clientSessionId + '/workflows');
  expect(history.json().runs).toMatchObject([{ id: started.json().id, status: 'waiting', input: input.input }]);
  expect(store.listRuns(body.clientSessionId)).toHaveLength(0);
});

it('keeps editing conversations with their flow across saves without merging projects or matching titles', async () => {
  const { call, dispatch, projectDir, stateDir, store, riffetMcp } = await boot();
  await dispatch.close();
  const project = store.createProject(projectDir, 'First');
  const other = store.createProject(stateDir, 'Second');
  const editor = async (projectId: string, id: string, workflowEditorId: string) => {
    const reply = await call('POST', '/api/sessions', {
      projectId, kind: 'native', backendId: 'codex', approval: 'read-only', title: 'Review',
      clientSessionId: id, workflowEditorId, initialMessage: { text: 'Review', commandId: id },
    });
    expect(reply.statusCode, reply.body).toBe(202);
    const session = store.getSession(id);
    expect(session.origin).toMatchObject({ kind: 'flow-edit', workflowEditorId });
    expect(riffetMcp.tools(session).some(tool => tool.name === 'workflow_draft')).toBe(true);
    expect(session.workItemId).toBeUndefined();
  };
  await editor(project.id, 'first', 'preset:review');
  await editor(project.id, 'second', 'preset:review');
  await editor(project.id, 'another', 'draft:another');
  await editor(other.id, 'other', 'preset:review');
  const plan = { name: 'Review', steps: [{ id: 'review', title: 'Review', prompt: 'Proceed?' }] };
  const path = '/api/projects/' + project.id + '/workflows';
  expect((await call('POST', path, { plan, editorSessionId: 'other' })).statusCode).toBe(409);
  const saved = await call('POST', path, { plan, editorSessionId: 'second' });
  expect(saved.statusCode, saved.body).toBe(200);
  expect((await call('POST', path, { plan, editorSessionId: 'first' })).statusCode).toBe(409);
  expect((await call('GET', path)).json().definitions).toHaveLength(1);
  for (const id of ['first', 'second']) expect(store.getSession(id).origin?.workflowEditorId).toBe('saved:' + saved.json().id);
  expect(store.getSession('another').origin?.workflowEditorId).toBe('draft:another');
  expect(store.getSession('other').origin?.workflowEditorId).toBe('preset:review');
});

it('validates and captures WorkflowStart.references snapshots so entry steps render cleanly', async () => {
  const { app, cookie, csrf, call, dispatch, projectDir, store, nativeBackends, contextReferences } = await boot();
  await dispatch.close();
  const catalog = nativeBackends.catalog;
  const backends = await catalog.listBackends();
  vi.spyOn(catalog, 'listBackends').mockResolvedValue(backends.map(item => ({ ...item, available: true })));
  const project = store.createProject(projectDir, 'refs-project');
  const source = store.createSession({ projectId: project.id, kind: 'native', backendId: 'codex', title: 'Prior context' });
  const createdAt = new Date().toISOString();
  store.journal.append(source.id, [
    { kind: 'user_message_chunk', nativeId: 'u1', turnId: 't1', at: createdAt, payload: {
      type: 'user_message_chunk', nativeId: 'u1', nativeTurnId: 't1', createdAt,
      data: { content: { type: 'text', text: 'Use SQLite WAL mode' } },
    } },
  ]);
  const base = '/api/projects/' + project.id + '/workflows/runs';
  const post = (body: unknown, features?: string) => app.inject({
    method: 'POST', url: base,
    headers: { host: '127.0.0.1:4317', cookie, 'x-csrf-token': csrf, ...(features !== undefined ? { 'x-riffet-features': features } : {}) },
    payload: body as object,
  });
  const payload = {
    requestId: 'with-refs',
    input: 'Follow up',
    plan: { name: 'Ref flow', steps: [{ id: 'entry', title: 'Entry', prompt: 'Check context', agent: 'codex' }] },
    references: [{ kind: 'session', sessionId: source.id }],
  };
  // Missing client feature header must be rejected.
  const denied = await post(payload, '');
  expect(denied.statusCode).toBe(409);
  // Missing/unknown source session must be rejected.
  const missing = await post({ ...payload, requestId: 'missing-ref', references: [{ kind: 'session', sessionId: 'no-such-session' }] }, 'session-references-v1');
  expect(missing.statusCode).toBeGreaterThanOrEqual(400);
  // Valid reference captures snapshot for the entry step and renders without SESSION_REFERENCE_UNAVAILABLE.
  const started = await post(payload, 'session-references-v1');
  expect(started.statusCode, started.body).toBe(200);
  const { id } = started.json();
  const read = async () => (await call('GET', base + '/' + id)).json().run;
  await vi.waitFor(async () => expect((await read()).attempts[0]).toMatchObject({ status: 'running', runId: expect.any(String) }));
  const entryRun = store.getRun((await read()).attempts[0].runId);
  expect(entryRun.native?.contextSnapshots).toHaveLength(1);
  const rendered = await contextReferences.render(entryRun);
  expect(rendered.text).toContain('riffet_session_references');
  expect(rendered.text).toContain('Use SQLite WAL mode');
});
