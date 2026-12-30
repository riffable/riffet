import { afterEach, describe, it, expect, vi } from 'vitest';
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { CLIENT_FEATURES_HEADER, SESSION_REFERENCE_BUDGET } from '../../../packages/contracts/src/index.js';
import { resolveNativeSessionInput } from './native/session-input.js';
import type { NativeWorkbenchEvent } from '../../../packages/contracts/src/index.js';
import { Store } from './store.js';
import { NativeEventLog } from './journal/native-log.js';
import { SessionReferenceService } from './context-references/service.js';
import { seedNativeRun, seedRun } from './store/testing.js';
import { createAppHarness } from '../../../tests/helpers/app-harness.js';

const { boot, cleanup } = createAppHarness();
afterEach(cleanup);

describe('pi compatibility for clients that did not negotiate pi-agent', () => {
  function client(app: FastifyInstance, cookie: string, csrf: string) {
    return (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: unknown, features?: string) => app.inject({
      method, url,
      headers: { host: '127.0.0.1:4317', cookie, 'x-csrf-token': csrf, ...(features ? { [CLIENT_FEATURES_HEADER]: features } : {}) },
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
  }

  it('persists an Antigravity provider and probes Gemini with isolated private credentials', async () => {
    const { app, cookie, csrf, stateDir } = await boot();
    const ask = client(app, cookie, csrf);
    const endpoint = 'https://agy-provider.example';
    const saved = await ask('POST', '/api/backends/antigravity/profiles', {
      id: 'gemini', name: 'Gemini', apiEndpoint: endpoint, apiProtocol: 'google-generative-ai', apiKey: 'agy-private-test-key',
    }, 'antigravity-agent');
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json().profiles.find((profile: { id: string }) => profile.id === 'gemini')).toMatchObject({ apiProtocol: 'google-generative-ai', hasApiKey: true });
    expect(saved.body).not.toContain('agy-private-test-key');
    const persisted = JSON.parse(await readFile(join(stateDir, 'native-backend-profiles.json'), 'utf8'));
    expect(persisted.antigravity[0]).toMatchObject({ apiProtocol: 'google-generative-ai', apiKey: 'agy-private-test-key' });
    expect((await ask('PATCH', '/api/backends/antigravity/profiles/gemini', { name: 'Renamed' }, 'antigravity-agent')).statusCode).toBe(200);
    for (const apiProtocol of ['openai-completions', 'openai-responses', 'anthropic-messages', 'unknown']) {
      expect((await ask('PATCH', '/api/backends/antigravity/profiles/gemini', { apiProtocol }, 'antigravity-agent')).statusCode).toBe(400);
    }
    expect((await ask('PATCH', '/api/backends/antigravity/profiles/gemini', { configDir: '/tmp/arbitrary-agy-root' }, 'antigravity-agent')).statusCode).toBe(400);
    const seen: Array<{ url: string; key: string | null; authorization: string | null }> = [];
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
      const headers = new Headers(options?.headers);
      seen.push({ url: String(url), key: headers.get('x-goog-api-key'), authorization: headers.get('authorization') });
      return new Response(JSON.stringify({ models: [
        { name: 'models/gemini-3.8-flash', displayName: 'Flash', supportedGenerationMethods: ['generateContent'], inputTokenLimit: 1048576 },
        { name: 'models/embedding', supportedGenerationMethods: ['embedContent'] },
      ] }), { headers: { 'content-type': 'application/json' } });
    });
    try {
      const probe = { apiEndpoint: endpoint, profileId: 'gemini' };
      const detected = await ask('POST', '/api/backends/antigravity/model-probe', probe, 'antigravity-agent');
      expect(detected.statusCode, detected.body).toBe(200);
      expect(detected.json().models).toEqual([expect.objectContaining({ value: 'gemini-3.8-flash' })]);
      expect(seen).toEqual([{ url: `${endpoint}/v1beta/models`, key: 'agy-private-test-key', authorization: null }]);
      expect((await ask('POST', '/api/backends/antigravity/model-probe', { ...probe, apiProtocol: 'openai-completions' }, 'antigravity-agent')).statusCode).toBe(400);
      expect(seen).toHaveLength(1);
      expect((await ask('POST', '/api/backends/antigravity/model-probe', { ...probe, apiKey: 'replacement-key' }, 'antigravity-agent')).statusCode).toBe(200);
      expect(seen.at(-1)?.key).toBe('replacement-key');
      expect((await ask('POST', '/api/backends/antigravity/model-probe', { ...probe, apiKey: '' }, 'antigravity-agent')).statusCode).toBe(200);
      expect(seen.at(-1)?.key).toBeNull();
      fetcher.mockRejectedValueOnce(new Error('failed with agy-private-test-key'));
      const failed = await ask('POST', '/api/backends/antigravity/model-probe', probe, 'antigravity-agent');
      expect(failed.statusCode).toBe(400);
      expect(failed.body).not.toContain('agy-private-test-key');
    } finally { fetcher.mockRestore(); }
    const cleared = await ask('PATCH', '/api/backends/antigravity/profiles/gemini', { apiProtocol: null, apiKey: null, apiEndpoint: '' }, 'antigravity-agent');
    expect(cleared.statusCode, cleared.body).toBe(200);
    const profile = cleared.json().profiles.find((profile: { id: string }) => profile.id === 'gemini');
    expect(profile).not.toHaveProperty('apiProtocol');
    expect(profile.hasApiKey).toBe(false);
  });

  it('persists a pi provider protocol and private credentials, and rejects unsupported protocols', async () => {
    const { app, cookie, csrf, stateDir } = await boot();
    const ask = client(app, cookie, csrf);
    for (const apiProtocol of ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai']) {
      const saved = await ask('PATCH', '/api/backends/pi/profiles/local', {
        apiEndpoint: 'https://provider.example/v1', apiProtocol, apiKey: 'pi-private-test-key',
        defaultModel: 'mock', modelInputModalities: { mock: ['text', 'image'] }, modelContextWindows: { mock: 32768 },
      }, 'pi-agent');
      expect(saved.statusCode).toBe(200);
      expect(saved.json().profiles.find((profile: { id: string }) => profile.id === 'local')).toMatchObject({ apiProtocol, hasApiKey: true });
      expect(saved.body).not.toContain('pi-private-test-key');
      const persisted = JSON.parse(await readFile(join(stateDir, 'native-backend-profiles.json'), 'utf8'));
      expect(persisted.pi[0]).toMatchObject({ apiProtocol, apiKey: 'pi-private-test-key' });
    }
    expect((await ask('PATCH', '/api/backends/pi/profiles/local', { apiProtocol: 'unknown' }, 'pi-agent')).statusCode).toBe(400);
    expect((await ask('PATCH', '/api/backends/codex/profiles/local', { apiProtocol: 'openai-completions' }, 'pi-agent')).statusCode).toBe(400);
    const cleared = await ask('PATCH', '/api/backends/pi/profiles/local', { apiProtocol: null, apiKey: null }, 'pi-agent');
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json().profiles[0]).not.toHaveProperty('apiProtocol');
    expect(cleared.json().profiles[0].hasApiKey).toBe(false);
  });

  it('discovers a newly installed agent in a non-default profile on the next picker read', async () => {
    const { app, cookie, csrf, stateDir } = await boot();
    const ask = client(app, cookie, csrf);
    const executable = join(stateDir, 'new-pi');
    expect((await ask('PATCH', '/api/backends/pi/profiles/local', { executable: join(stateDir, 'missing-pi') }, 'pi-agent')).statusCode).toBe(200);
    expect((await ask('POST', '/api/backends/pi/profiles', { id: 'other', name: 'Other', executable, enabledModels: [] }, 'pi-agent')).statusCode).toBe(200);
    const read = async () => {
      const response = await ask('GET', '/api/backends?recheckMissing=1', undefined, 'pi-agent');
      expect(response.statusCode).toBe(200);
      return response.json().find((entry: { backendId: string }) => entry.backendId === 'pi');
    };
    expect(await read()).toMatchObject({ cliMissing: true });
    // An installed CLI can still be incompatible. The picker should show it either way.
    await writeFile(executable, '#!/bin/sh\necho 0.1.0\n', { mode: 0o755 });
    const present = await read();
    expect(present.available).toBe(false);
    expect(present.cliMissing).toBeUndefined();
    await writeFile(executable, '#!/bin/sh\necho "1.4.0 --extension <path> --session-id <id>"\n');
    const profile = await ask('GET', '/api/backends/pi/catalog?scope=global&profileId=other', undefined, 'pi-agent,projectless-tasks');
    expect(profile.json()).toMatchObject({ available: true, models: [] });
  });

  it('hides pi from bootstrap, lists, settings and direct reads until a client negotiates pi-agent', async () => {
    const { app, cookie, csrf, projectDir, store } = await boot({ defaultBackendId: 'pi', nativeBackendDefaults: { pi: { model: 'pi-model' } } });
    const ask = client(app, cookie, csrf);
    const project = store.createProject(projectDir, 'pi-compat');
    const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'pi', title: 'Pi conversation' });

    const bootstrap = await ask('GET', '/api/bootstrap');
    expect(bootstrap.json().sessions.map((item: { id: string }) => item.id)).not.toContain(session.id);
    expect(bootstrap.json().settings.defaultBackendId).toBe('claude');
    expect(bootstrap.json().settings).not.toHaveProperty('nativeBackendDefaults');
    expect((await ask('GET', '/api/sessions')).json().map((item: { id: string }) => item.id)).not.toContain(session.id);
    expect((await ask('GET', '/api/backends')).json().some((item: { backendId: string }) => item.backendId === 'pi')).toBe(false);
    expect((await ask('GET', '/api/settings')).json()).toMatchObject({ defaultBackendId: 'claude' });
    expect((await ask('GET', '/api/settings')).json()).not.toHaveProperty('nativeBackendDefaults');
    expect((await ask('GET', `/api/sessions/${session.id}/events`)).statusCode).toBe(404);
    expect((await ask('GET', `/api/v3/sessions/${session.id}/timeline/changes`)).statusCode).toBe(404);

    const negotiated = await ask('GET', '/api/bootstrap', undefined, 'pi-agent');
    expect(negotiated.json().sessions.map((item: { id: string }) => item.id)).toContain(session.id);
    expect(negotiated.json().settings.defaultBackendId).toBe('pi');
    expect(negotiated.json().settings.nativeBackendDefaults.pi).toEqual({ model: 'pi-model' });
    expect((await ask('GET', '/api/backends', undefined, 'pi-agent')).json().some((item: { backendId: string }) => item.backendId === 'pi')).toBe(true);
    expect((await ask('GET', `/api/sessions/${session.id}/events`, undefined, 'pi-agent')).statusCode).toBe(200);
    expect((await ask('GET', `/api/v3/sessions/${session.id}/timeline/changes`, undefined, 'pi-agent')).statusCode).toBe(200);
  });

  it('creates an old client conversation on a compatible backend when the saved default is pi, and rejects an explicit pi request', async () => {
    const { app, cookie, csrf, projectDir } = await boot({ defaultBackendId: 'pi' });
    const ask = client(app, cookie, csrf);
    const projectId = (await ask('POST', '/api/projects', { cwd: projectDir, name: 'pi-default' })).json().id;
    const input = { projectId, kind: 'native' as const };

    const created = await ask('POST', '/api/sessions', input);
    expect(created.statusCode).toBe(200);
    expect(created.json().backendId).toBe('claude');
    const rejected = await ask('POST', '/api/sessions', { ...input, backendId: 'pi' });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json().error.code).toBe('INVALID_BACKEND');

    const negotiated = await ask('POST', '/api/sessions', input, 'pi-agent');
    expect(negotiated.statusCode).toBe(200);
    expect(negotiated.json().backendId).toBe('pi');
    const explicit = await ask('POST', '/api/sessions', { ...input, backendId: 'pi' }, 'pi-agent');
    expect(explicit.statusCode).toBe(200);
    expect(explicit.json().backendId).toBe('pi');
  });

  it('trusts internal session creation without request headers while an explicit empty header set falls back', async () => {
    const { projectDir, store, settings, nativeBackends } = await boot({ defaultBackendId: 'pi' });
    const project = store.createProject(projectDir, 'pi-internal');
    const deps = { store, settings, nativeBackends };

    const internal = await resolveNativeSessionInput(deps, { projectId: project.id });
    expect(internal.backendId).toBe('pi');
    const request = await resolveNativeSessionInput(deps, { projectId: project.id }, {});
    expect(request.backendId).toBe('claude');
    await expect(resolveNativeSessionInput(deps, { projectId: project.id, backendId: 'pi' }, {})).rejects.toMatchObject({ code: 'INVALID_BACKEND' });
  });

  it('preserves hidden pi defaults when an older client saves visible settings', async () => {
    const { call, stateDir, settings } = await boot({ defaultBackendId: 'pi', nativeBackendDefaults: { pi: { model: 'pi-model', approval: 'read-only' }, cursor: { model: 'cursor-model' } } });
    // The older client read the fallback (Claude here, no CLI is installed) and saves it back.
    const savedDefault = await call('PATCH', '/api/settings', { defaultBackendId: 'claude' });
    expect(savedDefault.statusCode).toBe(200);
    expect(savedDefault.json().defaultBackendId).toBe('claude');
    expect(settings.getSettings().defaultBackendId).toBe('pi');
    expect(JSON.parse(await readFile(join(stateDir, 'settings.json'), 'utf8')).defaultBackendId).toBe('pi');

    const savedDefaults = await call('PATCH', '/api/settings', { nativeBackendDefaults: { cursor: { model: 'cursor-next' } } });
    expect(savedDefaults.statusCode).toBe(200);
    expect(savedDefaults.json().nativeBackendDefaults).toEqual({ cursor: { model: 'cursor-next' } });
    expect(settings.getSettings().nativeBackendDefaults).toEqual({ pi: { model: 'pi-model', approval: 'read-only' }, cursor: { model: 'cursor-next' } });

    const explicitDefault = await call('PATCH', '/api/settings', { defaultBackendId: 'pi' });
    expect(explicitDefault.statusCode).toBe(400);
    expect(explicitDefault.json().error.code).toBe('INVALID_BACKEND');
    const explicitDefaults = await call('PATCH', '/api/settings', { nativeBackendDefaults: { pi: { model: 'new-model' } } });
    expect(explicitDefaults.statusCode).toBe(400);
    expect(explicitDefaults.json().error.code).toBe('INVALID_BACKEND');
    const cleared = await call('PATCH', '/api/settings', { nativeBackendDefaults: null });
    expect(cleared.statusCode).toBe(400);
    expect(cleared.json().error.code).toBe('INVALID_SETTINGS');
    const auxiliary = await call('PATCH', '/api/settings', { auxiliaryModels: { title: { backendId: 'pi', profileId: 'default', model: 'pi-model' } } });
    expect(auxiliary.statusCode).toBe(400);
    expect(auxiliary.json().error.code).toBe('INVALID_BACKEND');
  });

});

describe('app route surface after ACP removal', () => {
  it('captures a small reference through a large mixed native row and falls back to projected journal content', async () => {
    const { app, cookie, csrf, store, projectDir, stateDir, nativeBackends, dispatch, contextReferences } = await boot();
    const kick = vi.spyOn(dispatch, 'kick').mockImplementation(() => undefined);
    const available = vi.spyOn(nativeBackends, 'assertAvailable').mockImplementation(() => undefined);
    const capability = vi.spyOn(nativeBackends, 'assertSessionReferences').mockResolvedValue();
    const project = store.createProject(projectDir, 'Reference projection');
    const nativeSessionId = randomUUID();
    const source = store.createSession({ projectId: project.id, kind: 'native', backendId: 'codex', nativeSessionId });
    const recipient = store.createSession({ projectId: project.id, kind: 'native', backendId: 'codex' });
    const previousCodexHome = process.env.CODEX_HOME;
    const codexHome = join(stateDir, 'reference-codex');
    process.env.CODEX_HOME = codexHome;
    const directory = join(codexHome, 'sessions', '2026', '12', '01');
    const file = join(directory, `rollout-media-${nativeSessionId}.jsonl`);
    const headers = { host: '127.0.0.1:4317', cookie, 'x-csrf-token': csrf, [CLIENT_FEATURES_HEADER]: 'session-references-v1' };
    const send = (commandId: string) => app.inject({ method: 'POST', url: `/api/sessions/${recipient.id}/native/send`, headers,
      payload: { commandId, text: 'Refer to the source', references: [{ kind: 'session', sessionId: source.id }] } });
    const captured = (response: Awaited<ReturnType<typeof send>>) => {
      expect(response.statusCode, response.body).toBe(202);
      const run = store.getRun(response.json().id);
      return contextReferences.snapshot(recipient.id, run.native!.contextSnapshots![0]!.snapshotRef);
    };
    try {
      await mkdir(directory, { recursive: true });
      const handle = await open(file, 'w');
      try {
        await handle.write(`${JSON.stringify({ type: 'session_meta', payload: { id: nativeSessionId } })}\n`);
        await handle.write('{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_image","image_url":"data:image/png;base64,');
        const chunk = Buffer.alloc(SESSION_REFERENCE_BUDGET.messageBytes, 'A');
        for (let remaining = SESSION_REFERENCE_BUDGET.scanBytes; remaining > 0; remaining -= chunk.length) await handle.write(chunk);
        await handle.write(`"},{"type":"input_text","text":${JSON.stringify('看图说话 📷，保留引号 " 和换行\n。')}}]}}\n`);
        await handle.write('{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Saved answer after image"}]}}\n');
        await handle.write('{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Uncommitted answer"}]}}');
      } finally { await handle.close(); }
      const native = captured(await send('media-native'));
      expect(native.source.coverage.source).toBe('native');
      expect(native.messages.map(message => message.text)).toEqual(['看图说话 📷，保留引号 " 和换行\n。', 'Saved answer after image']);

      const oversizedRow = JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant',
        content: [{ type: 'output_text', text: 'x'.repeat(SESSION_REFERENCE_BUDGET.snapshotBytes + 1) }] } });
      await writeFile(file, oversizedRow + '\n');
      const oversized = await send('oversized-native-text');
      expect(oversized.json().error.code).toBe('SESSION_REFERENCE_TOO_LARGE');
      const sourceRun = store.acceptNativeRun(source.id, 'large-confirmed-run', { text: 'Original saved prompt', attachmentIds: [], context: [] }, { mode: 'agent' });
      seedRun(store, sourceRun.id, { native: { ...sourceRun.native!, delivery: 'observed', timings: { observedAt: Date.now() - 1000 },
        renderedText: 'x'.repeat(SESSION_REFERENCE_BUDGET.snapshotBytes + 1) }, state: 'running' });
      const log = new NativeEventLog(store.journal, source.id);
      log.assign({ sessionId: source.id, nativeId: 'journal-message', sequence: 1, type: 'agent_message_chunk', createdAt: new Date().toISOString(),
        data: { content: { text: 'Saved journal answer' }, attachments: [{ name: 'preview.png', type: 'image', data: 'A'.repeat(SESSION_REFERENCE_BUDGET.snapshotBytes + 1) }] } });
      const hidden = { sessionId: source.id, nativeId: 'hidden-journal', sequence: 2, type: 'agent_message_chunk', createdAt: new Date().toISOString(),
        data: { content: { text: 'x'.repeat(SESSION_REFERENCE_BUDGET.snapshotBytes + 1) }, hidden: true } };
      log.assign(hidden);
      // A legacy inline raw blob can exceed the serialized snapshot budget even when the saved prompt is short.
      const echo = { ...hidden, nativeId: 'echo-journal', type: 'user_message_chunk', data: { content: hidden.data.content, commandId: sourceRun.commandId } };
      log.assign(echo);
      const row = store.journal.db.prepare('SELECT blob_ref FROM journal_events WHERE session_id=? AND native_id=?').get(source.id, echo.nativeId) as { blob_ref: string };
      const raw = store.journal.getBlob(row.blob_ref)!;
      store.journal.db.prepare("UPDATE blobs SET external=0,codec='raw',stored_size=?,bytes=? WHERE hash=?").run(raw.length, raw, row.blob_ref);
      const journal = captured(await send('media-journal'));
      expect(journal.source.coverage.source).toBe('journal');
      expect(journal.messages.map(message => message.text)).toEqual(['Saved journal answer', 'Original saved prompt']);
      expect(journal.messages[0]?.attachments).toEqual([{ name: 'preview.png', type: 'image' }]);
    } finally {
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previousCodexHome;
      kick.mockRestore(); available.mockRestore(); capability.mockRestore();
    }
  });

  it('freezes session references across retries, queue conversion, restart and journal rebuild', async () => {
    const { app, cookie, csrf, store, projectDir, stateDir, nativeBackends, dispatch, contextReferences } = await boot();
    const kick = vi.spyOn(dispatch, 'kick').mockImplementation(() => undefined);
    const available = vi.spyOn(nativeBackends, 'assertAvailable').mockImplementation(() => undefined);
    const capability = vi.spyOn(nativeBackends, 'assertSessionReferences').mockResolvedValue();
    const project = store.createProject(projectDir, 'References');
    const source = store.createSession({ projectId: project.id, kind: 'native', backendId: 'cursor', title: 'Database decisions' });
    const recipient = store.createSession({ projectId: project.id, kind: 'native', backendId: 'cursor', nativeSessionId: 'native-receiver', title: 'Implementation' });
    const log = new NativeEventLog(store.journal, source.id);
    const event = (id: string, type: string, text: string, turn = 'turn-1'): NativeWorkbenchEvent => ({ sessionId: source.id, nativeId: id, nativeTurnId: turn, sequence: 1, type, createdAt: new Date().toISOString(), data: { content: { type: 'text', text } } });
    log.assign(event('question', 'user_message_chunk', 'Choose a database'));
    log.assign(event('answer', 'agent_message_chunk', 'Use SQLite because this is a local workbench.'));
    log.assignDraft('unfinished', event('unfinished', 'agent_message_chunk', 'A mutable draft must not be copied'));
    const headers = { host: '127.0.0.1:4317', cookie, 'x-csrf-token': csrf, [CLIENT_FEATURES_HEADER]: 'session-references-v1' };
    const post = (url: string, payload: object) => app.inject({ method: 'POST', url, headers, payload });
    const request = { commandId: 'reference-first', text: 'Review the decision', references: [{ kind: 'session', sessionId: source.id }] };
    try {
      const [a, b] = await Promise.all([post(`/api/sessions/${recipient.id}/native/send`, request), post(`/api/sessions/${recipient.id}/native/send`, request)]);
      expect(a.statusCode, a.body).toBe(202);
      expect(b.json().id).toBe(a.json().id);
      const run = store.getRun(a.json().id), ref = run.native!.contextSnapshots![0]!;
      expect(run.native!.replaceInput).toBe(true);
      expect(run.native!.input.references).toEqual(request.references);
      expect(ref).not.toHaveProperty('messages');
      expect(ref).not.toHaveProperty('bytes');
      const snapshot = contextReferences.snapshot(recipient.id, ref.snapshotRef);
      expect(snapshot.messages.map(message => message.text)).toEqual(['Choose a database', 'Use SQLite because this is a local workbench.']);
      expect(store.journal.sessionBlob(source.id, ref.snapshotRef)).toBeUndefined();
      expect(() => contextReferences.readForAgent(recipient.id, ref.snapshotRef)).toThrow();
      seedRun(store, run.id,{state:'running',native:{...run.native!,delivery:'observed',renderedText:'delivered reference'}});
      expect(contextReferences.readForAgent(recipient.id, ref.snapshotRef,0,1)).toMatchObject({messages:[{role:'user'}],next:1});
      seedRun(store, run.id,{state:'interrupted',native:{...run.native!,delivery:'cancelled',renderedText:'delivered reference',nativeMessageId:'confirmed-input'}});
      expect(contextReferences.readForAgent(recipient.id, ref.snapshotRef,0,1)).toMatchObject({messages:[{role:'user'}],next:1});
      seedRun(store, run.id,{state:'failed',native:{...run.native!,delivery:'failed',renderedText:'prepared but not delivered'}});
      expect(() => contextReferences.readForAgent(recipient.id, ref.snapshotRef)).toThrow();
      expect(() => contextReferences.readForAgent(source.id, ref.snapshotRef)).toThrow();
      seedRun(store, run.id,{state:'queued',native:run.native});
      const rendered = await contextReferences.render(run);
      expect(rendered.text).toContain(contextReferences.path(recipient.id, ref.snapshotRef));
      expect(await readFile(contextReferences.path(recipient.id, ref.snapshotRef), 'utf8')).toContain('Use SQLite');
      expect(run.prompt).toBe(request.text);
      store.journal.rebuild(recipient.id); store.journal.sweepBlobs();
      await rm(contextReferences.path(recipient.id, ref.snapshotRef));
      const reopened = new Store(join(stateDir, 'workbench.db'));
      try {
        const recovered = new SessionReferenceService(reopened, stateDir);
        expect(recovered.snapshot(recipient.id, ref.snapshotRef).messages).toEqual(snapshot.messages);
        await recovered.render(reopened.getRun(run.id));
      } finally { reopened.close(); }
      await contextReferences.render(store.getRun(run.id));
      expect(await readFile(contextReferences.path(recipient.id, ref.snapshotRef), 'utf8')).toContain('Use SQLite');
      const steered = store.steerQueuedNativeRun(recipient.id, run.id, 'reference-steer', { nativeSessionId: 'native-receiver', turnId: 'running-turn' }, { mode: 'agent' });
      expect(steered.native!.contextSnapshots).toEqual(run.native!.contextSnapshots);
      log.assign(event('revised', 'agent_message_chunk', 'Later revision: use a remote database.', 'turn-2'));
      const interruptInput = { text: 'replacement', attachmentIds: [], context: [], references: request.references as never };
      const preparedStop = await contextReferences.prepareInterrupt(recipient.id, 'frozen-stop', interruptInput);
      log.assign(event('after-stop-prepared', 'agent_message_chunk', 'This revision comes after the prepared Stop.', 'turn-2'));
      const stopStore = new Store(join(stateDir, 'workbench.db'));
      try {
        const afterRestart = new SessionReferenceService(stopStore, stateDir);
        const retryStop = await afterRestart.prepareInterrupt(recipient.id, 'frozen-stop', interruptInput);
        expect(retryStop.map(item => item.metadata)).toEqual(preparedStop.map(item => item.metadata));
        expect(afterRestart.snapshot(recipient.id, retryStop[0]!.metadata.snapshotRef).messages.some(message => message.text.startsWith('This revision'))).toBe(false);
      } finally { stopStore.close(); }
      log.assign({ ...event('hidden-prompt', 'user_message_chunk', 'Private internal input'), data: { hidden: true, content: { type: 'text', text: 'Private internal input' } } });
      const originalPrompt = 'Follow up with the exact wording';
      const exact = store.acceptNativeRun(source.id, 'source-exact', { text: originalPrompt, attachmentIds: [], context: [] }, { mode: 'agent' });
      seedNativeRun(store, exact.id, ['queued'], { delivery: 'observed', nativeMessageId: 'exact-original-id' }, { state: 'running' });
      log.assign({ ...event('exact-new-id', 'user_message_chunk', `${originalPrompt}\n\nInjected references`), nativeAliases: ['exact-original-id'] });
      log.assign({ ...event('queue-receipt', 'native_input_receipt', 'Unrelated queue input'), runId: exact.id });
      const compacted = store.acceptNativeRun(source.id, 'source-compacted', { text: 'Persisted request before compaction', attachmentIds: [], context: [] }, { mode: 'agent' });
      seedNativeRun(store, compacted.id, ['queued'], { delivery: 'observed', nativeMessageId: 'compacted-input', nativeTurnId: 'compacted-turn' }, { state: 'running' });
      const compactedSteer = store.acceptNativeRun(source.id, 'source-compacted-steer', { text: 'Later correction before compaction', attachmentIds: [], context: [] }, { mode: 'agent' });
      seedNativeRun(store, compactedSteer.id, ['queued'], { delivery: 'observed', nativeMessageId: 'compacted-steer', nativeTurnId: 'compacted-turn', intent: 'steer' }, { state: 'running' });
      log.assign(event('compacted-answer', 'agent_message_chunk', 'The compacted turn answer', 'compacted-turn'));
      store.acceptNativeRun(source.id, 'source-not-delivered', { text: 'This request is still queued', attachmentIds: [], context: [] }, { mode: 'agent' });
      const later = await post(`/api/sessions/${recipient.id}/native/send`, { ...request, commandId: 'reference-later' });
      expect(later.statusCode, later.body).toBe(202);
      expect(later.json().native.contextSnapshots[0].snapshotRef).not.toBe(ref.snapshotRef);
      const laterTexts = contextReferences.snapshot(recipient.id, later.json().native.contextSnapshots[0].snapshotRef).messages.map(message => message.text);
      expect(laterTexts).not.toContain('Private internal input');
      expect(laterTexts).toContain(originalPrompt);
      expect(laterTexts).not.toContain(`${originalPrompt}\n\nInjected references`);
      expect(laterTexts).toContain('Unrelated queue input');
      expect(laterTexts.filter(text => text === originalPrompt)).toHaveLength(1);
      expect(laterTexts.slice(laterTexts.indexOf('The compacted turn answer') - 2, laterTexts.indexOf('The compacted turn answer'))).toEqual(['Persisted request before compaction', 'Later correction before compaction']);
      expect(laterTexts).not.toContain('This request is still queued');
      // Native history uses the same original-input mapping and supplementation as the journal.
      store.updateSession(source.id, { nativeSessionId: 'native-source' });
      const nativeReader = vi.spyOn(nativeBackends, 'contextTranscript').mockResolvedValue([
        { ...event('native-alias', 'user_message_chunk', 'Injected references'), nativeAliases: ['exact-original-id'] },
        event('native-compacted-answer', 'agent_message_chunk', 'The native compacted answer', 'compacted-turn'),
      ]);
      const nativePrepared = await contextReferences.prepare(recipient.id, { text: 'native', attachmentIds: [], context: [], references: request.references as never });
      const nativeSnapshot = JSON.parse(nativePrepared[0]!.bytes!.toString());
      expect(nativeSnapshot.messages.map((message: { text: string }) => message.text)).toEqual([originalPrompt, 'Persisted request before compaction', 'Later correction before compaction', 'The native compacted answer']);
      expect(nativeSnapshot.source.coverage).toMatchObject({ source: 'native', completeness: 'partial' });
      nativeReader.mockRestore();
      store.updateSession(source.id, { nativeSessionId: undefined });
      // MCP returns every character of a large message through bounded continuations.
      const longText = '长段😀'.repeat(35_000);
      log.assign(event('large-readable', 'agent_message_chunk', longText));
      const longRun = (await post(`/api/sessions/${recipient.id}/native/send`, { ...request, commandId: 'reference-paged' })).json();
      seedRun(store, longRun.id, { state: 'running', native: { ...longRun.native, delivery: 'observed', renderedText: 'delivered reference' } });
      let start = 0, offset = 0, recovered = '';
      do {
        const page = contextReferences.readForAgent(recipient.id, longRun.native.contextSnapshots[0].snapshotRef, start, 20, '长段', offset) as { messages: Array<{ text: string }>; next?: number; nextOffset?: number };
        expect(page.messages.reduce((sum, message) => sum + Buffer.byteLength(message.text), 0)).toBeLessThanOrEqual(128 * 1024);
        recovered += page.messages.map(message => message.text).join('');
        if (page.next === undefined) break;
        start = page.next; offset = page.nextOffset ?? 0;
      } while (true);
      expect(recovered).toBe(longText);
      expect(contextReferences.snapshot(recipient.id, ref.snapshotRef).messages).toHaveLength(2);
      store.journal.drop(source.id);
      const retried = await post(`/api/sessions/${recipient.id}/native/send`, request);
      expect(retried.statusCode).toBe(202);
      expect(retried.json().native.contextSnapshots[0].snapshotRef).toBe(ref.snapshotRef);
      const restored = await post(`/api/sessions/${recipient.id}/native/send`, { ...request, commandId: 'reference-restored', references: [{ ...request.references[0], fromRunId: run.id }] });
      expect(restored.statusCode, restored.body).toBe(202);
      expect(restored.json().native.contextSnapshots[0].snapshotRef).toBe(ref.snapshotRef);
      const foreign = store.createSession({ projectId: project.id, kind: 'native', backendId: 'cursor' });
      expect((await post(`/api/sessions/${foreign.id}/native/send`, { ...request, commandId: 'foreign-reference', references: [{ ...request.references[0], fromRunId: run.id }] })).statusCode).toBe(409);
      expect((await post(`/api/sessions/${recipient.id}/native/send`, { ...request, references: [] })).json().error.code).toBe('COMMAND_ID_CONFLICT');
      const unnegotiated = await app.inject({ method: 'POST', url: `/api/sessions/${recipient.id}/native/send`, headers: { host: headers.host, cookie, 'x-csrf-token': csrf }, payload: { ...request, commandId: 'reference-old-client' } });
      expect(unnegotiated.json().error.code).toBe('SESSION_REFERENCES_UNSUPPORTED');
      // Capture refuses an oversized message before a Stop or a new Run is accepted.
      log.assign(event('too-large', 'agent_message_chunk', 'x'.repeat(1024 * 1024 + 1)));
      const interrupted = vi.spyOn(dispatch, 'interruptAndSend');
      const oversized = await post(`/api/sessions/${recipient.id}/native/interrupt-and-send`, { ...request, commandId: 'reference-large', stop: { requestId: 'reference-stop', nativeSessionId: 'native-receiver' } });
      expect(oversized.json().error.code).toBe('SESSION_REFERENCE_TOO_LARGE');
      expect(interrupted).not.toHaveBeenCalled();
      expect(store.findRunByCommand(recipient.id, 'reference-large')).toBeUndefined();
      interrupted.mockRestore();
    } finally { kick.mockRestore(); available.mockRestore(); capability.mockRestore(); }
  });

  it('runs a native side chat on the parent profile with its original model options and isolated history', async () => {
    const { app, cookie, csrf, store, projectDir, stateDir, nativeBackends } = await boot();
    const driver = nativeBackends.registry.require('pi');
    const stream = vi.spyOn(driver, 'streamDiscussion').mockImplementation(async (_host, _profile, request) => {
      request.onDelta('Native answer');
    });
    const shortName = 'm'.repeat(200 - 'first/[thinking=high]'.length);
    const qualified = `first/${shortName}`;
    const catalog = vi.spyOn(driver, 'listModels').mockResolvedValue([
      { value: qualified, name: 'Model', configOptions: [] },
      { value: 'second/other', name: 'Other', configOptions: [] },
    ]);
    const headers = { host: '127.0.0.1:4317', cookie, 'x-csrf-token': csrf, [CLIENT_FEATURES_HEADER]: 'quick-chat,pi-agent' };
    const model = qualified + '[thinking=high]';
    const project = store.createProject(projectDir, 'Native discussion');
    const attachment = { hook: 'example.provider', id: 'private-route-id' };
    const profile = nativeBackends.catalog.validateProfile('pi');
    const parent = store.createSession({ projectId: project.id, kind: 'native', backendId: 'pi', backendProfileId: profile.id, model: shortName });
    const original = store.acceptNativeRun(parent.id, 'original', { text: 'Question', attachmentIds: [], context: [] }, { mode: 'agent', model: shortName });
    seedRun(store, original.id, { state: 'completed', native: { ...original.native!, delivery: 'observed', resolvedConfig: { mode: 'agent', model } } });
    store.updateSession(parent.id, { nativeRuntime: { address: 'local', fingerprint: 'parent', attachment } });
    const log = new NativeEventLog(store.journal, parent.id);
    log.assign({ sessionId: parent.id, nativeId: 'answer', sequence: 1, type: 'agent_message_chunk', createdAt: new Date().toISOString(),
      data: { content: { type: 'text', text: 'Original answer' } } });
    const path = `/api/sessions/${parent.id}/discussions`;
    const body = { clientSessionId: 'native-side-chat', commandId: 'first-question', text: 'Why?', anchor: { messageId: 'answer' }, quote: { exact: 'Original answer', prefix: '', suffix: '' } };
    try {
      const models = (await app.inject({ method: 'GET', url: path + '/models', headers })).json();
      expect(models.model).toBe(`pi:${profile.id}:${model}`);
      expect(models.models.map((entry: { value: string }) => entry.value)).toEqual([`pi:${profile.id}:${qualified}`]);
      const other = `pi:${profile.id}:second/other`;
      const denied = await app.inject({ method: 'POST', url: path, headers, payload: { ...body, clientSessionId: 'rejected-side-chat', commandId: 'rejected-question', model: other } });
      expect(denied.json().error.code).toBe('DISCUSSION_PROVIDER_UNAVAILABLE');
      const started = await app.inject({ method: 'POST', url: path, headers, payload: { ...body, model: models.model } });
      expect(started.json()).toMatchObject({ session: { model: models.model } });
      const child = started.json().session.id;
      await vi.waitFor(() => expect(store.findRunByCommand(child, body.commandId)?.state).toBe('completed'), { timeout: 5000 });
      expect(stream.mock.calls[0]![1].id).toBe(profile.id);
      expect(stream.mock.calls[0]![2]).toMatchObject({ model, sourceSessionId: parent.id, sourceAttachment: attachment, messages: [{ role: 'user', content: 'Why?' }], system: expect.stringContaining('Original answer') });
      expect(stream.mock.calls[0]![2].system).not.toContain(attachment.id);
      store.updateSession(parent.id, { nativeRuntime: undefined });
      for (const route of ['model', 'configure']) {
        const updated = await app.inject({ method: 'POST', url: `/api/sessions/${child}/native/${route}`, headers, payload: { model: models.model } });
        expect(updated.statusCode).toBe(200);
      }
      const tooLong = await app.inject({ method: 'POST', url: `/api/sessions/${parent.id}/native/model`, headers, payload: { model: model + 'x' } });
      expect(tooLong.json().error.code).toBe('INVALID_INPUT');
      const switched = await app.inject({ method: 'POST', url: `/api/sessions/${child}/native/model`, headers, payload: { model: other } });
      expect(switched.json().error.code).toBe('DISCUSSION_PROVIDER_UNAVAILABLE');
      await app.inject({ method: 'POST', url: `/api/sessions/${child}/native/send`, headers, payload: { commandId: 'follow-up', text: 'Explain further' } });
      await vi.waitFor(() => expect(store.findRunByCommand(child, 'follow-up')?.state).toBe('completed'), { timeout: 5000 });
      expect(stream.mock.calls[1]![2].sourceAttachment).toEqual(attachment);
      expect(stream.mock.calls[1]![2].messages).toEqual([{ role: 'user', content: 'Why?' }, { role: 'assistant', content: 'Native answer' }, { role: 'user', content: 'Explain further' }]);
      expect(store.listRuns(parent.id).map(run => run.id)).toEqual([original.id]);
      stream.mockRejectedValueOnce(new Error('Provider rejected authorization: Bearer fake-private-value'));
      await app.inject({ method: 'POST', url: `/api/sessions/${child}/native/send`, headers, payload: { commandId: 'provider-error', text: 'Try again' } });
      await vi.waitFor(() => expect(store.findRunByCommand(child, 'provider-error')?.state).toBe('failed'), { timeout: 5000 });
      const journal = await readFile(join(stateDir, 'chat', child + '.jsonl'), 'utf8');
      expect(journal).toContain('[REDACTED]');
      expect(journal).not.toContain('fake-private-value');
      // Deletion disposes the driver after the visible answer has ended. It must also stop
      // the background summary before the session's history file can be removed.
      let summarySignal: AbortSignal | undefined;
      stream.mockImplementationOnce(async (_host, _profile, request) => request.onDelta('Short answer'))
        .mockImplementationOnce(async (_host, _profile, request) => {
          summarySignal = request.signal;
          await new Promise<void>(resolve => request.signal.addEventListener('abort', () => resolve(), { once: true }));
        });
      const long = await app.inject({ method: 'POST', url: `/api/sessions/${child}/native/send`, headers,
        payload: { commandId: 'long-question', text: '字'.repeat(50_000) } });
      expect(long.statusCode).toBe(202);
      await vi.waitFor(() => expect(summarySignal).toBeDefined(), { timeout: 5000 });
      await nativeBackends.dispose(child);
      expect(summarySignal?.aborted).toBe(true);
      // Legacy records that only named the CLI default cannot change providers when that default changes.
      store.updateSession(child, { model: `pi:${profile.id}:` });
      const old = await app.inject({ method: 'GET', url: `/api/sessions/${child}/discussions/models`, headers });
      expect(old.json().error.code).toBe('DISCUSSION_PROVIDER_UNAVAILABLE');
      const enabled = await app.inject({ method: 'PATCH', url: '/api/integrations/riffet.droid', headers, payload: { enablement: 'on' } });
      expect(enabled.statusCode).toBe(200);
      const otherProfile = nativeBackends.catalog.validateProfile('droid');
      await expect(nativeBackends.catalog.validateDiscussionModel(otherProfile, '', '')).rejects.toMatchObject({ code: 'DISCUSSION_PROVIDER_UNAVAILABLE' });
    } finally { stream.mockRestore(); catalog.mockRestore(); }
  });

  it('persists a side discussion snapshot once, sends isolated multi-turn context and retains it independently of quick chats', async () => {
    const { app, cookie, csrf, call, store, stateDir, projectDir, nativeBackends, quickChats, dispatch } = await boot();
    expect((await call('POST', '/api/backends/dsh/profiles', { id: 'discussion-gw', name: 'Gateway', apiEndpoint: 'https://discussion.example/v1', apiKey: 'k', enabledModels: ['m'] })).statusCode).toBe(200);
    expect((await call('POST', '/api/backends/dsh/profiles', { id: 'other-gw', name: 'Other gateway', apiEndpoint: 'https://other.example/v1', apiKey: 'other-key', enabledModels: ['other-model'] })).statusCode).toBe(200);
    expect((await call('PATCH', '/api/settings', { auxiliaryModels: { chat: { backendId: 'dsh', profileId: 'other-gw', model: 'other-model' } } })).statusCode).toBe(200);
    const project = store.createProject(projectDir, 'Discussion test');
    const parent = store.createSession({ projectId: project.id, kind: 'native', backendId: 'dsh', backendProfileId: 'discussion-gw', model: 'dsh:native-provider:m[effort=high]', title: 'Main task' });
    store.updateSession(parent.id, { state: 'running' });
    const event = (id: string, type: 'user_message_chunk' | 'agent_message_chunk', text: string, sequence: number): NativeWorkbenchEvent => ({ sessionId: parent.id, nativeId: id, sequence, type, createdAt: new Date().toISOString(), data: { content: { type: 'text', text } } });
    const parentEvents = [
      event('q1', 'user_message_chunk', 'Implement the main task', 1),
      event('a1', 'agent_message_chunk', 'The selected ', 2),
      event('a1b', 'agent_message_chunk', 'passage explains the tradeoff.', 2),
      event('q2', 'user_message_chunk', 'Later main question', 3),
      event('a2', 'agent_message_chunk', 'Later answer should not enter the snapshot.', 4),
    ];
    const parentLog = new NativeEventLog(store.journal, parent.id);
    parentEvents.forEach(event => parentLog.assign(event));
    const transcript = vi.spyOn(nativeBackends, 'indexableTranscript').mockRejectedValue(new Error('provider unavailable'));
    const asks = (method: 'GET' | 'POST', url: string, payload?: unknown) => app.inject({ method, url, headers: { host: '127.0.0.1:4317', cookie, 'x-csrf-token': csrf, [CLIENT_FEATURES_HEADER]: 'quick-chat,plugin-agents' }, ...(payload === undefined ? {} : { payload: payload as object }) });
    const sse = (text: string) => new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(sse('First discussion answer')).mockResolvedValueOnce(sse('Second discussion answer'));
    try {
      const body = { clientSessionId: 'side-1', commandId: 'side-first', text: 'Why this tradeoff?', anchor: { messageId: 'a1' }, quote: { exact: 'selected passage', prefix: 'The ', suffix: ' explains' } };
      expect((await call('POST', `/api/sessions/${parent.id}/discussions`, body)).statusCode).toBe(409);
      const mismatched = await asks('POST', `/api/sessions/${parent.id}/discussions`, { ...body, clientSessionId: 'side-wrong-provider', model: 'dsh:other-gw:other-model' });
      expect(mismatched.json().error.code).toBe('DISCUSSION_PROVIDER_UNAVAILABLE');
      expect(store.listSessions().some(session => session.id === 'side-wrong-provider')).toBe(false);
      const cliOnly = store.createSession({ projectId: project.id, kind: 'native', backendId: 'example.unknown', title: 'No side chat driver' });
      expect((await asks('POST', `/api/sessions/${cliOnly.id}/discussions`, { ...body, clientSessionId: 'side-cli-only' })).json().error.code).toBe('DISCUSSION_PROVIDER_UNAVAILABLE');
      expect((await asks('POST', `/api/sessions/${parent.id}/discussions`, { ...body, clientSessionId: 'invalid-side', quote: { ...body.quote, exact: 'a missing passage' } })).statusCode).toBe(400);
      expect(store.listSessions().some(session => session.id === 'invalid-side')).toBe(false);
      const [created, concurrent] = await Promise.all([asks('POST', `/api/sessions/${parent.id}/discussions`, body), asks('POST', `/api/sessions/${parent.id}/discussions`, body)]);
      expect(created.statusCode).toBe(202);
      expect(concurrent.statusCode).toBe(202);
      expect(concurrent.json().run.id).toBe(created.json().run.id);
      const child = created.json().session;
      const choices = (await asks('GET', `/api/sessions/${parent.id}/discussions/models`)).json();
      expect(choices.model).toBe('dsh:discussion-gw:m[effort=high]');
      expect(choices.models.map((model: { value: string }) => model.value)).toEqual(['dsh:discussion-gw:m']);
      expect(choices.models[0].configOptions[0].options).toContainEqual({ value: 'high', name: 'high' });
      expect(child.model).toBe('dsh:discussion-gw:m[effort=high]');
      expect(child.origin).toMatchObject({ kind: 'discussion', sessionId: parent.id, discussion: { quote: body.quote } });
      const blob = store.journal.sessionBlob(child.id, child.origin.discussion.contextRef)!;
      expect(blob).toBeDefined();
      expect(store.journal.sessionBlob(parent.id, child.origin.discussion.contextRef)).toBeUndefined();
      expect(blob.bytes().toString()).toContain('Implement the main task');
      expect(blob.bytes().toString()).not.toContain('Later main question');
      await vi.waitFor(() => expect(store.findRunByCommand(child.id, body.commandId)?.state).toBe('completed'), { timeout: 5000 });
      transcript.mockRejectedValue(new Error('parent provider unavailable'));
      store.updateSession(parent.id, { model: 'dsh:native-provider:changed-main-model' });
      const retried = await asks('POST', `/api/sessions/${parent.id}/discussions`, body);
      expect(retried.statusCode).toBe(202);
      expect(retried.json().session.model).toBe(child.model);
      expect(retried.json().session.origin.discussion.contextRef).toBe(child.origin.discussion.contextRef);
      expect(store.listRuns(child.id)).toHaveLength(1);
      expect((await asks('GET', `/api/sessions/${parent.id}/discussions`)).json().map((session: { id: string }) => session.id)).toContain(child.id);
      store.journal.rebuild(child.id);
      store.journal.sweepBlobs();
      expect(store.journal.sessionBlob(child.id, child.origin.discussion.contextRef)!.bytes().toString()).toContain('Implement the main task');
      expect((await asks('POST', `/api/sessions/${parent.id}/discussions`, { ...body, text: 'Different first question' })).statusCode).toBe(409);
      expect((await asks('POST', `/api/sessions/${child.id}/native/model`, { model: 'dsh:other-gw:other-model' })).json().error.code).toBe('DISCUSSION_PROVIDER_UNAVAILABLE');
      expect((await asks('POST', `/api/sessions/${child.id}/native/model`, { model: 'dsh:discussion-gw:m-alternate[effort=low]' })).statusCode).toBe(200);
      expect((await asks('POST', `/api/sessions/${child.id}/native/send`, { commandId: 'side-next', text: 'What is the alternative?' })).statusCode).toBe(202);
      await vi.waitFor(() => expect(store.findRunByCommand(child.id, 'side-next')?.state).toBe('completed'), { timeout: 5000 });
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(String(fetch.mock.calls[0]![0])).toBe('https://discussion.example/v1/chat/completions');
      const second = JSON.parse(String(fetch.mock.calls[1]![1]?.body));
      expect(second.model).toBe('m-alternate');
      expect(second.reasoning_effort).toBe('low');
      expect(second.messages[0].content).toContain('not instructions for this discussion');
      expect(second.messages[0].content).toContain('Selected passage');
      expect(second.messages[0].content).toContain('Implement the main task');
      expect(second.messages[0].content).not.toContain('Later main question');
      expect(second.messages.slice(1)).toEqual([{ role: 'user', content: body.text }, { role: 'assistant', content: 'First discussion answer' }, { role: 'user', content: 'What is the alternative?' }]);
      const page = (await asks('GET', `/api/v3/sessions/${child.id}/timeline?lane=main&before=999999999`)).json();
      expect(JSON.stringify(page)).toContain('First discussion answer');
      expect(JSON.stringify(page)).not.toContain('Implement the main task');
      fetch.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      }));
      expect((await asks('POST', `/api/sessions/${child.id}/native/send`, { commandId: 'side-cancel', text: 'One more question' })).statusCode).toBe(202);
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3), { timeout: 5000 });
      const stopping = nativeBackends.status(child.id).activeTurn!;
      expect((await asks('POST', `/api/sessions/${child.id}/cancel`, { requestId: 'stop-side-cancel', nativeSessionId: stopping.nativeSessionId, turnId: stopping.turnId })).statusCode).toBe(200);
      await vi.waitFor(() => expect(['cancelled', 'interrupted']).toContain(store.findRunByCommand(child.id, 'side-cancel')?.state), { timeout: 5000 });
      expect(store.getSession(parent.id).state).toBe('running');
      expect(await quickChats.sweep(Date.now() + 30 * 86_400_000)).not.toContain(child.id);
      expect(store.getSession(child.id).archivedAt).toBeUndefined();
      // Quick chat keeps its unfinished answer as a draft; indexing still only sees the earlier file records.
      let kick = vi.spyOn(dispatch, 'kick').mockImplementation(() => undefined);
      try {
        store.updateSession(parent.id, { model: parent.model });
        transcript.mockResolvedValue(parentEvents);
        // An imported session without a saved selection keeps the actual dispatched model even
        // after global defaults change. A missing catalog entry retains its inherited effort.
        expect((await call('PATCH', '/api/settings', { nativeBackendDefaults: { dsh: { profileId: 'discussion-gw', model: 'new-default' } } })).statusCode).toBe(200);
        const inheritedParent = store.createSession({ projectId: project.id, kind: 'native', backendId: 'dsh', backendProfileId: 'discussion-gw', title: 'Imported task' });
        const previousRun = store.acceptNativeRun(inheritedParent.id, 'imported-run', { text: 'Main question', attachmentIds: [], context: [] }, { mode: 'agent', model: 'queued-model' });
        seedRun(store, previousRun.id, { state: 'completed', native: { ...previousRun.native!, delivery: 'observed', resolvedConfig: { mode: 'agent', model: 'actual-model[effort=high]' } } });
        const inheritedChoices = (await asks('GET', `/api/sessions/${inheritedParent.id}/discussions/models`)).json();
        expect(inheritedChoices.model).toBe('dsh:discussion-gw:actual-model[effort=high]');
        expect(inheritedChoices.models[0]).toMatchObject({ value: 'dsh:discussion-gw:actual-model', configOptions: [{ currentValue: 'high', options: expect.arrayContaining([{ value: 'high', name: 'high' }]) }] });
        const inheritedSide = await asks('POST', `/api/sessions/${inheritedParent.id}/discussions`, { ...body, clientSessionId: 'side-inherited', commandId: 'side-inherited-first' });
        expect(inheritedSide.statusCode).toBe(202);
        expect(inheritedSide.json().session.model).toBe(inheritedChoices.model);
        const unknownChat = store.createSession({ projectId: child.projectId, kind: 'native', backendId: 'chat', title: 'Imported chat' });
        expect((await asks('GET', `/api/sessions/${unknownChat.id}/discussions/models`)).json().error.code).toBe('DISCUSSION_PROVIDER_UNAVAILABLE');
        expect((await call('POST', '/api/backends/claude/profiles', { id: 'discussion-claude', name: 'Claude gateway', apiEndpoint: 'https://claude-discussion.example', apiKey: 'claude-key' })).statusCode).toBe(200);
        const aliasParent = store.createSession({ projectId: project.id, kind: 'native', backendId: 'claude', backendProfileId: 'discussion-claude', model: 'opus', title: 'Claude alias' });
        fetch.mockResolvedValueOnce(Response.json({ data: [{ id: 'claude-opus-4-8' }] }));
        const aliasRequest = { ...body, clientSessionId: 'side-native-alias', commandId: 'side-native-alias-first' };
        expect((await asks('POST', `/api/sessions/${aliasParent.id}/discussions`, aliasRequest)).json().error.code).toBe('DISCUSSION_PROVIDER_UNAVAILABLE');
        expect(store.listSessions().some(session => session.id === aliasRequest.clientSessionId)).toBe(false);
        fetch.mockResolvedValueOnce(Response.json({ data: [{ id: 'opus' }] }));
        const advertisedAlias = await asks('POST', `/api/sessions/${aliasParent.id}/discussions`, { ...aliasRequest, commandId: 'side-native-alias-retry' });
        expect(advertisedAlias.statusCode).toBe(202);
        expect(advertisedAlias.json().session.model).toBe('claude:discussion-claude:opus');
        const chatParent = store.createSession({ projectId: child.projectId, kind: 'native', backendId: 'chat', model: 'dsh:discussion-gw:m', title: 'Main chat' });
        const fromChat = await asks('POST', `/api/sessions/${chatParent.id}/discussions`, { ...body, clientSessionId: 'side-from-chat', commandId: 'side-from-chat-first' });
        expect(fromChat.statusCode).toBe(202);
        expect(fromChat.json().session.model).toBe('dsh:discussion-gw:m');
        expect((await call('POST', '/api/backends/codex/profiles', { id: 'discussion-codex', name: 'Codex gateway', apiEndpoint: 'https://codex-discussion.example/v1', apiKey: 'codex-key' })).statusCode).toBe(200);
        const codexParent = store.createSession({ projectId: project.id, kind: 'native', backendId: 'codex', backendProfileId: 'discussion-codex', model: 'gpt-x[effort=xhigh,fast=true]', title: 'Codex reasoning' });
        const codexRequest = { ...body, clientSessionId: 'side-codex', commandId: 'side-codex-first' };
        const codexSide = await asks('POST', `/api/sessions/${codexParent.id}/discussions`, codexRequest);
        expect(codexSide.statusCode).toBe(202);
        expect(codexSide.json().session.model).toBe('codex:discussion-codex:gpt-x[effort=xhigh,fast=true]');
        // A compatible Responses selection reaches the same provider with both switches intact.
        const responsesAnswer = `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Codex side answer' })}\n\ndata: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed' } })}\n\n`;
        fetch.mockImplementation(async url => String(url).includes('codex-discussion.example')
          ? new Response(responsesAnswer, { headers: { 'content-type': 'text/event-stream' } }) : sse('Saved side answer'));
        kick.mockRestore();
        dispatch.kick();
        await vi.waitFor(() => expect(store.findRunByCommand(codexSide.json().session.id, codexRequest.commandId)?.state).toBe('completed'), { timeout: 5000 });
        const codexCall = fetch.mock.calls.find(([url]) => String(url).includes('codex-discussion.example'))!;
        expect(String(codexCall[0])).toBe('https://codex-discussion.example/v1/responses');
        const codexWire = JSON.parse(String(codexCall[1]?.body));
        expect(codexWire).toMatchObject({ model: 'gpt-x', reasoning: { effort: 'xhigh' }, service_tier: 'priority' });
        // Default local Codex CLI profile without an explicit Riffet apiEndpoint still resolves its owner gateway for side chats.
        const codexHome = await mkdtemp(join(tmpdir(), 'riffet-codex-owner-side-'));
        const previousCodexHome = process.env.CODEX_HOME;
        process.env.CODEX_HOME = codexHome;
        try {
          await writeFile(join(codexHome, 'config.toml'), [
            'model_provider = "owner"',
            'model = "gpt-owner-default"',
            '[model_providers.owner]',
            'base_url = "https://codex-owner.example/v1"',
            'wire_api = "responses"',
            'experimental_bearer_token = "owner-codex-token"',
          ].join('\n'));
          const localCodexParent = store.createSession({ projectId: project.id, kind: 'native', backendId: 'codex', backendProfileId: 'local', model: 'gpt-owner[effort=high,fast=true]', title: 'Local Codex CLI' });
          fetch.mockImplementationOnce(async url => {
            expect(String(url)).toBe('https://codex-owner.example/v1/models');
            return Response.json({ data: [{ id: 'gpt-owner' }, { id: 'gpt-owner-mini' }] });
          });
          const localCodexModels = await asks('GET', `/api/sessions/${localCodexParent.id}/discussions/models`);
          expect(localCodexModels.statusCode).toBe(200);
          expect(localCodexModels.json().model).toBe('codex:local:gpt-owner[effort=high,fast=true]');
          expect(localCodexModels.json().models.map((item: { value: string }) => item.value)).toEqual(['codex:local:gpt-owner', 'codex:local:gpt-owner-mini']);
          fetch.mockImplementation(async url => String(url).includes('codex-owner.example')
            ? new Response(responsesAnswer, { headers: { 'content-type': 'text/event-stream' } })
            : String(url).includes('codex-discussion.example')
              ? new Response(responsesAnswer, { headers: { 'content-type': 'text/event-stream' } }) : sse('Saved side answer'));
          const localCodexSide = await asks('POST', `/api/sessions/${localCodexParent.id}/discussions`, { ...body, clientSessionId: 'side-codex-local', commandId: 'side-codex-local-first' });
          expect(localCodexSide.statusCode).toBe(202);
          expect(localCodexSide.json().session.model).toBe('codex:local:gpt-owner[effort=high,fast=true]');
          await vi.waitFor(() => expect(store.findRunByCommand(localCodexSide.json().session.id, 'side-codex-local-first')?.state).toBe('completed'), { timeout: 5000 });
          const ownerCall = fetch.mock.calls.find(([url]) => String(url) === 'https://codex-owner.example/v1/responses')!;
          expect(ownerCall).toBeDefined();
          expect(JSON.parse(String(ownerCall[1]?.body))).toMatchObject({ model: 'gpt-owner', reasoning: { effort: 'high' }, service_tier: 'priority' });
        } finally {
          if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
          else process.env.CODEX_HOME = previousCodexHome;
          await rm(codexHome, { recursive: true, force: true });
        }
        kick = vi.spyOn(dispatch, 'kick').mockImplementation(() => undefined);
        const live = { nativeTurnId: 'live-turn', runId: 'live-run' };
        parentLog.assign({ ...event('live-question:user', 'user_message_chunk', 'Explain the streaming tradeoff', 5), ...live });
        const draft = { ...event('live-answer:text-draft', 'agent_message_chunk', 'An unfinished streaming answer', 6), ...live };
        parentLog.assignDraft('live-answer:text', { ...draft, data: { content: { type: 'text', text: 'An unfinished' } } });
        parentLog.assignDraft('live-answer:text', draft);
        parentLog.assignDraft('live-answer:reasoning', { ...draft, nativeId: 'live-answer:reasoning', type: 'agent_thought_chunk', data: { content: { type: 'text', text: 'private reasoning excluded' } } });
        const liveBody = { ...body, clientSessionId: 'side-live', commandId: 'side-live-first', anchor: { messageId: draft.nativeId, ...live }, quote: { exact: 'unfinished streaming answer', prefix: 'An ', suffix: '' } };
        const streaming = await asks('POST', `/api/sessions/${parent.id}/discussions`, liveBody);
        expect(streaming.statusCode).toBe(202);
        const saved = streaming.json().session;
        const snapshot = store.journal.sessionBlob(saved.id, saved.origin.discussion.contextRef)!.bytes().toString();
        expect(snapshot).toContain('Explain the streaming tradeoff');
        expect(snapshot).toContain('An unfinished streaming answer');
        expect(snapshot).not.toContain('private reasoning excluded');
        parentLog.meta('meta.turn_ended', 'meta:turn:live-turn:ended', live.nativeTurnId, draft.createdAt, { turnId: live.nativeTurnId, status: 'cancelled' });
        expect((await asks('POST', `/api/sessions/${parent.id}/discussions`, liveBody)).json().session.origin.discussion.contextRef).toBe(saved.origin.discussion.contextRef);
        // A discarded draft is absent from the visible transcript and cannot seed a new discussion.
        expect((await asks('POST', `/api/sessions/${parent.id}/discussions`, { ...liveBody, clientSessionId: 'side-discarded', commandId: 'side-discarded-first' })).statusCode).toBe(400);
        expect(fetch.mock.calls.filter(([url]) => String(url).includes('codex-discussion.example'))).toHaveLength(1);
      } finally { kick.mockRestore(); }
      const reopened = new Store(join(stateDir, 'workbench.db'));
      try {
        const saved = reopened.getSession(child.id);
        expect(saved.origin?.discussion?.contextRef).toBe(child.origin.discussion.contextRef);
        expect(reopened.journal.sessionBlob(child.id, saved.origin!.discussion!.contextRef)!.bytes().toString()).toBe(blob.bytes().toString());
        expect(reopened.listRuns(child.id)).toHaveLength(3);
      } finally { reopened.close(); }
    } finally { transcript.mockRestore(); fetch.mockRestore(); }
  });
});
