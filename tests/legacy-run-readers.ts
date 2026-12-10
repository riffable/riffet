// Frozen copies of what web (and, where noted, Kotlin) read from the older fields before the
// `run.native.standing` migration. Not production code: both parity tests (`tests/run-standing-parity.test.ts`,
// `tests/web-standing-parity.test.ts`) import these to hold the server's `standingOf` and the migrated web
// readers against what the client used to compute, without either test calling the other's live code.
import type { Run, SessionControlSnapshot } from '../packages/contracts/src/index.js';
import type { TimelineItem } from '../packages/timeline/src/model.js';

export const legacyHasNativeInputReceipt = (run: Run | undefined): boolean => {
  const native = run?.native;
  if (!native) return false;
  return Boolean(native.nativeMessageId || native.timings?.observedAt || native.timings?.providerAcceptedAt)
    || native.delivery === 'observed' || native.stage === 'provider_failed' || native.stage === 'turn_outcome_unknown';
};

export const legacySteerFellBack = (run: Run): boolean => {
  const native = run.native;
  return Boolean(native && native.intent !== 'steer' && (native.stage === 'steer_fallback' || native.timings?.fallbackAt !== undefined));
};

export function legacyNativeDeliveryStatus(run: Run, stopShown = true, hasTurnOutput = false): string {
  if (!run.native) return '';
  const native = run.native;
  const isSteer = native.intent === 'steer';
  const received = (!isSteer && (hasTurnOutput || run.state === 'running')) || legacyHasNativeInputReceipt(run);
  if (native.stage === 'stop_unconfirmed') return received ? 'outcome_unknown' : 'unconfirmed';
  if (legacySteerFellBack(run) && !['uncertain', 'failed', 'cancelled'].includes(native.delivery)) return 'steer_fallback';
  switch (native.delivery) {
    case 'queued': return received ? '' : 'sending';
    case 'preparing':
      if (received) return '';
      if (isSteer && native.stage === 'steer_waiting_boundary') return 'waiting_boundary';
      return native.stage === 'resuming' ? 'resuming' : 'sending';
    case 'dispatching': return received ? '' : 'sending';
    case 'input_sent':
      if (isSteer && native.stage === 'steer_confirmation') {
        return native.nativeMessageId || native.timings?.observedAt !== undefined ? '' : 'awaiting_receipt';
      }
      return received || run.state === 'completed' ? '' : 'sending';
    case 'observed': return '';
    case 'uncertain': return received ? 'outcome_unknown' : 'unconfirmed';
    case 'failed': return received ? 'task_failed' : 'send_failed';
    case 'cancelled': return native.stage === 'acknowledged' ? received ? 'outcome_unknown' : 'unconfirmed' : native.stage === 'turn_outcome_unknown' ? 'outcome_unknown' : native.nativeMessageId || run.state === 'interrupted' ? stopShown ? 'stopped' : '' : 'cancelled';
  }
}

export function legacySendPhase(run: Run): string | undefined {
  const native = run.native;
  if (!native) return undefined;
  switch (native.delivery) {
    case 'queued': return native.stage === 'http_pending' ? 'submitting' : 'queued';
    case 'preparing': case 'dispatching': return 'starting';
    case 'input_sent': case 'observed': return 'sent';
    default: return native.delivery;
  }
}

export function legacyNativeTaskOutcome(run: Run): 'unknown' | 'failed' | undefined {
  const native = run.native;
  if (!native) return undefined;
  const received = legacyHasNativeInputReceipt(run);
  if (native.stage === 'turn_outcome_unknown' || received && (native.delivery === 'uncertain' || native.stage === 'acknowledged')) return 'unknown';
  return received && native.delivery === 'failed' ? 'failed' : undefined;
}

export const legacyCanRestoreUnsentRun = (run: Run | undefined): boolean => {
  const native = run?.native;
  return run?.state === 'failed' && native?.delivery === 'failed'
    && (native.stage === 'steer_rejected' || native.stage === 'outbox_failure'
      || native.stage === 'prepare' && native.timings?.dispatchAt === undefined)
    && !native.nativeMessageId && native.timings?.observedAt === undefined && native.timings?.providerAcceptedAt === undefined;
};

/** `Timeline.tsx#needsCheck`. */
export const legacyNeedsCheck = (run: Run): boolean => Boolean(run.native && (run.native.delivery === 'uncertain' || run.native.stage === 'turn_outcome_unknown'
  || run.native.stage === 'acknowledged' || run.native.stage === 'stop_unconfirmed'));

/** `Timeline.tsx`: `recovery.canContinue && !queueReleasedAt`; a recovery exists only for a run that offered the check. */
export const legacyCanContinueFrom = (canContinue: boolean | undefined, run: Run): boolean => Boolean(canContinue) && legacyNeedsCheck(run) && !run.native!.queueReleasedAt;

export const legacyCancelButton = (run: Run): boolean => run.native?.delivery === 'queued' || run.native?.delivery === 'preparing' ? run.native.stage !== 'http_pending' : false;
export const legacyRetryButton = (run: Run): boolean => run.native?.delivery === 'uncertain' && run.native.stage === 'http_unknown';
export const legacyRunInProgress = (run: Run): boolean => Boolean(run.native) && (run.state === 'queued' || run.state === 'running');
export const legacyAcceptedPreparing = (run: Run): boolean => ['queued', 'running'].includes(run.state) && ['queued', 'preparing', 'dispatching', 'input_sent'].includes(run.native?.delivery ?? '');
export const legacyHeldUnconfirmed = (run: Run): boolean => run.native?.delivery === 'uncertain' && !run.native.queueReleasedAt;
export const legacyShareOpen = (run: Run): boolean => Boolean(run.native && ['queued', 'preparing', 'dispatching', 'input_sent', 'uncertain'].includes(run.native.delivery));
export const legacyIndicatorOwnsSend = (run: Run): boolean => run.native?.intent !== 'steer' && ['queued', 'preparing', 'dispatching', 'input_sent'].includes(run.native?.delivery ?? '');
export const legacyDeliveryError = (run: Run): boolean => Boolean(run.native && (run.native.delivery === 'failed' || run.native.delivery === 'uncertain' || run.native.stage === 'turn_outcome_unknown'));
export const legacyFailed = (run: Run): boolean => (run.state === 'failed' || run.native?.delivery === 'failed') && run.native?.delivery !== 'uncertain' && run.native?.stage !== 'acknowledged';
export const legacyWithdrawn = (run: Run): boolean => run.state === 'cancelled' && run.native?.delivery === 'cancelled' && !run.native.nativeMessageId;
export const legacyOpen = (run: Run): boolean => run.state === 'running' || run.state === 'queued';
export const legacyStopped = (run: Run): boolean => run.state === 'interrupted' || (run.state === 'cancelled' && run.native?.stage !== 'acknowledged');
export const legacyOutcomeUnknown = (run: Run): boolean => run.native?.stage === 'turn_outcome_unknown';
export const legacyKeepsInline = (run: Run): boolean => (['queued', 'running', 'failed'] as readonly string[]).includes(run.state)
  || (['queued', 'preparing', 'dispatching', 'input_sent', 'uncertain'] as readonly string[]).includes(run.native?.delivery ?? '');
export const legacyInQueue = (run: Run): boolean => run.native?.intent !== 'steer' && legacySendPhase(run) === 'queued';
export const legacyRetryHeld = (run: Run): boolean => run.native?.delivery === 'uncertain' && !run.native.queueReleasedAt;
export const legacySendingTurn = (run: Run): boolean => Boolean(run.native && run.native.intent !== 'steer' && !run.native.queueReleasedAt && run.state === 'queued'
  && ['queued', 'preparing', 'dispatching', 'input_sent'].includes(run.native.delivery)
  && !run.native.nativeMessageId && !run.native.timings?.observedAt && !run.native.timings?.providerAcceptedAt);

export function legacyTurnActive(runs: readonly Run[], timeline: readonly TimelineItem[], phase: string, preBusyPhase: boolean): boolean {
  const latestUserIndex = timeline.findLastIndex((item) => item.kind === 'user');
  const latestOutputIndex = timeline.findLastIndex((item) => item.kind !== 'user' && item.kind !== 'activity');
  const latestUserRun = timeline[latestUserIndex]?.kind === 'user' ? (timeline[latestUserIndex] as Extract<TimelineItem, { kind: 'user' }>).run : undefined;
  const turnOutputActive = latestOutputIndex > latestUserIndex && Boolean(latestUserRun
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

export function legacyStartingStopRun(run: Run, control?: SessionControlSnapshot): boolean {
  const detail = run.native;
  if (!detail || detail.intent || detail.queueReleasedAt || (run.state !== 'queued' && run.state !== 'running')) return false;
  if (detail.delivery === 'queued') {
    if (control?.inbox.some(item => item.commandId === run.commandId && item.placement === 'queued')) return false;
    return (detail.stage === 'http_pending' || control?.inbox.some(item => item.commandId === run.commandId && item.placement === 'sending')) === true;
  }
  return ['preparing', 'dispatching', 'input_sent', 'observed'].includes(detail.delivery);
}

export function legacyUnreceivedSteer(run: Run): boolean { return run.native?.intent === 'steer' && !legacyHasNativeInputReceipt(run); }

export function legacyPendingOf(run: Run): string | undefined {
  const native = run.native;
  if (run.state === 'failed' || native?.delivery === 'failed') return 'failed';
  if (native ? native.delivery === 'queued' : run.state === 'queued') return 'queued';
  if (native?.delivery === 'preparing') return 'preparing';
  return native && (native.nativeMessageId || native.delivery === 'observed') ? undefined : 'unconfirmed';
}

/** `timelineTurns.ts#isDispatchedUserRun`. */
export function legacyIsDispatchedUserRun(run: Run | undefined): boolean {
  if (!run) return false;
  const delivery = run.native?.delivery;
  if (delivery === 'queued' || delivery === 'preparing' || delivery === 'cancelled' || delivery === 'failed' || delivery === 'uncertain') return false;
  return run.state === 'running' || (run.state === 'queued' && (delivery === 'dispatching' || delivery === 'input_sent' || delivery === 'observed'));
}

/** `SessionComposer.kt#canRestoreUnsentMessage`, which the Android and iOS clients share. */
export function kotlinRestorable(r: Run): boolean {
  const native = r.native!;
  const unreceived = !native.nativeMessageId && native.timings?.observedAt === undefined && native.timings?.providerAcceptedAt === undefined;
  const failed = r.state === 'failed' && native.delivery === 'failed';
  const steer = failed && native.intent === 'steer' && (native.stage === 'steer_rejected' || native.stage === 'outbox_failure') && unreceived;
  return steer || (failed && native.stage === 'outbox_failure' && !native.nativeMessageId);
}
