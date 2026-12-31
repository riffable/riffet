import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createClaudeKit, createClaudeRoot, removeClaudeRoot, randomUUID, existsSync, appendFile, mkdtemp, readFile, stat, join, DatabaseSync, rowsOf, Journal, TranscriptIngest, ClaudeBackendAdapter, ClaudeTranscriptSource, surfaceFrameFromString, IDLE_SCREEN, waitFor, appendRows, humanRow, durationRow, rows, flagValue, runHook } from '../../../../../tests/helpers/claude-backend-harness.js';
import type { NativeWorkbenchEvent, Run, NativeBackendSendRequest, NativeDispatchBinding, FakeHarness } from '../../../../../tests/helpers/claude-backend-harness.js';

let root = '';
const cleaning: Array<() => Promise<void>> = [];
const { makeHarness, collectCompatSignals, watchNativeId } = createClaudeKit({ getRoot: () => root, cleaning });

beforeAll(async () => { root = await createClaudeRoot(); });
afterEach(async () => { for (const clean of cleaning.splice(0)) await clean(); });
afterAll(async () => { await removeClaudeRoot(root); });

// The server's address changes with every restart, while the CLI it launched keeps running. Hooks
// find the new one through the descriptor file instead of the address the CLI was born with.
describe('Claude hooks across a server restart', () => {
  it('reaches the runtime of a CLI that outlived the server, with and without a descriptor argument', async () => {
    const stateDir = await mkdtemp(join(root, 'state-'));
    const descriptorPath = join(stateDir, 'claude-hook.json');
    const h = await makeHarness({ stateDir });
    await h.open();
    const launched = h.launches.at(-1)!;
    const overlay = JSON.parse(await readFile(flagValue(launched.args, '--settings')!, 'utf8'));
    const hookCommand: string = overlay.hooks.PreToolUse[0].hooks[0].command;
    expect(hookCommand).toContain(`--descriptor '${descriptorPath}'`);
    const first = JSON.parse(await readFile(descriptorPath, 'utf8'));
    expect((await stat(descriptorPath)).mode & 0o777).toBe(0o600);
    expect(first).toMatchObject({ version: 1, pid: process.pid });
    // The endpoint's token speaks as any conversation: a CLI that finds the server through the descriptor is not handed it.
    expect(launched.env).not.toHaveProperty('RIFFET_CLAUDE_HOOK_URL');
    expect(launched.env).not.toHaveProperty('RIFFET_CLAUDE_HOOK_TOKEN');
    // What a CLI started before descriptors existed still carries: the address and token of the first server.
    const legacyEnv = { ...launched.env!, RIFFET_CLAUDE_HOOK_URL: first.url, RIFFET_CLAUDE_HOOK_TOKEN: first.token };

    // The server goes away (descriptor removed) and a new one starts: new port, new boot.
    await h.adapter.close();
    expect(existsSync(descriptorPath)).toBe(false);
    const restarted = new ClaudeBackendAdapter({ stateDir });
    cleaning.push(async () => { await restarted.close(); });
    const contexts: number[] = [];
    restarted.subscribe(h.host, h.getSession(), h.profile, message => { if (message.type === 'context' && message.context) contexts.push(message.context.used); });
    await waitFor(() => (existsSync(descriptorPath) && restarted.status(h.host, h.getSession()).phase === 'idle' ? true : undefined));
    const second = JSON.parse(await readFile(descriptorPath, 'utf8'));
    expect(second.url).not.toBe(first.url);
    expect(second.bootInstanceId).not.toBe(first.bootInstanceId);

    // The status line frame is the one hook with a visible effect on a settled runtime.
    const nativeSessionId = h.getSession().nativeSessionId!;
    const frame = (used: number, sessionId = nativeSessionId) => ({ session_id: sessionId, context_window: { context_window_size: 200_000, total_input_tokens: used } });
    // A CLI started by this build names the descriptor in its command.
    expect((await runHook(hookCommand, frame(111), launched.env!)).code).toBe(0);
    await waitFor(() => (contexts.includes(111) ? true : undefined));
    // One started before descriptors existed has only the dead address and finds the default file.
    expect((await runHook(hookCommand.split(' --descriptor')[0]!, frame(222), { ...legacyEnv, RIFFET_STATE_DIR: stateDir })).code).toBe(0);
    await waitFor(() => (contexts.includes(222) ? true : undefined));
    // A conversation this server does not manage is not served, whoever presents the token.
    await runHook(hookCommand, frame(333, randomUUID()), legacyEnv);
    expect(contexts).not.toContain(333);
  });
});

describe('Claude hook guidance', () => {
  const prepare = async () => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    const target = { nativeSessionId: h.getSession().nativeSessionId!, turnId: 'native-prompt-1' };
    const hook = (event: string, extra: Record<string, unknown> = {}) => h.deliver({ hook_event_name: event, session_id: target.nativeSessionId, prompt_id: target.turnId, ...extra });
    await hook('UserPromptSubmit', { prompt: 'original task' });
    const events: import('../../../../../packages/contracts/src/index.js').NativeWorkbenchEvent[] = [];
    h.host.emitEvent = (_sessionId, event) => { events.push(event); };
    const runs: Run[] = [];
    h.host.findRunsByNativeTurn = (_sessionId, sid, turnId) => runs.filter(run => run.native?.nativeSessionId === sid && run.native.nativeTurnId === turnId);
    const fence = vi.fn((binding?: NativeDispatchBinding) => {
      const run = {
        id: 'steer-run-1', sessionId: h.getSession().id, commandId: 'steer-command-1', state: 'running', prompt: 'guidance', createdAt: '', updatedAt: '',
        native: { intent: 'steer', input: { text: 'use the revised requirement', attachmentIds: [], context: [] }, config: { mode: 'agent' }, fingerprint: 'steer-fingerprint', attempt: 1, configRevision: 4, delivery: 'dispatching', ...binding },
      } as Run;
      runs.push(run);
      return run;
    });
    const request: NativeBackendSendRequest & { target: typeof target } = {
      session: h.getSession(), project: h.host.getProject(h.getSession().projectId), profile: h.profile,
      commandId: 'steer-command-1', runId: 'steer-run-1', target,
      input: { text: 'use the revised requirement', attachmentIds: [], context: [] },
      config: { mode: 'agent' }, commitDispatchFence: fence,
    };
    return { h, target, hook, request, fence, events, runs };
  };

  it('waits without a write and claims once only at this prompt’s main-thread tool boundary', async () => {
    const { h, hook, request, fence, target } = await prepare();
    expect(h.adapter.status(h.host, h.getSession())).toMatchObject({ activeTurn: target, activeTurnId: target.turnId });
    await hook('PreToolUse', { tool_use_id: 'tool-1', tool_name: 'Bash' });
    expect(await h.adapter.steer(h.host, request)).toEqual({ deferred: true });
    expect(fence).not.toHaveBeenCalled();
    expect(h.control.pastes).toEqual([]);
    expect(await hook('PostToolUse', { tool_use_id: 'tool-1', agent_id: 'child' })).toEqual({});
    expect(await hook('PostToolUse', { tool_use_id: 'tool-1', prompt_id: 'other-prompt' })).toEqual({});
    expect(await hook('PostToolUse', { tool_use_id: 'different-tool' })).toEqual({});
    expect(fence).not.toHaveBeenCalled();
    const response = await hook('PostToolUse', { tool_use_id: 'tool-1' });
    expect(response).toMatchObject({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: expect.stringContaining(request.input.text) } });
    expect(fence).toHaveBeenCalledOnce();
    expect(fence.mock.calls[0]![0]).toMatchObject({ backendId: 'claude', nativeSessionId: target.nativeSessionId, nativeTurnId: target.turnId });
    expect(await hook('PostToolUse', { tool_use_id: 'tool-1' })).toEqual({});
    expect(fence).toHaveBeenCalledOnce();
  });

  it('requires a native additional-context receipt, retains it in history, and handles Stop before receipt', async () => {
    const { h, hook, request, events } = await prepare();
    await hook('PreToolUse', { tool_use_id: 'tool-1', tool_name: 'Bash' });
    await h.adapter.steer(h.host, request);
    const response = await hook('PostToolUse', { tool_use_id: 'tool-1' });
    const context = (response.hookSpecificOutput as { additionalContext: string }).additionalContext;
    expect(events.some(event => event.type === 'native_input_receipt')).toBe(false);
    h.terminals.screens.set(h.getSession().terminalId!, IDLE_SCREEN);
    await hook('Stop');
    await new Promise(resolve => setTimeout(resolve, 250));
    expect(h.adapter.status(h.host, h.getSession())).not.toHaveProperty('activeTurn');
    expect(h.adapter.status(h.host, h.getSession())).not.toHaveProperty('activeTurnId');
    expect(events.some(event => event.type === 'run_completed')).toBe(false);
    await appendFile(h.transcriptPath, `${JSON.stringify({ type: 'attachment', uuid: 'native-context-1', timestamp: '2026-10-16T10:00:00Z', attachment: {
      type: 'hook_additional_context', content: [context], hookName: 'PostToolUse:Bash', hookEvent: 'PostToolUse', toolUseID: 'tool-1',
    } })}\n`);
    // The receipt reaches the run through the journal: the transcript source maps the context row (`transcript-source.ts`).
    await h.read();
  });

  it('rejects unconsumed input at Stop without starting another turn', async () => {
    const event = 'Stop';
    const { h, hook, request, fence, events } = await prepare();
    await hook('PreToolUse', { tool_use_id: 'tool-1', tool_name: 'Bash' });
    await h.adapter.steer(h.host, request);
    expect(await hook(event)).toEqual({});
    expect(events).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'native_input_rejected', runId: request.runId, data: expect.objectContaining({ beforeWrite: true }) })]));
    expect(await hook('PostToolUse', { tool_use_id: 'tool-1' })).toEqual({});
    expect(fence).not.toHaveBeenCalled();
    expect(h.control.pastes).toEqual([]);
    await expect(h.adapter.steer(h.host, request)).rejects.toMatchObject({ statusCode: 409 });
  });

  it('rejects interrupted tools and never carries pending input to the next prompt', async () => {
    const { h, hook, request, fence, events } = await prepare();
    await hook('PreToolUse', { tool_use_id: 'tool-1', tool_name: 'Bash' });
    await h.adapter.steer(h.host, request);
    expect(await hook('PostToolUseFailure', { tool_use_id: 'tool-1', is_interrupt: true })).toEqual({});
    await hook('UserPromptSubmit', { prompt_id: 'native-prompt-2', prompt: 'new task' });
    await hook('PreToolUse', { prompt_id: 'native-prompt-2', tool_use_id: 'tool-2', tool_name: 'Bash' });
    expect(await hook('PostToolUse', { prompt_id: 'native-prompt-2', tool_use_id: 'tool-2' })).toEqual({});
    expect(fence).not.toHaveBeenCalled();
    expect(events.some(event => event.type === 'native_input_rejected')).toBe(true);
  });

  it('does not turn a busy cold terminal into a guidance endpoint', async () => {
    const { h, request } = await prepare();
    await h.adapter.dispose(h.host, h.getSession().id);
    await appendRows(h, humanRow(request.target.turnId));
    await h.attachColdRuntime('busy');
    const launches = h.launches.length;
    await expect(h.adapter.steer(h.host, request)).rejects.toMatchObject({ statusCode: 409 });
    expect(h.launches).toHaveLength(launches);
    expect(h.adapter.status(h.host, h.getSession()).activeTurn).toBeUndefined();
    // Still stoppable: the stop names the turn as the status does, without a turn id.
    const session = h.getSession();
    const terminal = await h.host.terminal.get(session.terminalId!);
    await expect(h.adapter.interrupt(h.host, session, h.profile, { expectedStop: { requestId: 'cold-stop', nativeSessionId: session.nativeSessionId!,
      terminalId: terminal.id, terminalEpoch: terminal.epoch } })).resolves.toEqual({
      kind: 'interrupted', turnId: request.target.turnId, journaled: true,
    });
  });

  it('publishes a cold-replayed turn once one of its tool hooks reaches this service', async () => {
    // A restart mid-turn whose transcript already shows the prompt: the replay opens the turn without a hook.
    const { h, request, hook, fence } = await prepare();
    await h.adapter.dispose(h.host, h.getSession().id);
    await appendRows(h, humanRow(request.target.turnId));
    await h.attachColdRuntime('busy');
    expect(h.adapter.status(h.host, h.getSession()).activeTurn).toBeUndefined();
    await hook('PreToolUse', { tool_use_id: 'tool-1', tool_name: 'Bash' });
    expect(h.adapter.status(h.host, h.getSession())).toMatchObject({ phase: 'busy', activeTurn: request.target });
    expect(await h.adapter.steer(h.host, request)).toEqual({ deferred: true });
    expect(await hook('PostToolUse', { tool_use_id: 'tool-1' })).toMatchObject({ hookSpecificOutput: { additionalContext: expect.stringContaining(request.input.text) } });
    expect(fence).toHaveBeenCalledOnce();
  });

  it('keeps the running tool as a guidance boundary after a stop that fails', async () => {
    const { h, request, hook, fence, target } = await prepare();
    await hook('PreToolUse', { tool_use_id: 'tool-1', tool_name: 'Bash' });
    h.host.terminal.sendKeys = async () => { throw new Error('tmux went away'); };
    await expect(h.adapter.interrupt(h.host, h.getSession(), h.profile)).rejects.toThrow();
    expect(h.adapter.status(h.host, h.getSession())).toMatchObject({ phase: 'busy', activeTurn: target });
    expect(await h.adapter.steer(h.host, request)).toEqual({ deferred: true });
    expect(await hook('PostToolUse', { tool_use_id: 'tool-1' })).toMatchObject({ hookSpecificOutput: { additionalContext: expect.stringContaining(request.input.text) } });
    expect(fence).toHaveBeenCalledOnce();
  });

  it('takes guidance in a turn whose hooks reach a service that did not launch the CLI', async () => {
    // A service restart mid-turn: the CLI keeps running and its next tool hook wakes a cold runtime.
    const { h, request, hook, fence } = await prepare();
    await h.adapter.dispose(h.host, h.getSession().id);
    await h.attachColdRuntime('idle');
    const launches = h.launches.length;
    await hook('PreToolUse', { tool_use_id: 'tool-1', tool_name: 'Bash' });
    expect(h.adapter.status(h.host, h.getSession())).toMatchObject({ phase: 'busy', activeTurn: request.target });
    expect(await h.adapter.steer(h.host, request)).toEqual({ deferred: true });
    expect(await hook('PostToolUse', { tool_use_id: 'tool-1' })).toMatchObject({ hookSpecificOutput: { additionalContext: expect.stringContaining(request.input.text) } });
    expect(fence).toHaveBeenCalledOnce();
    expect(h.launches).toHaveLength(launches);
    expect(h.control.pastes).toEqual([]);
  });

  it('does not fail a receipted guidance input when its observer closes but the CLI stays alive', async () => {
    const { h, hook, request, events, runs } = await prepare();
    await hook('PreToolUse', { tool_use_id: 'tool-1', tool_name: 'Bash' });
    await h.adapter.steer(h.host, request);
    await hook('PostToolUse', { tool_use_id: 'tool-1' });
    runs[0]!.native!.delivery = 'observed';
    runs[0]!.native!.nativeMessageId = 'persisted-context-receipt';
    await h.adapter.dispose(h.host, h.getSession().id);
    expect(events.some(event => ['run_failed', 'run_cancelled', 'run_completed'].includes(event.type))).toBe(false);
    expect(h.terminals.stopped).toEqual([]);
  });

  it('keeps the outcome Stop announced when the process exits before a native receipt', async () => {
    const { h, hook, request, events } = await prepare();
    await hook('PreToolUse', { tool_use_id: 'tool-1', tool_name: 'Bash' });
    await h.adapter.steer(h.host, request);
    const response = await hook('PostToolUse', { tool_use_id: 'tool-1' });
    const context = (response.hookSpecificOutput as { additionalContext: string }).additionalContext;
    await hook('Stop');
    await h.terminals.stop(h.getSession().terminalId!);
    await appendFile(h.transcriptPath, `${JSON.stringify({ type: 'attachment', uuid: 'late-context', attachment: {
      type: 'hook_additional_context', content: [context], hookEvent: 'PostToolUse', toolUseID: 'tool-1',
    } })}\n`);
    await h.read();
    expect(events.some(event => event.type === 'run_failed' && event.runId === request.runId)).toBe(false);
  });

  it('gives up unconsumed guidance and announces no completion when the process exits mid-turn', async () => {
    const { h, hook, request, fence, events } = await prepare();
    const messages = h.listen();
    await hook('PreToolUse', { tool_use_id: 'tool-1', tool_name: 'Bash' });
    await h.adapter.steer(h.host, request);
    await h.terminals.stop(h.getSession().terminalId!);
    expect(h.adapter.status(h.host, h.getSession()).phase).toBe('offline');
    expect(events).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'native_input_rejected', runId: request.runId })]));
    expect(fence).not.toHaveBeenCalled();
    // A dead CLI did not finish anything: the dispatcher settles the Run from the offline status.
    expect(messages.some(message => message.type === 'append' && message.events.some(event => event.type === 'run_completed'))).toBe(false);
  });

  it('does not fence after the native hook connection aborts while waiting for the short lock', async () => {
    const { h, hook, request, fence } = await prepare();
    await hook('PreToolUse', { tool_use_id: 'tool-1', tool_name: 'Bash' });
    await h.adapter.steer(h.host, request);
    let release!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    h.host.withSessionLock = async (_sessionId, operation) => { entered(); await gate; return await operation(); };
    const launch = h.launches.at(-1)!;
    const controller = new AbortController();
    const posting = fetch(`${launch.env!.RIFFET_CLAUDE_HOOK_URL}/hook`, {
      method: 'POST', headers: { authorization: `Bearer ${launch.env!.RIFFET_CLAUDE_HOOK_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ deliveryId: 'aborted-post-tool', payload: { hook_event_name: 'PostToolUse', session_id: request.target.nativeSessionId, prompt_id: request.target.turnId, tool_use_id: 'tool-1' } }), signal: controller.signal,
    }).catch(() => undefined);
    await waiting;
    controller.abort();
    await posting;
    await new Promise(resolve => setTimeout(resolve, 25));
    release();
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(fence).not.toHaveBeenCalled();
    await hook('Stop');
  });
});

// A fenced send needs a matching native input. Late receipts can still settle an unconfirmed attempt.
describe('Claude prompt claiming and late confirmation', () => {
  const request = (h: FakeHarness, text: string): NativeBackendSendRequest => ({
    session: h.getSession(), project: h.host.getProject(h.getSession().projectId), profile: h.profile,
    commandId: 'command-1', runId: 'run-1',
    input: { text, attachmentIds: [], context: [] },
    config: { mode: 'agent' },
    commitDispatchFence: () => ({} as Run),
  });
  const userRow = (uuid: string, promptId: string, text: string, timestamp = new Date().toISOString()) => `${JSON.stringify({
    type: 'user', uuid, promptId, timestamp, message: { role: 'user', content: text },
  })}\n`;
  const taggedRows = (h: FakeHarness) => rows(h).filter(event => event.type === 'user_message_chunk' && event.data.commandId === 'command-1');
  const settle = async () => { for (let turn = 0; turn < 20; turn += 1) await new Promise(resolve => setImmediate(resolve)); };
  const realSetTimeout = globalThis.setTimeout;
  /** Lets the send reach its receipt wait on real I/O before the faked clock is moved. */
  const untilPasted = async (h: FakeHarness) => {
    const deadline = performance.now() + 2_000;
    while (h.control.pastes.length === 0 && performance.now() < deadline) {
      await new Promise<void>(resolve => setImmediate(resolve));
      if (h.control.pastes.length === 0) {
        await new Promise<void>(resolve => realSetTimeout(resolve, 5));
      }
    }
  };

  it.each(['turn', 'terminal'])('refuses targeted Stop when the %s changes during its last screen read', async changed => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    const session = h.getSession();
    await h.deliver({ hook_event_name: 'UserPromptSubmit', session_id: session.nativeSessionId, prompt_id: 'original-stop-turn', prompt: 'original task' });
    const terminal = await h.host.terminal.get(session.terminalId!);
    const screen = h.host.terminal.screen;
    let reads = 0, writes = 0;
    h.host.terminal.sendKeys = async () => { writes += 1; };
    h.host.terminal.screen = async id => {
      const value = await screen(id);
      if (++reads === 1) {
        if (changed === 'turn') await h.deliver({ hook_event_name: 'UserPromptSubmit', session_id: session.nativeSessionId, prompt_id: 'new-stop-turn', prompt: 'new task' });
        else h.host.updateSession(session.id, { terminalId: 'replacement-terminal-id' });
      }
      return value;
    };
    await expect(h.adapter.interrupt(h.host, session, h.profile, { expectedStop: { requestId: 'targeted-stop', nativeSessionId: session.nativeSessionId!,
      turnId: 'original-stop-turn', terminalId: terminal.id, terminalEpoch: terminal.epoch } })).rejects.toMatchObject({ code: 'NATIVE_STOP_TARGET_CHANGED' });
    expect(writes).toBe(0);
  });

  it('continues targeted Stop and reports onAccepted when terminal epoch bumps mid-stop on the same terminal', async () => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    const session = h.getSession();
    await h.deliver({ hook_event_name: 'UserPromptSubmit', session_id: session.nativeSessionId, prompt_id: 'epoch-stop-turn', prompt: 'long task' });
    const terminal = await h.host.terminal.get(session.terminalId!);
    const get = h.host.terminal.get;
    h.host.terminal.get = key => key === terminal.id ? Promise.resolve({ ...terminal, epoch: terminal.epoch + 4 }) : get(key);
    const onAccepted = vi.fn();
    const origKeys = h.host.terminal.sendKeys;
    h.host.terminal.sendKeys = async (id, keys, opts) => {
      await origKeys(id, keys, opts);
      await appendRows(h, humanRow('epoch-stop-turn', 'long task'), {
        type: 'user', uuid: 'interrupt-row', timestamp: new Date().toISOString(),
        message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] },
      });
    };
    const outcome = await h.adapter.interrupt(h.host, session, h.profile, {
      expectedStop: {
        requestId: 'targeted-stop-epoch-drift',
        nativeSessionId: session.nativeSessionId!,
        turnId: 'epoch-stop-turn',
        terminalId: terminal.id,
        terminalEpoch: terminal.epoch,
      },
      onAccepted,
    });
    expect(outcome).toMatchObject({ kind: 'interrupted', turnId: 'epoch-stop-turn' });
    expect(onAccepted).toHaveBeenCalledWith({ nativeSessionId: session.nativeSessionId!, turnId: 'epoch-stop-turn' });
  });

  it('keeps a manually typed copy of an earlier message on Stop and on the next send', async () => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    const text = 'previous prompt';
    const sending = h.adapter.send(h.host, request(h, text));
    await waitFor(() => h.control.pastes.length ? true : undefined);
    await h.deliver({ hook_event_name: 'UserPromptSubmit', session_id: h.getSession().nativeSessionId, prompt_id: 'old-cleanup-turn', prompt: text });
    await appendRows(h, humanRow('old-cleanup-turn', text), durationRow());
    await sending;
    await h.read();
    await waitFor(() => h.adapter.status(h.host, h.getSession()).phase === 'idle' ? true : undefined);
    h.control.screens = [IDLE_SCREEN.replace('❯ ', `❯ ${text}`)];
    h.control.reads = 0;
    const before = h.control.keys.length;
    await expect(h.adapter.interrupt(h.host, h.getSession(), h.profile, { expectedStop: {
      requestId: 'stop-cleanup', nativeSessionId: h.getSession().nativeSessionId!,
    } })).resolves.toMatchObject({ kind: 'already_ended' });
    await expect(h.adapter.send(h.host, { ...request(h, 'another request'), commandId: 'command-2', runId: 'run-2' }))
      .rejects.toMatchObject({ code: 'NATIVE_INPUT_NOT_TAKEN' });
    expect(h.control.keys.slice(before)).toEqual([]);
    expect(h.control.pastes).toEqual([text]);
  });

  it.each(['typed', 'queued'])('restores a persisted input after its untagged user row was already journaled and the runtime was lost: %s', async path => {
    const h = await makeHarness();
    const session = h.getSession();
    const file = await stat(h.transcriptPath);
    const text = 'line one\nline two';
    const run: Run = { id: 'durable-run', commandId: 'durable-command', sessionId: session.id,
      createdAt: '', updatedAt: '', prompt: text, state: 'interrupted', native: {
        backendId: 'claude', nativeSessionId: session.nativeSessionId, terminalId: session.terminalId,
        nativeInputBoundary: JSON.stringify({ type: 'claude-transcript', nativeSessionId: session.nativeSessionId, inode: file.ino, offset: file.size }),
        input: { text, attachmentIds: [], context: [] }, renderedText: text, config: { mode: 'agent' }, fingerprint: text,
        attempt: 1, configRevision: 4, delivery: 'uncertain', timings: { dispatchAt: Date.now() - 1_000 },
      } };
    const pasted = '<pasted_content id="a">line one\r\nline two</pasted_content id="a">';
    // The CLI was busy: it queued the paste, ran it once free, and the queue row's text keeps the paste wrapper.
    const queued = path === 'queued' ? [{ type: 'queue-operation', operation: 'enqueue', content: pasted }, { type: 'queue-operation', operation: 'dequeue' }]
      .map(row => `${JSON.stringify({ ...row, timestamp: new Date().toISOString() })}\n`).join('') : '';
    await appendFile(h.transcriptPath, queued + userRow('durable-user', 'durable-prompt', pasted)
      + `${JSON.stringify({ type: 'system', subtype: 'turn_duration', durationMs: 1, timestamp: new Date().toISOString() })}\n`);
    const journal = new Journal(new DatabaseSync(':memory:'));
    let ingest = new TranscriptIngest({ journal, source: () => h.adapter.transcript(h.host, session, h.profile) });
    await ingest.drain(session.id);
    const nativeId = `claude:${session.nativeSessionId}:durable-user:0`;
    expect((journal.entity(session.id, nativeId)!.payload as NativeWorkbenchEvent).data).not.toHaveProperty('commandId');
    ingest.close();
    await h.adapter.close();

    const restored = new ClaudeBackendAdapter();
    const receipts: NativeWorkbenchEvent[] = [];
    h.host.listRuns = () => [run];
    h.host.emitEvent = (_id, event) => { receipts.push(event); run.native!.nativeMessageId = event.nativeId; run.native!.delivery = 'observed'; };
    ingest = new TranscriptIngest({ journal, source: () => restored.transcript(h.host, session, h.profile) });
    cleaning.push(async () => { ingest.close(); await restored.close(); });
    await ingest.drain(session.id);
    expect(receipts).toMatchObject([{ type: 'native_input_receipt', nativeId, nativeTurnId: 'durable-prompt', runId: run.id,
      data: { commandId: run.commandId, nativeSessionId: session.nativeSessionId } }]);
    expect((journal.entity(session.id, nativeId)!.payload as NativeWorkbenchEvent).data).toMatchObject({ commandId: run.commandId });
    expect(rowsOf(journal, session.id).filter(row => row.kind === 'meta.turn_started').map(row => row.payload)).toContainEqual({ turnId: 'durable-prompt' });
    await ingest.drain(session.id);
    expect(await ingest.control(session.id, (source, writer) => source instanceof ClaudeTranscriptSource ? source.activeTurn(writer) : 'unexpected source')).toBeUndefined();
    expect(rowsOf(journal, session.id).filter(row => row.kind === 'meta.turn_ended').map(row => row.payload)).toContainEqual({ turnId: 'durable-prompt', status: 'completed' });
    expect(receipts).toHaveLength(1);
    expect(h.launches).toEqual([]);
    expect(h.control.pastes).toEqual([]);
    expect(h.control.keys).toEqual([]);
  });

  it('recovers receipt after a terminal write throws without writing the input twice', async () => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    const text = 'written before transport failed';
    const run = { id: 'errored-run', commandId: 'errored-command', sessionId: h.getSession().id } as Run;
    h.host.listRuns = () => [run];
    const receipts: NativeWorkbenchEvent[] = [];
    h.host.emitEvent = (_id, event) => { if (event.type === 'native_input_receipt') receipts.push(event); };
    const interact = h.host.terminal.withInteraction;
    h.host.terminal.withInteraction = (id, task) => interact(id, control => task({ ...control,
      paste: async value => { await control.paste(value, false); throw new Error('terminal transport failed after writing'); },
    }));
    await expect(h.adapter.send(h.host, { ...request(h, text), commandId: run.commandId, runId: run.id,
      commitDispatchFence: binding => {
        run.state = 'queued';
        run.native = { ...binding, input: { text, attachmentIds: [], context: [] }, renderedText: text, config: { mode: 'agent' },
          fingerprint: text, attempt: 1, configRevision: 4, delivery: 'dispatching', timings: { dispatchAt: Date.now() } };
        return run;
      } })).rejects.toThrow('terminal transport failed after writing');
    run.native!.delivery = 'uncertain';
    await appendFile(h.transcriptPath, userRow('errored-user', 'errored-prompt', text));
    await h.host.transcript!.pullMainTail!(h.getSession().id);
    expect(receipts).toMatchObject([{ type: 'native_input_receipt', runId: run.id, data: { commandId: run.commandId } }]);
    expect(h.control.pastes).toEqual([text]);
    expect(h.control.keys).toEqual([]);
  });

  it.each(['two-messages', 'two-runs', 'wrong-inode', 'wrong-session', 'before-fence', 'newer-cancelled-write', 'truncated-file'])
    ('does not guess durable receipt ownership with %s', async reason => {
      const h = await makeHarness();
      const session = h.getSession();
      await appendFile(h.transcriptPath, userRow('old-user', 'old-prompt', 'same text'));
      const file = await stat(h.transcriptPath);
      const run: Run = { id: 'run', commandId: 'command', sessionId: session.id, createdAt: '', updatedAt: '', prompt: 'same text', state: 'interrupted', native: {
        backendId: 'claude', nativeSessionId: reason === 'wrong-session' ? 'another-session' : session.nativeSessionId,
        nativeInputBoundary: JSON.stringify({ type: 'claude-transcript', nativeSessionId: session.nativeSessionId,
          inode: reason === 'wrong-inode' ? file.ino + 1 : file.ino, offset: file.size }),
        input: { text: 'same text', attachmentIds: [], context: [] }, renderedText: 'same text', config: { mode: 'agent' }, fingerprint: 'same text',
        attempt: 1, configRevision: 4, delivery: 'uncertain', timings: { dispatchAt: Date.now() - 1_000 },
      } };
      const runs = [run];
      if (reason === 'two-runs') runs.push({ ...run, id: 'run2', commandId: 'command2', native: { ...run.native! } });
      if (reason === 'newer-cancelled-write' || reason === 'truncated-file') {
        await appendFile(h.transcriptPath, `${JSON.stringify({ type: 'api-request' })}\n`);
        const newerFile = await stat(h.transcriptPath);
        runs.push({ ...run, id: 'run2', commandId: 'command2', native: { ...run.native!, delivery: 'cancelled', stage: 'acknowledged',
          nativeInputBoundary: JSON.stringify({ type: 'claude-transcript', nativeSessionId: session.nativeSessionId, inode: file.ino, offset: newerFile.size + (reason === 'truncated-file' ? 10_000 : 0) }) } });
      }
      if (reason !== 'before-fence') await appendFile(h.transcriptPath, userRow('new-user', 'new-prompt', 'same text'));
      if (reason === 'two-messages') await appendFile(h.transcriptPath, userRow('other-user', 'other-prompt', 'same text'));
      h.host.listRuns = () => runs;
      const receipts: NativeWorkbenchEvent[] = [];
      h.host.emitEvent = (_id, event) => receipts.push(event);
      const journal = new Journal(new DatabaseSync(':memory:'));
      const ingest = new TranscriptIngest({ journal, source: () => h.adapter.transcript(h.host, session, h.profile) });
      cleaning.push(async () => { ingest.close(); });
      await ingest.drain(session.id);
      expect(receipts).toEqual([]);
      expect(rowsOf(journal, session.id).filter(row => row.kind === 'user_message_chunk').some(row => (row.payload as NativeWorkbenchEvent).data.commandId)).toBe(false);
      expect(h.control.pastes).toEqual([]);
      expect(h.control.keys).toEqual([]);
    });

  it.each(['empty', 'settled-prose', 'composer-input', 'queued-input', 'background', 'busy', 'wrong-terminal', 'reopened-terminal', 'epoch-changed', 'unreadable'])
    ('checks whether input can be released without changing the native terminal: %s', async reason => {
      const h = await makeHarness({ screen: reason === 'composer-input' ? IDLE_SCREEN.replace('❯ ', '❯ remains here') : IDLE_SCREEN });
      const session = h.getSession();
      await appendFile(h.transcriptPath, userRow('finished-user', 'finished-prompt', 'done')
        + `${JSON.stringify({ type: 'system', subtype: 'turn_duration', durationMs: 1, timestamp: new Date().toISOString() })}\n`);
      const journal = new Journal(new DatabaseSync(':memory:'));
      const ingest = new TranscriptIngest({ journal, source: () => h.adapter.transcript(h.host, session, h.profile) });
      cleaning.push(async () => { ingest.close(); });
      h.host.journal = journal;
      h.host.transcript = {
        activities: id => ingest.activities(id),
        drain: id => ingest.drain(id),
        endTurn: (id, turn, status, at, error) => ingest.endTurn(id, turn, status, at, error),
        withSource: (id, task) => ingest.control(id, task),
        wake: id => ingest.wake(id),
      };
      if (reason === 'queued-input') await appendFile(h.transcriptPath, `${JSON.stringify({ type: 'queue-operation', operation: 'enqueue', content: 'still queued' })}\n`);
      if (reason === 'background') await appendFile(h.transcriptPath, [
        { type: 'assistant', uuid: 'background-call', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'background-tool', name: 'Bash', input: { command: 'sleep 100', run_in_background: true } }] } },
        { type: 'user', uuid: 'background-result', toolUseResult: { backgroundTaskId: 'background-task' }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'background-tool', content: 'Command running in background with ID: background-task' }] } },
        { type: 'system', subtype: 'turn_duration', durationMs: 1 },
      ].map(row => `${JSON.stringify({ timestamp: new Date().toISOString(), ...row })}\n`).join(''));
      if (reason === 'busy') await appendFile(h.transcriptPath, userRow('busy-user', 'busy-prompt', 'working'));
      if (reason === 'unreadable') h.terminals.screens.set(session.terminalId!, undefined);
      if (reason === 'epoch-changed') {
        await h.read();
        let captures = 0;
        const screen = h.host.terminal.screen;
        h.host.terminal.screen = async id => {
          const drawn = await screen(id);
          // The first capture checks process status; the second checks the empty composer.
          if (++captures === 2) {
            const terminal = await h.terminals.get(id);
            const get = h.host.terminal.get;
            h.host.terminal.get = key => key === id ? Promise.resolve({ ...terminal, epoch: terminal.epoch + 1 }) : get(key);
          }
          return drawn;
        };
      }
      const run = { id: 'run', native: { backendId: 'claude', nativeSessionId: session.nativeSessionId,
        terminalId: reason === 'wrong-terminal' ? 'another-terminal' : session.terminalId,
        terminalEpoch: reason === 'reopened-terminal' ? 99 : reason === 'epoch-changed' ? 1 : undefined } } as Run;
      if (reason === 'settled-prose') {
        let tail = '  the second line of the answer';
        let frameId = 0;
        const capture = vi.fn(async (id: string, _options?: { fresh?: boolean }) => surfaceFrameFromString(
          ['❯ Previous question', '⏺ A wrapped answer', tail, '', '─'.repeat(60), '❯ ', '─'.repeat(60), '  ⏵⏵ auto mode on'].join('\n'),
          { terminalId: id, epoch: 1, frameId: ++frameId, capturedAt: Date.now(), cols: 60, rows: 8, cursorX: 2, cursorY: 5, cursorVisible: true, styleAvailable: true },
        ));
        h.host.terminal.surfaceFrame = capture;
        const release = () => h.adapter.canReleaseInput(h.host, session, h.profile, run);
        vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
        try {
          await h.read();
          const runtime = (h.adapter as unknown as { runtimes: Map<string, { refreshScreenState(): Promise<void>; screenDialogTask?: Promise<void> }> }).runtimes.get(session.id)!;
          const poll = async () => { await runtime.screenDialogTask; await runtime.refreshScreenState(); };
          await poll();
          expect(await release()).toBe(false);
          vi.setSystemTime(Date.now() + 2_001);
          await poll();
          expect(await release()).toBe(true);
          expect(capture).toHaveBeenCalledWith(session.terminalId, expect.objectContaining({ fresh: true }));
          tail += ' still writing';
          expect(await release()).toBe(false);
        } finally { vi.useRealTimers(); }
        return;
      }
      // A terminal someone opened and handed back since the send is read as it is now; one that moves during the check is not.
      expect(await h.adapter.canReleaseInput(h.host, session, h.profile, run)).toBe(['empty', 'reopened-terminal', 'queued-input'].includes(reason));
      expect(h.launches).toEqual([]);
      expect(h.control.pastes).toEqual([]);
      expect(h.control.keys).toEqual([]);
      expect(h.terminals.stopped).toEqual([]);
    });

  it('recovers a persisted uncertain receipt when the transcript has escaped pasted_content tags or U+FFFD mangling', async () => {
    const h = await makeHarness();
    const session = h.getSession();
    const file = await stat(h.transcriptPath);
    const text = '第一行\n首轮 mock 把 `</pasted_content …>` 识别为末行\n查看日志';
    const run: Run = { id: 'escaped-run', commandId: 'escaped-command', sessionId: session.id,
      createdAt: '', updatedAt: '', prompt: text, state: 'interrupted', native: {
        backendId: 'claude', nativeSessionId: session.nativeSessionId, terminalId: session.terminalId,
        nativeInputBoundary: JSON.stringify({ type: 'claude-transcript', nativeSessionId: session.nativeSessionId, inode: file.ino, offset: file.size }),
        input: { text, attachmentIds: [], context: [] }, renderedText: text, config: { mode: 'agent' }, fingerprint: text,
        attempt: 1, configRevision: 4, delivery: 'uncertain', timings: { dispatchAt: Date.now() - 1_000 },
      } };
    const stored = '\n\n<pasted_content id="8366">\n第一行\n首轮 mock 把 `<\\/pasted_content …>` 识别为末行\n查\uFFFD日志\n</pasted_content id="8366">\n\n';
    await appendFile(h.transcriptPath, userRow('escaped-user', 'escaped-prompt', stored)
      + `${JSON.stringify({ type: 'system', subtype: 'turn_duration', durationMs: 1, timestamp: new Date().toISOString() })}\n`);
    const journal = new Journal(new DatabaseSync(':memory:'));
    const receipts: NativeWorkbenchEvent[] = [];
    h.host.listRuns = () => [run];
    h.host.emitEvent = (_id, event) => { receipts.push(event); run.native!.nativeMessageId = event.nativeId; run.native!.delivery = 'observed'; };
    const ingest = new TranscriptIngest({ journal, source: () => h.adapter.transcript(h.host, session, h.profile) });
    cleaning.push(async () => { ingest.close(); });
    await ingest.drain(session.id);
    expect(receipts).toMatchObject([{
      type: 'native_input_receipt',
      nativeId: `claude:${session.nativeSessionId}:escaped-user:0`,
      nativeTurnId: 'escaped-prompt',
      runId: run.id,
      data: { commandId: run.commandId, nativeSessionId: session.nativeSessionId },
    }]);
  });

  it('preserves commandId across queued wrapped pasted_content rows and never re-claims a queueReleasedAt run by text', async () => {
    const h = await makeHarness();
    const session = h.getSession();
    const file = await stat(h.transcriptPath);
    const text = '第一行\n首轮 mock 把 `</pasted_content …>` 识别为末行';
    const releasedRun: Run = { id: 'released-run', commandId: 'released-cmd', sessionId: session.id,
      createdAt: '', updatedAt: '', prompt: text, state: 'interrupted', native: {
        backendId: 'claude', nativeSessionId: session.nativeSessionId, terminalId: session.terminalId,
        nativeInputBoundary: JSON.stringify({ type: 'claude-transcript', nativeSessionId: session.nativeSessionId, inode: file.ino, offset: file.size }),
        input: { text, attachmentIds: [], context: [] }, renderedText: text, config: { mode: 'agent' }, fingerprint: text,
        attempt: 1, configRevision: 4, delivery: 'uncertain', queueReleasedAt: new Date().toISOString(),
        timings: { dispatchAt: Date.now() - 2_000 },
      } };
    const stored = '\n\n<pasted_content id="8366">\n第一行\n首轮 mock 把 `<\\/pasted_content …>` 识别为末行\n</pasted_content id="8366">\n\n';
    const queued = [
      { type: 'queue-operation', operation: 'enqueue', content: stored, timestamp: new Date().toISOString() },
      { type: 'queue-operation', operation: 'dequeue', timestamp: new Date().toISOString() },
    ].map(row => `${JSON.stringify(row)}\n`).join('');
    await appendFile(h.transcriptPath, queued + userRow('queued-user', 'queued-prompt', stored)
      + `${JSON.stringify({ type: 'system', subtype: 'turn_duration', durationMs: 1, timestamp: new Date().toISOString() })}\n`);

    // 1. Released run must NOT claim the new identical input via enqueue or recoverInputs.
    const journal1 = new Journal(new DatabaseSync(':memory:'));
    const receipts1: NativeWorkbenchEvent[] = [];
    h.host.listRuns = () => [releasedRun];
    h.host.emitEvent = (_id, event) => { receipts1.push(event); };
    const ingest1 = new TranscriptIngest({ journal: journal1, source: () => h.adapter.transcript(h.host, session, h.profile) });
    cleaning.push(async () => { ingest1.close(); });
    await ingest1.drain(session.id);
    expect(receipts1).toEqual([]);
    expect((journal1.entity(session.id, `claude:${session.nativeSessionId}:queued-user:0`)!.payload as NativeWorkbenchEvent).data).not.toHaveProperty('commandId');

    // 2. Unreleased run claims the queued wrapped paste and keeps its commandId on the dequeued user row.
    const activeRun: Run = { ...releasedRun, id: 'active-run', commandId: 'active-cmd', native: { ...releasedRun.native!, queueReleasedAt: undefined } };
    const journal2 = new Journal(new DatabaseSync(':memory:'));
    const receipts2: NativeWorkbenchEvent[] = [];
    h.host.listRuns = () => [activeRun];
    h.host.emitEvent = (_id, event) => { receipts2.push(event); activeRun.native!.nativeMessageId = event.nativeId; activeRun.native!.delivery = 'observed'; };
    const ingest2 = new TranscriptIngest({ journal: journal2, source: () => h.adapter.transcript(h.host, session, h.profile) });
    cleaning.push(async () => { ingest2.close(); });
    await ingest2.drain(session.id);
    expect((journal2.entity(session.id, `claude:${session.nativeSessionId}:queued-user:0`)!.payload as NativeWorkbenchEvent).data).toMatchObject({ commandId: activeRun.commandId });
  });

  it.each([
    'later-confirmed-run',
    'screen-recovery',
    'two-manual-turns',
    'recreated-terminal',
    'single-unattributed-turn',
    'superseded-without-end',
    'prefence-queued',
    'same-prompt-recorded',
    'browser-owned',
  ])('proves canReleaseAfterLaterTurn only for an independently attributed explicitly completed later turn: %s', async mode => {
    const h = await makeHarness({ screen: IDLE_SCREEN });
    const session = h.getSession();
    const baseAt = Date.now() - 5_000;
    await appendFile(h.transcriptPath, userRow('before-user', 'before-prompt', 'earlier message', new Date(baseAt - 2_000).toISOString())
      + `${JSON.stringify({ type: 'system', subtype: 'turn_duration', durationMs: 1, timestamp: new Date(baseAt - 1_000).toISOString() })}\n`);
    const fenceFile = await stat(h.transcriptPath);
    const turnEnd = (ts: number) => `${JSON.stringify({ type: 'system', subtype: 'turn_duration', durationMs: 1, timestamp: new Date(ts).toISOString() })}\n`;
    const otherRun = mode === 'later-confirmed-run' || mode === 'recreated-terminal' || mode === 'screen-recovery' ? {
      id: 'later-run', commandId: 'later-cmd', sessionId: session.id,
      createdAt: '', updatedAt: '', prompt: 'a distinct later message', state: 'completed',
      native: {
        backendId: 'claude', nativeSessionId: session.nativeSessionId, terminalId: session.terminalId,
        nativeMessageId: `claude:${session.nativeSessionId}:later-user:0`,
        nativeInputBoundary: JSON.stringify({ type: 'claude-transcript', nativeSessionId: session.nativeSessionId, inode: fenceFile.ino, offset: fenceFile.size + 1 }),
        input: { text: 'a distinct later message', attachmentIds: [], context: [] },
        renderedText: 'a distinct later message', config: { mode: 'agent' }, fingerprint: 'fp-later',
        attempt: 1, configRevision: 0, delivery: 'observed', timings: { dispatchAt: baseAt + 500 },
      },
    } as Run : undefined;

    if (mode === 'prefence-queued') {
      // Dequeued after the fence from an unknown pre-fence queue entry: must not count as a later turn.
      await appendFile(h.transcriptPath, `${JSON.stringify({ type: 'queue-operation', operation: 'dequeue', timestamp: new Date(baseAt + 500).toISOString() })}\n`
        + userRow('later-user', 'later-prompt', 'queued before fence', new Date(baseAt + 1_000).toISOString())
        + turnEnd(baseAt + 2_000));
    } else if (mode === 'superseded-without-end') {
      // First post-fence turn superseded without its own turn_duration/Stop; second is ended by turn_duration only if mode wasn't superseded.
      await appendFile(h.transcriptPath, userRow('later-1', 'prompt-1', 'first post-fence', new Date(baseAt + 1_000).toISOString())
        + userRow('later-2', 'prompt-2', 'second post-fence', new Date(baseAt + 2_000).toISOString()));
    } else if (mode === 'two-manual-turns') {
      await appendFile(h.transcriptPath, userRow('later-1', 'prompt-1', 'first post-fence', new Date(baseAt + 1_000).toISOString())
        + turnEnd(baseAt + 1_500)
        + userRow('later-2', 'prompt-2', 'second post-fence', new Date(baseAt + 2_000).toISOString())
        + turnEnd(baseAt + 2_500));
    } else {
      const laterText = mode === 'same-prompt-recorded' ? 'uncertain message text' : 'a distinct later message';
      await appendFile(h.transcriptPath, userRow('later-user', 'later-prompt', laterText, new Date(baseAt + 1_000).toISOString())
        + turnEnd(baseAt + 2_000));
    }
    if (mode === 'browser-owned') {
      const get = h.host.terminal.get;
      h.host.terminal.get = async id => ({ ...(await get(id)), ...(id === session.terminalId ? { ownerId: 'browser-1' } : {}) });
    }
    const run = {
      id: 'uncertain-run', commandId: 'uncertain-cmd', sessionId: session.id,
      createdAt: '', updatedAt: '', prompt: 'uncertain message text', state: 'interrupted',
      native: {
        backendId: 'claude', nativeSessionId: session.nativeSessionId,
        terminalId: mode === 'recreated-terminal' ? 'old-terminal' : session.terminalId,
        nativeInputBoundary: JSON.stringify({ type: 'claude-transcript', nativeSessionId: session.nativeSessionId, inode: fenceFile.ino, offset: fenceFile.size }),
        input: { text: 'uncertain message text', attachmentIds: [], context: [] },
        renderedText: 'uncertain message text', config: { mode: 'agent' }, fingerprint: 'fp',
        attempt: 1, configRevision: 0, delivery: 'uncertain', timings: { dispatchAt: baseAt },
      },
    } as Run;
    h.host.listRuns = () => (otherRun ? [run, otherRun] : [run]);
    const journal = new Journal(new DatabaseSync(':memory:'));
    const ingest = new TranscriptIngest({ journal, source: () => h.adapter.transcript(h.host, session, h.profile) });
    cleaning.push(async () => { ingest.close(); });
    h.host.journal = journal;
    h.host.transcript = {
      activities: id => ingest.activities(id),
      drain: id => ingest.drain(id),
      endTurn: (id, turn, status, at, error) => ingest.endTurn(id, turn, status, at, error),
      withSource: (id, task) => ingest.control(id, task),
      wake: id => ingest.wake(id),
    };
    if (mode === 'screen-recovery') {
      const draft = IDLE_SCREEN.replace(/^❯ $/m, '❯ unsent draft');
      let screen: string | undefined = draft;
      h.host.terminal.screen = async () => screen;
      const check = () => h.adapter.canReleaseAfterLaterTurn(h.host, session, h.profile, run);
      vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
      try {
        expect(await check()).toBe(false);
        const messages = h.listen();
        const runtime = (h.adapter as unknown as { runtimes: Map<string, { refreshScreenState(): Promise<void>; screenDialogTask?: Promise<void> }> }).runtimes.get(session.id)!;
        const poll = async () => { await runtime.screenDialogTask; await runtime.refreshScreenState(); };
        const wakes = () => messages.filter(message => message.type === 'status' && message.recheckDelivery);

        screen = IDLE_SCREEN;
        await poll();
        expect(wakes()).toEqual([]); // A readable draft never registers a missing-screen recovery.

        screen = undefined;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          expect(await check()).toBe(false);
          vi.setSystemTime(Date.now() + 2_001);
        }
        // The first readable poll may arrive after the actor has spent all its delayed checks.
        screen = draft;
        await poll();
        expect(wakes()).toEqual([]);
        screen = IDLE_SCREEN;
        await poll();
        expect(wakes()).toHaveLength(1);

        // Successive probe failures cannot keep refreshing the budget while the poll reads the screen.
        screen = undefined;
        expect(await check()).toBe(false);
        screen = IDLE_SCREEN;
        await poll();
        await poll();
        expect(wakes()).toHaveLength(1);

        screen = undefined;
        await poll();
        screen = IDLE_SCREEN;
        await poll();
        expect(wakes()).toHaveLength(2);
        expect(await check()).toBe(true);
      } finally { vi.useRealTimers(); }
      return;
    }
    expect(await h.adapter.canReleaseAfterLaterTurn(h.host, session, h.profile, run))
      .toBe(mode === 'later-confirmed-run' || mode === 'two-manual-turns' || mode === 'recreated-terminal');
  });

  it('claims the first new prompt after the fence even when its hook text is wrapped, but not a synthetic turn', async () => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    const session = h.getSession();
    void h.adapter.send(h.host, request(h, 'fix the bug')).catch(() => undefined);
    await waitFor(() => (h.control.pastes.length > 0 ? true : undefined));
    const runtime = (h.adapter as unknown as { runtimes: Map<string, { pendingSend?: { promptSeen: boolean; promptId?: string } }> }).runtimes.get(session.id)!;
    const submit = (prompt: string, promptId: string) => h.deliver({ hook_event_name: 'UserPromptSubmit', session_id: session.nativeSessionId, prompt, prompt_id: promptId, permission_mode: 'default' });

    await submit('<task-notification><task-id>t</task-id></task-notification>', 'prompt-notice');
    expect(runtime.pendingSend).toBeUndefined();
    await submit('<ide_opened_file>a.ts</ide_opened_file>\nfix  the\nbug', 'prompt-wrapped');
    expect(h.adapter.status(h.host, h.getSession()).activeTurn).toMatchObject({ turnId: 'prompt-wrapped' });
  });

  it('names a task report’s live turn by the runId its rows carry', async () => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    h.listen();
    await appendFile(h.transcriptPath, `${JSON.stringify({
      type: 'user', uuid: 'notice-row', promptId: 'prompt-notice', timestamp: new Date().toISOString(), origin: { kind: 'task-notification' },
      message: { role: 'user', content: '<task-notification><task-id>t</task-id><status>completed</status><summary>done</summary></task-notification>' },
    })}\n`);
    const activeTurnId = await waitFor(() => h.adapter.status(h.host, h.getSession()).activeTurnId);
    const notice = rows(h).find(event => event.type === 'task_notification');
    expect(notice).toBeDefined();
    expect(activeTurnId).toBe(notice!.nativeTurnId);
  });

  it('confirms a prompt whose transcript row appears after the receipt wait gave up, once', async () => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    h.listen();
    const prompt = 'late but delivered';
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    try {
      const sending = h.adapter.send(h.host, request(h, prompt));
      sending.catch(() => undefined);
      await untilPasted(h);
      await vi.advanceTimersByTimeAsync(95_000);
      await expect(sending).resolves.toBeUndefined();
      expect(taggedRows(h)).toHaveLength(0);

      await appendFile(h.transcriptPath, userRow('late-user', 'prompt-late', prompt));
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.waitFor(() => expect(taggedRows(h)).toHaveLength(1), { timeout: 2_000, interval: 10 });
      expect(taggedRows(h)[0]!.data.content).toMatchObject({ text: prompt });

      // The second check finds nothing left to confirm and does not tag the row again.
      await vi.advanceTimersByTimeAsync(120_000);
      await settle();
      expect(taggedRows(h)).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });

  it('re-maps a row that was already shown untagged once a late hook claims the send', async () => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    h.listen();
    const prompt = 'the CLI rewrote this one';
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    try {
      const sending = h.adapter.send(h.host, request(h, prompt));
      sending.catch(() => undefined);
      await untilPasted(h);
      await appendFile(h.transcriptPath, userRow('rewritten-user', 'prompt-rewritten', 'something else entirely'));
      await vi.advanceTimersByTimeAsync(95_000);
      await expect(sending).resolves.toBeUndefined();
      expect(taggedRows(h)).toHaveLength(0);

      await h.read();

      await h.deliver({ hook_event_name: 'UserPromptSubmit', session_id: h.getSession().nativeSessionId, prompt: `<ide_opened_file>a.ts</ide_opened_file>\n${prompt}`, prompt_id: 'prompt-rewritten', permission_mode: 'default' });
      await vi.advanceTimersByTimeAsync(5);
      await vi.waitFor(() => expect(taggedRows(h)).toHaveLength(1), { timeout: 2_000, interval: 10 });
    } finally { vi.useRealTimers(); }
  });
});
