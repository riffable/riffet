package riffet.ui.state

import riffet.contracts.NativeQueue
import riffet.contracts.Run
import riffet.contracts.RunStatus
import riffet.contracts.SessionControlSnapshot
import riffet.core.canCheck
import riffet.core.canRetry
import riffet.core.isCancelled
import riffet.core.isFailed
import riffet.core.isOutcomeUnknown
import riffet.core.isSent
import riffet.core.isStarting
import riffet.core.isSteer
import riffet.core.isUncertain
import riffet.core.standing

/**
 * Where a message sent to the CLI stands, as the client sees it: the web's `delivery.ts`. The places
 * that ask "is it still queued", "can it still be sent now or withdrawn" and "where does it show" all
 * read it here, so they cannot disagree about the same run in the same frame.
 *
 *   SUBMITTING ─▶ QUEUED ─▶ STARTING ─▶ SENT
 *        └───────────┴──────────┴──────▶ UNCERTAIN · FAILED · CANCELLED
 *
 * [SUBMITTING] is this client's own copy before the server answered ([HTTP_PENDING]); [STARTING] is
 * the server preparing and dispatching it; [SENT] is the CLI having it.
 */
enum class SendPhase { SUBMITTING, QUEUED, STARTING, SENT, UNCERTAIN, FAILED, CANCELLED }

fun sendPhase(run: Run): SendPhase? {
    val status = run.standing()?.status ?: return null
    return when {
        status == RunStatus.SUBMITTING -> SendPhase.SUBMITTING
        status == RunStatus.QUEUED -> SendPhase.QUEUED
        status.isStarting -> SendPhase.STARTING
        status.isSent -> SendPhase.SENT
        status.isUncertain -> SendPhase.UNCERTAIN
        status.isFailed -> SendPhase.FAILED
        status.isCancelled -> SendPhase.CANCELLED
        else -> null
    }
}

/**
 * Whether a known [Run] can still occupy the queue dock. On the server (`control.ts#placementOf`),
 * only an ordinary (non-steer) message still in `queued` (or this client's unanswered `submitting`
 * copy) can ever be placed `queued`; once a fresher run update moves it onward, a stale inbox
 * entry must not keep it docked.
 */
fun canHoldQueuePlace(run: Run): Boolean {
    if (run.isSteer()) return false
    val status = run.standing()?.status
    return status == RunStatus.QUEUED || status == RunStatus.SUBMITTING
}

/**
 * A queued message (not a steer) the server holds: it can still be sent now, edited or withdrawn.
 * The [control] snapshot decides (an inbox entry placed `queued`); only a server that sends none (an
 * older one) leaves it to the run's own delivery state.
 */
fun inQueue(run: Run, control: SessionControlSnapshot? = null): Boolean =
    if (!canHoldQueuePlace(run)) false
    else if (control != null) control.inbox.any { it.placement == "queued" && (it.id == run.id || it.commandId == run.commandId) }
    else sendPhase(run) == SendPhase.QUEUED

enum class MessagePlace { DOCK, TRANSCRIPT }

/**
 * Where the message shows: in the dock above the composer while it waits its turn, else in the
 * transcript. A send the server has not answered goes where it will most likely land, the dock while
 * the session is working, so it does not show in the transcript first and move a moment later.
 *
 * The server accepts every send as queued and, when nothing runs, starts the first one at once: that
 * one ([next], with no stated reason to wait) stays in the transcript, so a direct send does not pass
 * through the dock on its way there.
 *
 * Once the server has said where its queue stands ([queue]), that answer decides and [sessionWorking]
 * is not consulted; [next] then only stands for "the oldest run the server holds" when the answer
 * names none.
 */
fun messagePlace(run: Run, sessionWorking: Boolean, next: Boolean = false, queue: NativeQueue? = null): MessagePlace {
    if (run.isSteer()) return MessagePlace.TRANSCRIPT
    if (queue != null) {
        return when (sendPhase(run)) {
            SendPhase.QUEUED -> when {
                queue.held != null -> MessagePlace.DOCK
                queue.next == run.id -> MessagePlace.TRANSCRIPT
                queue.next == null && next -> MessagePlace.TRANSCRIPT
                else -> MessagePlace.DOCK
            }
            SendPhase.SUBMITTING -> if (queue.held != null || queue.next != null) MessagePlace.DOCK else MessagePlace.TRANSCRIPT
            else -> MessagePlace.TRANSCRIPT
        }
    }
    return when (sendPhase(run)) {
        SendPhase.QUEUED -> if (sessionWorking || !next) MessagePlace.DOCK else MessagePlace.TRANSCRIPT
        SendPhase.SUBMITTING -> if (sessionWorking) MessagePlace.DOCK else MessagePlace.TRANSCRIPT
        else -> MessagePlace.TRANSCRIPT
    }
}

/** The same recovery affordances for Swift and Compose; HTTP uncertainty belongs to local Outbox. */
data class MessageRecovery(val needsCheck: Boolean, val canRetry: Boolean, val taskOutcomeUnknown: Boolean)

fun messageRecovery(run: Run): MessageRecovery {
    if (run.native == null) return MessageRecovery(false, false, false)
    return MessageRecovery(needsCheck = run.canCheck(), canRetry = run.canRetry(), taskOutcomeUnknown = run.isOutcomeUnknown())
}
