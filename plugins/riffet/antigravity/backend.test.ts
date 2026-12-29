import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { AgentContext, AgentHost } from '@riffet/plugin-api/experimental/agent';
import * as kit from '@riffet/plugin-api/kit';
import { AntigravityBackend } from './backend.js';
import { writeJson } from './bridge.js';
import type { AgyRecord } from './protocol.js';
import { required } from './lifecycle.js';
import { mcpConfigPath, mcpServerName } from './mcp-scope.js';
import { endOpenTurns, poll, refresh } from './poll.js';
import { receipts } from './receipts.js';
import { AgyOwnershipError, owned, verifyOwnership, userBoundary } from './runtime.js';
import { hookTarget } from './steer.js';
import { agyStepIdentity, mapAgySnapshot } from './transcript.js';
import {
  hub,
  conversationId,
  trajectoryId,
  otherId,
  directories,
  user,
  snapshot,
  fixture,
} from './backend-harness.js';

vi.mock('./lifecycle.js', async importOriginal => ({ ...(await importOriginal<typeof import('./lifecycle.js')>()), required: vi.fn() }));

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

it('blocks dispatch throughout the recorded Antigravity setup flow before the local protocol is ready', async () => {
  const f = await fixture();
  const h = hub(f.backend);
  h.runtimes.set(f.session.id, f.runtime);
  const readyRpc = f.runtime.rpc;
  f.runtime.rpc = undefined;
  f.runtime.status = { phase: 'starting' };
  const readScreen = (name: string) => readFile(new URL(`./fixtures/screens/1.5.18/onboarding-${name}.txt`, import.meta.url), 'utf8');
  const screen = vi.fn(async () => '');
  f.host.terminals.screen = screen;
  const { required: realRequired } = await vi.importActual<typeof import('./lifecycle.js')>('./lifecycle.js');
  const setup = { phase: 'attention', requiredAction: { reason: 'setup', target: 'terminal' } };
  for (const [name, text] of [['theme', await readScreen('theme')], ['redraw', ''], ['terms', await readScreen('terms')]] as const) {
    screen.mockResolvedValue(text);
    await poll(h, f.runtime);
    expect(f.runtime.status, name).toMatchObject(setup);
    expect(f.backend.dispatchHold(f.host, f.context), name).toBe('attention');
  }
  vi.mocked(required).mockImplementationOnce(realRequired);
  await expect(f.backend.send(f.host, {
    context: f.context, runId: 'run', commandId: 'command', config: { mode: 'agent' },
    input: { text: 'First prompt', attachmentIds: [], context: [] },
  })).rejects.toMatchObject({ code: 'CLI_INTERACTION_REQUIRED' });
  expect(f.host.commitDispatchFence).not.toHaveBeenCalled();
  expect(f.host.terminals.interact).not.toHaveBeenCalled();

  // Even if the local RPC and an idle status line arrive while the onboarding wizard is still open, keep setup attention.
  screen.mockResolvedValue(await readScreen('theme'));
  f.runtime.rpc = readyRpc;
  await f.status({ conversation_id: conversationId, agent_state: 'idle' });
  await poll(h, f.runtime);
  expect(f.runtime.status).toMatchObject(setup);
  expect(f.backend.dispatchHold(f.host, f.context)).toBe('attention');

  // Once the composer and the protocol are up, the already queued message can be admitted.
  screen.mockResolvedValue('─────────────\n>\n─────────────');
  await f.status({ conversation_id: conversationId, agent_state: 'initializing' });
  await poll(h, f.runtime);
  expect(f.runtime.status.phase).toBe('starting');
  expect(f.backend.dispatchHold(f.host, f.context)).toBe('turn_running');
  expect(f.runtime.status.requiredAction).toBeUndefined();
  expect(f.host.commitDispatchFence).not.toHaveBeenCalled();
  await f.status({ conversation_id: conversationId, agent_state: 'idle' });
  await poll(h, f.runtime);
  expect(f.runtime.status.phase).toBe('idle');
  expect(f.backend.dispatchHold(f.host, f.context)).toBeNull();
  expect(f.runtime.status.requiredAction).toBeUndefined();
});

it('attaches saved launches when stateDir sits under a symlinked host ancestor', async () => {
  const base = await mkdtemp(join(tmpdir(), 'riffet-agy-symlink-state-'));
  directories.push(base);
  const realHome = join(base, 'data00-home');
  const linkedHome = join(base, 'home-link');
  const realState = join(realHome, 'plugin-data');
  const linkedState = join(linkedHome, 'plugin-data');
  const project = join(base, 'project');
  const geminiDir = join(realState, 'standing', 'member-1');
  await mkdir(geminiDir, { recursive: true });
  await mkdir(project, { recursive: true });
  await symlink(realHome, linkedHome);

  const sessionId = 'symlink-session';
  const sessionDir = join(await realpath(realState), 'sessions', sessionId);
  const bridgeDir = join(sessionDir, 'workspace');
  await mkdir(bridgeDir, { recursive: true });
  await writeJson(join(sessionDir, 'initialized.json'), {
    version: 2,
    projectCwd: await realpath(project),
    sourceDir: join(realHome, '.gemini'),
    geminiDir: await realpath(geminiDir),
  });
  const nonce = 'a'.repeat(48);
  const marker = 'b'.repeat(64);
  const token = 'csrf-token';
  await writeJson(join(sessionDir, 'launch.json'), {
    root: sessionDir,
    geminiDir: await realpath(geminiDir),
    bridgeDir,
    settingsPath: join(sessionDir, 'launches', 'l1', 'settings.json'),
    logPath: join(sessionDir, 'launches', 'l1', 'agy.log'),
    command: 'agy',
    args: [`--gemini_dir=${await realpath(geminiDir)}`, `--csrf_token=${token}`],
    nonce,
    token,
    marker,
    terminalId: 'terminal',
    epoch: 1,
    startedAt: 1,
  });

  const backend = new AntigravityBackend({ stateDir: linkedState });
  const { attach } = await vi.importActual<typeof import('./lifecycle.js')>('./lifecycle.js');
  const session = { id: sessionId, projectId: 'project', backendId: 'antigravity', terminalId: 'terminal', configPending: false };
  const context = { session, project: { id: 'project', cwd: project }, profile: { id: 'default', config: {} } } as unknown as AgentContext;
  const host = {
    error: (code: string, message: string) => Object.assign(new Error(message), { code }),
    view: { session: () => session, sessions: () => [session], terminal: () => ({ id: 'terminal', state: 'running', epoch: 1 }) },
    terminals: {
      inspect: vi.fn(async () => undefined),
      get: vi.fn(async () => ({ id: 'terminal', state: 'running', epoch: 1 })),
      screen: vi.fn(async () => ''),
    },
    transcript: { wake: vi.fn() },
    emit: vi.fn(),
    bindRiffetMcp: vi.fn(() => () => {}),
    dialogs: { owns: () => false },
  } as unknown as AgentHost;

  const attached = await attach(hub(backend), host, context);
  expect(attached).toBeDefined();
  expect(attached?.launch.terminalId).toBe('terminal');
  backend.detach(host, sessionId);
});

it('holds the queue for an unknown startup pane across connection retries and recovers when native status arrives', async () => {
  const f = await fixture();
  const h = hub(f.backend);
  h.runtimes.set(f.session.id, f.runtime);
  const readyRpc = f.runtime.rpc;
  f.runtime.rpc = undefined;
  f.runtime.status = { phase: 'starting' };
  await rm(join(f.root, 'bridge', 'status.json'));
  const connect = f.host.terminals.loopbackPorts = vi.fn(async () => undefined);
  const drift = vi.fn();
  f.host.reportSurfaceDrift = drift;

  let screen = 'startup redraw';
  let frameId = 0;
  let capturedAt = Date.now();
  f.host.terminals.surfaceFrame = vi.fn(async () => kit.surfaceFrameFromString(screen, {
    styleAvailable: false, terminalId: 'terminal', paneId: '%1', epoch: 1, frameId: ++frameId, capturedAt,
  }));
  const sampleAfter = async (ms: number) => {
    capturedAt += ms;
    await poll(h, f.runtime);
  };
  await sampleAfter(0);
  await sampleAfter(7_999);
  expect(f.runtime.status.phase).toBe('starting');
  expect(f.backend.dispatchHold(f.host, f.context)).toBe('turn_running');
  expect(drift).not.toHaveBeenCalled();
  await sampleAfter(1);
  expect(f.runtime.status).toMatchObject({ phase: 'starting', connection: { state: 'reconnecting' } });
  expect(f.runtime.status.requiredAction).toBeUndefined();
  expect(f.backend.dispatchHold(f.host, f.context)).toBe('attention');
  expect(drift).toHaveBeenCalledTimes(1);
  await sampleAfter(1);
  expect(connect).toHaveBeenCalledTimes(4);
  expect(drift).toHaveBeenCalledTimes(1);

  f.runtime.rpc = readyRpc;
  await sampleAfter(1);
  expect(f.runtime.status).toMatchObject({ phase: 'starting', connection: { state: 'connected' } });
  expect(f.runtime.status.requiredAction).toBeUndefined();
  expect(f.backend.dispatchHold(f.host, f.context)).toBe('attention');
  expect(drift).toHaveBeenCalledTimes(1);
  screen = " How's the CLI experience so far? Help us improve:\n [0] Skip";
  await sampleAfter(60_000);
  expect(drift).toHaveBeenCalledTimes(1);
  screen = 'another startup redraw';
  await sampleAfter(1);
  await sampleAfter(7_999);
  expect(drift).toHaveBeenCalledTimes(1);
  await sampleAfter(1);
  expect(drift).toHaveBeenCalledTimes(2);

  screen = '────────\n>\n────────';
  await sampleAfter(1);
  expect(f.runtime.status.phase).toBe('starting');
  expect(f.runtime.status.requiredAction).toBeUndefined();
  await f.status({ conversation_id: conversationId, agent_state: 'idle' });
  await sampleAfter(1);
  expect(f.backend.dispatchHold(f.host, f.context)).toBeNull();
});

it('binds synchronous hooks to the right execution when the next prompt repeats the previous text', () => {
  const original = user(conversationId, 0, 'repeat');
  original.metadata.source = 'CORTEX_STEP_SOURCE_USER_EXPLICIT';
  const next = user(otherId, 2, 'repeat');
  next.metadata.source = 'CORTEX_STEP_SOURCE_USER_EXPLICIT';
  const planner = {
    status: 'CORTEX_STEP_STATUS_DONE', metadata: { executionId: conversationId }, plannerResponse: { response: 'answer' },
  };
  const live = { ...snapshot([original, planner]), status: 'CASCADE_RUN_STATUS_RUNNING' };
  const oldHook = { conversationId, hookEventName: 'PostInvocation', initialNumSteps: 1 };
  expect(hookTarget(live, oldHook)).toEqual({ nativeSessionId: conversationId, turnId: conversationId });
  const following = { ...live, steps: [...live.steps, next] };
  expect(hookTarget(following, oldHook)).toBeUndefined();
  expect(hookTarget(following, { ...oldHook, hookEventName: 'PreInvocation', initialNumSteps: 3 }))
    .toEqual({ nativeSessionId: conversationId, turnId: otherId });
});

it('binds steer to the current terminal epoch and releases waiting requests from a prior epoch', async () => {
  const f = await fixture();
  const target = { nativeSessionId: conversationId, turnId: otherId };
  const h = hub(f.backend);
  h.runtimes.set(f.session.id, f.runtime);
  vi.spyOn(h.steerHooks, 'bind').mockResolvedValue();
  f.runtime.snapshot = { ...snapshot(), status: 'CASCADE_RUN_STATUS_RUNNING' };
  f.runtime.status = { phase: 'busy', activeTurn: target, connection: { state: 'connected' } };
  let epoch = f.runtime.launch.epoch + 1;
  vi.spyOn(f.host.view, 'terminal').mockImplementation(() => (
    { id: f.session.terminalId, state: 'running', epoch } as ReturnType<AgentHost['view']['terminal']>
  ));
  const request = {
    context: f.context, target, config: { mode: 'agent' }, input: { text: 'follow up', attachmentIds: [], context: [] },
    runId: 'run-old', commandId: 'command-old',
  };
  expect(await f.backend.steer(f.host, request)).toEqual({ deferred: true });
  const references = [{ kind: 'session' as const, sessionId: 'saved-session' }];
  const unrendered = { ...request, sourceText: request.input.text, input: { ...request.input, references } };
  await expect(f.backend.steer(f.host, unrendered)).rejects.toMatchObject({
    code: 'STEER_REJECTED', message: 'The reference or mention could not be included in the steer message',
  });
  const oversized = { ...unrendered, input: { ...unrendered.input, text: `follow up\n\n${'x'.repeat(8_000)}` } };
  await expect(f.backend.steer(f.host, oversized)).rejects.toMatchObject({
    code: 'STEER_REJECTED', message: expect.stringContaining('too long'),
  });
  epoch++;
  expect(await f.backend.steer(f.host, { ...request, runId: 'run-current', commandId: 'command-current' })).toEqual({ deferred: true });
  expect(f.runtime.steerEndpoint.epoch).toBe(epoch);
  expect(f.emitEvent).toHaveBeenCalledWith(f.session.id, expect.objectContaining({
    runId: 'run-old', type: 'native_input_rejected', data: expect.objectContaining({ beforeWrite: true }),
  }));
});

it('shows durable imported steer text and waits for matching local receipts', () => {
  const target = { nativeSessionId: conversationId, turnId: otherId };
  const carrier = (sessionId: string, commandId: string, text: string) => {
    const key = Buffer.from(JSON.stringify({ backendId: 'antigravity', sessionId, commandId, target, nonce: '0'.repeat(32) })).toString('base64url');
    return `<riffet-steer v="1" data="${key}">\n${text}\n</riffet-steer>`;
  };
  const inputs = [
    user(otherId, 0, 'original'),
    user(otherId, 1, carrier('another-host', 'foreign', 'imported follow up')),
    user(otherId, 2, carrier('local', 'pruned', 'retained native text')),
    user(otherId, 3, carrier('local', 'pending', 'waiting for receipt')),
  ];
  for (const step of inputs.slice(1)) step.metadata.source = 'CORTEX_STEP_SOURCE_SYSTEM_SDK';
  const rows = (events: ReturnType<typeof mapAgySnapshot>['events']) =>
    events.filter(event => event.type === 'user_message_chunk').map(event => event.data.content);
  const texts = (...values: string[]) => values.map(text => ({ type: 'text', text }));
  expect(rows(mapAgySnapshot(snapshot(inputs), 'local', () => undefined).events)).toEqual(texts('original'));
  expect(rows(mapAgySnapshot(snapshot(inputs), 'local', () => ({
    events: [], knownCommands: new Set(['pending']), confirmed: false,
  })).events)).toEqual(texts('original', 'imported follow up', 'retained native text'));
});

it('preserves the original turn prompt and isolates injected input from ordinary receipts', async () => {
  const f = await fixture();
  const original = user(otherId, 0, 'original');
  original.metadata.source = 'CORTEX_STEP_SOURCE_USER_EXPLICIT';
  const injected = user(otherId, 1, 'injected');
  injected.metadata.source = 'CORTEX_STEP_SOURCE_SYSTEM_SDK';
  f.runtime.snapshot = snapshot([original, injected]);
  f.pending.push({
    id: 'run', sessionId: f.session.id, commandId: 'cmd', state: 'running', renderedText: 'injected',
    nativeInputBoundary: JSON.stringify({
      version: 1, root: f.geminiDir, id: conversationId, trajectoryId,
      users: [agyStepIdentity(f.runtime.snapshot, original, 0)],
    }),
  });
  expect(mapAgySnapshot(f.runtime.snapshot).turns).toMatchObject([{ id: otherId, text: 'original' }]);
  await receipts(f.runtime);
  expect(f.emitEvent).not.toHaveBeenCalled();

  const previousBoundary = userBoundary(f.runtime.snapshot);
  f.pending[0]!.nativeInputBoundary = JSON.stringify({
    version: 1, root: f.geminiDir, id: conversationId, trajectoryId, users: previousBoundary,
  });
  expect(previousBoundary).toHaveLength(2);
  const next = user(conversationId, 2, 'injected');
  next.metadata.source = 'CORTEX_STEP_SOURCE_USER_EXPLICIT';
  f.runtime.snapshot = snapshot([original, injected, next]);
  await receipts(f.runtime);
  expect(f.emitEvent).toHaveBeenCalledExactlyOnceWith(f.session.id, expect.objectContaining({
    type: 'native_input_receipt', nativeTurnId: conversationId,
  }));
});

it('keeps an incomplete process lookup retryable and refuses a definite ownership miss', async () => {
  const f = await fixture();
  vi.mocked(f.host.terminals.inspect).mockResolvedValueOnce(undefined);
  await expect(owned(f.runtime)).rejects.toMatchObject({ code: 'CLI_BUSY' });
  expect(f.runtime.ownershipMisses ?? 0).toBe(0);
  await expect(owned(f.runtime)).resolves.toBe(12345);
  vi.mocked(f.host.terminals.inspect).mockResolvedValueOnce([]);
  await expect(owned(f.runtime)).rejects.toBeInstanceOf(AgyOwnershipError);
  vi.mocked(f.host.terminals.inspect).mockResolvedValueOnce(undefined);
  await expect(verifyOwnership(f.host, f.runtime)).resolves.toBe(12345);
  vi.mocked(f.host.terminals.inspect).mockResolvedValue([]);
  await expect(verifyOwnership(f.host, f.runtime)).rejects.toMatchObject({ code: 'AGY_TERMINAL_UNVERIFIED' });
});

it('keeps an idle connected runtime idle through transient CLI_BUSY inspection timeouts and missing captures, but still handles exit and ownership loss', async () => {
  const f = await fixture();
  const h = hub(f.backend);
  h.runtimes.set(f.session.id, f.runtime);
  const rpc = f.runtime.rpc;
  const stream = f.runtime.stream!;

  // Expired ownership check returning undefined (CLI_BUSY) while terminal is live must not tear down RPC or flip to starting.
  const staleAt = Date.now() - 60_000;
  f.runtime.verifiedAt = staleAt;
  vi.mocked(f.host.terminals.inspect).mockResolvedValueOnce(undefined);
  await refresh(h, f.runtime);
  expect(f.runtime.rpc).toBe(rpc);
  expect(stream.signal.aborted).toBe(false);
  expect(f.runtime.status.phase).toBe('idle');
  expect(f.runtime.status.connection?.state).toBe('connected');
  expect(f.runtime.verifiedAt).toBe(staleAt);

  // Subsequent tick re-verifies ownership quietly once the lookup succeeds.
  vi.mocked(f.host.terminals.inspect).mockResolvedValueOnce([12345]);
  await refresh(h, f.runtime);
  expect(f.runtime.verifiedAt).toBeGreaterThan(staleAt);
  expect(f.runtime.status.phase).toBe('idle');

  // A single missed surface capture on an already-idle runtime does not flip back to starting.
  f.host.terminals.screen = vi.fn(async () => undefined);
  await refresh(h, f.runtime);
  expect(f.runtime.status.phase).toBe('idle');
  f.host.terminals.screen = vi.fn(async () => '────────\n>\n────────');

  // A definite ownership miss (inspect returns []) still triggers pollFailed and records ownershipMisses.
  f.runtime.verifiedAt = staleAt;
  vi.mocked(f.host.terminals.inspect).mockResolvedValueOnce([]);
  await refresh(h, f.runtime);
  expect(f.runtime.rpc).toBeUndefined();
  expect(f.runtime.ownershipMisses).toBe(1);
  expect(f.runtime.status.phase).toBe('starting');

  // A terminal that actually exited while inspect returned undefined still transitions to offline and detaches.
  f.runtime.rpc = rpc;
  f.runtime.status = { phase: 'idle', connection: { state: 'connected' } };
  f.runtime.verifiedAt = staleAt;
  vi.mocked(f.host.terminals.inspect).mockResolvedValueOnce(undefined);
  vi.mocked(f.host.terminals.get).mockResolvedValue({ id: 'terminal', state: 'exited', epoch: 1 });
  await refresh(h, f.runtime);
  expect(f.runtime.status.phase).toBe('offline');
  expect(h.runtimes.has(f.session.id)).toBe(false);
});

it('holds dispatch for native activity and restarts, and defers offline admission to the core', async () => {
  const { backend, runtime, host, context, session } = await fixture();
  const hold = () => backend.dispatchHold(host, context);
  expect(hold()).toBeUndefined();
  hub(backend).runtimes.set(session.id, runtime);
  expect(hold()).toBeNull();

  runtime.status.phase = 'busy';
  expect(hold()).toBe('turn_running');
  runtime.status.requiredAction = { reason: 'terminal', target: 'terminal' };
  expect(hold()).toBe('attention');
  delete runtime.status.requiredAction;
  runtime.status.phase = 'idle';
  runtime.cancelling = true;
  expect(hold()).toBe('turn_running');
  runtime.cancelling = false;
  runtime.applying = true;
  expect(hold()).toBe('turn_running');
  runtime.applying = false;
  runtime.appearancePending = true;
  expect(hold()).toBeNull();
  runtime.appearancePending = false;

  context.session.configRevision = 2;
  context.session.configPending = true;
  runtime.launch.configRevision = 1;
  expect(hold()).toBe('turn_running');
  runtime.launch.configRevision = 2;
  expect(hold()).toBeNull();

  runtime.status = { phase: 'offline', connection: { state: 'disconnected' } };
  expect(hold()).toBeUndefined();
  runtime.status = { phase: 'idle', connection: { state: 'connected' } };
  runtime.stopped = true;
  expect(hold()).toBeUndefined();
});

it('shows the launch’s confirmed Auto fallback during edit approval and clears it when the CLI confirms a new mode', async () => {
  const f = await fixture();
  const h = hub(f.backend);
  f.context.session.mode = 'auto';
  f.context.session.approval = 'proceed-in-sandbox';
  f.runtime.launch.config = { mode: 'auto', approval: 'proceed-in-sandbox' };
  f.runtime.launch.startedAt = Date.now();
  const launchDir = join(f.root, 'launches', otherId);
  await mkdir(launchDir, { recursive: true });
  f.runtime.launch.logPath = join(launchDir, 'agy.log');
  f.host.updateSession = async (_id, patch) => Object.assign(f.context.session, patch);
  const status = async (extra: AgyRecord) => {
    await writeJson(join(f.root, 'bridge', 'status.json'), {
      nonce: f.runtime.launch.nonce, at: Date.now(),
      payload: { agent_state: 'tool_use', conversation_id: conversationId, ...extra },
    });
    await poll(h, f.runtime);
  };
  await status({ tool_confirmation_pending: true, cycle_mode: '' });
  expect(f.runtime.status.modeFallback).toBeUndefined();
  expect(f.context.session.mode).toBe('auto');

  const recorded = await readFile(new URL('./fixtures/auto-mode-fallback.txt', import.meta.url));
  await writeFile(f.runtime.launch.logPath, recorded);
  await status({ tool_confirmation_pending: true });
  expect(f.runtime.status.modeFallback).toEqual({ requestedMode: 'auto', actualMode: 'agent' });
  expect(f.context.session).toMatchObject({ mode: 'auto', approval: 'proceed-in-sandbox' });
  f.context.session.configPending = true;
  f.context.session.mode = 'accept-edits';
  await status({ tool_confirmation_pending: true });
  expect(f.runtime.status.modeFallback?.actualMode).toBe('agent');
  f.context.session.configPending = false;

  await status({ agent_state: 'idle', cycle_mode: 'accept-edits' });
  expect(f.runtime.status.modeFallback).toBeUndefined();
  expect(f.context.session.mode).toBe('accept-edits');
  await status({});
  expect(f.runtime.status.modeFallback).toBeUndefined();
  expect(f.context.session.mode).toBe('accept-edits');
});

it('waits for the first submitted input to bind before cancelling its cascade', async () => {
  const f = await fixture();
  delete f.context.session.nativeSessionId;
  f.pending.push({ id: 'run', sessionId: 'session', commandId: 'cmd', state: 'queued',
    nativeInputBoundary: JSON.stringify({ root: f.geminiDir, nonce: f.runtime.launch.nonce, version: 1, users: [] }) });
  f.host.setNativeSessionId = async (_sessionId, id) => {
    f.context.session.nativeSessionId = id;
    return f.context.session;
  };
  f.runtime.rpc.snapshot.mockResolvedValue(snapshot());
  vi.mocked(f.host.terminals.interact).mockImplementation(async (_id, body) =>
    body({ screen: async () => '', paste: vi.fn(), keys: vi.fn() }));
  await f.backend.interrupt(f.host, f.context);
  expect(f.runtime.rpc.call).toHaveBeenCalledWith('CancelCascadeInvocation', { cascadeId: conversationId, killBackgroundTasks: true });
});

it('tracks the newest Antigravity execution when steps of an older execution outlive its executor', async () => {
  const f = await fixture();
  const completed = snapshot([user('old', 0, 'first request'), user('completed', 1, 'second request')]);
  completed.executors = [
    { executionId: 'completed', lastStepIdx: 1, terminationReason: 'EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL' },
  ];
  f.runtime.snapshot = completed;
  await poll(hub(f.backend), f.runtime);
  expect(f.runtime.status).toMatchObject({ phase: 'idle' });
  expect(f.runtime.status.activeTurn).toBeUndefined();

  await f.status({ conversation_id: conversationId, agent_state: 'working' });
  await poll(hub(f.backend), f.runtime);
  expect(f.runtime.status.activeTurn).toBeUndefined();

  const running = {
    ...completed,
    steps: [...completed.steps, user('current', 2, 'third request')],
    status: 'CASCADE_RUN_STATUS_RUNNING',
  };
  f.runtime.snapshot = running;
  f.runtime.frameAt = Date.now();
  await poll(hub(f.backend), f.runtime);
  expect(f.runtime.status.activeTurn).toMatchObject({ turnId: 'current' });

  const stopped = {
    ...running,
    steps: running.steps.map((step, index) => index === 0 ? { ...step, status: 'CORTEX_STEP_STATUS_WAITING' } : step),
    executors: [
      ...completed.executors,
      { executionId: 'current', lastStepIdx: 2, terminationReason: 'EXECUTOR_TERMINATION_REASON_USER_CANCELED' },
    ],
    status: 'CASCADE_RUN_STATUS_IDLE',
  };
  await f.status({ conversation_id: conversationId, agent_state: 'working', tool_confirmation_pending: true });
  const idleBeforeEnd = { ...running, status: 'CASCADE_RUN_STATUS_IDLE' };
  f.runtime.rpc.snapshot.mockResolvedValueOnce(idleBeforeEnd).mockResolvedValueOnce(idleBeforeEnd).mockResolvedValue(stopped);
  f.runtime.rpc.call.mockImplementationOnce(async () => f.status({ conversation_id: conversationId, agent_state: 'idle' }));
  const screen = vi.fn(async () => '');
  vi.mocked(f.host.terminals.interact).mockImplementation(async (_id, body) => body({ screen, paste: vi.fn(), keys: vi.fn() }));
  const outcome = { kind: 'interrupted', turnId: 'current', nativeSessionId: conversationId };
  const onConfirmed = vi.fn();
  screen.mockImplementationOnce(async () => {
    expect(f.runtime.snapshot).toBe(stopped);
    expect(onConfirmed).toHaveBeenCalledExactlyOnceWith(outcome);
    return '';
  });
  await expect(f.backend.interrupt(f.host, f.context, { onConfirmed })).resolves.toEqual(outcome);
  expect(f.runtime.rpc.call).toHaveBeenCalledWith('CancelCascadeInvocation', { cascadeId: conversationId, killBackgroundTasks: true });
  expect(f.runtime.status.activeTurn).toBeUndefined();

  // After a restart, even the last executor may be absent while agy accepts input.
  f.runtime.rpc.snapshot.mockResolvedValue(idleBeforeEnd);
  await expect(f.backend.interrupt(f.host, f.context)).resolves.toEqual({
    kind: 'already_ended', turnId: 'current', nativeSessionId: conversationId,
  });
  expect(f.runtime.status.activeTurn).toBeUndefined();

  f.host.transcript.endTurn = vi.fn(async () => {});
  await endOpenTurns(f.runtime);
  expect(f.host.transcript.endTurn).not.toHaveBeenCalled();
  f.runtime.snapshot = running;
  f.runtime.frameAt = Date.now();
  await f.status({ conversation_id: conversationId, agent_state: 'working' });
  await poll(hub(f.backend), f.runtime);
  expect(f.runtime.status.activeTurn).toMatchObject({ turnId: 'current' });
  f.runtime.snapshot = idleBeforeEnd;
  await f.status({ conversation_id: conversationId, agent_state: 'idle' });
  await poll(hub(f.backend), f.runtime);
  expect(f.runtime.status.activeTurn).toBeUndefined();
  await endOpenTurns(f.runtime);
  expect(f.host.transcript.endTurn).toHaveBeenCalledExactlyOnceWith(
    f.session.id, 'current', 'interrupted', expect.any(String), 'Antigravity terminal exited',
  );
  f.runtime.stream?.abort();
});

it.each(['before cancellation', 'before a successor'])('preserves an Antigravity failure recorded %s', async timing => {
  const f = await fixture();
  const failed = snapshot([user('failed', 0, 'request')]);
  failed.executors = [{
    executionId: 'failed', lastStepIdx: 0, terminationReason: 'EXECUTOR_TERMINATION_REASON_ERROR',
    executionError: 'The model request failed',
  }];
  await f.status({ conversation_id: conversationId, agent_state: 'working' });
  if (timing === 'before a successor') {
    f.runtime.rpc.snapshot.mockResolvedValueOnce({ ...failed, executors: [], status: 'CASCADE_RUN_STATUS_RUNNING' });
    f.runtime.rpc.snapshot.mockResolvedValue({
      ...failed, steps: [...failed.steps, user('successor', 1, 'another request')], status: 'CASCADE_RUN_STATUS_RUNNING',
    });
  } else {
    f.runtime.rpc.snapshot.mockResolvedValue(failed);
    f.runtime.rpc.call.mockImplementationOnce(async () => f.status({ conversation_id: conversationId, agent_state: 'idle' }));
  }
  vi.mocked(f.host.terminals.interact).mockImplementation(async (_id, body) =>
    body({ screen: async () => '', paste: vi.fn(), keys: vi.fn() }));

  const onConfirmed = vi.fn();
  const outcome = {
    kind: 'already_ended', turnId: 'failed', nativeSessionId: conversationId, status: 'failed', error: 'The model request failed',
  };
  await expect(f.backend.interrupt(f.host, f.context, { onConfirmed })).resolves.toEqual(outcome);
  expect(onConfirmed).toHaveBeenCalledExactlyOnceWith(outcome);
});

it('lists home skills only for the default Gemini root and gives its native skills precedence', async () => {
  const { backend, host, context, cwd, root, geminiDir } = await fixture();
  vi.stubEnv('HOME', cwd);
  try {
    for (const [root, name] of [['.agents/skills', 'shared'], ['.agents/skills', 'both'], ['.gemini/config/skills', 'both'], ['private/skills', 'private']] as const) {
      const dir = join(cwd, root, name);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${root}\n---\n`);
    }
    const profile = context.profile;
    const privateProfile = { ...profile, config: { sourceDir: join(cwd, 'private') } };
    const skills = await backend.slashItems(host, undefined, profile);
    expect(skills.map(skill => skill.name)).toEqual(['both', 'shared']);
    expect(skills[0]?.description).toBe('.gemini/config/skills');
    expect((await backend.slashItems(host, undefined, privateProfile)).map(skill => skill.name)).toEqual(['private']);
    expect(backend.extensionLayout(privateProfile).sharedRoot).toBeUndefined();

    const legacySkill = join(geminiDir, 'skills', 'legacy');
    await mkdir(legacySkill, { recursive: true });
    await writeFile(join(legacySkill, 'SKILL.md'), '---\nname: legacy\ndescription: private copy\n---\n');
    await writeFile(join(root, 'initialized.json'), JSON.stringify({ version: 1 }));
    expect((await backend.slashItems(host, undefined, profile, context.session)).map(skill => skill.name)).toEqual(['legacy']);
  } finally {
    vi.unstubAllEnvs();
  }
});

it('keeps the group member’s probed skills and MCPs aligned with first launch and resume', async () => {
  const { backend, context, host, cwd } = await fixture();
  delete context.session.terminalId;
  delete context.session.nativeSessionId;
  context.session.agentMemberId = 'writer';
  const state = join(cwd, 'state');
  const member = join(state, 'team', 'writer');
  const skillsDir = join(member, '.claude', 'skills');
  const memoryDir = join(state, 'team-public', 'writer', 'chats', 'group', 'memory');
  const privateMemory = join(member, 'memory');
  const checkout = join(cwd, 'external', 'other-name');
  const pack = join(state, 'packs', 'pack');
  await mkdir(memoryDir, { recursive: true });
  for (const dir of [join(skillsDir, 'local'), checkout, privateMemory, join(pack, 'skills', 'packed')]) {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'SKILL.md'), 'Skill body');
  }
  await symlink(checkout, join(skillsDir, 'linked'), 'junction');
  await symlink(privateMemory, join(skillsDir, 'private'), 'junction');
  await symlink(privateMemory, join(checkout, 'nested'), 'junction');
  await writeFile(join(checkout, 'secret.key'), 'private');
  await writeFile(join(member, 'AGENTS.md'), 'Writer instructions');
  await writeJson(join(member, '.mcp.json'), { mcpServers: { docs: { command: 'docs' } } });
  await writeJson(join(pack, '.mcp.json'), { mcpServers: { search: { command: 'search' } } });
  host.standing = { launch: (_, session) => session?.agentMemberId === 'writer' ? {
    memoryDir, skillsDir, publicStateRoot: state, hiddenPaths: [privateMemory], protectedFiles: [],
    systemPromptFile: join(state, 'system.md'), instructionFiles: [join(member, 'AGENTS.md')], compactAtTokens: 0,
    mcpConfigFiles: [join(member, '.mcp.json')], pluginDirs: [pack],
  } : undefined };
  context.profile.config.sourceDir = join(cwd, 'owner');
  host.modelSources = { resolve: async () => undefined, models: async () => undefined };
  host.riffetMcp = async () => undefined;
  host.bindRiffetMcp = () => vi.fn();
  const start = vi.fn().mockRejectedValue(new Error('Reached launch'));
  host.terminals.launch = start;
  const checkLaunch = async (names: string[]) => {
    const slash = await backend.slashItems(host, context.project, context.profile, context.session);
    expect(slash.map(item => item.name).sort()).toEqual(names);
    const inventory = await backend.loadedExtensions(host, context.project, context.profile, context.session);
    expect(inventory.skills.map(item => item.name).sort()).toEqual(names);
    expect(inventory.mcp).toEqual([{ name: 'docs' }, { name: 'search' }]);
    await expect(backend.open(host, context)).rejects.toThrow('Reached launch');
    const args: string[] = start.mock.calls.at(-1)![1].args;
    expect(args.includes('--conversation')).toBe(Boolean(context.session.nativeSessionId));
    expect(args).not.toContain(member);
    expect(args).not.toContain(checkout);
    const config = join(args.find(arg => arg.startsWith('--gemini_dir='))!.slice('--gemini_dir='.length), 'config');
    expect((await readdir(join(config, 'skills'))).sort()).toEqual(names);
    const { mcpServers } = JSON.parse(await readFile(join(config, 'mcp_config.json'), 'utf8'));
    expect(Object.keys(mcpServers)).toEqual(inventory.mcp.map(item => item.name));
    expect(await readFile(join(config, 'rules', 'riffet-member.md'), 'utf8')).toContain('Writer instructions');
    return config;
  };
  const config = await checkLaunch(['linked', 'local', 'packed']);
  expect(await readdir(join(config, 'skills', 'linked'))).toEqual(['SKILL.md']);
  await rm(join(skillsDir, 'linked'));
  context.session.nativeSessionId = conversationId;
  expect(await checkLaunch(['local', 'packed'])).toBe(config);
});

it('writes a 330-second tool timeout for the session Riffet MCP server before launch', async () => {
  const f = await fixture();
  delete f.context.session.terminalId;
  delete f.context.session.nativeSessionId;
  const sourceDir = join(f.cwd, 'profile');
  f.context.profile.config.sourceDir = sourceDir;
  f.host.modelSources = { resolve: async () => undefined, models: async () => undefined };
  f.host.riffetMcp = async () => ({ name: 'riffet', command: 'node', args: ['shim.mjs'], credentialFile: 'credential.json' });
  f.host.bindRiffetMcp = () => vi.fn();
  f.host.terminals.launch = vi.fn().mockRejectedValue(new Error('Terminal is unavailable'));

  await expect(f.backend.open(f.host, f.context)).rejects.toThrow('Terminal is unavailable');

  const path = mcpConfigPath({ root: f.root, geminiDir: sourceDir, bridgeDir: f.bridgeDir });
  expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({
    mcpServers: { [mcpServerName(f.session.id)]: { command: 'node', args: ['shim.mjs'], timeoutSeconds: 330 } },
  });
  expect(f.backend.traits.mcpToolTimeoutSeconds).toBe(330);
});

it('reports the detected and minimum versions when a launch would share an unsafe data root', async () => {
  const f = await fixture();
  delete f.context.session.terminalId;
  delete f.context.session.nativeSessionId;
  const sourceDir = join(f.cwd, 'profile');
  f.context.profile.config.sourceDir = sourceDir;
  f.host.view.sessions = () => [{ ...f.context.session, id: otherId, terminalId: 'other-terminal' }];
  f.host.error = (code, message, statusCode, params) => new kit.AppError(code, message, statusCode, undefined, params);
  f.host.terminals.launch = vi.fn();
  await writeJson(join(hub(f.backend).stateDir, 'sessions', otherId, 'initialized.json'), { version: 2, geminiDir: sourceDir });
  const stdout = 'agy v1.5.24-beta.3';
  vi.spyOn(kit, 'runProcess').mockResolvedValue({ code: 0, stdout, stderr: '', stdoutData: Buffer.from(stdout), stderrData: Buffer.alloc(0), timedOut: false, truncated: false });

  await expect(f.backend.open(f.host, f.context)).rejects.toMatchObject({
    code: 'AGY_UPDATE_REQUIRED', statusCode: 409,
    params: { currentVersion: '1.5.24-beta.3', minimumVersion: '1.5.25', versionKnown: 'yes' },
  });
  expect(f.host.terminals.launch).not.toHaveBeenCalled();
});

it('opens a side chat in a private scope, refuses an unexpected native agent and removes its files', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'riffet-agy-side-test-'));
  directories.push(stateDir);
  const backend = new AntigravityBackend({ stateDir });
  const host = { modelSources: { resolve: async () => undefined }, error: (_code: string, message: string) => new Error(message) } as unknown as AgentHost;
  let native = '';
  const launch = vi.spyOn(kit, 'runProcess').mockImplementation(async (_file, args, options) => {
    native = args.find(arg => arg.startsWith('--gemini_dir='))!.slice('--gemini_dir='.length);
    expect(await readdir(options.cwd)).toEqual([]);
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]!);
    expect(settings).toMatchObject({ toolPermission: 'strict', allowNonWorkspaceAccess: false });
    const hooks = JSON.parse(await readFile(join(native, 'config', 'hooks.json'), 'utf8'));
    expect(hooks.discussion.PreToolUse[0]).toMatchObject({ matcher: '*', hooks: [{ command: expect.stringContaining('"decision":"deny"') }] });
    expect(await readFile(join(native, 'config', 'agents', 'riffet-discussion.md'), 'utf8')).toContain('tools: []');
    options.onStdoutLine!(JSON.stringify({ event: 'init', init: { agent: 'default', permission_mode: 'strict' } }));
    throw new Error('Unexpected native agent was accepted');
  });
  const onDelta = vi.fn();
  const request = {
    model: '', system: 'side question', messages: [{ role: 'user', content: 'question' }],
    signal: new AbortController().signal, maxOutputTokens: 100, idleTimeoutMs: 1000, onDelta,
  } satisfies Parameters<AntigravityBackend['streamDiscussion']>[2];
  await expect(backend.streamDiscussion(host, { id: 'local', name: 'Account', config: {} }, request)).rejects.toThrow('Gemini API key');
  expect(launch).not.toHaveBeenCalled();
  await expect(backend.streamDiscussion(host, { id: 'p', name: 'Test', config: { sourceDir: stateDir, apiKey: 'test-key' } }, request)).rejects.toThrow('restricted side chat');
  expect(onDelta).not.toHaveBeenCalled();
  await expect(access(native)).rejects.toMatchObject({ code: 'ENOENT' });
});
