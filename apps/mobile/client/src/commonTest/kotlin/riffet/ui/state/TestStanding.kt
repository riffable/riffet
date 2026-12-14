package riffet.ui.state

import riffet.contracts.RunAction
import riffet.contracts.RunInput
import riffet.contracts.RunStanding
import riffet.contracts.RunStatus

/**
 * A standing for a hand-built test run, from its status alone: what the server would send for that status
 * (`standingOf`), with the options a test sets when it means a different case.
 */
internal fun standingOfStatus(
    status: RunStatus,
    steer: Boolean = false,
    input: RunInput? = null,
    occupying: Boolean? = null,
    actions: List<RunAction>? = null,
    sentOn: Boolean? = null,
): RunStanding = RunStanding(
    status = status,
    kind = if (steer) "steer" else "message",
    input = input ?: when (status) {
        RunStatus.SUBMITTING, RunStatus.QUEUED, RunStatus.CANCELLED, RunStatus.SEND_FAILED -> RunInput.UNWRITTEN
        RunStatus.SENDING, RunStatus.RESUMING, RunStatus.WAITING_BOUNDARY, RunStatus.UNCONFIRMED -> RunInput.WRITTEN
        else -> RunInput.RECEIVED
    },
    sentOn = sentOn,
    occupying = occupying ?: when (status) {
        RunStatus.SUBMITTING, RunStatus.QUEUED, RunStatus.SENDING, RunStatus.RESUMING, RunStatus.WAITING_BOUNDARY,
        RunStatus.AWAITING_RECEIPT, RunStatus.RUNNING, RunStatus.UNCONFIRMED, RunStatus.OUTCOME_UNKNOWN -> true
        RunStatus.RECEIVED -> steer
        else -> false
    },
    actions = actions ?: buildList {
        if (status == RunStatus.UNCONFIRMED || status == RunStatus.OUTCOME_UNKNOWN) add(RunAction.CHECK)
        if (status == RunStatus.QUEUED || status == RunStatus.SENDING || status == RunStatus.RESUMING || status == RunStatus.WAITING_BOUNDARY) add(RunAction.CANCEL)
    },
)
