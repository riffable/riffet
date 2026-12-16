import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createClaudeKit, createClaudeRoot, removeClaudeRoot, readFile, writeFile, basename, dirname, join, DatabaseSync, interaction, rowsOf, Journal, TranscriptIngest, IDLE_SCREEN, BARE_SCREEN, waitFor, appendRows, humanRow, durationRow, stopSummaryRow, rows } from '../../../../../tests/helpers/claude-backend-harness.js';
import type { NativeStatus, Run, FakeHarness } from '../../../../../tests/helpers/claude-backend-harness.js';

let root = '';
const cleaning: Array<() => Promise<void>> = [];
const { makeHarness, collectCompatSignals, watchNativeId } = createClaudeKit({ getRoot: () => root, cleaning });

beforeAll(async () => { root = await createClaudeRoot(); });
afterEach(async () => { for (const clean of cleaning.splice(0)) await clean(); });
afterAll(async () => { await removeClaudeRoot(root); });

// A Stop hook says the main loop finished. It does not say the session did: Claude Code continues on
// its own — after a compact, or when a background agent reports back — and starts a turn that no
// hook announces. Reading the screen's status slot is what tells those apart; before that, the
// session was called finished while the pane was plainly still working (measured: a run completed
// five seconds after the continuation began, and the CLI kept going for twenty minutes).
describe('Claude status while a turn runs', () => {
  const statusOf = (h: FakeHarness) => h.adapter.status(h.host, h.getSession()).phase;

  /**
   * Claude Code announces a session start for a turn that is already running: it compacts its own
   * context when it runs out and carries straight on (`source: 'compact'`), and restarting the CLI
   * on resume does the same. Neither carries a `UserPromptSubmit`, so reading the start as "idle"
   * left a working session looking finished until the screen poll — or the next tool call — put it
   * back. A cold start is still idle.
   */
  it('does not idle a running turn when Claude restarts its own session', async () => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('startup');
    const session = h.getSession();
    await h.deliver({ hook_event_name: 'UserPromptSubmit', session_id: session.nativeSessionId, prompt: 'work', prompt_id: 'p-run', permission_mode: 'default' });
    await waitFor(() => (statusOf(h) === 'busy' ? true : undefined));

    for (const source of ['compact', 'resume', 'clear', 'fork']) {
      await h.deliver({
        hook_event_name: 'SessionStart', session_id: session.nativeSessionId,
        transcript_path: h.transcriptPath, permission_mode: 'default', source,
      });
      expect(statusOf(h)).toBe('busy');
    }

    // The CLI does say when it is done: the turn's own end reaches idle at once.
    await h.deliver({ hook_event_name: 'Stop', session_id: session.nativeSessionId, prompt_id: 'p-run' });
    expect(statusOf(h)).toBe('idle');
  });

  // EnterWorktree / ExitWorktree make the CLI announce a transcript path in the other directory's
  // project folder, while it keeps writing the file the conversation started in. Following that
  // path left the conversation frozen at the switch.
  it('keeps reading the existing transcript when a session start names a path with no file', async () => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    h.listen();
    const elsewhere = join(dirname(dirname(h.transcriptPath)), '-riffet-test--claude-worktrees-x', basename(h.transcriptPath));
    await h.deliver({
      hook_event_name: 'SessionStart', session_id: h.getSession().nativeSessionId,
      transcript_path: elsewhere, permission_mode: 'default', source: 'resume',
    });
    await appendRows(h, { type: 'assistant', uuid: 'after-worktree-exit', message: { role: 'assistant', content: [{ type: 'text', text: 'still here' }] } });
    const runtime = (h.adapter as unknown as { runtimes: Map<string, { refreshTranscript(): Promise<void> }> }).runtimes.get(h.getSession().id)!;
    await runtime.refreshTranscript();
    expect(JSON.stringify(rows(h)).includes('still here')).toBe(true);
  });

  // `--resume` launches announce themselves with `source: 'resume'`. While the runtime is still
  // `starting` there is no turn to protect, so any start must open the session; leaving it wedged
  // made every send fail with CLI_BUSY for good.
  it('leaves `starting` on any SessionStart source, and on an idle composer when the hook never comes', async () => {
    const h = await makeHarness();
    await h.open();
    expect(statusOf(h)).toBe('starting');
    await h.deliver({
      hook_event_name: 'SessionStart', session_id: h.getSession().nativeSessionId,
      transcript_path: h.transcriptPath, permission_mode: 'default', source: 'resume',
    });
    expect(statusOf(h)).toBe('idle');

    const silent = await makeHarness();
    await silent.open();
    expect(statusOf(silent)).toBe('starting');
    await waitFor(() => (statusOf(silent) === 'idle' ? true : undefined));
  });

  // A resume announces itself before the input box is redrawn, so the hook only opens the gate: the
  // composer has to be seen after it. If it never is, the gate gives up rather than hold the session.
  it('waits for the input box after SessionStart(resume), and accepts the hook alone after the gate timeout', async () => {
    const resume = (h: FakeHarness) => h.deliver({
      hook_event_name: 'SessionStart', session_id: h.getSession().nativeSessionId,
      transcript_path: h.transcriptPath, permission_mode: 'default', source: 'resume',
    });
    const h = await makeHarness();
    await h.open();
    const terminalId = h.getSession().terminalId!;
    h.terminals.screens.set(terminalId, 'Resuming conversation…');
    await resume(h);
    expect(statusOf(h)).toBe('starting');
    h.terminals.screens.set(terminalId, IDLE_SCREEN);
    await waitFor(() => (statusOf(h) === 'idle' ? true : undefined));

    const silent = await makeHarness();
    await silent.open();
    silent.terminals.screens.set(silent.getSession().terminalId!, 'Resuming conversation…');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await resume(silent);
      expect(statusOf(silent)).toBe('starting');
      await vi.advanceTimersByTimeAsync(9_000);
      expect(statusOf(silent)).toBe('starting');
      await vi.advanceTimersByTimeAsync(1_500);
      expect(statusOf(silent)).toBe('idle');
    } finally { vi.useRealTimers(); }
  });

  it('reports a structured launch failure when neither a hook nor an input box shows up, and clears it on recovery', async () => {
    const h = await makeHarness();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await h.open();
      h.terminals.screens.set(h.getSession().terminalId!, 'Loading…');
      await vi.advanceTimersByTimeAsync(44_000);
      expect(h.adapter.status(h.host, h.getSession())).toMatchObject({ phase: 'starting' });
      expect(h.adapter.status(h.host, h.getSession()).connection).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1_500);
      expect(h.adapter.status(h.host, h.getSession())).toMatchObject({ phase: 'starting', connection: { state: 'failed' } });
    } finally { vi.useRealTimers(); }
    h.terminals.screens.set(h.getSession().terminalId!, IDLE_SCREEN);
    await waitFor(() => (statusOf(h) === 'idle' ? true : undefined));
    expect(h.adapter.status(h.host, h.getSession()).connection).toBeUndefined();
  });

  it('holds the send across Claude startup screens until the composer returns', async () => {
    const h = await makeHarness();
    await h.open();
    const terminalId = h.getSession().terminalId!;
    const theme = await readFile(new URL('./fixtures/screens/2.1.332/initial-theme.txt', import.meta.url), 'utf8');
    const login = await readFile(new URL('./fixtures/screens/2.1.332/initial-login.txt', import.meta.url), 'utf8');
    h.terminals.screens.set(terminalId, theme);
    const status = () => h.adapter.status(h.host, h.getSession());
    await waitFor(() => status().requiredAction?.reason === 'setup' ? true : undefined);
    const commitDispatchFence = vi.fn();
    await expect(h.adapter.send(h.host, {
      session: h.getSession(), project: h.host.getProject(h.getSession().projectId), profile: h.profile,
      commandId: 'command-first', runId: 'run-first',
      input: { text: 'First message', attachmentIds: [], context: [] },
      config: { mode: 'agent' },
      commitDispatchFence,
    })).rejects.toMatchObject({ code: 'CLI_INTERACTION_REQUIRED' });
    expect(commitDispatchFence).not.toHaveBeenCalled();
    expect(h.control.pastes).toEqual([]);
    h.terminals.screens.set(terminalId, login);
    await waitFor(() => status().requiredAction?.reason === 'login' ? true : undefined);
    expect(status().phase).toBe('attention');
    h.terminals.screens.set(terminalId, IDLE_SCREEN);
    await waitFor(() => status().phase === 'idle' ? true : undefined);
    expect(status().requiredAction).toBeUndefined();
  });

  it('claims the pending send from a hook prompt wrapped in pasted_content', async () => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    const session = h.getSession();
    const text = 'first line\nsecond line';
    await h.adapter.send(h.host, {
      session, project: h.host.getProject(session.projectId), profile: h.profile,
      commandId: 'command-paste', runId: 'run-paste',
      input: { text, attachmentIds: [], context: [] },
      config: { mode: 'agent' },
      commitDispatchFence: () => ({} as Run),
    });
    expect(h.control.keys).toContainEqual(['Enter']);
    const runtime = (h.adapter as unknown as { runtimes: Map<string, { deliveredPromptId(commandId: string): string | undefined }> }).runtimes.get(session.id)!;
    await h.deliver({
      hook_event_name: 'UserPromptSubmit', session_id: session.nativeSessionId,
      prompt: `\n<pasted_content id="1">${text}</pasted_content id="1">`, prompt_id: 'prompt-paste', permission_mode: 'default',
    });
    expect(runtime.deliveredPromptId('command-paste')).toBe('prompt-paste');
    expect(h.adapter.status(h.host, h.getSession()).activeTurn).toMatchObject({ turnId: 'prompt-paste' });
  });

  it('claims a fenced send wrapped with IDE metadata and escaped pasted_content tags, but rejects near-match or shortened manual prompts', async () => {
    const signals = await collectCompatSignals();
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    const session = h.getSession();
    const text = 'Compare configuration A for production release\n首轮 mock 把 `</pasted_content …>` 识别为末行\n以及 <pasted_content>literal</pasted_content> ok';
    await h.adapter.send(h.host, {
      session, project: h.host.getProject(session.projectId), profile: h.profile,
      commandId: 'command-escaped-paste', runId: 'run-escaped-paste',
      input: { text, attachmentIds: [], context: [] },
      config: { mode: 'agent' },
      commitDispatchFence: () => ({} as Run),
    });
    expect(h.control.keys).toContainEqual(['Enter']);
    expect(signals()).toEqual([]);
    const runtime = (h.adapter as unknown as { runtimes: Map<string, { deliveredPromptId(commandId: string): string | undefined }> }).runtimes.get(session.id)!;

    // A near-match manual prompt differing by a single character (A -> B) must NOT be misbound.
    await h.deliver({
      hook_event_name: 'UserPromptSubmit', session_id: session.nativeSessionId,
      prompt: text.replace('configuration A', 'configuration B'), prompt_id: 'prompt-near-miss', permission_mode: 'default',
    });
    expect(runtime.deliveredPromptId('command-escaped-paste')).toBeUndefined();

    // A short manual prompt that happens to be a substring of the sent text must NOT be misbound.
    await h.deliver({
      hook_event_name: 'UserPromptSubmit', session_id: session.nativeSessionId,
      prompt: 'ok', prompt_id: 'prompt-short-substring', permission_mode: 'default',
    });
    expect(runtime.deliveredPromptId('command-escaped-paste')).toBeUndefined();

    // A longer manual message containing the entire original text is still a different submission.
    for (const [promptId, prompt] of [['expanded', `please review ${text} tomorrow`], ['blank', ''], ['missing', undefined]]) {
      await h.deliver({ hook_event_name: 'UserPromptSubmit', session_id: session.nativeSessionId, prompt, prompt_id: promptId });
      expect(runtime.deliveredPromptId('command-escaped-paste')).toBeUndefined();
    }

    // Claude wraps the paste in <pasted_content id="8366"> with inner tag escapes, even alongside an IDE wrapper.
    const escaped = text.replace(/<(\/?pasted_content\b)/gi, '<\\$1');
    await h.deliver({
      hook_event_name: 'UserPromptSubmit', session_id: session.nativeSessionId,
      prompt: `<ide_opened_file>a.ts</ide_opened_file>\n<pasted_content id="8366">\n${escaped}\n</pasted_content id="8366">\n`,
      prompt_id: 'prompt-escaped-paste', permission_mode: 'default',
    });
    expect(runtime.deliveredPromptId('command-escaped-paste')).toBe('prompt-escaped-paste');
    expect(h.adapter.status(h.host, h.getSession()).activeTurn).toMatchObject({ turnId: 'prompt-escaped-paste' });
    expect(signals()).toEqual([expect.objectContaining({ kind: 'receipt-orphan', cliVersion: '2.1.252', count: 1 })]);
  });

  it('does not call a turn finished when the Stop of an earlier prompt arrives while the next one is already running', async () => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    const session = h.getSession();
    h.listen();

    // A send in flight owns the web turn the Stop hook would otherwise close.
    const prompt = 'riffet 肯定需要可以批准 plan';
    const pending = h.adapter.send(h.host, {
      session, project: h.host.getProject(session.projectId), profile: h.profile,
      commandId: 'command-stop', runId: 'run-stop',
      input: { text: prompt, attachmentIds: [], context: [] },
      config: { mode: 'agent' },
      commitDispatchFence: () => ({} as Run),
    }).catch(() => undefined);
    await waitFor(() => (h.control.pastes.length > 0 ? true : undefined));
    await h.deliver({
      hook_event_name: 'UserPromptSubmit', session_id: session.nativeSessionId,
      prompt, prompt_id: 'prompt-1', permission_mode: 'default',
    });
    await waitFor(() => (statusOf(h) === 'busy' ? true : undefined));
    expect(h.adapter.status(h.host, h.getSession())).toMatchObject({ phase: 'busy', activeTurn: { turnId: 'prompt-1' }, activeTurnId: 'prompt-1' });

    // The previous turn's end — a late Stop, and its `turn_duration` read before this turn's own row — is
    // not this turn's end, and the screen has no say.
    await h.deliver({ hook_event_name: 'Stop', session_id: session.nativeSessionId, prompt_id: 'prompt-0' });
    await appendRows(h, durationRow());
    await h.read();
    expect(statusOf(h)).toBe('busy');

    // Its own Stop hook is one of several the CLI runs; the turn ends when the summary of all of them is written.
    await appendRows(h, humanRow('prompt-1', prompt));
    await h.deliver({ hook_event_name: 'Stop', session_id: session.nativeSessionId, prompt_id: 'prompt-1' });
    expect(statusOf(h)).toBe('busy');
    await appendRows(h, stopSummaryRow());
    await h.read();
    expect(statusOf(h)).toBe('idle');
    void pending;
  });

  // The turn's own rows are written after its Stop hook arrives: the assistant text, the
  // stop-hook summary, the duration. They describe a turn that is over and must not reopen it.
  it('stays idle after Stop while the rest of that turn is still being read from the transcript', async () => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    const session = h.getSession();
    await waitFor(() => (statusOf(h) === 'idle' ? true : undefined));
    const messages = h.listen();
    await h.deliver({ hook_event_name: 'UserPromptSubmit', session_id: session.nativeSessionId, prompt: 'work', prompt_id: 'p1', permission_mode: 'default' });
    await h.deliver({ hook_event_name: 'Stop', session_id: session.nativeSessionId, prompt_id: 'p1' });
    expect(statusOf(h)).toBe('idle');
    const rows = [humanRow('p1', 'work'), { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' } }];
    await appendRows(h, ...rows);
    await h.read();
    // A transcript remap before its durable end arrives must preserve the Stop already seen.
    await writeFile(h.transcriptPath, [{ type: 'file-history-snapshot' }, ...rows].map(row => JSON.stringify(row)).join('\n') + '\n');
    await h.read();
    expect(statusOf(h)).toBe('idle');
    await appendRows(h, durationRow());
    await h.read();
    await new Promise(resolve => setTimeout(resolve, 700));
    expect(statusOf(h)).toBe('idle');
    const phases = messages.flatMap(message => message.type === 'status' ? [message.status.phase] : []);
    expect(phases.filter(phase => phase === 'busy')).toHaveLength(1);
    expect(phases.at(-1)).toBe('idle');
  });

  // A turn the hooks never announced (they are lossy) still opens and closes from the transcript alone.
  it('follows a turn from the transcript when no hook announces it', async () => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    await waitFor(() => (statusOf(h) === 'idle' ? true : undefined));
    await appendRows(h, humanRow('p-silent'));
    await h.read();
    expect(statusOf(h)).toBe('busy');
    // A Stop for another prompt ends nothing; the turn's own duration row does.
    await h.deliver({ hook_event_name: 'Stop', session_id: h.getSession().nativeSessionId, prompt_id: 'someone-else' });
    expect(statusOf(h)).toBe('busy');
    await appendRows(h, durationRow());
    await h.read();
    expect(statusOf(h)).toBe('idle');
    // The CLI's own interruption marker ends a turn that has no duration row.
    await appendRows(h, humanRow('p-esc'));
    await h.read();
    expect(statusOf(h)).toBe('busy');
    await appendRows(h, { type: 'user', promptId: 'p-esc', message: { role: 'user', content: '[Request interrupted by user]' } });
    await h.read();
    expect(statusOf(h)).toBe('idle');
  });

  it('only reports a turn that stays silent for a very long time, and leaves its state alone', async () => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    await h.deliver({ hook_event_name: 'UserPromptSubmit', session_id: h.getSession().nativeSessionId, prompt: 'work', prompt_id: 'p-long', permission_mode: 'default' });
    await waitFor(() => (statusOf(h) === 'busy' ? true : undefined));
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 31 * 60_000);
      const notice = await waitFor(() => h.adapter.status(h.host, h.getSession()).notice);
      expect(notice).toMatch(/no activity/);
      expect(statusOf(h)).toBe('busy');
      await h.deliver({ hook_event_name: 'PostToolUse', session_id: h.getSession().nativeSessionId, prompt_id: 'p-long', tool_use_id: 't1', tool_name: 'Bash' });
      expect(h.adapter.status(h.host, h.getSession()).notice).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });

  it('does not read a saved terminal with an unreadable screen as busy', async () => {
    const h = await makeHarness({ screen: 'Partial redraw\n❯' });
    await h.attachColdRuntime('idle');
    expect(h.adapter.status(h.host, h.getSession()).notice).toBeUndefined();
  });
});

// A CLI that outlived the server is the same CLI afterwards: taken over, not restarted, with its turn
// read back from the transcript.
describe('Claude takeover of a live terminal', () => {
  it('reattaches to the running pane and replays its turn from the transcript instead of relaunching', async () => {
    const h = await makeHarness();
    await appendRows(h, humanRow('p-before'), durationRow(), humanRow('p-open', 'still going'));
    const opened = await h.open({ takeover: true });
    expect(opened.terminalId).toBe(h.savedTerminalId);
    expect(h.launches).toHaveLength(0);
    expect(h.terminals.stopped).toEqual([]);
    expect(h.adapter.status(h.host, h.getSession())).toMatchObject({ phase: 'busy' });
    // The turn that was open finishes while no server was watching; the record says so.
    await appendRows(h, durationRow());
    await waitFor(() => (h.adapter.status(h.host, h.getSession()).phase === 'idle' ? true : undefined));
    expect(h.launches).toHaveLength(0);
  });

  it('does not target transcript history flushed after the prelaunch pull', async () => {
    const h = await makeHarness({ savedTerminal: 'exited' });
    const journal = h.host.journal!;
    const ingest = new TranscriptIngest({ journal, source: () => h.adapter.transcript(h.host, h.getSession(), h.profile) });
    let pulls = 0;
    h.host.transcript = {
      activities: id => ingest.activities(id),
      pullMainTail: async id => {
        await ingest.pullMainTail(id);
        // The previous process's last row reaches disk after the launch's Journal pull.
        if (++pulls === 2) await appendRows(h, humanRow('abandoned', 'the previous process'));
      },
      drain: id => ingest.drain(id),
      endTurn: (id, turnId, status, at, error) => ingest.endTurn(id, turnId, status, at, error),
      withSource: (id, task) => ingest.control(id, task),
      wake: () => undefined,
    };
    cleaning.push(async () => ingest.close());
    const opened = await h.open();
    expect(opened.terminalId).not.toBe(h.savedTerminalId);
    await h.deliverSessionStart('default');
    await h.read();
    expect(h.adapter.status(h.host, h.getSession())).toMatchObject({ phase: 'idle' });
    expect(h.adapter.status(h.host, h.getSession()).activeTurn).toBeUndefined();
    expect(rowsOf(h.host.journal!, h.getSession().id).some(row => row.kind === 'meta.turn_ended')).toBe(false);

    await appendRows(h, humanRow('current-process', 'started here'));
    await h.read();
    expect(h.adapter.status(h.host, h.getSession())).toMatchObject({ phase: 'busy', activeTurn: { turnId: 'current-process' } });
  });

  it('projects a journal-only main turn and refuses an unverified stop', async () => {
    const h = await makeHarness();
    const journal = new Journal(new DatabaseSync(':memory:'));
    const id = h.getSession().id;
    const ingest = new TranscriptIngest({ journal, source: () => h.adapter.transcript(h.host, h.getSession(), h.profile) });
    cleaning.push(async () => ingest.close());
    h.host.journal = journal;
    h.host.journal = journal;
    h.host.transcript = {
      activities: sessionId => ingest.activities(sessionId),
      drain: sessionId => ingest.drain(sessionId),
      endTurn: (sessionId, turnId, status, at, error) => ingest.endTurn(sessionId, turnId, status, at, error),
      withSource: (sessionId, task) => ingest.control(sessionId, task),
      wake: sessionId => ingest.wake(sessionId),
    };
    const { origin: _origin, ...legacyPrompt } = humanRow('journal-turn');
    await appendRows(h, { ...legacyPrompt, uuid: 'legacy-user' });
    const phases: NativeStatus[] = [];
    const off = h.adapter.subscribe(h.host, h.getSession(), h.profile, message => {
      if (message.type === 'status') phases.push(message.status);
    });
    const unfollow = ingest.follow(id);
    cleaning.push(async () => { off(); unfollow(); });
    await ingest.drain(id);
    await waitFor(() => phases.some(status => status.phase === 'busy' && status.activeTurnId === 'journal-turn') ? true : undefined);
    h.terminals.screens.set(h.savedTerminalId, BARE_SCREEN);
    h.control.screens = [BARE_SCREEN];
    await expect(h.adapter.interrupt(h.host, h.getSession(), h.profile, { hasTargets: true }))
      .rejects.toMatchObject({ code: 'NATIVE_INTERRUPT_UNCONFIRMED' });
    expect(rowsOf(journal, id).filter(row => row.kind === 'meta.turn_ended')).toEqual([]);
    await appendRows(h, durationRow());
    await ingest.drain(id);
    expect(h.adapter.status(h.host, h.getSession()).phase).toBe('idle');
  });

  it('keeps a taken-over pane’s hook-held question over the dialog the CLI draws for it', async () => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    const sessionId = h.getSession().nativeSessionId;
    // A runtime that found the CLI already running (the server restarted) started nothing: it reads the pane every tick.
    (h.adapter as unknown as { runtimes: Map<string, { started: boolean }> }).runtimes.get(h.getSession().id)!.started = false;
    await h.deliver({ hook_event_name: 'UserPromptSubmit', session_id: sessionId, prompt_id: 'p-open', prompt: 'ask me' });
    const rule = '─'.repeat(80);
    h.terminals.screens.set(h.getSession().terminalId!, [rule, ' ☐ Scope', '', 'Which scope?', '', '❯ 1. Small', '  2. Large', '  3. Type something.', rule, '  4. Chat about this', '', 'Enter to select · ↑/↓ to navigate · Esc to cancel'].join('\n'));
    const toolInput = { questions: [{ question: 'Which scope?', header: 'Scope', options: [{ label: 'Small' }, { label: 'Large' }] }] };
    await h.deliver({ hook_event_name: 'PreToolUse', session_id: sessionId, prompt_id: 'p-open', tool_name: 'AskUserQuestion', tool_use_id: 'ask-1', tool_input: toolInput });
    const hook = h.deliver({ hook_event_name: 'PermissionRequest', session_id: sessionId, prompt_id: 'p-open', tool_name: 'AskUserQuestion', tool_input: toolInput });
    const card = await waitFor(() => { const shown = h.adapter.status(h.host, h.getSession()).interaction; return shown?.transport === 'protocol' ? shown : undefined; });
    // Cold monitoring reads the pane every tick; the dialog on it is the same question, which only the hook can answer.
    await new Promise(resolve => setTimeout(resolve, 2_000));
    expect(h.adapter.status(h.host, h.getSession()).interaction?.id).toBe(card.id);
    await h.adapter.respond(h.host, h.getSession(), h.profile, { interactionId: card.id, revision: card.revision, requestId: 'web-1', action: 'answer', selectedIds: [card.options[1]!.id] });
    expect(await hook).toMatchObject({ hookSpecificOutput: { decision: { behavior: 'allow', updatedInput: { answers: { 'Which scope?': 'Large' } } } } });
  });

  it('writes to a taken-over idle pane without a second launch', async () => {
    const h = await makeHarness();
    await h.open({ takeover: true });
    await waitFor(() => (h.adapter.status(h.host, h.getSession()).phase === 'idle' ? true : undefined));
    const sending = h.adapter.send(h.host, {
      session: h.getSession(), project: h.host.getProject(h.getSession().projectId), profile: h.profile,
      commandId: 'command-takeover', runId: 'run-takeover', input: { text: 'after restart', attachmentIds: [], context: [] },
      config: { mode: 'agent' }, commitDispatchFence: () => ({} as Run),
    }).catch(() => undefined);
    await waitFor(() => (h.control.pastes.length > 0 ? true : undefined));
    expect(h.control.pastes).toEqual(['after restart']);
    expect(h.launches).toHaveLength(0);
    void sending;
  });
});
