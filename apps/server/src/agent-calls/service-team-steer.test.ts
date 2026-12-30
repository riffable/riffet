import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentMember } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import { SESSION_TITLE_LIMIT } from '../session-title.js';
import { AgentCallService } from './service.js';
import { seedNativeRun, seedRun } from '../store/testing.js';
import { harness, text, DROID } from '../../../../tests/helpers/agent-calls-harness.js';

let open: ReturnType<typeof harness> | undefined;
afterEach(() => { open?.service.close(); open = undefined; vi.useRealTimers(); });

describe('AgentCallService', () => {
  it('calls team members with explicit @mention even without 调度, routes project scope, blocks self-call and enforces autonomous calls by 调度', async () => {
    const members: AgentMember[] = [];
    const h = open = harness(members);
    const releaseProject = h.store.createProject('/tmp/arch-agent', 'ArchAgent');
    const now = new Date().toISOString();
    const baseCaps = { workspace: true, orchestrate: false, delegations: false, workbenchAdmin: false };
    members.push(
      { id: 'default', name: '个人助理', scope: { kind: 'global' }, projectId: h.project.id, capabilities: { ...baseCaps, orchestrate: true }, memory: { consolidation: true }, budget: { dailyRuns: 24 }, createdAt: now, updatedAt: now },
      { id: 'release', name: 'ArchAgent 发版', description: '负责发版与打包', scope: { kind: 'project', projectIds: [releaseProject.id] }, projectId: releaseProject.id, target: { backendId: 'codex', profileId: 'work', model: 'gpt-5.5[effort=high]' }, capabilities: { ...baseCaps, workspace: false }, memory: { consolidation: true }, budget: { dailyRuns: 24 }, createdAt: now, updatedAt: now },
      { id: 'finance', name: '投资理财', scope: { kind: 'personal' }, projectId: h.project.id, capabilities: { ...baseCaps, orchestrate: false }, memory: { consolidation: true }, budget: { dailyRuns: 24 }, createdAt: now, updatedAt: now },
    );

    // A member without 调度 (`orchestrate`) cannot call another member without explicit `@`.
    const financeNoMention = h.caller(undefined, 'finance');
    await expect(h.service.agentCall(financeNoMention, { agent: 'member/release', prompt: 'status', wait: 0 })).rejects.toMatchObject({ code: 'AGENT_NOT_ALLOWED' });

    // Explicit user `@member` authorizes the call even when the caller member has no 调度.
    const financeMentioned = h.caller([{ backendId: 'codex', memberId: 'release', label: 'ArchAgent 发版' }], 'finance');
    const call = await h.service.agentCall(financeMentioned, { agent: 'member/release', prompt: '发版状态如何', wait: 0 });
    expect(call).toMatchObject({ agent: 'ArchAgent 发版', state: 'working' });
    const calledSession = h.store.getSession(call.call);
    expect(calledSession).toMatchObject({
      projectId: releaseProject.id,
      agentMemberId: 'release',
      backendProfileId: 'work',
      model: 'gpt-5.5[effort=high]',
      origin: { kind: 'call', sessionId: financeMentioned.id },
    });
    expect(h.service.list(financeMentioned.id)[0]).toMatchObject({ memberId: 'release', memberName: 'ArchAgent 发版' });
    // Calling a team member with consult passes authorized caller provenance and read-only constraint, without boilerplate.
    const releaseFirstPrompt = h.store.listRuns(call.call)[0]!.prompt;
    expect(releaseFirstPrompt).toBe('[Riffet Call] Authorized call from team member "投资理财". Read-only consultation; do not modify files.\n\n发版状态如何');
    // @member mention note stays concise (routing + description + consult-only capability).
    const mentionRun = h.store.listRuns(financeMentioned.id)[0]!;
    const renderedMention = await h.service.render(mentionRun, mentionRun.native!.input);
    expect(renderedMention.text).toContain('- ArchAgent 发版: agent="member/release" (负责发版与打包; consult only)');
    // Project member without `workspace` capability rejects `work` mode.
    await expect(h.service.agentCall(financeMentioned, { agent: 'member/release', prompt: '改文件', mode: 'work', wait: 0 })).rejects.toMatchObject({ code: 'WORKSPACE_DISABLED' });

    // A member with 调度 lists peers (excluding itself) and can call autonomously, but never itself.
    const chief = h.caller(undefined, 'default');
    const listed = await h.service.agentList(chief);
    const listedAgents = (listed.agents as Array<{ agent: string }>).map(item => item.agent);
    expect(listedAgents).toContain('member/release');
    expect(listedAgents).toContain('member/finance');
    expect(listedAgents).not.toContain('member/default');
    await expect(h.service.agentCall(chief, { agent: 'member/default', prompt: 'self', wait: 0 })).rejects.toMatchObject({ code: 'AGENT_NOT_ALLOWED' });
  });

  it('runs consult and default work calls in the caller project without requiring consultPermission or a git worktree', async () => {
    const h = open = harness();
    const caller = h.caller([{ backendId: DROID.backendId }]);
    const listed = await h.service.agentList(caller);
    expect((listed.agents as Array<{ modes: string[] }>)[0]!.modes).toEqual(['consult', 'work']);

    const consult = await h.service.agentCall(caller, { agent: DROID.backendId, prompt: 'hello', wait: 0 });
    const consultSession = h.store.getSession(consult.call);
    expect(consultSession.projectId).toBe(h.project.id);
    expect(consultSession.approval).toBeUndefined();

    const work = await h.service.agentCall(caller, { agent: DROID.backendId, prompt: 'edit files', mode: 'work', wait: 0 });
    const workSession = h.store.getSession(work.call);
    expect(workSession.projectId).toBe(h.project.id);

    await expect(h.service.agentCall(caller, { agent: DROID.backendId, prompt: 'hello', mode: 'consult', worktree: true, wait: 0 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(h.service.agentCall(caller, { agent: DROID.backendId, prompt: 'isolated edit', mode: 'work', worktree: true, wait: 0 })).rejects.toMatchObject({ code: 'NO_WORKTREE' });
  });

  it('keeps accepting calls and follow-ups in one caller turn while an unconfirmed send only blocks its own conversation', async () => {
    const h = open = harness();
    const caller = h.caller([{ backendId: 'codex' }]);
    const own = h.store.acceptNativeRun(caller.id, crypto.randomUUID(), text('review'), { mode: 'default' });
    h.start(own);
    const start = () => h.service.agentCall(caller, { agent: 'codex', prompt: 'review', wait: 0 });
    const follow = (call: string) => h.service.agentCall(caller, { call, prompt: 'follow up', wait: 0 });
    const previous = await start();
    h.finish(h.store.listRuns(previous.call)[0]!, 'Done.');
    h.store.updateSession(previous.call, { state: 'idle' });

    await h.service.consultFor(caller.id, { backendId: 'codex' }, 'Check', 'Verify the work');
    const calls = await Promise.all(Array.from({ length: 9 }, start));
    expect(new Set(calls.map(item => item.call)).size).toBe(9);
    h.store.updateSession(calls[1]!.call, { state: 'waiting' });
    const interrupted = h.store.listRuns(calls[0]!.call)[0]!;
    seedNativeRun(h.store, interrupted.id, ['queued'], { delivery: 'uncertain', stage: 'confirmation' }, { state: 'interrupted' });
    h.store.updateSession(calls[0]!.call, { state: 'idle' });
    await expect(h.service.agentStop(caller, { call: calls[0]!.call })).rejects.toMatchObject({ code: 'NATIVE_STOP_UNCONFIRMED' });
    expect(h.interruptRun).not.toHaveBeenCalled();
    await expect(follow(calls[0]!.call)).rejects.toMatchObject({ code: 'CALL_BUSY' });

    for (let i = 0; i < 20; i++) {
      await follow(previous.call);
      h.finish(h.store.listRuns(previous.call).at(-1)!, 'Done.');
      h.store.updateSession(previous.call, { state: 'idle' });
    }
    const turns = h.service.list(caller.id).find(item => item.id === previous.call)!.turns;
    expect(turns).toHaveLength(21);
    expect(turns.every(turn => turn.callerRunId === own.id)).toBe(true);
    expect(h.store.getRun(interrupted.id)).toMatchObject({ state: 'interrupted', native: { delivery: 'uncertain' } });
    expect(h.store.listRuns(calls[0]!.call)).toHaveLength(1);
  });

  it('distinguishes unconfirmed delivery from busy session state on follow-up and allows resuming a cancelled idle call', async () => {
    const h = open = harness();
    const caller = h.caller([{ backendId: 'codex' }]);
    const { call } = await h.service.agentCall(caller, { agent: 'codex', prompt: 'first turn', wait: 0 });
    const first = h.store.listRuns(call)[0]!;
    h.start(first);
    await expect(h.service.agentStop(caller, { call })).resolves.toMatchObject({ state: 'cancelled' });

    // Busy/waiting session state with no unconfirmed run must not blame an unconfirmed message.
    h.store.updateSession(call, { state: 'running' });
    await expect(h.service.agentCall(caller, { call, prompt: 'retry', wait: 0 })).rejects.toMatchObject({
      code: 'CALL_BUSY',
      message: expect.not.stringContaining('unconfirmed'),
    });
    h.store.updateSession(call, { state: 'waiting' });
    await expect(h.service.agentCall(caller, { call, prompt: 'retry', wait: 0 })).rejects.toMatchObject({
      code: 'CALL_BUSY',
      message: expect.stringContaining('waiting for user input'),
    });

    // Once idle, a cancelled call can be followed up.
    h.store.updateSession(call, { state: 'idle' });
    const resumed = await h.service.agentCall(caller, { call, prompt: 'continue', wait: 0 });
    expect(resumed).toMatchObject({ call, state: 'working' });
    expect(h.store.listRuns(call)).toHaveLength(2);

    // An unconfirmed message still reports the delivery-status reason even when the session is idle.
    const second = h.store.listRuns(call)[1]!;
    seedNativeRun(h.store, second.id, ['queued'], { delivery: 'uncertain', stage: 'confirmation' }, { state: 'interrupted' });
    h.store.updateSession(call, { state: 'idle' });
    await expect(h.service.agentCall(caller, { call, prompt: 'again', wait: 0 })).rejects.toMatchObject({
      code: 'CALL_BUSY',
      message: expect.stringContaining('unconfirmed message'),
    });
  });

  it('names new call sessions from the raw prompt with prompt titleSource so title generation can upgrade them', async () => {
    const h = open = harness();
    const caller = h.caller([{ backendId: 'codex' }]);
    const prompt = '请接手继续推进移动端「【内容兴趣卡】增加收藏、转发功能」需求的调研、方案对齐与研发实现，确认现有代码状态与后续计划';
    const { call } = await h.service.agentCall(caller, { agent: 'codex', prompt, wait: 0 });
    const session = h.store.getSession(call);
    expect(session.title).toBe(`${prompt.slice(0, SESSION_TITLE_LIMIT)}…`);
    expect(session.titleSource).toBe('prompt');
    expect(h.store.firstUserMessage(session)).toBe(prompt);
  });

  it('targets waiting alerts at the callee, deduplicates across restarts, and withdraws them once handled', async () => {
    const h = open = harness();
    const caller = h.caller([{ backendId: 'codex' }]);
    // Seed a legacy unkeyed waiting alert that should be swept once reconciled.
    h.notices.add({ sessionId: caller.id, title: 'Old Call', body: 'Codex 在等你确认', source: 'agent' });
    h.notices.add({ sessionId: caller.id, title: 'Note', body: 'Ordinary notice', source: 'agent' });

    const { call } = await h.service.agentCall(caller, { agent: 'codex', prompt: 'review change', wait: 0 });
    const run = h.store.listRuns(call)[0]!;
    h.start(run);
    h.store.updateSession(call, { state: 'waiting' });

    await vi.waitFor(() => {
      const waiting = h.notices.listAll().filter(item => item.kind === 'waiting');
      expect(waiting).toHaveLength(1);
      expect(waiting[0]).toMatchObject({
        sessionId: call,
        senderName: 'Caller',
        title: 'review change',
        body: 'Codex 在等你确认',
        key: `call-waiting:${call}`,
        kind: 'waiting',
      });
    });
    expect(h.notices.listAll().map(item => item.body)).toEqual(['Codex 在等你确认', 'Ordinary notice']);

    // Mark the waiting notice read, then simulate a server restart while the callee is still waiting.
    const firstId = h.notices.listAll().find(item => item.kind === 'waiting')!.id;
    h.notices.markRead(firstId);
    h.service.close();
    const restarted = new AgentCallService(h.deps);
    try {
      await h.settle();
      const waiting = h.notices.listAll().filter(item => item.kind === 'waiting');
      expect(waiting).toHaveLength(1);
      expect(waiting[0]!.id).toBe(firstId);
      expect(waiting[0]!.readAt).toBeTruthy();

      // markSessionRead for normal messages must not accidentally consume waiting prompts unless asked.
      expect(h.notices.markSessionRead(caller.id)).toBe(1);
      expect(h.notices.listAll().find(item => item.body === 'Ordinary notice')?.readAt).toBeTruthy();

      // Leaving `waiting` (resumed -> finished) removes the waiting notice automatically.
      h.store.updateSession(call, { state: 'running' });
      await vi.waitFor(() => {
        expect(h.notices.listAll().filter(item => item.kind === 'waiting')).toHaveLength(0);
      });
      h.finish(run, 'Done');
      h.store.updateSession(call, { state: 'idle' });
      await h.settle();
      expect(h.notices.listAll().map(item => item.body)).toEqual(['Ordinary notice']);
    } finally {
      restarted.close();
    }
  });

  it('delivers the final answer when a non-agent_stop stopped call is continued by the user in its conversation, and ignores later chats after completion', async () => {
    const h = open = harness();
    const caller = h.caller([{ backendId: 'codex' }]);
    const { call } = await h.service.agentCall(caller, { agent: 'codex', prompt: 'review the diff', wait: 0 });
    const firstRun = h.store.listRuns(call)[0]!;
    h.start(firstRun);

    // User stops the call directly in the called conversation.
    seedNativeRun(h.store, firstRun.id, ['observed'], { delivery: 'cancelled', stage: 'interrupted' }, { state: 'interrupted' });
    h.store.updateSession(call, { state: 'idle' });
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));
    expect(h.messages[0]).toMatchObject({ commandId: `call-${firstRun.id}`, text: expect.stringContaining('stopped') });
    // Caller finishes handling the stop notice and goes idle again.
    seedRun(h.store, h.store.listRuns(caller.id).at(-1)!.id, { state: 'completed' });
    h.store.updateSession(caller.id, { state: 'idle' });

    // User continues the work in the original called conversation.
    const resumedRun = h.store.acceptNativeRun(call, crypto.randomUUID(), text('continue and summarize'), { mode: 'default' });
    h.start(resumedRun);
    expect(h.service.list(caller.id)[0]).toMatchObject({ id: call, state: 'working' });

    h.finish(resumedRun, 'Final continued answer.');
    h.store.updateSession(call, { state: 'idle' });
    await vi.waitFor(() => expect(h.messages).toHaveLength(2));
    expect(h.messages[1]).toMatchObject({
      sessionId: caller.id,
      commandId: `call-${firstRun.id}-r2`,
      text: expect.stringContaining('resumed in the original session and completed'),
    });
    expect(h.messages[1]!.text).toContain('Final continued answer.');
    expect(h.service.list(caller.id)[0]?.state).toBe('completed');

    // Subsequent user messages after a completed delivery stay private to the called conversation.
    seedRun(h.store, h.store.listRuns(caller.id).at(-1)!.id, { state: 'completed' });
    h.store.updateSession(caller.id, { state: 'idle' });
    const sideChat = h.store.acceptNativeRun(call, crypto.randomUUID(), text('one more private question'), { mode: 'default' });
    h.start(sideChat);
    h.finish(sideChat, 'Private reply.');
    h.store.updateSession(call, { state: 'idle' });
    await h.settle();
    expect(h.messages).toHaveLength(2);
  });

  it('delivers the final answer when a caller-stop propagated call is continued in the original conversation, but not after explicit agent_stop', async () => {
    const h = open = harness();
    const caller = h.caller([{ backendId: 'codex' }]);

    // Case 1: Caller turn cancelled (Esc) propagated stop -> user continues in original conversation -> delivered.
    const own = h.store.acceptNativeRun(caller.id, crypto.randomUUID(), text('ask codex'), { mode: 'default' });
    h.start(own);
    const waiting = h.service.agentCall(caller, { agent: 'codex', prompt: 'analyze', wait: 30 });
    const firstCallRun = await vi.waitFor(() => {
      const id = h.service.list(caller.id)[0]?.id;
      expect(id).toBeDefined();
      return h.store.listRuns(id!)[0]!;
    });
    h.start(firstCallRun);
    seedRun(h.store, own.id, { state: 'cancelled' });
    await expect(waiting).resolves.toMatchObject({ state: 'cancelled' });
    h.store.updateSession(caller.id, { state: 'idle' });

    const continued = h.store.acceptNativeRun(firstCallRun.sessionId, crypto.randomUUID(), text('keep going'), { mode: 'default' });
    h.start(continued);
    h.finish(continued, 'Recovered after caller stop.');
    h.store.updateSession(firstCallRun.sessionId, { state: 'idle' });
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));
    expect(h.messages[0]).toMatchObject({
      sessionId: caller.id,
      commandId: `call-${firstCallRun.id}-r2`,
      text: expect.stringContaining('Recovered after caller stop.'),
    });
    seedRun(h.store, h.store.listRuns(caller.id).at(-1)!.id, { state: 'completed' });
    h.store.updateSession(caller.id, { state: 'idle' });

    // Case 2: Caller explicitly abandoned the call with `agent_stop` -> user follow-up does not auto-deliver.
    const second = await h.service.agentCall(caller, { agent: 'codex', prompt: 'abandoned task', wait: 0 });
    const secondRun = h.store.listRuns(second.call)[0]!;
    h.start(secondRun);
    await expect(h.service.agentStop(caller, { call: second.call })).resolves.toMatchObject({ state: 'cancelled' });
    const userAfterStop = h.store.acceptNativeRun(second.call, crypto.randomUUID(), text('finish anyway'), { mode: 'default' });
    h.start(userAfterStop);
    h.finish(userAfterStop, 'Should stay private.');
    h.store.updateSession(second.call, { state: 'idle' });
    await h.settle();
    expect(h.messages).toHaveLength(1);
  });

  it('re-delivers the final answer when a tentatively interrupted run reopens and completes (T7/T8)', async () => {
    const h = open = harness();
    const caller = h.caller([{ backendId: 'codex' }]);
    const { call } = await h.service.agentCall(caller, { agent: 'codex', prompt: 'deep audit', wait: 0 });
    const run = h.store.listRuns(call)[0]!;
    h.start(run);

    // Idle reconcile marks the run as turn_outcome_unknown and delivers a failure once.
    seedNativeRun(h.store, run.id, ['observed'], { delivery: 'cancelled', stage: 'turn_outcome_unknown' }, { state: 'interrupted', error: 'Outcome unconfirmed' });
    h.store.updateSession(call, { state: 'idle' });
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));
    expect(h.messages[0]).toMatchObject({ commandId: `call-${run.id}`, text: expect.stringContaining('did not finish') });
    seedRun(h.store, h.store.listRuns(caller.id).at(-1)!.id, { state: 'completed' });
    h.store.updateSession(caller.id, { state: 'idle' });

    // Native T7/T8 reopens the same run and finishes it.
    seedNativeRun(h.store, run.id, ['cancelled'], { delivery: 'observed', stage: 'executing' }, { state: 'running', error: undefined });
    h.finish(run, 'Complete audit findings.');
    await vi.waitFor(() => expect(h.messages).toHaveLength(2));
    expect(h.messages[1]).toMatchObject({
      commandId: `call-${run.id}-r2`,
      text: expect.stringContaining('Complete audit findings.'),
    });
  });

  it('adopts a replacement user run seamlessly during interrupt-and-send without sending an intermediate stop', async () => {
    const h = open = harness();
    const caller = h.caller([{ backendId: 'codex' }]);
    const { call } = await h.service.agentCall(caller, { agent: 'codex', prompt: 'initial task', wait: 0 });
    const run = h.store.listRuns(call)[0]!;
    h.start(run);

    // Replacement run is queued before the old run settles, as in interrupt-and-send.
    const replacement = h.store.acceptNativeRun(call, crypto.randomUUID(), text('steer to plan B'), { mode: 'default' });
    seedNativeRun(h.store, run.id, ['observed'], { delivery: 'cancelled', stage: 'interrupted' }, { state: 'interrupted' });
    h.start(replacement);
    await h.settle();
    expect(h.messages).toHaveLength(0);

    h.finish(replacement, 'Plan B done.');
    h.store.updateSession(call, { state: 'idle' });
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));
    expect(h.messages[0]).toMatchObject({
      commandId: `call-${run.id}`,
      text: expect.stringContaining('Plan B done.'),
    });
  });

  it('retries transient background delivery failures with backoff and stops on permanent errors', async () => {
    vi.useFakeTimers();
    let failOnce = true;
    const h = open = harness([], {
      onMessage: () => {
        if (failOnce) {
          failOnce = false;
          throw new AppError('SESSION_IN_TERMINAL', 'Caller is currently open in terminal', 409);
        }
      },
    });
    const caller = h.caller([{ backendId: 'codex' }]);
    const opening = h.service.agentCall(caller, { agent: 'codex', prompt: 'review', wait: 0 });
    await vi.advanceTimersByTimeAsync(1);
    const { call } = await opening;
    const run = h.store.listRuns(call)[0]!;
    h.finish(run, 'Delivered after retry.');
    await vi.advanceTimersByTimeAsync(10);
    expect(h.messages).toHaveLength(0);

    // Backoff timer fires after deliveryRetryBaseMs (2000ms) and delivers without needing another store event.
    await vi.advanceTimersByTimeAsync(2_100);
    expect(h.messages).toEqual([{
      sessionId: caller.id,
      commandId: `call-${run.id}`,
      text: expect.stringContaining('Delivered after retry.'),
    }]);
  });

  it('reads the tail of long turns when turnText is unavailable and waits for timeline fold lag on completed runs', async () => {
    vi.useFakeTimers();
    let folded = false;
    const h = open = harness([], {
      outlineStatus: () => folded ? 'completed' : 'running',
    });
    const caller = h.caller([{ backendId: 'codex' }]);
    const opening = h.service.agentCall(caller, { agent: 'codex', prompt: 'long work', wait: 0 });
    await vi.advanceTimersByTimeAsync(1);
    const { call } = await opening;
    const run = h.store.listRuns(call)[0]!;

    // Completed in runs store, but timeline is still folding (`status: 'running'` and no answer rows yet).
    seedRun(h.store, run.id, { state: 'completed' });
    await vi.advanceTimersByTimeAsync(10);
    expect(h.messages).toHaveLength(0);

    // Timeline finishes folding with tail assistant rows (no turnText) -> delivered from tail via `before`.
    folded = true;
    h.progress.set(call, [{
      kind: 'assistant', text: 'Tail answer past row 400.', turn: run.id, key: 'tail', pos: 500, seq: 500, rev: 1,
      event: { type: 'agent_message_chunk', data: {}, createdAt: run.createdAt, lastAt: run.createdAt, sourceIds: [] },
    }]);
    await vi.advanceTimersByTimeAsync(300);
    expect(h.messages).toEqual([{
      sessionId: caller.id,
      commandId: `call-${run.id}`,
      text: expect.stringContaining('Tail answer past row 400.'),
    }]);
    expect(h.pageRequests.some(req => 'before' in req && req.before === 501)).toBe(true);
  });

  it('suppresses background wake-up when caller-stop fails to confirm, aborts opening cleanly, and tracks input_sent caller runs', async () => {
    const h = open = harness();
    const caller = h.caller([{ backendId: 'codex' }]);

    // Pre-aborted signal must not create an orphan called conversation.
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(h.service.agentCall(caller, { agent: 'codex', prompt: 'should not open', wait: 0 }, preAborted.signal)).rejects.toMatchObject({ code: 'CALL_ABORTED' });
    expect(h.service.list(caller.id)).toHaveLength(0);

    // Caller run still in `input_sent` (queued state) is still recognized as the active caller turn.
    const own = h.store.acceptNativeRun(caller.id, crypto.randomUUID(), text('ask codex'), { mode: 'default' });
    seedNativeRun(h.store, own.id, ['queued'], { delivery: 'input_sent', stage: 'confirmation' });
    h.store.updateSession(caller.id, { state: 'running' });
    h.interruptRun.mockRejectedValueOnce(new AppError('NATIVE_STOP_UNCONFIRMED', 'Stop unconfirmed'));

    const waiting = h.service.agentCall(caller, { agent: 'codex', prompt: 'stop fail check', wait: 30 });
    const calleeRun = await vi.waitFor(() => {
      const id = h.service.list(caller.id)[0]?.id;
      expect(id).toBeDefined();
      return h.store.listRuns(id!)[0]!;
    });
    expect(h.service.list(caller.id)[0]?.turns[0]?.callerRunId).toBe(own.id);
    h.start(calleeRun);

    // Caller turn is cancelled while interruptRun fails -> child call must be suppressed so it does not wake the stopped caller.
    seedNativeRun(h.store, own.id, ['input_sent'], { delivery: 'cancelled', stage: 'interrupted' }, { state: 'interrupted' });
    await expect(waiting).rejects.toMatchObject({ code: 'NATIVE_STOP_UNCONFIRMED' });
    h.store.updateSession(caller.id, { state: 'idle' });
    h.finish(calleeRun, 'Late answer after caller stopped.');
    await h.settle();
    expect(h.messages).toHaveLength(0);
  });

  it('keeps @mention notes and initial call briefs minimal, and pages truncated answers via agent_read', async () => {
    const worktreePath = '/tmp/paged-call-worktree';
    const h = open = harness([], { worktreePath });
    const caller = h.caller([{ backendId: 'codex' }]);

    // @mention note lists only routing info without repeating tool manuals or upfront length/splitting directives.
    const callerRun = h.store.listRuns(caller.id)[0]!;
    const renderedCaller = await h.service.render(callerRun, callerRun.native!.input);
    expect(renderedCaller.text).toContain('<riffet_agents>\nagent_call targets mentioned in this message:\n');
    expect(renderedCaller.text).toContain('agent="codex"');
    expect(renderedCaller.text).not.toContain('24000');
    expect(renderedCaller.text).not.toContain('精炼');

    // Ordinary in-place work call passes the caller prompt verbatim without a platform wrapper.
    const inPlaceWork = await h.service.agentCall(caller, { agent: 'codex', prompt: 'fix the bug directly', mode: 'work', wait: 0 });
    expect(h.store.listRuns(inPlaceWork.call)[0]!.prompt).toBe('fix the bug directly');

    // Read-only consult call prepends only the minimal read-only fact.
    const consult = await h.service.agentCall(caller, { agent: 'codex', prompt: 'review the diff', mode: 'consult', wait: 0 });
    const consultPrompt = h.store.listRuns(consult.call)[0]!.prompt;
    expect(consultPrompt).toBe('[Riffet Call] Read-only consultation; do not modify files.\n\nreview the diff');

    // Worktree call prepends only the isolated worktree fact (no answer-limit or reporting boilerplate).
    const { call } = await h.service.agentCall(caller, { agent: 'codex', prompt: 'audit all gates', mode: 'work', worktree: true, wait: 0 });
    const firstRun = h.store.listRuns(call)[0]!;
    expect(firstRun.prompt).toContain('[Riffet Call] Running in an isolated worktree (branch riffet/call), without the caller\'s uncommitted changes.\n\naudit all gates');
    expect(firstRun.prompt).not.toContain('24000');
    expect(firstRun.prompt).not.toContain('分页工具');

    // Busy turn cannot be read yet.
    await expect(h.service.agentRead(caller, { call })).rejects.toMatchObject({ code: 'CALL_BUSY' });

    // Place a surrogate pair (😀) straddling the 24,000-char boundary to verify UTF-16 pair safety across clip + paging.
    const head = `${'A'.repeat(23_999)}😀`;
    const middle = 'B'.repeat(23_998);
    const tail = 'C'.repeat(5_000);
    const fullAnswer = `${head}${middle}${tail}`;
    h.finish(firstRun, fullAnswer);

    // Waiting returns truncated first slice plus structured pagination metadata and an agent_read hint.
    const firstPage = await h.service.agentWait(caller, { call, wait: 1 });
    expect(firstPage).toMatchObject({
      call,
      runId: firstRun.id,
      state: 'completed',
      answerTruncated: true,
      totalChars: fullAnswer.length,
      nextOffset: 23_999,
      worktreePath,
    });
    expect(firstPage.answer).toContain('agent_read');
    expect(firstPage.answer).toContain(`offset: 23999`);
    expect(firstPage.answer?.startsWith('A'.repeat(23_999))).toBe(true);
    expect(firstPage.answer).not.toContain('\ufffd');

    // Page 2 and Page 3 reconstruct the remainder losslessly without splitting surrogate pairs.
    await expect(h.service.agentRead(caller, { call, offset: firstPage.nextOffset, limit: 1 })).resolves.toMatchObject({
      offset: 23_999,
      chars: 2,
      answer: '😀',
      nextOffset: 24_001,
      hasMore: true,
    });
    const secondPage = await h.service.agentRead(caller, { call, offset: firstPage.nextOffset, limit: 24_000 });
    expect(secondPage).toMatchObject({
      call,
      runId: firstRun.id,
      totalChars: fullAnswer.length,
      offset: 23_999,
      chars: 24_000,
      hasMore: true,
      nextOffset: 47_999,
      worktreePath,
    });
    expect((secondPage.answer as string).startsWith('😀')).toBe(true);

    const thirdPage = await h.service.agentRead(caller, { call, offset: secondPage.nextOffset, limit: 24_000 });
    expect(thirdPage).toMatchObject({
      call,
      runId: firstRun.id,
      totalChars: fullAnswer.length,
      offset: 47_999,
      hasMore: false,
    });
    expect(thirdPage.nextOffset).toBeUndefined();
    const reassembled = `${'A'.repeat(23_999)}${secondPage.answer as string}${thirdPage.answer as string}`;
    expect(reassembled).toBe(fullAnswer);

    // Starting a follow-up turn does not block reading the earlier finished turn by runId, and background delivery also points to agent_read.
    h.store.updateSession(call, { state: 'idle' });
    await h.service.agentCall(caller, { call, prompt: 'follow up', wait: 0 });
    const secondRun = h.store.listRuns(call)[1]!;
    await expect(h.service.agentRead(caller, { call })).rejects.toMatchObject({ code: 'CALL_BUSY' });
    await expect(h.service.agentRead(caller, { call, runId: firstRun.id, offset: 47_999 })).resolves.toMatchObject({
      runId: firstRun.id,
      answer: tail,
      hasMore: false,
    });

    // Finish turn 2 in background with >24k answer and check delivered message hints at agent_read.
    const secondAnswer = 'D'.repeat(25_000);
    h.finish(secondRun, secondAnswer);
    await h.settle();
    const delivered = h.messages.find(item => item.commandId === `call-${secondRun.id}`);
    expect(delivered?.text).toContain('agent_read');
    expect(delivered?.text).toContain(secondRun.id);

    // Out-of-bounds offset, invalid arguments, and foreign/called-session isolation.
    await expect(h.service.agentRead(caller, { call, offset: 99_999 })).resolves.toMatchObject({ offset: 25_000, chars: 0, answer: '', hasMore: false });
    await expect(h.service.agentRead(caller, { call, offset: -1 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(h.service.agentRead(caller, { call, limit: 0 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    const stranger = h.caller([{ backendId: 'codex' }]);
    await expect(h.service.agentRead(stranger, { call })).rejects.toMatchObject({ code: 'CALL_NOT_FOUND' });
    const called = h.store.getSession(call);
    await expect(h.service.agentRead(called, { call })).rejects.toMatchObject({ code: 'TOOL_NOT_AVAILABLE' });
  });

  it('steers a running call via agent_call, handles sync/async steer_fallback, and reports precise CALL_BUSY reasons', async () => {
    const steers: Array<{ sessionId: string; body: string; commandId: string }> = [];
    let mode: 'steer' | 'sync_fallback' | 'unsupported' | 'waiting' | 'no_active_turn' | 'failed' = 'steer';
    const h = open = harness([], {
      onSteer(sessionId, body, commandId, store) {
        const owner = store.listRuns(sessionId).findLast(item => item.native?.intent !== 'steer' && item.state === 'running');
        if (!owner) return { status: 'unavailable', reason: 'no_active_turn' };
        if (mode === 'unsupported' || mode === 'waiting' || mode === 'no_active_turn') {
          steers.push({ sessionId, body, commandId });
          return { status: 'unavailable', reason: mode };
        }
        const nativeSessionId = store.getSession(sessionId).nativeSessionId ?? `native-${sessionId}`;
        if (!store.getSession(sessionId).nativeSessionId) store.updateSession(sessionId, { nativeSessionId });
        const run = store.acceptNativeRun(
          sessionId,
          commandId,
          text(body),
          { mode: 'default' },
          undefined,
          { target: { nativeSessionId, turnId: `turn-${owner.id}` }, ownerRunId: owner.id },
        );
        steers.push({ sessionId, body, commandId });
        if (mode === 'failed') {
          const failed = seedNativeRun(store, run.id, ['queued'], { delivery: 'failed', stage: 'steer_rejected' }, { state: 'failed', error: 'Steer rejected by CLI' })!;
          return { status: 'failed', run: failed };
        }
        if (mode === 'sync_fallback') {
          const queued = store.requeueSteer(run.id)!;
          return { status: 'queued', run: queued };
        }
        const sent = seedNativeRun(store, run.id, ['queued'], { delivery: 'observed', stage: 'executing', nativeMessageId: 'msg-steer-1' }, { state: 'running' })!;
        return { status: 'steered', run: sent };
      },
    });
    const caller = h.caller([{ backendId: 'codex' }]);
    const { call } = await h.service.agentCall(caller, { agent: 'codex', prompt: 'update plugin code', wait: 0 });
    const first = h.store.listRuns(call)[0]!;
    h.start(first);

    // Mid-turn steer injects into the running turn without opening a second call turn.
    const steered = await h.service.agentCall(caller, { call, prompt: 'do not modify README.md', wait: 0 });
    expect(steered).toMatchObject({
      call,
      state: 'working',
      delivery: 'steered',
      received: true,
      note: expect.stringContaining('Guidance sent into the running turn'),
    });
    expect(steered.steerRunId).toBeTruthy();
    expect(steers[0]?.commandId).toMatch(/^call-follow-steer-/);
    for (let i = 0; i < 8; i++) {
      await h.service.agentCall(caller, { call, prompt: `check file ${i}`, wait: 0 });
    }
    expect(steers).toHaveLength(9);
    expect(h.service.list(caller.id)[0]?.turns).toHaveLength(1);

    // Async steer_fallback (e.g. deferred hook steer missing turn end) is adopted as a tracked background turn and delivers its answer.
    const deferredRun = h.store.acceptNativeRun(
      call,
      `call-follow-steer-${crypto.randomUUID()}`,
      text('also revert README'),
      { mode: 'default' },
      undefined,
      { target: { nativeSessionId: h.store.getSession(call).nativeSessionId!, turnId: `turn-${first.id}` }, ownerRunId: first.id },
    );
    h.finish(first, 'First turn done.');
    h.store.requeueSteer(deferredRun.id);
    await vi.waitFor(() => expect(h.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ commandId: `call-${first.id}`, text: expect.stringContaining('First turn done.') }),
    ])));
    // Complete the caller's delivery run so the caller is idle again when the adopted fallback turn finishes.
    for (const run of h.store.listActiveRuns(caller.id)) seedRun(h.store, run.id, { state: 'completed' });
    expect(h.service.list(caller.id)[0]?.turns).toHaveLength(2);
    h.finish(deferredRun, 'Reverted README.');
    await vi.waitFor(() => expect(h.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ commandId: `call-${first.id}`, text: expect.stringContaining('First turn done.') }),
      expect.objectContaining({ commandId: `call-${deferredRun.id}`, text: expect.stringContaining('Reverted README.') }),
    ])));

    // Sync steer_fallback when the target turn finishes right before steer write registers the fallback run and waits on it.
    h.store.updateSession(call, { state: 'idle' });
    const { call: call2 } = await h.service.agentCall(caller, { agent: 'codex', prompt: 'run checks', wait: 0 });
    const run2 = h.store.listRuns(call2)[0]!;
    h.start(run2);
    mode = 'sync_fallback';
    const own = h.store.acceptNativeRun(caller.id, crypto.randomUUID(), text('follow up'), { mode: 'default' });
    h.start(own);
    const fallback = await h.service.agentCall(caller, { call: call2, prompt: 'check lint too', wait: 0 });
    expect(fallback).toMatchObject({
      call: call2,
      state: 'working',
      delivery: 'queued',
      note: expect.stringContaining('queued as the next turn'),
    });
    const turns = h.service.list(caller.id).find(item => item.id === call2)!.turns;
    expect(turns).toHaveLength(2);
    expect(turns[1]!.callerRunId).toBe(own.id);

    // Unavailable & failed steer paths return specific errors instead of generic busy text.
    const { call: call3 } = await h.service.agentCall(caller, { agent: 'codex', prompt: 'investigate', wait: 0 });
    const run3 = h.store.listRuns(call3)[0]!;
    h.start(run3);
    mode = 'unsupported';
    await expect(h.service.agentCall(caller, { call: call3, prompt: 'nudge', wait: 0 })).rejects.toMatchObject({
      code: 'CALL_BUSY',
      message: expect.stringContaining('does not support steering'),
    });
    mode = 'no_active_turn';
    await expect(h.service.agentCall(caller, { call: call3, prompt: 'nudge', wait: 0 })).rejects.toMatchObject({
      code: 'CALL_BUSY',
      message: expect.stringContaining('still starting its turn'),
    });
    mode = 'waiting';
    await expect(h.service.agentCall(caller, { call: call3, prompt: 'nudge', wait: 0 })).rejects.toMatchObject({
      code: 'CALL_BUSY',
      message: expect.stringContaining('waiting for user input'),
    });
    mode = 'failed';
    await expect(h.service.agentCall(caller, { call: call3, prompt: 'nudge', wait: 0 })).rejects.toMatchObject({
      code: 'STEER_FAILED',
      message: 'Steer rejected by CLI',
    });
  });

  it('steers background results into a busy caller with compact steerAnswerChars cap, ForegroundLease exclusion, and idle fallback', async () => {
    const steeredDeliveries: Array<{ sessionId: string; body: string; commandId: string }> = [];
    let callerSteerMode: 'steer' | 'failed' | 'unsupported' = 'steer';
    const h = open = harness([], {
      onSteer(sessionId, body, commandId, store) {
        if (callerSteerMode === 'unsupported') {
          steeredDeliveries.push({ sessionId, body, commandId });
          return { status: 'unavailable', reason: 'unsupported' };
        }
        const nativeSessionId = store.getSession(sessionId).nativeSessionId ?? `native-${sessionId}`;
        if (!store.getSession(sessionId).nativeSessionId) store.updateSession(sessionId, { nativeSessionId });
        const owner = store.listRuns(sessionId).findLast(item => item.native?.intent !== 'steer');
        const run = store.acceptNativeRun(
          sessionId,
          commandId,
          text(body),
          { mode: 'default' },
          undefined,
          { target: { nativeSessionId, turnId: `turn-${owner?.id ?? 'active'}` }, ownerRunId: owner?.id },
        );
        steeredDeliveries.push({ sessionId, body, commandId });
        if (callerSteerMode === 'failed') {
          const failed = seedNativeRun(store, run.id, ['queued'], { delivery: 'failed', stage: 'steer_rejected' }, { state: 'failed', error: 'Cannot steer' })!;
          return { status: 'failed', run: failed };
        }
        const sent = seedNativeRun(store, run.id, ['queued'], { delivery: 'input_sent', stage: 'steer_confirmation' }, { state: 'queued' })!;
        return { status: 'steered', run: sent };
      },
    });
    const caller = h.caller([{ backendId: 'codex' }]);

    // 1. Busy steerable caller receives a compact (<=4000-char answer + agent_read pointer) steer delivery for a 15KB answer.
    const { call: bigCall } = await h.service.agentCall(caller, { agent: 'codex', prompt: 'audit', wait: 0 });
    const bigRun = h.store.listRuns(bigCall)[0]!;
    h.store.updateSession(caller.id, { state: 'running' });
    const hugeAnswer = 'X'.repeat(15_000);
    h.finish(bigRun, hugeAnswer);
    await vi.waitFor(() => expect(steeredDeliveries).toHaveLength(1));
    expect(steeredDeliveries[0]!.commandId).toBe(`call-${bigRun.id}-steer`);
    expect(steeredDeliveries[0]!.body).toContain('agent_read');
    expect(steeredDeliveries[0]!.body).toContain('offset: 4000');
    expect(steeredDeliveries[0]!.body.length).toBeLessThan(4_500);
    // Calling agent_wait afterward reports it was already delivered and does not queue a second message.
    await expect(h.service.agentWait(caller, { call: bigCall, wait: 0 })).resolves.toMatchObject({
      state: 'completed',
      note: expect.stringContaining('already sent'),
    });

    // 2. ForegroundLease exclusion: an active agent_wait prevents background steer from also injecting the same result.
    const { call: fgCall } = await h.service.agentCall(caller, { agent: 'codex', prompt: 'check', wait: 0 });
    const fgRun = h.store.listRuns(fgCall)[0]!;
    const waiting = h.service.agentWait(caller, { call: fgCall, wait: 5 });
    h.finish(fgRun, 'Taken in foreground.');
    await expect(waiting).resolves.toMatchObject({ state: 'completed', answer: 'Taken in foreground.' });
    await h.settle();
    expect(steeredDeliveries.filter(item => item.commandId.includes(fgRun.id))).toHaveLength(0);
    expect(h.messages.filter(item => item.commandId.includes(fgRun.id))).toHaveLength(0);

    // 3. Failed steer does not advance delivered_at and falls back to normal queued delivery (`call-<runId>`) once caller is idle.
    callerSteerMode = 'failed';
    const { call: fallbackCall } = await h.service.agentCall(caller, { agent: 'codex', prompt: 'fallback test', wait: 0 });
    const fallbackRun = h.store.listRuns(fallbackCall)[0]!;
    h.finish(fallbackRun, 'Recovered on idle.');
    await vi.waitFor(() => expect(steeredDeliveries.some(item => item.commandId === `call-${fallbackRun.id}-steer`)).toBe(true));
    expect(h.messages.filter(item => item.commandId === `call-${fallbackRun.id}`)).toHaveLength(0);
    // Settle the caller's active turn (and its attached steer runs) as it becomes idle.
    for (const run of h.store.listActiveRuns(caller.id)) seedRun(h.store, run.id, { state: 'completed' });
    h.store.updateSession(caller.id, { state: 'idle' });
    await vi.waitFor(() => expect(h.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ commandId: `call-${fallbackRun.id}`, text: expect.stringContaining('Recovered on idle.') }),
    ])));

    // 4. Caller holding an `uncertain` delivery is never steered; result waits until cleared and idle.
    callerSteerMode = 'steer';
    const uncertainCallerRun = h.store.acceptNativeRun(caller.id, crypto.randomUUID(), text('stuck'), { mode: 'default' });
    seedNativeRun(h.store, uncertainCallerRun.id, ['queued'], { delivery: 'uncertain', stage: 'confirmation' }, { state: 'interrupted' });
    h.store.updateSession(caller.id, { state: 'running' });
    const { call: heldCall } = await h.service.agentCall(caller, { agent: 'codex', prompt: 'wait for clear', wait: 0 });
    const heldRun = h.store.listRuns(heldCall)[0]!;
    h.finish(heldRun, 'Delivered after release.');
    await h.settle();
    expect(steeredDeliveries.filter(item => item.commandId.includes(heldRun.id))).toHaveLength(0);
    seedNativeRun(h.store, uncertainCallerRun.id, ['uncertain'], { queueReleasedAt: new Date().toISOString() });
    for (const run of h.store.listActiveRuns(caller.id)) seedRun(h.store, run.id, { state: 'completed' });
    h.store.updateSession(caller.id, { state: 'idle' });
    await vi.waitFor(() => expect(h.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ commandId: `call-${heldRun.id}`, text: expect.stringContaining('Delivered after release.') }),
    ])));
  });
});

it('delegates only the opted-in phone to the first provider work turn and rechecks the owner', async () => {
  const h = open = harness();
  const source = h.caller([{ backendId: DROID.backendId }]);
  const args = { agent: DROID.backendId, mode: 'work', prompt: 'check a canvas', screenDevice: 'one', screenRoundLimit: 2, wait: 0 };
  h.store.updateSession(source.id, { toolGroups: ['device:one'] });
  await expect(h.service.agentCall(h.store.getSession(source.id), args)).rejects.toMatchObject({ code: 'DEVICE_NOT_ALLOWED' });
  const grant = () => h.store.updateSession(source.id, { toolGroups: ['device:one', 'share-screen:one', 'device:two'] });
  grant();
  const parent = h.store.getSession(source.id);
  await expect(h.service.agentCall(parent, { ...args, mode: 'consult' })).rejects.toMatchObject({ code: 'DEVICE_NOT_ALLOWED' });
  await expect(h.service.agentCall(parent, { ...args, screenDevice: 'two' })).rejects.toMatchObject({ code: 'DEVICE_NOT_ALLOWED' });
  const result = await h.service.agentCall(parent, args);
  const child = h.store.getSession(result.call);
  expect(child.toolGroups).toEqual(['call-screen:one']);
  expect(h.service.delegatedScreen(child)).toBe('one');
  const report = (currentRound: number, completedRounds: number, tap = false, settledRound?: number) =>
    h.service.checkScreenProgress(child, { tap, currentRound, completedRounds, settledRound });
  expect(() => h.service.checkScreenProgress(child, { tap: true })).toThrow(/currentRound/);
  report(0, 0, true);
  report(1, 0, true);
  report(1, 1, false, 1);
  report(1, 1, false, 1);
  expect(() => report(1, 1, true)).toThrow(/settled/);
  expect(() => report(2, 0, true)).toThrow(/completedRounds/);
  expect(h.service.checkScreenProgress(child, { tap: true, currentRound: 2 })).toMatchObject({ completedRounds: 1, hint: expect.stringContaining('Final round') });
  expect(() => report(3, 1, true)).toThrow(/limit reached/);
  expect(report(3, 2, false, 2)?.exitOnly).toBe(true);
  expect(h.service.checkScreenProgress(child, { tap: true, exitOnly: true })?.exitOnly).toBe(true);
  expect(() => report(3, 2, true)).toThrow(/limit reached/);
  h.store.updateSession(source.id, { toolGroups: ['device:one'] });
  expect(h.service.delegatedScreen(child)).toBeUndefined();
  const other = h.caller([{ backendId: DROID.backendId }]);
  const second = h.store.updateSession(other.id, { toolGroups: ['device:one', 'share-screen:one'] });
  await expect(h.service.agentCall(second, args)).rejects.toMatchObject({ code: 'CALL_BUSY' });
  grant();
  expect(h.service.delegatedScreen(child)).toBe('one');
  h.finish(h.store.listRuns(child.id)[0]!, 'done');
  expect(h.service.delegatedScreen(child)).toBeUndefined();
  await expect(h.service.agentCall(second, args)).resolves.toHaveProperty('call');
});

it('inherits caller toolGroups for provider work calls while enforcing consult, member, public, and screenDevice boundaries', async () => {
  const members: AgentMember[] = [];
  const h = open = harness(members);
  const now = new Date().toISOString();
  members.push({
    id: 'helper',
    name: 'Helper',
    scope: { kind: 'personal' },
    projectId: h.project.id,
    capabilities: { workspace: true, orchestrate: false, delegations: false, workbenchAdmin: false },
    memory: { consolidation: true },
    budget: { dailyRuns: 24 },
    createdAt: now,
    updatedAt: now,
  });

  const source = h.caller([
    { backendId: DROID.backendId },
    { backendId: 'codex', memberId: 'helper', label: 'Helper' },
  ]);
  const callerGroups = ['device:one', 'share-screen:one', 'server:mac-1', 'riffet.browser/browser', 'riffet.agents'] as const;
  h.store.updateSession(source.id, { toolGroups: [...callerGroups] });
  const parent = h.store.getSession(source.id);

  // Provider work call without screenDevice inherits capabilities except loop/delegation-only groups.
  const workCall = await h.service.agentCall(parent, { agent: DROID.backendId, mode: 'work', prompt: 'operate phone', wait: 0 });
  expect(h.store.getSession(workCall.call).toolGroups).toEqual(['device:one', 'server:mac-1', 'riffet.browser/browser']);

  // Read-only consult call does not inherit caller capabilities.
  const consultCall = await h.service.agentCall(parent, { agent: DROID.backendId, mode: 'consult', prompt: 'review code', wait: 0 });
  expect(h.store.getSession(consultCall.call).toolGroups).toBeUndefined();

  // Bounded screenDevice call stays restricted to call-screen:<id> only.
  const screenCall = await h.service.agentCall(parent, { agent: DROID.backendId, mode: 'work', prompt: 'bounded tap', screenDevice: 'one', wait: 0 });
  expect(h.store.getSession(screenCall.call).toolGroups).toEqual(['call-screen:one']);

  // Team member call does not inherit caller's ad-hoc toolGroups.
  const memberCall = await h.service.agentCall(parent, { agent: 'member/helper', mode: 'work', prompt: 'member task', wait: 0 });
  expect(h.store.getSession(memberCall.call).toolGroups).toBeUndefined();

  // Public/shared chat caller does not pass host capabilities into sub-calls.
  const { session: publicSession, run: publicRun } = h.store.createNativeSubmission(crypto.randomUUID(), {
    projectId: h.project.id,
    title: 'Shared Chat',
    backendId: 'claude',
    toolGroups: ['device:one', 'server:mac-1'],
    origin: { kind: 'channel', channel: { kind: 'feishu', account: 'bot', chatId: 'group-1', audience: 'public' } },
  }, crypto.randomUUID(), { ...text('ask droid'), agents: [{ backendId: DROID.backendId }] });
  seedRun(h.store, publicRun.id, { state: 'completed' });
  const publicCaller = h.store.updateSession(publicSession.id, { state: 'idle' });
  const publicCall = await h.service.agentCall(publicCaller, { agent: DROID.backendId, mode: 'work', prompt: 'from group', wait: 0 });
  expect(h.store.getSession(publicCall.call).toolGroups).toBeUndefined();
});


it('resumes a bounded task exactly once with fresh authority and absolute round numbers across restart', async () => {
  const h = open = harness();
  const groups = ['device:one', 'share-screen:one', 'device:two', 'share-screen:two'] as const;
  const owner = () => h.store.updateSession(h.caller([{ backendId: DROID.backendId }]).id, { toolGroups: [...groups] });
  const caller = owner();
  const base = { agent: DROID.backendId, mode: 'work', prompt: 'practice', screenDevice: 'one', wait: 0 };
  const visual = { packageName: 'example.canvas', region: [0, 100, 999, 900] };
  const scope = { entryLabels: ['Practice', 'Return'], roundPrefix: '#', pageLabel: 'Practice room', visual };
  const task = { ...base, screenRoundStart: 81, screenRoundLimit: 10, screenScope: scope };
  for (const fields of [
    { open: { url: 'http://example.test/' } }, { open: { url: 'https://user@example.test/' } },
    { open: { url: 'https://127.0.0.1/' } }, { open: { url: 'https://example.test:444/' } },
    { open: { packageName: 'other.app' } }, { open: {}, visual: undefined }, { regions: { outside: [0, 0, 100, 150] } },
  ]) {
    await expect(h.service.agentCall(caller, { ...task, screenScope: { ...scope, ...fields } })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  }
  await expect(h.service.agentCall(caller, { ...task, screenScope: { ...scope, roundPrefix: '#8' } })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  for (const bad of [{ ...visual, packageName: '*' }, { ...visual, region: [0, 200, 999, 100] }]) {
    await expect(h.service.agentCall(caller, { ...task, screenScope: { ...scope, visual: bad } })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  }
  const initial = await h.service.agentCall(caller, task);
  const old = h.store.getSession(initial.call);
  const resume = { ...base, screenResumeFrom: old.id };
  await expect(h.service.agentCall(caller, resume)).rejects.toMatchObject({ code: 'CALL_BUSY' });
  await expect(h.service.agentCall(caller, task)).rejects.toMatchObject({ code: 'CALL_BUSY' });
  expect(h.service.checkScreenProgress(old, { currentRound: 81, completedRounds: 1, settledRound: 81 })).toMatchObject({ lastRound: 90 });
  expect(h.service.checkScreenProgress(old, { currentRound: 84 })).toMatchObject({ currentRound: 84, completedRounds: 1 });
  h.finish(h.store.listRuns(old.id)[0]!, 'paused');
  h.service.close();
  h.service = new AgentCallService(h.deps);
  await expect(h.service.agentCall(owner(), resume)).rejects.toMatchObject({ code: 'CALL_NOT_FOUND' });
  await expect(h.service.agentCall(caller, { ...resume, screenDevice: 'two' })).rejects.toMatchObject({ code: 'DEVICE_NOT_ALLOWED' });
  await expect(h.service.agentCall(caller, { ...resume, screenRoundLimit: 11 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  h.store.updateSession(caller.id, { toolGroups: ['device:one'] });
  await expect(h.service.agentCall(caller, resume)).rejects.toMatchObject({ code: 'DEVICE_NOT_ALLOWED' });
  h.store.updateSession(caller.id, { toolGroups: [...groups] });
  const attempts = await Promise.allSettled([h.service.agentCall(caller, resume), h.service.agentCall(caller, resume)]);
  const successful = attempts.filter(r => r.status === 'fulfilled');
  expect(successful).toHaveLength(1);
  const child = h.store.getSession(successful[0]!.value.call);
  expect(h.service.checkScreenProgress(child, {})).toMatchObject({ scope, startRound: 81, lastRound: 90, currentRound: 84, completedRounds: 1 });
  const { calls } = await h.service.agentList(caller);
  expect(calls).toEqual(expect.arrayContaining([
    expect.objectContaining({ call: child.id, screenProgress: expect.objectContaining({ currentRound: 84, completedRounds: 1, lastRound: 90 }) }),
  ]));
  const tap = (currentRound: number, completedRounds = 1) => h.service.checkScreenProgress(child, { tap: true, currentRound, completedRounds });
  expect(tap(0)?.currentRound).toBe(84);
  expect(() => tap(83)).toThrow(/backwards/);
  expect(tap(87)?.completedRounds).toBe(1);
  expect(() => tap(0)).toThrow(/Entry/);
  expect(() => tap(88, 7)).toThrow(/completedRounds/);
  expect(h.service.checkScreenProgress(child, { currentRound: 90, settledRound: 90, completedRounds: 2 }))
    .toMatchObject({ exitOnly: true, completedRounds: 2 });
  expect(() => tap(90, 2)).toThrow(/limit reached/);
  expect(() => tap(91, 2)).toThrow(/limit reached/);
  expect(h.service.checkScreenProgress(child, {})).toMatchObject({ currentRound: 91, completedRounds: 2, exitOnly: true });
  expect(() => tap(90, 2)).toThrow(/backwards/);
  h.finish(h.store.listRuns(child.id)[0]!, 'done');
  await expect(h.service.agentCall(caller, resume)).rejects.toMatchObject({ code: 'DEVICE_NOT_ALLOWED' });
});

it('previews a fixed destination during startup but never grants launch by screen sharing alone or after revocation', async () => {
  const h = open = harness([], {
    beforeOpenReturns(run) {
      const child = h.store.getSession(run.sessionId);
      expect(h.service.delegatedScreen(child, true)).toBe('one');
      expect(h.service.checkScreenProgress(child, {})?.scope?.regions).toEqual({ play: [50, 150, 900, 750] });
      expect(h.service.delegatedScreen(child)).toBeUndefined();
      expect(() => h.service.checkScreenProgress(child, { open: 'request' })).toThrow();
    },
  });
  const source = h.caller([{ backendId: DROID.backendId }]);
  const grant = (enabled: boolean) => h.store.updateSession(source.id, {
    toolGroups: enabled ? ['device:one', 'share-screen:one', 'share-open:one'] : ['device:one', 'share-screen:one'],
  });
  const task = { agent: DROID.backendId, mode: 'work', prompt: 'start practice', screenDevice: 'one', wait: 0, screenRoundLimit: 2,
    screenScope: { entryLabels: ['Practice'], roundPrefix: '#', pageLabel: 'Table', open: { url: 'https://example.test/play' },
      visual: { packageName: 'example.browser', region: [0,100,999,900] }, regions: { play: [50,150,900,750] } } };
  await expect(h.service.agentCall(grant(false), task)).rejects.toMatchObject({ code: 'DEVICE_NOT_ALLOWED' });
  const { call } = await h.service.agentCall(grant(true), task);
  const child = h.store.getSession(call);
  expect(h.service.checkScreenProgress(child, { open: 'request' })?.opening).toBe('requested');
  expect(() => h.service.checkScreenProgress(child, { open: 'request' })).toThrow();
  grant(false);
  expect(h.service.delegatedScreen(child)).toBeUndefined();
});
