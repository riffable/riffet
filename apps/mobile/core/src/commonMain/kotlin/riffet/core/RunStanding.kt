package riffet.core

import riffet.contracts.Run
import riffet.contracts.RunAction
import riffet.contracts.RunInput
import riffet.contracts.RunState
import riffet.contracts.RunStanding
import riffet.contracts.RunStatus

/*
 * Where a native Run stands, read from `run.native.standing` the server computed (packages/contracts/src/run-standing.ts).
 * Every question the client asks about a run's delivery or outcome is answered here, so no other file reads the older
 * fields (`delivery`, `stage`, `queueReleasedAt`, `intent`, `inputReleaseProofRequired`, `state` of a native run).
 * A run that is not native has no standing: its `state` is the answer, as it always was.
 */

fun Run.standing(): RunStanding? = native?.standing

private fun Run.status(): RunStatus? = native?.standing?.status

/** The status groups of docs/TURN-LIFECYCLE.md §12.9. */
val RunStatus.isStarting: Boolean
    get() = this == RunStatus.SENDING || this == RunStatus.RESUMING || this == RunStatus.WAITING_BOUNDARY
val RunStatus.isSent: Boolean
    get() = this == RunStatus.AWAITING_RECEIPT || this == RunStatus.RECEIVED || this == RunStatus.RUNNING || this == RunStatus.COMPLETED
val RunStatus.isUncertain: Boolean
    get() = this == RunStatus.UNCONFIRMED || this == RunStatus.OUTCOME_UNKNOWN
val RunStatus.isFailed: Boolean
    get() = this == RunStatus.TASK_FAILED || this == RunStatus.SEND_FAILED
val RunStatus.isCancelled: Boolean
    get() = this == RunStatus.STOPPED || this == RunStatus.CANCELLED

/** A steer (including one that was refused or replaced). */
fun Run.isSteer(): Boolean = native?.standing?.kind == "steer"

/** It was a steer first and goes on as a message. */
fun Run.steerFellBack(): Boolean = native?.standing?.sentOn == true

/*
 * Three predicates answer "is it still going on", and they are not interchangeable:
 *  - in flight: submitted, waiting, being delivered, or waiting for its echo;
 *  - turn live: its turn runs (a steer's turn is its target's: it is live while it holds the conversation);
 *  - holds unconfirmed: an unconfirmed delivery or a stop nobody confirmed that still holds the queue.
 * The older `state in (QUEUED, RUNNING)` is in flight or turn live; it never counted an unconfirmed delivery.
 * `occupying` alone is wider than all three (it is also true for an unconfirmed delivery), so it is read only here.
 */

fun Run.isInFlight(): Boolean {
    val status = status() ?: return false
    return status == RunStatus.SUBMITTING || status == RunStatus.QUEUED || status.isStarting || status == RunStatus.AWAITING_RECEIPT
}

fun Run.isTurnLive(): Boolean {
    val standing = native?.standing ?: return false
    return standing.status == RunStatus.RUNNING || (standing.kind == "steer" && standing.status == RunStatus.RECEIVED && standing.occupying)
}

fun Run.holdsUnconfirmed(): Boolean {
    val standing = native?.standing ?: return false
    return standing.occupying && standing.status.isUncertain
}

/** The older `state in (QUEUED, RUNNING)`: still going on, and not merely unconfirmed. A run that is not native has its state. */
fun Run.isActive(): Boolean =
    if (native == null) state == RunState.QUEUED || state == RunState.RUNNING else isInFlight() || isTurnLive()

/** The older `state == QUEUED`: not taken up by its turn yet. */
fun Run.isQueuedState(): Boolean = if (native == null) state == RunState.QUEUED else isInFlight()

/** How far the input got: the CLI has been sent it. An unknown value counts as not written. */
fun Run.isWritten(): Boolean {
    val input = native?.standing?.input
    return input == RunInput.WRITTEN || input == RunInput.RECEIVED
}

/** The CLI's echo, the provider's acknowledgement or the turn's outcome says it was taken. */
fun Run.hasInputReceipt(): Boolean = native?.standing?.input == RunInput.RECEIVED

fun Run.canCancel(): Boolean = native?.standing?.actions?.contains(RunAction.CANCEL) == true
fun Run.canCheck(): Boolean = native?.standing?.actions?.contains(RunAction.CHECK) == true
fun Run.canRestore(): Boolean = native?.standing?.actions?.contains(RunAction.RESTORE) == true
fun Run.canRetry(): Boolean = native?.standing?.actions?.contains(RunAction.RETRY) == true

/** Received by the CLI, how its turn ended is not known (or a stop nobody confirmed). */
fun Run.isOutcomeUnknown(): Boolean = status() == RunStatus.OUTCOME_UNKNOWN

/** This client's own copy, made before the server answered. */
fun Run.isSubmitting(): Boolean = status() == RunStatus.SUBMITTING

/** The CLI has the input and the session is working on it: its turn runs, or it waits for the echo of an input it was given. */
fun Run.isDelivered(): Boolean =
    if (native == null) state == RunState.RUNNING else isTurnLive() || (isInFlight() && hasInputReceipt())

/** A message whose turn is running, as the working footer shows it. */
fun Run.isTurnRunning(): Boolean = if (native == null) state == RunState.RUNNING else isTurnLive()

/** Past the point where a client's local copy of it could be a waiting input: the CLI has it, or it has ended for good. */
fun Run.isSettled(): Boolean {
    if (native == null) return state == RunState.COMPLETED || state == RunState.FAILED || state == RunState.CANCELLED
    val status = status() ?: return false
    return status == RunStatus.RECEIVED || status == RunStatus.RUNNING || status == RunStatus.COMPLETED ||
        status.isFailed || status == RunStatus.CANCELLED
}

/** A message whose turn completed. */
fun Run.isCompleted(): Boolean {
    val standing = native?.standing ?: return native == null && state == RunState.COMPLETED
    // A steer's turn is its target's: received and no longer holding the conversation, that turn is over.
    return standing.status == RunStatus.COMPLETED || (standing.kind == "steer" && standing.status == RunStatus.RECEIVED && !standing.occupying)
}

/** A failed run: the task failed after it was received, or it was never received. */
fun Run.isFailedRun(): Boolean = if (native != null) status()?.isFailed == true else state == RunState.FAILED

/** Not confirmed either way: an unconfirmed delivery, or a stop nobody confirmed. Native runs only. */
fun Run.isUncertainRun(): Boolean = status()?.isUncertain == true

/** Withdrawn before it was written, or replaced by a steer. */
fun Run.isWithdrawn(): Boolean = if (native != null) status() == RunStatus.CANCELLED else state == RunState.CANCELLED

/** Stopped by the user, cancelled by the provider, withdrawn or replaced. */
fun Run.isCancelledRun(): Boolean = if (native != null) status()?.isCancelled == true else state == RunState.CANCELLED

/** A message that waits in the queue (or is submitted to it from here) and can still be withdrawn. */
fun Run.isQueuedMessage(): Boolean {
    val status = status() ?: return false
    return !isSteer() && (status == RunStatus.QUEUED || status == RunStatus.SUBMITTING)
}

/** A run the timeline marks as a problem: failed, stopped, cancelled, unconfirmed or of unknown outcome. */
fun Run.isProblem(): Boolean {
    if (native == null) return state == RunState.FAILED || state == RunState.INTERRUPTED || state == RunState.CANCELLED
    val status = status() ?: return false
    return status.isUncertain || status.isFailed || status.isCancelled
}

/** How a message's turn ended when it did not end in an answer. */
enum class TurnEnd { INTERRUPTED, OUTCOME_UNKNOWN }

/** A steer does not end its target's turn. */
fun Run.turnEnd(): TurnEnd? {
    if (isSteer()) return null
    if (native == null) return if (state == RunState.INTERRUPTED || state == RunState.CANCELLED) TurnEnd.INTERRUPTED else null
    return when (status()) {
        RunStatus.OUTCOME_UNKNOWN -> TurnEnd.OUTCOME_UNKNOWN
        RunStatus.STOPPED, RunStatus.CANCELLED, RunStatus.UNCONFIRMED -> TurnEnd.INTERRUPTED
        else -> null
    }
}

/** A user prompt the timeline draws as waiting: queued, being started, or withdrawn. */
fun Run.isPendingPrompt(): Boolean {
    if (native == null) return state == RunState.QUEUED || state == RunState.CANCELLED
    val status = status() ?: return false
    return (isInFlight() && !isWritten()) || status.isCancelled
}

/** The input crossed the write fence and the run goes on: the CLI has it, or may have it. */
fun Run.isDispatched(): Boolean = if (native == null) state == RunState.RUNNING else (isInFlight() && isWritten()) || isTurnLive()

/**
 * The prompt of a run the user dismissed ("checked") whose receipt came afterwards: the CLI has it and the run no longer
 * holds the conversation. The caller still matches the receipt's own id against the transcript.
 */
fun Run.isReleasedWithReceipt(): Boolean = !isSteer() && status() == RunStatus.RECEIVED && native?.standing?.occupying == false

/** The server is writing the input to the CLI, or waiting for its echo. */
fun Run.isBeingDelivered(): Boolean {
    val status = status() ?: return false
    return status.isStarting || status == RunStatus.AWAITING_RECEIPT
}

/** The input is on its way or its turn runs: what the session may be working on beyond a waiting send. */
fun Run.isOutputActive(): Boolean =
    if (native == null) state == RunState.QUEUED || state == RunState.RUNNING
    else isTurnLive() || (isInFlight() && status() != RunStatus.SUBMITTING && status() != RunStatus.QUEUED)

/** The send is waiting in the queue or being submitted from here. */
fun Run.isWaiting(): Boolean {
    val status = status() ?: return false
    return status == RunStatus.QUEUED || status == RunStatus.SUBMITTING
}
