import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { NativeBackendCatalogEntry, NativeRunInput, Run, Session, SessionOrigin, TurnOutlineV3 } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import { Store } from '../store.js';
import { seedNativeRun } from '../store/testing.js';
import { composeGuestPrompt, composeMainUpdates, type RoomPublicEvent } from './prompt.js';
import { RoomService, type RoomTimelineReader } from './service.js';

describe('room prompt composition', () => {
  const sampleEvents: RoomPublicEvent[] = [
    {
      id: 'main:r1',
      index: 1,
      at: '2026-12-14T00:00:01.000Z',
      participantId: 'main',
      speakerLabel: 'Claude Code',
      addressedTo: 'Claude Code',
      userText: '帮我加一个缓存层',
      answerText: '已在 cache.ts 实现 LRU 缓存。',
      changedFiles: ['src/cache.ts'],
    },
    {
      id: 'room:t1',
      index: 2,
      at: '2026-12-14T00:00:02.000Z',
      participantId: 'agent:codex:default',
      speakerLabel: 'Codex',
      addressedTo: 'Codex',
      userText: '你看看有没有内存泄漏风险',
      answerText: '缺少 maxEntries 上限，建议加上。',
    },
  ];

  it('sends brief + budgeted history on first join and only unheard deltas on follow-up', () => {
    const first = composeGuestPrompt({
      selfLabel: 'Codex',
      selfId: 'agent:codex:default',
      participantLabels: ['Claude Code', 'Codex'],
      firstTurn: true,
      reopened: false,
      readOnly: false,
      events: [sampleEvents[0]!],
      heard: new Set(),
      prompt: '看看有没有坑',
    });
    expect(first.text).toContain('<room_brief>');
    expect(first.text).toContain('<room_history>');
    expect(first.text).toContain('Reply in the language used by the user/discussion unless instructed otherwise.');
    expect(first.text).toContain('src/cache.ts');
    expect(first.text.endsWith('看看有没有坑')).toBe(true);
    expect(first.newlyHeardIds).toEqual(['main:r1']);

    // Follow-up when nobody else spoke omits <room_updates> entirely so prompt cache stays hot.
    const quietFollow = composeGuestPrompt({
      selfLabel: 'Codex',
      selfId: 'agent:codex:default',
      participantLabels: ['Claude Code', 'Codex'],
      firstTurn: false,
      reopened: false,
      readOnly: false,
      events: sampleEvents,
      heard: new Set(['main:r1']),
      prompt: '再具体说说上限设多少合适',
    });
    expect(quietFollow.text).toBe('再具体说说上限设多少合适');
    expect(quietFollow.newlyHeardIds).toEqual([]);
  });

  it('includes guest self speeches when reopening a lost seat session', () => {
    const reopened = composeGuestPrompt({
      selfLabel: 'Codex',
      selfId: 'agent:codex:default',
      participantLabels: ['Claude Code', 'Codex'],
      firstTurn: true,
      reopened: true,
      readOnly: false,
      events: sampleEvents,
      heard: new Set(['main:r1']),
      prompt: '继续讨论',
    });
    expect(reopened.text).toContain('Codex (your previous message)');
    expect(reopened.newlyHeardIds).toEqual(['main:r1', 'room:t1']);
  });

  it('injects unheard guest turns into main once and returns undefined when caught up', () => {
    const first = composeMainUpdates({
      selfLabel: 'Claude Code',
      participantLabels: ['Claude Code', 'Codex'],
      firstTimeInRoom: true,
      guestEvents: [sampleEvents[1]!],
      heard: new Set(),
      userText: '按 Codex 的建议加上上限',
    });
    expect(first?.text).toContain('<room_brief>');
    expect(first?.text).toContain('<room_updates>');
    expect(first?.text).toContain('in the language used by the user/discussion unless instructed otherwise');
    expect(first?.text).toContain('缺少 maxEntries 上限');
    expect(first?.text.endsWith('按 Codex 的建议加上上限')).toBe(true);
    expect(first?.newlyHeardIds).toEqual(['room:t1']);

    const second = composeMainUpdates({
      selfLabel: 'Claude Code',
      participantLabels: ['Claude Code', 'Codex'],
      firstTimeInRoom: false,
      guestEvents: [sampleEvents[1]!],
      heard: new Set(['room:t1']),
      userText: '再补个测试',
    });
    expect(second).toBeUndefined();
  });

  it('uses tiered fidelity (cached summary index for older turns + head/tail clip for long latest answer)', () => {
    const longMiddle = '细节展开。'.repeat(1_200);
    const events: RoomPublicEvent[] = [
      {
        id: 'main:r1',
        index: 1,
        at: '2026-12-14T00:00:01.000Z',
        participantId: 'main',
        speakerLabel: 'Claude Code',
        addressedTo: 'Claude Code',
        userText: '重构鉴权模块',
        answerText: '这是很长的第 1 轮原始回复',
        summary: '完成鉴权模块拆分方案评审',
        changedFiles: ['src/auth.ts'],
      },
      {
        id: 'main:r2',
        index: 2,
        at: '2026-12-14T00:00:02.000Z',
        participantId: 'main',
        speakerLabel: 'Claude Code',
        addressedTo: 'Claude Code',
        userText: '补一下错误处理',
        answerText: '补充了 401/403 边界处理。',
      },
      {
        id: 'main:r3',
        index: 3,
        at: '2026-12-14T00:00:03.000Z',
        participantId: 'main',
        speakerLabel: 'Claude Code',
        addressedTo: 'Claude Code',
        userText: '写最终方案',
        answerText: `开头总览：采用令牌轮换方案。\n${longMiddle}\n最终结论：先灰度 10% 流量。`,
      },
    ];
    const composed = composeGuestPrompt({
      selfLabel: 'Codex',
      selfId: 'agent:codex:default',
      participantLabels: ['Claude Code', 'Codex'],
      firstTurn: true,
      reopened: false,
      readOnly: false,
      events,
      heard: new Set(),
      prompt: '你怎么看',
    });
    expect(composed.text).toContain('完成鉴权模块拆分方案评审');
    expect(composed.text).toContain('开头总览：采用令牌轮换方案。');
    expect(composed.text).toContain('最终结论：先灰度 10% 流量。');
    expect(composed.text).toContain('room_read(turn=3)');
    expect(composed.text.length).toBeLessThan(9_000);
  });
});

describe('RoomService', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  function setup() {
    const dir = mkdtempSync(join(tmpdir(), 'riffet-room-'));
    dirs.push(dir);
    const store = new Store(join(dir, 'workbench.db'));
    const project = store.createProject(dir, 'demo');
    const mainSession = store.createSession({
      projectId: project.id,
      kind: 'native',
      title: 'Main chat',
      backendId: 'claude',
      backendProfileId: 'default',
    });

    const answers = new Map<string, { turn: TurnOutlineV3; question: string; answer: string; files?: string[] }>();
    const timelines = new Map<string, Set<() => void>>();

    const timeline: RoomTimelineReader = {
      ready: async () => undefined,
      outline: sessionId => ({
        turns: [...answers.entries()]
          .filter(([key]) => key.startsWith(`${sessionId}:`))
          .map(([, val]) => val.turn),
      }),
      turnText: (sessionId, turnKey) => {
        const entry = [...answers.entries()].find(([key, val]) => key.startsWith(`${sessionId}:`) && val.turn.turn === turnKey)?.[1];
        return entry ? { question: entry.question, answer: entry.answer } : undefined;
      },
      page: () => ({ rows: [] }),
      outputs: sessionId => ({
        items: [...answers.entries()]
          .filter(([key]) => key.startsWith(`${sessionId}:`))
          .flatMap(([, val]) => (val.files ?? []).map(path => ({
            path,
            added: 1,
            removed: 0,
            created: false,
            updatedAt: val.turn.endedAt ?? val.turn.at,
          }))),
        total: 0,
      }),
      subscribe: (sessionId, _lane, listener) => {
        let set = timelines.get(sessionId);
        if (!set) timelines.set(sessionId, set = new Set());
        set.add(listener);
        return () => { set!.delete(listener); };
      },
    };

    const sentPrompts: Array<{ sessionId: string; text: string; origin?: SessionOrigin; approval?: string }> = [];
    const cancelled: Array<{ sessionId: string; runId: string }> = [];

    const catalog: NativeBackendCatalogEntry[] = [
      {
        backendId: 'claude',
        label: 'Claude Code',
        available: true,
        models: [],
        profiles: [{ id: 'default', backendId: 'claude', name: 'Default', isDefault: true }],
        capabilities: { backendId: 'claude', label: 'Claude Code', interactionTransport: 'protocol', supportsResume: true, supportsHistory: true, supportsRiffetTools: true, supportsStandingMember: true, supportsModelSelection: true, supportsModeSelection: false, modes: [], supportsPermissionSelection: true, permissions: [], supportsInterrupt: true, supportsSteer: true },
      },
      {
        backendId: 'codex',
        label: 'Codex',
        available: true,
        models: [],
        profiles: [{ id: 'default', backendId: 'codex', name: 'Default', isDefault: true }],
        capabilities: { backendId: 'codex', label: 'Codex', interactionTransport: 'protocol', supportsResume: true, supportsHistory: true, supportsRiffetTools: true, supportsStandingMember: true, supportsModelSelection: true, supportsModeSelection: false, modes: [], supportsPermissionSelection: true, permissions: [], supportsInterrupt: true, supportsSteer: true, consultPermission: 'read-only' },
      },
    ];

    const orchestration = {
      async start(body: { projectId: string; title?: string; backendId?: 'claude' | 'codex'; backendProfileId?: string; agentMemberId?: string | null; model?: string; approval?: string }, text: string, origin: SessionOrigin, ids: { sessionId: string; commandId: string }) {
        const input: NativeRunInput = { text, attachmentIds: [], context: [] };
        const accepted = store.createNativeSubmission(
          ids.sessionId,
          { projectId: body.projectId, title: body.title, backendId: body.backendId, backendProfileId: body.backendProfileId, agentMemberId: body.agentMemberId ?? undefined, model: body.model, approval: body.approval, origin },
          ids.commandId,
          input,
        );
        sentPrompts.push({ sessionId: accepted.session.id, text, origin });
        return accepted.session;
      },
      message(sessionId: string, text: string, commandId: string, options?: { approval?: string }): Run {
        const session = store.getSession(sessionId);
        const input: NativeRunInput = { text, attachmentIds: [], context: [] };
        const approval = options?.approval !== undefined ? options.approval : session.approval;
        const run = store.acceptNativeRun(sessionId, commandId, input, { model: session.model, mode: session.mode, approval });
        sentPrompts.push({ sessionId, text, approval });
        return run;
      },
    };

    const interrupted: Array<{ sessionId: string; runId: string }> = [];
    let onCancel: ((sessionId: string, runId: string) => void) | undefined;
    let onInterruptRun: ((sessionId: string, runId: string) => Promise<void>) | undefined;
    const service = new RoomService({
      store,
      timeline,
      orchestration,
      agents: async () => catalog,
      capabilities: async id => catalog.find(item => item.backendId === id)?.capabilities,
      cancel: (sessionId, runId) => {
        cancelled.push({ sessionId, runId });
        if (onCancel) {
          onCancel(sessionId, runId);
          return;
        }
        store.applyRunEvent(runId, { type: 'withdrawn' }, { delivery: 'cancelled', stage: 'cancelled' }, { state: 'cancelled' });
      },
      interruptRun: async (sessionId, runId) => {
        interrupted.push({ sessionId, runId });
        if (onInterruptRun) {
          await onInterruptRun(sessionId, runId);
          return;
        }
        store.applyRunEvent(runId, { type: 'stopped', at: Date.now() }, { delivery: 'cancelled', stage: 'interrupted' }, { state: 'interrupted' });
      },
      label: id => catalog.find(item => item.backendId === id)?.label ?? id,
    });

    const recordCompletedTurn = (session: Session, run: Run, question: string, answer: string, files?: string[]) => {
      const now = new Date().toISOString();
      answers.set(`${session.id}:${run.id}`, {
        turn: { turn: `turn:${run.id}`, turnId: run.id, startPos: 0, endPos: 1, status: 'completed', at: run.createdAt, endedAt: now, rows: 2, runId: run.id },
        question,
        answer,
        files,
      });
      seedNativeRun(store, run.id, ['queued', 'preparing', 'dispatching', 'input_sent', 'observed'], { delivery: 'observed' }, { state: 'completed' });
    };

    const setPartialAnswer = (session: Session, run: Run, question: string, answer: string) => {
      answers.set(`${session.id}:${run.id}`, {
        turn: { turn: `turn:${run.id}`, turnId: run.id, startPos: 0, endPos: 1, status: 'running', at: run.createdAt, rows: 2, runId: run.id },
        question,
        answer,
      });
    };

    return {
      store,
      project,
      mainSession,
      service,
      sentPrompts,
      cancelled,
      interrupted,
      setOnCancel: (fn: ((sessionId: string, runId: string) => void) | undefined) => { onCancel = fn; },
      setOnInterruptRun: (fn: ((sessionId: string, runId: string) => Promise<void>) | undefined) => { onInterruptRun = fn; },
      recordCompletedTurn,
      setPartialAnswer,
    };
  }

  it('opens a guest seat on leading mention, syncs answer back to main via renderForMain, and reuses the seat', async () => {
    const { store, mainSession, service, sentPrompts, recordCompletedTurn } = setup();

    // Seed one completed main turn before inviting Codex.
    const mainRun1 = store.acceptNativeRun(mainSession.id, 'c-main-1', { text: '写个缓存', attachmentIds: [], context: [] }, { mode: 'agent' });
    recordCompletedTurn(mainSession, mainRun1, '写个缓存', '已实现在 src/cache.ts。', ['src/cache.ts']);

    // Leading @Codex routes directly to Codex seat with main history.
    const res1 = await service.send(mainSession.id, {
      commandId: 'msg-1',
      text: '@Codex 检查下缓存有没有并发问题',
      targets: [{ backendId: 'codex', label: 'Codex' }],
    });
    expect(res1.turns).toHaveLength(1);
    const turn1 = res1.turns[0]!;
    expect(turn1.speakerLabel).toBe('Codex');
    expect(turn1.status).toBe('running');
    expect(sentPrompts[0]!.origin).toEqual({ kind: 'room', sessionId: mainSession.id });
    expect(sentPrompts[0]!.text).toContain('<room_brief>');
    expect(sentPrompts[0]!.text).toContain('已实现在 src/cache.ts。');
    expect(sentPrompts[0]!.text).toContain('src/cache.ts');

    // Idempotent retry on same commandId returns the same turn without opening a second run.
    const retry = await service.send(mainSession.id, {
      commandId: 'msg-1',
      text: '@Codex 检查下缓存有没有并发问题',
      targets: [{ backendId: 'codex', label: 'Codex' }],
    });
    expect(retry.turns[0]!.id).toBe(turn1.id);
    expect(sentPrompts).toHaveLength(1);

    // Complete Codex's run and wait for async settlement.
    const seatSession = store.getSession(turn1.seatSessionId);
    const seatRun1 = store.getRun(turn1.seatRunId);
    recordCompletedTurn(seatSession, seatRun1, turn1.userPrompt, '并发读写建议加锁。', ['src/lock.ts']);
    await new Promise(resolve => setTimeout(resolve, 30));

    const snap = service.snapshot(mainSession.id);
    expect(snap.turns[0]!.status).toBe('completed');
    expect(snap.turns[0]!.answerText).toBe('并发读写建议加锁。');
    expect(snap.turns[0]!.changedFiles).toEqual(['src/lock.ts']);

    // Next ordinary turn to main automatically receives Codex's answer via renderForMain.
    const mainRun2 = store.acceptNativeRun(mainSession.id, 'c-main-2', { text: '按 Codex 说的加锁', attachmentIds: [], context: [] }, { mode: 'agent' });
    const rendered1 = await service.renderForMain(mainRun2, mainRun2.native!.input);
    expect(rendered1.text).toContain('<room_brief>');
    expect(rendered1.text).toContain('并发读写建议加锁。');
    expect(rendered1.text).toContain('src/lock.ts');
    expect(rendered1.text.endsWith('按 Codex 说的加锁')).toBe(true);

    // Subsequent main turn with no new guest activity receives untouched input.
    const mainRun3 = store.acceptNativeRun(mainSession.id, 'c-main-3', { text: '顺便跑下测试', attachmentIds: [], context: [] }, { mode: 'agent' });
    const rendered2 = await service.renderForMain(mainRun3, mainRun3.native!.input);
    expect(rendered2.text).toBe('顺便跑下测试');

    // Follow-up @Codex reuses the same seat session and sends only the incremental main turn.
    recordCompletedTurn(mainSession, mainRun2, '按 Codex 说的加锁', '锁已经加上了。');
    const res2 = await service.send(mainSession.id, {
      commandId: 'msg-2',
      text: '@Codex 再复查一遍',
      targets: [{ backendId: 'codex', label: 'Codex' }],
    });
    expect(res2.turns[0]!.seatSessionId).toBe(turn1.seatSessionId);
    expect(sentPrompts[1]!.text).not.toContain('<room_brief>');
    expect(sentPrompts[1]!.text).toContain('<room_updates>');
    expect(sentPrompts[1]!.text).toContain('锁已经加上了。');

    // Cancelling an active room turn cancels the seat run and marks turn cancelled.
    const stopped = await service.cancelTurn(mainSession.id, res2.turns[0]!.id);
    expect(stopped.status).toBe('cancelled');

    // Forgetting the room cleans up participants and turns.
    service.forget([mainSession.id]);
    expect(service.snapshot(mainSession.id)).toEqual({ participants: [], turns: [] });
    service.close();
  });

  it('includes an in-progress main turn in late-join context without marking it heard', async () => {
    const { store, mainSession, service, sentPrompts, recordCompletedTurn } = setup();

    // Main is still running its first turn (not completed yet).
    const runningMain = store.acceptNativeRun(mainSession.id, 'c-main-live', { text: '分析下仓库里插件清单的设计方案', attachmentIds: [], context: [] }, { mode: 'agent' });

    // User @Codex while main is still running.
    const res1 = await service.send(mainSession.id, {
      commandId: 'msg-live-1',
      text: '@Codex 你觉得呢',
      targets: [{ backendId: 'codex', label: 'Codex' }],
    });
    expect(sentPrompts[0]!.text).toContain('分析下仓库里插件清单的设计方案');
    expect(sentPrompts[0]!.text).toContain('still running');

    // Finish Codex turn 1 and also finish main's turn.
    recordCompletedTurn(store.getSession(res1.turns[0]!.seatSessionId), store.getRun(res1.turns[0]!.seatRunId), '你觉得呢', '我先看下清单结构。');
    recordCompletedTurn(mainSession, runningMain, '分析下仓库里插件清单的设计方案', '结论是建议按声明式 manifest 收敛。');
    await new Promise(resolve => setTimeout(resolve, 30));

    // Next @Codex receives the completed main answer because the in-progress snapshot was not marked heard.
    await service.send(mainSession.id, {
      commandId: 'msg-live-2',
      text: '@Codex 现在主会话答完了，你再评估下',
      targets: [{ backendId: 'codex', label: 'Codex' }],
    });
    expect(sentPrompts[1]!.text).toContain('结论是建议按声明式 manifest 收敛。');

    // Guest can call room_read to list turns and paginate full text of any turn.
    const seat = store.getSession(res1.turns[0]!.seatSessionId);
    const list = await service.readRoom(seat, {});
    expect(list.totalTurns).toBeGreaterThanOrEqual(2);
    const page1 = await service.readRoom(seat, { turn: 1, offset: 0, limit: 8 });
    expect(page1.answer).toBe('结论是建议按声明');
    expect(page1.hasMore).toBe(true);
    const page2 = await service.readRoom(seat, { turn: 1, offset: page1.nextOffset, limit: 100 });
    expect(`${page1.answer}${page2.answer}`).toBe('结论是建议按声明式 manifest 收敛。');
    expect(page2.hasMore).toBe(false);

    // Main renderForMain symmetrically sees an in-progress guest turn without marking it heard.
    const mainRunDuringGuest = store.acceptNativeRun(mainSession.id, 'c-main-sym', { text: '主会话看看 Codex 在干嘛', attachmentIds: [], context: [] }, { mode: 'agent' });
    const symRender = await service.renderForMain(mainRunDuringGuest, mainRunDuringGuest.native!.input);
    expect(symRender.text).toContain('still running');
    service.close();
  });

  it('refuses to fall back when a member pinned to traex is unavailable, and enforces read-only on reused parallel seats', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'riffet-room-guard-'));
    dirs.push(dir);
    const store = new Store(':memory:');
    const project = store.createProject(dir, 'Guard Project');
    const mainSession = store.createSession({ projectId: project.id, kind: 'native', title: 'Main', backendId: 'claude', backendProfileId: 'default' });
    const traexMember = {
      id: 'm-traex', name: 'TRAE Member', projectId: project.id, scope: { kind: 'project' as const, projectIds: [project.id] },
      target: { backendId: 'traex' as const }, capabilities: { workspace: true, orchestrate: false, workbenchAdmin: false },
      description: '', instructions: '', dispatch: 'edits' as const, dailyRuns: 30, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    const approvals: Array<string | undefined> = [];
    const catalog: NativeBackendCatalogEntry[] = [
      {
        backendId: 'claude', label: 'Claude', available: true, models: [],
        profiles: [{ id: 'default', backendId: 'claude', name: 'Default', isDefault: true }],
        capabilities: { backendId: 'claude', label: 'Claude', interactionTransport: 'protocol', supportsResume: true, supportsHistory: true, supportsRiffetTools: true, supportsStandingMember: true, supportsModelSelection: true, supportsModeSelection: false, modes: [], supportsPermissionSelection: true, permissions: [], supportsInterrupt: true, supportsSteer: true },
      },
      {
        backendId: 'codex', label: 'Codex', available: true, models: [],
        profiles: [{ id: 'default', backendId: 'codex', name: 'Default', isDefault: true }],
        capabilities: { backendId: 'codex', label: 'Codex', interactionTransport: 'protocol', supportsResume: true, supportsHistory: true, supportsRiffetTools: true, supportsStandingMember: true, supportsModelSelection: true, supportsModeSelection: false, modes: [], supportsPermissionSelection: true, permissions: [], supportsInterrupt: true, supportsSteer: true, consultPermission: 'read-only' },
      },
      {
        backendId: 'traex', label: 'TRAE', available: false, models: [],
        profiles: [{ id: 'default', backendId: 'traex', name: 'Default', isDefault: true }],
        capabilities: { backendId: 'traex', label: 'TRAE', interactionTransport: 'protocol', supportsResume: true, supportsHistory: true, supportsRiffetTools: true, supportsStandingMember: true, supportsModelSelection: true, supportsModeSelection: false, modes: [], supportsPermissionSelection: true, permissions: [], supportsInterrupt: true, supportsSteer: true, consultPermission: 'read-only' },
      },
    ];
    const timeline: RoomTimelineReader = {
      ready: async () => undefined, outline: () => ({ turns: [] }), turnText: () => undefined, page: () => ({ rows: [] }),
      outputs: () => ({ items: [], total: 0 }), subscribe: () => () => {},
    };
    const service = new RoomService({
      store, timeline,
      team: () => ({ find: id => id === traexMember.id ? traexMember as never : undefined }),
      agents: async () => catalog,
      capabilities: async id => catalog.find(c => c.backendId === id)?.capabilities,
      cancel: () => {}, interruptRun: async () => {}, label: id => id,
      orchestration: {
        async start(body, text, origin, ids) {
          approvals.push(body.approval);
          return store.createNativeSubmission(ids.sessionId, { projectId: body.projectId, title: body.title, backendId: body.backendId, backendProfileId: body.backendProfileId, approval: body.approval, origin }, ids.commandId, { text, attachmentIds: [], context: [] }).session;
        },
        message(sessionId, text, commandId, options) {
          approvals.push(options?.approval);
          const s = store.getSession(sessionId);
          return store.acceptNativeRun(sessionId, commandId, { text, attachmentIds: [], context: [] }, { model: s.model, mode: s.mode, approval: options?.approval ?? s.approval });
        },
      },
    });
    await expect(service.send(mainSession.id, { commandId: 'm1', text: '@TRAE hello', targets: [{ backendId: 'traex', memberId: traexMember.id, label: 'TRAE' }] })).rejects.toMatchObject({ code: 'AGENT_UNAVAILABLE' });
    // First solo turn opens Codex seat without read-only restriction.
    const t1 = await service.send(mainSession.id, { commandId: 'c1', text: '@Codex check', targets: [{ backendId: 'codex', label: 'Codex' }] });
    seedNativeRun(store, t1.turns[0]!.seatRunId, ['queued'], { delivery: 'observed', nativeMessageId: 'm1', nativeTurnId: 't1' }, { state: 'completed' });
    // Parallel fan-out reusing the same seat MUST enforce consultPermission ('read-only').
    const t2 = await service.send(mainSession.id, { commandId: 'c2', text: '@Codex @Claude compare', includeMain: true, targets: [{ backendId: 'codex', label: 'Codex' }] });
    expect(store.getRun(t2.turns[0]!.seatRunId).native?.config.approval).toBe('read-only');
    expect(approvals.at(-2)).toBe('read-only');
    service.close();
  });

  it('restores default approval on subsequent solo turns after an initial parallel fan-out', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'riffet-room-approval-'));
    dirs.push(dir);
    const store = new Store(':memory:');
    const project = store.createProject(dir, 'Approval Project');
    const mainSession = store.createSession({ projectId: project.id, kind: 'native', title: 'Main', backendId: 'claude', backendProfileId: 'default' });
    const approvals: Array<string | undefined> = [];
    const catalog: NativeBackendCatalogEntry[] = [
      {
        backendId: 'claude', label: 'Claude', available: true, models: [],
        profiles: [{ id: 'default', backendId: 'claude', name: 'Default', isDefault: true }],
        capabilities: { backendId: 'claude', label: 'Claude', interactionTransport: 'protocol', supportsResume: true, supportsHistory: true, supportsRiffetTools: true, supportsStandingMember: true, supportsModelSelection: true, supportsModeSelection: false, modes: [], supportsPermissionSelection: true, permissions: [], supportsInterrupt: true, supportsSteer: true },
      },
      {
        backendId: 'codex', label: 'Codex', available: true, models: [],
        profiles: [{ id: 'default', backendId: 'codex', name: 'Default', isDefault: true }],
        capabilities: {
          backendId: 'codex', label: 'Codex', interactionTransport: 'protocol', supportsResume: true, supportsHistory: true,
          supportsRiffetTools: true, supportsStandingMember: true, supportsModelSelection: true, supportsModeSelection: false,
          modes: [], supportsPermissionSelection: true,
          permissions: [{ id: 'read-only', label: 'Read-only' }, { id: 'full-access', label: 'Full access' }],
          defaultPermission: 'full-access', consultPermission: 'read-only', supportsInterrupt: true, supportsSteer: true,
        },
      },
    ];
    const timeline: RoomTimelineReader = {
      ready: async () => undefined, outline: () => ({ turns: [] }), turnText: () => undefined, page: () => ({ rows: [] }),
      outputs: () => ({ items: [], total: 0 }), subscribe: () => () => {},
    };
    const service = new RoomService({
      store, timeline,
      agents: async () => catalog,
      capabilities: async id => catalog.find(c => c.backendId === id)?.capabilities,
      cancel: () => {}, interruptRun: async () => {}, label: id => id,
      orchestration: {
        async start(body, text, origin, ids) {
          approvals.push(body.approval);
          return store.createNativeSubmission(ids.sessionId, { projectId: body.projectId, title: body.title, backendId: body.backendId, backendProfileId: body.backendProfileId, approval: body.approval, origin }, ids.commandId, { text, attachmentIds: [], context: [] }).session;
        },
        message(sessionId, text, commandId, options) {
          approvals.push(options?.approval);
          const s = store.getSession(sessionId);
          return store.acceptNativeRun(sessionId, commandId, { text, attachmentIds: [], context: [] }, { model: s.model, mode: s.mode, approval: options?.approval ?? s.approval });
        },
      },
    });
    const t1 = await service.send(mainSession.id, { commandId: 'p1', text: '@Codex @Claude compare', includeMain: true, targets: [{ backendId: 'codex', label: 'Codex' }] });
    expect(store.getRun(t1.turns[0]!.seatRunId).native?.config.approval).toBe('read-only');
    seedNativeRun(store, t1.turns[0]!.seatRunId, ['queued'], { delivery: 'observed', nativeMessageId: 'm1', nativeTurnId: 't1' }, { state: 'completed' });
    const t2 = await service.send(mainSession.id, { commandId: 'p2', text: '@Codex apply fix', targets: [{ backendId: 'codex', label: 'Codex' }] });
    expect(store.getRun(t2.turns[0]!.seatRunId).native?.config.approval).toBe('full-access');
    expect(approvals.at(-1)).toBe('full-access');
    service.close();
  });

  it('interrupts a dispatched running guest turn instead of failing with RUN_ALREADY_DISPATCHED', async () => {
    const { store, mainSession, service, cancelled, interrupted, setPartialAnswer } = setup();
    const res = await service.send(mainSession.id, {
      commandId: 'stop-running-1',
      text: '@Codex 产出一篇长文档',
      targets: [{ backendId: 'codex', label: 'Codex' }],
    });
    const turn = res.turns[0]!;
    const seatSession = store.getSession(turn.seatSessionId);
    const seatRun = store.getRun(turn.seatRunId);
    seedNativeRun(store, seatRun.id, ['queued', 'preparing', 'dispatching', 'input_sent', 'observed'], { delivery: 'observed' }, { state: 'running' });
    setPartialAnswer(seatSession, seatRun, turn.userPrompt, '已完成前半段草稿。');

    const stopped = await service.cancelTurn(mainSession.id, turn.id);
    expect(cancelled).toHaveLength(0);
    expect(interrupted).toEqual([{ sessionId: turn.seatSessionId, runId: turn.seatRunId }]);
    expect(stopped.status).toBe('cancelled');
    expect(stopped.answerText).toBe('已完成前半段草稿。');
    service.close();
  });

  it('falls back to interruptRun when queued cancel races with dispatch', async () => {
    const { store, mainSession, service, cancelled, interrupted, setOnCancel } = setup();
    const res = await service.send(mainSession.id, {
      commandId: 'stop-race-1',
      text: '@Codex 检查接口',
      targets: [{ backendId: 'codex', label: 'Codex' }],
    });
    const turn = res.turns[0]!;
    setOnCancel((_sessionId, runId) => {
      seedNativeRun(store, runId, ['queued', 'preparing', 'dispatching', 'input_sent', 'observed'], { delivery: 'observed' }, { state: 'running' });
      throw new AppError('RUN_ALREADY_DISPATCHED', 'The message may already be running; use Stop instead', 409);
    });

    const stopped = await service.cancelTurn(mainSession.id, turn.id);
    expect(cancelled).toHaveLength(1);
    expect(interrupted).toEqual([{ sessionId: turn.seatSessionId, runId: turn.seatRunId }]);
    expect(stopped.status).toBe('cancelled');
    service.close();
  });

  it('preserves completed result when stop races with natural completion and keeps turn running on unconfirmed stop', async () => {
    const { store, mainSession, service, interrupted, setOnInterruptRun, recordCompletedTurn } = setup();
    const res1 = await service.send(mainSession.id, {
      commandId: 'stop-complete-race',
      text: '@Codex 总结改动',
      targets: [{ backendId: 'codex', label: 'Codex' }],
    });
    const turn1 = res1.turns[0]!;
    const seatSession = store.getSession(turn1.seatSessionId);
    const seatRun1 = store.getRun(turn1.seatRunId);
    seedNativeRun(store, seatRun1.id, ['queued', 'preparing', 'dispatching', 'input_sent', 'observed'], { delivery: 'observed' }, { state: 'running' });
    setOnInterruptRun(async () => {
      recordCompletedTurn(seatSession, seatRun1, turn1.userPrompt, '已经全部总结完成。');
      throw new AppError('NATIVE_STOP_TARGET_CHANGED', 'The original task changed; no stop was sent', 409);
    });

    const settled = await service.cancelTurn(mainSession.id, turn1.id);
    expect(settled.status).toBe('completed');
    expect(settled.answerText).toBe('已经全部总结完成。');

    const res2 = await service.send(mainSession.id, {
      commandId: 'stop-unconfirmed',
      text: '@Codex 再查一次',
      targets: [{ backendId: 'codex', label: 'Codex' }],
    });
    const turn2 = res2.turns[0]!;
    seedNativeRun(store, turn2.seatRunId, ['queued', 'preparing', 'dispatching', 'input_sent', 'observed'], { delivery: 'observed' }, { state: 'running' });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    setOnInterruptRun(async () => {
      await gate;
      throw new AppError('NATIVE_STOP_UNCONFIRMED', 'The stop has not been confirmed', 409);
    });

    const first = service.cancelTurn(mainSession.id, turn2.id);
    const second = service.cancelTurn(mainSession.id, turn2.id);
    release();
    await expect(first).rejects.toMatchObject({ code: 'NATIVE_STOP_UNCONFIRMED' });
    await expect(second).rejects.toMatchObject({ code: 'NATIVE_STOP_UNCONFIRMED' });
    expect(interrupted.filter(item => item.runId === turn2.seatRunId)).toHaveLength(1);
    expect(service.snapshot(mainSession.id).turns.find(item => item.id === turn2.id)?.status).toBe('running');
    service.close();
  });
});
