import type { InboxAction, NativeStatus, Run, SessionControlSnapshot } from '@contracts';
import type { TimelineItem } from '../session/model';
import { isSteerRun, isTurnLive, runOccupying, runStatusIn } from '../../../../../packages/timeline/src/standing';

/**
 * Resolves the latest retryable failed turn from durable conversation state only.
 * Transient control-plane states (model/config switches, CLI restarts, in-flight sends) must NOT
 * clear this id — doing so unmounts the Retry button inside `StatusRow`, invalidates `rowContext`,
 * and triggers vertical jumps in the transcript. Those states guard execution in `retryFailedTurn`.
 */
export function findRetryableFailedRunId(runs: readonly Run[], retryEligible: boolean): string | undefined {
  if (!retryEligible) return undefined;
  const latestRun = [...runs]
    .filter((run) => run.native && !isSteerRun(run))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .at(-1);
  return latestRun && runStatusIn(latestRun, 'task_failed') && latestRun.native?.input.text.trim() ? latestRun.id : undefined;
}

/**
 * Separates historical failure-card terminal navigation from live delivery-recovery links:
 * - `failureTerminal`: stays available across transient `reconfigure`/`stop` blockages so switching
 *   models never unmounts the "打开终端" row inside historical `FailureNotice` cards.
 * - `userRunTerminal`: only yields when the active blockage itself owns terminal recovery.
 */
export function resolveTranscriptTerminalAccess(input: {
  supportsTerminal: boolean;
  terminalLive: boolean;
  drawer: boolean;
  archived: boolean;
  blockageOwnsTerminal: boolean;
}): { failureTerminal: boolean; userRunTerminal: boolean } {
  const base = input.supportsTerminal && input.terminalLive && !input.drawer && !input.archived;
  return {
    failureTerminal: base,
    userRunTerminal: base && !input.blockageOwnsTerminal,
  };
}

/** Inbox actions keyed by the run id the dock renders. An entry id and its command id can name different copies. */
export function inboxActionsByRun(control: SessionControlSnapshot | undefined, runs: readonly Run[]): ReadonlyMap<string, readonly InboxAction[]> | undefined {
  if (!control) return undefined;
  const runIdByCommand = new Map<string, string>();
  for (const run of runs) {
    const prior = runIdByCommand.get(run.commandId);
    if (!prior || run.native?.fingerprint !== 'client-pending') runIdByCommand.set(run.commandId, run.id);
  }
  const actions = new Map<string, readonly InboxAction[]>();
  for (const entry of control.inbox) {
    actions.set(entry.id, entry.actions);
    const runId = runIdByCommand.get(entry.commandId);
    if (runId) actions.set(runId, entry.actions);
  }
  return actions;
}

/**
 * Whether the turn is causally working ahead of the status stream: once a run's receipt or same-turn
 * output arrives while the CLI is still starting (or before status catches up), 正在处理 and
 * TurnProcess must not lag behind output.
 */
export function turnActiveBeforeStatus(timeline: readonly TimelineItem[], runs: readonly Run[], phase: NativeStatus['phase'], preBusyPhase: boolean): boolean {
  const latestUserIndex = timeline.findLastIndex((item) => item.kind === 'user');
  const latestOutputIndex = timeline.findLastIndex((item) => item.kind !== 'user' && item.kind !== 'activity');
  const latestUser = latestUserIndex >= 0 && timeline[latestUserIndex]?.kind === 'user' ? timeline[latestUserIndex] : undefined;
  const latestOutput = latestOutputIndex >= 0 ? timeline[latestOutputIndex] : undefined;
  const latestUserRun = latestUser?.run;
  // Taken up (writing or waiting its echo) or its turn running; `busyAt` stays a time fact to read, not a deleted state field.
  const crossingWriteFence = (run: Run) => runStatusIn(run, 'sending', 'resuming', 'waiting_boundary', 'awaiting_receipt');
  const turnOutputActive = latestOutputIndex > latestUserIndex
    && Boolean(latestUser && latestOutput && (!latestUser.turn || !latestOutput.turn || latestUser.turn === latestOutput.turn))
    && Boolean(latestUserRun
      && (crossingWriteFence(latestUserRun) || isTurnLive(latestUserRun))
      && !latestUserRun.native?.timings?.busyAt
      && (preBusyPhase || phase === 'idle' || !isTurnLive(latestUserRun)));
  const runObservedActive = runs.some((run) => !run.native?.timings?.busyAt && (preBusyPhase || phase === 'idle')
    && (isTurnLive(run) || (runOccupying(run) && runStatusIn(run, 'outcome_unknown'))));
  return turnOutputActive || runObservedActive;
}
