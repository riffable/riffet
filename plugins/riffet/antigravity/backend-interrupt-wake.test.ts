import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { NativeStatus } from '@contracts';
import type { AgentSendRequest } from '@riffet/plugin-api/experimental/agent';
import * as kit from '@riffet/plugin-api/kit';
import { required } from './lifecycle.js';
import { poll, schedule } from './poll.js';
import {
  hub,
  directories,
  fixture,
  runFake,
} from './backend-harness.js';

vi.mock('./lifecycle.js', async importOriginal => ({ ...(await importOriginal<typeof import('./lifecycle.js')>()), required: vi.fn() }));

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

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

it.each([
  { paneInMode: true, reason: 'terminal_blocker' },
  { paneInMode: false, reason: 'missing_composer' },
])('holds input before and after surface escalation for $reason, then wakes the queue on recovery', async ({ paneInMode, reason }) => {
  const f = await fixture();
  const h = hub(f.backend);
  h.runtimes.set(f.session.id, f.runtime);
  const drift = vi.fn();
  f.host.reportSurfaceDrift = drift;
  let blocked = true;
  const idle = '────────\n> \n────────';
  let capturedAt = Date.now();
  let frameId = 0;
  f.host.terminals.surfaceFrame = vi.fn(async () => kit.surfaceFrameFromString(blocked && !paneInMode ? 'Unknown' : idle, {
    styleAvailable: false, terminalId: 'terminal', paneId: '%1', epoch: 1,
    frameId: ++frameId, capturedAt, cols: 8, cursorX: 2, cursorY: 1, cursorVisible: true, paneInMode: blocked && paneInMode,
  }));
  await poll(h, f.runtime);
  expect(f.runtime.status.phase).toBe('idle');
  expect(f.backend.dispatchHold(f.host, f.context)).toBe('turn_running');
  capturedAt += 7_999;
  await poll(h, f.runtime);
  expect(drift).not.toHaveBeenCalled();
  capturedAt += 1;
  await poll(h, f.runtime);
  if (paneInMode) {
    expect(f.runtime.status).toMatchObject({ phase: 'attention', requiredAction: { reason: 'terminal', target: 'terminal' } });
  } else {
    expect(f.runtime.status.phase).toBe('idle');
    expect(f.runtime.status.requiredAction).toBeUndefined();
  }
  expect(f.backend.dispatchHold(f.host, f.context)).toBe('attention');
  expect(drift).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ paneInMode, terminalId: 'terminal', epoch: 1 }),
    expect.objectContaining({ reason, escalationReady: true }),
  );
  await poll(h, f.runtime);
  expect(drift).toHaveBeenCalledTimes(1);

  const wake = vi.fn();
  vi.mocked(f.host.emit).mockClear();
  h.watchers.set(f.session.id, new Set([wake]));
  blocked = false;
  await poll(h, f.runtime);
  expect(f.runtime.status.phase).toBe('idle');
  expect(f.runtime.status.requiredAction).toBeUndefined();
  expect(f.backend.dispatchHold(f.host, f.context)).toBeNull();
  expect(wake).toHaveBeenCalled();
  expect(f.host.emit).toHaveBeenCalledWith(f.session.id, { type: 'status', status: f.runtime.status });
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
