import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { AgentRunRef, AgentSendRequest } from '@riffet/plugin-api/experimental/agent';
import * as kit from '@riffet/plugin-api/kit';
import { AntigravityBackend } from './backend.js';
import { writeJson } from './bridge.js';
import { interactionOf } from './interactions.js';
import { mcpConfigPath, mcpReady, mcpServerName, validateMcp } from './mcp-scope.js';
import { poll } from './poll.js';
import { receipts } from './receipts.js';
import { foregroundIdle, idle } from './runtime.js';
import { agyStepIdentity } from './transcript.js';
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
