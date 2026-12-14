import { describe, expect, it } from 'vitest';
import { standingOf, type NativeRunDetails, type Run, type SessionControlSnapshot } from '../packages/contracts/src/index.js';
import { legacyLifecycleOf } from '../apps/server/src/store/run-lifecycle.js';
import { run as buildRun, WRITTEN, type Legacy } from '../apps/server/src/store/run-lifecycle-rows.js';
import { hasNativeInputReceipt, isUnreceivedSteer, type TimelineItem } from '../packages/timeline/src/model';
import { nativeTaskOutcome } from '../packages/timeline/src/failures';
import { pendingOf } from '../packages/timeline/src/rows';
import {
  canContinueFrom, hasDeliveryError, holdsUnconfirmed, isDeliveryOpen, isDispatched, isInFlight, isSteerRun, isTurnLive, isWithdrawn, runAllows,
  runFailed, runInput, runOccupying, runOpen, runOutcomeUnknown, runStatusIn, runStopped,
} from '../packages/timeline/src/standing';
import { inQueue, nativeDeliveryStatus, sendPhase, steerFellBack } from '../apps/web/src/app/session/delivery';
import { canRestoreUnsentRun } from '../apps/web/src/app/session/model';
import { keepsInlineReceipt, optimisticRun, settleQueuedSource } from '../apps/web/src/app/session/nativeOutbox';
import { startingStopRun } from '../apps/web/src/app/session/nativeRunCommands';
import { turnActiveBeforeStatus } from '../apps/web/src/app/terminal/nativeSessionState';
import {
  legacyAcceptedPreparing, legacyCancelButton, legacyCanContinueFrom, legacyCanRestoreUnsentRun, legacyDeliveryError, legacyFailed,
  legacyHasNativeInputReceipt, legacyHeldUnconfirmed, legacyIndicatorOwnsSend, legacyInQueue, legacyIsDispatchedUserRun, legacyKeepsInline,
  legacyNativeDeliveryStatus, legacyNativeTaskOutcome, legacyNeedsCheck, legacyOpen, legacyOutcomeUnknown, legacyPendingOf, legacyRetryButton,
  legacyRetryHeld, legacyRunInProgress, legacySendingTurn, legacySendPhase, legacyShareOpen, legacySteerFellBack, legacyStartingStopRun,
  legacyStopped, legacyTurnActive, legacyUnreceivedSteer,
} from './legacy-run-readers.js';

/*
 * The web client reads `run.native.standing`; this holds each reader against the frozen copy of what it read before (`legacy*`,
 * the older fields, shared with `run-standing-parity.test.ts` via `legacy-run-readers.ts`). Every row where they differ is an
 * entry in EXCEPTIONS: the record of each visible change. An entry that no longer holds fails, so the list cannot go stale.
 */

interface Row { name: string; run: Run }

function withStanding(run: Run): Run {
  return { ...run, native: { ...run.native!, standing: standingOf(legacyLifecycleOf(run)!) } };
}

function extra(name: string, legacy: Legacy, patch: Partial<NativeRunDetails> & { timings?: Record<string, number> }): Row {
  const base = buildRun(legacy);
  return { name, run: { ...base, native: { ...base.native!, ...patch, timings: { ...base.native!.timings, ...patch.timings } } } };
}
const extras: Row[] = [
  extra('extra: steer written, provider accepted, echo not seen', { state: 'queued', delivery: 'input_sent', stage: 'steer_confirmation', steer: true, written: true }, { timings: { providerAcceptedAt: 2 } }),
  extra('extra: steer written, echo not seen', { state: 'queued', delivery: 'input_sent', stage: 'steer_confirmation', steer: true, written: true }, {}),
  extra('extra: steer being written', { state: 'queued', delivery: 'dispatching', stage: 'input', steer: true, written: true }, {}),
  extra('extra: steer fell back, queued', { state: 'queued', delivery: 'queued', stage: 'steer_fallback' }, { timings: { fallbackAt: 3 } }),
  extra('extra: steer fell back, running', { state: 'running', delivery: 'observed', stage: 'executing', id: true, turn: true }, { timings: { fallbackAt: 3 } }),
  extra('extra: preparing, resuming the CLI', { state: 'queued', delivery: 'preparing', stage: 'resuming' }, {}),
  extra('extra: uncertain, nothing written', { state: 'interrupted', delivery: 'uncertain' }, {}),
  extra('extra: failed after the fence, never echoed', { state: 'failed', delivery: 'failed', stage: 'prepare', written: true }, {}),
  extra('extra: steer rejected after its dispatch', { state: 'failed', delivery: 'failed', stage: 'steer_rejected', steer: true, written: true }, {}),
  extra('extra: running, busy seen', { state: 'running', delivery: 'observed', stage: 'executing', id: true, turn: true }, { timings: { busyAt: 5 } }),
];

// The three copies this tab makes before the server answers, with the standing the tab gives them.
const session = { id: 'session', mode: 'agent' } as never;
const body = { commandId: 'command', text: 'hello' } as never;
const localRows: Row[] = [
  { name: 'local: http_pending', run: optimisticRun(session, body, '2026-12-10T00:00:00.000Z', false) },
  { name: 'local: http_unknown', run: optimisticRun(session, body, '2026-12-10T00:00:00.000Z', true) },
  { name: 'local: outbox_failure', run: optimisticRun(session, body, '2026-12-10T00:00:00.000Z', true, { invalidReason: 'gone' } as never) },
  { name: 'local: queued source replaced by a steer', run: settleQueuedSource([buildRun({ state: 'queued', delivery: 'queued' })].map(withStanding), 'run')[0]! },
];
const rows: Row[] = [...WRITTEN.map(([name, legacy]) => ({ name, run: withStanding(buildRun(legacy)) })), ...extras.map(row => ({ ...row, run: withStanding(row.run) })), ...localRows];

// ---- the readers against their frozen copies ----

const legacyDoneStatuses = (run: Run) => [true, false].flatMap(stop => [true, false].map(output => `${stop}/${output}=${legacyNativeDeliveryStatus(run, stop, output)}`)).join(' ');
const newStatuses = (run: Run) => [true, false].flatMap(stop => [true, false].map(output => `${stop}/${output}=${nativeDeliveryStatus(run, stop, output)}`)).join(' ');
const asUser = (run: Run): TimelineItem => ({ kind: 'user', key: 'u', text: 'x', event: { projectionKey: 'pending:u', sourceEvents: [] } as never, attachments: [], run });
const sending = (run: Run): TimelineItem[] => [
  asUser(run),
  { kind: 'assistant', key: 'a', text: 'y', event: {} as never },
];
const turnActiveBoth = (fn: (runs: Run[], timeline: TimelineItem[], phase: string, pre: boolean) => boolean, run: Run) =>
  [['busy', true], ['busy', false], ['idle', true], ['idle', false]].map(([phase, pre]) => fn([run], sending(run), phase as string, pre as boolean)).join(',');
const stopRunOf = (run: Run, control?: SessionControlSnapshot) => startingStopRun([run], { phase: 'idle' } as never, control) !== undefined;
const sendingControl = (run: Run) => ({ inbox: [{ commandId: run.commandId, placement: 'sending' }] }) as unknown as SessionControlSnapshot;

interface Helper { name: string; legacy: (run: Run) => unknown; now: (run: Run) => unknown }
const HELPERS: Helper[] = [
  { name: 'nativeDeliveryStatus', legacy: legacyDoneStatuses, now: newStatuses },
  { name: 'sendPhase', legacy: legacySendPhase, now: sendPhase },
  { name: 'steerFellBack', legacy: legacySteerFellBack, now: steerFellBack },
  { name: 'hasNativeInputReceipt', legacy: legacyHasNativeInputReceipt, now: hasNativeInputReceipt },
  { name: 'isUnreceivedSteer', legacy: run => legacyUnreceivedSteer(run), now: run => isUnreceivedSteer(asUser(run)) },
  { name: 'nativeTaskOutcome', legacy: legacyNativeTaskOutcome, now: nativeTaskOutcome },
  { name: 'needsCheck', legacy: legacyNeedsCheck, now: run => runAllows(run, 'check') },
  { name: 'canContinueFrom', legacy: run => legacyCanContinueFrom(true, run), now: run => canContinueFrom(true, run) },
  { name: 'canRestoreUnsentRun', legacy: legacyCanRestoreUnsentRun, now: canRestoreUnsentRun },
  { name: 'cancel button', legacy: legacyCancelButton, now: run => runAllows(run, 'cancel') },
  { name: 'retry button', legacy: legacyRetryButton, now: run => runAllows(run, 'retry') },
  { name: 'nativeRunInProgress', legacy: legacyRunInProgress, now: runOccupying },
  { name: 'acceptedRunPreparing', legacy: legacyAcceptedPreparing, now: isInFlight },
  { name: 'holdsUnconfirmed', legacy: legacyHeldUnconfirmed, now: holdsUnconfirmed },
  { name: 'ShareImage unfinished delivery', legacy: legacyShareOpen, now: isDeliveryOpen },
  { name: 'indicatorOwnsSend', legacy: legacyIndicatorOwnsSend, now: run => !isSteerRun(run) && isInFlight(run) },
  { name: 'hasDeliveryError', legacy: legacyDeliveryError, now: hasDeliveryError },
  { name: 'runFailed', legacy: legacyFailed, now: runFailed },
  { name: 'isWithdrawn', legacy: run => run.state === 'cancelled' && run.native?.delivery === 'cancelled' && !run.native.nativeMessageId, now: isWithdrawn },
  { name: 'runOpen', legacy: legacyOpen, now: runOpen },
  // transcriptRows.ts: a turn is outcome-unknown first, stopped otherwise.
  { name: 'turn end class', legacy: run => legacyOutcomeUnknown(run) ? 'unknown' : legacyStopped(run) ? 'stopped' : '', now: run => runOutcomeUnknown(run) ? 'unknown' : runStopped(run) ? 'stopped' : '' },
  { name: 'keepsInlineReceipt', legacy: legacyKeepsInline, now: keepsInlineReceipt },
  { name: 'inQueue (no control)', legacy: legacyInQueue, now: run => inQueue(run) },
  { name: 'hasUncertainSubmission (no control)', legacy: legacyRetryHeld, now: holdsUnconfirmed },
  { name: 'sendingTurn (no control)', legacy: legacySendingTurn, now: run => !isSteerRun(run) && isInFlight(run) && runInput(run) !== 'received' },
  { name: 'turnActiveBeforeStatus', legacy: run => turnActiveBoth(legacyTurnActive, run), now: run => turnActiveBoth((runs, timeline, phase, pre) => turnActiveBeforeStatus(timeline, runs, phase as never, pre), run) },
  { name: 'startingStopRun', legacy: run => [legacyStartingStopRun(run), legacyStartingStopRun(run, sendingControl(run))].join(), now: run => [stopRunOf(run), stopRunOf(run, sendingControl(run))].join() },
  { name: 'turn alive (runObservedActive)', legacy: run => legacyTurnActive([run], [], 'idle', true), now: run => turnActiveBeforeStatus([], [run], 'idle', true) },
  { name: 'pendingOf', legacy: run => legacyPendingOf(run), now: run => pendingOf(asUser(run)) },
  { name: 'isDispatchedUserRun (timelineTurns)', legacy: legacyIsDispatchedUserRun, now: isDispatched },
];

/** A row where a reader and its copy differ, and why that is the intended change. */
interface Exception { helper: string; row: string; legacy: unknown; now: unknown; why: string }
const EXCEPTIONS: Exception[] = [
  { helper: "hasNativeInputReceipt", row: "slash command settled on submit", legacy: false, now: true,
    why: "the older fields call a settled slash command still `input_sent`; standing says `completed` (no receipt, nothing in flight)" },
  { helper: "ShareImage unfinished delivery", row: "slash command settled on submit", legacy: true, now: false,
    why: "the older fields call a settled slash command still `input_sent`; standing says `completed` (no receipt, nothing in flight)" },
  { helper: "indicatorOwnsSend", row: "slash command settled on submit", legacy: true, now: false,
    why: "the older fields call a settled slash command still `input_sent`; standing says `completed` (no receipt, nothing in flight)" },
  { helper: "keepsInlineReceipt", row: "slash command settled on submit", legacy: true, now: false,
    why: "the older fields call a settled slash command still `input_sent`; standing says `completed` (no receipt, nothing in flight)" },
  { helper: "pendingOf", row: "slash command settled on submit", legacy: "unconfirmed", now: undefined,
    why: "the older fields call a settled slash command still `input_sent`; standing says `completed` (no receipt, nothing in flight)" },
  { helper: "isDispatchedUserRun (timelineTurns)", row: "slash command settled on submit", legacy: false, now: true,
    why: "diagnostic only (point 5): the old isDispatchedUserRun gated on Run.state queued/running; input!=='unwritten' is wider, true for any run that ever crossed the write fence, settled or not. Not used to decide anything." },
  { helper: "isDispatchedUserRun (timelineTurns)", row: "completed", legacy: false, now: true,
    why: "diagnostic only (point 5): the old isDispatchedUserRun gated on Run.state queued/running; input!=='unwritten' is wider, true for any run that ever crossed the write fence, settled or not. Not used to decide anything." },
  { helper: "isDispatchedUserRun (timelineTurns)", row: "turn failed", legacy: false, now: true,
    why: "diagnostic only (point 5): the old isDispatchedUserRun gated on Run.state queued/running; input!=='unwritten' is wider, true for any run that ever crossed the write fence, settled or not. Not used to decide anything." },
  { helper: "isDispatchedUserRun (timelineTurns)", row: "turn failed before its echo", legacy: false, now: true,
    why: "diagnostic only (point 5): the old isDispatchedUserRun gated on Run.state queued/running; input!=='unwritten' is wider, true for any run that ever crossed the write fence, settled or not. Not used to decide anything." },
  { helper: "nativeDeliveryStatus", row: "slash command rejected", legacy: "true/true=task_failed true/false=task_failed false/true=task_failed false/false=task_failed", now: "true/true=task_failed true/false=send_failed false/true=task_failed false/false=send_failed",
    why: "accepted difference: a slash command the CLI refused is `send_failed`, was `task_failed`" },
  { helper: "hasNativeInputReceipt", row: "slash command rejected", legacy: true, now: false,
    why: "accepted difference: a slash command the CLI refused is `send_failed`, was `task_failed`" },
  { helper: "nativeTaskOutcome", row: "slash command rejected", legacy: "failed", now: undefined,
    why: "accepted difference: a slash command the CLI refused is `send_failed`, was `task_failed`" },
  { helper: "isDispatchedUserRun (timelineTurns)", row: "stopped", legacy: false, now: true,
    why: "diagnostic only (point 5): the old isDispatchedUserRun gated on Run.state queued/running; input!=='unwritten' is wider, true for any run that ever crossed the write fence, settled or not. Not used to decide anything." },
  { helper: "isDispatchedUserRun (timelineTurns)", row: "stopped before its echo", legacy: false, now: true,
    why: "diagnostic only (point 5): the old isDispatchedUserRun gated on Run.state queued/running; input!=='unwritten' is wider, true for any run that ever crossed the write fence, settled or not. Not used to decide anything." },
  { helper: "isDispatchedUserRun (timelineTurns)", row: "cancelled by the provider", legacy: false, now: true,
    why: "diagnostic only (point 5): the old isDispatchedUserRun gated on Run.state queued/running; input!=='unwritten' is wider, true for any run that ever crossed the write fence, settled or not. Not used to decide anything." },
  { helper: "sendPhase", row: "idle with no end heard", legacy: "cancelled", now: "uncertain",
    why: "server standing says `outcome_unknown` (uncertain); the older fields said cancelled. A closed run holds nothing, so no continue" },
  { helper: "canContinueFrom", row: "idle with no end heard", legacy: true, now: false,
    why: "server standing says `outcome_unknown` (uncertain); the older fields said cancelled. A closed run holds nothing, so no continue" },
  { helper: "isDispatchedUserRun (timelineTurns)", row: "idle with no end heard", legacy: false, now: true,
    why: "diagnostic only (point 5): the old isDispatchedUserRun gated on Run.state queued/running; input!=='unwritten' is wider, true for any run that ever crossed the write fence, settled or not. Not used to decide anything." },
  { helper: "sendPhase", row: "superseded", legacy: "cancelled", now: "uncertain",
    why: "server standing says `outcome_unknown` (uncertain); the older fields said cancelled. A closed run holds nothing, so no continue" },
  { helper: "canContinueFrom", row: "superseded", legacy: true, now: false,
    why: "server standing says `outcome_unknown` (uncertain); the older fields said cancelled. A closed run holds nothing, so no continue" },
  { helper: "isDispatchedUserRun (timelineTurns)", row: "superseded", legacy: false, now: true,
    why: "diagnostic only (point 5): the old isDispatchedUserRun gated on Run.state queued/running; input!=='unwritten' is wider, true for any run that ever crossed the write fence, settled or not. Not used to decide anything." },
  { helper: "isDispatchedUserRun (timelineTurns)", row: "CLI exited mid-turn", legacy: false, now: true,
    why: "diagnostic only (point 5): the old isDispatchedUserRun gated on Run.state queued/running; input!=='unwritten' is wider, true for any run that ever crossed the write fence, settled or not. Not used to decide anything." },
  { helper: "nativeRunInProgress", row: "no receipt in time", legacy: false, now: true,
    why: "an unconfirmed delivery holds the conversation (`occupying`); the older state `interrupted` did not. A turn it holds is not `stopped`" },
  { helper: "turn end class", row: "no receipt in time", legacy: "stopped", now: "",
    why: "an unconfirmed delivery holds the conversation (`occupying`); the older state `interrupted` did not. A turn it holds is not `stopped`" },
  { helper: "isDispatchedUserRun (timelineTurns)", row: "no receipt in time", legacy: false, now: true,
    why: "diagnostic only (point 5): the old isDispatchedUserRun gated on Run.state queued/running; input!=='unwritten' is wider, true for any run that ever crossed the write fence, settled or not. Not used to decide anything." },
  { helper: "ShareImage unfinished delivery", row: "released by the user", legacy: true, now: false,
    why: "standing `unconfirmed` is not a stop; the older state `interrupted` marked its turn stopped" },
  { helper: "turn end class", row: "released by the user", legacy: "stopped", now: "",
    why: "standing `unconfirmed` is not a stop; the older state `interrupted` marked its turn stopped" },
  { helper: "isDispatchedUserRun (timelineTurns)", row: "released by the user", legacy: false, now: true,
    why: "diagnostic only (point 5): the old isDispatchedUserRun gated on Run.state queued/running; input!=='unwritten' is wider, true for any run that ever crossed the write fence, settled or not. Not used to decide anything." },
  { helper: "turn end class", row: "late echo after release", legacy: "stopped", now: "",
    why: "standing `received` says nothing was stopped; the older state `interrupted` marked its turn stopped" },
  { helper: "isDispatchedUserRun (timelineTurns)", row: "late echo after release", legacy: false, now: true,
    why: "diagnostic only (point 5): the old isDispatchedUserRun gated on Run.state queued/running; input!=='unwritten' is wider, true for any run that ever crossed the write fence, settled or not. Not used to decide anything." },
  { helper: "sendPhase", row: "stop unconfirmed, runtime kept", legacy: "sent", now: "uncertain",
    why: "a stop nobody confirmed reads as `outcome_unknown` and holding; the older fields kept it `sent`/`observed`, a live turn" },
  { helper: "nativeTaskOutcome", row: "stop unconfirmed, runtime kept", legacy: undefined, now: "unknown",
    why: "a stop nobody confirmed reads as `outcome_unknown` and holding; the older fields kept it `sent`/`observed`, a live turn" },
  { helper: "holdsUnconfirmed", row: "stop unconfirmed, runtime kept", legacy: false, now: true,
    why: "a stop nobody confirmed reads as `outcome_unknown` and holding; the older fields kept it `sent`/`observed`, a live turn" },
  { helper: "ShareImage unfinished delivery", row: "stop unconfirmed, runtime kept", legacy: false, now: true,
    why: "a stop nobody confirmed reads as `outcome_unknown` and holding; the older fields kept it `sent`/`observed`, a live turn" },
  { helper: "hasDeliveryError", row: "stop unconfirmed, runtime kept", legacy: false, now: true,
    why: "a stop nobody confirmed reads as `outcome_unknown` and holding; the older fields kept it `sent`/`observed`, a live turn" },
  { helper: "runOpen", row: "stop unconfirmed, runtime kept", legacy: true, now: false,
    why: "a stop nobody confirmed reads as `outcome_unknown` and holding; the older fields kept it `sent`/`observed`, a live turn" },
  { helper: "turn end class", row: "stop unconfirmed, runtime kept", legacy: "", now: "unknown",
    why: "a stop nobody confirmed reads as `outcome_unknown` and holding; the older fields kept it `sent`/`observed`, a live turn" },
  { helper: "keepsInlineReceipt", row: "stop unconfirmed, runtime kept", legacy: true, now: false,
    why: "a stop nobody confirmed reads as `outcome_unknown` and holding; the older fields kept it `sent`/`observed`, a live turn" },
  { helper: "hasUncertainSubmission (no control)", row: "stop unconfirmed, runtime kept", legacy: false, now: true,
    why: "a stop nobody confirmed reads as `outcome_unknown` and holding; the older fields kept it `sent`/`observed`, a live turn" },
  { helper: "startingStopRun", row: "stop unconfirmed, runtime kept", legacy: "true,true", now: "false,false",
    why: "a stop nobody confirmed reads as `outcome_unknown` and holding; the older fields kept it `sent`/`observed`, a live turn" },
  { helper: "nativeRunInProgress", row: "stop unconfirmed, run let go", legacy: false, now: true,
    why: "`outcome_unknown` and occupying (the stop is unconfirmed); the older fields: state `interrupted`, delivery `uncertain`" },
  { helper: "turn end class", row: "stop unconfirmed, run let go", legacy: "stopped", now: "unknown",
    why: "`outcome_unknown` and occupying (the stop is unconfirmed); the older fields: state `interrupted`, delivery `uncertain`" },
  { helper: "keepsInlineReceipt", row: "stop unconfirmed, run let go", legacy: true, now: false,
    why: "`outcome_unknown` and occupying (the stop is unconfirmed); the older fields: state `interrupted`, delivery `uncertain`" },
  { helper: "turnActiveBeforeStatus", row: "stop unconfirmed, run let go", legacy: "false,false,false,false", now: "true,false,true,true",
    why: "`outcome_unknown` and occupying (the stop is unconfirmed); the older fields: state `interrupted`, delivery `uncertain`" },
  { helper: "turn alive (runObservedActive)", row: "stop unconfirmed, run let go", legacy: false, now: true,
    why: "`outcome_unknown` and occupying (the stop is unconfirmed); the older fields: state `interrupted`, delivery `uncertain`" },
  { helper: "isDispatchedUserRun (timelineTurns)", row: "stop unconfirmed, run let go", legacy: false, now: true,
    why: "diagnostic only (point 5): the old isDispatchedUserRun gated on Run.state queued/running; input!=='unwritten' is wider, true for any run that ever crossed the write fence, settled or not. Not used to decide anything." },
  { helper: "nativeRunInProgress", row: "stop unconfirmed, then released", legacy: true, now: false,
    why: "released: standing says `received`, not occupying; the older state stayed `running`" },
  { helper: "runOpen", row: "stop unconfirmed, then released", legacy: true, now: false,
    why: "released: standing says `received`, not occupying; the older state stayed `running`" },
  { helper: "keepsInlineReceipt", row: "stop unconfirmed, then released", legacy: true, now: false,
    why: "released: standing says `received`, not occupying; the older state stayed `running`" },
  { helper: "turnActiveBeforeStatus", row: "stop unconfirmed, then released", legacy: "true,false,true,true", now: "false,false,false,false",
    why: "released: standing says `received`, not occupying; the older state stayed `running`" },
  { helper: "hasNativeInputReceipt", row: "reopened before its echo", legacy: false, now: true,
    why: "only an older server wrote this row; standing reads the turn as the receipt (`running`)" },
  { helper: "acceptedRunPreparing", row: "reopened before its echo", legacy: true, now: false,
    why: "only an older server wrote this row; standing reads the turn as the receipt (`running`)" },
  { helper: "ShareImage unfinished delivery", row: "reopened before its echo", legacy: true, now: false,
    why: "only an older server wrote this row; standing reads the turn as the receipt (`running`)" },
  { helper: "indicatorOwnsSend", row: "reopened before its echo", legacy: true, now: false,
    why: "only an older server wrote this row; standing reads the turn as the receipt (`running`)" },
  { helper: "pendingOf", row: "reopened before its echo", legacy: "unconfirmed", now: undefined,
    why: "only an older server wrote this row; standing reads the turn as the receipt (`running`)" },
  { helper: "isDispatchedUserRun (timelineTurns)", row: "steer delivered, turn over", legacy: false, now: true,
    why: "diagnostic only (point 5): the old isDispatchedUserRun gated on Run.state queued/running; input!=='unwritten' is wider, true for any run that ever crossed the write fence, settled or not. Not used to decide anything." },
  { helper: "nativeRunInProgress", row: "steer whose turn was stopped", legacy: false, now: true,
    why: "an unconfirmed steer holds the conversation (`occupying`); the older state `interrupted` did not, and its turn is not `stopped`" },
  { helper: "turn end class", row: "steer whose turn was stopped", legacy: "stopped", now: "",
    why: "an unconfirmed steer holds the conversation (`occupying`); the older state `interrupted` did not, and its turn is not `stopped`" },
  { helper: "isDispatchedUserRun (timelineTurns)", row: "steer whose turn was stopped", legacy: false, now: true,
    why: "diagnostic only (point 5): the old isDispatchedUserRun gated on Run.state queued/running; input!=='unwritten' is wider, true for any run that ever crossed the write fence, settled or not. Not used to decide anything." },
  { helper: "ShareImage unfinished delivery", row: "stopped steer, released", legacy: true, now: false,
    why: "standing `unconfirmed` is not a stop; the older state `interrupted` marked its turn stopped" },
  { helper: "turn end class", row: "stopped steer, released", legacy: "stopped", now: "",
    why: "standing `unconfirmed` is not a stop; the older state `interrupted` marked its turn stopped" },
  { helper: "isDispatchedUserRun (timelineTurns)", row: "stopped steer, released", legacy: false, now: true,
    why: "diagnostic only (point 5): the old isDispatchedUserRun gated on Run.state queued/running; input!=='unwritten' is wider, true for any run that ever crossed the write fence, settled or not. Not used to decide anything." },
  { helper: "turn end class", row: "stopped steer whose receipt came", legacy: "stopped", now: "",
    why: "a steer that was received is `received`; the older state `interrupted` marked its turn stopped" },
  { helper: "isDispatchedUserRun (timelineTurns)", row: "stopped steer whose receipt came", legacy: false, now: true,
    why: "diagnostic only (point 5): the old isDispatchedUserRun gated on Run.state queued/running; input!=='unwritten' is wider, true for any run that ever crossed the write fence, settled or not. Not used to decide anything." },
  { helper: "turn alive (runObservedActive)", row: "extra: steer written, provider accepted, echo not seen", legacy: true, now: false,
    why: "standing `awaiting_receipt`: acceptance by the provider is not the receipt (older code counted it)" },
  { helper: "pendingOf", row: "extra: steer written, provider accepted, echo not seen", legacy: "unconfirmed", now: undefined,
    why: "standing `awaiting_receipt`: acceptance by the provider is not the receipt (older code counted it)" },
  { helper: "nativeRunInProgress", row: "extra: uncertain, nothing written", legacy: false, now: true,
    why: "an unconfirmed delivery holds the conversation (`occupying`); the older state `interrupted` did not" },
  { helper: "turn end class", row: "extra: uncertain, nothing written", legacy: "stopped", now: "",
    why: "an unconfirmed delivery holds the conversation (`occupying`); the older state `interrupted` did not" },
  { helper: "isDispatchedUserRun (timelineTurns)", row: "extra: uncertain, nothing written", legacy: false, now: true,
    why: "diagnostic only (point 5): the old isDispatchedUserRun gated on Run.state queued/running; input!=='unwritten' is wider, true for any run that ever crossed the write fence, settled or not. Not used to decide anything." },
  { helper: "nativeRunInProgress", row: "local: http_unknown", legacy: false, now: true,
    why: "client-local standing is occupying (brief); the local copy used state `interrupted`" },
  { helper: "turn end class", row: "local: http_unknown", legacy: "stopped", now: "",
    why: "client-local standing is occupying (brief); the local copy used state `interrupted`" },
];

const key = (helper: string, row: string) => `${helper} | ${row}`;

describe('web readers on run.native.standing against their frozen copies', () => {
  it('names every row once', () => {
    expect(new Set(rows.map(row => row.name)).size).toBe(rows.length);
  });

  it('differs from the copies only where EXCEPTIONS says', () => {
    const found = rows.flatMap(row => HELPERS.flatMap(helper => {
      const legacy = helper.legacy(row.run);
      const now = helper.now(row.run);
      return JSON.stringify(legacy) === JSON.stringify(now) ? [] : [{ helper: helper.name, row: row.name, legacy, now }];
    }));
    if (process.env.PARITY_PRINT) console.log(JSON.stringify(found, null, 1));
    expect(found.map(f => ({ ...f }))).toEqual(EXCEPTIONS.map(({ why: _why, ...rest }) => rest));
    for (const exception of EXCEPTIONS) expect(exception.why.length, key(exception.helper, exception.row)).toBeGreaterThan(10);
  });
});
