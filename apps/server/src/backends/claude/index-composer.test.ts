import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createClaudeKit, createClaudeRoot, removeClaudeRoot, randomUUID, stat, dirname, join, DatabaseSync, interaction, AppError, rowsOf, Journal, TranscriptIngest, awakeClock, surfaceFrameFromString, IDLE_STATUS, IDLE_SCREEN, BARE_SCREEN, waitFor, appendRows, humanRow, durationRow, rows } from '../../../../../tests/helpers/claude-backend-harness.js';
import type { NativeWorkbenchEvent, Run, NativeBackendSendRequest, FakeHarness } from '../../../../../tests/helpers/claude-backend-harness.js';

let root = '';
const cleaning: Array<() => Promise<void>> = [];
const { makeHarness, collectCompatSignals, watchNativeId } = createClaudeKit({ getRoot: () => root, cleaning });

beforeAll(async () => { root = await createClaudeRoot(); });
afterEach(async () => { for (const clean of cleaning.splice(0)) await clean(); });
afterAll(async () => { await removeClaudeRoot(root); });

// A paste is written as one bracketed paste and, for a long time, submitted by an Enter pressed
// 80 ms later. That is too early for anything multi-line: Claude collapses such a paste into
// `[Pasted text #N +M lines]` a few hundred milliseconds after the bytes arrive, so the box is still
// empty when that Enter lands, it goes nowhere, no turn starts — and the transcript receipt the send
// waits on can never arrive. Ninety seconds later the run was parked on `uncertain` while the message
// sat visibly unsent in the terminal. Every message with an attachment took that shape (the rendered
// prompt carries the file paths on their own lines); every text-only message arrived.
describe('Claude sending into the composer', () => {
  const prompt = '还有，cursor 的 plan 模式无法被识别为web 卡';
  const composerRule = '─'.repeat(100);
  /** A pane whose composer still holds the prompt the workbench pasted into it. */
  const stuckComposer = () => ['', '● Previous turn finished.', '', composerRule, `❯ ${prompt}`, composerRule, '  ⏵⏵ auto mode on (shift+tab to cycle)'].join('\n');

  const request = (h: FakeHarness, text: string): NativeBackendSendRequest => ({
    session: h.getSession(), project: h.host.getProject(h.getSession().projectId), profile: h.profile,
    commandId: 'command-1', runId: 'run-1',
    input: { text, attachmentIds: [], context: [] },
    config: { mode: 'agent' },
    commitDispatchFence: () => ({} as Run),
  });

  const queue = (h: FakeHarness, send: NativeBackendSendRequest) => {
    h.host.listRuns = () => [{
      id: send.runId, commandId: send.commandId, sessionId: send.session.id, state: 'queued',
      prompt: send.input.text, createdAt: '', updatedAt: '',
      native: { backendId: 'claude', delivery: 'queued', attempt: 0, configRevision: 4, fingerprint: send.input.text,
        input: send.input, config: send.config },
    }];
  };

  /**
   * Start one send on a faked clock. The promise is handed back inside an object on purpose: an
   * async function that returns it would adopt it and wait for the receipt the test is about to fake.
   */
  const startSend = async (h: FakeHarness, screens: string[]) => {
    await h.open();
    await h.deliverSessionStart('default');
    h.control.screens = screens;
    h.control.dropPastes = true;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const sending = h.adapter.send(h.host, request(h, prompt));
    // The rejection is asserted later, after fake time has been advanced past it; a sink attached
    // now keeps that gap from being reported as an unhandled rejection.
    sending.catch(() => undefined);
    return { sending };
  };

  const realSetTimeout = globalThis.setTimeout;

  /** Settle the send's own microtask and real-I/O chain up to the paste, without moving the faked clock. */
  const settlePaste = async (h: FakeHarness): Promise<void> => {
    const deadline = performance.now() + 2_000;
    while (h.control.pastes.length === 0 && performance.now() < deadline) {
      await vi.advanceTimersByTimeAsync(0);
      await new Promise<void>(resolve => setImmediate(resolve));
      if (h.control.pastes.length === 0) {
        await new Promise<void>(resolve => realSetTimeout(resolve, 5));
      }
    }
  };

  it('sends a cold message into an empty composer under output the profile cannot name', async () => {
    const h = await makeHarness();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    try {
      await h.read();
      await vi.advanceTimersByTimeAsync(31_000);
      const frame = `❯ Previous prompt\n\nAn unrecognized line\n\n${IDLE_SCREEN.replace(`${IDLE_STATUS}\n\n`, '')}`;
      h.control.screens = [frame];
      h.terminals.screens.set(h.savedTerminalId, frame);
      // No turn is open and the composer is empty: what the prose above it means does not decide the send.
      const send = request(h, prompt);
      queue(h, send);
      await vi.advanceTimersByTimeAsync(750);
      expect(h.adapter.dispatchHold(h.getSession())).toBeNull();
      await expect(h.adapter.send(h.host, send)).resolves.toBeUndefined();
      expect(h.control.pastes).toEqual([prompt]);
      expect(h.control.keys).toEqual([['Enter']]);
      expect(h.launches).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it('does not hold the queue at an empty composer under a reply without a summary, however busy the pane', async () => {
    const h = await makeHarness();
    await h.read();
    const raw = IDLE_SCREEN.replace(IDLE_STATUS, '⏺ A reply without a summary');
    h.terminals.screens.set(h.savedTerminalId, raw);
    let frameId = 0;
    const quietMs = 0;
    h.host.terminal.surfaceFrame = async id => ({ ...surfaceFrameFromString(raw, {
      terminalId: id, paneId: '%7', epoch: 1, frameId: ++frameId, capturedAt: Date.now(),
      cursorVisible: true, cursorX: 2, cursorY: 3, styleAvailable: true,
    }), coverage: 'continuous', quietMs });
    const runtime = (h.adapter as unknown as { runtimes: Map<string, { refreshScreenState(): Promise<void> }> }).runtimes.get(h.getSession().id)!;
    queue(h, request(h, prompt));
    const status = () => h.adapter.status(h.host, h.getSession());
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // The pane never goes quiet (background rows repaint every second); the send does not depend on it.
      for (const elapsed of [0, 2_250, 9_000]) {
        vi.setSystemTime(Date.now() + elapsed);
        await runtime.refreshScreenState();
        expect(h.adapter.dispatchHold(h.getSession())).toBeNull();
        expect(status().notice).toBeUndefined();
      }
    } finally { vi.useRealTimers(); }
  });

  const mainTurnWithMissingEnd = async (cold = false, withOutput = true) => {
    const clock = vi.spyOn(awakeClock(), 'elapsedSince').mockImplementation((at, now = Date.now()) => now - at);
    cleaning.push(async () => { clock.mockRestore(); });
    const h = await makeHarness();
    if (!cold) {
      await h.open();
      await h.deliverSessionStart('default');
      await h.adapter.send(h.host, { ...request(h, 'old task'), commandId: 'old-command', runId: 'old-run' });
      await h.deliver({ hook_event_name: 'UserPromptSubmit', session_id: h.getSession().nativeSessionId, prompt_id: 'missing-end', prompt: 'old task' });
    }
    await appendRows(h, humanRow('missing-end', 'old task'), ...(withOutput ? [{ type: 'assistant', message: { role: 'assistant',
      content: [{ type: 'text', text: 'The turn wrote output.' }] } }] : []));
    await h.read();
    const session = h.getSession();
    const runtime = (h.adapter as unknown as { runtimes: Map<string, { refreshScreenState(): Promise<void>; screenConvergenceSupported(): Promise<boolean> }> }).runtimes.get(session.id)!;
    runtime.screenConvergenceSupported = async () => true;
    const status = () => h.adapter.status(h.host, h.getSession());
    expect(status().phase).toBe('busy');
    const turnEnds = () => rowsOf(h.host.journal!, session.id).filter(row => row.kind === 'meta.turn_ended').map(row => row.payload);
    return { h, runtime, status, turnEnds, clock };
  };

  it.each([false, true])('ends an open turn from sustained idle evidence and admits the next send (cold attachment: %s)', async cold => {
    const { h, runtime, status, turnEnds } = await mainTurnWithMissingEnd(cold);
    const heard = h.listen();
    const send = request(h, 'next task');
    queue(h, send);
    await expect(h.adapter.send(h.host, send)).rejects.toMatchObject({ code: 'CLI_BUSY' });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await runtime.refreshScreenState();
      for (let read = 0; read < 3; read++) {
        vi.setSystemTime(Date.now() + 2_500);
        await runtime.refreshScreenState();
      }
      expect(status().phase).toBe('busy');
      expect(turnEnds()).toEqual([]);
      vi.setSystemTime(Date.now() + 2_500);
      await runtime.refreshScreenState();
      expect(status().phase).toBe('idle');
      expect(heard).toContainEqual(expect.objectContaining({ type: 'status', recheckDelivery: true }));
      expect(turnEnds()).toEqual([{ turnId: 'missing-end', status: 'interrupted' }]);
      expect([...rows(h), ...heard.flatMap(message => message.type === 'append' ? message.events : [])]
        .some(event => event.type === 'run_completed')).toBe(false);
    } finally { vi.useRealTimers(); }
    await expect(h.adapter.send(h.host, send)).resolves.toBeUndefined();
    expect(h.control.pastes).toEqual(cold ? ['next task'] : ['old task', 'next task']);
  });

  it.each(['poll', 'stop', 'check'] as const)('ends an ambiguous quiet turn after cold attachment via %s', async method => {
    const { h, runtime, status, turnEnds } = await mainTurnWithMissingEnd(true, false);
    const session = h.getSession();
    const terminal = await h.host.terminal.get(session.terminalId!);
    const quiet = IDLE_SCREEN.replace(IDLE_STATUS, '  Last line of the submitted prompt');
    const keys = vi.spyOn(h.host.terminal, 'sendKeys');
    const run = { id: 'unconfirmed', native: { backendId: 'claude', nativeSessionId: session.nativeSessionId, terminalId: terminal.id } } as Run;
    const check = () => h.adapter.canReleaseInput(h.host, session, h.profile, run);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const at = Date.now();
      const samples = [0, 7500, 15000, 22500, 29999];
      for (const [index, elapsed] of samples.entries()) {
        vi.setSystemTime(at + elapsed);
        h.terminals.screens.set(terminal.id, index % 2 === 0 ? quiet : quiet + ' · ← for agents');
        await runtime.refreshScreenState();
      }
      expect(status().phase).toBe('busy');
      expect(turnEnds()).toEqual([]);
      vi.setSystemTime(at + 30001);
      if (method === 'stop') {
        await expect(h.adapter.interrupt(h.host, session, h.profile, { expectedStop: {
          requestId: 'ambiguous-stop', nativeSessionId: session.nativeSessionId!, terminalId: terminal.id,
          terminalEpoch: terminal.epoch, turnId: status().activeTurn?.turnId,
        } })).resolves.toEqual({ kind: 'already_ended', turnId: 'missing-end', journaled: true });
      } else if (method === 'check') expect(await check()).toBe(true);
      else await runtime.refreshScreenState();
      expect(turnEnds()).toEqual([{ turnId: 'missing-end', status: 'interrupted' }]);
      expect(keys).not.toHaveBeenCalled();
      expect(h.control.keys).toEqual([]);
      expect(status().phase).toBe('idle');
    } finally { vi.useRealTimers(); }
  });

  it('uses the shorter quiet window when Stop sends Esc before the first output', async () => {
    const { h, turnEnds, clock } = await mainTurnWithMissingEnd(true, false);
    const id = h.savedTerminalId;
    h.terminals.screens.set(id, IDLE_SCREEN.replace(IDLE_STATUS, '✻ API error · retrying in 2m · attempt 6/15'));
    h.host.terminal.sendKeys = async (_id, pressed) => {
      if (pressed.includes('Escape')) h.terminals.screens.set(id, IDLE_SCREEN.replace(IDLE_STATUS, '  Last line of the submitted prompt'));
    };
    clock.mockImplementation((at, now = Date.now()) => (now - at) * 20);
    await expect(h.adapter.interrupt(h.host, h.getSession(), h.profile, {
      expectedStop: { requestId: 'stop-retry', nativeSessionId: h.getSession().nativeSessionId!, terminalId: id },
    })).resolves.toEqual({ kind: 'already_ended', turnId: 'missing-end', journaled: true });
    expect(turnEnds()).toEqual([{ turnId: 'missing-end', status: 'interrupted' }]);
  });

  it('keeps observing a recordless stop when the composer redraws during the final check', async () => {
    const { h, turnEnds, clock } = await mainTurnWithMissingEnd(false, false);
    const session = h.getSession();
    const id = session.terminalId!;
    const runtime = (h.adapter as unknown as { runtimes: Map<string, { stops: { verifyStoppedInput(): Promise<void> } }> }).runtimes.get(session.id)!;
    const verify = vi.spyOn(runtime.stops, 'verifyStoppedInput').mockImplementationOnce(async () => {
      h.terminals.screens.set(id, IDLE_SCREEN.replace(IDLE_STATUS, '  Last line of the submitted prompt'));
      throw new AppError('NATIVE_INTERRUPT_UNCONFIRMED', 'The composer redrew during the final check', 409);
    });
    h.terminals.screens.set(id, IDLE_SCREEN.replace(IDLE_STATUS, '✻ API error · retrying in 2m · attempt 6/15'));
    h.host.terminal.sendKeys = async (_id, pressed) => {
      if (pressed.includes('Escape')) h.terminals.screens.set(id, IDLE_SCREEN);
    };
    clock.mockImplementation((at, now = Date.now()) => (now - at) * 20);
    await expect(h.adapter.interrupt(h.host, session, h.profile)).resolves.toEqual({
      kind: 'already_ended', turnId: 'missing-end', journaled: true,
    });
    expect(verify).toHaveBeenCalled();
    expect(turnEnds()).toEqual([{ turnId: 'missing-end', status: 'interrupted' }]);
  });

  it('waits out a quiet API retry countdown before accepting an unchanged empty composer', async () => {
    const { h, runtime, status, turnEnds } = await mainTurnWithMissingEnd(true, false);
    const retry = IDLE_SCREEN.replace(IDLE_STATUS, '  Last prompt line\n✻ API error · retrying in 2m · attempt 6/15');
    h.terminals.screens.set(h.savedTerminalId, retry);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      for (let i = 0; i < 6; i += 1) {
        vi.setSystemTime(Date.now() + 30_000);
        await runtime.refreshScreenState();
      }
      expect(status().phase).toBe('busy');
      expect(turnEnds()).toEqual([]);
      h.terminals.screens.set(h.savedTerminalId, retry.replace('\n✻ API error · retrying in 2m · attempt 6/15', ''));
      await runtime.refreshScreenState();
      for (let i = 0; i < 5; i += 1) {
        vi.setSystemTime(Date.now() + 7_500);
        await runtime.refreshScreenState();
      }
      expect(turnEnds()).toEqual([{ turnId: 'missing-end', status: 'interrupted' }]);
    } finally { vi.useRealTimers(); }
  });

  it.each(['new transcript row', 'busy frame', 'ambiguous frame'])('resets main-turn idle evidence on a %s', async interruption => {
    const { h, runtime, status, turnEnds } = await mainTurnWithMissingEnd(true);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await runtime.refreshScreenState();
      for (let read = 0; read < 5; read++) {
        if (read === 2) {
          if (interruption === 'new transcript row') {
            // This changes the main cursor even when it does not produce a visible event.
            await appendRows(h, { type: 'file-history-snapshot', messageId: 'snapshot', snapshot: {} });
            await h.read();
          } else {
            const tail = interruption === 'busy frame' ? '✽ Computing…' : '⏺ A reply without a summary';
            h.terminals.screens.set(h.savedTerminalId, IDLE_SCREEN.replace(IDLE_STATUS, tail));
          }
        }
        vi.setSystemTime(Date.now() + 2_500);
        await runtime.refreshScreenState();
        if (read === 2) h.terminals.screens.set(h.savedTerminalId, IDLE_SCREEN);
      }
      expect(status().phase).toBe('busy');
      expect(turnEnds()).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it('returns the named interrupted Journal outcome when stopping an already idle turn with output', async () => {
    const { h, status, turnEnds, clock } = await mainTurnWithMissingEnd();
    h.control.keys.length = 0;
    const keys = vi.spyOn(h.host.terminal, 'sendKeys');
    const target = status().activeTurn!;
    expect(target.turnId).toBe('missing-end');
    // Shorten only the idle evidence window. Stop polling and the Journal's filesystem reads use real time.
    clock.mockImplementation((at, now = Date.now()) => (now - at) * 20);
    await expect(h.adapter.interrupt(h.host, h.getSession(), h.profile, { expectedStop: { requestId: 'idle-stop', ...target } }))
      .resolves.toEqual({ kind: 'already_ended', turnId: 'missing-end', journaled: true });
    expect(turnEnds()).toEqual([{ turnId: 'missing-end', status: 'interrupted' }]);
    expect(keys).not.toHaveBeenCalled();
    expect(h.control.keys).toEqual([]);
    expect(status().phase).toBe('idle');
  });

  it('uses the idle window already observed for a stop after cold attachment', async () => {
    const { h, runtime, status, turnEnds } = await mainTurnWithMissingEnd(true);
    const session = h.getSession();
    const terminal = await h.host.terminal.get(session.terminalId!);
    expect(status().activeTurnId).toBe('missing-end');
    const keys = vi.spyOn(h.host.terminal, 'sendKeys');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const since = Date.now();
      for (const elapsed of [0, 4000, 9000]) {
        vi.setSystemTime(since + elapsed);
        await runtime.refreshScreenState();
      }
      expect(turnEnds()).toEqual([]);
      vi.setSystemTime(since + 10_100);
      await expect(h.adapter.interrupt(h.host, session, h.profile, { expectedStop: {
        requestId: 'cold-idle-stop', nativeSessionId: session.nativeSessionId!, terminalId: terminal.id, terminalEpoch: terminal.epoch,
        turnId: status().activeTurn?.turnId,
      } })).resolves.toEqual({ kind: 'already_ended', turnId: 'missing-end', journaled: true });
      expect(turnEnds()).toEqual([{ turnId: 'missing-end', status: 'interrupted' }]);
      expect(keys).not.toHaveBeenCalled();
      expect(h.control.keys).toEqual([]);
      expect(status().phase).toBe('idle');
    } finally { vi.useRealTimers(); }
  });

  it('recognizes the original observed prompt restored before its first output after cold attachment', async () => {
    const { h, runtime, status, turnEnds } = await mainTurnWithMissingEnd(true, false);
    const session = h.getSession();
    const original = {
      id: 'old-run', commandId: 'old-command', sessionId: session.id, state: 'running',
      native: { delivery: 'observed', nativeSessionId: session.nativeSessionId, terminalId: session.terminalId,
        nativeTurnId: 'missing-end', renderedText: 'old task' },
    } as Run;
    h.host.listRuns = () => [original, { ...original, id: 'steer-run', commandId: 'steer-command',
      native: { ...original.native!, intent: 'steer', renderedText: 'a different message' } }];
    h.terminals.screens.set(h.savedTerminalId, IDLE_SCREEN.replace('❯ ', '❯ old task'));
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const since = Date.now();
      for (const elapsed of [0, 5000, 10_100]) {
        vi.setSystemTime(since + elapsed);
        await runtime.refreshScreenState();
      }
      expect(turnEnds()).toEqual([{ turnId: 'missing-end', status: 'interrupted' }]);
      expect(status().phase).toBe('idle');
      expect(h.control.keys).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it('stops a named prompt restored as a wrapped draft before its first output', async () => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    const firstLine = 'x'.repeat(28);
    const prompt = `${firstLine} remaining text`;
    const send = request(h, prompt);
    await h.adapter.send(h.host, send);
    const session = h.getSession();
    const terminalId = session.terminalId!;
    const turnId = 'restored-prompt';
    await h.deliver({ hook_event_name: 'UserPromptSubmit', session_id: session.nativeSessionId, prompt_id: turnId, prompt });
    await appendRows(h, humanRow(turnId, prompt));
    await h.read();

    let screen = IDLE_SCREEN.replace(IDLE_STATUS, '✽ Computing…');
    let frameId = 0;
    const capture = async () => surfaceFrameFromString(screen, { terminalId, paneId: '%7', epoch: 1,
      frameId: ++frameId, capturedAt: Date.now(), cursorVisible: true, cursorX: 2,
      cursorY: screen.includes('\n  remaining text') ? 4 : 3, styleAvailable: true });
    h.host.terminal.surfaceFrame = capture;
    h.terminals.screens.set(terminalId, screen);
    const interaction = h.host.terminal.withInteraction.bind(h.host.terminal);
    h.host.terminal.withInteraction = (id, operation) => interaction(id, control => operation({ ...control,
      surfaceFrame: capture,
      keys: async keys => {
        if (keys.includes('Escape')) {
          screen = IDLE_SCREEN.replace(IDLE_STATUS, '⏺ Previous response without an idle marker')
            .replaceAll('─'.repeat(60), '─'.repeat(32))
            .replace('❯ ', `❯ ${firstLine}\n  remaining text`);
        }
        h.terminals.screens.set(terminalId, screen);
        await control.keys(keys);
      },
    }));

    const target = h.adapter.status(h.host, session).activeTurn!;
    await expect(h.adapter.interrupt(h.host, session, h.profile, { expectedStop: { requestId: 'stop-restored', ...target } }))
      .resolves.toMatchObject({ kind: 'interrupted', turnId, journaled: true });
    expect(h.control.keys.filter(keys => keys.includes('Escape'))).toHaveLength(1);
    expect(h.control.keys.some(keys => keys.includes('C-u'))).toBe(false);
    expect(screen).toContain('remaining text');
    expect(rowsOf(h.host.journal!, session.id).filter(row => row.kind === 'meta.turn_ended').map(row => row.payload))
      .toContainEqual({ turnId, status: 'cancelled' });
  });

  it('keeps polling on an unrecognized screen and wakes dispatch when the composer returns with a draft', async () => {
    const h = await makeHarness();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    try {
      await h.read();
      await vi.advanceTimersByTimeAsync(31_000);
      const status = () => h.adapter.status(h.host, h.getSession());
      expect(status().notice).toBeUndefined();
      h.terminals.screens.set(h.savedTerminalId, BARE_SCREEN);
      let frameId = 0;
      h.host.terminal.surfaceFrame = async id => {
        const raw = await h.terminals.screen(id);
        // The same unresolved hold survives intermittent capture failures.
        const sequence = ++frameId;
        if (!raw || raw === BARE_SCREEN && sequence % 3 === 0) return undefined;
        return surfaceFrameFromString(raw, {
          terminalId: id, paneId: '%7', epoch: 1, frameId: sequence, capturedAt: Date.now(),
          cursorVisible: true, cursorX: 2, cursorY: raw === BARE_SCREEN ? 0 : 3, styleAvailable: true,
        });
      };
      const heard = h.listen();
      queue(h, request(h, prompt));
      await vi.advanceTimersByTimeAsync(750);
      expect(h.adapter.dispatchHold(h.getSession())).toBe('turn_running');
      expect(status()).toMatchObject({ phase: 'idle', notice: expect.stringMatching(/queued.*input prompt/), noticeLevel: 'warning' });
      expect(status().requiredAction).toBeUndefined();
      await vi.advanceTimersByTimeAsync(8_250);
      expect(h.adapter.dispatchHold(h.getSession())).toBe('attention');
      expect(status().requiredAction).toEqual({ reason: 'terminal', target: 'terminal' });

      heard.length = 0;
      h.terminals.screens.set(h.savedTerminalId, IDLE_SCREEN.replace('❯ ', '❯ unfinished draft'));
      await vi.advanceTimersByTimeAsync(750);
      expect(h.adapter.dispatchHold(h.getSession())).toBeNull();
      expect(status().notice).toBeUndefined();
      expect(status().phase).toBe('idle');
      expect(status().requiredAction).toBeUndefined();
      expect(heard).toContainEqual(expect.objectContaining({ type: 'status', recheckDelivery: true }));
    } finally { vi.useRealTimers(); }
  });

  it('holds /clear until its owned SessionStart binds the new transcript and keeps the terminal', async () => {
    const h = await makeHarness();
    const opened = await h.open();
    watchNativeId(h);
    await h.deliverSessionStart('default');
    const session = h.getSession();
    let settled = false;
    const sent = h.adapter.send(h.host, request(h, '/clear')).then(() => { settled = true; });
    await waitFor(() => h.control.keys.some(keys => keys.includes('Enter')) || undefined);
    await h.deliver({ hook_event_name: 'SessionEnd', reason: 'clear', session_id: opened.nativeSessionId });
    expect(settled).toBe(false);
    const next = randomUUID();
    await h.deliver({ hook_event_name: 'SessionStart', source: 'clear', session_id: next, riffet_owner: session.id,
      transcript_path: join(dirname(h.transcriptPath), next + '.jsonl') });
    await sent;
    expect(h.getSession()).toMatchObject({ nativeSessionId: next, previousNativeSessionIds: [opened.nativeSessionId], terminalId: opened.terminalId });
    expect(h.launches).toHaveLength(1);
    await h.deliver({ hook_event_name: 'SessionStart', source: 'clear', session_id: opened.nativeSessionId, riffet_owner: session.id });
    expect(h.getSession().nativeSessionId).toBe(next);
  });

  it('settles an empty main topic without opening Claude and clears a topic with a committed message', async () => {
    const h = await makeHarness();
    h.host.standing = { launch: () => undefined, newTopic: (_id, text) => text.trim() === '/new' };
    const first = h.getSession().nativeSessionId!;
    h.store.update({ nativeSessionId: undefined });
    const fence = vi.fn(() => ({} as Run));
    await expect(h.adapter.settleBeforeLaunch(h.host, { ...request(h, '/new'), commitDispatchFence: fence })).resolves.toEqual({ settled: true });
    expect(fence).toHaveBeenCalledWith({ backendId: 'claude', slashCommand: true, renderedText: '/new' });
    expect(h.launches).toHaveLength(0);

    h.store.update({ nativeSessionId: first });
    const opened = await h.open();
    watchNativeId(h);
    await h.deliverSessionStart('default');
    const next = randomUUID();
    // The dispatcher fenced a normal input before Claude's write reached the filesystem.
    h.host.listRuns = () => [{ state: 'queued', native: { nativeSessionId: first, slashCommand: false, delivery: 'input_sent' } } as Run];
    const send = h.adapter.send(h.host, request(h, '/new'));
    await waitFor(() => h.control.keys.some(keys => keys.includes('Enter')) || undefined);
    expect(h.control.pastes).toEqual(['/clear']);
    // When the next runtime replays history this old prompt must stay in the old topic.
    await appendRows(h, humanRow('old-topic'), durationRow());
    const nextPath = join(dirname(h.transcriptPath), next + '.jsonl');
    await appendRows({ ...h, transcriptPath: nextPath }, {
      type: 'user', sessionId: next, message: { role: 'user', content: '<command-name>/clear</command-name>\n<command-args></command-args>' },
    });
    await h.deliver({ hook_event_name: 'SessionStart', source: 'clear', session_id: next, riffet_owner: h.getSession().id, transcript_path: nextPath });
    await send;
    await expect(h.adapter.send(h.host, request(h, ' /new '))).resolves.toEqual({ settled: true });
    expect(h.getSession()).toMatchObject({ nativeSessionId: next, previousNativeSessionIds: [first], terminalId: opened.terminalId });
    expect(h.control.pastes).toEqual(['/clear']);
    expect(h.launches).toHaveLength(1);

    await appendRows({ ...h, transcriptPath: nextPath }, { ...humanRow('manual-prompt'), origin: undefined });
    await expect(h.adapter.settleBeforeLaunch(h.host, request(h, '/new'))).resolves.toBeUndefined();

    const withAttachment = request(h, '/new');
    withAttachment.input.attachmentIds.push('image');
    await expect(h.adapter.settleBeforeLaunch(h.host, withAttachment)).rejects.toMatchObject({ code: 'NATIVE_COMMAND_ARGUMENTS' });
  });

  it('waits for SessionStart rebind when literal /new is sent in a non-standing Claude session', async () => {
    const h = await makeHarness();
    const opened = await h.open();
    watchNativeId(h);
    await h.deliverSessionStart('default');
    const session = h.getSession();
    let settled = false;
    const sent = h.adapter.send(h.host, request(h, '/new')).then(() => { settled = true; });
    await waitFor(() => h.control.keys.some(keys => keys.includes('Enter')) || undefined);
    await h.deliver({ hook_event_name: 'SessionEnd', reason: 'clear', session_id: opened.nativeSessionId });
    expect(settled).toBe(false);
    const next = randomUUID();
    await h.deliver({ hook_event_name: 'SessionStart', source: 'clear', session_id: next, riffet_owner: session.id,
      transcript_path: join(dirname(h.transcriptPath), next + '.jsonl') });
    await sent;
    expect(h.getSession()).toMatchObject({ nativeSessionId: next, previousNativeSessionIds: [opened.nativeSessionId], terminalId: opened.terminalId });
  });

  it('drains the old transcript for a durable receipt before binding a terminal /clear', async () => {
    const signals = await collectCompatSignals();
    const h = await makeHarness();
    const opened = await h.open();
    await h.deliverSessionStart('default');
    const session = h.getSession();
    const file = await stat(h.transcriptPath);
    const prompt = 'late receipt from the old session';
    const run: Run = {
      id: 'clear-old-run', commandId: 'clear-old-command', sessionId: session.id,
      createdAt: '', updatedAt: '', state: 'interrupted', prompt,
      native: { delivery: 'uncertain', backendId: 'claude', nativeSessionId: opened.nativeSessionId,
        nativeInputBoundary: JSON.stringify({ type: 'claude-transcript', nativeSessionId: opened.nativeSessionId, inode: file.ino, offset: file.size }),
        input: { text: prompt, attachmentIds: [], context: [] }, config: { mode: 'agent' }, fingerprint: prompt,
        attempt: 1, configRevision: 4, timings: { dispatchAt: Date.now() - 1_000 },
      },
    };
    await appendRows(h, { ...humanRow('clear-old-prompt', prompt), uuid: 'clear-old-user', timestamp: new Date().toISOString() });
    const afterPrompt = await stat(h.transcriptPath);
    const missed: Run = {
      ...run, id: 'clear-missed-run', commandId: 'clear-missed-command', prompt: 'message without a receipt',
      native: { ...run.native!, input: { text: 'message without a receipt', attachmentIds: [], context: [] },
        nativeInputBoundary: JSON.stringify({ type: 'claude-transcript', nativeSessionId: opened.nativeSessionId, inode: file.ino, offset: afterPrompt.size }) },
    };
    h.host.listRuns = () => [run, missed];
    const bind = h.host.setNativeSessionId;
    h.host.setNativeSessionId = (...args) => {
      const next = bind(...args);
      for (const { native } of [run, missed]) {
        if (native?.delivery === 'uncertain' && !native.nativeMessageId) native.queueReleasedAt = new Date().toISOString();
      }
      return next;
    };
    const journal = new Journal(new DatabaseSync(':memory:'));
    const ingest = new TranscriptIngest({ journal, source: () => h.adapter.transcript(h.host, h.getSession(), h.profile) });
    cleaning.push(async () => { ingest.close(); });
    const receipts: NativeWorkbenchEvent[] = [];
    h.host.emitEvent = (_id, event) => {
      if (event.type !== 'native_input_receipt') return;
      expect(h.getSession().nativeSessionId).toBe(opened.nativeSessionId);
      receipts.push(event);
      run.native!.nativeMessageId = event.nativeId;
      run.native!.delivery = 'observed';
    };
    const drain = vi.fn((id: string) => ingest.drain(id));
    h.host.journal = journal;
    h.host.transcript = {
      activities: id => ingest.activities(id),
      drain, endTurn: (id, turn, status, at, error) => ingest.endTurn(id, turn, status, at, error),
      wake: () => undefined, withSource: (id, task) => ingest.control(id, task),
    };
    const next = randomUUID();
    await h.deliver({ hook_event_name: 'SessionStart', source: 'clear', session_id: next, riffet_owner: session.id,
      transcript_path: join(dirname(h.transcriptPath), next + '.jsonl') });
    expect(drain).toHaveBeenCalledWith(session.id, { deliver: true });
    expect(receipts).toMatchObject([{ runId: run.id, nativeId: `claude:${opened.nativeSessionId}:clear-old-user:0` }]);
    expect(h.getSession()).toMatchObject({ nativeSessionId: next, previousNativeSessionIds: [opened.nativeSessionId], terminalId: opened.terminalId });
    expect(h.control.pastes).toEqual([]);
    expect(h.control.keys).toEqual([]);
    expect(signals().filter(signal => signal.kind === 'receipt-orphan')).toEqual([
      expect.objectContaining({ cliVersion: '2.1.252', count: 1 }),
    ]);
  });

  it('holds the Enter until the composer shows the paste', async () => {
    const h = await makeHarness();
    // The guard reads an idle box, and the first poll still reads an empty one — the placeholder a
    // multi-line paste turns into is not drawn yet — so nothing may be pressed at that point.
    const { sending } = await startSend(h, [IDLE_SCREEN, IDLE_SCREEN, stuckComposer()]);
    try {
      await settlePaste(h);
      expect(h.control.pastes).toEqual([prompt]);
      expect(h.control.keys).toEqual([]);

      // One poll later the paste is drawn, and only then is Enter pressed.
      await vi.advanceTimersByTimeAsync(60);
      expect(h.control.keys).toEqual([['Enter']]);

      await expect(sending).resolves.toBeUndefined();
    } finally { vi.useRealTimers(); }
  });

  it('submits once even if the composer keeps showing the prompt', async () => {
    const h = await makeHarness();
    // The box shows the paste for the poll and then never gives it up: the press after it is lost.
    const { sending } = await startSend(h, [IDLE_SCREEN, stuckComposer()]);
    try {
      await settlePaste(h);
      await vi.advanceTimersByTimeAsync(60);
      expect(h.control.keys).toEqual([['Enter']]);

      await expect(sending).resolves.toBeUndefined();
      await vi.advanceTimersByTimeAsync(90_000);
      expect(h.control.keys).toEqual([['Enter']]);
    } finally { vi.useRealTimers(); }
  });

  it('leaves a composer that gave the paste up alone', async () => {
    const h = await makeHarness();
    // Claude took the write: the box is empty afterwards, so an extra Enter would only risk a second
    // submission. One press is the whole send.
    const { sending } = await startSend(h, [IDLE_SCREEN, stuckComposer(), IDLE_SCREEN]);
    try {
      await settlePaste(h);
      await vi.advanceTimersByTimeAsync(90_000);
      expect(h.control.keys).toEqual([['Enter']]);
      await expect(sending).resolves.toBeUndefined();
    } finally { vi.useRealTimers(); }
  });
});
