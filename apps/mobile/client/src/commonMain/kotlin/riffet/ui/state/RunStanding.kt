package riffet.ui.state

import riffet.contracts.Run
import riffet.contracts.RunAction
import riffet.contracts.RunInput
import riffet.contracts.RunStanding
import riffet.contracts.RunState
import riffet.contracts.RunStatus
import riffet.core.hasInputReceipt
import riffet.core.holdsUnconfirmed
import riffet.core.isActive
import riffet.core.isCancelled
import riffet.core.isFailed
import riffet.core.isSettled
import riffet.core.standing

/*
 * The questions the client asks of a native Run that need more than one standing field, or the session beside it.
 * The one-field ones (`isSteer`, `isOccupying`, `canCheck`, ...) are in core's RunStanding.kt. Nothing outside these two
 * files reads a run's older delivery fields to decide anything.
 */

/**
 * Whether a foreground stop may target this run while its input is still on its way into the CLI. [WHEN_IDLE]: only
 * while the session shows no turn of its own yet (a message waiting to be taken up).
 */
internal enum class StopWhileStarting { NEVER, WHEN_IDLE, ALWAYS }

internal fun stopWhileStarting(run: Run): StopWhileStarting {
    val standing = run.standing() ?: return StopWhileStarting.NEVER
    if (standing.kind != "message" || !run.isActive()) return StopWhileStarting.NEVER
    return if (standing.status == RunStatus.SUBMITTING || standing.status == RunStatus.QUEUED) StopWhileStarting.WHEN_IDLE else StopWhileStarting.ALWAYS
}

/**
 * Whether the transcript already shows why this run failed: a `run_failed` row names the run, or names the turn of a
 * run whose task failed after the CLI had it.
 */
internal fun failureShown(run: Run?, failedRunIds: Set<String>, failedTurnIds: Set<String>): Boolean {
    if (run == null) return false
    val status = run.standing()?.status
    if (run.native == null) return run.state == RunState.FAILED && run.id in failedRunIds
    if (status == null || !status.isFailed) return false
    if (run.id in failedRunIds) return true
    // A steer can share a turn with its owner while its own delivery fails independently.
    val turn = run.native?.nativeTurnId
    return run.hasInputReceipt() && turn != null && turn in failedTurnIds
}

/** A user's send that the timeline shows before the server has a row for it: in flight, not settled or dropped. */
internal fun needsLocalRow(run: Run): Boolean {
    val native = run.native
    if (native == null) return run.isActive()
    val status = run.standing()?.status ?: return false
    // The echo is what puts a row in the transcript: a steer the provider accepted but whose echo is not seen has none yet.
    if (status.isCancelled || (run.hasInputReceipt() && status != RunStatus.AWAITING_RECEIPT)) return false
    // A locally rejected send has no server row; its recovery action stays on the message.
    if (run.isSettled()) return status.isFailed && native.fingerprint == "client-pending"
    return run.isActive() || run.holdsUnconfirmed()
}

/** The run is over for the timeline handoff: the server's row has taken the local one's place for good. */
internal fun Run.isHandoffTerminal(): Boolean {
    if (native == null) return isSettled() || state == RunState.INTERRUPTED
    val standing = standing() ?: return false
    return isSettled() || standing.status == RunStatus.STOPPED || (standing.status == RunStatus.OUTCOME_UNKNOWN && !standing.occupying)
}

/** This client's own copy of a send it refused before the server saw it. */
internal fun Run.isRejectedLocally(): Boolean = standing()?.status == RunStatus.SEND_FAILED && native?.fingerprint == "client-pending"

/** The standing of this client's own copy of a send the server has not answered. */
internal fun submittingStanding(steer: Boolean): RunStanding =
    RunStanding(RunStatus.SUBMITTING, if (steer) "steer" else "message", RunInput.UNWRITTEN, occupying = true, actions = emptyList())

/** A send whose answer this client lost: it keeps the queue until the user checks or sends it again. */
internal fun unansweredStanding(steer: Boolean): RunStanding =
    RunStanding(RunStatus.UNCONFIRMED, if (steer) "steer" else "message", RunInput.UNWRITTEN, occupying = true, actions = listOf(RunAction.CHECK, RunAction.RETRY))

/** A send this client refused before the server saw it: its text comes back to the composer. */
internal fun rejectedStanding(steer: Boolean): RunStanding =
    RunStanding(RunStatus.SEND_FAILED, if (steer) "steer" else "message", RunInput.UNWRITTEN, occupying = false, actions = listOf(RunAction.RESTORE))

/** A queued source a steer took over. */
internal fun replacedStanding(steer: Boolean): RunStanding =
    RunStanding(RunStatus.CANCELLED, if (steer) "steer" else "message", RunInput.UNWRITTEN, occupying = false, actions = emptyList())
