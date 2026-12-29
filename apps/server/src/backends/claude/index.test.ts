import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createClaudeKit, createClaudeRoot, removeClaudeRoot, appendFile, readFile, rm, join, DatabaseSync, interaction, activityOfEvent, rowsOf, Journal, TranscriptIngest, CLAUDE_CONFIG_SETTLE_MS, ClaudeTranscriptSource, IDLE_STATUS, IDLE_SCREEN, waitFor, commitPick, pick, appendRows, humanRow, durationRow, rows, flagValue } from '../../../../../tests/helpers/claude-backend-harness.js';
import type { NativeBackendProfileConfig } from '../../../../../tests/helpers/claude-backend-harness.js';

let root = '';
const cleaning: Array<() => Promise<void>> = [];
const { makeHarness, collectCompatSignals, watchNativeId } = createClaudeKit({ getRoot: () => root, cleaning });

beforeAll(async () => { root = await createClaudeRoot(); });
afterEach(async () => { for (const clean of cleaning.splice(0)) await clean(); });
afterAll(async () => { await removeClaudeRoot(root); });

describe('Claude launch with an existing watcher', () => {
  it('starts once with a new id and reports startup to the rebound watcher', async () => {
    const h = await makeHarness({ savedTerminal: 'exited' });
    h.store.update({ nativeSessionId: undefined });
    const messages = watchNativeId(h);

    const opened = await h.open();

    expect(h.launches).toHaveLength(1);
    expect(opened.terminalId).toBeDefined();
    expect(h.getSession().nativeSessionId).toBe(opened.nativeSessionId);
    expect(flagValue(h.launches[0]!.args, '--session-id')).toBe(opened.nativeSessionId);
    expect(h.launches[0]!.args).not.toContain('--resume');
    expect(messages).toContainEqual(expect.objectContaining({ type: 'status', status: expect.objectContaining({ phase: 'starting' }) }));
  });

  it.each(['first launch', 'crash recovery'])('can retry %s after failing to create a terminal', async attempt => {
    const h = await makeHarness({ savedTerminal: 'exited' });
    const previousTerminalId = attempt === 'crash recovery' ? h.savedTerminalId : undefined;
    if (previousTerminalId) h.store.update({ terminalId: previousTerminalId, quickExitCount: 2 });
    else h.store.update({ nativeSessionId: undefined });
    watchNativeId(h);
    const launch = vi.spyOn(h.host, 'launchPty').mockRejectedValueOnce(new Error('Terminal unavailable'));

    await expect(h.open()).rejects.toThrow('Terminal unavailable');
    expect(h.getSession().nativeSessionId).toBeUndefined();
    expect(h.getSession().terminalId).toBe(previousTerminalId);

    const opened = await h.open();
    expect(launch).toHaveBeenCalledTimes(2);
    expect(h.launches).toHaveLength(1);
    expect(opened.terminalId).toBeDefined();
    expect(opened.terminalId).not.toBe(previousTerminalId);
    expect(flagValue(h.launches[0]!.args, '--session-id')).toBe(opened.nativeSessionId);
    expect(h.getSession().nativeSessionId).toBe(opened.nativeSessionId);
  });

  it('keeps a saved session id when its history is missing', async () => {
    const h = await makeHarness({ savedTerminal: 'exited' });
    const nativeSessionId = h.getSession().nativeSessionId;
    await rm(h.transcriptPath);
    watchNativeId(h);

    await expect(h.open()).rejects.toMatchObject({ code: 'CLAUDE_SESSION_NOT_FOUND' });
    expect(h.getSession().nativeSessionId).toBe(nativeSessionId);
    expect(h.launches).toHaveLength(0);
  });
});

describe('Claude transcript titles', () => {
  it('checks a provider title against the complete first prompt after the title stand-in is clipped', async () => {
    const h = await makeHarness();
    await h.open();
    const prompt = `${'A'.repeat(48)} 请总结这个中文项目`;
    const nativeSessionId = h.getSession().nativeSessionId;
    await appendFile(h.transcriptPath, `${JSON.stringify({
      type: 'user', uuid: 'first-user', timestamp: '2026-10-09T12:00:00.000Z',
      sessionId: nativeSessionId, message: { role: 'user', content: prompt },
    })}\n${JSON.stringify({ type: 'ai-title', aiTitle: 'Summarize Chinese project', sessionId: nativeSessionId })}\n`);

    await h.read();

    expect(h.getSession().title).toBe(`${'A'.repeat(48)}…`);
    expect(h.getSession().titleSource).toBe('prompt');
  });
});

// Every poll hands the runtime all of the transcript's steps. A long conversation must still reach the
// ledger once per response, not once per response per poll.
describe('Claude usage of a long transcript', () => {
  it('records each settled response once however often the transcript is polled', async () => {
    const h = await makeHarness();
    const responses = 600;
    const rows: Array<Record<string, unknown>> = [humanRow('p-long')];
    for (let index = 0; index < responses; index += 1) {
      rows.push({ type: 'assistant', message: { id: `msg_${index}`, role: 'assistant', content: [{ type: 'text', text: `part ${index}` }], usage: { output_tokens: 10 }, stop_reason: index === responses - 1 ? 'end_turn' : 'tool_use' } });
    }
    await appendRows(h, ...rows, durationRow());
    const recorded = vi.spyOn(h.host.stats!, 'recordUsage');
    await h.attachColdRuntime('idle');
    await waitFor(() => (recorded.mock.calls.length >= responses ? true : undefined));
    const settled = recorded.mock.calls.length;
    // Several 300ms polls of an unchanged file.
    await new Promise(resolve => setTimeout(resolve, 1_200));
    expect(recorded.mock.calls.length).toBe(settled);
    expect(new Set(recorded.mock.calls.map(call => call[2].stepId)).size).toBe(settled);
  });
});

// `started` only records that *this process* launched a TUI. A runtime rebuilt around a saved
// terminal is not started and yet the CLI behind it is running, so a change that trusted `started`
// was written to the record and never reached the process the user is actually talking to.
describe('Claude configure against a CLI this process did not launch', () => {
  it('restarts the CLI still running behind a saved terminal and launches it with the new model', async () => {
    const h = await makeHarness();
    await h.attachColdRuntime('idle');
    expect(h.launches).toHaveLength(0);

    const result = await pick(h, { model: 'opus' });

    // The still-running TUI has to go first: two Claudes on one transcript would both write it.
    expect(h.terminals.stopped).toContain(h.savedTerminalId);
    expect(flagValue(h.launches.at(-1)!.args, '--resume')).toBe(h.getSession().nativeSessionId);
    expect(flagValue(h.launches.at(-1)!.args, '--model')).toBe('opus');
    expect(result).toMatchObject({ model: 'opus' });
  });

  // Each relaunch is a stop and a `--resume`. Adjusting model, effort and Fast in a row must cost one,
  // with the last of them, and must not hold the picker while it happens.
  it('answers each pick at once and relaunches once, with the last pick, after they stop', async () => {
    const h = await makeHarness();
    await h.attachColdRuntime('idle');
    for (const model of ['opus', 'opus[effort=high]', 'opus[effort=low]']) {
      await commitPick(h, { model });
      expect(h.launches).toHaveLength(0);
    }
    expect(h.getSession().configPending).toBe(true);

    await waitFor(() => (h.launches.length ? true : undefined), CLAUDE_CONFIG_SETTLE_MS + 3_000);
    await waitFor(() => (h.getSession().configPending === false ? true : undefined));
    expect(h.launches).toHaveLength(1);
    expect(flagValue(h.launches[0]!.args, '--resume')).toBe(h.getSession().nativeSessionId);
    expect(flagValue(h.launches[0]!.args, '--effort')).toBe('low');
  });

  // A provider whose quota ran out is left for another that shares its config directory: the same
  // transcript is resumed, and only the endpoint and credential of the launch change.
  it('resumes the same conversation on another profile, and launches with that profile\'s endpoint', async () => {
    const h = await makeHarness();
    await h.attachColdRuntime('idle');
    const other: NativeBackendProfileConfig = { ...h.profile, id: 'relay', name: 'Relay', config: { ...h.profile.config, apiEndpoint: 'https://relay.example.test' } };
    expect(h.adapter.continuationKey(other)).toBe(h.adapter.continuationKey(h.profile));

    // The model stays: moving to the other profile alone has to relaunch.
    await pick(h, {}, other);

    expect(h.terminals.stopped).toContain(h.savedTerminalId);
    const launched = h.launches.at(-1)!;
    expect(flagValue(launched.args, '--resume')).toBe(h.getSession().nativeSessionId);
    const overlay = JSON.parse(await readFile(flagValue(launched.args, '--settings')!, 'utf8'));
    expect(overlay.env).toMatchObject({ ANTHROPIC_BASE_URL: 'https://relay.example.test' });
  });

  // "working" and "thinking" are ordinary words in a reply and in a path; only the status slot and
  // the interrupt hint may say a turn is running.
  it('reads a live terminal as idle when the transcript has no open turn, whatever the pane says', async () => {
    const screen = ['  ● Everything is working now.', '', '· Computing…', '', '─'.repeat(60), '❯ ', '─'.repeat(60), '    Opus 5 · ctx 30% · /tmp/working-copy', '  ⏵⏵ auto mode on'].join('\n') + '\n'.repeat(40);
    const h = await makeHarness({ screen });
    await appendRows(h, humanRow('p-done'), durationRow());
    await h.attachColdRuntime('idle');
  });

  // The CLI's own question dialog is a card only while a question it asked is waiting. The same menu on
  // the screen with no such call behind it (a suggested reply at the end of a turn) blocks nothing.
  describe('with a menu drawn on its screen', () => {
    const rule = '─'.repeat(100);
    const menu = [rule, ' ☐ Check', '', 'Shall I verify the long session from the logs?', '', '❯ 1. Yes, verify', '     Read the logs now.', '  2. Later', '     Ask again afterwards.', '  3. Type something.', rule, '  4. Chat about this', '', 'Enter to select · ↑/↓ to navigate · Esc to cancel'].join('\n');
    const call = (input: Record<string, unknown>, id = 'ask-1') => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'AskUserQuestion', input }], stop_reason: 'tool_use' } });
    const asked = { questions: [{ header: 'Check', question: 'Shall I verify the long session from the logs?', options: [{ label: 'Yes, verify' }, { label: 'Later' }] }] };

    const wizard = { questions: [
      { header: 'Colors', question: 'Which colors should we include?', multiSelect: true, options: [{ label: 'Red' }, { label: 'Blue' }] },
      { header: 'Size', question: 'Which size?', options: [{ label: 'Small' }, { label: 'Large' }] },
    ] };

    it('holds a reattached multi-question terminal at attention until its composer returns', async () => {
      const screen = await readFile(new URL('./fixtures/screens/2.1.332/question-multi.txt', import.meta.url), 'utf8');
      const h = await makeHarness({ screen });
      await appendRows(h, humanRow('p-open'), call(wizard));
      await h.attachColdRuntime('attention');
      expect(h.adapter.interaction(h.host, h.getSession())).toBeUndefined();
      const terminalId = h.savedTerminalId;
      h.terminals.screens.set(terminalId, 'Redrawing');
      const runtime = (h.adapter as unknown as { runtimes: Map<string, { refreshTerminalStatus(force: boolean): Promise<void> }> }).runtimes.get(h.getSession().id)!;
      await runtime.refreshTerminalStatus(true);
      expect(h.adapter.status(h.host, h.getSession()).phase).toBe('attention');
      h.terminals.screens.set(terminalId, IDLE_SCREEN);
      await runtime.refreshTerminalStatus(true);
      expect(h.adapter.status(h.host, h.getSession()).phase).toBe('busy');
      expect(h.control.keys).toEqual([]);
    });

    it('retires a multi-question wait once its tool returns even while the terminal is redrawing', async () => {
      const screen = await readFile(new URL('./fixtures/screens/2.1.332/question-multi.txt', import.meta.url), 'utf8');
      const h = await makeHarness({ screen });
      await appendRows(h, humanRow('p-open'), call(wizard));
      await h.attachColdRuntime('attention');
      const runtime = (h.adapter as unknown as {
        runtimes: Map<string, { refreshTerminalStatus(force: boolean): Promise<void>; refreshTranscript(): Promise<void> }>;
      }).runtimes.get(h.getSession().id)!;
      const status = () => h.adapter.status(h.host, h.getSession());
      const result = (id: string) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'answered' }] } });
      expect(status().requiredAction?.reason).toBe('terminal');

      h.terminals.screens.set(h.savedTerminalId, 'Redrawing');
      await runtime.refreshTerminalStatus(true);
      expect(status().phase).toBe('attention');
      await appendRows(h, result('ask-1'));
      await runtime.refreshTranscript();
      expect(status().phase).toBe('busy');
      expect(status().requiredAction).toBeUndefined();

      h.terminals.screens.set(h.savedTerminalId, screen);
      await runtime.refreshTerminalStatus(true);
      expect(status().phase).toBe('busy');
      expect(status().requiredAction).toBeUndefined();

      // A fresh call can draw the very same questions.
      await appendRows(h, call(wizard, 'ask-2'));
      await runtime.refreshTranscript();
      await runtime.refreshTerminalStatus(true);
      expect(status()).toMatchObject({ phase: 'attention', requiredAction: { reason: 'terminal' } });
      await appendRows(h, result('ask-2'), durationRow());
      await runtime.refreshTranscript();
      expect(status().phase).toBe('idle');
      expect(h.control.keys).toEqual([]);
    });

    it('shows nothing for a menu after a finished turn', async () => {
      const h = await makeHarness({ screen: menu });
      await appendRows(h, humanRow('p-done'), { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Shall I verify the long session from the logs?' }], stop_reason: 'end_turn' } }, durationRow());
      await h.attachColdRuntime('idle');
      expect(h.adapter.status(h.host, h.getSession()).interaction).toBeUndefined();
    });

    it('shows nothing for a menu during a turn when the question was never asked through the tool', async () => {
      const h = await makeHarness({ screen: menu });
      await appendRows(h, humanRow('p-open'), call({ questions: [{ question: 'Something else?', options: [{ label: 'A' }, { label: 'B' }] }] }));
      await h.attachColdRuntime('busy');
      expect(h.adapter.status(h.host, h.getSession()).interaction).toBeUndefined();
    });

    it('lifts the menu while the question it shows is an open AskUserQuestion call, and drops it once the call returns', async () => {
      const h = await makeHarness({ screen: menu });
      await appendRows(h, humanRow('p-open'), call(asked));
      await h.attachColdRuntime('attention');
      expect(h.adapter.status(h.host, h.getSession()).interaction).toMatchObject({ kind: 'question', title: 'Check', options: [{ label: 'Yes, verify' }, { label: 'Later' }] });
      h.terminals.screens.set(h.savedTerminalId, 'Redrawing');
      await appendRows(h, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'ask-1', content: 'answered' }] } });
      await waitFor(() => (h.adapter.status(h.host, h.getSession()).interaction === undefined ? true : undefined));
      expect(h.adapter.status(h.host, h.getSession()).phase).toBe('busy');
    });
  });

  it('keeps the change in the record when the saved terminal has exited', async () => {
    const h = await makeHarness({ savedTerminal: 'exited' });
    await h.attachColdRuntime('offline');

    const result = await h.adapter.configure(h.host, h.getSession(), h.profile, { model: 'opus' });

    // Nothing can be shown to the CLI, so the intent waits for the next start/send — and nothing is
    // launched behind the user's back either.
    expect(result).toEqual({ model: 'opus' });
    expect(h.launches).toHaveLength(0);
    expect(h.terminals.stopped).toEqual([]);
  });

  // The other half of "the change takes effect": the record it waits in has to be what the next start
  // reads. A change that only reached the picker would look identical here and be lost at launch.
  it('carries a change recorded while nothing was running into the next start', async () => {
    const h = await makeHarness({ savedTerminal: 'exited' });
    const recorded = await h.adapter.configure(h.host, h.getSession(), h.profile, { model: 'opus', approval: 'plan' });
    h.store.update({ model: recorded.model, approval: recorded.approval });

    await h.open();

    expect(flagValue(h.launches.at(-1)!.args, '--model')).toBe('opus');
    expect(flagValue(h.launches.at(-1)!.args, '--permission-mode')).toBe('plan');
  });

  // A turn in flight keeps the settings it started with. Relaunching the CLI would kill the turn, so
  // the change is *recorded* instead: the next launch reads the record, which is exactly what the
  // reader asked for by moving the picker mid-turn. Refusing would leave them with a dead control.
  it('records a change asked for mid-turn instead of refusing it', async () => {
    const h = await makeHarness({ screen: IDLE_SCREEN.replace(IDLE_STATUS, '✽ Computing…') });
    await appendRows(h, humanRow('p-running'));
    await h.attachColdRuntime('busy');

    const result = await h.adapter.configure(h.host, h.getSession(), h.profile, { model: 'opus', approval: 'plan' });

    expect(result).toEqual({ model: 'opus', approval: 'plan', configPending: true });
    expect(h.getSession().configPending).toBeUndefined();
    h.store.update(result);
    await expect(h.open({ takeover: true })).rejects.toMatchObject({ code: 'CLI_BUSY' });
    expect(h.launches).toHaveLength(0);
    expect(h.terminals.stopped).toEqual([]);
  });

  // The cold-start window is the same story one step earlier: the runtime knows a terminal exists but
  // has not confirmed what it is doing, so the change waits for the next launch as well.
  it('records a change asked for while the saved terminal is still reconnecting', async () => {
    const h = await makeHarness();
    h.adapter.subscribe(h.host, h.getSession(), h.profile, () => undefined);

    const result = await h.adapter.configure(h.host, h.getSession(), h.profile, { model: 'opus' });

    expect(result).toEqual({ model: 'opus', configPending: true });
    expect(h.getSession().configPending).toBeUndefined();
    expect(h.terminals.stopped).toEqual([]);
  });
});

// A CLI that dies right after it starts will die the same way on the next `--resume`: the saved
// conversation, not the process, is what it chokes on. After two such exits the third launch starts afresh.
describe('Claude resume after the CLI exited', () => {
  // A conversation reopened by a send: the poll that was looking at the exited terminal finishes after the new CLI is
  // launched. Taking its answer would mark the live CLI gone, and the reader then ends each step it writes as interrupted.
  it('does not take an inspection of the replaced terminal as the exit of the new CLI', async () => {
    const h = await makeHarness();
    await h.attachColdRuntime('idle');
    await h.terminals.stop(h.savedTerminalId);
    const runtime = (h.adapter as unknown as { runtimes: Map<string, { refreshTerminalStatus(): Promise<void>; exitedAt?: string }> }).runtimes.get(h.getSession().id)!;
    await runtime.refreshTerminalStatus();
    expect(h.adapter.status(h.host, h.getSession()).phase).toBe('offline');

    const hold = h.holdNextLaunch();
    const opening = h.open({ takeover: true });
    await hold.started;
    await runtime.refreshTerminalStatus();
    hold.release();
    const opened = await opening;

    expect(opened.terminalId).not.toBe(h.savedTerminalId);
    expect(runtime.exitedAt).toBeUndefined();
    expect(h.adapter.status(h.host, h.getSession()).phase).not.toBe('offline');
  });
});

describe('Claude crash protection', () => {
  it('starts without --resume after two quick exits, keeps the old id, and says why', async () => {
    const h = await makeHarness();
    const oldId = h.getSession().nativeSessionId!;
    for (const attempt of [1, 2]) {
      await h.open();
      expect(flagValue(h.launches.at(-1)!.args, '--resume')).toBe(oldId);
      await h.terminals.stop(h.getSession().terminalId!);
      expect(h.getSession().quickExitCount).toBe(attempt);
      const runtime = (h.adapter as unknown as { runtimes: Map<string, { refreshTerminalStatus(): Promise<void> }> }).runtimes.get(h.getSession().id)!;
      await runtime.refreshTerminalStatus();
      const notice = h.adapter.status(h.host, h.getSession()).notice;
      if (attempt === 2) expect(notice).toMatch(/连续/);
      else expect(notice).toBeUndefined();
    }

    watchNativeId(h);
    await h.open();
    const args = h.launches.at(-1)!.args;
    const fresh = h.getSession();
    expect(h.launches).toHaveLength(3);
    expect(args).not.toContain('--resume');
    expect(flagValue(args, '--session-id')).toBe(fresh.nativeSessionId);
    expect(fresh.nativeSessionId).not.toBe(oldId);
    expect(fresh.previousNativeSessionIds).toEqual([oldId]);
    expect(fresh.quickExitCount).toBe(0);
    expect(h.adapter.status(h.host, fresh).notice).toMatch(/全新/);
  });

  it('forgets earlier quick exits once a launch survives the window', async () => {
    const h = await makeHarness();
    await h.open();
    await h.terminals.stop(h.getSession().terminalId!);
    expect(h.getSession().quickExitCount).toBe(1);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await h.open();
      vi.setSystemTime(Date.now() + 31_000);
      await h.terminals.stop(h.getSession().terminalId!);
    } finally { vi.useRealTimers(); }
    expect(h.getSession().quickExitCount).toBe(0);
  });
});

describe('Claude transcript reads', () => {
  it('clears the compaction status whichever reader reaches its boundary first', async () => {
    const h = await makeHarness();
    const database = new DatabaseSync(':memory:');
    const journal = new Journal(database);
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
    cleaning.push(async () => { ingest.close(); database.close(); });
    await h.open();
    await h.deliverSessionStart('default');
    await appendRows(h, humanRow('p-before-compact'), durationRow());
    await h.deliver({ hook_event_name: 'PreCompact', session_id: h.getSession().nativeSessionId, trigger: 'manual' });
    const status = () => h.adapter.status(h.host, h.getSession());
    const compactions = () => rowsOf(journal, id).flatMap(row => activityOfEvent(row.payload) ?? []).filter(activity => activity.kind === 'compaction');
    expect(status().activity?.compacting).toBe(true);
    expect(compactions().map(activity => activity.status)).toEqual(['running']);
    const started = compactions()[0]!;

    await h.read();
    await appendRows(h, { type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'manual' } });
    await ingest.drain(id);
    expect(compactions().map(activity => [activity.id, activity.status])).toEqual([[started.id, 'running'], [started.id, 'completed']]);
    expect(status().activity?.compacting ?? false).toBe(false);

    // With no timeline follower, the runtime may be the only reader notified of the next boundary.
    await h.read();
    await h.deliver({ hook_event_name: 'PreCompact', session_id: h.getSession().nativeSessionId, trigger: 'manual' });
    const second = compactions().at(-1)!;
    expect(second.status).toBe('running');
    expect(second.id).not.toBe(started.id);
    await appendRows(h, { type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'manual' } });
    await h.read();
    expect(compactions().at(-1)).toMatchObject({ id: second.id, status: 'completed' });
    expect(status().activity?.compacting ?? false).toBe(false);

    // The asynchronous hook can be catching up while the CLI writes its boundary.
    const compactionHooked = ClaudeTranscriptSource.prototype.compactionHooked;
    const duringHook = vi.spyOn(ClaudeTranscriptSource.prototype, 'compactionHooked').mockImplementationOnce(async function (this: ClaudeTranscriptSource, ...args) {
      const writtenAt = Date.now();
      await appendRows(h, {
        type: 'system', subtype: 'compact_boundary', uuid: 'boundary-during-hook',
        timestamp: new Date(writtenAt).toISOString(), compactMetadata: { trigger: 'manual' },
      });
      await waitFor(() => Date.now() > writtenAt ? true : undefined);
      return compactionHooked.apply(this, args);
    });
    try {
      await h.deliver({ hook_event_name: 'PreCompact', session_id: h.getSession().nativeSessionId, prompt_id: 'manual-command-prompt', trigger: 'manual' });
      expect(duringHook).toHaveBeenCalled();
      expect(compactions().at(-1)).toMatchObject({ id: 'claude:compaction:boundary-during-hook', status: 'completed' });
      expect(status().phase).toBe('idle');
      expect(status().activity?.compacting ?? false).toBe(false);
      expect(ingest.activities(id)?.live()).toEqual([]);
    } finally {
      duringHook.mockRestore();
    }

    // A StopFailure with no JSONL end still settles the activity in the same ledger.
    await h.deliver({ hook_event_name: 'PreCompact', session_id: h.getSession().nativeSessionId, trigger: 'manual' });
    const failed = compactions().at(-1)!;
    await h.deliver({ hook_event_name: 'StopFailure', session_id: h.getSession().nativeSessionId, last_assistant_message: 'compaction failed' });
    await waitFor(() => ingest.activities(id)?.get(failed.id)?.status === 'failed' ? true : undefined);
    expect(status().phase).toBe('idle');
    expect(status().activity?.compacting ?? false).toBe(false);

  });

  it('gives a foreground caller a tail read that starts after the one in flight', async () => {
    const h = await makeHarness();
    await h.open();
    const transcript = h.host.transcript!;
    const calls: string[] = [];
    const real = transcript.pullMainTail!.bind(transcript);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const source = await transcript.withSource(h.getSession().id, source => source);
    const pull = source!.pullMainTail!.bind(source);
    source!.pullMainTail = async (...args) => { calls.push('start'); if (calls.length === 1) await gate; await pull(...args); calls.push('end'); };
    const poll = real(h.getSession().id);
    await waitFor(() => calls.length > 0 ? true : undefined);
    // A Stop hook is posted before the last row is flushed: the read already under way may have started too early for it.
    const needed = real(h.getSession().id);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(calls).toEqual(['start']);
    release();
    await Promise.all([poll, needed]);
    expect(calls.slice(0, 4)).toEqual(['start', 'end', 'start', 'end']);
  });
});
