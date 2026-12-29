import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createClaudeKit, createClaudeRoot, removeClaudeRoot, randomUUID, readFile, stat, writeFile, join, DatabaseSync, interaction, AppError, activityOfEvent, JournalFeed, rowsOf, Journal, TranscriptIngest, ClaudeBackendAdapter, surfaceFrameFromString, IDLE_STATUS, IDLE_SCREEN, BARE_SCREEN, STUB_CLI, waitFor, commitPick, appendRows, humanRow, durationRow, backgroundAgentFiles, rows, runningAgents, startBackgroundAgent, flagValue } from '../../../../../tests/helpers/claude-backend-harness.js';
import type { NativeStatus, NativeWorkbenchEvent, Run, NativeBackendSendRequest, FakeHarness } from '../../../../../tests/helpers/claude-backend-harness.js';

let root = '';
const cleaning: Array<() => Promise<void>> = [];
const { makeHarness, collectCompatSignals, watchNativeId } = createClaudeKit({ getRoot: () => root, cleaning });

beforeAll(async () => { root = await createClaudeRoot(); });
afterEach(async () => { for (const clean of cleaning.splice(0)) await clean(); });
afterAll(async () => { await removeClaudeRoot(root); });

// The two questions a write has to answer are not the same one. "Is this session finished?" is what
// the status reports; "will this CLI run a prompt right now?" is what the send guard asks. A CLI that
// is only waiting on background agents answers yes to the second while still working on the first.
describe('Claude sending while background work is tracked', () => {
  const request = (h: FakeHarness, prompt: string): NativeBackendSendRequest => ({
    session: h.getSession(), project: h.host.getProject(h.getSession().projectId), profile: h.profile,
    commandId: 'command-delegated', runId: 'run-delegated',
    input: { text: prompt, attachmentIds: [], context: [] },
    config: { mode: 'agent' },
    commitDispatchFence: () => ({} as Run),
  });

  it('counts an unknown reconfigure surface once while repeated observations report the same block', async () => {
    const signals = await collectCompatSignals();
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    const session = h.getSession();
    const runtime = (h.adapter as unknown as { runtimes: Map<string, { refreshScreenState(): Promise<void>; refreshStatus(): void }> }).runtimes.get(session.id)!;
    await runtime.refreshScreenState();
    h.store.update({ configPending: true });
    h.terminals.screens.set(session.terminalId!, BARE_SCREEN);
    for (let poll = 0; poll < 3; poll++) {
      await runtime.refreshScreenState();
      runtime.refreshStatus();
    }
    expect(signals()).toHaveLength(2);
    expect(signals()).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'surface-unknown', cliVersion: '2.1.252', count: 1 }),
      expect.objectContaining({ kind: 'reconfigure-blocked', cliVersion: '2.1.252', count: 1 }),
    ]));

    h.terminals.screens.set(session.terminalId!, IDLE_SCREEN.replace('❯ ', '❯ unfinished draft'));
    await runtime.refreshScreenState();
    expect(signals().find(signal => signal.kind === 'reconfigure-blocked')?.count).toBe(1);
    expect(signals().find(signal => signal.kind === 'surface-unknown')?.count).toBe(1);
  });

  it('points pending configuration to the terminal when the footer is missing, then wakes delivery when it returns', async () => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    const session = h.getSession();
    const runtime = (h.adapter as unknown as { runtimes: Map<string, { refreshScreenState(): Promise<void>; screenDialogTask?: Promise<void> }> }).runtimes.get(session.id)!;
    const poll = async () => { await runtime.screenDialogTask; await runtime.refreshScreenState(); };
    const status = () => h.adapter.status(h.host, h.getSession());
    const heard = h.listen();
    h.terminals.screens.set(session.terminalId!, IDLE_SCREEN.split('    Opus')[0]!);
    await poll();
    h.store.update({ configPending: true });
    await poll();
    expect(status().requiredAction).toEqual({ reason: 'terminal', target: 'terminal' });
    expect(status().runtimeControl?.notice?.label?.en).toMatch(/background|terminal/i);
    expect(status().runtimeControl?.notice?.action).toBeUndefined();
    expect(h.launches).toHaveLength(1);

    heard.length = 0;
    h.terminals.screens.set(session.terminalId!, IDLE_SCREEN);
    await poll();
    expect(status().requiredAction).toBeUndefined();
    expect(heard).toContainEqual(expect.objectContaining({ type: 'status', recheckDelivery: true }));
  });

  it('writes straight away while only background agents run, and reports the session idle', async () => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    await waitFor(() => (h.adapter.status(h.host, h.getSession()).phase === 'idle' ? true : undefined));
    await startBackgroundAgent(h);
    // The main agent is free: background work is reported through its own `subagent` frames.
    expect(h.adapter.status(h.host, h.getSession()).phase).toBe('idle');

    const sending = h.adapter.send(h.host, request(h, '接着做 plan 的展示')).catch(() => undefined);

    await waitFor(() => (h.control.pastes.length > 0 ? true : undefined));
    expect(h.control.pastes).toEqual(['接着做 plan 的展示']);
    void sending;
  });

  // 2.1.302 draws a focused tasks entry only in reverse video; while it has the keyboard a paste is dropped and Enter opens it.
  it('gives the box back the keyboard from a focused tasks entry, and presses Enter for a paste the box shows late only once it does', async () => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    await waitFor(() => (h.adapter.status(h.host, h.getSession()).phase === 'idle' ? true : undefined));
    const rule = '─'.repeat(60);
    const withShell = [rule, '❯ ', rule, '  ⏵⏵ auto mode on · 1 shell'].join('\n');
    const focusedShell = [rule, '❯ ', rule, '  \u001b[38;5;137m⏵⏵ auto mode on\u001b[38;5;241m · \u001b[7m\u001b[38;5;37m1 shell\u001b[0m'].join('\n');
    h.control.screens = [withShell];
    let tasksFocused = true;
    const interact = h.host.terminal.withInteraction;
    h.host.terminal.withInteraction = (id, task) => interact(id, control => task({
      ...control,
      screen: async options => tasksFocused ? (options?.styled ? focusedShell : withShell) : control.screen(options),
      keys: async keys => {
        if (keys.includes('Up')) tasksFocused = false;
        if (keys.includes('Enter')) expect(tasksFocused).toBe(false);
        await control.keys(keys);
      },
      paste: async (text, submit) => {
        if (tasksFocused) return;
        await control.paste(text, submit);
      },
    }));
    void h.adapter.send(h.host, request(h, 'first')).catch(() => undefined);
    await waitFor(() => (h.control.keys.some(keys => keys.includes('Enter')) ? true : undefined));
    expect(h.control.keys.slice(0, 2)).toEqual([['Up'], ['Enter']]);
    expect(h.control.pastes).toEqual(['first']);

    const dropped = await makeHarness();
    await dropped.open();
    await dropped.deliverSessionStart('default');
    await waitFor(() => (dropped.adapter.status(dropped.host, dropped.getSession()).phase === 'idle' ? true : undefined));
    dropped.control.dropPastes = true;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    try {
      const sending = dropped.adapter.send(dropped.host, request(dropped, 'second'));
      sending.catch(() => undefined);
      await vi.waitFor(() => expect(dropped.control.pastes).toHaveLength(1));
      // The same write lease covers a slow redraw.
      await vi.advanceTimersByTimeAsync(3_000);
      expect(dropped.control.pastes).toEqual(['second']);
      expect(dropped.control.keys).toEqual([]);
      // The CLI draws the paste late (several image paths take it a long while): the original interaction presses the one Enter.
      dropped.control.typed = 'second';
      dropped.terminals.screens.set(dropped.getSession().terminalId!, IDLE_SCREEN.replace('❯ ', '❯ second'));
      await vi.advanceTimersByTimeAsync(600);
      expect(dropped.control.keys).toEqual([['Enter']]);
    } finally { vi.useRealTimers(); }
  });

  it('refuses a write while the main turn is running, and while no input box is drawn', async () => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    await h.deliver({ hook_event_name: 'UserPromptSubmit', session_id: h.getSession().nativeSessionId, prompt: 'working', prompt_id: 'p-busy', permission_mode: 'default' });
    await expect(h.adapter.send(h.host, request(h, '别插队'))).rejects.toMatchObject({ code: 'CLI_BUSY' });
    await h.deliver({ hook_event_name: 'Stop', session_id: h.getSession().nativeSessionId, prompt_id: 'p-busy' });
    h.control.screens = [BARE_SCREEN];
    await expect(h.adapter.send(h.host, request(h, '没有输入框'))).rejects.toMatchObject({ code: 'CLI_INTERACTION_REQUIRED' });
    expect(h.adapter.status(h.host, h.getSession()).phase).toBe('idle');
    expect(h.adapter.status(h.host, h.getSession()).requiredAction).toBeUndefined();
    expect(h.adapter.interaction(h.host, h.getSession())).toBeUndefined();
    expect(h.control.pastes).toEqual([]);
  });

  it('refuses an inline dialog before fencing or writing even when the screen poll still reports idle', async () => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    // Only the locked capture sees the newly drawn dialog; the background observer still sees an idle composer.
    h.control.screens = [
      ['─'.repeat(60), ' Teach auto mode about your environment?', '',
        ' Auto mode works better when it knows your environment. Takes about a minute.', '',
        ' ❯ 1. Yes', '   2. Not now', "   3. Don't show again", '',
        ' Enter to confirm · Esc to cancel', '', IDLE_SCREEN.slice(IDLE_SCREEN.indexOf('─'))].join('\n'),
    ];
    const commitDispatchFence = vi.fn();
    await expect(h.adapter.send(h.host, { ...request(h, 'continue'), commitDispatchFence }))
      .rejects.toMatchObject({ code: 'CLI_INTERACTION_REQUIRED' });
    expect(commitDispatchFence).not.toHaveBeenCalled();
    expect(h.control.pastes).toEqual([]);
    expect(h.control.keys).toEqual([]);
  });

  it('unwinds 1-level (/usage) and 2-level (/mcp) local TUI overlays with bounded physical Esc steps, syncs flushed dismissal rows, and fails closed when Esc has no effect or foreign draft exists', async () => {
    const rule = '─'.repeat(60);
    const padLines = (text: string, height = 10) => {
      const lines = text.split('\n');
      while (lines.length < height) lines.unshift('');
      return lines.join('\n');
    };
    const mcpPage2 = padLines([
      rule,
      ' Riffet MCP Server',
      ' Status: ✔ connected',
      ' ❯ 1. View tools',
      '   2. Clear authentication',
      '   3. Reconnect',
      '   4. Disable',
      ' ↑/↓ to navigate · Enter to select · Esc to back',
    ].join('\n'));
    const mcpPage1 = padLines([
      rule,
      ' Manage MCP servers',
      ' 1 server',
      '',
      '   Built-in MCPs (always available)',
      ' ❯ ✔ riffet   39 tools',
      '',
      ' ↑/↓ to navigate · Enter to confirm · Esc to cancel',
    ].join('\n'));
    const usageOverlay = padLines([
      rule,
      ' Settings:  Status   Config   Usage',
      '',
      ' Current session',
      ' ████████████████ 28% used',
      '',
      ' Esc to cancel',
    ].join('\n'));
    const idlePadded = padLines(IDLE_SCREEN);
    const idlePromptRow = idlePadded.split('\n').findIndex(line => line.startsWith('❯ '));

    // 1. 2-level /mcp stack: Page 2 (`Esc to back`) --Esc--> Page 1 (`Esc to cancel`) --Esc--> IDLE_SCREEN
    //    -> Claude flushes `MCP dialog dismissed` to JSONL -> send() syncs transcript, captures fresh byte fence, and delivers.
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    let depth = 2;
    let flushed = false;
    let frameSeq = 10;
    const origWithInteraction = h.host.terminal.withInteraction;
    h.host.terminal.withInteraction = async (terminalId, fn) => origWithInteraction(terminalId, async control => {
      const base = control as {
        screen: (opts?: { styled?: boolean }) => Promise<string>;
        keys: (keys: string[]) => Promise<void>;
        paste: (text: string) => Promise<void>;
      };
      return fn({
        ...base,
        surfaceFrame: async () => surfaceFrameFromString(
          depth === 2 ? mcpPage2
            : depth === 1 ? mcpPage1
            : h.control.typed ? idlePadded.replace(/^❯ $/m, `❯ ${h.control.typed}`) : idlePadded,
          {
            styleAvailable: true, cols: 100, rows: 10,
            terminalId, paneId: terminalId, epoch: 1, frameId: ++frameSeq,
            cursorVisible: depth === 0, cursorX: 2 + (h.control.typed?.length ?? 0), cursorY: idlePromptRow,
          },
        ),
        keys: async (keys: string[]) => {
          await base.keys(keys);
          if (keys.includes('Escape') && depth > 0) {
            depth -= 1;
            if (depth === 0 && !flushed) {
              flushed = true;
              const ts = new Date().toISOString();
              await writeFile(h.transcriptPath, [
                JSON.stringify({ type: 'system', subtype: 'local_command', uuid: 'u-mcp', isMeta: false, timestamp: ts, content: '<command-name>/mcp</command-name><command-args></command-args>' }),
                JSON.stringify({ type: 'system', subtype: 'local_command', uuid: 'o-mcp', parentUuid: 'u-mcp', isMeta: false, timestamp: ts, content: '<local-command-stdout>MCP dialog dismissed</local-command-stdout>' }),
                '',
              ].join('\n'));
            }
          }
        },
      } as never);
    });
    const fences: Array<Record<string, unknown>> = [];
    const req = request(h, 'hello after 2-level mcp');
    await h.adapter.send(h.host, {
      ...req,
      commitDispatchFence: binding => {
        if (binding?.nativeInputBoundary) fences.push(JSON.parse(binding.nativeInputBoundary));
        return req.commitDispatchFence(binding);
      },
    });
    expect(h.control.keys.filter(k => k.includes('Escape'))).toHaveLength(2);
    expect(h.control.pastes).toContain('hello after 2-level mcp');
    expect(fences).toHaveLength(1);
    expect(Number(fences[0]!.offset)).toBeGreaterThan(0);

    // 2. Foreign user draft underneath the overlay is preserved and blocks send after Esc.
    const h2 = await makeHarness();
    await h2.open();
    await h2.deliverSessionStart('default');
    h2.control.screens = [usageOverlay, idlePadded.replace(/^❯ $/m, '❯ user unfinished draft')];
    const fence2 = vi.fn();
    await expect(h2.adapter.send(h2.host, { ...request(h2, 'do not clobber'), commitDispatchFence: fence2 }))
      .rejects.toMatchObject({ code: 'NATIVE_INPUT_NOT_TAKEN' });
    expect(h2.control.keys).toContainEqual(['Escape']);
    expect(h2.control.pastes).toEqual([]);
    expect(fence2).not.toHaveBeenCalled();

    // 3. When Escape causes zero physical change (stuck overlay), abort after 1 Esc and escalate cleanly to attention.
    const h3 = await makeHarness();
    await h3.open();
    await h3.deliverSessionStart('default');
    h3.terminals.screens.set(h3.getSession().terminalId!, usageOverlay);
    h3.control.screens = [usageOverlay];
    const fence3 = vi.fn();
    await expect(h3.adapter.send(h3.host, { ...request(h3, 'stuck overlay'), commitDispatchFence: fence3 }))
      .rejects.toMatchObject({ code: 'CLI_INTERACTION_REQUIRED' });
    expect(h3.control.keys.filter(k => k.includes('Escape'))).toHaveLength(1);
    expect(fence3).not.toHaveBeenCalled();
    expect(h3.control.pastes).toEqual([]);
    expect(h3.adapter.status(h3.host, h3.getSession())).toMatchObject({
      phase: 'attention',
      requiredAction: { reason: 'terminal', target: 'terminal' },
    });
  });

  it('refuses send and stop keys when only the locked frame shows tmux copy mode', async () => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    const terminalId = h.getSession().terminalId!;
    const capture = vi.fn(async () => surfaceFrameFromString(IDLE_SCREEN, {
      styleAvailable: true, cursorVisible: true, cursorX: 2, cursorY: 3,
      terminalId, epoch: 1, paneInMode: true,
    }));
    h.control.surfaceFrame = capture;
    const commitDispatchFence = vi.fn();
    await expect(h.adapter.send(h.host, { ...request(h, 'queued text'), commitDispatchFence })).rejects.toThrow();
    expect(capture).toHaveBeenCalled();
    expect(commitDispatchFence).not.toHaveBeenCalled();
    await h.deliver({ hook_event_name: 'UserPromptSubmit', session_id: h.getSession().nativeSessionId,
      prompt_id: 'manual-turn', prompt: 'continue', permission_mode: 'default' });
    const sendKeys = vi.spyOn(h.host.terminal, 'sendKeys');
    await expect(h.adapter.interrupt(h.host, h.getSession(), h.profile)).rejects.toMatchObject({ code: 'NATIVE_INTERRUPT_UNCONFIRMED' });
    expect(sendKeys).not.toHaveBeenCalled();
    expect(h.control.keys).toEqual([]);
    expect(h.control.pastes).toEqual([]);
  });

  // Stop never presses a key that could quit the CLI: with nothing running there is nothing to stop,
  // and background agents are stopped by the one Ctrl-C the CLI answers with `agents_killed`.
  it('stops background agents with one Ctrl-C confirmed by the CLI’s own record, and presses nothing when nothing runs', async () => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    await waitFor(() => (h.adapter.status(h.host, h.getSession()).phase === 'idle' ? true : undefined));
    const keys: string[][] = [];
    h.host.terminal.sendKeys = async (_terminalId: string, pressed: string[]) => { keys.push(pressed); };

    await h.adapter.interrupt(h.host, h.getSession(), h.profile);
    expect(keys).toEqual([]);

    await startBackgroundAgent(h);
    const stopping = h.adapter.interrupt(h.host, h.getSession(), h.profile);
    await waitFor(() => (keys.length > 0 ? true : undefined));
    await backgroundAgentFiles(h, { stoppedByUser: true });
    await appendRows(h, { type: 'system', subtype: 'agents_killed' });
    await stopping;
    expect(keys).toEqual([['C-c']]);
  });

  // A safety net for an end the records never report: the footer draws shells, monitors and agents, so a long-quiet footer says they are over.
  it('drops background work the idle screen has shown none of for a while, and keeps it while the footer draws it', async () => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    await waitFor(() => (h.adapter.status(h.host, h.getSession()).phase === 'idle' ? true : undefined));
    const terminalId = h.getSession().terminalId!;
    const rule = '─'.repeat(60);
    const withShell = [rule, '❯ ', rule, '  ⏵⏵ auto mode on · 1 shell'].join('\n');
    h.terminals.screens.set(terminalId, withShell);
    await startBackgroundAgent(h);
    const runtime = (h.adapter as unknown as { runtimes: Map<string, { convergeBackground(screen: string): Promise<void>; screenConvergenceSupported(): Promise<boolean> }> }).runtimes.get(h.getSession().id)!;
    runtime.screenConvergenceSupported = async () => true;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      for (let read = 0; read < 3; read += 1) { vi.setSystemTime(Date.now() + 10_000); await runtime.convergeBackground(withShell); }
      expect(runningAgents(h)).toBe(1);
      h.terminals.screens.set(terminalId, IDLE_SCREEN);
      await runtime.convergeBackground(IDLE_SCREEN);
      expect(runningAgents(h)).toBe(1);
      vi.setSystemTime(Date.now() + 6_000);
      await runtime.convergeBackground(IDLE_SCREEN);
      expect(runningAgents(h)).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it.each([false, true])('applies pending config after 429 with orphaned notifications (live shell: %s)', async liveShell => {
    const captured = await readFile(new URL('./fixtures/screens/2.1.332/composer-recovery-429.txt', import.meta.url), 'utf8');
    const recovery = captured.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '');
    const frame = liveShell ? recovery : recovery.replace(' · 1 shell · ↓ to manage', '');
    const h = await makeHarness({ screen: frame });
    await h.open();
    await h.deliverSessionStart('default');
    h.terminals.screens.set(h.getSession().terminalId!, frame);
    await appendRows(h, ...['b1', 'b2'].map(id => ({ type: 'queue-operation', operation: 'enqueue',
      content: `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n</task-notification>` })));
    const runtime = (h.adapter as unknown as { runtimes: Map<string, { refreshScreenState(): Promise<void>; convergeBackground(screen: string): Promise<void> }> }).runtimes.get(h.getSession().id)!;
    await h.read();
    await runtime.refreshScreenState();
    await runtime.convergeBackground(frame);

    // A shell alone leaves the main composer available.
    expect(h.adapter.dispatchHold(h.getSession())).toBeNull();
    const launches = h.launches.length;
    await commitPick(h, { model: 'opus' });
    expect(h.getSession().configPending).toBe(true);
    const status = () => h.adapter.status(h.host, h.getSession());
    if (liveShell) {
      expect(h.adapter.dispatchHold(h.getSession())).toBe('turn_running');
      expect(status().runtimeControl?.notice?.action?.id).toBe('apply-config');
      expect(h.launches).toHaveLength(launches);
      h.terminals.screens.set(h.getSession().terminalId!, recovery.replace(' · 1 shell · ↓ to manage', ''));
      await runtime.refreshScreenState();
    }
    expect(h.adapter.dispatchHold(h.getSession())).toBeNull();
    await h.open({ takeover: true });
    expect(h.getSession().configPending).toBe(false);
    expect(h.launches).toHaveLength(launches + 1);
    expect(flagValue(h.launches.at(-1)!.args, '--model')).toBe('opus');
    await h.deliverSessionStart('default');
    await h.adapter.send(h.host, request(h, '/help'));
    expect(h.control.pastes).toEqual(['/help']);
    expect(h.control.keys).toContainEqual(['Enter']);
  });

  // The "Background" list is walked over several keys; on a version whose screens were never captured nobody checked them.
  it('leaves background shells to the terminal on an untested Claude Code, pressing no key', async () => {
    const h = await makeHarness();
    const newer = join(root, `claude-new-${randomUUID()}`);
    await writeFile(newer, STUB_CLI.replace('2.1.252', '9.0.0'), { mode: 0o755 });
    h.profile.config.executable = newer;
    await h.open();
    await h.deliverSessionStart('default');
    await waitFor(() => (h.adapter.status(h.host, h.getSession()).phase === 'idle' ? true : undefined));
    const keys: string[][] = [];
    h.host.terminal.sendKeys = async (_terminalId: string, pressed: string[]) => { keys.push(pressed); };
    await appendRows(h, humanRow('p-sh', 'build in the background'),
      { type: 'assistant', message: { id: 'm-sh', role: 'assistant', content: [{ type: 'tool_use', id: 'tool-sh-1', name: 'Bash', input: { command: 'make', run_in_background: true } }] } },
      { type: 'user', toolUseResult: { backgroundTaskId: 'bsh1' }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-sh-1', content: 'Command running in background with ID: bsh1.' }] } },
      durationRow());
    for (let tries = 0; tries < 50 && !runningAgents(h); tries += 1) { await h.read(); await new Promise(resolve => setTimeout(resolve, 100)); }
    expect(runningAgents(h)).toBe(1);

    await expect(h.adapter.interrupt(h.host, h.getSession(), h.profile)).rejects.toThrow(/9\.0\.0 background shells and monitors have to be stopped in its terminal/);
    expect(keys).toEqual([]);
    expect(h.control.keys).toEqual([]);
  });

  // Clients read activities from the journal (sync v3): the stop has to show there as it goes, not only in the status.
  it('records a stop of background work in the journal as stopping until the CLI reports it stopped', async () => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    await waitFor(() => (h.adapter.status(h.host, h.getSession()).phase === 'idle' ? true : undefined));
    const journal = new Journal(new DatabaseSync(':memory:'));
    const id = h.getSession().id;
    const ingest = new TranscriptIngest({ journal, source: () => h.adapter.transcript(h.host, h.getSession(), h.profile) });
    h.host.journal = journal;
    h.host.transcript = {
      activities: sessionId => ingest.activities(sessionId),
      drain: sessionId => ingest.drain(sessionId),
      endTurn: (sessionId, turnId, status, at, error) => ingest.endTurn(sessionId, turnId, status, at, error),
      withSource: (sessionId, task) => ingest.control(sessionId, task),
      wake: sessionId => ingest.wake(sessionId),
    };
    const release = ingest.follow(id);
    cleaning.push(async () => { release(); ingest.close(); });
    const keys: string[][] = [];
    h.host.terminal.sendKeys = async (_terminalId: string, pressed: string[]) => { keys.push(pressed); };
    await appendRows(h, humanRow('p-bg', 'dig in the background'),
      { type: 'assistant', message: { id: 'm-bg', role: 'assistant', content: [{ type: 'tool_use', id: 'tool-bg-1', name: 'Agent', input: { description: 'Sleeps', prompt: 'sleep', run_in_background: true } }] } },
      { type: 'user', toolUseResult: { isAsync: true, status: 'async_launched', agentId: 'bg1' }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-bg-1', content: 'Async agent launched' }] } },
      durationRow());
    await startBackgroundAgent(h);
    const lane = () => rowsOf(journal, id).flatMap(row => activityOfEvent(row.payload) ?? []).filter(activity => activity.id === 'claude:bg1').map(activity => activity.status);
    await ingest.drain(id);
    expect(lane()).toEqual(['running']);

    const stopping = h.adapter.stopActivity!(h.host, h.getSession(), h.profile, 'claude:bg1');
    await waitFor(() => (keys.length > 0 ? true : undefined));
    expect(lane()).toEqual(['running', 'stopping']);
    await backgroundAgentFiles(h, { stoppedByUser: true });
    await appendRows(h, { type: 'system', subtype: 'agents_killed' });
    await stopping;
    await ingest.drain(id);
    expect(lane()).toEqual(['running', 'stopping', 'stopped']);
  });

  // Stopped before the model produced anything on 2.1.322 (no `esc to interrupt` hint, live spinner above the box):
  // stop must send Ctrl-C rather than treating the turn as already idle, and must not fabricate a cancellation while
  // the spinner remains on screen.
  it('sends the stop key and refuses to fake cancellation for a live turn before first output while Claude 2.1.322 is spinning', async () => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    await waitFor(() => (h.adapter.status(h.host, h.getSession()).phase === 'idle' ? true : undefined));
    const prompt = 'adjust the video script';
    const spinning = [
      `❯ ${prompt}`, '', '✽ Noodling… (2s · ↓ 0 tokens)', '  ⎿ \u00a0Tip: Use /btw', '',
      '─'.repeat(60), '❯ ', '─'.repeat(60), '    Fable 5.2 · /tmp/project', '  ⏵⏵ auto mode on',
    ].join('\n');
    const sending = h.adapter.send(h.host, request(h, prompt)).catch(() => undefined);
    await waitFor(() => (h.control.pastes.length > 0 ? true : undefined));
    await h.deliver({ hook_event_name: 'UserPromptSubmit', session_id: h.getSession().nativeSessionId, prompt, prompt_id: 'p-spin', permission_mode: 'default' });
    await appendRows(h, humanRow('p-spin', prompt), { type: 'api-request', timestamp: new Date().toISOString() });
    await sending;

    h.terminals.screens.set(h.getSession().terminalId!, spinning);
    const keys: string[][] = [];
    h.host.terminal.sendKeys = async (_id, pressed) => {
      keys.push(pressed);
      vi.spyOn(h.host.transcript!, 'pullMainTail').mockRejectedValueOnce(
        new AppError('NATIVE_HISTORY_CHANGED', 'Concurrent transcript append', 409));
    };
    let settled = false;
    const stopping = h.adapter.interrupt(h.host, h.getSession(), h.profile).then(() => { settled = true; });
    await waitFor(() => keys.length ? true : undefined);
    expect(keys).toEqual([['Escape']]);
    await new Promise(resolve => setTimeout(resolve, 1_100));
    expect(settled).toBe(false);
    expect(h.adapter.status(h.host, h.getSession()).phase).toBe('busy');
    await appendRows(h, { type: 'user', promptId: 'p-spin', message: { role: 'user', content: '[Request interrupted by user]' } });
    await stopping;
    expect(keys).toEqual([['Escape']]);
    expect(h.adapter.status(h.host, h.getSession()).phase).toBe('idle');
  });

  it('stops a turn the CLI opened for a task notification, whose Journal key is not its prompt id', async () => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    h.listen();
    await waitFor(() => (h.adapter.status(h.host, h.getSession()).phase === 'idle' ? true : undefined));
    const session = h.getSession();
    const notice = '<task-notification><task-id>t</task-id><status>completed</status><summary>done</summary></task-notification>';
    await h.deliver({ hook_event_name: 'UserPromptSubmit', session_id: session.nativeSessionId, prompt: notice, prompt_id: 'prompt-notice', permission_mode: 'default' });
    await appendRows(h, { type: 'user', uuid: 'notice-row', promptId: 'prompt-notice', origin: { kind: 'task-notification' }, message: { role: 'user', content: notice } },
      { type: 'api-request', timestamp: new Date().toISOString() });
    h.terminals.screens.set(session.terminalId!, [
      '⏺ Reading the build log', '', '✽ Noodling… (2s · ↓ 0 tokens)', '',
      '─'.repeat(60), '❯ ', '─'.repeat(60), '    Fable 5.2 · /tmp/project', '  ⏵⏵ auto mode on',
    ].join('\n'));
    const target = await waitFor(() => h.adapter.status(h.host, h.getSession()).activeTurn);
    expect(target.turnId).toBe('prompt-notice');
    const keys: string[][] = [];
    h.host.terminal.sendKeys = async (_id, pressed) => { keys.push(pressed); };
    const stopping = h.adapter.interrupt(h.host, h.getSession(), h.profile, { expectedStop: { requestId: 'stop-notice', ...target } });
    stopping.catch(() => undefined);
    await waitFor(() => keys.length ? true : undefined);
    expect(keys).toEqual([['Escape']]);
    await appendRows(h, { type: 'user', promptId: 'prompt-notice', message: { role: 'user', content: '[Request interrupted by user]' } });
    await stopping;
    expect(h.adapter.status(h.host, h.getSession()).phase).toBe('idle');
  });

  it('records a stop once and preserves the unanswered message restored by the CLI', async () => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    await waitFor(() => (h.adapter.status(h.host, h.getSession()).phase === 'idle' ? true : undefined));
    const messages = h.listen();
    const feed = new JournalFeed(h.host.journal!);
    cleaning.push(async () => feed.close());
    const outcomes: Array<{ turnId: string; status?: string }> = [];
    feed.subscribe(id => id === h.getSession().id, batch => {
      for (const item of batch.items) {
        if ('mark' in item && item.mark.edge === 'ended') outcomes.push(item.mark);
      }
    });
    const prompt = 'say something slowly';
    const composerOf = (text: string) => [IDLE_STATUS, '', '─'.repeat(60), `❯ ${text}`, '─'.repeat(60), '    Opus 5 · ctx 30%'].join('\n') + '\n'.repeat(40);
    const sending = h.adapter.send(h.host, request(h, prompt)).catch(() => undefined);
    await waitFor(() => (h.control.pastes.length > 0 ? true : undefined));
    await h.deliver({ hook_event_name: 'UserPromptSubmit', session_id: h.getSession().nativeSessionId, prompt, prompt_id: 'p-slow', permission_mode: 'default' });
    expect(h.adapter.status(h.host, h.getSession()).phase).toBe('busy');
    // The CLI wrote the user row (that is the receipt) and has not answered.
    await appendRows(h, humanRow('p-slow', prompt));
    await sending;

    h.terminals.screens.set(h.getSession().terminalId!, composerOf(prompt));
    h.control.screens = [composerOf(prompt), composerOf(prompt), IDLE_SCREEN];
    h.control.reads = 0;
    const typed = h.control.keys.length;
    const target = h.adapter.status(h.host, h.getSession()).activeTurn!;
    expect(target.turnId).toBe('p-slow');
    await h.adapter.interrupt(h.host, h.getSession(), h.profile, { expectedStop: { requestId: 'stop-slow', ...target } });

    expect(h.adapter.status(h.host, h.getSession()).phase).toBe('idle');
    expect(h.control.keys.slice(typed)).toEqual([]);
    await feed.delivered();
    expect(outcomes).toMatchObject([{ turnId: 'p-slow', status: 'cancelled' }]);
    expect(messages.flatMap(message => message.type === 'append' ? message.events : [])
      .filter(event => ['run_completed', 'run_cancelled'].includes(event.type))).toEqual([]);
  });

  it('fails closed when the real Journal transaction rejects a recordless Escape', async () => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    const session = h.getSession();
    await h.deliver({ hook_event_name: 'UserPromptSubmit', session_id: session.nativeSessionId, prompt_id: 'recordless', prompt: 'old task' });
    await appendRows(h, humanRow('recordless', 'old task'));
    await h.read();
    const journal = h.host.journal!;
    const append = journal.append.bind(journal);
    const fail = vi.spyOn(journal, 'append').mockImplementation((key, entries, options) => {
      if (entries.some(entry => entry.kind === 'meta.turn_ended')) throw new Error('injected Journal write failure');
      return append(key, entries, options);
    });
    const onConfirmed = vi.fn();
    const keys: string[][] = [];
    h.host.terminal.sendKeys = async (_id, pressed) => { keys.push(pressed); };
    try {
      await expect(h.adapter.interrupt(h.host, session, h.profile, {
        expectedStop: { requestId: 'journal-fault', nativeSessionId: session.nativeSessionId!, turnId: 'recordless' },
        onConfirmed,
      })).rejects.toMatchObject({ code: 'NATIVE_STOP_UNCONFIRMED' });
      expect(keys).toEqual([['Escape']]);
      expect(onConfirmed).toHaveBeenCalledExactlyOnceWith({ kind: 'interrupted', turnId: 'recordless' });
      expect(rowsOf(journal, session.id).filter(row => row.kind === 'meta.turn_ended')).toEqual([]);
      expect(h.adapter.status(h.host, session).phase).toBe('busy');
      expect(h.control.pastes).toEqual([]);
    } finally { fail.mockRestore(); }
  });

  it('returns the completed Journal outcome when Claude finishes while Escape is in flight', async () => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    const session = h.getSession();
    await h.deliver({ hook_event_name: 'UserPromptSubmit', session_id: session.nativeSessionId, prompt_id: 'finishing', prompt: 'old task' });
    await appendRows(h, humanRow('finishing', 'old task'));
    const keys: string[][] = [];
    h.host.terminal.sendKeys = async (_id, pressed) => {
      keys.push(pressed);
      await appendRows(h, durationRow());
    };
    await expect(h.adapter.interrupt(h.host, session, h.profile, {
      expectedStop: { requestId: 'natural-end', nativeSessionId: session.nativeSessionId!, turnId: 'finishing' },
    })).resolves.toEqual({ kind: 'already_ended', turnId: 'finishing', status: 'completed' });
    expect(keys).toEqual([['Escape']]);
    expect(rowsOf(h.host.journal!, session.id).filter(row => row.kind === 'meta.turn_ended').map(row => row.payload))
      .toEqual([{ turnId: 'finishing', status: 'completed' }]);
  });

  // The CLI moved on to another prompt without its Stop reaching us: nothing was heard to end the first turn (T8).
  it('does not settle the Run of a turn a later prompt displaced', async () => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    await waitFor(() => (h.adapter.status(h.host, h.getSession()).phase === 'idle' ? true : undefined));
    const messages = h.listen();
    const prompt = 'first request';
    const sending = h.adapter.send(h.host, request(h, prompt)).catch(() => undefined);
    await waitFor(() => (h.control.pastes.length > 0 ? true : undefined));
    await h.deliver({ hook_event_name: 'UserPromptSubmit', session_id: h.getSession().nativeSessionId, prompt, prompt_id: 'p-first', permission_mode: 'default' });
    await appendRows(h, humanRow('p-first', prompt));
    await sending;
    await h.deliver({ hook_event_name: 'UserPromptSubmit', session_id: h.getSession().nativeSessionId, prompt: 'typed in the terminal', prompt_id: 'p-next', permission_mode: 'default' });
    const ended = messages.flatMap(message => message.type === 'append' ? message.events : []).filter(event => ['run_completed', 'run_failed', 'run_cancelled'].includes(event.type));
    expect(ended).toEqual([]);
  });

  it('lets a stop acquire the session after submission while the receipt is still absent', async () => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    const sending = h.adapter.send(h.host, request(h, 'slow delivery'));
    await waitFor(() => h.control.keys.some(keys => keys.includes('Enter')) ? true : undefined);
    await expect(sending).resolves.toBeUndefined();
    await appendRows(h, humanRow('late-stopped-prompt', 'slow delivery'));
    await h.adapter.interrupt(h.host, h.getSession(), h.profile);
    expect(h.adapter.status(h.host, h.getSession()).phase).toBe('idle');
    expect(h.control.keys.filter(keys => keys.includes('Enter'))).toEqual([['Enter']]);
    expect(h.control.pastes).toEqual(['slow delivery']);
    expect(rowsOf(h.host.journal!, h.getSession().id).filter(row => row.kind === 'meta.turn_ended')).toHaveLength(1);
  });

  it('persists a recordless cold stop before returning and restores it across restarts, while respecting a native busy frame', async () => {
    const h = await makeHarness();
    await appendRows(h, humanRow('cold-stop', 'an unanswered prompt'));
    await h.attachColdRuntime('busy');
    const journal = new Journal(new DatabaseSync(':memory:'));
    const id = h.getSession().id;
    const ingest = new TranscriptIngest({ journal, source: () => h.adapter.transcript(h.host, h.getSession(), h.profile) });
    h.host.journal = journal;
    h.host.transcript = {
      activities: sessionId => ingest.activities(sessionId),
      drain: sessionId => ingest.drain(sessionId),
      endTurn: (sessionId, turnId, status, at, error) => ingest.endTurn(sessionId, turnId, status, at, error),
      withSource: (sessionId, task) => ingest.control(sessionId, task),
      wake: sessionId => ingest.wake(sessionId),
    };
    cleaning.push(async () => { ingest.close(); });
    // No journal pull happened before Stop: the control path must import and persist the end itself.
    const keys: string[][] = [];
    h.host.terminal.sendKeys = async (_id, pressed) => { keys.push(pressed); };
    await h.adapter.interrupt(h.host, h.getSession(), h.profile);
    expect(keys).toEqual([]);
    const ended = () => rowsOf(journal, id).filter(row => row.kind === 'meta.turn_ended');
    expect(ended()).toHaveLength(1);
    expect(ended()[0]!.payload).toMatchObject({ status: 'cancelled' });
    await h.adapter.close();
    const rowCount = rowsOf(journal, id).length;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const restored = new ClaudeBackendAdapter();
      cleaning.push(async () => { await restored.close(); });
      const phases: NativeStatus['phase'][] = [];
      restored.subscribe(h.host, h.getSession(), h.profile, message => { if (message.type === 'status') phases.push(message.status.phase); });
      await waitFor(() => restored.status(h.host, h.getSession()).phase === 'idle' ? true : undefined);
      expect(phases).not.toContain('busy');
      await restored.close();
    }
    expect(rowsOf(journal, id)).toHaveLength(rowCount);
    expect(h.launches).toEqual([]);
    expect(h.control.pastes).toEqual([]);
    const sentKeys = keys.length;
    h.host.journal = journal;
    const unfollow = ingest.follow(id);
    cleaning.push(async () => unfollow());
    const busy = new ClaudeBackendAdapter();
    cleaning.push(async () => { await busy.close(); });
    h.terminals.screens.set(h.savedTerminalId, `${IDLE_SCREEN.trimEnd()}\n  esc to interrupt`);
    busy.subscribe(h.host, h.getSession(), h.profile, () => undefined);
    await waitFor(() => busy.status(h.host, h.getSession()).phase === 'busy' ? true : undefined);
    expect(keys).toHaveLength(sentKeys);
    await appendRows(h, { type: 'assistant', uuid: 'continued-after-stop', message: { role: 'assistant',
      content: [{ type: 'tool_use', id: 'continued-call', name: 'Bash', input: {} }] } });
    await h.host.transcript.drain(id);
    await busy.close();
    const continued = new ClaudeBackendAdapter();
    cleaning.push(async () => { await continued.close(); });
    continued.subscribe(h.host, h.getSession(), h.profile, () => undefined);
    await waitFor(() => continued.status(h.host, h.getSession()).activeTurnId === 'claude-turn:continued-after-stop' ? true : undefined);
    expect(continued.status(h.host, h.getSession()).phase).toBe('busy');
    expect(keys).toHaveLength(sentKeys);
  });

  it.each(['transcript', 'hook'])('waits for native interruption evidence after %s execution evidence, even when the busy hint disappears', async evidence => {
    const h = await makeHarness();
    if (evidence === 'hook') { await h.open(); await h.deliverSessionStart('default'); }
    await appendRows(h, humanRow('running-tool'), ...(evidence === 'transcript' ? [{ type: 'assistant', message: { role: 'assistant',
      content: [{ type: 'tool_use', id: 'native-call', name: 'Bash', input: { command: 'read-only fixture' } }] } }] : []));
    if (evidence === 'transcript') await h.attachColdRuntime('busy');
    else {
      await h.read();
      await h.deliver({ hook_event_name: 'PreToolUse', session_id: h.getSession().nativeSessionId, prompt_id: 'running-tool',
        tool_use_id: 'native-call', tool_name: 'Bash', tool_input: { command: 'read-only fixture' } });
    }
    const keys: string[][] = [];
    h.host.terminal.sendKeys = async (_id, pressed) => { keys.push(pressed); };
    let settled = false;
    const stopping = h.adapter.interrupt(h.host, h.getSession(), h.profile).then(() => { settled = true; });
    await waitFor(() => keys.length ? true : undefined);
    await new Promise(resolve => setTimeout(resolve, 1_100));
    expect(keys).toEqual([['Escape']]);
    expect(settled).toBe(false);
    expect(h.adapter.status(h.host, h.getSession()).phase).toBe('busy');
    await appendRows(h, { type: 'user', promptId: 'running-tool', message: { role: 'user', content: '[Request interrupted by user for tool use]' } });
    await stopping;
    expect(h.adapter.status(h.host, h.getSession()).phase).toBe('idle');
  });

  // A message the CLI keeps in its own queue is delivered, not lost, and a removal is the evidence it was taken back.
  it('follows a message through the CLI’s own queue: queued, then submitted or taken back', async () => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    await waitFor(() => (h.adapter.status(h.host, h.getSession()).phase === 'idle' ? true : undefined));
    const messages = h.listen();
    const send = (commandId: string, text: string) => h.adapter.send(h.host, { ...request(h, text), commandId, runId: `run-${commandId}` });
    const tagged = (commandId: string) => [...rows(h), ...messages.flatMap(message => message.type === 'append' ? message.events : [])]
      .filter(event => event.data.commandId === commandId);

    // The CLI writes `enqueue` for text it cannot run yet; that alone is the receipt.
    const first = send('queued-1', 'wait your turn');
    await waitFor(() => (h.control.pastes.length > 0 ? true : undefined));
    await appendRows(h, { type: 'queue-operation', operation: 'enqueue', content: 'wait your turn' });
    await first;
    expect(tagged('queued-1').some(event => event.type === 'user_message_chunk')).toBe(false);
    await appendRows(h, { type: 'queue-operation', operation: 'dequeue' }, humanRow('p-queued', 'wait your turn'));
    await waitFor(() => (tagged('queued-1').some(event => event.type === 'user_message_chunk') ? true : undefined));
    // The transcript records the turn's end; the journal carries it to the run.
    await appendRows(h, durationRow());
    await waitFor(() => (h.adapter.status(h.host, h.getSession()).phase === 'idle' ? true : undefined));

    // A removal names why: taken back, not run.
    const second = send('queued-2', 'never mind');
    await waitFor(() => (h.control.pastes.length > 1 ? true : undefined));
    await appendRows(h, { type: 'queue-operation', operation: 'enqueue', content: 'never mind' });
    await second;
    await appendRows(h, { type: 'queue-operation', operation: 'remove', content: 'never mind', reason: 'popAll' });
    await waitFor(() => (tagged('queued-2').some(event => event.type === 'run_cancelled') ? true : undefined));
    expect(tagged('queued-2').some(event => event.type === 'user_message_chunk')).toBe(false);
  });

  it('persists a fenced queue receipt across restart and consumes only that input while execution continues', async () => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    const run = { id: 'queued-run', sessionId: h.getSession().id, commandId: 'queued-command' } as Run;
    h.host.listRuns = () => [run];
    const sending = h.adapter.send(h.host, { ...request(h, 'it is a devbox'), commandId: run.commandId, runId: run.id,
      commitDispatchFence: binding => {
        run.state = 'queued';
        run.native = { ...binding, input: { text: 'it is a devbox', attachmentIds: [], context: [] }, config: { mode: 'agent' },
          fingerprint: 'input', delivery: 'dispatching', attempt: 1, configRevision: 4, timings: { dispatchAt: Date.now() } };
        return run;
      },
    });
    await waitFor(() => h.control.pastes.length ? true : undefined);
    expect(JSON.parse(run.native!.nativeInputBoundary!)).toMatchObject({ type: 'claude-transcript', offset: 0, inode: expect.any(Number) });
    const journal = new Journal(new DatabaseSync(':memory:'));
    const id = h.getSession().id;
    let ingest = new TranscriptIngest({ journal, source: () => h.adapter.transcript(h.host, h.getSession(), h.profile) });
    cleaning.push(async () => ingest.close());
    await appendRows(h, { type: 'queue-operation', operation: 'enqueue', content: 'it is a devbox' },
      { type: 'queue-operation', operation: 'enqueue', content: 'it is a devbox' });
    await ingest.drain(id);
    await sending;
    const events = () => rowsOf(journal, id).map(row => row.payload as NativeWorkbenchEvent);
    const receipt = events().find(event => event.type === 'native_input_receipt');
    expect(receipt).toMatchObject({ runId: run.id, data: { commandId: run.commandId } });
    expect(receipt).not.toHaveProperty('nativeTurnId');
    expect(rowsOf(journal, id).some(row => row.kind === 'meta.turn_started')).toBe(false);
    ingest.close();

    const restored = new ClaudeBackendAdapter();
    cleaning.push(async () => { await restored.close(); ingest.close(); });
    ingest = new TranscriptIngest({ journal, source: () => restored.transcript(h.host, h.getSession(), h.profile) });
    await appendRows(h, humanRow('original', 'the execution continues'),
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'still-working', name: 'Bash', input: { command: 'read-only fixture' } }] } },
      { type: 'queue-operation', operation: 'remove', content: 'it is a devbox', reason: 'absorbed_mid_turn' },
      { type: 'queue-operation', operation: 'remove', content: 'it is a devbox', reason: 'absorbed_mid_turn' },
      { type: 'queue-operation', operation: 'enqueue', content: 'it is a devbox' },
      { type: 'queue-operation', operation: 'remove', content: 'it is a devbox', reason: 'absorbed_mid_turn' });
    await ingest.drain(id);
    await h.read();
    expect(journal.entity(id, receipt!.nativeId)?.payload).toMatchObject({
      type: 'native_input_receipt', runId: run.id, nativeTurnId: 'original', data: { commandId: run.commandId },
    });
    expect(events().filter(event => event.type === 'native_input_receipt')).toHaveLength(2);
    expect(events().filter(event => event.type === 'run_completed')).toEqual([]);
    expect(rowsOf(journal, id).some(row => row.kind === 'meta.turn_ended')).toBe(false);
    expect(h.adapter.status(h.host, h.getSession()).phase).toBe('busy');

    await appendRows(h, durationRow());
    await ingest.drain(id);
    expect(rowsOf(journal, id).filter(row => row.kind === 'meta.turn_ended')).toMatchObject([
      { turnId: 'original', payload: { status: 'completed' } },
    ]);
    expect(events().filter(event => event.type === 'run_completed')).toEqual([]);
    expect(h.control.pastes).toEqual(['it is a devbox']);
    expect(h.control.keys.filter(keys => keys.includes('Enter'))).toEqual([['Enter']]);
  });

  it.each(['before', 'after', 'same-offset'])('uses every native write to fence queue ownership: %s', async occurrence => {
    const h = await makeHarness();
    const session = h.getSession();
    const started = Date.now() - 10_000;
    await appendRows(h, occurrence === 'before'
      ? { type: 'queue-operation', operation: 'enqueue', content: 'old input', timestamp: new Date(started + 1_000).toISOString() }
      : { type: 'api-request', timestamp: new Date(started + 1_000).toISOString() });
    const file = await stat(h.transcriptPath);
    const native = (offset: number, text: string, at: number): Run['native'] => ({ backendId: 'claude', nativeSessionId: session.nativeSessionId,
      nativeInputBoundary: JSON.stringify({ type: 'claude-transcript', nativeSessionId: session.nativeSessionId, inode: file.ino, offset }),
      input: { text, attachmentIds: [], context: [] }, config: { mode: 'agent' }, fingerprint: text, attempt: 1, configRevision: 4,
      renderedText: text, timings: { dispatchAt: at }, delivery: 'cancelled', stage: 'acknowledged' });
    const runs: Run[] = [
      { id: 'old-run', commandId: 'old-command', sessionId: session.id, prompt: 'old input', state: 'interrupted', createdAt: '', updatedAt: '', native: native(0, 'old input', started) },
      { id: 'new-run', commandId: 'new-command', sessionId: session.id, prompt: 'new input', state: 'interrupted', createdAt: '', updatedAt: '', native: native(occurrence === 'same-offset' ? 0 : file.size, 'new input', started + 2_000) },
    ];
    h.host.listRuns = () => runs;
    if (occurrence !== 'before') await appendRows(h, { type: 'queue-operation', operation: 'enqueue', content: 'old input', timestamp: new Date(started + 3_000).toISOString() });
    const journal = new Journal(new DatabaseSync(':memory:'));
    const ingest = new TranscriptIngest({ journal, source: () => h.adapter.transcript(h.host, session, h.profile) });
    cleaning.push(async () => { ingest.close(); });
    await ingest.drain(session.id);
    const receipts = rowsOf(journal, session.id).map(row => row.payload as NativeWorkbenchEvent).filter(event => event.type === 'native_input_receipt');
    expect(receipts).toHaveLength(occurrence === 'before' ? 1 : 0);
    if (occurrence === 'before') expect(receipts[0]).toMatchObject({ runId: 'old-run', data: { commandId: 'old-command' } });
  });

  it.each(['remove', 'dequeue'])('leaves production queue ownership to the durable queue order rather than a same-text runtime claim: %s', async operation => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    await appendRows(h, { type: 'queue-operation', operation: 'enqueue', content: 'same input' });
    await h.read();
    const run = { id: 'tracked-run', commandId: 'tracked-command', sessionId: h.getSession().id } as Run;
    h.host.listRuns = () => [run];
    const journal = new Journal(new DatabaseSync(':memory:'));
    const id = h.getSession().id;
    const ingest = new TranscriptIngest({ journal, source: () => h.adapter.transcript(h.host, h.getSession(), h.profile) });
    cleaning.push(async () => { ingest.close(); });
    h.host.journal = journal;
    h.host.transcript = {
      activities: sessionId => ingest.activities(sessionId),
      drain: sessionId => ingest.drain(sessionId),
      endTurn: (sessionId, turnId, status, at, error) => ingest.endTurn(sessionId, turnId, status, at, error),
      withSource: (sessionId, task) => ingest.control(sessionId, task),
      wake: sessionId => ingest.wake(sessionId),
    };
    const messages = h.listen();
    const sending = h.adapter.send(h.host, { ...request(h, 'same input'), runId: run.id, commandId: run.commandId,
      commitDispatchFence: binding => {
        run.state = 'queued';
        run.native = { ...binding, input: { text: 'same input', attachmentIds: [], context: [] }, config: { mode: 'agent' },
          fingerprint: 'input', delivery: 'dispatching', attempt: 1, configRevision: 4, timings: { dispatchAt: Date.now() } };
        return run;
      } });
    await waitFor(() => h.control.pastes.length ? true : undefined);
    await appendRows(h, { type: 'queue-operation', operation: 'enqueue', content: 'same input' });
    await sending;
    await ingest.drain(id);
    await appendRows(h, { type: 'queue-operation', operation, content: 'same input', reason: 'absorbed_mid_turn' },
      ...(operation === 'dequeue' ? [{ ...humanRow('external-prompt', 'same input'), uuid: 'external-user' }] : []));
    await h.read();
    await ingest.drain(id);
    const ends = () => rowsOf(journal, id).map(row => row.payload as NativeWorkbenchEvent).filter(event => event.type === 'run_completed');
    expect(ends()).toEqual([]);
    expect(messages.flatMap(message => message.type === 'append' ? message.events : []).filter(event => event.type === 'run_completed')).toEqual([]);
    if (operation === 'dequeue') {
      expect((journal.entity(id, `claude:${h.getSession().nativeSessionId}:external-user:0`)!.payload as NativeWorkbenchEvent).data).not.toHaveProperty('commandId');
      expect(h.adapter.status(h.host, h.getSession())).toMatchObject({ activeTurnId: 'external-prompt', activeTurn: { turnId: 'external-prompt' } });
      expect(h.adapter.status(h.host, h.getSession()).activeTurn).not.toHaveProperty('ownerRunId');
    }
    await appendRows(h,
      ...(operation === 'remove' ? [humanRow('absorbing-turn')] : []),
      { type: 'queue-operation', operation, content: 'same input', reason: 'absorbed_mid_turn' },
      ...(operation === 'dequeue' ? [{ ...humanRow('tracked-prompt', 'same input'), uuid: 'tracked-user' }] : []));
    await h.read();
    await ingest.drain(id);
    if (operation === 'remove') {
      expect(ends()).toEqual([]);
      expect(rowsOf(journal, id).map(row => row.payload as NativeWorkbenchEvent)
        .filter(event => event.type === 'native_input_receipt').at(-1)).toMatchObject({
        runId: run.id, nativeTurnId: 'absorbing-turn', data: { commandId: run.commandId },
      });
    } else {
      expect((journal.entity(id, `claude:${h.getSession().nativeSessionId}:tracked-user:0`)!.payload as NativeWorkbenchEvent).data).toMatchObject({ commandId: run.commandId });
      expect(h.adapter.status(h.host, h.getSession())).toMatchObject({ activeTurnId: 'tracked-prompt', activeTurn: { turnId: 'tracked-prompt' } });
      expect(h.adapter.status(h.host, h.getSession()).activeTurn).not.toHaveProperty('ownerRunId');
    }
  });
});
