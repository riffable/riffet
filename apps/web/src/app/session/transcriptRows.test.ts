import { describe, expect, it } from 'vitest';
import type { LaneToolSummary, NativeActivity } from '@contracts';
import { rowKeyForMessage } from './focus-message';
import type { TimelineItem } from './model';
import { createWarmSessionView, resetWarmSessionView, writeLaneToolSummaries, writeToolSummaries } from './sessionViewCache';
import { standingAt } from './standingSamples';
import { analyzeTranscriptTimeline, heldFooterRow, transcriptTurns, type TranscriptRow } from './transcriptRows';
import { buildLayout, estimateRowHeight } from './virtualRows';

const TURN = 'run:turn-1';
const AT = '2026-11-22T05:39:00.000Z';

function projected(sequence: number, type: string, data: Record<string, unknown> = {}): TimelineItem['event'] {
  const base = { sequence, sessionId: 'session-1', runId: 'turn-1', type, data, createdAt: AT };
  return { ...base, projectionKey: `event:${sequence}`, sourceEvents: [base] };
}

function user(sequence: number, text: string): TimelineItem {
  return { kind: 'user', turn: TURN, key: `user:${sequence}`, text, attachments: [], event: projected(sequence, 'user_message_chunk') };
}

function assistant(sequence: number, text: string, phase?: 'commentary' | 'final_answer'): TimelineItem {
  return { kind: 'assistant', turn: TURN, key: `asst:${sequence}`, text, ...(phase ? { phase } : {}), event: projected(sequence, 'agent_message_chunk') };
}

function tool(sequence: number, kind: string, toolName: string, status = 'completed'): TimelineItem {
  return { kind: 'tool', turn: TURN, key: `tool:${sequence}`, event: projected(sequence, 'tool_call', { toolCallId: `call-${sequence}`, kind, toolName, status }) };
}

function describeRow(row: TranscriptRow): string {
  if (row.type === 'process') return `process(${row.items.map(item => item.key).join(',')})`;
  if (row.type === 'trigger') return `trigger(${row.notices.length})`;
  return `${row.item.kind}:${row.item.key}:${row.footer}`;
}

describe('transcriptTurns interaction tool boundaries', () => {
  it('resolves saved reading positions on a displayed process row', () => {
    const timeline = [user(1, 'Review a file'), tool(2, 'read', 'Read'), assistant(3, 'Review complete.')];
    const process = transcriptTurns(timeline, false, undefined).flatMap(turn => turn.rows).find(row => row.type === 'process')!;
    const focus = { messageId: process.key, itemKey: process.key, offset: 32 };

    expect(rowKeyForMessage(timeline, focus, () => false)).toBeUndefined();
    expect(rowKeyForMessage(timeline, focus, key => key === process.key)).toBe(process.key);
  });

  it('keeps unphased prose and AskQuestion outside TurnProcess when skipped and followed by a closing line', () => {
    const timeline: TimelineItem[] = [
      user(1, 'Unified tool calls?'),
      assistant(2, 'Checking files first.'),
      tool(3, 'read', 'Read'),
      assistant(4, 'Full design proposal with 4 layers of changes.'),
      tool(5, 'question', 'AskQuestion'),
      assistant(6, 'Let me know your preference.'),
    ];
    const [turn] = transcriptTurns(timeline, false, undefined);
    expect(turn?.rows.map(describeRow)).toEqual([
      'user:user:1:none',
      'process(asst:2,tool:3)',
      'assistant:asst:4:none',
      'tool:tool:5:none',
      'assistant:asst:6:shown',
    ]);
    const process = turn!.rows[1]!;
    expect(process.type === 'process' && process.canAutoFold).toBe(true);
  });

  it('prevents post-answer tools from swallowing pre-question prose in the same turn', () => {
    const timeline: TimelineItem[] = [
      user(1, 'Review and fix'),
      tool(2, 'read', 'Read'),
      assistant(3, 'Detailed analysis before asking.'),
      tool(4, 'question', 'AskQuestion'),
      assistant(5, 'Applying your chosen option.'),
      tool(6, 'edit', 'StrReplace'),
      assistant(7, 'All edits completed.'),
    ];
    const [turn] = transcriptTurns(timeline, false, undefined);
    expect(turn?.rows.map(describeRow)).toEqual([
      'user:user:1:none',
      'process(tool:2)',
      'assistant:asst:3:none',
      'tool:tool:4:none',
      'process(asst:5,tool:6)',
      'assistant:asst:7:shown',
    ]);
    const firstProcess = turn!.rows[1]!;
    const secondProcess = turn!.rows[4]!;
    expect(firstProcess.type === 'process' && firstProcess.canAutoFold).toBe(true);
    expect(secondProcess.type === 'process' && secondProcess.canAutoFold).toBe(true);
  });

  it('keeps plan review tools outside TurnProcess and carries the turn footer when the turn ends on the plan', () => {
    const timeline: TimelineItem[] = [
      user(1, 'Make a plan'),
      tool(2, 'read', 'Read'),
      assistant(3, 'Summary before plan review.'),
      tool(4, 'plan', 'ExitPlanMode'),
    ];
    const [turn] = transcriptTurns(timeline, false, undefined);
    expect(turn?.rows.map(describeRow)).toEqual([
      'user:user:1:none',
      'process(tool:2)',
      'assistant:asst:3:none',
      'tool:tool:4:shown',
    ]);
    const process = turn!.rows[1]!;
    expect(process.type === 'process' && process.canAutoFold).toBe(true);
    const planRow = turn!.rows[3]!;
    expect(planRow.type === 'item' && planRow.answerText).toBe('Summary before plan review.');
  });

  it('keeps pre-Ask process blocks expanded while waiting and while post-Ask work runs, then folds all segments together once the turn completes', () => {
    // 1. Waiting for answer with pre-question prose (no phase): pre-Ask stays open while the turn is active.
    const waitingTimeline: TimelineItem[] = [
      user(1, 'Coloring rules feel off'),
      { kind: 'thought', turn: TURN, key: 'thought:2', text: 'Checking rules.', channel: 'thinking', event: projected(2, 'agent_thought_chunk') },
      assistant(3, 'Here are the two directions. Which do you prefer?'),
      tool(4, 'question', 'AskQuestion', 'in_progress'),
    ];
    const [waitingTurn] = transcriptTurns(waitingTimeline, true, undefined);
    const waitingBeforeAsk = waitingTurn!.rows[1]!;
    expect(waitingBeforeAsk.type === 'process' && !waitingBeforeAsk.running && !waitingBeforeAsk.canAutoFold).toBe(true);

    // 2. Answered and continuing in the same turn: pre-Ask is finished (`running: false`) but stays expanded (`canAutoFold: false`).
    const continuingTimeline: TimelineItem[] = [
      user(1, 'Coloring rules feel off'),
      { kind: 'thought', turn: TURN, key: 'thought:2', text: 'Checking rules.', channel: 'thinking', event: projected(2, 'agent_thought_chunk') },
      assistant(3, 'Here are the two directions. Which do you prefer?'),
      tool(4, 'question', 'AskQuestion', 'completed'),
      tool(5, 'search', 'Grep', 'completed'),
      assistant(6, 'Applying the unified rule.'),
      tool(7, 'edit', 'StrReplace', 'in_progress'),
    ];
    const [turn] = transcriptTurns(continuingTimeline, true, undefined);
    expect(turn?.rows.map(describeRow)).toEqual([
      'user:user:1:none',
      'process(thought:2)',
      'assistant:asst:3:none',
      'tool:tool:4:none',
      'process(tool:5,asst:6,tool:7)',
    ]);
    const beforeAsk = turn!.rows[1]!;
    const afterAsk = turn!.rows[4]!;
    expect(beforeAsk.type === 'process' && beforeAsk.running).toBe(false);
    expect(beforeAsk.type === 'process' && beforeAsk.canAutoFold).toBe(false);
    expect(afterAsk.type === 'process' && afterAsk.running).toBe(true);
    expect(afterAsk.type === 'process' && afterAsk.canAutoFold).toBe(false);

    // 3. Final answer streaming while the turn is still running: both segments stay expanded.
    const streamingFinal: TimelineItem[] = [
      user(1, 'Coloring rules feel off'),
      { kind: 'thought', turn: TURN, key: 'thought:2', text: 'Checking rules.', channel: 'thinking', event: projected(2, 'agent_thought_chunk') },
      assistant(3, 'Here are the two directions. Which do you prefer?'),
      tool(4, 'question', 'AskQuestion', 'completed'),
      tool(5, 'search', 'Grep', 'completed'),
      assistant(6, 'Applying the unified rule.'),
      tool(7, 'edit', 'StrReplace', 'completed'),
      assistant(8, 'Updated the coloring rules.'),
    ];
    const [streamingTurn] = transcriptTurns(streamingFinal, true, undefined);
    expect(streamingTurn!.rows[1]!.type === 'process' && streamingTurn!.rows[1]!.canAutoFold).toBe(false);
    expect(streamingTurn!.rows[4]!.type === 'process' && streamingTurn!.rows[4]!.canAutoFold).toBe(false);

    // 4. Whole turn finishes normally: both process segments become auto-foldable together.
    const [completedTurn] = transcriptTurns(streamingFinal, false, undefined);
    expect(completedTurn!.rows[1]!.type === 'process' && completedTurn!.rows[1]!.canAutoFold).toBe(true);
    expect(completedTurn!.rows[4]!.type === 'process' && completedTurn!.rows[4]!.canAutoFold).toBe(true);
  });

  it('does not treat AskQuestion alone as a final answer or fold earlier segments on failed/no-answer turns', () => {
    // Claude-style flow: commentary inside Process A -> AskUserQuestion -> Process B -> ends without final answer.
    const noFinalAnswer: TimelineItem[] = [
      user(1, 'Connect TSP'),
      tool(2, 'read', 'Read', 'completed'),
      assistant(3, 'Need the PSM name.', 'commentary'),
      tool(4, 'question', 'AskUserQuestion', 'completed'),
      tool(5, 'edit', 'Edit', 'completed'),
    ];
    const [endedNoAnswer] = transcriptTurns(noFinalAnswer, false, undefined);
    expect(endedNoAnswer!.rows.map(describeRow)).toEqual([
      'user:user:1:none',
      'process(tool:2,asst:3)',
      'tool:tool:4:none',
      'process(tool:5)',
    ]);
    expect(endedNoAnswer!.rows[1]!.type === 'process' && endedNoAnswer!.rows[1]!.canAutoFold).toBe(false);
    expect(endedNoAnswer!.rows[3]!.type === 'process' && endedNoAnswer!.rows[3]!.canAutoFold).toBe(false);

    // Multi-Ask turn with final answer: all three segments wait until completion and fold together.
    const multiAsk: TimelineItem[] = [
      user(1, 'Connect TSP'),
      tool(2, 'read', 'Read', 'completed'),
      tool(3, 'question', 'AskUserQuestion', 'completed'),
      tool(4, 'search', 'Grep', 'completed'),
      tool(5, 'question', 'AskUserQuestion', 'completed'),
      tool(6, 'edit', 'Edit', 'completed'),
      assistant(7, 'All set.', 'final_answer'),
    ];
    const [multiRunning] = transcriptTurns(multiAsk, true, undefined);
    expect(multiRunning!.rows.filter(r => r.type === 'process').map(r => r.canAutoFold)).toEqual([false, false, false]);
    const [multiDone] = transcriptTurns(multiAsk, false, undefined);
    expect(multiDone!.rows.filter(r => r.type === 'process').map(r => r.canAutoFold)).toEqual([true, true, true]);

    // Turn failed via outline status: pre-Ask process must not bypass turnStatus and fold.
    const [failedTurn] = transcriptTurns(multiAsk, false, undefined, undefined, undefined, new Map([[TURN, 'failed']]));
    expect(failedTurn!.rows.filter(r => r.type === 'process').map(r => r.canAutoFold)).toEqual([false, false, false]);

    // Turn interrupted via outline status: neither pre-Ask nor post-Ask folds.
    const [stoppedTurn] = transcriptTurns(multiAsk, false, undefined, undefined, undefined, new Map([[TURN, 'interrupted']]));
    expect(stoppedTurn!.rows.filter(r => r.type === 'process').map(r => r.canAutoFold)).toEqual([false, false, false]);
  });

  it('keeps the running process block active when an unreceived steer sits at the end of the turn', () => {
    const unreceivedSteer: TimelineItem = {
      kind: 'user',
      turn: TURN,
      key: 'user:steer-pending',
      text: 'also check edge cases',
      attachments: [],
      event: projected(3, 'user_message_chunk'),
      run: {
        id: 'run-steer',
        sessionId: 's1',
        commandId: 'cmd-steer',
        prompt: 'also check edge cases',
        state: 'queued',
        createdAt: '2026-01-01T00:00:03.000Z',
        updatedAt: '2026-01-01T00:00:03.000Z',
        native: {
          delivery: 'preparing',
          intent: 'steer',
          standing: standingAt('sending', 'steer'),
          ownerRunId: 'run-1',
          nativeTurnId: 'turn-1',
          input: { text: 'also check edge cases', attachmentIds: [], context: [] },
          attempt: 1,
        },
      } as never,
    };
    const timeline: TimelineItem[] = [
      user(1, 'Run checks'),
      tool(2, 'shell', 'Shell', 'in_progress'),
      unreceivedSteer,
    ];
    const [turn] = transcriptTurns(timeline, true, undefined);
    const process = turn!.rows.find(row => row.type === 'process');
    expect(process && process.type === 'process' && process.running).toBe(true);
    expect(process && process.type === 'process' && process.interrupted).toBe(false);
  });

  it('moves the held footer to trailing work after a mid-turn final_answer and settles on the true end', () => {
    const runningTimeline: TimelineItem[] = [
      user(1, 'Build and deploy'),
      tool(2, 'execute', 'Run', 'completed'),
      assistant(3, 'Please push the wrapper branch.', 'final_answer'),
      tool(4, 'execute', 'Run', 'in_progress'),
    ];
    const [runningTurn] = transcriptTurns(runningTimeline, true, undefined);
    const runningRows = runningTurn!.rows;
    expect(runningRows.map(describeRow)).toEqual([
      'user:user:1:none',
      'process(tool:2)',
      'assistant:asst:3:none',
      'process(tool:4)',
    ]);
    const firstProcess = runningRows[1]!;
    const trailingProcess = runningRows[3]!;
    expect(firstProcess.type === 'process' && !firstProcess.running && !firstProcess.canAutoFold && firstProcess.footer === 'none').toBe(true);
    expect(trailingProcess.type === 'process' && trailingProcess.running && trailingProcess.footer === 'held').toBe(true);
    expect(heldFooterRow(runningRows)).toBe(trailingProcess.key);

    // Settling without another reply puts the footer on the trailing process block, copying the earlier prose.
    const endedOnProcess: TimelineItem[] = [
      runningTimeline[0]!,
      runningTimeline[1]!,
      runningTimeline[2]!,
      tool(4, 'execute', 'Run', 'completed'),
    ];
    const [endedTurn] = transcriptTurns(endedOnProcess, false, undefined);
    const endedTrailing = endedTurn!.rows[3]!;
    expect(endedTurn!.rows[2]!.type === 'item' && endedTurn!.rows[2]!.footer === 'none').toBe(true);
    expect(endedTrailing.type === 'process' && endedTrailing.footer === 'shown' && endedTrailing.answerText === 'Please push the wrapper branch.').toBe(true);

    // A later final_answer takes back the turn footer and allows the trailing process to fold.
    const settledTimeline: TimelineItem[] = [
      ...endedOnProcess,
      assistant(5, 'Package built and uploaded.', 'final_answer'),
    ];
    const [settledTurn] = transcriptTurns(settledTimeline, false, undefined);
    expect(settledTurn!.rows.map(describeRow)).toEqual([
      'user:user:1:none',
      'process(tool:2)',
      'assistant:asst:3:none',
      'process(tool:4)',
      'assistant:asst:5:shown',
    ]);
    expect(settledTurn!.rows[3]!.type === 'process' && settledTurn!.rows[3]!.canAutoFold).toBe(true);
  });

  it('keeps the footer on a final_answer when only a same-turn task_notification follows it', () => {
    const timeline: TimelineItem[] = [
      user(1, 'Run in background'),
      assistant(2, 'Started in background.', 'final_answer'),
      { kind: 'task_notification', turn: TURN, key: 'notice:3', taskKind: 'shell', status: 'completed', title: 'build', event: projected(3, 'task_notification') },
    ];
    const [turn] = transcriptTurns(timeline, false, undefined);
    expect(turn!.rows[1]!.type === 'item' && turn!.rows[1]!.footer === 'shown').toBe(true);
  });

  it('surfaces completed image_generation with an image outside TurnProcess without unfolding earlier commentary', () => {
    const imageTool = (sequence: number, status: string, withImage: boolean): TimelineItem => ({
      kind: 'tool',
      turn: TURN,
      key: `tool:${sequence}`,
      event: projected(sequence, 'tool_call', {
        toolCallId: `call-${sequence}`,
        kind: 'image_generation',
        toolName: 'Generate image',
        status,
        ...(withImage ? { content: [{ type: 'content', content: { type: 'image', path: '/tmp/generated.png' } }] } : {}),
      }),
    });

    // While generating (even with an early preview image) or on failure, the tool stays inside TurnProcess.
    const [runningTurn] = transcriptTurns([user(1, 'Draw'), assistant(2, 'Planning...', 'commentary'), imageTool(3, 'in_progress', true)], true, undefined);
    expect(runningTurn!.rows.map(describeRow)).toEqual(['user:user:1:none', 'process(asst:2,tool:3)']);

    const [failedTurn] = transcriptTurns([user(1, 'Draw'), assistant(2, 'Planning...', 'commentary'), imageTool(3, 'failed', false), assistant(4, 'Failed.', 'final_answer')], false, undefined);
    expect(failedTurn!.rows.map(describeRow)).toEqual(['user:user:1:none', 'process(asst:2,tool:3)', 'assistant:asst:4:shown']);

    // Once completed with an image, it stands outside TurnProcess, while earlier commentary (phased or unphased) remains folded.
    const [completedTurn] = transcriptTurns([user(1, 'Draw'), assistant(2, 'Planning...'), imageTool(3, 'completed', true), assistant(4, 'Here is your meme.', 'final_answer')], false, undefined);
    expect(completedTurn!.rows.map(describeRow)).toEqual(['user:user:1:none', 'process(asst:2)', 'tool:tool:3:none', 'assistant:asst:4:shown']);
    expect(completedTurn!.rows[1]!.type === 'process' && completedTurn!.rows[1]!.canAutoFold).toBe(true);

    // When the turn ends directly on the generated image without trailing prose, the image carries the footer and preceding process folds.
    const [imageOnlyTurn] = transcriptTurns([user(1, 'Draw'), assistant(2, 'Planning...', 'commentary'), imageTool(3, 'completed', true)], false, undefined);
    expect(imageOnlyTurn!.rows.map(describeRow)).toEqual(['user:user:1:none', 'process(asst:2)', 'tool:tool:3:shown']);
    expect(imageOnlyTurn!.rows[1]!.type === 'process' && imageOnlyTurn!.rows[1]!.canAutoFold).toBe(true);
  });

  it('reuses cached turn analysis for identical timeline inputs and invalidates on changes', () => {
    const timeline: TimelineItem[] = [user(1, 'Check status'), tool(2, 'read', 'Read'), assistant(3, 'Done.')];
    const first = analyzeTranscriptTimeline(timeline, true, 'turn-1');
    const second = analyzeTranscriptTimeline(timeline, true, 'turn-1');
    expect(second.items).toBe(first.items);
    expect(second.analysis).toBe(first.analysis);

    const idle = analyzeTranscriptTimeline(timeline, false, 'turn-1');
    expect(idle.analysis).not.toBe(first.analysis);

    const otherTurn = analyzeTranscriptTimeline(timeline, true, 'turn-2');
    expect(otherTurn.analysis).not.toBe(first.analysis);

    const copied = [...timeline];
    const copiedResult = analyzeTranscriptTimeline(copied, true, 'turn-1');
    expect(copiedResult.analysis).not.toBe(first.analysis);
  });

  it('hides standalone linked activity rows via extraLinked when their launching tool is outside the window', () => {
    const linkedActivity: NativeActivity = {
      id: 'bg-1',
      kind: 'background_task',
      status: 'running',
      title: 'dev server',
      toolCallId: 'call-launch',
      startedAt: AT,
    };
    const standaloneActivity: TimelineItem = {
      kind: 'activity',
      turn: TURN,
      key: 'act:bg-1',
      activity: linkedActivity,
      event: projected(5, 'native_activity'),
    };
    const launchingTool: TimelineItem = {
      kind: 'tool',
      turn: TURN,
      key: 'tool:1',
      activity: linkedActivity,
      event: projected(1, 'tool_call', { toolCallId: 'call-launch', kind: 'execute', toolName: 'Bash', status: 'completed' }),
    };
    const windowTail: TimelineItem[] = [
      tool(4, 'read', 'Read', 'completed'),
      standaloneActivity,
      tool(6, 'edit', 'Edit', 'completed'),
      assistant(7, 'Done.', 'final_answer'),
    ];

    // Without extraLinked, the standalone activity stays inside the process block.
    const withoutExtra = transcriptTurns(windowTail, false, undefined);
    expect(withoutExtra[0]?.rows.map(describeRow)).toEqual([
      'process(tool:4,act:bg-1,tool:6)',
      'assistant:asst:7:shown',
    ]);

    // With extraLinked, the standalone activity is stripped identically to when the launching tool is in window.
    const extraLinked = [linkedActivity];
    const withExtra = transcriptTurns(windowTail, false, undefined, undefined, undefined, undefined, extraLinked);
    expect(withExtra[0]?.rows.map(describeRow)).toEqual([
      'process(tool:4,tool:6)',
      'assistant:asst:7:shown',
    ]);

    const withLaunchingTool = transcriptTurns([launchingTool, ...windowTail], false, undefined, undefined, undefined, undefined, extraLinked);
    expect(withLaunchingTool[0]?.rows.map(describeRow)).toEqual([
      'process(tool:1,tool:4,tool:6)',
      'assistant:asst:7:shown',
    ]);

    // Cache invalidates when extraLinked reference changes.
    const analysisA = analyzeTranscriptTimeline(windowTail, false, undefined, undefined);
    const analysisB = analyzeTranscriptTimeline(windowTail, false, undefined, extraLinked);
    expect(analysisA.items).not.toBe(analysisB.items);
    expect(analysisB.items.some(item => item.key === 'act:bg-1')).toBe(false);
  });
});

describe('estimateRowHeight', () => {
  it('differentiates row heights by kind, text length, and process foldability', () => {
    const shortUser = transcriptTurns([user(1, 'Hi')], false, undefined)[0]!.rows[0]!;
    const longUser = transcriptTurns([user(2, 'line\n'.repeat(20))], false, undefined)[0]!.rows[0]!;
    const shortAsst = transcriptTurns([user(1, 'Hi'), assistant(2, 'OK.', 'final_answer')], false, undefined)[0]!.rows[1]!;
    const longAsst = transcriptTurns([user(1, 'Hi'), assistant(2, 'x'.repeat(3000), 'final_answer')], false, undefined)[0]!.rows[1]!;
    const settledTurn = transcriptTurns([user(1, 'Run'), tool(2, 'read', 'Read'), tool(3, 'edit', 'Edit'), assistant(4, 'Done.', 'final_answer')], false, undefined)[0]!;
    const runningTurn = transcriptTurns([user(1, 'Run'), tool(2, 'read', 'Read'), tool(3, 'edit', 'Edit'), tool(4, 'execute', 'Bash', 'in_progress')], true, undefined)[0]!;
    const settledProcess = settledTurn.rows[1]!;
    const runningProcess = runningTurn.rows[1]!;
    const activityRow: TranscriptRow = {
      type: 'item',
      key: 'act:1',
      item: { kind: 'activity', turn: TURN, key: 'act:1', activity: { id: 'a1', kind: 'compaction', status: 'completed', title: 'Compacted' }, event: projected(1, 'native_activity') },
      gap: '',
      settled: true,
      footer: 'none',
      metrics: undefined,
      runId: undefined,
      stopped: false,
    };

    expect(estimateRowHeight(shortUser)).toBeGreaterThanOrEqual(56);
    expect(estimateRowHeight(shortUser)).toBeLessThan(estimateRowHeight(longUser));
    expect(estimateRowHeight(longUser)).toBeLessThanOrEqual(320);

    expect(estimateRowHeight(shortAsst)).toBeGreaterThanOrEqual(64);
    expect(estimateRowHeight(longAsst)).toBeGreaterThan(estimateRowHeight(shortAsst));
    expect(estimateRowHeight(longAsst)).toBeLessThanOrEqual(900);

    expect(estimateRowHeight(settledProcess)).toBe(44);
    expect(estimateRowHeight(runningProcess)).toBeGreaterThan(estimateRowHeight(settledProcess));
    expect(estimateRowHeight(activityRow)).toBe(48);

    const layout = buildLayout([shortUser, settledProcess, longAsst], new Map([[shortUser.key, 100]]));
    expect(layout.offsets[1]).toBe(100);
    expect(layout.offsets[2]).toBe(100 + 44);
    expect(layout.offsets[3]).toBe(100 + 44 + estimateRowHeight(longAsst));
  });
});

describe('sessionViewCache tool summaries', () => {
  it('hydrates linked activities, subagent briefs, and jobs monotonically from lane summaries', () => {
    const view = createWarmSessionView('session-warm');
    const summary: LaneToolSummary = {
      key: 'tool:10',
      seq: 10,
      toolCallId: 'call-sub-1',
      createdAt: AT,
      subagent: { lane: 'sub:call-sub-1', agentId: 'agent-1', running: true, title: 'Worker A', rows: 5 },
      brief: { title: 'Audit sync layer', detail: 'Check window independence' },
      activity: { id: 'act-10', kind: 'background_task', status: 'running', title: 'bg', toolCallId: 'call-sub-1' },
    };

    expect(writeLaneToolSummaries([summary], view)).toBe(true);
    expect(view.subagents.get('call-sub-1')?.running).toBe(true);
    expect(view.summaryBriefs.get('call-sub-1')).toEqual({ title: 'Audit sync layer', detail: 'Check window independence' });
    expect(view.linkedActivities.get('tool:10')?.id).toBe('act-10');

    // Older seq cannot overwrite newer summary.
    expect(writeLaneToolSummaries([{ ...summary, seq: 5, brief: { title: 'Stale' } }], view)).toBe(false);
    expect(view.summaryBriefs.get('call-sub-1')?.title).toBe('Audit sync layer');

    // Identical activity from window rows does not churn metadata.
    expect(writeToolSummaries([{
      key: 'tool:10', pos: 10, turn: TURN, seq: 10, rev: 1, kind: 'tool',
      activity: { id: 'act-10', kind: 'background_task', status: 'running', title: 'bg', toolCallId: 'call-sub-1' },
      event: { type: 'tool_call', data: { toolCallId: 'call-sub-1' }, createdAt: AT, lastAt: AT, sourceIds: [] },
    }], view)).toBe(false);

    resetWarmSessionView(view);
    expect(view.subagents.get('call-sub-1')).toBeUndefined();
    expect(view.summaryBriefs.size).toBe(0);
    expect(view.linkedActivities.size).toBe(0);
  });
});
