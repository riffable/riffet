import type { InboxAction, NativeStatus, Run, SessionControlSnapshot } from '@contracts';
import type { TimelineItem } from '../session/model';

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
  const turnOutputActive = latestOutputIndex > latestUserIndex
    && Boolean(latestUser && latestOutput && (!latestUser.turn || !latestOutput.turn || latestUser.turn === latestOutput.turn))
    && Boolean(latestUserRun
      && (latestUserRun.state === 'running' || latestUserRun.state === 'queued')
      && !['queued', 'cancelled', 'failed', 'uncertain'].includes(latestUserRun.native?.delivery ?? '')
      && !latestUserRun.native?.timings?.busyAt
      && (preBusyPhase || latestUserRun.state === 'queued' || phase === 'idle'));
  const runObservedActive = runs.some((run) => !run.native?.queueReleasedAt
    && (run.state === 'running' || (run.state === 'queued' && (run.native?.delivery === 'observed' || Boolean(run.native?.nativeMessageId || run.native?.timings?.observedAt || run.native?.timings?.providerAcceptedAt))))
    && !run.native?.timings?.busyAt
    && (preBusyPhase || phase === 'idle'));
  return turnOutputActive || runObservedActive;
}
