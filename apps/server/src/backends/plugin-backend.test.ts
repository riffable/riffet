import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Plugin } from '@riffet/plugin-api';
import { AGENT_PROTOCOL_VERSION, type AgentBackend, type AgentDispatchHold, type AgentEvent, type AgentHost, type AgentInterruptOutcome, type AgentTraits } from '@riffet/plugin-api/experimental/agent';
import { decodeSurfaceGrid, type SurfaceReading, type TerminalSurfaceFrame } from '@riffet/plugin-api/kit';
import type { NativeWorkbenchEvent, Run } from '../../../../packages/contracts/src/index.js';
import * as compat from '../compat-signals.js';
import * as processes from '../process/index.js';
import { SessionLock } from '../agent-host/session-lock.js';
import { PluginRegistry } from '../plugins/registry.js';
import { laneKey } from '../journal/journal.js';
import { Store } from '../store.js';
import { StatsLedger } from '../stats/ledger.js';
import { TranscriptIngest } from '../sync/ingest.js';
import { isWarmupTerminal } from '../terminal/service.js';
import { PluginBackendDriver } from './plugin-backend.js';
import { PluginBackends } from './plugin-backends.js';
import { NativeBackendRegistry } from './registry.js';
import { NativeBackendService } from './service.js';
import type { NativeBackendHost } from './types.js';
import { provideModelSources } from './shared/model-source.js';
import { seedNativeRun } from '../store/testing.js';

/**
 * An Agent backend from a plugin, driven through the real adapter, registry, service and journal: the
 * plugin below is the whole of its "agent", an in-memory conversation.
 */

const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const at = '2026-11-01T00:00:00.000Z';

/** Declares `pi`, the reused enum value; the test's own backend registry holds no core driver of that id. */
function memoryPlugin(traits?: AgentTraits) {
  const calls: string[] = [];
  const history: AgentEvent[] = [];
  const hosts: AgentHost[] = [];
  const backend: AgentBackend = {
    protocolVersion: AGENT_PROTOCOL_VERSION,
    id: 'test.agent',
    label: 'Memory agent',
    readOnlyHistory: true,
    ...(traits ? { traits } : {}),
    profiles: () => [{ id: 'default', name: 'Memory', isDefault: true, config: {} }],
    capabilities: () => ({ modes: [{ id: 'agent', label: 'Agent' }], permissions: [], interactionTransport: 'none', supportsResume: true, supportsInterrupt: false, supportsHistory: true, supportsModelSelection: false, supportsModeSelection: false, supportsPermissionSelection: false }),
    available: async () => ({ available: true }),
    async open(host, { session }) {
      calls.push('open');
      hosts.push(host);
      return { nativeSessionId: session.nativeSessionId ?? 'native-1', status: { phase: 'idle' } };
    },
    observe(host, { session }) {
      calls.push('observe');
      host.emit(session.id, { type: 'status', status: { phase: 'idle', model: 'memory' } });
      return () => { calls.push('unobserve'); };
    },
    async send(host, request) {
      calls.push(`send:${request.input.text}`);
      await host.commitDispatchFence(request.runId, { nativeSessionId: 'native-1', renderedText: request.input.text });
      history.push(
        { type: 'user_message_chunk', nativeId: 'm1', nativeTurnId: 't1', createdAt: at, data: { commandId: request.commandId, content: { type: 'text', text: request.input.text } } },
        { type: 'agent_message_chunk', nativeId: 'm2', nativeTurnId: 't1', createdAt: at, data: { content: { type: 'text', text: `echo: ${request.input.text}` } } },
      );
      // Told of rather than asked for: written through the host, beside what `transcript` reads.
      await host.transcript.ingest(request.context.session.id, { events: [{ type: 'agent_thought_chunk', nativeId: 'm3', nativeTurnId: 't1', createdAt: at, data: { content: { type: 'text', text: 'thinking' } } }], cursor: null, caughtUp: true });
      return { state: 'accepted', nativeTurnId: 't1' };
    },
    transcript: () => ({
      read: async ({ cursor }) => ({
        events: history.slice(Number(cursor ?? 0)),
        turns: history.length ? [{ edge: 'ended', turnId: 't1', at, status: 'completed' }] : [],
        cursor: String(history.length), caughtUp: true,
      }),
    }),
    readHistory: async () => ({ events: [...history], subagents: [] }),
    detach: (_host, sessionId) => { calls.push(`detach:${sessionId}`); },
    stop: () => { calls.push('stop'); },
    start: (_host, profile) => { calls.push(`start:${profile.id}`); },
  };
  const plugin: Plugin = {
    manifest: { id: 'test.agent', vendor: 'Test', name: 'agent', apiVersion: 1, defaultEnabled: false, contributes: { agentBackends: [{ id: 'test.agent', title: { en: 'Memory agent' } }] } },
    activate: () => ({ agentBackends: [backend] }),
  };
  return { plugin, calls, backend, hosts, history };
}

async function build(plugin: Plugin, workspace: object = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'riffet-plugin-backend-'));
  const store = new Store(':memory:');
  const plugins = new PluginRegistry({ stateDir: directory, plugins: [plugin], developmentPackages: [] });
  const registry = new NativeBackendRegistry();
  const service = new NativeBackendService({ store, terminal: { listWarmups: async () => store.listTerminals().filter(isWarmupTerminal) } as never, workspace: workspace as never, runtime: new SessionLock(), registry });
  const ingest = new TranscriptIngest({ journal: store.journal, source: id => service.transcriptSource(id) });
  service.attachIngest(ingest);
  const backends = new PluginBackends({ plugins, registry, service });
  backends.start();
  cleanups.push(async () => { backends.close(); await service.closeAll(); ingest.close(); await plugins.close(); store.close(); await rm(directory, { recursive: true, force: true }); });
  const project = store.createProject('/tmp/riffet-plugin-backend', 'plugin');
  const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'test.agent', mode: 'agent' });
  return { store, plugins, registry, service, session, ingest };
}

describe('an Agent backend from a plugin', () => {
  it('keeps typed parameters on a launch refusal while redacting the profile key', async () => {
    const plugin = memoryPlugin();
    plugin.backend.profiles = () => [{ id: 'default', name: 'Memory', isDefault: true, config: { apiKey: 'private-profile-value' } }];
    plugin.backend.open = async (host, { profile }) => {
      throw host.error('AGY_UPDATE_REQUIRED', `Launch failed (${profile.config.apiKey})`, 409,
        { currentVersion: '1.5.18', minimumVersion: '1.5.25', versionKnown: 'yes', provider: String(profile.config.apiKey) });
    };
    const { plugins, service, session, store } = await build(plugin.plugin);
    await plugins.update('test.agent', { enablement: 'on' });
    await expect(service.ensure(session)).rejects.toMatchObject({
      code: 'AGY_UPDATE_REQUIRED', statusCode: 409, message: 'Launch failed ([REDACTED])',
      params: { currentVersion: '1.5.18', minimumVersion: '1.5.25', versionKnown: 'yes', provider: '[REDACTED]' },
    });
    expect(JSON.stringify(store.getSession(session.id))).not.toContain('private-profile-value');
  });

  it('keeps member identity and audience on a plugin launch probe even with a live MCP connection', async () => {
    const plugin = memoryPlugin();
    const loaded = vi.fn<NonNullable<AgentBackend['loadedExtensions']>>(async (_host, _project, _profile, current) => ({
      mcp: [], skills: [{ name: current?.agentMemberId ?? 'regular' }],
    }));
    plugin.backend.loadedExtensions = loaded;
    plugin.backend.sessionMcp = async () => [];
    const { plugins, service, store, session } = await build(plugin.plugin);
    await plugins.update('test.agent', { enablement: 'on' });
    const project = store.getProject(session.projectId);
    const origin = { kind: 'channel' as const, channel: { account: 'bot', kind: 'feishu', chatId: 'room', audience: 'public' as const } };
    const member = { ...session, origin, agentMemberId: 'writer' };
    const list = await service.catalog.loadedExtensions('test.agent', project, 'default', member, 'launch');
    expect(loaded.mock.calls[0]?.[3]).toMatchObject({ id: session.id, agentMemberId: 'writer', origin });
    expect(list.skills).toEqual([{ name: 'writer' }]);
    expect((await service.catalog.loadedExtensions('test.agent', project, 'default', member)).runtimeMcp).toEqual([]);
  });

  it('queries one session without granting extension toggles or disclosing private MCP data', async () => {
    const plugin = memoryPlugin();
    const read = vi.fn<NonNullable<AgentBackend['sessionMcp']>>();
    plugin.backend.sessionMcp = read;
    const { plugins, service, store, session } = await build(plugin.plugin);
    await plugins.update('test.agent', { enablement: 'on' });
    const caps = await service.catalog.capabilitiesFor('test.agent');
    expect(caps.supportsMcpQuery).toBe(true);
    expect(caps.extensionToggles).toBeUndefined();
    const project = store.getProject(session.projectId);
    const query = () => service.catalog.loadedExtensions('test.agent', project, 'default', session);
    const rows = [
      { name: 'visible', state: 'loaded' as const, tools: 2, config: { private: 'not public' } },
      { name: 'riffet', state: 'loaded' as const },
      { name: 'other', state: 'loaded' as const, sessionId: 'elsewhere' },
    ];
    read.mockResolvedValueOnce(rows);
    const report = await query();
    expect(read).toHaveBeenCalledExactlyOnceWith({ id: session.id, projectId: project.id, backendProfileId: 'default', nativeSessionId: session.nativeSessionId });
    expect(report.runtimeMcp).toEqual([{ name: 'visible', state: 'loaded', tools: 2 }]);
    expect(report.mcp).toEqual([{ name: 'visible', tools: 2 }]);
    await expect(service.catalog.loadedExtensions('test.agent', { ...project, id: 'other' }, 'default', session))
      .rejects.toMatchObject({ code: 'NATIVE_BACKEND_MISMATCH' });
    expect(read).toHaveBeenCalledOnce();
    await expect(query()).rejects.toMatchObject({ code: 'MCP_QUERY_UNAVAILABLE', statusCode: 409 });
    read.mockImplementationOnce(async () => {
      store.updateSession(session.id, { nativeSessionId: 'another-thread' });
      return rows;
    });
    await expect(query()).rejects.toMatchObject({ code: 'MCP_QUERY_UNAVAILABLE', statusCode: 409 });
  });

  it('forwards confirmed interrupt evidence through the plugin boundary and accepts legacy stops', async () => {
    const plugin = memoryPlugin({ statusFromJournalTurns: true });
    const { plugins, service, session } = await build(plugin.plugin);
    await plugins.update('test.agent', { enablement: 'on' });
    expect(service.catalog.traits('test.agent').statusFromJournalTurns).toBe(true);
    const target = { turnId: 'turn', nativeSessionId: 'chat' };
    const outcomes: AgentInterruptOutcome[] = [
      { kind: 'interrupted', ...target },
      { kind: 'already_ended', ...target, status: 'failed', error: 'Provider error' },
      { kind: 'input_retracted', ...target },
    ];
    const onConfirmed = vi.fn();
    for (const outcome of outcomes) {
      onConfirmed.mockClear();
      plugin.backend.interrupt = async (_host, _context, options) => {
        const evidence = { ...outcome, journaled: true, commandId: 'private' };
        options?.onConfirmed?.(evidence);
        expect(onConfirmed).toHaveBeenCalledExactlyOnceWith(outcome);
        return evidence;
      };
      await expect(service.interrupt(session.id, { onConfirmed })).resolves.toStrictEqual(outcome);
    }

    onConfirmed.mockClear();
    plugin.backend.interrupt = async () => {};
    await expect(service.interrupt(session.id, { onConfirmed })).resolves.toBeUndefined();
    expect(onConfirmed).not.toHaveBeenCalled();
  });

  it('reads the plugin dispatch hold synchronously and falls back when evidence is unavailable', async () => {
    const plugin = memoryPlugin();
    const { plugins, registry, service, session } = await build(plugin.plugin);
    let hold: AgentDispatchHold;
    const dispatchHold = vi.fn<NonNullable<AgentBackend['dispatchHold']>>(() => hold);
    plugin.backend.dispatchHold = dispatchHold;
    expect(service.dispatchHold(session)).toBeUndefined();
    await plugins.update('test.agent', { enablement: 'on' });
    const driver = registry.require('test.agent');

    for (const value of ['attention', 'turn_running', null, undefined] as const) {
      hold = value;
      expect(service.dispatchHold(session)).toBe(value);
    }
    expect(dispatchHold).toHaveBeenLastCalledWith(expect.objectContaining({ view: expect.any(Object) }), {
      session: expect.objectContaining({ id: session.id }),
      project: expect.objectContaining({ id: session.projectId, cwd: '/tmp/riffet-plugin-backend' }),
      profile: expect.objectContaining({ id: 'default', config: {} }),
    });

    dispatchHold.mockClear();
    expect(service.dispatchHold({ ...session, backendProfileId: 'missing' })).toBeUndefined();
    expect(service.dispatchHold({ ...session, projectId: 'missing' })).toBeUndefined();
    expect(dispatchHold).not.toHaveBeenCalled();
    dispatchHold.mockImplementationOnce(() => { throw new Error('plugin evidence unavailable'); });
    expect(service.dispatchHold(session)).toBeUndefined();

    dispatchHold.mockClear();
    await plugins.update('test.agent', { enablement: 'off' });
    expect(driver.dispatchHold?.(session, service.host)).toBeUndefined();
    expect(dispatchHold).not.toHaveBeenCalled();

    const unimplemented = new PluginBackendDriver(memoryPlugin().backend, 'test.agent');
    expect(unimplemented.dispatchHold(session, service.host)).toBeUndefined();
  });

  it('releases its sessions at shutdown without stopping their CLI', async () => {
    // `stop` ends the native process; a CLI kept in tmux must outlive a restart (docs/DELIVERY.md §8).
    const plugin = memoryPlugin({ survivesRestart: true });
    const { plugins, service, session } = await build(plugin.plugin);
    await plugins.update('test.agent', { enablement: 'on' });
    await service.ensure(session);
    await service.closeAll();
    expect(plugin.calls).toContain(`detach:${session.id}`);
    expect(plugin.calls).not.toContain('stop');
  });

  it('isolates durable observations and releases subscriptions when its host is revoked', async () => {
    const plugin = memoryPlugin();
    const { store, plugins, service, session } = await build(plugin.plugin);
    const ledger = new StatsLedger(store);
    cleanups.push(() => ledger.close());
    service.host.stats = ledger;
    await plugins.update('test.agent', { enablement: 'on' });
    await service.ensure(session);
    const host = plugin.hosts[0]!;
    const foreign = store.createSession({ projectId: session.projectId, kind: 'native', backendId: 'codex' });
    const otherRun = store.acceptNativeRun(foreign.id, 'foreign-stats', { text: 'x', attachmentIds: [], context: [] }, { mode: 'agent' });
    const observation = { nativeSessionId: 'native', nativeTurnId: 'turn', requestId: 'request', scope: 'agent-turn' as const,
      agentKind: 'main' as const, startedAt: 1_000, endedAt: 2_000, status: 'completed' as const,
      usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 } };
    const listener = vi.fn();
    const unsubscribe = host.stats.subscribeObservations!(listener);
    expect(() => host.stats.recordObservation!(foreign.id, undefined, observation)).toThrow(expect.objectContaining({ code: 'AGENT_SESSION_FOREIGN' }));
    expect(() => host.stats.recordObservation!(session.id, otherRun.id, observation)).toThrow(expect.objectContaining({ code: 'AGENT_SESSION_FOREIGN' }));
    ledger.recordObservation(foreign.id, otherRun.id, observation);
    expect(listener).not.toHaveBeenCalled();
    expect(host.stats.recordObservation!(session.id, undefined, observation)).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
    const ownObservations = await host.stats.readObservations!();
    expect(ownObservations).toHaveLength(1);
    expect(ownObservations[0]?.backendId).toBe('test.agent');

    // Disabling while a snapshot is in flight must still refuse its eventual result.
    let finishRead!: (value: typeof ownObservations) => void;
    vi.spyOn(ledger, 'readObservations').mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
    const pending = host.stats.readObservations!();
    await plugins.update('test.agent', { enablement: 'off' });
    finishRead(ownObservations);
    await expect(pending).rejects.toMatchObject({ code: 'AGENT_HOST_REVOKED' });
    await expect(host.stats.readObservations!()).rejects.toMatchObject({ code: 'AGENT_HOST_REVOKED' });
    expect(() => host.stats.subscribeObservations!(listener)).toThrow(expect.objectContaining({ code: 'AGENT_HOST_REVOKED' }));
    ledger.recordObservation(session.id, undefined, { ...observation, nativeTurnId: 'later' });
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe(); // Cleanup handles remain safe after revocation.
  });

  it('runs a session through the adapter and, once turned off, keeps its history readable but refuses new work', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const plugin = memoryPlugin();
    const { store, plugins, registry, service, session } = await build(plugin.plugin);
    const received: NativeWorkbenchEvent[] = [];
    service.watchEvents(session.id, event => received.push(event));

    // Off: no driver, and the reason says why.
    expect(registry.get('test.agent')).toBeUndefined();
    await expect(service.ensure(session)).rejects.toMatchObject({ code: 'NATIVE_BACKEND_UNAVAILABLE', statusCode: 503, details: { backendId: 'test.agent', reason: 'plugin test.agent is off' } });

    await plugins.update('test.agent', { enablement: 'on' });
    expect(registry.ownerOf('test.agent')).toBe('test.agent');

    // Open, then send: the fence is committed through the run's own closure, and acceptance reaches the dispatcher as a receipt.
    const opened = await service.ensure(session);
    expect(opened.nativeSessionId).toBe('native-1');
    expect(store.getSession(session.id).nativeSessionId).toBe('native-1');
    const control = service.watchControl(session.id, () => undefined);
    expect(control.status()).toMatchObject({ phase: 'idle', model: 'memory' });
    const run = store.acceptNativeRun(session.id, 'cmd-1', { text: 'hello', attachmentIds: [], context: [] }, { mode: 'agent' });
    seedNativeRun(store, run.id, ['queued'], { delivery: 'preparing' });
    await service.sendRun(store.getSession(session.id), run, binding => service.commitDispatchFence(run.id, binding));
    expect(store.getRun(run.id).native).toMatchObject({ delivery: 'dispatching', renderedText: 'hello', nativeSessionId: 'native-1' });
    expect(received).toContainEqual(expect.objectContaining({ type: 'native_input_receipt', runId: run.id, data: expect.objectContaining({ commandId: 'cmd-1' }) }));

    // Output observation: the plugin's transcript lands in the journal, then the history read.
    await service.drainTranscript(session.id);
    const rows = store.journal.range(laneKey(session.id, 'main'), 0, 50).map(row => row.nativeId);
    expect(rows).toEqual(expect.arrayContaining(['m1', 'm2', 'm3', 'meta:turn:t1:ended']));
    expect((await service.readShareTranscript(session.id)).events.map(event => event.nativeId)).toEqual(['m1', 'm2']);

    // Turned off: new sessions and deliveries stop, reads carry on without the plugin, observation is detached and nothing is killed.
    await plugins.update('test.agent', { enablement: 'off' });
    expect(registry.get('test.agent')).toBeUndefined();
    const sends = plugin.calls.filter(call => call.startsWith('send:')).length;
    const next = store.acceptNativeRun(session.id, 'cmd-2', { text: 'again', attachmentIds: [], context: [] }, { mode: 'agent' });
    await expect(service.sendRun(store.getSession(session.id), next, () => next)).rejects.toMatchObject({ code: 'NATIVE_BACKEND_UNAVAILABLE', statusCode: 503 });
    await expect(service.ensure(store.getSession(session.id))).rejects.toMatchObject({ code: 'NATIVE_BACKEND_UNAVAILABLE' });
    expect(plugin.calls.filter(call => call.startsWith('send:')).length).toBe(sends);
    expect(service.transcriptSource(session.id)).toBeUndefined();
    expect(store.journal.range(laneKey(session.id, 'main'), 0, 50).map(row => row.nativeId)).toEqual(expect.arrayContaining(['m1', 'm2']));
    expect(await service.indexableTranscript(session.id)).toEqual([]);
    expect(await service.interaction(store.getSession(session.id))).toBeUndefined();
    expect(service.watchControl(session.id, () => undefined).status()).toMatchObject({ phase: 'offline', connection: { state: 'failed', message: expect.stringContaining('test.agent is off') } });
    await expect(service.readShareTranscript(session.id)).rejects.toMatchObject({ code: 'NATIVE_BACKEND_UNAVAILABLE' });
    await vi.waitFor(() => expect(plugin.calls).toContain(`detach:${session.id}`));
    expect(plugin.calls).toContain('unobserve');
    expect(plugin.calls).not.toContain('stop');

    // Back on: a new activation registers a fresh driver.
    await plugins.update('test.agent', { enablement: 'on' });
    expect(registry.get('test.agent')).toBeDefined();
    expect(await service.readShareTranscript(session.id)).toMatchObject({ events: expect.any(Array) });
  });

  it('offers a model source to a plugin Agent by the gateway protocol it consumes, whatever its id', async () => {
    const asked: string[] = [];
    const gateway = (id: string, served: { protocols?: readonly string[]; backends?: Array<'claude' | 'codex'> }) => ({
      id, label: id, ...served, resolve: () => ({}), catalog: async (backend?: string) => { asked.push(`${id}:${backend}`); return [{ value: 'm1', name: 'M1', configOptions: [] }]; },
    });
    provideModelSources(() => [gateway('responses-gw', { protocols: ['openai-responses'] }), gateway('older-gw', { backends: ['codex'] }), gateway('messages-gw', { protocols: ['anthropic-messages'] })]);
    cleanups.push(() => provideModelSources(() => []));

    const consuming = await build(memoryPlugin({ consumesProtocols: ['openai-responses'] }).plugin);
    await consuming.plugins.update('test.agent', { enablement: 'on' });
    expect((await consuming.service.catalog.capabilitiesFor('test.agent')).consumesProtocols).toEqual(['openai-responses']);
    expect(consuming.service.catalog.consumesProtocols('test.agent')).toEqual(['openai-responses']);
    // A source that serves the protocol answers, one that declares only the older `backends` included; one that serves another does not.
    expect((await consuming.service.catalog.probeModels('test.agent', { modelSource: 'responses-gw' })).map(model => model.value)).toEqual(['m1']);
    expect((await consuming.service.catalog.probeModels('test.agent', { modelSource: 'older-gw' })).map(model => model.value)).toEqual(['m1']);
    await expect(consuming.service.catalog.probeModels('test.agent', { modelSource: 'messages-gw' })).rejects.toMatchObject({ code: 'NATIVE_MODEL_PROBE_FAILED' });
    expect(asked).toEqual(['responses-gw:codex', 'older-gw:codex']);

    const bare = await build(memoryPlugin().plugin);
    await bare.plugins.update('test.agent', { enablement: 'on' });
    expect((await bare.service.catalog.capabilitiesFor('test.agent')).consumesProtocols).toEqual([]);
    await expect(bare.service.catalog.probeModels('test.agent', { modelSource: 'responses-gw' })).rejects.toMatchObject({ code: 'INVALID_BACKEND_PROFILE' });
  });

  it('hands a plugin Agent the wire address of the model source on its own profile, over a protocol the source serves, and no more', async () => {
    const source = (id: string, resolved: object, served: readonly string[] = ['openai-responses']) => ({ id, label: id, protocols: served, resolve: () => resolved, catalog: async () => [] });
    provideModelSources(() => [
      source('gw', { endpoints: { 'openai-responses': { baseUrl: 'https://gw.example/v1', headers: { 'x-a': '1' } } }, credential: { kind: 'static', key: 'k1' } }),
      source('older', { codexBaseUrl: 'https://older.example/v1', headers: { codex: { 'x-b': '2' } }, credential: { kind: 'static', key: 'k2' } }),
      source('helper', { codexBaseUrl: 'https://helper.example/v1', credential: { kind: 'command', command: '/bin/sh', args: [] } }),
      source('down', { reason: 'signed out (test-credential)' }),
      source('chat-only', { endpoints: { 'openai-chat': { baseUrl: 'https://chat.example/v1' } } }, ['openai-chat']),
    ]);
    cleanups.push(() => provideModelSources(() => []));
    const plugin = memoryPlugin({ consumesProtocols: ['openai-responses'] });
    plugin.backend.profiles = () => ['gw', 'older', 'helper', 'down', 'chat-only', undefined].map((modelSource, index) => ({ id: `p${index}`, name: `p${index}`, config: modelSource ? { modelSource, apiKey: 'test-credential' } : {} }));
    const { plugins, service, session } = await build(plugin.plugin);
    await plugins.update('test.agent', { enablement: 'on' });
    await service.ensure(session);
    const { modelSources } = plugin.hosts[0]!;
    expect(await modelSources.resolve('p0', 'openai-responses')).toEqual({ baseUrl: 'https://gw.example/v1', headers: { 'x-a': '1' }, credential: { kind: 'static', key: 'k1' } });
    // A source that names only the older members answers through the same mapping.
    expect(await modelSources.resolve('p1', 'openai-responses')).toEqual({ baseUrl: 'https://older.example/v1', headers: { 'x-b': '2' }, credential: { kind: 'static', key: 'k2' } });
    // A key the source runs a command for is not data to hand over; the address still is.
    expect(await modelSources.resolve('p2', 'openai-responses')).toEqual({ baseUrl: 'https://helper.example/v1' });
    // Unavailable, another protocol, or no source on the profile: nothing.
    for (const profile of ['p3', 'p4', 'p5']) expect(await modelSources.resolve(profile, 'openai-responses'), profile).toBeUndefined();
    expect(await modelSources.resolve('p0', 'anthropic-messages')).toBeUndefined();
    await expect(modelSources.resolve('p3', 'openai-responses', { required: true })).rejects.toMatchObject({
      code: 'MODEL_SOURCE_UNAVAILABLE', message: 'down: signed out ([REDACTED])',
    });
    // Only this Agent's own profiles.
    await expect(modelSources.resolve('cursor-profile', 'openai-responses')).rejects.toMatchObject({ code: 'AGENT_PROFILE_FOREIGN', statusCode: 403 });
  });

  it('reveals only the ports of a unique, still-linked launch', async () => {
    const plugin = memoryPlugin();
    const { store, plugins, service, session } = await build(plugin.plugin);
    await plugins.update('test.agent', { enablement: 'on' });
    await service.ensure(session);
    const terminalId = 'owned';
    const launch = { command: 'example', args: ['--id=one'], launchMarker: 'a'.repeat(64) };
    const terminal = { projectId: session.projectId, title: 't', persistent: true, epoch: 0, cols: 80, rows: 24, createdAt: at, state: 'running' as const };
    const foreign = store.createSession({ projectId: session.projectId, kind: 'native', backendId: 'codex', mode: 'agent' });
    store.saveTerminal({ ...terminal, id: terminalId, kind: 'native', sessionId: session.id });
    store.saveTerminal({ ...terminal, id: 'foreign', kind: 'native', sessionId: foreign.id });
    store.updateSession(session.id, { terminalId });
    const argv = ['/usr/bin/example', '--id=one'];
    service.host.terminal.inspectPane = async (_id, _session, { select }) =>
      select(argv, launch.launchMarker) ? [{ pid: 42, start: 'instance', argv }] : [];
    const read = plugin.hosts[0]!.terminals.loopbackPorts!;
    const ports = vi.spyOn(processes, 'loopbackPorts').mockResolvedValue([8080]);
    try {
      await expect(read('foreign', launch)).rejects.toMatchObject({ code: 'AGENT_SESSION_FOREIGN' });
      await expect(read(terminalId, { ...launch, args: ['--id=two'] })).resolves.toBeUndefined();
      expect(ports).not.toHaveBeenCalled();
      await expect(read(terminalId, launch)).resolves.toEqual({ pid: 42, ports: [8080] });
      expect(ports).toHaveBeenCalledExactlyOnceWith(42, 'instance');
      ports.mockImplementationOnce(async () => {
        store.updateTerminal(terminalId, { epoch: 1 });
        return [8080];
      });
      await expect(read(terminalId, launch)).resolves.toBeUndefined();
    } finally {
      ports.mockRestore();
    }
  });

  it('gives a plugin its own records only, and the session run state only when it keeps it', async () => {
    const plugin = memoryPlugin();
    const { store, plugins, service, session } = await build(plugin.plugin);
    const capture = vi.fn<NonNullable<NativeBackendHost['terminal']['surfaceFrame']>>(async () => undefined);
    service.host.terminal.surfaceFrame = capture;
    await plugins.update('test.agent', { enablement: 'on' });
    await service.ensure(session);
    const host = plugin.hosts[0]!;
    const base = { projectId: session.projectId, title: 't', persistent: true, epoch: 0, cols: 80, rows: 24, createdAt: at, state: 'running' as const };
    const foreign = store.createSession({ projectId: session.projectId, kind: 'native', backendId: 'codex', mode: 'agent' });
    store.saveTerminal({ ...base, id: 'own-terminal', kind: 'native', sessionId: session.id });
    store.saveTerminal({ ...base, id: 'foreign-terminal', kind: 'native', sessionId: foreign.id });
    const warmup = { ownerToken: 'owner', resourceKey: 'key', nativeSessionId: 'chat', expiresAt: Date.now() + 60_000 };
    store.saveTerminal({ ...base, id: 'own-reservation', kind: 'native', warmup: { ...warmup, backendId: 'test.agent' } } as never);
    store.saveTerminal({ ...base, id: 'foreign-reservation', kind: 'cursor', warmup: { ...warmup, backendId: 'cursor' } } as never);

    // Sessions and terminals of another agent are not there to read, and refused when named.
    await expect(host.session(foreign.id)).rejects.toMatchObject({ code: 'AGENT_SESSION_FOREIGN', statusCode: 403 });
    expect(host.view.session(foreign.id)).toBeUndefined();
    expect(host.view.sessions().map(item => item.id)).toEqual([session.id]);
    expect(host.view.terminals().map(item => item.id)).toEqual(['own-terminal']);
    expect(host.view.terminal('foreign-terminal')).toBeUndefined();
    expect(host.view.terminal('own-reservation')).not.toHaveProperty('warmup');
    await expect(host.terminals.get('foreign-terminal')).rejects.toMatchObject({ code: 'AGENT_SESSION_FOREIGN' });
    expect(() => host.terminals.observe('foreign-terminal', () => undefined)).toThrow(expect.objectContaining({ code: 'AGENT_SESSION_FOREIGN' }));
    await expect(host.terminals.interact('foreign-reservation', async () => undefined)).rejects.toMatchObject({ code: 'AGENT_SESSION_FOREIGN' });

    // A failed atomic capture stays unavailable, even when a string capture succeeds.
    service.host.terminal.screen = vi.fn(async () => 'hello');
    await expect(host.terminals.screen('own-terminal', { fresh: true })).resolves.toBe('hello');
    await expect(host.terminals.surfaceFrame!('own-terminal')).resolves.toBeUndefined();
    const frame: TerminalSurfaceFrame = {
      terminalId: 'own-terminal', paneId: '%1', epoch: 0, frameId: 1, capturedAt: 1,
      coverage: 'detached', cols: 80, rows: 24, cursorX: 5, cursorY: 0, cursorVisible: true,
      alternateScreen: false, paneInMode: false, paneDead: false,
      grid: decodeSurfaceGrid(['hello'], { cols: 80, rows: 24, styled: true, maxCells: 1920 }),
    };
    capture.mockClear().mockResolvedValue(frame);
    service.host.terminal.withInteraction = async (_id, task) => task({
      screen: async () => '\u001b[1mhello',
      surfaceFrame: async () => frame,
      keys: async () => {},
      paste: async () => {},
    });
    await expect(host.terminals.surfaceFrame!('own-terminal', { fresh: true })).resolves.toBe(frame);
    await expect(host.terminals.surfaceFrame!('foreign-terminal')).rejects.toMatchObject({ code: 'AGENT_SESSION_FOREIGN', statusCode: 403 });
    expect(capture).toHaveBeenCalledExactlyOnceWith('own-terminal', { fresh: true });
    await expect(host.terminals.interact('own-terminal', control => control.surfaceFrame!())).resolves.toBe(frame);
    await expect(host.terminals.interact('own-terminal', control => control.screen({ styled: true }))).resolves.toBe('\u001b[1mhello');

    const report = vi.spyOn(compat, 'recordSurfaceUnknown').mockImplementation(() => {});
    try {
      const reading: SurfaceReading = { keyboard: 'unknown', draft: 'unknown', foreground: 'unknown', background: 'unknown',
        zones: {}, reason: 'missing_composer', escalationReady: true };
      host.reportSurfaceDrift!(frame, { ...reading, escalationReady: false });
      host.reportSurfaceDrift!({ ...frame, epoch: frame.epoch + 1 }, reading);
      expect(() => host.reportSurfaceDrift!({ ...frame, terminalId: 'foreign-terminal' }, reading)).toThrow(expect.objectContaining({ code: 'AGENT_SESSION_FOREIGN' }));
      host.reportSurfaceDrift!(frame, reading);
      expect(report).toHaveBeenCalledExactlyOnceWith(frame, reading, { backendId: 'test.agent', profileId: 'test.agent' });
    } finally {
      report.mockRestore();
    }

    // A reservation is reachable by its own agent only; the list is narrowed the same way.
    await expect(host.terminals.releaseReservation('foreign-reservation', 'owner')).rejects.toMatchObject({ code: 'AGENT_SESSION_FOREIGN' });
    await expect(host.terminals.extendReservation('foreign-reservation', { ownerToken: 'owner', resourceKey: 'key', expiresAt: Date.now() + 1000 })).rejects.toMatchObject({ code: 'AGENT_SESSION_FOREIGN' });
    await expect(host.terminals.claim('own-reservation', { ownerToken: 'owner', resourceKey: 'key', sessionId: foreign.id })).rejects.toMatchObject({ code: 'AGENT_SESSION_FOREIGN' });
    expect((await host.terminals.reservations()).map(item => item.terminal.id)).toEqual(['own-reservation']);

    // Writes are visible to the synchronous view as soon as the call returns; the run state is not the plugin's to write here.
    const written = host.updateSession(session.id, { title: 'renamed' });
    expect(host.view.session(session.id)?.title).toBe('renamed');
    await written;
    await expect(host.updateSession(session.id, { state: 'running' })).rejects.toMatchObject({ code: 'AGENT_PATCH_REFUSED' });
    await expect(host.updateSession(session.id, { error: 'boom' })).rejects.toMatchObject({ code: 'AGENT_PATCH_REFUSED' });
    expect(store.getSession(session.id).state).not.toBe('running');
  });

  it('hands the readers of a conversation to the new driver when its plugin is turned off and on, and starts it once per activation', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const plugin = memoryPlugin();
    const { store, plugins, service, session, ingest } = await build(plugin.plugin);
    const count = (call: string) => plugin.calls.filter(item => item === call).length;
    await plugins.update('test.agent', { enablement: 'on' });
    await vi.waitFor(() => expect(count('start:default')).toBe(1));
    await service.ensure(session);
    const following = ingest.follow(session.id);
    const first: string[] = [];
    const reader = service.watchControl(session.id, message => { if (message.type === 'status') first.push(message.status.phase); });
    expect(reader.status()).toMatchObject({ phase: 'idle', model: 'memory' });

    // Off: the reader is told, and the watch behind it is released.
    await plugins.update('test.agent', { enablement: 'off' });
    expect(first.at(-1)).toBe('offline');
    // A reader that opens while the plugin is away is recorded, and reads the journal meanwhile.
    const late: string[] = [];
    const waiting = service.watchControl(session.id, message => { if (message.type === 'status') late.push(message.status.phase); });
    expect(waiting.status()).toMatchObject({ phase: 'offline' });
    expect(count('unobserve')).toBe(1);

    // On again: both readers hear the new driver, with no watch left over from the first activation.
    await plugins.update('test.agent', { enablement: 'on' });
    await vi.waitFor(() => { expect(first.at(-1)).toBe('idle'); expect(late.at(-1)).toBe('idle'); });
    expect(count('start:default')).toBe(2);
    expect(count('observe') - count('unobserve')).toBe(1);
    expect(reader.status()).toMatchObject({ phase: 'idle', model: 'memory' });

    // The journal, which followed the session throughout, reads it through the new driver too.
    plugin.history.push({ type: 'agent_message_chunk', nativeId: 'after-reload', nativeTurnId: 't1', createdAt: at, data: { content: { type: 'text', text: 'after' } } });
    ingest.wake(session.id);
    await vi.waitFor(() => expect(store.journal.range(laneKey(session.id, 'main'), 0, 50).map(row => row.nativeId)).toContain('after-reload'));
    following();

    // Closing the last reader releases the one watch there is.
    reader.close(); waiting.close();
    expect(service.hasListeners(session.id)).toBe(false);
  });

  it('refuses every call of a turned-off plugin once it was released, and a plugin the runs and attachments of other agents', async () => {
    const plugin = memoryPlugin();
    const attachment = { id: 'att-1', name: 'a.txt', mimeType: 'text/plain', size: 1, path: '/tmp/a.txt' };
    const { store, plugins, service, session } = await build(plugin.plugin, { readAttachmentMetadata: async () => attachment, readAttachment: async () => ({ attachment, data: Buffer.from('x') }) });
    const reads: unknown[] = [];
    const send = plugin.backend.send.bind(plugin.backend);
    plugin.backend.send = async (host, request) => {
      reads.push(await host.readAttachment('att-1'), await host.readAttachment('att-2').catch((error: unknown) => error));
      reads.push(await host.readAttachmentMetadata!('att-1'), await host.readAttachmentMetadata!('att-2').catch((error: unknown) => error));
      return send(host, request);
    };
    await plugins.update('test.agent', { enablement: 'on' });
    await service.ensure(session);
    const host = plugin.hosts[0]!;
    const foreign = store.createSession({ projectId: session.projectId, kind: 'native', backendId: 'codex', mode: 'agent' });
    const other = store.acceptNativeRun(foreign.id, 'foreign-1', { text: 'x', attachmentIds: [], context: [] }, { mode: 'agent' });
    const own = store.acceptNativeRun(session.id, 'own-1', { text: 'hello', attachmentIds: ['att-1'], context: [] }, { mode: 'agent' });

    // Another agent's run is neither measured nor answered about; one of its own is.
    expect(() => host.stats.saveRunMetrics(other.id, { outputTokensPerSecond: 1 } as never)).toThrow(expect.objectContaining({ code: 'AGENT_SESSION_FOREIGN' }));
    await expect(host.isRunCancelled(other.id)).rejects.toMatchObject({ code: 'AGENT_SESSION_FOREIGN' });
    expect(() => host.stats.recordUsage(session.id, other.id, {} as never)).toThrow(expect.objectContaining({ code: 'AGENT_SESSION_FOREIGN' }));
    expect(await host.isRunCancelled(own.id)).toBe(false);
    // Only the attachments of the input being delivered can be named, and only while it is.
    await expect(host.readAttachment('att-1')).rejects.toMatchObject({ code: 'AGENT_SESSION_FOREIGN' });
    seedNativeRun(store, own.id, ['queued'], { delivery: 'preparing' });
    await service.sendRun(store.getSession(session.id), own, binding => service.commitDispatchFence(own.id, binding));
    expect(reads[0]).toMatchObject({ attachment: { id: 'att-1' } });
    expect(reads[1]).toMatchObject({ code: 'AGENT_SESSION_FOREIGN' });
    expect(reads[2]).toEqual(attachment);
    expect(reads[3]).toMatchObject({ code: 'AGENT_SESSION_FOREIGN' });
    await expect(host.readAttachmentMetadata!('att-1')).rejects.toMatchObject({ code: 'AGENT_SESSION_FOREIGN' });

    // Turned off, and released: what a timer of that activation still holds writes and reads nothing.
    await plugins.update('test.agent', { enablement: 'off' });
    await expect(host.updateSession(session.id, { title: 'late' })).rejects.toMatchObject({ code: 'AGENT_HOST_REVOKED' });
    expect(() => host.emit(session.id, { type: 'status', status: { phase: 'idle' } })).toThrow(expect.objectContaining({ code: 'AGENT_HOST_REVOKED' }));
    expect(() => host.view.session(session.id)).toThrow(expect.objectContaining({ code: 'AGENT_HOST_REVOKED' }));
    expect(store.getSession(session.id).title).not.toBe('late');
  });

  it('counts a plugin that is starting as on its way, and stops once it has settled either way', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const plugin = memoryPlugin();
    const activate = plugin.plugin.activate;
    let failing = false;
    plugin.plugin.activate = async (host, scope) => { await gate; if (failing) throw new Error('boom'); return activate(host, scope); };
    const { plugins, service, session } = await build(plugin.plugin);
    // Not evaluated yet: it may still be provided.
    expect(service.backendPending('test.agent')).toBe(true);
    const starting = plugins.update('test.agent', { enablement: 'on' });
    await vi.waitFor(() => expect(service.backendPending('test.agent')).toBe(true));
    release();
    await starting;
    expect(service.backendPending('test.agent')).toBe(false);
    await service.ensure(session);
    // A failed activation is an answer: the work that waited gets the usual reason.
    failing = true;
    await plugins.update('test.agent', { enablement: 'off' });
    await plugins.update('test.agent', { enablement: 'on' });
    expect(service.backendPending('test.agent')).toBe(false);
    await expect(service.ensure(session)).rejects.toMatchObject({ code: 'NATIVE_BACKEND_UNAVAILABLE' });
  });

  it('lets a plugin that keeps the session run state write it', async () => {
    const plugin = memoryPlugin({ ownsSessionObservation: true });
    const { store, plugins, service, session } = await build(plugin.plugin);
    await plugins.update('test.agent', { enablement: 'on' });
    await service.ensure(session);
    await plugin.hosts[0]!.updateSession(session.id, { state: 'failed', error: 'boom' });
    expect(store.getSession(session.id)).toMatchObject({ state: 'failed', error: 'boom' });
  });

  it('refuses a plugin that contributes an Agent its manifest does not declare', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const plugin = memoryPlugin();
    plugin.plugin.manifest.contributes = { agentBackends: [] };
    const { plugins, registry } = await build(plugin.plugin);
    await plugins.update('test.agent', { enablement: 'on' });
    expect(registry.get('test.agent')).toBeUndefined();
    expect((await plugins.descriptors())[0]!.status).toMatchObject({ state: 'unavailable', message: expect.stringContaining('not declared in contributes.agentBackends') });
  });

  it('keeps the fence of a deferred steer open for its one commit, with the run it joins', async () => {
    const committed: unknown[] = [];
    let agent: AgentHost | undefined;
    const backend = { id: 'test.agent', label: 'Memory agent', steer: async (host: AgentHost) => { agent = host; return { deferred: true as const }; } } as unknown as AgentBackend;
    const driver = new PluginBackendDriver(backend, 'test.agent');
    const session = { id: 's', projectId: 'p', kind: 'native', backendId: 'test.agent', mode: 'agent', state: 'idle' };
    const request = {
      session, project: { id: 'p', name: 'p', cwd: '/tmp' }, profile: { id: 'default', backendId: 'test.agent', name: 'Memory', config: {} }, runId: 'run-1', commandId: 'c1',
      input: { text: 'guide', attachmentIds: [], context: [] }, config: {}, target: { nativeSessionId: 'chat', turnId: 'turn' },
      commitDispatchFence: (binding: unknown) => { committed.push(binding); return {} as Run; },
    };
    const host = { getSession: () => session, terminal: {}, withSessionLock: <T>(_id: string, operation: () => Promise<T>) => operation() } as unknown as NativeBackendHost;
    await expect(driver.steer!(host, request as never)).resolves.toEqual({ deferred: true });
    await agent!.commitDispatchFence('run-1', { nativeSessionId: 'chat', nativeTurnId: 'turn', ownerRunId: 'owner', renderedText: 'guide' });
    expect(committed).toEqual([expect.objectContaining({ backendId: 'test.agent', nativeTurnId: 'turn', ownerRunId: 'owner', renderedText: 'guide' })]);
    await expect(agent!.commitDispatchFence('run-1')).rejects.toMatchObject({ code: 'AGENT_RUN_UNKNOWN' });
  });

  it('bridges standing launch/newTopic/compacting and settled deliveries with session ownership checks', async () => {
    const compacted: string[] = [];
    const seenSessions: Array<{ agentMemberId?: string } | undefined> = [];
    const backend = {
      id: 'test.agent',
      label: 'Memory agent',
      send: async (host: AgentHost, req: { context: { session: { id: string; agentMemberId?: string }; project: { id: string; name: string; cwd: string; system?: 'assistant'; agentMemberId?: string } }; runId: string; input: { text: string } }) => {
        expect(host.standing?.launch(req.context.project, req.context.session)).toMatchObject({ systemPromptFile: '/tmp/sys.md' });
        expect(host.standing?.newTopic?.(req.context.session.id, '/new')).toBe(true);
        host.standing?.compacting?.(req.context.session.id);
        expect(() => host.standing?.compacting?.('other-session')).toThrow(/does not belong/);
        await host.commitDispatchFence(req.runId, { slashCommand: true, renderedText: req.input.text });
        return { state: 'settled' as const };
      },
    } as unknown as AgentBackend;
    const driver = new PluginBackendDriver(backend, 'test.agent');
    const session = { id: 's', projectId: 'p', kind: 'native', backendId: 'test.agent', mode: 'agent', state: 'idle', agentMemberId: 'member-pm' };
    const foreign = { id: 'other-session', projectId: 'p', kind: 'native', backendId: 'claude', mode: 'agent', state: 'idle' };
    const project = { id: 'p', name: 'Repo', cwd: '/tmp' };
    const emitted: unknown[] = [];
    const host = {
      getSession: (id: string) => (id === 's' ? session : foreign),
      getProject: () => project,
      emitEvent: (_id: string, event: unknown) => { emitted.push(event); },
      terminal: {},
      withSessionLock: <T>(_id: string, operation: () => Promise<T>) => operation(),
      standing: {
        launch: (proj: { system?: string }, sess?: { agentMemberId?: string }) => {
          seenSessions.push(sess);
          return proj.system === 'assistant' || sess?.agentMemberId === 'member-pm'
            ? { systemPromptFile: '/tmp/sys.md', memoryDir: '/tmp/mem', mcpConfigFiles: [], pluginDirs: [], protectedFiles: [], compactAtTokens: 200_000, instructionFiles: [], skillsDir: '/tmp/skills' }
            : undefined;
        },
        compacting: (id: string) => { compacted.push(id); },
        newTopic: (_id: string, text: string) => text === '/new',
      },
    } as unknown as NativeBackendHost;
    const request = {
      session, project, profile: { id: 'default', backendId: 'test.agent', name: 'Memory', config: {} }, runId: 'run-new', commandId: 'c-new',
      input: { text: '/new', attachmentIds: [], context: [] }, config: {},
      commitDispatchFence: () => ({} as Run),
    };
    await expect(driver.send(host, request as never)).resolves.toEqual({ settled: true });
    expect(seenSessions).toEqual([expect.objectContaining({ agentMemberId: 'member-pm' })]);
    expect(compacted).toEqual(['s']);
    expect(emitted).toEqual([]);
  });

  it('bridges continuationKey, view.projects, and external session hooks for plugin backends', async () => {
    let followed = false;
    let disposed = false;
    const seenProjectIds: string[] = [];
    const backend = {
      id: 'test.agent',
      label: 'Memory agent',
      continuationKey: (profile: { id: string; config: Record<string, unknown> }) => `dir:${String(profile.config.configDir ?? profile.id)}`,
      external: {
        list: async (host: AgentHost) => {
          seenProjectIds.push(...(host.view.projects?.() ?? []).map(item => item.id));
          return [{ nativeSessionId: 'ext-1', cwd: '/repo', title: 'External chat', updatedAt: 1_750_000_000_000, source: 'cli' as const }];
        },
        holder: async (_host: AgentHost, _profile: unknown, nativeSessionId: string) => (nativeSessionId === 'ext-1' ? { pid: 4242, ours: false } : undefined),
        resumeCommand: (session: { nativeSessionId?: string }) => ({ argv: ['mem-cli', '--resume', session.nativeSessionId ?? ''], env: {} }),
        terminalLaunch: async (_host: AgentHost, ctx: { session: { nativeSessionId?: string }; project: { cwd: string } }) => ({
          spec: { command: 'mem-cli', args: ['--resume', ctx.session.nativeSessionId ?? ''], cwd: ctx.project.cwd },
        }),
        follow: () => {
          followed = true;
          return () => { disposed = true; };
        },
      },
    } as unknown as AgentBackend;

    const driver = new PluginBackendDriver(backend, 'test.agent');
    const profile = { id: 'default', backendId: 'test.agent', name: 'Memory', isDefault: true, config: { configDir: '/tmp/mem' } };
    const project = { id: 'p-1', name: 'Repo', cwd: '/repo', createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() };
    const systemProject = { id: 'p-sys', name: 'Assistant', cwd: '/sys', system: 'assistant' as const, createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() };
    const session = { id: 's-1', projectId: 'p-1', kind: 'native', backendId: 'test.agent', mode: 'agent', state: 'idle', nativeSessionId: 'ext-1' };
    const host = {
      getSession: () => session,
      getProject: () => project,
      listProjects: () => [project, systemProject],
      terminal: {},
      withSessionLock: <T>(_id: string, operation: () => Promise<T>) => operation(),
    } as unknown as NativeBackendHost;

    expect(driver.continuationKey?.(profile as never)).toBe('dir:/tmp/mem');
    expect(driver.external).toBeDefined();
    await expect(driver.external!.list!(host, profile as never, { includeNonInteractive: false, limit: 50, signal: new AbortController().signal })).resolves.toEqual([
      expect.objectContaining({ nativeSessionId: 'ext-1', cwd: '/repo', title: 'External chat', source: 'cli' }),
    ]);
    expect(seenProjectIds).toEqual(['p-1']);
    await expect(driver.external!.holder!(host, profile as never, 'ext-1')).resolves.toEqual({ pid: 4242, ours: false });
    expect(driver.external!.resumeCommand!(session as never, profile as never, project)).toEqual({ argv: ['mem-cli', '--resume', 'ext-1'], env: {} });
    await expect(driver.external!.terminalLaunch!(host, session as never, project as never, profile as never)).resolves.toEqual({
      spec: { command: 'mem-cli', args: ['--resume', 'ext-1'], cwd: '/repo' },
    });
    const stop = driver.external!.follow!(host, session as never, profile as never);
    expect(followed).toBe(true);
    stop();
    expect(disposed).toBe(true);
  });

  it('keeps tracked state when terminateRuntime fails and isolates runIdOfMessage / hasCompletedLater by session', async () => {
    let failTerminate = true;
    let capturedHost: AgentHost | undefined;
    const backend = {
      id: 'test.agent',
      label: 'Memory agent',
      observe: (host: AgentHost) => {
        capturedHost = host;
        host.emit('s-1', { type: 'status', status: { phase: 'busy' } });
        return () => undefined;
      },
      terminateRuntime: async () => {
        if (failTerminate) throw new Error('kill failed');
      },
    } as unknown as AgentBackend;

    const driver = new PluginBackendDriver(backend, 'test.agent');
    const session = { id: 's-1', projectId: 'p-1', kind: 'native', backendId: 'test.agent', mode: 'agent', state: 'running', nativeSessionId: 'ns-1' };
    const foreign = { id: 's-other', projectId: 'p-1', kind: 'native', backendId: 'claude', mode: 'agent', state: 'idle', nativeSessionId: 'ns-2' };
    const project = { id: 'p-1', name: 'Repo', cwd: '/repo', createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() };
    const profile = { id: 'default', backendId: 'test.agent', name: 'Memory', isDefault: true, config: {} };
    const r1 = {
      id: 'r-1', sessionId: 's-1', commandId: 'c-1', state: 'running', createdAt: '2026-01-01T00:00:00.000Z',
      native: { backendId: 'test.agent', nativeSessionId: 'ns-1', timings: { dispatchAt: 1_000 } },
    } as unknown as Run;
    const r2 = {
      id: 'r-2', sessionId: 's-1', commandId: 'c-2', state: 'completed', createdAt: '2026-01-01T00:00:02.000Z',
      native: { backendId: 'test.agent', nativeSessionId: 'ns-1', timings: { dispatchAt: 2_000 } },
    } as unknown as Run;
    const rForeign = {
      id: 'r-other', sessionId: 's-other', commandId: 'c-other', state: 'running', createdAt: '2026-01-01T00:00:00.000Z',
      native: { backendId: 'claude', nativeSessionId: 'ns-2', timings: { dispatchAt: 1_000 } },
    } as unknown as Run;
    const host = {
      getSession: (id: string) => (id === 's-1' ? session : foreign),
      getProject: () => project,
      emit: () => undefined,
      findRunIdByNativeMessage: (id: string, msgId: string) => (id === 's-1' && msgId === 'msg-1' ? 'r-1' : 'r-other'),
      getRun: (id: string) => (id === 'r-1' ? r1 : id === 'r-2' ? r2 : rForeign),
      listRuns: (id: string) => (id === 's-1' ? [r1, r2] : [rForeign]),
      terminal: {},
      withSessionLock: <T>(_id: string, operation: () => Promise<T>) => operation(),
    } as unknown as NativeBackendHost;

    const unsubscribe = driver.subscribe(host, session as never, profile as never, () => undefined);
    await Promise.resolve();
    await Promise.resolve();
    expect(driver.status(host, session as never, profile as never)).toEqual({ phase: 'busy' });

    // Cross-session isolation for view.runIdOfMessage and runs.hasCompletedLater.
    expect(capturedHost!.view.runIdOfMessage?.('s-1', 'msg-1')).toBe('r-1');
    expect(capturedHost!.view.runIdOfMessage?.('s-other', 'msg-1')).toBeUndefined();
    await expect(capturedHost!.runs.hasCompletedLater?.('s-1', 'r-1')).resolves.toBe(true);
    await expect(capturedHost!.runs.hasCompletedLater?.('s-1', 'r-other')).resolves.toBe(false);
    await expect(capturedHost!.runs.hasCompletedLater?.('s-other', 'r-other')).rejects.toMatchObject({ code: 'AGENT_SESSION_FOREIGN' });

    // Failed terminateRuntime must preserve tracked driver status; successful terminateRuntime clears it.
    await expect(driver.terminateRuntime!(host, session as never)).rejects.toThrow('kill failed');
    expect(driver.status(host, session as never, profile as never)).toEqual({ phase: 'busy' });

    failTerminate = false;
    await driver.terminateRuntime!(host, session as never);
    expect(driver.status(host, session as never, profile as never)).toEqual({ phase: 'offline' });
    unsubscribe();
  });

  it('forwards AbortSignal to plugin interrupt and aborts screen/surfaceFrame reads inside interact', async () => {
    const controller = new AbortController();
    let seenSignal: AbortSignal | undefined;
    let controlReadError: unknown;
    const backend = {
      id: 'sig-agent',
      label: 'Signal Agent',
      interrupt: async (host: AgentHost, _context: unknown, options?: { signal?: AbortSignal }) => {
        seenSignal = options?.signal;
        await host.terminals.interact('t-1', async control => {
          controller.abort(new Error('soft-stop-aborted'));
          try { await control.screen(); }
          catch (error) { controlReadError = error; }
        });
        return { kind: 'interrupted' };
      },
    } as unknown as AgentBackend;
    const driver = new PluginBackendDriver(backend, 'p.sig');
    const session = { id: 's-1', projectId: 'p-1', kind: 'native', backendId: 'sig-agent', mode: 'agent', terminalId: 't-1' };
    const profile = { id: 'prof-1', backendId: 'sig-agent', name: 'default', isDefault: true, config: {} };
    const terminal = { id: 't-1', projectId: 'p-1', sessionId: 's-1', state: 'running', epoch: 1 };
    const host = {
      getSession: () => session,
      getProject: () => ({ id: 'p-1', name: 'p', cwd: '/tmp' }),
      updateSession: () => session,
      findTerminal: (id: string) => (id === 't-1' ? terminal : undefined),
      terminal: {
        get: () => terminal,
        withInteraction: async (_id: string, task: (control: unknown) => Promise<unknown>) => task({
          screen: async () => 'busy',
          keys: async () => undefined,
          paste: async () => undefined,
        }),
      },
      dataDir: '/tmp',
    } as unknown as NativeBackendHost;

    await driver.interrupt(host, session as never, profile as never, { signal: controller.signal });
    expect(seenSignal).toBe(controller.signal);
    expect(controlReadError).toBeInstanceOf(Error);
    expect((controlReadError as Error).message).toBe('soft-stop-aborted');
  });
});
