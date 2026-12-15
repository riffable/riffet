import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { NativeStatus } from '@contracts';
import type { AgentContext, AgentHost, AgentInteractionReceipt, AgentRunRef, AgentSendRequest } from '@riffet/plugin-api/experimental/agent';
import * as kit from '@riffet/plugin-api/kit';
import { AntigravityBackend } from './backend.js';
import { writeJson } from './bridge.js';
import { AgySurfaceReader } from './composer.js';
import { interactionOf } from './interactions.js';
import type { AgyRecord, AgySnapshot } from './protocol.js';
import { required } from './lifecycle.js';
import { mcpConfigPath, mcpReady, mcpServerName, validateMcp } from './mcp-scope.js';
import { endOpenTurns, poll, refresh, schedule } from './poll.js';
import { receipts } from './receipts.js';
import { AgyOwnershipError, foregroundIdle, idle, owned, verifyOwnership, userBoundary, type Hub } from './runtime.js';
import { hookTarget } from './steer.js';
import { agyStepIdentity, mapAgySnapshot } from './transcript.js';

vi.mock('./lifecycle.js', async importOriginal => ({ ...(await importOriginal<typeof import('./lifecycle.js')>()), required: vi.fn() }));

const hub = (backend: AntigravityBackend) => (backend as unknown as { hub: Hub }).hub;

const conversationId = '11111111-1111-1111-1111-111111111111';
const trajectoryId = '22222222-2222-2222-2222-222222222222';
const otherId = '33333333-3333-3333-3333-333333333333';
const directories: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});
function user(executionId: string, stepIndex: number, text: string): AgyRecord {
  return {
    type: 'CORTEX_STEP_TYPE_USER_INPUT',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      executionId,
      createdAt: '2026-11-13T00:00:00Z',
      sourceTrajectoryStepInfo: { trajectoryId, stepIndex, cascadeId: conversationId },
    },
    userInput: { userResponse: text },
  };
}
function snapshot(steps: AgyRecord[] = []): AgySnapshot {
  return { conversationId, trajectoryId, steps, executors: [], status: 'CASCADE_RUN_STATUS_IDLE' };
}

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

it('escalates an unknown startup pane across connection retries and recovers when native status arrives', async () => {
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
  expect(drift).not.toHaveBeenCalled();
  await sampleAfter(1);
  expect(f.runtime.status).toMatchObject({
    phase: 'attention', requiredAction: { reason: 'terminal', target: 'terminal' }, connection: { state: 'reconnecting' },
  });
  expect(drift).toHaveBeenCalledTimes(1);
  await sampleAfter(1);
  expect(connect).toHaveBeenCalledTimes(4);
  expect(drift).toHaveBeenCalledTimes(1);

  f.runtime.rpc = readyRpc;
  await sampleAfter(1);
  expect(f.runtime.status).toMatchObject({ phase: 'attention', connection: { state: 'connected' } });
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
/** Narrow test host: only the external contract boundaries exercised below exist. */
async function fixture() {
  const stateDir = await mkdtemp(join(tmpdir(), 'riffet-agy-backend-'));
  directories.push(stateDir);
  const root = join(stateDir, 'sessions', 'session'),
    geminiDir = join(root, 'native'),
    bridgeDir = join(root, 'workspace');
  const cwd = join(stateDir, 'project');
  await mkdir(cwd, { recursive: true });
  const session = {
    id: 'session',
    projectId: 'project',
    backendId: 'antigravity',
    nativeSessionId: conversationId,
    terminalId: 'terminal',
    configPending: false,
  };
  const context = { session, project: { id: 'project', cwd }, profile: { id: 'default', config: {} } } as unknown as AgentContext;
  const saved = new Map<string, AgentInteractionReceipt>(),
    pending: AgentRunRef[] = [];
  const inspect = vi.fn(async () => [12345]),
    emitEvent = vi.fn(),
    emit = vi.fn();
  const host = {
    error: (code: string, message: string) => Object.assign(new Error(message), { code }),
    view: { session: () => session, sessions: () => [session], terminal: () => ({ state: 'running' }) },
    terminals: {
      inspect,
      get: vi.fn(async () => ({ id: 'terminal', epoch: 1 })),
      screen: vi.fn(async () => '────────\n>\n────────'),
      interact: vi.fn(),
    },
    transcript: { wake: vi.fn() },
    emitEvent,
    emit,
    runs: { find: vi.fn(async () => pending) },
    commitDispatchFence: vi.fn(async () => {}),
    checkStopTarget: vi.fn(async () => {}),
    dialogs: { owns: () => false },
    interactionReceipts: {
      get: vi.fn(async (_id: string, requestId: string) => saved.get(requestId)),
      save: vi.fn(async (_id: string, requestId: string, receipt: AgentInteractionReceipt) => {
        saved.set(requestId, receipt);
        return receipt;
      }),
    },
  } as unknown as AgentHost;
  const runtime = {
    host,
    context,
    surface: new AgySurfaceReader(host.terminals, 'terminal'),
    launch: {
      root,
      geminiDir,
      bridgeDir,
      command: 'agy',
      args: [],
      marker: 'test-marker',
      nonce: 'test-nonce',
      terminalId: 'terminal',
      epoch: 1,
      startedAt: 1,
    },
    rpc: { snapshot: vi.fn(async () => runtime.snapshot), call: vi.fn(), stream: vi.fn(() => new Promise<void>(() => {})) },
    snapshot: snapshot(),
    status: { phase: 'idle', connection: { state: 'connected' } },
    models: [],
    stopped: false,
    stream: new AbortController(),
    streamId: conversationId,
    verifiedAt: Date.now(),
  } as any;
  const backend = new AntigravityBackend({ stateDir });
  vi.mocked(required).mockResolvedValue(runtime);
  const status = async (payload: AgyRecord) =>
    writeJson(join(root, 'bridge', 'status.json'), { nonce: runtime.launch.nonce, at: 10, payload });
  await status({ conversation_id: conversationId, agent_state: 'idle' });
  const hook = async (payload: AgyRecord) =>
    writeJson(join(root, 'bridge', `${conversationId}.json`), { nonce: runtime.launch.nonce, at: 10, payload });
  return { backend, runtime, host, context, session, root, geminiDir, bridgeDir, cwd, pending, saved, emitEvent, emit, status, hook };
}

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

it('persists the dispatch fence before the first paste and never retries terminal writes after failure', async () => {
  const f = await fixture(),
    operations: string[] = [];
  const request = {
    context: f.context,
    runId: 'run',
    commandId: 'command',
    input: { text: 'Hello', context: [], attachmentIds: [] },
    config: { mode: 'agent' },
  } as AgentSendRequest;
  vi.mocked(f.host.commitDispatchFence).mockImplementation(async () => {
    operations.push('fence');
  });
  const paste = vi.fn(async () => {
      operations.push('paste');
      throw new Error('terminal disconnected');
    }),
    keys = vi.fn();
  vi.mocked(f.host.terminals.interact).mockImplementation(async (_id, body) =>
    body({ screen: async () => '────────\n>\n────────', paste, keys } as any),
  );
  await expect(f.backend.send(f.host, request)).rejects.toThrow('terminal disconnected');
  expect(operations).toEqual(['fence', 'paste']);
  expect(keys).not.toHaveBeenCalled();
  const binding = vi.mocked(f.host.commitDispatchFence).mock.calls[0][1]!;
  expect(binding.terminal).toEqual({ id: 'terminal', epoch: 1 });
  expect(JSON.parse(binding.nativeInputBoundary!)).toMatchObject({ root: f.geminiDir, id: conversationId, trajectoryId, users: [] });
  f.pending.push({
    id: 'run',
    sessionId: 'session',
    commandId: 'command',
    state: 'interrupted',
    delivery: 'uncertain',
    renderedText: 'Hello',
    nativeInputBoundary: binding.nativeInputBoundary,
  });
  f.runtime.snapshot = snapshot([user('native-run', 0, 'Hello')]);
  await receipts(f.runtime);
  await receipts(f.runtime);
  expect(paste).toHaveBeenCalledTimes(1);
  expect(keys).not.toHaveBeenCalled();
  vi.mocked(f.host.commitDispatchFence).mockRejectedValueOnce(new Error('fence unavailable'));
  await expect(f.backend.send(f.host, request)).rejects.toThrow('fence unavailable');
  expect(paste).toHaveBeenCalledTimes(1);
});

it('preserves an operator attachment above the empty Antigravity input', async () => {
  const f = await fixture();
  const { frames: [sample] } = JSON.parse(await readFile(new URL('./fixtures/frames/attachment-tray.json', import.meta.url), 'utf8'));
  const paste = vi.fn(), keys = vi.fn();
  const surfaceFrame = async () => kit.surfaceFrameFromString(sample.rawLines.join('\n'), {
    ...sample, terminalId: 'terminal', paneId: '%1', epoch: 1, frameId: 1, styleAvailable: false,
  });
  vi.mocked(f.host.terminals.interact).mockImplementation(async (_id, body) =>
    body({ surfaceFrame, screen: async () => sample.rawLines.join('\n'), paste, keys }));
  await expect(f.backend.send(f.host, {
    context: f.context, runId: 'run', commandId: 'command', config: { mode: 'agent' },
    input: { text: 'hello', context: [], attachmentIds: [] },
  })).rejects.toMatchObject({ code: 'NATIVE_INPUT_NOT_TAKEN' });
  expect(paste).not.toHaveBeenCalled();
  expect(keys).not.toHaveBeenCalled();
  expect(f.host.commitDispatchFence).not.toHaveBeenCalled();
});

it('leaves an unchanged composer to native receipts after one Enter', async () => {
  const f = await fixture();
  const request = {
    context: f.context,
    runId: 'run-retry-enter',
    commandId: 'command-retry-enter',
    input: { text: 'Retry Enter prompt', context: [], attachmentIds: [] },
    config: { mode: 'agent' },
  } as AgentSendRequest;
  let screen = '────────\n>\n────────';
  const paste = vi.fn(async (text: string) => { screen = `────────\n> ${text}\n────────`; });
  const keys = vi.fn(async (_pressed: string[]) => {});
  vi.mocked(f.host.terminals.interact).mockImplementation(async (_id, body) =>
    body({ screen: async () => screen, paste, keys } as any),
  );
  await f.backend.send(f.host, request);
  expect(paste).toHaveBeenCalledTimes(1);
  expect(keys.mock.calls.map(([pressed]) => pressed)).toEqual([['Enter']]);
  expect(f.runtime.pendingSubmit).toBeDefined();
});

it('submits once after a paste expands the composer into the scrollback viewport', async () => {
  const f = await fixture();
  const { input, frames: [idle, pasted] } = JSON.parse(await readFile(new URL('./fixtures/frames/paste-compact-viewport.json', import.meta.url), 'utf8'));
  let sample = idle;
  let frameId = 0;
  const frame = (): kit.TerminalSurfaceFrame => ({
    ...kit.surfaceFrameFromString(sample.rawLines.join('\n'), {
      ...sample, terminalId: 'terminal', paneId: '%1', epoch: 1, frameId: ++frameId, styleAvailable: false,
    }),
    coverage: 'continuous', outputRevision: sample.outputRevision,
  });
  f.runtime.surface.observePushed(frame(), { id: 'terminal', epoch: 1 });
  const paste = vi.fn(async () => { sample = pasted; });
  const keys = vi.fn();
  vi.mocked(f.host.terminals.interact).mockImplementation(async (_id, body) =>
    body({ surfaceFrame: async () => frame(), screen: async () => sample.rawLines.join('\n'), paste, keys }),
  );

  await expect(f.backend.send(f.host, {
    context: f.context, runId: 'run', commandId: 'command', config: { mode: 'agent' },
    input: { text: input, context: [], attachmentIds: [] },
  })).resolves.toEqual({ state: 'submitted' });
  expect(paste).toHaveBeenCalledTimes(1);
  expect(keys).toHaveBeenCalledExactlyOnceWith(['Enter'], { expectOutputRevision: pasted.outputRevision });
});

it('never presses the second Enter when a numbered tool choice appears after 180 ms', async () => {
  const f = await fixture();
  const rule = '─'.repeat(24);
  let screen = `${rule}\n> \n${rule}`;
  let frameId = 0;
  const surfaceFrame = vi.fn(async () => kit.surfaceFrameFromString(screen, {
    styleAvailable: false, terminalId: 'terminal', paneId: '%1', epoch: 1, frameId: ++frameId,
    capturedAt: Date.now(), cols: 24, cursorX: 2, cursorY: 1, cursorVisible: true,
  }));
  const paste = vi.fn(async (text: string) => { screen = `${rule}\n> ${text}\n${rule}`; });
  const keys = vi.fn(async (_pressed: string[]) => {
    setTimeout(() => { screen += '\nRun this command?\n> 1. Yes, run command'; }, 180);
  });
  const legacyScreen = vi.fn(async () => `${rule}\n> hello\n${rule}`);
  vi.mocked(f.host.terminals.interact).mockImplementation(async (_id, body) =>
    body({ surfaceFrame, screen: legacyScreen, paste, keys }),
  );

  await expect(f.backend.send(f.host, {
    context: f.context, runId: 'run', commandId: 'command', config: { mode: 'agent' },
    input: { text: 'hello', context: [], attachmentIds: [] },
  })).resolves.toEqual({ state: 'submitted' });
  expect(keys.mock.calls.map(([pressed]) => pressed)).toEqual([['Enter']]);
  expect(legacyScreen).not.toHaveBeenCalled();
});

it('rejects diverged input branches and duplicate candidates while confirming large inputs by native identity', async () => {
  const f = await fixture(),
    large = 'x'.repeat(50_000),
    ancestor = user('ancestor', 0, 'One'),
    previous = user('previous', 1, 'Two');
  const baseline = snapshot([ancestor, previous]);
  f.pending.push({
    id: 'run',
    sessionId: 'session',
    commandId: 'command',
    state: 'interrupted',
    delivery: 'uncertain',
    renderedText: large,
    nativeInputBoundary: JSON.stringify({
      version: 1,
      root: f.geminiDir,
      id: conversationId,
      trajectoryId,
      users: baseline.steps.map((step, i) => agyStepIdentity(baseline, step, i)),
    }),
  });
  f.runtime.snapshot = snapshot([ancestor, user('replacement', 1, large)]);
  await receipts(f.runtime);
  expect(f.emitEvent).not.toHaveBeenCalled();
  f.runtime.snapshot = snapshot([ancestor, previous, user('new-execution', 2, large)]);
  await receipts(f.runtime);
  expect(f.emitEvent).toHaveBeenCalledTimes(1);
  expect(f.emitEvent.mock.calls[0][1]).toMatchObject({
    type: 'native_input_receipt',
    nativeTurnId: 'new-execution',
    runId: 'run',
    data: { commandId: 'command' },
  });
  f.emitEvent.mockClear();
  // A new frame is a new snapshot; the runtime never edits one in place.
  f.runtime.snapshot = { ...f.runtime.snapshot, steps: [...f.runtime.snapshot.steps, user('duplicate-execution', 3, large)] };
  await receipts(f.runtime);
  expect(f.emitEvent).not.toHaveBeenCalled();
  f.runtime.snapshot = { ...snapshot([ancestor, previous, user('new-execution', 2, large)]), trajectoryId: otherId };
  await receipts(f.runtime);
  expect(f.emitEvent).not.toHaveBeenCalled();
});

it('recovers a saved uncertain interaction after restart through reads without repeating its native write', async () => {
  const f = await fixture(),
    request = { permission: { actionDescription: 'Run command', resource: { action: 'command', target: 'echo hello' } } };
  const waiting = snapshot([
    {
      type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
      status: 'CORTEX_STEP_STATUS_WAITING',
      metadata: { executionId: 'execution' },
      requestedInteraction: request,
    },
  ]);
  const target = interactionOf(waiting)!;
  const response = { interactionId: target.view.id, revision: target.view.revision, requestId: 'answer', action: 'deny' };
  f.runtime.rpc.snapshot.mockResolvedValueOnce(waiting).mockRejectedValueOnce(new Error('reader disconnected'));
  f.runtime.rpc.call.mockRejectedValueOnce(new Error('reply lost'));
  await expect(f.backend.respond(f.host, f.context, response)).rejects.toThrow('reader disconnected');
  expect(f.saved.get('answer')?.result.status).toBe('uncertain');
  expect(f.runtime.rpc.call).toHaveBeenCalledTimes(1);
  const restarted = new AntigravityBackend({ stateDir: join(f.root, '..', '..') });
  const complete = snapshot([
    {
      ...waiting.steps[0],
      status: 'CORTEX_STEP_STATUS_ERROR',
      completedInteractions: [{ request, response: { trajectoryId, stepIndex: 0, permission: {} } }],
    },
  ]);
  f.runtime.rpc.snapshot.mockResolvedValue({ ...complete, trajectoryId: otherId });
  expect(await restarted.respond(f.host, f.context, response)).toEqual({ status: 'uncertain' });
  f.runtime.rpc.snapshot.mockResolvedValue(complete);
  expect(await restarted.respond(f.host, f.context, response)).toEqual({ status: 'completed' });
  expect(f.saved.get('answer')?.result.status).toBe('completed');
  expect(f.runtime.rpc.call).toHaveBeenCalledTimes(1);
  await expect(restarted.respond(f.host, f.context, { ...response, action: 'allow' })).rejects.toMatchObject({
    code: 'INTERACTION_REQUEST_CONFLICT',
  });
});

it('checks per-call MCP namespace, root and workspace and fences the binding when the TUI clears its conversation', async () => {
  const f = await fixture(),
    metadata = {
      'antigravity.google/conversation_id': conversationId,
      'antigravity.google/root_conversation_id': conversationId,
      'antigravity.google/artifacts_dir': join(f.geminiDir, 'antigravity-cli', 'brain', conversationId),
    };
  await f.hook({ conversationId, workspacePaths: [f.cwd], cwd: f.bridgeDir });
  await expect(validateMcp(hub(f.backend), f.runtime, metadata)).resolves.toBeUndefined();
  await expect(
    validateMcp(hub(f.backend), f.runtime, {
      conversation_id: conversationId,
      root_conversation_id: conversationId,
      artifacts_dir: metadata['antigravity.google/artifacts_dir'],
    }),
  ).rejects.toThrow('scope');
  await expect(validateMcp(hub(f.backend), f.runtime, { ...metadata, 'antigravity.google/root_conversation_id': otherId })).rejects.toThrow(
    'scope',
  );
  await expect(validateMcp(hub(f.backend), f.runtime, { ...metadata, 'antigravity.google/artifacts_dir': f.cwd })).rejects.toThrow(
    'artifacts',
  );
  await f.hook({ conversationId, workspacePaths: [f.cwd], cwd: '/outside' });
  await expect(validateMcp(hub(f.backend), f.runtime, metadata)).rejects.toThrow('workspace');
  const extraDir = join(f.root, 'assistant-runtime');
  await mkdir(extraDir, { recursive: true });
  f.runtime.launch.args = ['--add-dir', f.bridgeDir, '--add-dir', extraDir];
  await f.hook({ conversationId, workspacePaths: [extraDir, f.bridgeDir, f.cwd], cwd: extraDir });
  await expect(validateMcp(hub(f.backend), f.runtime, metadata)).resolves.toBeUndefined();
  await f.hook({ conversationId, workspacePaths: [extraDir], cwd: extraDir });
  await expect(validateMcp(hub(f.backend), f.runtime, metadata)).rejects.toThrow('workspace');
  await f.hook({ conversationId, workspacePaths: [f.cwd], cwd: f.bridgeDir });
  await f.status({ conversation_id: '', agent_state: 'idle' });
  await poll(hub(f.backend), f.runtime);
  expect(f.runtime.status.connection.state).toBe('conflict');
  expect(f.session.nativeSessionId).toBe(conversationId);
  expect(f.runtime.stream.signal.aborted).toBe(true);
  await expect(validateMcp(hub(f.backend), f.runtime, metadata)).rejects.toThrow('offline');
});

it('accepts Riffet MCP readiness for members with delegations disabled (without list_wakeups)', async () => {
  const f = await fixture();
  const name = mcpServerName('session');
  await writeJson(mcpConfigPath(f.runtime.launch), { mcpServers: { [name]: { command: 'node', args: [] } } });
  f.runtime.rpc.call.mockResolvedValueOnce({
    isLoading: false,
    states: [
      {
        spec: { serverName: name },
        status: 'MCP_SERVER_STATUS_READY',
        tools: [{ name: 'read_context' }, { name: 'notify_user' }],
      },
    ],
  });
  await expect(mcpReady(f.runtime, { screen: async () => '', paste: async () => {}, keys: async () => {} } as any)).resolves.toBeUndefined();
});

it('handles /new topic reset for standing conversations and archives the previous nativeSessionId', async () => {
  const f = await fixture();
  const stop = vi.fn(async () => {});
  const updateSession = vi.fn(async () => f.session);
  const setNativeSessionId = vi.fn(async () => f.session);
  f.host.session = vi.fn(async () => f.session) as any;
  f.host.terminals.stop = stop;
  f.host.updateSession = updateSession as any;
  f.host.setNativeSessionId = setNativeSessionId as any;
  f.host.withSessionLock = (async (_id: string, fn: () => Promise<unknown>) => fn()) as any;
  f.host.standing = { launch: () => undefined, newTopic: (_id: string, text: string) => text.trim() === '/new' };

  const result = await f.backend.send(f.host, {
    context: f.context,
    runId: 'run-new',
    commandId: 'cmd-new',
    input: { text: '/new', context: [], attachmentIds: [] },
    config: { mode: 'agent' },
  } as AgentSendRequest);

  expect(result).toEqual({ state: 'settled' });
  expect(f.host.commitDispatchFence).toHaveBeenCalledWith('run-new', {
    slashCommand: true,
    renderedText: '/new',
    nativeSessionId: conversationId,
  });
  expect(stop).toHaveBeenCalledWith('terminal');
  expect(updateSession).toHaveBeenCalledWith('session', { previousNativeSessionIds: [conversationId], terminalId: undefined });
  expect(setNativeSessionId).toHaveBeenCalledWith('session', undefined);
  expect(updateSession.mock.invocationCallOrder[0]!).toBeLessThan(stop.mock.invocationCallOrder[0]!);
  expect(setNativeSessionId.mock.invocationCallOrder[0]!).toBeLessThan(stop.mock.invocationCallOrder[0]!);
});

it('proves passive input release and later-turn release without launching or mutating the runtime', async () => {
  const f = await fixture();
  hub(f.backend).runtimes.set('session', f.runtime);
  f.host.transcript.drain = vi.fn(async () => {});
  f.host.terminals.screen = vi.fn(async () => '────────\n>\n────────');
  const boundary = JSON.stringify({
    version: 1,
    root: f.geminiDir,
    nonce: f.runtime.launch.nonce,
    id: conversationId,
    trajectoryId,
    users: [],
  });
  const droppedRun: AgentRunRef = {
    id: 'run-dropped',
    sessionId: 'session',
    commandId: 'cmd-dropped',
    state: 'interrupted',
    delivery: 'uncertain',
    nativeSessionId: conversationId,
    renderedText: 'Dropped prompt',
    inputSentAt: Date.parse('2026-11-13T00:00:00Z'),
    nativeInputBoundary: boundary,
  };

  expect(await f.backend.canReleaseInput(f.host, f.context, droppedRun)).toBe(true);
  expect(await f.backend.canReleaseAfterLaterTurn(f.host, f.context, droppedRun)).toBe(false);

  // Add a later completed turn with a different prompt: both release checks pass.
  const laterUser = {
    ...user('later-exec', 0, 'Later prompt'),
    metadata: {
      executionId: 'later-exec',
      createdAt: '2026-11-13T00:05:00Z',
      sourceTrajectoryStepInfo: { trajectoryId, stepIndex: 0, cascadeId: conversationId },
    },
  };
  f.runtime.snapshot = {
    ...snapshot([laterUser]),
    executors: [{ executionId: 'later-exec', terminationReason: 'TERMINATION_REASON_NO_TOOL_CALL', lastStepIdx: 0 }],
  };
  expect(await f.backend.canReleaseAfterLaterTurn(f.host, f.context, droppedRun)).toBe(true);

  // If the dropped prompt itself actually appears in the snapshot, release is refused.
  f.runtime.snapshot = snapshot([user('recorded-exec', 0, 'Dropped prompt')]);
  expect(await f.backend.canReleaseInput(f.host, f.context, droppedRun)).toBe(false);
});

it('matches image-only receipts and extracts sanitized startup errors', async () => {
  const f = await fixture();
  const boundary = JSON.stringify({ version: 1, root: f.geminiDir, id: conversationId, trajectoryId, users: [] });
  f.pending.push({
    id: 'run-img',
    sessionId: 'session',
    commandId: 'cmd-img',
    state: 'running',
    renderedText: '',
    nativeInputBoundary: boundary,
  });
  f.runtime.snapshot = snapshot([
    {
      type: 'CORTEX_STEP_TYPE_USER_INPUT',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: {
        executionId: 'img-exec',
        createdAt: '2026-11-13T00:00:00Z',
        sourceTrajectoryStepInfo: { trajectoryId, stepIndex: 0, cascadeId: conversationId },
      },
      userInput: { userResponse: '', images: [{ mimeType: 'image/jpeg', base64Data: 'AAAA' }] },
    },
  ]);
  await receipts(f.runtime);
  expect(f.emitEvent).toHaveBeenCalledWith(
    'session',
    expect.objectContaining({ type: 'native_input_receipt', runId: 'run-img', nativeTurnId: 'img-exec' }),
  );

  expect(f.backend.terminal.startupError('Error: Authentication failed')).toContain('Authentication failed');
  expect(f.backend.terminal.startupError('Antigravity\n? for shortcuts')).toBeUndefined();
});

it('stays idle with background activity (never stuck in starting) when foreground finishes with a detached background task', async () => {
  const f = await fixture();
  f.runtime.snapshot = snapshot([]);
  f.runtime.rpc = {
    snapshot: async () => snapshot([]),
    call: async () => ({}),
    stream: async (_id: string, _onUpdate: unknown, signal: AbortSignal) =>
      await new Promise<void>(resolve => {
        signal.addEventListener('abort', () => resolve(), { once: true });
      }),
    close() {},
  } as never;
  const status = { conversation_id: conversationId, agent_state: 'idle', task_count: 1 };
  expect(foregroundIdle(f.runtime, status)).toBe(true);
  expect(idle(f.runtime, status)).toBe(false);

  await f.status(status);
  await poll(hub(f.backend), f.runtime);
  expect(f.runtime.status.phase).toBe('idle');
  expect(f.runtime.status.activity).toEqual({ compacting: false, background: 1 });
  expect(f.runtime.status.runtimeControl?.actions?.map((action: { id: string }) => action.id)).toContain('stop-current');
  f.runtime.stream?.abort();
});

it('releases or auto-releases an unidentified Turn-1 uncertain input even after terminal drawer epoch drift', async () => {
  const f = await fixture();
  delete f.context.session.nativeSessionId;
  f.runtime.snapshot = undefined;
  await f.status({ conversation_id: '', agent_state: 'idle' });
  hub(f.backend).runtimes.set('session', f.runtime);
  f.host.transcript.drain = vi.fn(async () => {});
  let screen = '────────\n>\n────────';
  let terminalEpoch = 4;
  f.host.terminals.screen = vi.fn(async () => screen);
  f.host.terminals.get = vi.fn(async () => ({ id: 'terminal', state: 'running' as const, epoch: terminalEpoch }));
  const turn1Boundary = JSON.stringify({
    version: 1,
    root: f.geminiDir,
    nonce: f.runtime.launch.nonce,
    users: [],
  });
  const turn1Run: AgentRunRef = {
    id: 'run-turn1',
    sessionId: 'session',
    commandId: 'cmd-turn1',
    state: 'interrupted',
    delivery: 'uncertain',
    renderedText: 'First turn prompt',
    inputSentAt: Date.parse('2026-11-13T00:00:00Z'),
    nativeInputBoundary: turn1Boundary,
  };

  expect(await f.backend.canReleaseInput(f.host, f.context, turn1Run)).toBe(true);
  expect(await f.backend.canReleaseAfterLaterTurn(f.host, f.context, turn1Run)).toBe(false);

  // Numbered confirmation under the composer, non-empty composer, wrong nonce, or lost ownership blocks release.
  screen = '────────\n>\n────────\n> 1. Yes';
  expect(await f.backend.canReleaseInput(f.host, f.context, turn1Run)).toBe(false);
  screen = '────────\n> residual draft\n────────';
  expect(await f.backend.canReleaseInput(f.host, f.context, turn1Run)).toBe(false);
  screen = '────────\n>\n────────';
  expect(
    await f.backend.canReleaseInput(f.host, f.context, {
      ...turn1Run,
      nativeInputBoundary: JSON.stringify({ version: 1, root: f.geminiDir, nonce: 'wrong-nonce', users: [] }),
    }),
  ).toBe(false);
  vi.mocked(f.host.terminals.inspect).mockResolvedValueOnce([]);
  expect(await f.backend.canReleaseInput(f.host, f.context, turn1Run)).toBe(false);

  // Once a later conversation/turn completes on that runtime without the Turn-1 prompt, auto-release succeeds.
  f.context.session.nativeSessionId = conversationId;
  await f.status({ conversation_id: conversationId, agent_state: 'idle' });
  const laterUser = {
    ...user('later-exec', 0, 'Second turn prompt'),
    metadata: {
      executionId: 'later-exec',
      createdAt: '2026-11-13T00:05:00Z',
      sourceTrajectoryStepInfo: { trajectoryId, stepIndex: 0, cascadeId: conversationId },
    },
  };
  f.runtime.snapshot = {
    ...snapshot([laterUser]),
    executors: [{ executionId: 'later-exec', terminationReason: 'TERMINATION_REASON_NO_TOOL_CALL', lastStepIdx: 0 }],
  };
  expect(await f.backend.canReleaseAfterLaterTurn(f.host, f.context, turn1Run)).toBe(true);
});

const realSetTimeout = globalThis.setTimeout;

async function runFake<T>(task: Promise<T>, maxMs = 20_000): Promise<T> {
  let settled = false;
  void task.then(() => { settled = true; }, () => { settled = true; });
  let elapsed = 0;
  const wallDeadline = performance.now() + 10_000;
  while (!settled && performance.now() < wallDeadline) {
    await new Promise<void>(resolve => setImmediate(resolve));
    if (settled) break;
    if (vi.getTimerCount() > 0 && elapsed < maxMs) {
      await vi.advanceTimersByTimeAsync(40);
      elapsed += 40;
    } else {
      await new Promise<void>(resolve => realSetTimeout(resolve, 5));
    }
  }
  return await task;
}

it('settles Turn-1 interrupt cleanly when exited or when no conversation bound without sending Ctrl-C', async () => {
  const f = await fixture();
  delete f.context.session.nativeSessionId;
  f.runtime.snapshot = undefined;
  await f.status({ conversation_id: '', agent_state: 'idle' });

  // Case 1: terminal already exited before interrupt ran.
  vi.mocked(required).mockClear();
  vi.mocked(f.host.terminals.get).mockResolvedValueOnce({ id: 'terminal', state: 'exited', epoch: 1 });
  const onConfirmed = vi.fn();
  await expect(f.backend.interrupt(f.host, f.context, { onConfirmed })).resolves.toEqual({ kind: 'already_ended' });
  expect(onConfirmed).toHaveBeenCalledExactlyOnceWith({ kind: 'already_ended' });
  expect(required).not.toHaveBeenCalled();

  // Case 2: runtime is alive and idle with no bound cascade and an unsubmitted residual draft.
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  f.pending.push({
    id: 'run-turn1',
    sessionId: 'session',
    commandId: 'cmd-turn1',
    state: 'interrupted',
    delivery: 'uncertain',
    renderedText: 'leftover draft',
    nativeInputBoundary: JSON.stringify({ version: 1, root: f.geminiDir, nonce: f.runtime.launch.nonce, users: [] }),
  });
  let screen = '────────\n> unrelated human draft\n────────';
  const pressedKeys: string[][] = [];
  vi.mocked(f.host.terminals.interact).mockImplementation(async (_id, body) =>
    body({
      screen: async () => screen,
      paste: vi.fn(),
      keys: vi.fn(async (keys: string[]) => {
        pressedKeys.push(keys);
        if (keys.includes('BSpace') || keys.includes('C-u')) screen = '────────\n>\n────────';
      }),
    } as any),
  );

  // Unrelated human draft must never be wiped.
  onConfirmed.mockClear();
  await expect(runFake(f.backend.interrupt(f.host, f.context, { onConfirmed }))).rejects.toMatchObject({ code: 'NATIVE_INTERRUPT_UNCONFIRMED' });
  expect(onConfirmed).not.toHaveBeenCalled();
  expect(pressedKeys).toEqual([]);

  // A new operator may have typed the same text after the first lease ended.
  screen = '────────\n> leftover draft\n────────';
  await expect(runFake(f.backend.interrupt(f.host, f.context, { onConfirmed }))).rejects.toMatchObject({ code: 'NATIVE_INTERRUPT_UNCONFIRMED' });
  expect(onConfirmed).not.toHaveBeenCalled();
  expect(pressedKeys).toEqual([]);
  expect(f.runtime.rpc.call).not.toHaveBeenCalled();

  // Case 3: an already-released Turn-1 run does not make CLI_BUSY block stopping before Turn 2 starts.
  f.pending[0]!.queueReleasedAt = new Date().toISOString();
  vi.mocked(f.host.terminals.interact).mockClear();
  await f.status({ conversation_id: '', agent_state: 'initializing' });
  f.runtime.status = { phase: 'starting', connection: { state: 'reconnecting' } };
  f.runtime.rpc = undefined as any;
  vi.mocked(required).mockRejectedValueOnce(f.host.error('CLI_BUSY', 'Antigravity is not ready', 409));
  await expect(f.backend.interrupt(f.host, f.context)).resolves.toEqual({ kind: 'already_ended' });
  expect(f.host.terminals.interact).not.toHaveBeenCalled();
});

it('waits for the input area to respond before a single Enter and never retries an unconfirmed attachment', async () => {
  const makeRequest = (id: string, text: string, attachmentIds: string[] = []): AgentSendRequest => ({
    context: undefined as any,
    runId: `run-${id}`,
    commandId: `cmd-${id}`,
    input: { text, context: [], attachmentIds },
    config: { mode: 'agent' },
  });

  // 1. Delayed paste lands just before the 4 s paste window ends -> proceeds cleanly to Enter.
  {
    vi.useRealTimers();
    const f = await fixture();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    let screen = '────────\n>\n────────';
    let checks = 0;
    const paste = vi.fn(async () => {});
    const keys = vi.fn(async (pressed: string[]) => {
      if (pressed.includes('Enter')) screen = '────────\n>\n────────';
    });
    vi.mocked(f.host.terminals.interact).mockImplementation(async (_id, body) =>
      body({
        screen: async () => {
          checks += 1;
          if (checks >= 10 && !keys.mock.calls.length) screen = '────────\n> Delayed prompt\n────────';
          return screen;
        },
        paste,
        keys,
      } as any),
    );
    const req = { ...makeRequest('delayed', 'Delayed prompt'), context: f.context };
    await expect(runFake(f.backend.send(f.host, req))).resolves.toEqual({ state: 'submitted' });
    expect(paste).toHaveBeenCalledTimes(1);
    expect(keys.mock.calls.map(([pressed]) => pressed)).toEqual([['Enter']]);
  }

  // Stage each attachment before the text and Enter.
  {
    vi.useRealTimers();
    const f = await fixture();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    f.host.readAttachment = vi.fn(async (id: string) => ({
      attachment: { id, mimeType: 'image/png', name: `${id}.png`, path: join(f.root, 'uploads', `${id}.png`) },
      data: new Uint8Array([1, 2, 3]),
    })) as any;
    let pastes = 0;
    let screen = '────────\n>\n────────';
    const pressed: string[][] = [];
    vi.mocked(f.host.terminals.interact).mockImplementation(async (_id, body) =>
      body({
        screen: async () => screen,
        paste: vi.fn(async () => {
          pastes += 1;
          if (pastes === 1) screen = '────────\n> 1 media attached\n────────';
        }),
        keys: vi.fn(async (keys: string[]) => { pressed.push(keys); }),
      } as any),
    );
    const req = { ...makeRequest('img-leftover', 'with two images', ['img1', 'img2']), context: f.context };
    await expect(runFake(f.backend.send(f.host, req))).rejects.toMatchObject({ code: 'AGY_INPUT_UNCONFIRMED' });
    expect(pressed.flat()).not.toContain('Enter');
  }

  {
    vi.useRealTimers();
    const f = await fixture();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    let screen = '────────\n>\n────────';
    const pressed: string[][] = [];
    vi.mocked(f.host.terminals.interact).mockImplementation(async (_id, body) =>
      body({
        screen: async () => screen,
        paste: vi.fn(async (text: string) => { screen = `────────\n> ${text}\n────────`; }),
        keys: vi.fn(async (keys: string[]) => { pressed.push(keys); }),
      } as any),
    );
    const req = { ...makeRequest('post-enter', 'Stuck after Enter'), context: f.context };
    await expect(runFake(f.backend.send(f.host, req))).resolves.toMatchObject({ state: 'submitted' });
    expect(pressed.flat()).toEqual(['Enter']);
    expect(f.runtime.pendingSubmit).toBeDefined();
  }
});

it.each([true, false])('requires replaceInput=%s to clear an idle composer before pasting', async replaceInput => {
  const f = await fixture();
  const rule = '─'.repeat(32);
  const draft = 'operator draft';
  let screen = `  ▸ 📎 1 media attached (image/png)  (ctrl+o to expand)\n${rule}\n> ${draft}\n${rule}`;
  const paste = vi.fn(async () => { screen = `${rule}\n> response to paste\n${rule}`; });
  const keys = vi.fn(async (pressed: string[]) => {
    if (pressed[0] === 'Escape') screen = `${rule}\n>\n${rule}`;
  });
  vi.mocked(f.host.terminals.interact).mockImplementation(async (_id, body) =>
    body({ screen: async () => screen, paste, keys }),
  );

  const send = f.backend.send(f.host, {
    context: f.context, runId: 'run', commandId: 'command', config: { mode: 'agent' }, replaceInput,
    input: { text: 'Riffet prompt', context: [], attachmentIds: [] },
  });
  if (replaceInput) {
    await expect(send).resolves.toEqual({ state: 'submitted' });
    expect(keys.mock.calls.map(([pressed]) => pressed)).toEqual([['Escape', 'Escape'], ['Enter']]);
    expect(paste).toHaveBeenCalledExactlyOnceWith('Riffet prompt', false, {});
  } else {
    await expect(send).rejects.toMatchObject({ code: 'NATIVE_INPUT_NOT_TAKEN' });
    expect(f.host.commitDispatchFence).not.toHaveBeenCalled();
    expect(paste).not.toHaveBeenCalled();
    expect(keys).not.toHaveBeenCalled();
    expect(screen).toContain(draft);
  }
});

it('surfaces terminal attention when an idle composer is blocked by a feedback survey or dialog and clears once empty', async () => {
  const f = await fixture();
  const h = hub(f.backend);
  h.runtimes.set(f.session.id, f.runtime);
  const survey = [
    '⚠ agent executor error: generating and executing: Error 502',
    '',
    " How's the CLI experience so far? Help us improve:",
    ' [1] Good  [2] Fine  [3] Bad  [0] Skip',
    '',
    '? for shortcuts',
  ].join('\n');
  let screenText = survey;
  f.host.terminals.screen = vi.fn(async () => screenText);
  vi.mocked(f.host.terminals.interact).mockImplementation(async (_id, body) =>
    body({ screen: async () => screenText, paste: vi.fn(), keys: vi.fn() } as any),
  );

  await expect(f.backend.send(f.host, {
    context: f.context,
    runId: 'run-blocked',
    commandId: 'cmd-blocked',
    input: { text: 'Continue', context: [], attachmentIds: [] },
    config: { mode: 'agent' },
  } as AgentSendRequest)).rejects.toMatchObject({ code: 'CLI_INTERACTION_REQUIRED' });
  expect(f.host.commitDispatchFence).not.toHaveBeenCalled();
  expect(f.runtime.status).toMatchObject({
    phase: 'attention',
    requiredAction: { reason: 'terminal', target: 'terminal' },
  });
  expect(f.runtime.status.runtimeControl?.actions).toBeUndefined();

  // Polling while still blocked keeps attention; once the user clears the survey, idle resumes.
  await poll(h, f.runtime);
  expect(f.runtime.status).toMatchObject({
    phase: 'attention',
    requiredAction: { reason: 'terminal', target: 'terminal' },
  });
  screenText = '────────\n>\n────────';
  await poll(h, f.runtime);
  expect(f.runtime.status.phase).toBe('idle');
  expect(f.runtime.status.requiredAction).toBeUndefined();
  clearTimeout(f.runtime.timer);
});

it('holds a pane in tmux copy mode, escalates unknown once at eight seconds and wakes the queue on clear', async () => {
  const f = await fixture();
  const h = hub(f.backend);
  h.runtimes.set(f.session.id, f.runtime);
  const drift = vi.fn();
  f.host.reportSurfaceDrift = drift;
  let paneInMode = true;
  let capturedAt = Date.now();
  let frameId = 0;
  f.host.terminals.surfaceFrame = vi.fn(async () => kit.surfaceFrameFromString('────────\n> \n────────', {
    styleAvailable: false, terminalId: 'terminal', paneId: '%1', epoch: 1,
    frameId: ++frameId, capturedAt, cols: 8, cursorX: 2, cursorY: 1, cursorVisible: true, paneInMode,
  }));
  await poll(h, f.runtime);
  expect(f.backend.dispatchHold(f.host, f.context)).toBe('turn_running');
  capturedAt += 7_999;
  await poll(h, f.runtime);
  expect(drift).not.toHaveBeenCalled();
  capturedAt += 1;
  await poll(h, f.runtime);
  expect(f.runtime.status).toMatchObject({ phase: 'attention', requiredAction: { reason: 'terminal', target: 'terminal' } });
  expect(f.backend.dispatchHold(f.host, f.context)).toBe('attention');
  expect(drift).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ paneInMode: true, terminalId: 'terminal', epoch: 1 }),
    expect.objectContaining({ reason: 'terminal_blocker', escalationReady: true }),
  );
  await poll(h, f.runtime);
  expect(drift).toHaveBeenCalledTimes(1);

  const wake = vi.fn();
  h.watchers.set(f.session.id, new Set([wake]));
  paneInMode = false;
  await poll(h, f.runtime);
  expect(f.runtime.status.phase).toBe('idle');
  expect(f.runtime.status.requiredAction).toBeUndefined();
  expect(f.backend.dispatchHold(f.host, f.context)).toBeNull();
  expect(wake).toHaveBeenCalled();
});

it('wakes polling via watchSurface without re-pressing Enter on rapid redraws', async () => {
  const f = await fixture();
  const h = hub(f.backend);
  h.runtimes.set(f.session.id, f.runtime);
  const rule = '─'.repeat(24);
  let screen = `${rule}\n> \n${rule}`;
  let frameId = 0;
  const listeners = new Set<(frame: kit.TerminalSurfaceFrame, reason?: string) => void>();
  const watchOpts: Array<kit.SurfaceWatchOptions | undefined> = [];
  const unwatchSpy = vi.fn();
  const mkFrame = () => kit.surfaceFrameFromString(screen, {
    styleAvailable: false, terminalId: 'terminal', paneId: '%1', epoch: 1, frameId: ++frameId,
    capturedAt: Date.now(), cols: 24, cursorX: 2, cursorY: 1, cursorVisible: true,
  });
  const surfaceFrameSpy = vi.fn(async () => mkFrame());
  f.host.terminals.surfaceFrame = surfaceFrameSpy;
  f.host.terminals.watchSurface = vi.fn((_id, listener, options) => {
    watchOpts.push(options);
    listeners.add(listener);
    return () => { listeners.delete(listener); unwatchSpy(); };
  });

  // 1. schedule attaches watchSurface; pushing a dialog frame consumes it directly via observePushed (no redundant surfaceFrame RPC).
  schedule(h, f.runtime);
  expect(listeners.size).toBe(1);
  screen = `${rule}\n> \n${rule}\n> 1. Yes, allow`;
  for (const listener of listeners) listener(mkFrame(), 'quiet');
  await kit.waitFor(() => f.runtime.status.phase === 'attention', { timeoutMs: 500, intervalMs: 15 });
  expect(f.runtime.status).toMatchObject({ phase: 'attention', requiredAction: { reason: 'terminal', target: 'terminal' } });
  expect(surfaceFrameSpy).not.toHaveBeenCalled();

  // Clear dialog back to idle before testing submitComposer with rapid watchSurface wakes.
  screen = `${rule}\n> \n${rule}`;
  for (const listener of listeners) listener(mkFrame(), 'quiet');
  await kit.waitFor(() => f.runtime.status.phase === 'idle', { timeoutMs: 500, intervalMs: 15 });
  expect(surfaceFrameSpy).not.toHaveBeenCalled();

  const emittedDuringSend: NativeStatus[] = [];
  const originalEmit = f.host.emit;
  f.host.emit = vi.fn((sessionId, event) => {
    if (event.type === 'status') emittedDuringSend.push(event.status);
    originalEmit(sessionId, event);
  });

  // Keep the first post-paste frame empty so the staging watch must wake on the redraw.
  const paste = vi.fn(async (text: string) => {
    setTimeout(() => {
      screen = `${rule}\n> ${text}\n${rule}`;
      for (const listener of listeners) listener(mkFrame(), 'sync');
    }, 10);
  });
  const keys = vi.fn(async (_pressed: string[]) => {
    // Emit rapid intermediate redraws at 30ms, 60ms, 120ms, then the 180ms numbered choice overlay.
    for (const delayMs of [30, 60, 120]) {
      setTimeout(() => { for (const listener of listeners) listener(mkFrame(), 'sync'); }, delayMs);
    }
    setTimeout(() => {
      screen += '\nRun this command?\n> 1. Yes, run command';
      for (const listener of listeners) listener(mkFrame(), 'sync');
    }, 180);
  });
  vi.mocked(f.host.terminals.interact).mockImplementation(async (_id, body) =>
    body({ surfaceFrame: async () => mkFrame(), screen: async () => screen, paste, keys }),
  );

  await expect(f.backend.send(f.host, {
    context: f.context, runId: 'run-wake', commandId: 'cmd-wake', config: { mode: 'agent' },
    input: { text: 'hello', context: [], attachmentIds: [] },
  })).resolves.toEqual({ state: 'submitted' });
  expect(keys.mock.calls.map(([pressed]) => pressed)).toEqual([['Enter']]);
  expect(watchOpts.some(opt => opt?.watchRowsFromBottom === 18)).toBe(true);
  // Mid-paste / pre-working watchSurface pushes must never flash attention/requiredAction:terminal.
  await new Promise(resolve => setTimeout(resolve, 60));
  expect(emittedDuringSend.some(s => s.requiredAction?.reason === 'terminal')).toBe(false);
  expect(f.runtime.status.phase).toBe('busy');
  expect(f.runtime.status.requiredAction).toBeUndefined();

  // 2. Passive draft edits leave the session and its queue idle.
  f.runtime.pendingSubmit = undefined;
  screen = `${rule}\n> human draft\n${rule}`;
  for (const listener of listeners) listener(mkFrame(), 'quiet');
  await kit.waitFor(() => f.backend.dispatchHold(f.host, f.context) === null, { timeoutMs: 500, intervalMs: 15 });
  expect(f.runtime.status.phase).toBe('idle');
  expect(f.runtime.status.requiredAction).toBeUndefined();

  screen = `${rule}\n> \n${rule}`;
  for (const listener of listeners) listener(mkFrame(), 'quiet');
  await kit.waitFor(() => f.backend.dispatchHold(f.host, f.context) === null, { timeoutMs: 500, intervalMs: 15 });
  expect(f.runtime.status.phase).toBe('idle');

  // 3. detach unsubscribes watchSurface and disposes surface watchers cleanly.
  f.backend.detach(f.host, f.session.id);
  expect(unwatchSpy).toHaveBeenCalled();
  expect(listeners.size).toBe(0);
});

it('forwards writePaste/writeKeys atomic guards and receipt anchoring across image + text staging via stageAndSubmitComposer', async () => {
  const f = await fixture();
  const rule = '─'.repeat(32);
  let screen = `● Transcript mentions [Image #0]\n${rule}\n> \n${rule}`;
  let frameId = 0;
  let outputRevision = 20;
  const surfaceEpoch = 11;
  const mkFrame = (): kit.TerminalSurfaceFrame => ({
    ...kit.surfaceFrameFromString(screen, {
      styleAvailable: false, terminalId: 'terminal', paneId: '%1', epoch: 1, frameId: ++frameId,
      capturedAt: Date.now(), cols: 40, cursorX: 2, cursorY: 2, cursorVisible: true,
    }),
    outputRevision,
    surfaceEpoch,
    modes: { bracketedPaste: true, applicationCursor: false, focusReporting: false, kittyKeyboardFlags: 0 },
  });
  f.host.readAttachment = vi.fn(async (id: string) => ({
    attachment: { id, mimeType: 'image/png', name: `${id}.png`, path: join(f.root, 'uploads', `${id}.png`) },
    data: new Uint8Array([1, 2, 3]),
  })) as any;

  const writePaste = vi.fn(async (value: string, _submit: boolean, _opts?: unknown): Promise<kit.TerminalWriteReceipt> => {
    const receipt = { outputRevision, surfaceEpoch };
    if (value.endsWith('.png')) {
      screen = `● Transcript mentions [Image #0]\n${rule}\n> [Image #1]\n${rule}`;
    } else {
      screen = `● Transcript mentions [Image #0]\n${rule}\n> [Image #1] ${value}\n${rule}`;
    }
    outputRevision += 1;
    return receipt;
  });
  const writeKeys = vi.fn(async (keys: string[], _opts?: unknown): Promise<kit.TerminalWriteReceipt> => {
    const receipt = { outputRevision, surfaceEpoch };
    if (keys.includes('Enter')) {
      screen = `● Transcript mentions [Image #0]\n${rule}\n> \n${rule}`;
      outputRevision += 1;
    }
    return receipt;
  });
  vi.mocked(f.host.terminals.interact).mockImplementation(async (_id, body) =>
    body({
      surfaceFrame: async () => mkFrame(),
      screen: async () => screen,
      paste: async () => { throw new Error('expected writePaste'); },
      keys: async () => { throw new Error('expected writeKeys'); },
      writePaste,
      writeKeys,
    }),
  );

  await expect(f.backend.send(f.host, {
    context: f.context,
    runId: 'run-img-text',
    commandId: 'cmd-img-text',
    config: { mode: 'agent' },
    input: { text: 'caption here', context: [], attachmentIds: ['shot'] },
  })).resolves.toEqual({ state: 'submitted' });

  expect(writePaste).toHaveBeenCalledTimes(2);
  expect(writePaste).toHaveBeenNthCalledWith(1, expect.stringContaining('.png'), false, { requireBracketedPaste: true, expectSurfaceEpoch: surfaceEpoch, expectOutputRevision: 20 });
  expect(writePaste).toHaveBeenNthCalledWith(2, 'caption here', false, { requireBracketedPaste: true, expectSurfaceEpoch: surfaceEpoch, expectOutputRevision: 21 });
  expect(writeKeys).toHaveBeenCalledExactlyOnceWith(['Enter'], { expectSurfaceEpoch: surfaceEpoch, expectOutputRevision: outputRevision - 1 });
});
