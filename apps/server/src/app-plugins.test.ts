import { afterEach, describe, it, expect, vi } from 'vitest';
import { mkdir, open, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { statSync } from 'node:fs';
import { createServer } from 'node:http';
import { listAuxiliaryModels } from './auxiliary/models.js';
import type { Plugin, PluginAgentHost, PluginAgentRunProgress } from '@riffet/plugin-api';
import type { NativeStatus, NativeWorkbenchEvent } from '../../../packages/contracts/src/index.js';
import { JournalLaneWriter } from './journal/ingest.js';
import * as networkDial from './backends/shared/network-dial.js';
import { seedNativeRun } from './store/testing.js';
import { createAppHarness } from '../../../tests/helpers/app-harness.js';

const { boot, cleanups, cleanup } = createAppHarness();
afterEach(cleanup);

it('shares one account reading across the picker and bound plugin without exposing private details', async () => {
  const { call, nativeBackends, store, projectDir } = await boot();
  const project = store.createProject(projectDir, 'Account usage');
  const read = vi.spyOn(nativeBackends.registry.require('codex'), 'usage').mockResolvedValue({
    account: { windows: [{ usedPercent: 25 }], credits: { balance: 3.5 } }, models: {}, fetchedAt: new Date().toISOString(),
    accountDetails: { kind: 'codex.v1', groups: [], resetCredits: { availableCount: 3, credits: [{ title: 'Private detail', status: 'available' }] } },
  });
  const plugin = '/api/integrations/riffet.codex-account';
  const usage = () => call('GET', `/api/backends/codex/usage?projectId=${project.id}&profileId=local&wait=1`);
  const [menu, details] = await Promise.all([usage(), call('GET', plugin + '/page?path=local')]);
  expect(menu.json().summary).toMatchObject({
    items: [{ kind: 'credits' }], details: { pluginId: 'riffet.codex-account', path: 'local' },
  });
  expect(menu.body).not.toContain('Private detail');
  expect(details.statusCode).toBe(200);
  expect(details.body).not.toContain('Private detail');
  expect(read).toHaveBeenCalledTimes(1);
  const refresh = await call('POST', plugin + '/page', { path: 'local', run: { action: 'refresh', item: 'local' } });
  expect(refresh.json().usageInvalidation).toEqual({ backendId: 'codex', profileId: 'local' });
  expect((await usage()).json().summary).toBeDefined();
  expect(read).toHaveBeenCalledTimes(2);
  expect((await call('PATCH', plugin, { enablement: 'off' })).statusCode).toBe(200);
  const base = (await usage()).json();
  expect(base.account.credits.balance).toBe(3.5);
  expect(base.summary).toBeUndefined();
  expect(base.accountDetails).toBeUndefined();

  // Even if the same profile id is reused, a late response from its previous login is discarded.
  const late = nativeBackends.catalog.accountUsage('codex', 'local', true);
  nativeBackends.refreshProfile('codex', 'local');
  await expect(late).rejects.toMatchObject({ code: 'NATIVE_PROFILE_CHANGED' });
});

it('requires the bound account button, claims its reference once and rereads after a reset', async () => {
  const { call, nativeBackends, pluginRegistry } = await boot();
  const driver = nativeBackends.registry.require('codex');
  // Both methods are stubbed: this test must never start a CLI or access a real credit.
  const perform = vi.spyOn(driver, 'runAccountAction').mockResolvedValue('applied');
  const read = vi.spyOn(driver, 'usage').mockImplementation(async () => ({
    models: {}, fetchedAt: new Date().toISOString(),
    accountDetails: { kind: 'codex.v1', groups: [], resetCredits: { availableCount: perform.mock.calls.length ? 0 : 1 } },
    ...(perform.mock.calls.length ? {} : { accountAction: { ref: 'one-use-test-ref', fingerprint: 'private-card-binding' } }),
  }));
  const url = '/api/integrations/riffet.codex-account/page';
  const response = await call('GET', url + '?path=local');
  const button = response.json().page.sections.find((item: { id: string }) => item.id === 'reset-cards').items[0].buttons[0];
  expect(button).toMatchObject({ confirm: expect.any(String), confirmDetail: expect.any(String), item: 'one-use-test-ref' });
  expect(response.body).not.toContain('private-card-binding');
  // A read/chat-only caller cannot get a reference or submit one obtained elsewhere.
  const restricted = await pluginRegistry.page('riffet.codex-account', 'en');
  expect(JSON.stringify(restricted)).not.toContain(button.item);
  await expect(pluginRegistry.changePage('riffet.codex-account', { run: { action: button.action, item: button.item } }))
    .rejects.toMatchObject({ statusCode: 403 });
  const submit = (item?: string) => call('POST', url, { path: 'local', run: { action: button.action, item } });
  expect((await submit()).statusCode).toBe(403);
  await submit('other-ref');
  expect(perform).not.toHaveBeenCalled();
  const result = await submit(button.item);
  expect(result.json().usageInvalidation).toEqual({ backendId: 'codex', profileId: 'local' });
  expect(read).toHaveBeenCalledTimes(2);
  await submit(button.item);
  expect(perform).toHaveBeenCalledTimes(1);
});

it('holds a reset across profiles sharing one card and rejects refresh until the write settles', async () => {
  const { nativeBackends } = await boot();
  const driver = nativeBackends.registry.require('codex');
  const catalog = nativeBackends.catalog;
  const profile = catalog.profiles(driver)[0]!;
  vi.spyOn(driver, 'profiles').mockReturnValue([profile, { ...profile, id: 'second', isDefault: false }]);
  vi.spyOn(driver, 'usage').mockImplementation(async (_host, _project, target) => ({
    models: {}, fetchedAt: new Date().toISOString(), accountDetails: { kind: 'codex.v1', groups: [] },
    accountAction: { ref: target.id, fingerprint: 'shared-test-card' },
  }));
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const perform = vi.spyOn(driver, 'runAccountAction').mockImplementation(async (_profile, _action, current) => {
    await gate;
    return current() ? 'applied' : 'changed';
  });
  const admin = new AbortController();
  const run = (id: string) => catalog.runAccountAction('codex', id, id, admin.signal);
  await Promise.all([profile.id, 'second'].map(id => catalog.accountUsage('codex', id)));
  const pending = run(profile.id);
  try {
    await expect(run('second')).resolves.toBe('changed');
    await expect(catalog.accountUsage('codex', profile.id, true)).rejects.toMatchObject({ code: 'ACCOUNT_ACTION_PENDING' });
    admin.abort();
  } finally { release(); }
  await expect(pending).resolves.toBe('changed');
  expect(perform).toHaveBeenCalledTimes(1);
});

describe('the official Droid plugin', () => {
  it('preserves stored sessions and profiles while the backend is off by default', async () => {
    const { call, nativeBackends, projectDir, stateDir, store } = await boot();
    await writeFile(join(stateDir, 'native-backend-profiles.json'), JSON.stringify({
      droid: [{ id: 'local', backendId: 'droid', name: 'Droid', executable: '/nonexistent/fixture-droid' }],
    }), { mode: 0o600 });
    const project = store.createProject(projectDir, 'Droid project');
    const session = store.createSession({
      projectId: project.id, kind: 'native', backendId: 'droid', backendProfileId: 'local', nativeSessionId: 'legacy-droid',
    });
    JournalLaneWriter.open(store.journal, session.id).commit({
      events: [{ sequence: 0, sessionId: session.id, type: 'agent_message_chunk', nativeId: 'old-answer',
        createdAt: session.createdAt, data: { content: { type: 'text', text: 'Saved Droid answer' } } }],
      cursor: null,
    });

    expect((await call('GET', '/api/backends')).json()).not.toContainEqual(expect.objectContaining({ backendId: 'droid' }));
    expect((await call('GET', '/api/integrations')).json().integrations).toContainEqual(expect.objectContaining({ id: 'riffet.droid', enabled: false }));
    expect((await call('GET', '/api/sessions')).json()).toContainEqual(expect.objectContaining({ id: session.id, backendId: 'droid', nativeSessionId: 'legacy-droid' }));
    const page = await call('GET', `/api/v3/sessions/${session.id}/timeline?lane=main&before=999999999`);
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('Saved Droid answer');

    const refused = await call('POST', `/api/sessions/${session.id}/native/send`, { commandId: 'off', text: 'hello' });
    expect(refused.statusCode).toBe(503);
    expect(refused.json().error).toMatchObject({ code: 'NATIVE_BACKEND_UNAVAILABLE', details: { backendId: 'droid' } });
    expect(store.findRunByCommand(session.id, 'off')).toBeUndefined();

    expect((await call('PATCH', '/api/integrations/riffet.droid', { enablement: 'on' })).statusCode).toBe(200);
    expect(nativeBackends.catalog.validateProfile('droid')).toMatchObject({ id: 'local', config: { executable: '/nonexistent/fixture-droid' } });
    expect((await call('PATCH', '/api/integrations/riffet.droid', { enablement: 'off' })).statusCode).toBe(200);
    expect((await call('POST', `/api/sessions/${session.id}/start`)).statusCode).toBe(503);
  });
});

describe('plugin agent run progress', () => {
  async function setup(previousTurnNamed = true) {
    let agents!: PluginAgentHost;
    const plugin: Plugin = {
      manifest: { id: 'test.progress', vendor: 'test', name: 'Progress Test', apiVersion: 1, defaultEnabled: true },
      activate(host) { agents = host.agents!; return {}; },
    };
    const { store, timeline, ingest, dispatch, nativeBackends, projectDir } = await boot(undefined, undefined, [plugin]);
    const project = store.createProject(projectDir, 'Progress');
    const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'codex', nativeSessionId: 'native' });
    vi.spyOn(dispatch, 'kick').mockImplementation(() => undefined);
    vi.spyOn(nativeBackends, 'assertAvailable').mockImplementation(() => undefined);
    let status: NativeStatus = { phase: 'attention',
      ...(previousTurnNamed ? { activeTurn: { ownerRunId: 'previous-run', nativeSessionId: 'native', turnId: 'previous-turn' } } : {}),
    };
    let emitStatus: ((status: NativeStatus) => void) | undefined;
    const closeControl = vi.fn(() => { emitStatus = undefined; });
    vi.spyOn(nativeBackends, 'watchControl').mockImplementation((_sessionId, listener) => {
      emitStatus = next => { status = next; listener({ type: 'status', status: next }); };
      return { status: () => status, context: () => undefined, close: closeControl };
    });
    const offTimeline = vi.fn();
    const subscribe = timeline.subscribe.bind(timeline);
    vi.spyOn(timeline, 'subscribe').mockImplementation((...args) => {
      const off = subscribe(...args);
      return () => { off(); offTimeline(); };
    });
    const offRun = vi.fn();
    const onRunChanged = store.onRunChanged.bind(store);
    vi.spyOn(store, 'onRunChanged').mockImplementation(listener => {
      const off = onRunChanged(listener);
      return () => { off(); offRun(); };
    });
    return { agents, session, store, timeline, writer: ingest.writer(session.id), updateStatus: (next: NativeStatus) => emitStatus?.(next), offTimeline, offRun, closeControl };
  }

  it.each(['completed', 'interrupted'] as const)('reports incremental progress and synchronizes the %s answer before resolving', async (outcome) => {
    const { agents, session, store, timeline, writer, updateStatus, offTimeline, offRun, closeControl } = await setup(outcome === 'completed');
    const progress: PluginAgentRunProgress[] = [];
    const result = agents.run({
      target: { sessionId: session.id }, prompt: 'work', commandId: 'progress',
      onProgress(change) {
        progress.push(change);
        if (change.status === 'queued') throw new Error('plugin observer failed');
        if (change.status === 'waiting') return Promise.reject(new Error('async observer failed'));
      },
    });
    expect(progress).toMatchObject([{ status: 'queued', answer: '' }]);
    const run = store.findRunByCommand(session.id, 'progress')!;
    seedNativeRun(store, run.id, ['queued'], { delivery: 'observed', nativeTurnId: 'turn', nativeMessageId: 'user' }, { state: 'running' });
    const event = (nativeId: string, type: string, data: Record<string, unknown>): NativeWorkbenchEvent =>
      ({ nativeId, type, data, nativeTurnId: 'turn', runId: run.id, sessionId: session.id, sequence: 0, createdAt: new Date().toISOString() });
    const chunk = (text: string) => ({ content: { type: 'text', text } });
    writer.turnStarted('turn', new Date().toISOString(), run.id);
    writer.commit({ cursor: 'one', events: [
      event('user', 'user_message_chunk', chunk('work')),
      event('thought', 'agent_thought_chunk', chunk('thinking')),
      event('tool', 'tool_call', { toolCallId: 'read', title: 'Read file', status: 'in_progress' }),
      event('answer', 'agent_message_chunk', chunk('Partial')),
    ] });
    await timeline.ready(session.id, 'main');
    expect(progress.at(-1)).toMatchObject({ sessionId: session.id, runId: run.id, status: 'running', activeTool: 'Read file', stepCount: 2, answer: 'Partial' });
    const count = progress.length;
    writer.commit({ cursor: 'two', events: [event('thought', 'agent_thought_chunk', chunk('more thinking'))] });
    await timeline.ready(session.id, 'main');
    expect(progress).toHaveLength(count);
    updateStatus({ phase: 'attention', activeTurn: { ownerRunId: run.id, nativeSessionId: 'native', turnId: 'turn' } });
    await Promise.resolve();
    expect(progress.at(-1)).toMatchObject({ status: 'waiting', answer: 'Partial' });
    writer.commit({ cursor: 'three', events: [
      event('answer', 'agent_message_chunk', chunk('Partial answer')),
      event('later', 'agent_message_chunk', { ...chunk('Narration'), phase: 'commentary' }),
    ] });
    writer.turnEnded('turn', outcome, new Date().toISOString());
    seedNativeRun(store, run.id, ['observed'], {}, { state: outcome });
    await expect(result).resolves.toMatchObject({ status: outcome, answer: 'Partial answer' });
    expect(progress.at(-1)).toEqual({ sessionId: session.id, runId: run.id, status: outcome, answer: 'Partial answer', stepCount: 2 });
    expect(offTimeline).toHaveBeenCalledTimes(1);
    expect(offRun).toHaveBeenCalledTimes(1);
    expect(closeControl).toHaveBeenCalledTimes(1);
  });

  it('stops only the opted-in new command when a plugin cancels its wait', async () => {
    const { agents, session, store } = await setup();
    const abort = new AbortController();
    const commandId = 'cancel-one-command';
    const request = { prompt: 'work', commandId, stopOnAbort: true, signal: abort.signal };
    await expect(agents.run({ ...request, target: { sessionId: session.id } })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(store.findRunByCommand(session.id, commandId)).toBeUndefined();
    let submitted: string | undefined;
    const result = agents.run({
      ...request, listed: false, target: { backendId: 'codex', projectId: session.projectId },
      onProgress: progress => { submitted = progress.runId; abort.abort(); },
    });
    await expect(result).rejects.toMatchObject({ code: 'PLUGIN_AGENT_ABORTED' });
    const cancelled = store.getRun(submitted!);
    expect(cancelled.state).toBe('cancelled');
    expect(store.getSession(cancelled.sessionId)).toMatchObject({ listed: false, origin: { kind: 'plugin', pluginId: 'test.progress' } });
  });

  it.each(['abort', 'timeout'] as const)('releases all observers on %s while leaving the run queued', async (exit) => {
    const { agents, session, store, timeline, offTimeline, offRun, closeControl } = await setup();
    const abort = new AbortController();
    const onProgress = vi.fn();
    if (exit === 'timeout') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const result = agents.run({ target: { sessionId: session.id }, prompt: 'work', commandId: 'stop-waiting', onProgress, signal: abort.signal, timeoutMs: 5_000 });
      const check = expect(result).rejects.toMatchObject({ code: exit === 'abort' ? 'PLUGIN_AGENT_ABORTED' : 'PLUGIN_AGENT_TIMEOUT' });
      if (exit === 'abort') abort.abort();
      else vi.advanceTimersByTime(5_000);
      await check;
      const run = store.findRunByCommand(session.id, 'stop-waiting')!;
      expect(run.state).toBe('queued');
      expect(offTimeline).toHaveBeenCalledTimes(1);
      expect(offRun).toHaveBeenCalledTimes(1);
      expect(closeControl).toHaveBeenCalledTimes(1);
      seedNativeRun(store, run.id, ['queued'], { delivery: 'observed' }, { state: 'running' });
      await timeline.ready(session.id, 'main');
      expect(onProgress).toHaveBeenCalledTimes(1);
    } finally {
      if (exit === 'timeout') vi.useRealTimers();
    }
  });
});

describe('Riffet MCP tools', () => {
  const credentialOf = async (file: string) => (JSON.parse(await readFile(file, 'utf8')) as { credential: string }).credential;

  // Every conversation gets Riffet's own tools; a credential must open nothing but its own conversation.
  it('lists a warm CLI the tools of the conversation the composer then opens, so the conversation can take it', async () => {
    const { app, cookie, csrf, projectDir, store, dispatch, riffetMcp, settings } = await boot({}, undefined, undefined, true);
    await dispatch.close();
    const project = store.createProject(projectDir, 'warm tools');
    const create = (id: string) => app.inject({ method: 'POST', url: '/api/sessions', headers: { host: '127.0.0.1:4317', cookie, 'x-csrf-token': csrf },
      payload: { kind: 'native', projectId: project.id, clientSessionId: id, initialMessage: { commandId: `${id}-first`, text: 'hello' } } });
    const warm = () => { const provisional = riffetMcp.provisional(project.id)!; provisional.revoke(); return provisional.signature; };
    expect((await create('plain')).statusCode).toBe(202);
    expect(riffetMcp.signature('plain')).toBe(warm());
    // With every composer conversation opening a task, the task tools are on both sides.
    settings.setSettings({ workItems: { composerSessions: true } });
    expect((await create('tasked')).statusCode).toBe(202);
    expect(store.getSession('tasked').workItemId).toBeDefined();
    expect(riffetMcp.signature('tasked')).toBe(warm());
    expect(warm()).not.toBe(riffetMcp.signature('plain'));
  });

  it('gives every conversation the base tools and scopes each credential to its own conversation', async () => {
    const { app, cookie, csrf, projectDir, store, dispatch, nativeBackends, riffetMcp, call } = await boot({ defaultBackendId: 'cursor' }, undefined, undefined, true);
    await dispatch.close();
    const project = store.createProject(projectDir, 'tools');
    const create = (id: string, toolGroups?: string[]) => app.inject({ method: 'POST', url: '/api/sessions', headers: { host: '127.0.0.1:4317', cookie, 'x-csrf-token': csrf },
      payload: { kind: 'native', projectId: project.id, clientSessionId: id, initialMessage: { commandId: `${id}-first`, text: 'hello' }, ...(toolGroups ? { toolGroups } : {}) } });
    expect((await create('plain')).statusCode).toBe(202);
    expect((await create('other')).statusCode).toBe(202);
    // The retired `riffet.core` and a device revoked since the pick was remembered are dropped, not refused.
    expect((await create('legacy', ['riffet.core', 'device:missing'])).statusCode).toBe(202);
    expect(store.getSession('legacy').toolGroups).toBeUndefined();
    expect((await app.inject({ method: 'POST', url: '/api/sessions', headers: { host: '127.0.0.1:4317', cookie, 'x-csrf-token': csrf },
      payload: { kind: 'native', projectId: project.id, clientSessionId: 'off', initialMessage: { commandId: 'off-first', text: 'hello' }, extensionsOff: ['skill:review'] } })).statusCode).toBe(202);
    // This backend cannot switch anything off, so nothing is stored for it.
    expect(store.getSession('off').extensionsOff).toBeUndefined();
    expect((await call('PATCH', '/api/sessions/plain', { toolGroups: ['device:missing'] })).json().error.code).toBe('UNKNOWN_DEVICE');
    // Switched-off extensions are a snapshot like the tool groups; Riffet's own server cannot be switched off,
    // and a backend keeps only the kinds it can apply (Claude both, Codex only MCP).
    const claude = store.createSession({ projectId: project.id, kind: 'native', backendId: 'claude', terminalId: 'live-terminal' }).id;
    store.saveTerminal({ id: 'live-terminal', projectId: project.id, sessionId: claude, title: 'claude', kind: 'native', host: 'mux', state: 'running', persistent: true, epoch: 1, cols: 80, rows: 24, createdAt: new Date().toISOString() });
    const claudeRevisionBefore = store.getSession(claude).configRevision ?? 0;
    expect((await call('PATCH', `/api/sessions/${claude}`, { extensionsOff: ['mcp:docs', 'skill:review', 'mcp:riffet', 'mcp:docs'] })).statusCode).toBe(200);
    expect(store.getSession(claude).extensionsOff).toEqual(['mcp:docs', 'skill:review']);
    // A live CLI is relaunched for the change once it is idle, and bumps configRevision so drivers detect it.
    expect(store.getSession(claude).configPending).toBe(true);
    expect(store.getSession(claude).configRevision).toBe(claudeRevisionBefore + 1);
    expect((await call('PATCH', `/api/sessions/${claude}`, { extensionsOff: ['docs'] })).json().error.code).toBe('INVALID_EXTENSIONS_OFF');
    expect((await call('PATCH', `/api/sessions/${claude}`, { extensionsOff: [] })).statusCode).toBe(200);
    expect(store.getSession(claude).extensionsOff).toBeUndefined();
    expect((await call('PATCH', '/api/sessions/plain', { extensionsOff: ['mcp:docs'] })).statusCode).toBe(200);
    expect(store.getSession('plain').extensionsOff).toBeUndefined();
    // A headless app-server session (e.g. TRAE with no terminalId) stops once idle when its toolGroups change.
    const traex = store.createSession({
      projectId: project.id, kind: 'native', backendId: 'traex', nativeSessionId: 'traex-thread-1',
      nativeRuntime: { address: 'unix:///tmp/nonexistent-traex.sock', fingerprint: 'fp-traex' },
    }).id;
    const disposeSpy = vi.spyOn(nativeBackends, 'dispose').mockResolvedValue(undefined);
    expect((await call('PATCH', `/api/sessions/${traex}`, { toolGroups: ['riffet.agents'] })).statusCode).toBe(200);
    await vi.waitFor(() => expect(disposeSpy).toHaveBeenCalledWith(traex));
    disposeSpy.mockRestore();
    const spec = riffetMcp.server('plain')!;
    const file = spec.args[spec.args.indexOf('--credential') + 1]!;
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const token = await credentialOf(file);
    const rpc = (bearer: string, method: string, params?: unknown) => app.inject({ method: 'POST', url: '/api/riffet-mcp', headers: { host: '127.0.0.1:4317', authorization: `Bearer ${bearer}` }, payload: { method, params } });
    // A conversation opened from the composer belongs to no task, so it has no task tools. The Agent-call and
    // session-message tools are listed for every conversation but a called one; whether one is allowed is checked when it is made.
    expect(((await rpc(token, 'tools/list')).json() as { result: { tools: Array<{ name: string }> } }).result.tools.map(tool => tool.name)).toEqual(['read_context', 'schedule_wakeup', 'cancel_wakeup', 'list_wakeups', 'schedule_task', 'notify_user', 'ask_user', 'list_devices', 'agent_member', 'workflow_draft', 'agent_list', 'agent_call', 'agent_wait', 'agent_stop', 'agent_read', 'room_read', 'session_list', 'session_send', 'terminal_list', 'terminal_read', 'terminal_wait', 'terminal_run', 'terminal_act']);
    // No device was given, so none is listed.
    expect(((await rpc(token, 'tools/call', { name: 'list_devices', arguments: {} })).json() as { result: { structuredContent: { devices: unknown[] } } }).result.structuredContent.devices).toEqual([]);
    // The credential is not a device token, and a forged one is refused.
    expect((await app.inject({ method: 'GET', url: '/api/sessions', headers: { host: '127.0.0.1:4317', authorization: `Bearer ${token}` } })).statusCode).toBe(401);
    // The last character of a random credential is `A` one time in sixteen: always forge a different one.
    expect((await rpc(`${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`, 'tools/list')).statusCode).toBe(401);

    // Another conversation's credential cannot touch this one's wake-up.
    const scheduled = (await rpc(token, 'tools/call', { name: 'schedule_wakeup', arguments: { inMinutes: 5, note: 'check the build' } })).json() as { result: { structuredContent: { scheduled: { id: string } } } };
    const wakeupId = scheduled.result.structuredContent.scheduled.id;
    const other = await credentialOf(riffetMcp.server('other')!.args.at(-1)!);
    const foreign = (await rpc(other, 'tools/call', { name: 'cancel_wakeup', arguments: { id: wakeupId } })).json() as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(foreign.result.isError).toBe(true);
    expect(foreign.result.content[0]!.text).toContain('WAKEUP_NOT_FOUND');
    expect(((await rpc(other, 'tools/call', { name: 'list_wakeups', arguments: {} })).json() as { result: { structuredContent: { wakeups: unknown[] } } }).result.structuredContent.wakeups).toEqual([]);

    // Sub-call conversations cannot push standalone questions to the owner's inbox.
    const subCall = store.createSession({ projectId: project.id, kind: 'native', title: 'sub-call', origin: { kind: 'call', sessionId: 'plain' }, toolGroups: ['riffet.core'] });
    const subToken = await credentialOf(riffetMcp.server(subCall.id)!.args.at(-1)!);
    expect(((await rpc(subToken, 'tools/list')).json() as { result: { tools: Array<{ name: string }> } }).result.tools.map(tool => tool.name)).not.toContain('ask_user');
    const refusedAsk = (await rpc(subToken, 'tools/call', { name: 'ask_user', arguments: { question: 'Need network?' } })).json() as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(refusedAsk.result.isError).toBe(true);
    expect(refusedAsk.result.content[0]!.text).toContain('TOOL_NOT_AVAILABLE');

    // Inbox questions can be dismissed without messaging the conversation, and archiving withdraws any remaining open question.
    const firstAsk = (await rpc(token, 'tools/call', { name: 'ask_user', arguments: { question: 'Proceed?', options: ['Yes', 'No'] } })).json() as { result: { structuredContent: { asked: { id: string } } } };
    expect((await call('GET', '/api/inbox/questions')).json().questions.map((q: { id: string }) => q.id)).toContain(firstAsk.result.structuredContent.asked.id);
    const runsBeforeDismiss = store.listRuns('plain').length;
    expect((await call('DELETE', `/api/inbox/questions/${firstAsk.result.structuredContent.asked.id}`)).statusCode).toBe(200);
    expect(store.listRuns('plain')).toHaveLength(runsBeforeDismiss);
    expect((await call('GET', '/api/inbox/questions')).json().questions).toEqual([]);

    const secondAsk = (await rpc(token, 'tools/call', { name: 'ask_user', arguments: { question: 'Still there?' } })).json() as { result: { structuredContent: { asked: { id: string } } } };
    expect((await call('GET', '/api/inbox/questions')).json().questions.map((q: { id: string }) => q.id)).toEqual([secondAsk.result.structuredContent.asked.id]);

    // Archiving revokes the credential, removes its file, and withdraws any open inbox question.
    expect((await call('PATCH', '/api/sessions/plain', { archived: true })).statusCode).toBe(200);
    expect((await call('GET', '/api/inbox/questions')).json().questions).toEqual([]);
    expect((await call('DELETE', `/api/inbox/questions/${secondAsk.result.structuredContent.asked.id}`)).statusCode).toBe(404);
    expect((await rpc(token, 'tools/list')).statusCode).toBe(401);
    await expect(readFile(file, 'utf8')).rejects.toThrow();
  });

  // A wake-up is an unattended turn: a timer that fires twice, or into a conversation that moved on, acts on nobody's request.
  it('fires a wake-up into its own conversation exactly once and fails one whose conversation was archived', async () => {
    const { projectDir, store, dispatch, orchestration } = await boot();
    await dispatch.close();
    const project = store.createProject(projectDir, 'wake');
    const live = store.createSession({ projectId: project.id, kind: 'native', toolGroups: ['riffet.core'] });
    const archived = store.createSession({ projectId: project.id, kind: 'native', toolGroups: ['riffet.core'] });
    const dueAt = new Date(Date.now() + 60_000);
    const wakeup = orchestration.scheduleWakeup(live.id, { dueAt, note: 'look again' });
    const lost = orchestration.scheduleWakeup(archived.id, { dueAt, note: 'never' });
    store.updateSession(archived.id, { archivedAt: new Date().toISOString(), state: 'archived' });
    await orchestration.tick(new Date(dueAt.getTime() - 1_000));
    expect(store.listRuns(live.id)).toHaveLength(0);
    const at = new Date(dueAt.getTime() + 1_000);
    await Promise.all([orchestration.tick(at), orchestration.tick(at)]);
    await orchestration.tick(new Date(dueAt.getTime() + 5_000));
    const runs = store.listRuns(live.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.commandId).toBe(`wakeup-${wakeup.id}`);
    expect(runs[0]!.prompt).toContain('look again');
    expect(orchestration.wakeups(live.id)).toEqual([expect.objectContaining({ id: wakeup.id, status: 'fired', runId: runs[0]!.id })]);
    expect(orchestration.wakeups(archived.id)).toEqual([expect.objectContaining({ id: lost.id, status: 'failed' })]);
    expect(store.listRuns(archived.id)).toHaveLength(0);
    // Persisted: a restarted scheduler reads the settled record and starts nothing.
    expect(orchestration.runs(wakeup.id)).toEqual([expect.objectContaining({ result: 'started', runId: runs[0]!.id })]);
  });
});

describe('app route surface after ACP removal', () => {
  it('checks Cursor CLI settings through its driver, keeps them in a private file and lists its project config files', async () => {
    const { stateDir, projectDir, store, call } = await boot();
    // The shape is the settings' to check, whether the CLI can launch with it is the driver's; both answer 400 INVALID_SETTINGS.
    for (const cursorCli of [{ configDir: 'relative/dir' }, { executable: 'shell:bad name' }, { hasApiKey: true }, { unknown: 1 }]) {
      const rejected = await call('PATCH', '/api/settings', { cursorCli });
      expect([cursorCli, rejected.statusCode, (rejected.json() as { error: { code: string } }).error.code]).toEqual([cursorCli, 400, 'INVALID_SETTINGS']);
    }
    const saved = await call('PATCH', '/api/settings', { cursorCli: { executable: '/nonexistent/cursor-two', apiKey: 'cursor-private-test-key' } });
    expect(saved.json().cursorCli).toEqual({ executable: '/nonexistent/cursor-two', hasApiKey: true, secretHint: '••••-key' });
    expect(saved.body).not.toContain('cursor-private-test-key');
    expect(statSync(join(stateDir, 'cursor-cli.json')).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(join(stateDir, 'cursor-cli.json'), 'utf8'))).toEqual({ executable: '/nonexistent/cursor-two', apiKey: 'cursor-private-test-key' });
    expect((await call('GET', '/api/backends/cursor/profiles')).json().profiles[0]).toMatchObject({ id: 'default', executable: '/nonexistent/cursor-two', hasApiKey: true });

    const project = store.createProject(projectDir, 'configs');
    await mkdir(join(projectDir, '.cursor', 'rules'), { recursive: true });
    await writeFile(join(projectDir, '.cursor', 'rules', 'a.mdc'), 'hello');
    const listed = (await call('GET', `/api/projects/${project.id}/configs`)).json() as Array<{ id: string; path: string; exists: boolean }>;
    const rule = listed.find(item => item.path === '.cursor/rules/a.mdc')!;
    expect(rule.exists).toBe(true);
    const read = (await call('GET', `/api/projects/${project.id}/configs/${rule.id}`)).json() as { content: string; hash: string };
    expect(read.content).toBe('hello');
    expect((await call('PUT', `/api/projects/${project.id}/configs/${rule.id}`, { content: 'bye', expectedHash: 'a'.repeat(64) })).json().error.code).toBe('CONFIG_CONFLICT');
    expect((await call('PUT', `/api/projects/${project.id}/configs/${rule.id}`, { content: 'bye', expectedHash: read.hash })).json()).toMatchObject({ id: rule.id, content: 'bye' });
    expect((await call('GET', `/api/projects/${project.id}/configs/${'0'.repeat(32)}`)).json().error.code).toBe('CONFIG_NOT_FOUND');
  });

  it('stores native profile credentials privately and never returns them', async () => {
    const { stateDir, call } = await boot();
    const saved = await call('PATCH', '/api/backends/codex/profiles/local', { name: 'Private profile', executable: '/usr/bin/codex', configDir: stateDir, apiEndpoint: 'https://example.com/api', apiKey: 'profile-secret-123' });
    expect(saved.statusCode).toBe(200);
    const profile = (saved.json() as { profiles: Array<Record<string, unknown>> }).profiles.find(item => item.id === 'local');
    expect(profile).toMatchObject({ name: 'Private profile', executable: '/usr/bin/codex', hasApiKey: true });
    expect(profile).not.toHaveProperty('apiKey');
    expect(JSON.stringify(saved.json())).not.toContain('profile-secret-123');
    expect(statSync(join(stateDir, 'native-backend-profiles.json')).mode & 0o777).toBe(0o600);
    const sameAddress = await call('PATCH', '/api/backends/codex/profiles/local', { apiEndpoint: 'https://example.com/api/' });
    expect(sameAddress.json().profiles).toContainEqual(expect.objectContaining({ id: 'local', hasApiKey: true }));
    const changedAddress = await call('PATCH', '/api/backends/codex/profiles/local', { apiEndpoint: 'https://other.example.com/api' });
    expect(changedAddress.json().profiles).toContainEqual(expect.objectContaining({ id: 'local', hasApiKey: false }));
    const newKey = await call('PATCH', '/api/backends/codex/profiles/local', { apiEndpoint: 'https://example.com/api', apiKey: 'replacement-key' });
    expect(newKey.json().profiles).toContainEqual(expect.objectContaining({ id: 'local', hasApiKey: true }));
    const cleared = await call('PATCH', '/api/backends/codex/profiles/local', { configDir: '', apiEndpoint: '', sourceDir: '' });
    expect(cleared.statusCode).toBe(200);
    const clearedProfile = cleared.json().profiles.find((item: { id: string }) => item.id === 'local');
    expect(clearedProfile).not.toHaveProperty('configDir');
    expect(clearedProfile).not.toHaveProperty('apiEndpoint');
    expect(clearedProfile).toMatchObject({ hasApiKey: false, name: 'Private profile' });

    // A rejected save must leave private settings readable, including at both storage limits.
    const privatePath = join(stateDir, 'native-backend-profiles.json');
    const full = JSON.stringify({ codex: Array.from({ length: 100 }, (_, index) => ({ id: `profile-${index}`, backendId: 'codex', name: `Profile ${index}` })) });
    await writeFile(privatePath, full, { mode: 0o600 });
    const tooMany = await call('POST', '/api/backends/codex/profiles', { id: 'extra', name: 'Extra' });
    expect(tooMany.statusCode).toBe(413);
    expect(await readFile(privatePath, 'utf8')).toBe(full);

    const key = 'k'.repeat(64 * 1024);
    const nearLimit = JSON.stringify({ codex: Array.from({ length: 7 }, (_, index) => ({ id: `profile-${index}`, backendId: 'codex', name: `Profile ${index}`, apiKey: key })) });
    await writeFile(privatePath, nearLimit, { mode: 0o600 });
    const tooLarge = await call('POST', '/api/backends/codex/profiles', { id: 'extra', name: 'Extra', apiKey: key });
    expect(tooLarge.statusCode).toBe(413);
    expect(await readFile(privatePath, 'utf8')).toBe(nearLimit);
    expect((await call('GET', '/api/backends/codex/profiles')).statusCode).toBe(200);
  });

  it('checks the merged adapter connection before saving without dropping concurrent edits or exposing credentials', async () => {
    const modelSource = 'fixture.gateway.models';
    let preparing!: () => void;
    let resume!: () => void;
    const ready = new Promise<void>(resolve => { preparing = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const plugin: Plugin = {
      manifest: { id: 'fixture.gateway', vendor: 'Fixture', name: 'Gateway', apiVersion: 1, defaultEnabled: true,
        contributes: { modelSources: [{ id: modelSource, title: { en: 'Gateway' }, role: 'adapter', protocols: ['openai-responses'] }] } },
      activate: () => ({ modelSources: [{ id: modelSource, label: 'Gateway', role: 'adapter', protocols: ['openai-responses'],
        async prepare({ apiKey }) { if (apiKey === 'slow') { preparing(); await gate; } },
        resolve: ({ apiKey }) => apiKey === 'saved-key' ? { reason: `Address rejected for ${apiKey}` } : {},
        catalog: async () => { throw new Error('Catalog unavailable'); },
      }] }),
    };
    const { call, settings, nativeBackends, projectDir, store } = await boot(undefined, undefined, [plugin]);
    const url = '/api/backends/codex/profiles';
    const original = { id: 'fixture', name: 'Original', apiEndpoint: 'http://gateway.example', apiKey: 'saved-key' };
    expect((await call('POST', url, original)).statusCode).toBe(200);
    const patch = (body: object) => call('PATCH', url + '/fixture', body);
    const refused = await patch({ modelSource });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error.message).toContain('Address rejected');
    expect(refused.body).not.toContain(original.apiKey);
    expect(settings.getNativeBackendProfileConfig('codex', 'fixture')?.modelSource).toBeUndefined();
    const pending = Promise.resolve(patch({ modelSource, apiKey: 'slow' }));
    await ready;
    try { expect((await patch({ name: 'Updated' })).statusCode).toBe(200); } finally { resume(); }
    expect((await pending).statusCode).toBe(409);
    expect((await patch({ modelSource, apiKey: 'valid', enabledModels: ['manual'] })).statusCode).toBe(200);
    expect(settings.getNativeBackendProfiles('codex').profiles).toContainEqual(expect.objectContaining({ name: 'Updated', modelSource }));
    const project = store.createProject(projectDir, 'Manual selection');
    const driver = nativeBackends.registry.require('codex');
    vi.spyOn(driver, 'available').mockResolvedValue({ available: true });
    expect(await nativeBackends.catalog.entry('codex', project, 'fixture')).toMatchObject({
      available: true, models: [{ value: 'manual' }], reason: 'Catalog unavailable',
    });
    expect((await patch({ enabledModels: null, defaultModel: 'default-model' })).statusCode).toBe(200);
    const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'codex', backendProfileId: 'fixture', model: 'current-model' });
    expect(await nativeBackends.catalog.entry('codex', project, 'fixture', session)).toMatchObject({
      available: true, models: [{ value: 'default-model' }, { value: 'current-model' }], reason: 'Catalog unavailable',
    });
  });

  it('reads the configured gateway catalog from the form and saved profile using the matching key', async () => {
    const requests: Array<[string | undefined, string | undefined, string | undefined]> = [];
    const gateway = createServer((request, response) => {
      requests.push([request.method, request.url, request.headers.authorization]);
      if (request.url === '/same-root/v1/models') return response.writeHead(302, { location: 'models/' }).end();
      if (request.url === '/redirect/v1/models') return response.writeHead(302, { location: '/other' }).end();
      if (request.url === '/private/v1/models' && request.headers.authorization !== 'Bearer fixture-default-key') {
        return response.writeHead(403).end('private server details');
      }
      if (request.url === '/other-private/v1/models') return response.writeHead(401).end('private server details');
      response.end(JSON.stringify({ data: [{ id: 'fixture-model', context_length: 4096, supported_reasoning_levels: ['low', 'high'] }] }));
    });
    await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>(resolve => gateway.close(() => resolve())));
    const address = gateway.address();
    if (!address || typeof address === 'string') throw new Error('Missing fixture port');
    const root = `http://gateway.test:${address.port}`;
    const lookup = vi.spyOn(networkDial, 'lookupHost').mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
    cleanups.push(async () => { lookup.mockRestore(); });
    const modelSource = 'fixture.gateway.models';
    const prepare = vi.fn();
    const resolve = vi.fn(() => ({
      endpoints: { 'openai-responses': { baseUrl: root + '/private/v1' } },
      credential: { kind: 'static' as const, key: 'fixture-default-key' },
    }));
    const catalog = vi.fn(() => { throw new Error('Unexpected adapter catalog call'); });
    const plugin: Plugin = {
      manifest: { id: 'fixture.gateway', vendor: 'Fixture', name: 'Gateway', apiVersion: 1, defaultEnabled: true,
        contributes: { modelSources: [{ id: modelSource, title: { en: 'Gateway' }, role: 'adapter',
          protocols: ['openai-responses'], standardCatalog: { reasoningLevels: true } }] } },
      activate: () => ({ modelSources: [{ id: modelSource, role: 'adapter', label: 'Gateway', protocols: ['openai-responses'],
        prepare, resolve, catalog }] }),
    };
    const { app, call, nativeBackends, projectDir, store } = await boot(undefined, undefined, [plugin]);
    const project = store.createProject(projectDir, 'Local catalog');
    const driver = nativeBackends.registry.require('codex');
    vi.spyOn(driver, 'available').mockResolvedValue({ available: true });
    const profile = { modelSource, apiEndpoint: root + '/prefix/v1', apiKey: 'fixture-key' };
    const probe = (overrides: object) => call('POST', '/api/backends/codex/model-probe', { modelSource, ...overrides });
    const models = [{ value: 'fixture-model', contextWindow: 4096, configOptions: [{ id: 'effort' }] }];
    expect((await probe(profile)).json().models).toMatchObject(models);
    expect(prepare).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
    expect((await call('POST', '/api/backends/codex/profiles', { ...profile, executable: '/nonexistent/fixture-codex', id: 'fixture', name: 'Fixture' })).statusCode).toBe(200);
    // Saving checks the launch connection once. Subsequent standard catalog reads still bypass the adapter.
    const connection = { apiEndpoint: profile.apiEndpoint, apiKey: profile.apiKey };
    expect(prepare.mock.calls).toEqual([[connection]]);
    expect(resolve.mock.calls).toEqual([[connection]]);
    prepare.mockClear();
    resolve.mockClear();
    expect((await call('GET', `/api/backends/codex/catalog?projectId=${project.id}&profileId=fixture&allModels=1`)).json().models).toMatchObject(models);
    const saved = nativeBackends.catalog.validateProfile('codex', 'fixture');
    expect(await listAuxiliaryModels(id => id === 'codex' ? [saved] : [])).toMatchObject([{ model: 'fixture-model' }]);
    await expect(nativeBackends.catalog.listModels(driver, project, { ...saved, id: 'driver-default' })).rejects.toThrow(/address rejected/i);
    expect((await probe({ profileId: 'fixture', apiEndpoint: root + '/changed' })).json().models).toMatchObject(models);
    expect((await probe({ ...profile, apiEndpoint: root + '/same-root' })).json().models).toMatchObject(models);
    expect((await probe({ ...profile, apiEndpoint: root + '/redirect' })).json().error.message).toMatch(/outside the configured provider address/i);
    expect((await probe({ ...profile, apiEndpoint: root + '/private' })).json().error.message).toBe('Model catalog authentication failed. Check the API key.');
    expect((await probe({ profileId: 'fixture', apiEndpoint: profile.apiEndpoint, apiKey: null })).json().models).toMatchObject(models);
    const ownAddress = await app.listen({ host: '127.0.0.1', port: 0 });
    expect((await probe({ ...profile, apiEndpoint: ownAddress })).json().error.message).toMatch(/port belongs to Riffet/);
    expect(prepare).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
    expect(requests).toEqual([
      ...Array(3).fill(['GET', '/prefix/v1/models', 'Bearer fixture-key']),
      ['GET', '/changed/v1/models', undefined],
      ['GET', '/same-root/v1/models', 'Bearer fixture-key'], ['GET', '/same-root/v1/models/', 'Bearer fixture-key'],
      ['GET', '/redirect/v1/models', 'Bearer fixture-key'],
      ['GET', '/private/v1/models', 'Bearer fixture-key'], ['GET', '/prefix/v1/models', undefined],
    ]);

    requests.length = 0;
    const privateEndpoint = root + '/private';
    const authFailure = 'Model catalog authentication failed. Check the API key.';
    expect((await probe({ apiEndpoint: privateEndpoint, apiKey: null })).json().error.message).toBe(authFailure);
    expect(resolve).not.toHaveBeenCalled();
    expect((await probe({ apiEndpoint: root + '/other-private' })).json().error.message).toBe(authFailure);
    expect((await probe({ apiEndpoint: privateEndpoint })).json().models).toMatchObject(models);
    expect((await call('POST', '/api/backends/codex/profiles', {
      modelSource, apiEndpoint: privateEndpoint, executable: '/nonexistent/fixture-codex', id: 'default-key', name: 'Default key',
    })).statusCode).toBe(200);
    expect((await call('GET', `/api/backends/codex/catalog?projectId=${project.id}&profileId=default-key&allModels=1`)).json().models).toMatchObject(models);
    expect(prepare.mock.calls).toEqual([[{}], [{}], [{ apiEndpoint: privateEndpoint }], [{}]]);
    expect(resolve.mock.calls).toEqual([[{}], [{}], [{ apiEndpoint: privateEndpoint }], [{}]]);
    expect(catalog).not.toHaveBeenCalled();
    expect(requests).toEqual([
      ['GET', '/private/v1/models', undefined],
      ['GET', '/other-private/v1/models', undefined],
      ['GET', '/private/v1/models', undefined], ['GET', '/private/v1/models', 'Bearer fixture-default-key'],
      ['GET', '/private/v1/models', undefined], ['GET', '/private/v1/models', 'Bearer fixture-default-key'],
    ]);
  });

  it('reads loopback model-source usage for a saved profile and surfaces redacted usage failures', async () => {
    let failMode: string | undefined;
    let plan = 'Max';
    const gateway = createServer((request, response) => {
      if (request.url === '/prefix/me/usage') {
        if (failMode === '401') return response.writeHead(401).end('unauthorized');
        return response.end(JSON.stringify({ plan, authorization: request.headers.authorization }));
      }
      return response.writeHead(404).end();
    });
    await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>(resolve => gateway.close(() => resolve())));
    const address = gateway.address();
    if (!address || typeof address === 'string') throw new Error('Missing fixture port');
    const root = `http://127.0.0.1:${address.port}`;
    const modelSource = 'fixture.usage.models';
    const plugin: Plugin = {
      manifest: { id: 'fixture.usage', vendor: 'Fixture', name: 'Usage', apiVersion: 1, defaultEnabled: true,
        contributes: { page: {}, modelSources: [{ id: modelSource, title: { en: 'Usage' }, role: 'adapter', protocols: ['openai-responses'], usage: true }] } },
      activate: host => ({
        page: { read: () => ({ sections: [] }), run: async () => { plan = 'Updated'; } },
        modelSources: [{ id: modelSource, role: 'adapter', label: 'Usage', protocols: ['openai-responses'],
        resolve: () => ({}),
        catalog: async () => [],
        usage: async overrides => {
          const reply = await host.gateway.fetchText!({ url: `${host.gateway.rootUrl(overrides.apiEndpoint!)}/me/usage`, headers: { authorization: `Bearer ${overrides.apiKey}` } });
          if (reply.status !== 200) throw new Error(`Gateway usage failed (HTTP ${reply.status}) for ${overrides.apiKey}`);
          const parsed = JSON.parse(reply.text) as { plan: string; authorization: string };
          return { account: { plan: `${parsed.plan}:${parsed.authorization}`, windows: [] }, models: {}, fetchedAt: '2026-11-12T15:36:00.000Z' };
        },
      }] }),
    };
    const { call, projectDir, store } = await boot(undefined, undefined, [plugin]);
    const project = store.createProject(projectDir, 'Local usage');
    expect((await call('POST', '/api/backends/codex/profiles', { id: 'fixture', name: 'Fixture', modelSource, apiEndpoint: `${root}/prefix/v1`, apiKey: 'usage-secret-key' })).statusCode).toBe(200);
    const ok = await call('GET', `/api/backends/codex/usage?projectId=${project.id}&profileId=fixture`);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ account: { plan: 'Max:Bearer usage-secret-key' } });

    const changed = await call('POST', '/api/integrations/fixture.usage/page', { run: { action: 'change-plan' } });
    expect(changed.statusCode).toBe(200);
    const updated = await call('GET', `/api/backends/codex/usage?projectId=${project.id}&profileId=fixture&wait=1`);
    expect(updated.json()).toMatchObject({ account: { plan: 'Updated:Bearer usage-secret-key' } });

    failMode = '401';
    const failed = await call('GET', `/api/backends/codex/usage?projectId=${project.id}&profileId=fixture&refresh=1`);
    expect(failed.statusCode).toBe(502);
    expect(failed.json().error.code).toBe('MODEL_USAGE_UNAVAILABLE');
    expect(failed.json().error.message).toContain('Gateway usage failed (HTTP 401)');
    expect(failed.json().error.message).not.toContain('usage-secret-key');
  });

  it('persists model sources and probes their declared catalog without reusing another source credential', async () => {
    // A gateway honouring the profile's overrides, and a second source with no credential of its own.
    const acme: Plugin = {
      manifest: { id: 'acme.models', vendor: 'acme', name: 'Acme', apiVersion: 1, defaultEnabled: true },
      activate: host => ({ modelSources: [
        {
          id: 'acme-gateway', label: 'Acme', backends: ['codex'],
          resolve: overrides => ({ codexBaseUrl: overrides.apiEndpoint, ...(overrides.apiKey ? { credential: { kind: 'static', key: overrides.apiKey } } : {}) }),
          catalog: async (_backend, overrides) => await host.gateway.fetchModels({ baseUrl: overrides.apiEndpoint!, apiKey: overrides.apiKey!, reasoningLevels: true }),
        },
        { id: 'acme-other', label: 'Other', backends: ['codex'], resolve: () => ({ reason: 'no key' }), catalog: async () => { throw new Error('Other has no key'); } },
      ] }),
    };
    const { call } = await boot(undefined, undefined, [acme]);
    expect((await call('GET', '/api/integrations')).json().integrations[0].contributes.modelSources[0]).toEqual({ id: 'acme-gateway', label: 'Acme', backends: ['codex'], protocols: ['openai-responses'], overridable: ['apiEndpoint', 'apiKey'] });
    const created = await call('POST', '/api/backends/codex/profiles', {
      id: 'source-gateway', name: 'Acme', modelSource: 'acme-gateway', apiEndpoint: 'https://source-test.example/v1', apiKey: 'source-test-key',
    });
    expect(created.statusCode).toBe(200);
    const profiles = (await call('GET', '/api/backends/codex/profiles')).json().profiles;
    expect(profiles.find((profile: { id: string }) => profile.id === 'source-gateway')).toMatchObject({ modelSource: 'acme-gateway', apiEndpoint: 'https://source-test.example/v1', hasApiKey: true });
    expect(JSON.stringify(profiles)).not.toContain('source-test-key');
    const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      data: [{ id: 'source-model', context_length: 200_000, supported_reasoning_levels: ['low', 'high'], default_reasoning_level: 'high' }],
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    try {
      const probed = await call('POST', '/api/backends/codex/model-probe', { modelSource: 'acme-gateway', profileId: 'source-gateway', apiEndpoint: 'https://source-test.example/v1' });
      expect(probed.statusCode).toBe(200);
      expect(probed.json().models).toMatchObject([{ value: 'source-model', contextWindow: 200_000, configOptions: [{ currentValue: 'high' }] }]);
      expect(request).toHaveBeenCalledTimes(1);
      expect(String(request.mock.calls[0]![0])).toBe('https://source-test.example/v1/models');
      expect(request.mock.calls[0]![1]?.headers).toMatchObject({ authorization: 'Bearer source-test-key' });
      expect((await call('GET', '/api/auxiliary-models')).json().models.some((model: { profileId: string }) => model.profileId === 'source-gateway')).toBe(false);
      const changed = await call('POST', '/api/backends/codex/model-probe', { modelSource: 'acme-other', profileId: 'source-gateway' });
      expect(changed.statusCode).toBe(400);
      expect(changed.json().error.message).toBe('Other has no key');
      expect((await call('POST', '/api/backends/codex/model-probe', { modelSource: 'acme-missing' })).statusCode).toBe(400);
      expect(request).toHaveBeenCalledTimes(1);
      expect((await call('POST', '/api/backends/traex/profiles', { id: 'unsupported', name: 'Unsupported', modelSource: 'acme-gateway' })).statusCode).toBe(400);
      expect((await call('PATCH', '/api/backends/codex/profiles/source-gateway', { modelSource: null })).statusCode).toBe(200);
      const cleared = (await call('GET', '/api/backends/codex/profiles')).json().profiles.find((profile: { id: string }) => profile.id === 'source-gateway');
      expect(cleared).not.toHaveProperty('modelSource');
      expect(cleared.hasApiKey).toBe(false);
    } finally { request.mockRestore(); }
  });

  it('keeps a model source no integration provides instead of failing the profile file', async () => {
    const { call, stateDir } = await boot();
    await writeFile(join(stateDir, 'native-backend-profiles.json'), JSON.stringify({ claude: [{ id: 'elsewhere', backendId: 'claude', name: 'Elsewhere', modelSource: 'acme.models' }] }), { mode: 0o600 });
    const listed = await call('GET', '/api/backends/claude/profiles');
    expect(listed.statusCode).toBe(200);
    expect(listed.json().profiles.find((profile: { id: string }) => profile.id === 'elsewhere')).toMatchObject({ modelSource: 'acme.models' });
    expect((await call('PATCH', '/api/backends/claude/profiles/elsewhere', { name: 'Renamed' })).statusCode).toBe(200);
    expect(JSON.parse(await readFile(join(stateDir, 'native-backend-profiles.json'), 'utf8')).claude[0]).toMatchObject({ name: 'Renamed', modelSource: 'acme.models' });
    expect((await call('PATCH', '/api/backends/claude/profiles/elsewhere', { modelSource: 'Not An Id' })).statusCode).toBe(400);
  });

  it('stores declared model input types for a DSH profile only', async () => {
    const { call } = await boot();
    const declared = { 'deepseek-v4.1-flash': ['text', 'image'] };
    const created = await call('POST', '/api/backends/dsh/profiles', { id: 'gateway', name: 'Gateway', apiEndpoint: 'https://gateway.example.com' });
    expect(created.statusCode).toBe(200);
    const saved = await call('PATCH', '/api/backends/dsh/profiles/gateway', { modelInputModalities: declared });
    expect(saved.statusCode).toBe(200);
    expect((saved.json() as { profiles: Array<Record<string, unknown>> }).profiles.find(item => item.id === 'gateway')).toMatchObject({ modelInputModalities: declared });

    const cleared = await call('PATCH', '/api/backends/dsh/profiles/gateway', { modelInputModalities: null });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json().profiles.find((item: { id: string }) => item.id === 'gateway')).not.toHaveProperty('modelInputModalities');

    // Pointless on a backend whose catalog has no place to put it; refuse instead of silently dropping.
    const wrongBackend = await call('PATCH', '/api/backends/codex/profiles/local', { modelInputModalities: declared });
    expect(wrongBackend.statusCode).toBe(400);
    expect((wrongBackend.json() as { error: { code: string } }).error.code).toBe('INVALID_BACKEND_PROFILE');

    const unknownType = await call('PATCH', '/api/backends/dsh/profiles/gateway', { modelInputModalities: { 'a': ['text', 'audio'] } });
    expect(unknownType.statusCode).toBe(400);
    const empty = await call('PATCH', '/api/backends/dsh/profiles/gateway', { modelInputModalities: { 'a': [] } });
    expect(empty.statusCode).toBe(400);
  });
});
