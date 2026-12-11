package riffet.ui.state

import riffet.i18n.L10n

/** One difference between a standing reader and its frozen older-field copy: `row | helper | legacy | now`, and why. */
internal class StandingException(val row: String, val helper: String, val legacy: String, val now: String, val why: String) {
    val key get() = listOf(row, helper, legacy, now).joinToString(" | ")
}

private const val ACCEPTED_FAILED = "accepted: task failed / send failed follows task_failed / send_failed"
private const val ACCEPTED_CHECK = "accepted: needsCheck follows actions.check, which adds a stop nobody confirmed"
private const val ACCEPTED_RESTORE = "accepted: restorable follows actions.restore, which adds a message that failed before it was written"
private const val UNCONFIRMED_STOP = "lifecycle: the stop was never confirmed, so the run is outcome_unknown and still holds the conversation; the older fields read it as a live turn"
private const val STOP_LET_GO = "lifecycle: the user let it go after a stop nobody confirmed, so it no longer holds the conversation; the older state stayed running"
private const val NO_END_HEARD = "lifecycle: received, how the turn ended is not known (outcome_unknown); the older fields called it cancelled"
private const val OLDER_SERVER = "older-server row (`reopened before its echo`): the lifecycle reads the turn found running as the receipt, so it is a live turn, not an input in flight"
private const val STEER_TURN = "lifecycle: a steer's turn is its target's; once the CLI has it the steer is `received`, not completed or a problem"
private const val ROW_ARTEFACT = "row artefact: the parity table's `outbox failure` row has no client-pending fingerprint, which the server never writes with that stage; the real local copy row (`local: rejected before it was sent`) agrees"
private const val NO_STAGE_CLAUSE = "dropped: messagePlace without a queue answer no longer reads `stage != null` (a held run); only a server that sends no queue state reaches it"

internal val STANDING_EXCEPTIONS: List<StandingException> = listOf(
    // Accepted behaviour changes.
    StandingException("slash command rejected", "deliveryLabel (stopShown=false, hasTurnOutput=false)", L10n.uiText("delivery.sentTurnFailed"), L10n.uiText("delivery.sendFailed"), "$ACCEPTED_FAILED: the CLI refused it, nothing ran"),
    StandingException("slash command rejected", "deliveryLabel (stopShown=false, hasTurnOutput=true)", L10n.uiText("delivery.sentTurnFailed"), L10n.uiText("delivery.sendFailed"), "$ACCEPTED_FAILED: the CLI refused it, nothing ran"),
    StandingException("slash command rejected", "deliveryLabel (stopShown=true, hasTurnOutput=false)", L10n.uiText("delivery.sentTurnFailed"), L10n.uiText("delivery.sendFailed"), "$ACCEPTED_FAILED: the CLI refused it, nothing ran"),
    StandingException("slash command rejected", "deliveryLabel (stopShown=true, hasTurnOutput=true)", L10n.uiText("delivery.sentTurnFailed"), L10n.uiText("delivery.sendFailed"), "$ACCEPTED_FAILED: the CLI refused it, nothing ran"),
    StandingException("stop unconfirmed, runtime kept", "messageRecovery.needsCheck", "false", "true", ACCEPTED_CHECK),
    StandingException("stop unconfirmed, runtime kept", "messageRecovery.taskOutcomeUnknown", "false", "true", "$ACCEPTED_CHECK: and its outcome is unknown"),
    StandingException("stop unconfirmed, runtime kept", "deliveryLabel (stopShown=false, hasTurnOutput=false)", "null", L10n.uiText("delivery.resultUnknown"), ACCEPTED_CHECK),
    StandingException("stop unconfirmed, runtime kept", "deliveryLabel (stopShown=false, hasTurnOutput=true)", "null", L10n.uiText("delivery.resultUnknown"), ACCEPTED_CHECK),
    StandingException("stop unconfirmed, runtime kept", "deliveryLabel (stopShown=true, hasTurnOutput=false)", "null", L10n.uiText("delivery.resultUnknown"), ACCEPTED_CHECK),
    StandingException("stop unconfirmed, runtime kept", "deliveryLabel (stopShown=true, hasTurnOutput=true)", "null", L10n.uiText("delivery.resultUnknown"), ACCEPTED_CHECK),
    StandingException("never sent", "canRestoreUnsentMessage", "false", "true", ACCEPTED_RESTORE),

    // Colouring by the uncertain group (unconfirmed, outcome_unknown) is wider than the older `delivery == UNCERTAIN`.
    StandingException("idle with no end heard", "isUncertainRun (delivery uncertain)", "false", "true", "$NO_END_HEARD: outcome_unknown is in the uncertain group"),
    StandingException("stop unconfirmed, runtime kept", "isUncertainRun (delivery uncertain)", "false", "true", "$UNCONFIRMED_STOP: outcome_unknown is in the uncertain group"),
    StandingException("superseded", "isUncertainRun (delivery uncertain)", "false", "true", "lifecycle: a released unconfirmed run stays unconfirmed (uncertain group); the older delivery had moved on"),

    // A stop nobody confirmed: outcome unknown and holding the conversation (it was a live turn in the older fields).
    StandingException("stop unconfirmed, runtime kept", "Delivery.phase", "ACCEPTED", "UNCERTAIN", UNCONFIRMED_STOP),
    StandingException("stop unconfirmed, runtime kept", "holds a place (not steer, active)", "true", "false", UNCONFIRMED_STOP),
    StandingException("stop unconfirmed, runtime kept", "holdsUnconfirmed (unconfirmed)", "false", "true", UNCONFIRMED_STOP),
    StandingException("stop unconfirmed, runtime kept", "isDelivered (runObservedActive)", "true", "false", UNCONFIRMED_STOP),
    StandingException("stop unconfirmed, runtime kept", "isDispatched", "true", "false", UNCONFIRMED_STOP),
    StandingException("stop unconfirmed, runtime kept", "isHandoffTerminal", "true", "false", UNCONFIRMED_STOP),
    StandingException("stop unconfirmed, runtime kept", "isOutputActive (turnOutputActive)", "true", "false", UNCONFIRMED_STOP),
    StandingException("stop unconfirmed, runtime kept", "isProblem", "false", "true", UNCONFIRMED_STOP),
    StandingException("stop unconfirmed, runtime kept", "isSettled", "true", "false", UNCONFIRMED_STOP),
    StandingException("stop unconfirmed, runtime kept", "isTurnRunning", "true", "false", UNCONFIRMED_STOP),
    StandingException("stop unconfirmed, runtime kept", "sendPhase", "SENT", "UNCERTAIN", UNCONFIRMED_STOP),
    StandingException("stop unconfirmed, runtime kept", "stopWhileStarting", "ALWAYS", "NEVER", "$UNCONFIRMED_STOP; a second stop is not offered, the user checks"),
    StandingException("stop unconfirmed, runtime kept", "turnEnd", "null", "OUTCOME_UNKNOWN", "$UNCONFIRMED_STOP; the turn is marked unknown, not left as an answer"),
    StandingException("stop unconfirmed, run let go", "turnEnd", "INTERRUPTED", "OUTCOME_UNKNOWN", "lifecycle: a stop nobody confirmed leaves the turn's outcome unknown, not stopped"),

    // Let go by the user after a stop nobody confirmed.
    StandingException("stop unconfirmed, then released", "holds a place (not steer, active)", "true", "false", STOP_LET_GO),
    StandingException("stop unconfirmed, then released", "isDispatched", "true", "false", STOP_LET_GO),
    StandingException("stop unconfirmed, then released", "isOutputActive (turnOutputActive)", "true", "false", STOP_LET_GO),
    StandingException("stop unconfirmed, then released", "isTurnRunning", "true", "false", STOP_LET_GO),
    StandingException("stop unconfirmed, then released", "isReleasedWithReceipt (acknowledged)", "false", "true", "lifecycle: let go and the CLI has it (received, not holding): what the older `acknowledged` stage meant, which the server no longer writes"),
    StandingException("late echo after release", "isReleasedWithReceipt (acknowledged)", "false", "true", "lifecycle: let go and the echo came (received, not holding): what the older `acknowledged` stage meant, which the server no longer writes"),
    StandingException("late echo after release", "isProblem", "true", "false", "lifecycle: the echo came after the release, so the CLI has it; the older state stayed interrupted"),
    StandingException("late echo after release", "turnEnd", "INTERRUPTED", "null", "lifecycle: the echo came after the release, so the CLI has it; the older state stayed interrupted"),

    // Received, how the turn ended is not known (idle, superseded): outcome_unknown, not cancelled.
    StandingException("idle with no end heard", "Delivery.phase", "ACCEPTED", "UNCERTAIN", NO_END_HEARD),
    StandingException("idle with no end heard", "isCancelledRun (source cancelled)", "true", "false", NO_END_HEARD),
    StandingException("idle with no end heard", "isPendingPrompt", "true", "false", "$NO_END_HEARD; it was written, so it is not a waiting prompt"),
    StandingException("idle with no end heard", "sendPhase", "CANCELLED", "UNCERTAIN", NO_END_HEARD),
    StandingException("superseded", "Delivery.phase", "ACCEPTED", "UNCERTAIN", NO_END_HEARD),
    StandingException("superseded", "isCancelledRun (source cancelled)", "true", "false", NO_END_HEARD),
    StandingException("superseded", "isPendingPrompt", "true", "false", "$NO_END_HEARD; it was written, so it is not a waiting prompt"),
    StandingException("superseded", "sendPhase", "CANCELLED", "UNCERTAIN", NO_END_HEARD),

    // Finished before the older delivery moved on.
    StandingException("slash command settled on submit", "isInFlight (preparing, IN_FLIGHT)", "true", "false", "lifecycle: it finished (completed); the older delivery still said input_sent"),

    // A steer's own turn is its target's.
    StandingException("stopped steer whose receipt came", "isCompleted", "false", "true", "$STEER_TURN: a received steer that no longer holds the conversation counts as completed, whether its target's turn completed or was stopped"),
    StandingException("stopped steer whose receipt came", "isProblem", "true", "false", STEER_TURN),

    // Older-server row.
    StandingException("reopened before its echo", "isBeingDelivered (starting)", "true", "false", OLDER_SERVER),
    StandingException("reopened before its echo", "isHandoffTerminal", "false", "true", OLDER_SERVER),
    StandingException("reopened before its echo", "isInFlight (preparing, IN_FLIGHT)", "true", "false", OLDER_SERVER),
    StandingException("reopened before its echo", "isSettled", "false", "true", OLDER_SERVER),
    StandingException("reopened before its echo", "needsLocalRow", "true", "false", OLDER_SERVER),

    // Rows no server writes.
    StandingException("extra: outbox failure", "Delivery.phase", "REJECTED", "ACCEPTED", ROW_ARTEFACT),
    StandingException("extra: outbox failure", "canRestore (local rejection)", "true", "false", ROW_ARTEFACT),

    // Dropped clause.
    StandingException("held for a stop", "messagePlace (idle, next)", "DOCK", "TRANSCRIPT", NO_STAGE_CLAUSE),
    StandingException("extra: steer fell back, queued", "messagePlace (idle, next)", "DOCK", "TRANSCRIPT", NO_STAGE_CLAUSE),
)
