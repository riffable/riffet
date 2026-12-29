import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createClaudeKit, createClaudeRoot, removeClaudeRoot, appendFile, readFile, rm, join, TerminalDialogObserver, interaction, respondInteraction, claudeScreenInteraction, IDLE_SCREEN, waitFor, commitPick, pick, appendRows, humanRow, durationRow, rows, flagValue } from '../../../../../tests/helpers/claude-backend-harness.js';
import type { DispatchDeps, FakeHarness } from '../../../../../tests/helpers/claude-backend-harness.js';

let root = '';
const cleaning: Array<() => Promise<void>> = [];
const { makeHarness, collectCompatSignals, watchNativeId } = createClaudeKit({ getRoot: () => root, cleaning });

beforeAll(async () => { root = await createClaudeRoot(); });
afterEach(async () => { for (const clean of cleaning.splice(0)) await clean(); });
afterAll(async () => { await removeClaudeRoot(root); });

// The mode can be changed inside Claude Code itself (Shift+Tab, `/permissions`), and its hooks then
// report the mode the TUI is really in. Without adoption a later *partial* configure merges the
// record back over the CLI — silently undoing the user's own choice.
describe('Claude protocol interaction acknowledgement', () => {
  // Claude Code 2.1.302 draws its question dialog about a second before the PermissionRequest hook that brings the card.
  it('lifts no screen card for a question whose hook is on its way, and lifts it once no hook came', async () => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    const sessionId = h.getSession().nativeSessionId;
    const listened = h.listen();
    await h.deliver({ hook_event_name: 'UserPromptSubmit', session_id: sessionId, prompt_id: 'p-ask', prompt: 'ask me' });
    const toolInput = { questions: [{ question: 'Which letter do you pick?', header: 'Letter', options: [{ label: 'Alpha', description: 'Choose the first option' }, { label: 'Beta', description: 'Choose the second option' }] }] };
    await appendRows(h, humanRow('p-ask', 'ask me'));
    await h.deliver({ hook_event_name: 'PreToolUse', session_id: sessionId, prompt_id: 'p-ask', tool_name: 'AskUserQuestion', tool_use_id: 'ask-1', tool_input: toolInput });
    await appendRows(h, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'ask-1', name: 'AskUserQuestion', input: toolInput }], stop_reason: 'tool_use' } });
    h.terminals.screens.set(h.getSession().terminalId!, await readFile(new URL('./fixtures/screens/2.1.302/question.txt', import.meta.url), 'utf8'));
    const runtime = (h.adapter as unknown as { runtimes: Map<string, { refreshScreenState(): Promise<void>; screenDialogTask?: Promise<void> }> }).runtimes.get(h.getSession().id)!;
    const readScreen = async () => { while (runtime.screenDialogTask) await runtime.screenDialogTask; await runtime.refreshScreenState(); };
    await readScreen();
    expect(h.adapter.interaction(h.host, h.getSession())).toBeUndefined();

    const hook = h.deliver({ hook_event_name: 'PermissionRequest', session_id: sessionId, prompt_id: 'p-ask', tool_name: 'AskUserQuestion', tool_use_id: 'ask-1', tool_input: toolInput });
    const card = await waitFor(() => h.adapter.interaction(h.host, h.getSession()));
    expect(card.transport).toBe('protocol');
    const shown = listened.flatMap(message => message.type === 'status' && message.status.interaction ? [message.status.interaction.id] : []);
    expect(shown.some(id => id.startsWith('claude-screen:'))).toBe(false);
    await h.adapter.respond(h.host, h.getSession(), h.profile, { interactionId: card.id, revision: card.revision, requestId: 'web-ask', action: 'answer', selectedIds: [card.options[1]!.id] });
    expect(JSON.stringify(await hook)).toContain('Beta');

    // A question whose hook never comes (no hook for it, or one that was lost) is the screen's to answer.
    await h.deliver({ hook_event_name: 'PreToolUse', session_id: sessionId, prompt_id: 'p-ask', tool_name: 'AskUserQuestion', tool_use_id: 'ask-2', tool_input: toolInput });
    await appendRows(h, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'ask-2', name: 'AskUserQuestion', input: toolInput }], stop_reason: 'tool_use' } });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await readScreen();
      expect(h.adapter.interaction(h.host, h.getSession())).toBeUndefined();
      vi.setSystemTime(Date.now() + 5_001);
      await readScreen();
      expect(h.adapter.interaction(h.host, h.getSession())?.id).toMatch(/^claude-screen:/);
    } finally { vi.useRealTimers(); }
  });

  const start = async () => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    return h;
  };
  const permission = async (h: FakeHarness, id: string, toolInput: Record<string, unknown> = { plan: '# Plan\n\nReview before execution.' }) => {
    const hook = h.deliver({ hook_event_name: 'PermissionRequest', session_id: h.getSession().nativeSessionId, tool_name: 'ExitPlanMode', tool_use_id: id, tool_input: toolInput });
    const interaction = await waitFor(() => {
      const current = h.adapter.interaction(h.host, h.getSession());
      return current?.requestId === id ? current : undefined;
    });
    const response = { interactionId: interaction.id, revision: interaction.revision, requestId: `web-${id}`, action: 'allow' };
    return { hook, interaction, response, toolInput };
  };
  const confirm = (h: FakeHarness, id: string, toolInput: Record<string, unknown>, event = 'PostToolUse') => h.deliver({
    hook_event_name: event, session_id: h.getSession().nativeSessionId,
    tool_name: 'ExitPlanMode', tool_use_id: id, tool_input: toolInput, tool_response: { ok: true },
  });

  const autoModeUnavailable = [
    '─'.repeat(80),
    "Auto mode can't check actions in this session",
    '',
    "Auto mode's safety check runs on the server. Your requests go through 127.0.0.1:19090, and the check isn't getting through.",
    '',
    'Enter to stay in auto mode · shift+Tab to leave for accept edits mode and stop · Esc to cancel',
  ].join('\n');

  it.each([
    { action: 'continue', key: 'Enter', screen: ['─'.repeat(80), 'A notice from Claude', 'Enter to continue · Esc to cancel'].join('\n') },
    { action: 'continue', key: 'Enter', screen: autoModeUnavailable },
    { action: 'accept-edits', key: 'BTab', screen: autoModeUnavailable },
    { action: 'cancel', key: 'Escape', screen: autoModeUnavailable },
  ])('fences a screen $action response before its key write so a lost acknowledgement cannot resend it', async ({ action, key, screen }) => {
    const h = await start();
    const terminal = await h.terminals.get(h.getSession().terminalId!);
    const interaction = claudeScreenInteraction(screen, terminal)!;
    h.control.screens = [screen];
    h.host.terminal.withInteraction = async (_terminalId, task) => task({
      screen: async () => screen,
      keys: async keys => { h.control.keys.push(keys); throw new Error('write acknowledgement lost'); },
      paste: async () => undefined,
    });
    const response = { interactionId: interaction.id, revision: interaction.revision, requestId: 'notice-once', action };
    const result = await h.adapter.respond(h.host, h.getSession(), h.profile, response);
    expect(result.status).toBe('uncertain');
    expect(await h.adapter.respond(h.host, h.getSession(), h.profile, response)).toEqual(result);
    expect(h.control.keys).toEqual([[key]]);
    await expect(h.adapter.respond(h.host, h.getSession(), h.profile, { ...response, action: action === 'cancel' ? 'continue' : 'cancel' }))
      .rejects.toMatchObject({ code: 'NATIVE_INTERACTION_REQUEST_CONFLICT' });
    expect(h.control.keys).toHaveLength(1);
  });

  it('rejects an auto-mode response when the terminal no longer shows that notice', async () => {
    const h = await start();
    const terminal = await h.terminals.get(h.getSession().terminalId!);
    const interaction = claudeScreenInteraction(autoModeUnavailable, terminal)!;
    h.host.terminal.withInteraction = async (_terminalId, task) => task({
      screen: async () => IDLE_SCREEN,
      keys: async keys => { h.control.keys.push(keys); },
      paste: async () => undefined,
    });
    await expect(h.adapter.respond(h.host, h.getSession(), h.profile, {
      interactionId: interaction.id, revision: interaction.revision, requestId: 'auto-mode-stale', action: 'accept-edits',
    })).rejects.toMatchObject({ code: 'NATIVE_INTERACTION_STALE' });
    expect(h.control.keys).toEqual([]);
  });

  it('answers Claude Code’s own question by moving its cursor, then presses Enter exactly once', async () => {
    const h = await start();
    await appendRows(h, humanRow('p-scope'), { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'ask-scope',
      name: 'AskUserQuestion', input: { questions: [{ question: 'Which scope?', options: [{ label: 'Small' }, { label: 'Large' }] }] } }] } });
    await h.read();
    const rule = '─'.repeat(80);
    let focus = 1, typed: string | undefined, submitted = false;
    const row = (index: number, label: string) => `${focus === index ? '❯' : ' '} ${index}. ${label}`;
    const screen = () => submitted ? IDLE_SCREEN : [rule, ' ☐ Scope', '', 'Which scope?', '', row(1, 'Small'), '     Change one file.', row(2, 'Large'), '     Change several files.',
      row(3, typed ?? 'Type something.'), rule, row(4, 'Chat about this'), '', 'Enter to select · ↑/↓ to navigate · Esc to cancel'].join('\n');
    const terminal = await h.terminals.get(h.getSession().terminalId!);
    const sent: string[][] = [], pasted: string[] = [];
    let stuck = false;
    h.host.terminal.withInteraction = async (_terminalId, task) => task({
      screen: async () => screen(),
      keys: async keys => {
        sent.push(keys);
        for (const key of keys) {
          if (key === 'Enter') submitted = true;
          else if (!stuck) focus = Math.max(1, Math.min(4, focus + (key === 'Down' ? 1 : -1)));
        }
      },
      paste: async text => { typed = text; pasted.push(text); },
    });
    const card = claudeScreenInteraction(screen(), terminal)!;
    expect(card).toMatchObject({ kind: 'question', options: [{ id: 'option-0', label: 'Small' }, { id: 'option-1', label: 'Large' }], actions: [{ id: 'answer' }] });
    const answer = (requestId: string, rest: Record<string, unknown>) => ({ interactionId: card.id, revision: card.revision, requestId, action: 'answer', ...rest });

    // A cursor that never lands is not a reason to submit whatever is under it.
    stuck = true;
    expect(await h.adapter.respond(h.host, h.getSession(), h.profile, answer('stuck', { selectedIds: ['option-1'] }))).toMatchObject({ status: 'uncertain' });
    expect(sent).toEqual([['Down']]);
    stuck = false;
    sent.length = 0;

    expect(await h.adapter.respond(h.host, h.getSession(), h.profile, answer('pick', { selectedIds: ['option-1'] }))).toEqual({ status: 'completed' });
    expect(sent).toEqual([['Down'], ['Enter']]);
    // A retry of the same request reads the receipt instead of pressing anything.
    expect(await h.adapter.respond(h.host, h.getSession(), h.profile, answer('pick', { selectedIds: ['option-1'] }))).toEqual({ status: 'completed' });
    expect(sent).toHaveLength(2);

    submitted = false; focus = 1; sent.length = 0;
    expect(await h.adapter.respond(h.host, h.getSession(), h.profile, answer('typed', { otherText: 'my own\nwords' }))).toEqual({ status: 'completed' });
    expect(sent).toEqual([['Down'], ['Down'], ['Enter']]);
    expect(pasted).toEqual(['my own words']);
    submitted = false;
    await expect(h.adapter.respond(h.host, h.getSession(), h.profile, answer('nothing', {}))).rejects.toMatchObject({ code: 'INVALID_NATIVE_INTERACTION' });
  });

  it('does not let an in-flight screen read replace a newly arrived protocol request', async () => {
    const h = await start();
    let release!: (screen: string) => void;
    let reading = false;
    const held = new Promise<string>(resolve => { release = resolve; });
    const spy = vi.spyOn(h.host.terminal, 'screen').mockImplementationOnce(async () => { reading = true; return await held; });
    await waitFor(() => reading ? true : undefined);
    const p = await permission(h, 'during-screen-read');
    release(['─'.repeat(80), 'A notice from Claude', 'Enter to continue · Esc to cancel'].join('\n'));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(h.adapter.interaction(h.host, h.getSession())?.id).toBe(p.interaction.id);
    spy.mockRestore();
    await h.deliver({ hook_event_name: 'SessionEnd', session_id: h.getSession().nativeSessionId });
    await p.hook;
  });

  it('preserves the plan and complete allow input, waits visibly, and never resends on retries', async () => {
    const h = await start();
    const p = await permission(h, 'plan-1', { plan: '# Plan\n\n- Change one file', allowedPrompts: [{ tool: 'Bash', prompt: 'run tests' }], extra: { keep: true } });
    expect(p.interaction).toMatchObject({ kind: 'plan', message: p.toolInput.plan });
    vi.useFakeTimers();
    try {
      const responding = h.adapter.respond(h.host, h.getSession(), h.profile, p.response);
      expect(await p.hook).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedInput: p.toolInput } } });
      expect(h.adapter.status(h.host, h.getSession())).toMatchObject({ phase: 'attention', interaction: { id: p.interaction.id, revision: '1', actions: p.interaction.actions } });
      expect(h.adapter.interaction(h.host, h.getSession())?.expiresAt).toBeUndefined();
      const notice = h.adapter.status(h.host, h.getSession()).notice;
      await appendFile(h.transcriptPath, `${JSON.stringify({ type: 'assistant', uuid: 'while-plan-pending', message: {
        role: 'assistant', content: [{ type: 'text', text: 'Additional output is not an approval receipt' }],
      } })}\n`);
      const runtime = (h.adapter as unknown as { runtimes: Map<string, { refreshTranscript(): Promise<void> }> }).runtimes.get(h.getSession().id)!;
      await runtime.refreshTranscript();
      expect(h.adapter.status(h.host, h.getSession())).toMatchObject({ phase: 'attention', interaction: { id: p.interaction.id } });
      expect(h.adapter.status(h.host, h.getSession()).notice).toBe(notice);
      await vi.advanceTimersByTimeAsync(4_001);
      expect(await responding).toMatchObject({ status: 'uncertain' });
      expect(await h.adapter.respond(h.host, h.getSession(), h.profile, p.response)).toMatchObject({ status: 'uncertain' });
      expect(await h.adapter.respond(h.host, h.getSession(), h.profile, { ...p.response, requestId: 'different-web-id', action: 'deny' })).toMatchObject({ status: 'uncertain' });
      await expect(h.adapter.respond(h.host, h.getSession(), h.profile, { ...p.response, action: 'deny' })).rejects.toMatchObject({ code: 'NATIVE_INTERACTION_REQUEST_CONFLICT' });
      // Neither a mismatched input nor an old tool id can acknowledge this request.
      await confirm(h, 'plan-1', { plan: 'different' });
      await confirm(h, 'old-plan', p.toolInput);
      expect(h.adapter.interaction(h.host, h.getSession())?.id).toBe(p.interaction.id);
      await confirm(h, 'plan-1', p.toolInput);
      expect(await h.adapter.respond(h.host, h.getSession(), h.profile, p.response)).toMatchObject({ status: 'completed' });
      expect(h.adapter.status(h.host, h.getSession())).toMatchObject({ phase: 'busy' });
      expect(h.adapter.interaction(h.host, h.getSession())).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });

  // A safety check no rule may allow stays an ask after the hook allows it, and the CLI asks again in its own dialog.
  it('hands back a bare allow, and gives the screen a dialog that outlives the delivered answer', async () => {
    const h = await start();
    const toolInput = { command: 'rm -rf $(cat build/targets.txt)', description: 'Remove listed build targets' };
    await appendRows(h, humanRow('p-rm'), { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'rm-1', name: 'Bash', input: toolInput }], stop_reason: 'tool_use' } });
    const hook = h.deliver({ hook_event_name: 'PermissionRequest', session_id: h.getSession().nativeSessionId, tool_name: 'Bash', tool_use_id: 'rm-1', tool_input: toolInput });
    const interaction = await waitFor(() => {
      const current = h.adapter.interaction(h.host, h.getSession());
      return current?.requestId === 'rm-1' ? current : undefined;
    });
    // Drawn while the hook is held, and still up for a moment after it answers.
    h.terminals.screens.set(h.getSession().terminalId!, ['─'.repeat(80), ' Bash command', '', '   rm -rf $(cat build/targets.txt)', '   Remove listed build targets', '',
      ' Dangerous rm operation on statically-unresolvable target: command substitution output', '', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No, and tell Claude what to do differently (esc)', '', ' Esc to cancel · Tab to amend'].join('\n'));
    const runtime = (h.adapter as unknown as { runtimes: Map<string, { refreshScreenState(): Promise<void>; screenDialogTask?: Promise<void> }> }).runtimes.get(h.getSession().id)!;
    const readScreen = async () => { while (runtime.screenDialogTask) await runtime.screenDialogTask; await runtime.refreshScreenState(); };
    const response = { interactionId: interaction.id, revision: interaction.revision, requestId: 'web-rm-1', action: 'allow' };
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const responding = h.adapter.respond(h.host, h.getSession(), h.profile, response);
      expect(await hook).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
      await readScreen();
      expect(h.adapter.interaction(h.host, h.getSession())?.id).toBe(interaction.id);
      vi.setSystemTime(Date.now() + 2_001);
      await readScreen();
      expect(await responding).toEqual({ status: 'uncertain', message: 'Claude Code asked again in its terminal dialog.' });
      expect(h.adapter.interaction(h.host, h.getSession())).toBeUndefined();
      expect(h.adapter.status(h.host, h.getSession())).toMatchObject({ phase: 'attention' });
      expect(await h.adapter.respond(h.host, h.getSession(), h.profile, response)).toEqual({ status: 'uncertain', message: 'Claude Code asked again in its terminal dialog.' });
    } finally { vi.useRealTimers(); }
  });

  it('confirms a delivered main-thread permission on a clear composer without confirming subagent requests', async () => {
    const h = await start();
    const busyScreen = IDLE_SCREEN.replace(/^.*$/m, '✽ Running…');
    h.terminals.screens.set(h.getSession().terminalId!, busyScreen);
    const terminal = await h.terminals.get(h.getSession().terminalId!);
    const runtime = (h.adapter as unknown as {
      runtimes: Map<string, {
        refreshScreenState(): Promise<void>;
        screenDialogTask?: Promise<void>;
        surfaceReader: { capture(t: typeof terminal): Promise<{ capturedAt: number } | undefined> };
        watch: { refreshScreenState(opts?: { pushedFrame?: unknown }): Promise<void> };
      }>;
    }).runtimes.get(h.getSession().id)!;
    const readScreen = async () => { while (runtime.screenDialogTask) await runtime.screenDialogTask; await runtime.refreshScreenState(); };
    const preDeliveryFrame = (await runtime.surfaceReader.capture(terminal))!;
    const toolInput = { command: 'sleep 8' };
    const ask = async (toolUseId: string, extra: Record<string, unknown> = {}) => {
      await appendRows(h, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: toolUseId, name: 'Bash', input: toolInput }], stop_reason: 'tool_use' } });
      const hook = h.deliver({ hook_event_name: 'PermissionRequest', session_id: h.getSession().nativeSessionId, tool_name: 'Bash', tool_use_id: toolUseId, tool_input: toolInput, ...extra });
      const card = await waitFor(() => {
        const current = h.adapter.interaction(h.host, h.getSession());
        return current?.requestId === toolUseId ? current : undefined;
      });
      return { hook, card, response: { interactionId: card.id, revision: card.revision, requestId: `web-${toolUseId}`, action: 'allow' } };
    };

    const main = await ask('slow-bash-1');
    const responding = h.adapter.respond(h.host, h.getSession(), h.profile, main.response);
    expect(await main.hook).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
    // A frame captured before the decision was delivered cannot confirm it.
    await runtime.watch.refreshScreenState({ pushedFrame: { ...preDeliveryFrame, capturedAt: preDeliveryFrame.capturedAt - 1 } });
    expect(h.adapter.interaction(h.host, h.getSession())?.id).toBe(main.card.id);
    await readScreen();
    expect(await responding).toEqual({ status: 'completed', message: 'Claude accepted the permission decision.' });
    expect(h.adapter.interaction(h.host, h.getSession())).toBeUndefined();
    expect(h.adapter.status(h.host, h.getSession())).toMatchObject({ phase: 'busy' });

    const sub = await ask('child-bash-1', { agent_id: 'child-agent' });
    const subResponding = h.adapter.respond(h.host, h.getSession(), h.profile, sub.response);
    await sub.hook;
    await readScreen();
    expect(h.adapter.interaction(h.host, h.getSession())?.id).toBe(sub.card.id);
    await h.deliver({ hook_event_name: 'PostToolUse', session_id: h.getSession().nativeSessionId, agent_id: 'child-agent', tool_name: 'Bash', tool_use_id: 'child-bash-1', tool_input: toolInput, tool_response: { stdout: '' } });
    expect((await subResponding).status).toBe('completed');
  });

  it.each(['PostToolUse', 'PostToolUseFailure'])('does not clear the next question when %s arrives late', async event => {
    const h = await start();
    const p = await permission(h, 'old-plan');
    const responding = h.adapter.respond(h.host, h.getSession(), h.profile, p.response);
    await p.hook;
    const question = h.deliver({ hook_event_name: 'PermissionRequest', session_id: h.getSession().nativeSessionId, tool_name: 'AskUserQuestion', tool_use_id: 'next-question', tool_input: { questions: [{ question: 'Continue?', options: [{ label: 'Yes' }, { label: 'No' }] }] } });
    await waitFor(() => h.adapter.interaction(h.host, h.getSession())?.requestId === 'next-question' ? true : undefined);
    await confirm(h, 'old-plan', p.toolInput, event);
    expect(await responding).toMatchObject({ status: 'completed', message: event === 'PostToolUseFailure' ? expect.stringContaining('failed') : expect.any(String) });
    expect(h.adapter.status(h.host, h.getSession())).toMatchObject({ phase: 'attention', interaction: { requestId: 'next-question', kind: 'question' } });
    await h.deliver({ hook_event_name: 'SessionEnd', session_id: h.getSession().nativeSessionId });
    await question;
  });

  it.each([
    ['Read', { file_path: '/tmp/example/references/guide.json' }, '2.1.292/permission-read-outside', true],
    ['Bash', { command: 'touch approved.txt' }, '2.1.332/permission-dialog', false],
  ] as const)('answers the native %s menu once even when the hook and screen arrive in either order', async (tool, input, fixture, screenFirst) => {
    const h = await start();
    const session = h.getSession();
    const screen = await readFile(new URL(`./fixtures/screens/${fixture}.txt`, import.meta.url), 'utf8');
    const shown = (text: string) => h.terminals.screens.set(session.terminalId!, text);
    const dialogs = new TerminalDialogObserver(h.host.terminal,
      (owner, dialog) => h.adapter.endorsesScreenDialog(h.host, owner, dialog),
      (owner, request, dialog) => h.adapter.screenDialogHandoff(owner, request, dialog));
    h.host.refreshScreenDialog = id => dialogs.refresh(h.host.getSession(id));
    const selected = { driver: h.adapter, profile: h.profile };
    const deps = {
      host: h.host, terminalDialogs: dialogs, resolve: async () => selected, resolveSync: () => selected,
      store: { getSession: h.getSession }, catalog: { currentSession: h.getSession }, runtime: { withSession: h.host.withSessionLock },
      watches: { usesTerminalDialogs: () => true, publishStatus: () => {} }, bindProfile: () => {}, unavailable: () => undefined,
    } as unknown as DispatchDeps;
    const common = { session_id: session.nativeSessionId, prompt_id: 'p-menu' };
    await h.deliver({ ...common, hook_event_name: 'UserPromptSubmit', prompt: 'work' });
    await appendRows(h, humanRow('p-menu'), { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'tool-menu', name: tool, input },
    ], stop_reason: 'tool_use' } });
    await h.read();
    if (screenFirst) shown(screen);
    const hook = h.deliver({ ...common, hook_event_name: 'PermissionRequest', tool_name: tool, tool_input: input,
      permission_suggestions: ['a', 'b'].map(dir => ({ type: 'addRules', behavior: 'allow', destination: 'session',
        rules: [{ toolName: tool, ruleContent: dir }] })) });
    const request = await waitFor(() => h.adapter.interaction(h.host, session));
    expect(request.actions.map(action => action.id)).toEqual(['allow', 'deny']);
    const old = { interactionId: request.id, revision: request.revision, requestId: 'old', action: 'allow' };
    if (!screenFirst) {
      shown(screen.replaceAll('touch approved.txt', 'touch unrelated.txt'));
      expect(await interaction(deps, session)).toBe(request);
      await expect(respondInteraction(deps, session, { ...old, action: 'suggestion:0' })).rejects.toMatchObject({ code: 'INVALID_NATIVE_INTERACTION' });
      shown(screen);
    } else expect(dialogs.merge(session, h.adapter.status(h.host, session)).interaction?.actions).toHaveLength(4);
    const card = (await interaction(deps, session))!;
    expect(card.actions).toHaveLength(4);
    expect(dialogs.merge(session, h.adapter.status(h.host, session)).interaction).toEqual(card);
    await expect(respondInteraction(deps, session, old)).rejects.toMatchObject({ code: 'NATIVE_INTERACTION_STALE' });
    const answer = { interactionId: card.id, revision: card.revision, requestId: 'choose-second', action: card.actions[1]!.id };
    // A stale selection must leave the hook available for Stop or a later valid choice.
    h.control.screens = [screen];
    await expect(respondInteraction(deps, session, { ...answer, revision: 'old' })).rejects.toMatchObject({ code: 'NATIVE_INTERACTION_STALE' });
    expect(h.adapter.interaction(h.host, session)).toBe(request);
    const second = screen.replace('❯ 1.', '  1.').replace('  2.', '❯ 2.');
    h.control.screens = [screen, screen, second, second, second, IDLE_SCREEN];
    h.control.reads = 0;
    const result = await respondInteraction(deps, session, answer);
    expect(await hook).toEqual({});
    expect(result.status).toBe('completed');
    expect(await respondInteraction(deps, session, answer)).toEqual(result);
    expect(h.control.keys).toEqual([['Down'], ['Enter']]);
  });

  it.each(['allow', 'deny'])('records a provider denial truthfully after %s without granting persistent permissions', async action => {
    const h = await start();
    const p = await permission(h, 'denied-plan', { allowedPrompts: [{ tool: 'Bash', prompt: 'anything' }] });
    expect(p.interaction.message).not.toContain('allowedPrompts');
    const response = { ...p.response, action };
    const responding = h.adapter.respond(h.host, h.getSession(), h.profile, response);
    const output = await p.hook;
    expect(output).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: action, ...(action === 'allow' ? { updatedInput: p.toolInput } : {}) } } });
    await confirm(h, 'denied-plan', p.toolInput, 'PermissionDenied');
    expect(await responding).toMatchObject({ status: action === 'allow' ? 'uncertain' : 'completed', message: expect.stringMatching(/deni/i) });
    expect(h.getSession().approval).toBe('default');
    expect(await h.adapter.respond(h.host, h.getSession(), h.profile, response)).toMatchObject({ status: action === 'allow' ? 'uncertain' : 'completed' });
  });

  it('cleans an unconfirmed submission without implying success or offering a second execution', async () => {
    const h = await start();
    const p = await permission(h, 'unconfirmed-plan');
    vi.useFakeTimers();
    try {
      const responding = h.adapter.respond(h.host, h.getSession(), h.profile, p.response);
      await p.hook;
      await vi.advanceTimersByTimeAsync(10 * 60_000 + 1);
      expect(await responding).toMatchObject({ status: 'uncertain' });
      // Nothing waits on a person any more, so the turn is simply running again — with the reason said out loud.
      expect(h.adapter.status(h.host, h.getSession())).toMatchObject({ phase: 'busy', notice: expect.stringContaining('Open the terminal') });
      expect(h.adapter.interaction(h.host, h.getSession())).toBeUndefined();
      expect(await h.adapter.respond(h.host, h.getSession(), h.profile, { ...p.response, requestId: 'after-cleanup' })).toMatchObject({ status: 'uncertain' });
      await expect(h.adapter.extendInteraction(h.host, h.getSession(), h.profile, p.interaction.id)).rejects.toMatchObject({ code: 'NATIVE_INTERACTION_GONE' });
      vi.useRealTimers();
      await h.deliver({ hook_event_name: 'Stop', session_id: h.getSession().nativeSessionId });
      await waitFor(() => h.adapter.status(h.host, h.getSession()).phase === 'idle' ? true : undefined);
      expect(h.adapter.status(h.host, h.getSession()).phase).toBe('idle');
      expect(await h.adapter.respond(h.host, h.getSession(), h.profile, p.response)).toMatchObject({ status: 'uncertain' });
    } finally { vi.useRealTimers(); }
  });

  it.each(['Stop', 'StopFailure'])('%s with a request nobody answered clears its card for good and lets the CLI ask in its own dialog', async event => {
    const h = await start();
    const p = await permission(h, `unanswered-${event}`);
    await h.deliver({ hook_event_name: event, session_id: h.getSession().nativeSessionId });
    // Not denied on the reader's behalf: the CLI is released to ask natively.
    expect(await p.hook).toEqual({});
    await waitFor(() => h.adapter.status(h.host, h.getSession()).phase === 'idle' ? true : undefined);
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(h.adapter.status(h.host, h.getSession())).toMatchObject({ phase: 'idle' });
    expect(h.adapter.status(h.host, h.getSession()).interaction).toBeUndefined();
  });

  it('lets the CLI ask natively when the server closes with a request open', async () => {
    const h = await start();
    const p = await permission(h, 'closing');
    await h.adapter.close();
    expect(await p.hook).toEqual({});
  });

  it.each(['Stop', 'StopFailure'])('lets %s finish an idle turn without inventing an approval acknowledgement', async event => {
    const h = await start();
    const p = await permission(h, `stopping-${event}`);
    const responding = h.adapter.respond(h.host, h.getSession(), h.profile, p.response);
    await p.hook;
    await h.deliver({ hook_event_name: event, session_id: h.getSession().nativeSessionId });
    await waitFor(() => h.adapter.status(h.host, h.getSession()).phase === 'idle' ? true : undefined);
    expect(await responding).toMatchObject({ status: 'uncertain' });
    await confirm(h, `stopping-${event}`, p.toolInput);
    expect(h.adapter.status(h.host, h.getSession()).phase).toBe('idle');
    expect(await h.adapter.respond(h.host, h.getSession(), h.profile, p.response)).toMatchObject({ status: 'uncertain' });
  });

  it('settles a submitted response as uncertain on terminal exit and never revives it on a late hook', async () => {
    const h = await start();
    const p = await permission(h, 'exiting-plan');
    const responding = h.adapter.respond(h.host, h.getSession(), h.profile, p.response);
    await p.hook;
    await h.terminals.stop(h.getSession().terminalId!);
    expect(await responding).toMatchObject({ status: 'uncertain' });
    await confirm(h, 'exiting-plan', p.toolInput);
    expect(h.adapter.status(h.host, h.getSession()).phase).toBe('offline');
    expect(await h.adapter.respond(h.host, h.getSession(), h.profile, p.response)).toMatchObject({ status: 'uncertain' });
  });
});

describe('Claude following the permission mode its own CLI reports', () => {
  const startIdle = async (h: FakeHarness) => {
    await h.open();
    const before = h.store.patches.length;
    await h.deliverSessionStart('default');
    // The launch's own handshake reports the mode it was launched with: nothing moved, so nothing is
    // written — and the fence a queued message was accepted under must not move either.
    expect(h.store.patches.slice(before)).toEqual([]);
    expect(h.adapter.status(h.host, h.getSession()).phase).toBe('idle');
  };

  it('writes a known mode back to the record and moves the configuration revision', async () => {
    const h = await makeHarness();
    await startIdle(h);
    const messages = h.listen();
    const before = h.store.patches.length;

    await h.deliverSessionStart('plan');

    // The revision moves because the meaning moved: a message already queued under `default` must be
    // refused (`CONFIGURATION_CHANGED`) rather than dispatched under a mode the user has left.
    expect(h.store.patches.slice(before)).toEqual([{ approval: 'plan', configRevision: 5 }]);
    expect(h.adapter.status(h.host, h.getSession()).approval).toBe('plan');
    // A client that keeps its own copy of the record has to be told, not left showing the old mode.
    expect(messages.find(message => message.type === 'session')).toMatchObject({ type: 'session', session: { approval: 'plan' } });
  });

  it('adopts the mode a submitted prompt reports as well', async () => {
    const h = await makeHarness();
    await startIdle(h);
    const before = h.store.patches.length;

    await h.deliver({ hook_event_name: 'UserPromptSubmit', session_id: h.getSession().nativeSessionId, permission_mode: 'acceptEdits', prompt: 'hello' });

    expect(h.store.patches.slice(before)).toEqual([{ approval: 'acceptEdits', configRevision: 5 }]);
  });

  it('keeps pending permission intent across old hooks and a cold runtime, and applies it once idle', async () => {
    const hot = await makeHarness();
    await startIdle(hot);
    await hot.deliver({ hook_event_name: 'UserPromptSubmit', session_id: hot.getSession().nativeSessionId, permission_mode: 'default', prompt: 'work' });
    await commitPick(hot, { approval: 'plan' });
    await hot.deliver({ hook_event_name: 'PostToolUse', session_id: hot.getSession().nativeSessionId, permission_mode: 'default', tool_name: 'Bash', tool_use_id: 'old-tool' });
    expect(hot.getSession()).toMatchObject({ approval: 'plan', configPending: true });
    expect(hot.launches).toHaveLength(1);
    await hot.deliver({ hook_event_name: 'Stop', session_id: hot.getSession().nativeSessionId, permission_mode: 'default' });
    await waitFor(() => hot.launches.length === 2 && !hot.getSession().configPending ? true : undefined);
    expect(flagValue(hot.launches.at(-1)!.args, '--permission-mode')).toBe('plan');
    await hot.deliverSessionStart('plan');
    const stops = hot.terminals.stopped.length;
    await commitPick(hot, { approval: 'plan' });
    expect(hot.launches).toHaveLength(2);
    expect(hot.terminals.stopped).toHaveLength(stops);

    const cold = await makeHarness();
    await appendRows(cold, humanRow('p-cold'));
    cold.store.update({ approval: 'plan', configPending: true });
    await cold.attachColdRuntime('busy');
    await appendRows(cold, durationRow());
    await waitFor(() => cold.launches.length === 1 && !cold.getSession().configPending ? true : undefined);
    expect(flagValue(cold.launches[0]!.args, '--permission-mode')).toBe('plan');
  });

  it('returns a question\'s PreToolUse hook at once and holds the card on its PermissionRequest hook', async () => {
    const h = await makeHarness();
    await startIdle(h);
    const sessionId = h.getSession().nativeSessionId;
    const toolInput = {
      questions: [{
        question: 'Continue?',
        options: [
          { label: 'Yes', description: 'Proceed with the current plan', preview: '┌──────────┐\n│ Compact  │\n└──────────┘' },
          { label: 'No', description: 'Keep editing before running' },
        ],
      }],
    };
    // Claude Code writes the rows in front of a tool call once its PreToolUse hooks have returned: a hook held for a person hides them.
    expect(await h.deliver({ hook_event_name: 'PreToolUse', session_id: sessionId, tool_name: 'AskUserQuestion', tool_use_id: 'ask-1', tool_input: toolInput })).toEqual({});
    expect(h.adapter.status(h.host, h.getSession()).interaction).toBeUndefined();
    const hook = h.deliver({ hook_event_name: 'PermissionRequest', session_id: sessionId, tool_name: 'AskUserQuestion', tool_input: toolInput });
    const card = await waitFor(() => h.adapter.status(h.host, h.getSession()).interaction);
    expect(card).toMatchObject({
      kind: 'question',
      requestId: 'ask-1',
      options: [
        { label: 'Yes', description: 'Proceed with the current plan', preview: '┌──────────┐\n│ Compact  │\n└──────────┘' },
        { label: 'No', description: 'Keep editing before running' },
      ],
    });
    await h.adapter.respond(h.host, h.getSession(), h.profile, { interactionId: card.id, revision: card.revision, requestId: 'web-1', action: 'answer', selectedIds: [card.options[1]!.id] });
    expect(await hook).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedInput: { ...toolInput, answers: { 'Continue?': 'No' } } } } });
  });

  it('recovers a live question from the current turn when its PreToolUse was lost', async () => {
    const h = await makeHarness();
    await startIdle(h);
    const sessionId = h.getSession().nativeSessionId;
    const options = [{ label: 'Alpha' }, { label: 'Beta' }];
    const toolInput = { questions: [{ question: 'Which items?', options, multiSelect: true }, { question: 'Which comes first?', options }] };
    const call = (id: string) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'AskUserQuestion', input: toolInput }] } });
    await appendRows(h, humanRow('p-old'));
    await h.deliver({ hook_event_name: 'PreToolUse', session_id: sessionId, prompt_id: 'p-old', tool_name: 'AskUserQuestion', tool_use_id: 'old-question', tool_input: toolInput });
    await appendRows(h, call('old-question'), durationRow(), humanRow('p-current'));
    // PermissionRequest can arrive before Claude flushes the tool row and does not supply its id.
    const hook = h.deliver({ hook_event_name: 'PermissionRequest', session_id: sessionId, prompt_id: 'p-current', tool_name: 'AskUserQuestion', tool_input: toolInput });
    await appendRows(h, call('current-question'));
    const card = await waitFor(() => h.adapter.interaction(h.host, h.getSession()));
    expect(card).toMatchObject({ transport: 'protocol', requestId: 'current-question' });
    const first = await h.adapter.respond(h.host, h.getSession(), h.profile, {
      interactionId: card.id, revision: card.revision, requestId: 'web-1', action: 'answer', selectedIds: card.options.map(option => option.id),
    });
    expect(first.status).toBe('advanced');
    const next = first.interaction!;
    const terminalId = h.getSession().terminalId!;
    const wizard = await readFile(new URL('./fixtures/screens/2.1.332/question-multi.txt', import.meta.url), 'utf8');
    h.terminals.screens.set(terminalId, wizard);
    const answer = h.adapter.respond(h.host, h.getSession(), h.profile, {
      interactionId: next.id, revision: next.revision, requestId: 'web-2', action: 'answer', selectedIds: [next.options[0]!.id],
    });
    const answered = { ...toolInput, answers: { 'Which items?': 'Alpha, Beta', 'Which comes first?': 'Alpha' } };
    expect(await hook).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedInput: answered } } });
    await h.deliver({ hook_event_name: 'PostToolUse', session_id: sessionId, prompt_id: 'p-current', tool_name: 'AskUserQuestion', tool_use_id: 'current-question', tool_input: answered, tool_response: 'answered' });
    expect((await answer).status).toBe('completed');
    // The Hook confirms before the tool result appears in the transcript. Re-reading the old wizard must not reopen it.
    const runtime = (h.adapter as unknown as {
      runtimes: Map<string, {
        afterScreenAnswer(screen: string, terminal: Awaited<ReturnType<typeof h.terminals.get>>): unknown;
        refreshScreenState(): Promise<void>;
        screenDialogTask?: Promise<void>;
      }>;
    }).runtimes.get(h.getSession().id)!;
    expect(runtime.afterScreenAnswer(wizard, await h.terminals.get(terminalId))).toBeUndefined();
    expect(h.adapter.status(h.host, h.getSession()).phase).toBe('busy');
    while (runtime.screenDialogTask) await runtime.screenDialogTask;
    await runtime.refreshScreenState();
    expect(h.adapter.status(h.host, h.getSession()).phase).toBe('busy');
    expect(h.adapter.status(h.host, h.getSession()).requiredAction).toBeUndefined();
  });

  it('refuses an ambiguous question id and only matches announcements from the requesting agent', async () => {
    const h = await makeHarness();
    await startIdle(h);
    const payload = {
      session_id: h.getSession().nativeSessionId, tool_name: 'AskUserQuestion',
      tool_input: { questions: [{ question: 'Continue?', options: [{ label: 'Yes' }, { label: 'No' }] }] },
    };
    await h.deliver({ ...payload, hook_event_name: 'PreToolUse', tool_use_id: 'main-one' });
    await h.deliver({ ...payload, hook_event_name: 'PreToolUse', tool_use_id: 'main-two' });
    await h.deliver({ ...payload, hook_event_name: 'PreToolUse', tool_use_id: 'child-one', agent_id: 'child' });
    expect(await h.deliver({ ...payload, hook_event_name: 'PermissionRequest' })).toEqual({});

    await h.deliver({ ...payload, hook_event_name: 'PostToolUseFailure', tool_use_id: 'main-two' });
    const hook = h.deliver({ ...payload, hook_event_name: 'PermissionRequest' });
    expect(await waitFor(() => h.adapter.interaction(h.host, h.getSession()))).toMatchObject({ requestId: 'main-one' });
    await h.deliver({ session_id: payload.session_id, hook_event_name: 'SessionEnd' });
    expect(await hook).toEqual({});
  });

  it('keeps a permission request answerable for as long as the CLI waits, and leaves 延长 as a no-op', async () => {
    const h = await makeHarness();
    await startIdle(h);
    const hook = h.deliver({ hook_event_name: 'PermissionRequest', session_id: h.getSession().nativeSessionId, tool_name: 'Bash', tool_input: { command: 'ls' }, tool_use_id: 'tool-1' });
    const opened = await waitFor(() => h.adapter.status(h.host, h.getSession()).interaction);
    expect(opened.expiresAt).toBeUndefined();
    expect(opened.extendableUntil).toBeUndefined();

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
      expect(await Promise.race([hook, Promise.resolve('waiting')])).toBe('waiting');
    } finally { vi.useRealTimers(); }
    expect(h.adapter.status(h.host, h.getSession())).toMatchObject({ phase: 'attention', interaction: { id: opened.id } });
    expect(await h.adapter.extendInteraction(h.host, h.getSession(), h.profile, opened.id)).toEqual(opened);

    void h.adapter.respond(h.host, h.getSession(), h.profile, { interactionId: opened.id, revision: opened.revision, requestId: 'web-1', action: 'deny' });
    await hook;
  });

  it('ignores a mode label this backend cannot send back', async () => {
    const h = await makeHarness();
    await startIdle(h);
    const before = h.store.patches.length;

    await h.deliverSessionStart('delegate');

    // `--permission-mode` is validated on the way out, so a mode from a newer CLI must never reach
    // the record: the next launch would fail on it.
    expect(h.store.patches.slice(before)).toEqual([]);
    expect(h.adapter.status(h.host, h.getSession()).approval).toBe('default');
  });

  it('does not adopt while a configuration change is in flight', async () => {
    const h = await makeHarness();
    await startIdle(h);
    const hold = h.holdNextLaunch();
    await commitPick(h, { model: 'opus' });
    await hold.started;
    const before = h.store.patches.length;

    // The CLI being replaced still reports the mode it was launched with; adopting it here would
    // pin back the very value the user is moving away from.
    await h.deliverSessionStart('plan');

    expect(h.store.patches.slice(before)).toEqual([]);
    hold.release();
    await waitFor(() => (h.getSession().configPending === false ? true : undefined));
    expect(h.getSession()).toMatchObject({ approval: 'default', model: 'opus' });
  });

  it('carries an adopted mode into the next launch instead of the stale record', async () => {
    const h = await makeHarness();
    await startIdle(h);
    await h.deliverSessionStart('plan');

    // Only the model is asked for here; the approval is whatever the record says.
    await pick(h, { model: 'opus' });

    const args = h.launches.at(-1)!.args;
    // A reopened conversation is launched with `--resume`; the mode travels on that same command
    // line, which is the only way the workbench can put a resumed TUI into another mode.
    expect(flagValue(args, '--resume')).toBe(h.getSession().nativeSessionId);
    expect(flagValue(args, '--model')).toBe('opus');
    expect(flagValue(args, '--permission-mode')).toBe('plan');
  });
});
