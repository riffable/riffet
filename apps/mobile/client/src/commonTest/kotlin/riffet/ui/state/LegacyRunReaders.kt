package riffet.ui.state

import riffet.contracts.NativeDeliveryState
import riffet.contracts.Run
import riffet.contracts.RunState
import riffet.core.TurnEnd
import riffet.i18n.L10n

/*
 * Frozen copies of how the client read a native Run before it read `native.standing`: each function is the expression
 * the production code had, over the older fields (`delivery`, `stage`, `intent`, `queueReleasedAt`, `nativeMessageId`,
 * `timings`). `RunStandingParityTest` compares them with the standing readers on every fixture row. Do not edit them to
 * follow the new code; they are the record of what it replaced, and go away with the older fields.
 */

internal const val LEGACY_HTTP_PENDING = "http_pending"
internal const val LEGACY_HTTP_UNKNOWN = "http_unknown"
internal const val LEGACY_OUTBOX_FAILURE = "outbox_failure"

private fun Run.timing(name: String): Double? = native?.timings?.get(name)

/** `evidence of receipt` as the old code spelled it, in four places. */
internal fun legacyReceiptEvidence(run: Run): Boolean {
    val native = run.native ?: return false
    return native.nativeMessageId != null || run.timing("observedAt") != null || run.timing("providerAcceptedAt") != null
}

internal fun legacySendPhase(run: Run): SendPhase? {
    val native = run.native ?: return null
    return when (native.delivery) {
        NativeDeliveryState.QUEUED -> if (native.stage == LEGACY_HTTP_PENDING) SendPhase.SUBMITTING else SendPhase.QUEUED
        NativeDeliveryState.PREPARING, NativeDeliveryState.DISPATCHING -> SendPhase.STARTING
        NativeDeliveryState.INPUT_SENT, NativeDeliveryState.OBSERVED -> SendPhase.SENT
        NativeDeliveryState.UNCERTAIN -> SendPhase.UNCERTAIN
        NativeDeliveryState.FAILED -> SendPhase.FAILED
        NativeDeliveryState.CANCELLED -> SendPhase.CANCELLED
    }
}

internal fun legacyMessageRecovery(run: Run): MessageRecovery {
    val native = run.native ?: return MessageRecovery(false, false, false)
    val outcomeUnknown = native.stage == "turn_outcome_unknown"
    return MessageRecovery(
        needsCheck = native.delivery == NativeDeliveryState.UNCERTAIN || outcomeUnknown || native.stage == "acknowledged",
        canRetry = native.delivery == NativeDeliveryState.UNCERTAIN && native.stage == LEGACY_HTTP_UNKNOWN,
        taskOutcomeUnknown = outcomeUnknown || ((native.delivery == NativeDeliveryState.UNCERTAIN || native.stage == "acknowledged") &&
            (native.nativeMessageId != null || native.timings?.get("observedAt") != null || native.timings?.get("providerAcceptedAt") != null)),
    )
}

internal fun legacyCanRestoreUnsentSteer(run: Run): Boolean {
    val native = run.native ?: return false
    return run.state == RunState.FAILED && native.intent == "steer" && native.delivery == NativeDeliveryState.FAILED &&
        native.stage in listOf("steer_rejected", LEGACY_OUTBOX_FAILURE) && native.nativeMessageId == null &&
        native.timings?.get("observedAt") == null && native.timings?.get("providerAcceptedAt") == null
}

internal fun legacyCanRestoreUnsentMessage(run: Run): Boolean = legacyCanRestoreUnsentSteer(run) ||
    (run.state == RunState.FAILED && run.native?.delivery == NativeDeliveryState.FAILED &&
        run.native?.stage == LEGACY_OUTBOX_FAILURE && run.native?.nativeMessageId == null)

/** `ConversationStatus.preparing`'s per-run test. */
internal fun legacyPreparing(run: Run): Boolean = run.native?.delivery in setOf(
    NativeDeliveryState.QUEUED, NativeDeliveryState.PREPARING, NativeDeliveryState.DISPATCHING, NativeDeliveryState.INPUT_SENT,
)

/** `MessageRows.kt`'s `IN_FLIGHT`. */
internal fun legacyInFlight(run: Run): Boolean = run.native?.delivery in setOf(
    NativeDeliveryState.QUEUED, NativeDeliveryState.PREPARING, NativeDeliveryState.DISPATCHING, NativeDeliveryState.INPUT_SENT,
)

internal fun legacyIsSteer(run: Run): Boolean = run.native?.intent == "steer"

internal fun legacySteerFellBack(run: Run): Boolean {
    val native = run.native ?: return false
    return !(native.intent == "steer" || (native.stage != "steer_fallback" && native.timings?.get("fallbackAt") == null))
}

/** `StoreState.isWorking`'s per-run test `runObservedActive`, without the session phase and `busyAt` (a time fact, still read there). */
internal fun legacyObservedActive(run: Run): Boolean =
    run.native?.queueReleasedAt == null && (
        run.state == RunState.RUNNING || (
            run.state == RunState.QUEUED && (
                run.native?.delivery == NativeDeliveryState.OBSERVED || legacyReceiptEvidence(run)
                )
            )
        )

/** `StoreState.isWorking`'s `turnOutputActive` clauses that read the run, without the session phase and `busyAt`. */
internal fun legacyTurnOutputActive(run: Run): Boolean {
    val delivery = run.native?.delivery
    return (run.state == RunState.RUNNING || run.state == RunState.QUEUED) &&
        delivery != NativeDeliveryState.QUEUED && delivery != NativeDeliveryState.CANCELLED &&
        delivery != NativeDeliveryState.FAILED && delivery != NativeDeliveryState.UNCERTAIN
}

/** `messagePlace` without a queue answer, as it was (it read the run's `stage`). */
internal fun legacyMessagePlace(run: Run, sessionWorking: Boolean, next: Boolean): MessagePlace {
    if (run.native?.intent == "steer") return MessagePlace.TRANSCRIPT
    return when (legacySendPhase(run)) {
        SendPhase.QUEUED -> if (sessionWorking || !next || run.native?.stage != null) MessagePlace.DOCK else MessagePlace.TRANSCRIPT
        SendPhase.SUBMITTING -> if (sessionWorking) MessagePlace.DOCK else MessagePlace.TRANSCRIPT
        else -> MessagePlace.TRANSCRIPT
    }
}

/** `StoreState.unconfirmed`'s filter. */
internal fun legacyUnconfirmed(run: Run): Boolean =
    run.native?.delivery == NativeDeliveryState.UNCERTAIN && run.native?.queueReleasedAt == null

/** `StoreState.uncertain`'s `local` filter. */
internal fun legacyLocalUnknown(run: Run): Boolean = run.native?.stage == LEGACY_HTTP_UNKNOWN

/** `StoreState.queuedFromStatus`'s `starting`. */
internal fun legacyStarting(run: Run): Boolean =
    legacySendPhase(run) == SendPhase.STARTING ||
        (run.native?.delivery == NativeDeliveryState.INPUT_SENT && (run.state == RunState.QUEUED || run.state == RunState.RUNNING))

internal fun legacySettled(run: Run): Boolean =
    run.native?.delivery == NativeDeliveryState.OBSERVED || run.state == RunState.COMPLETED || run.state == RunState.FAILED || run.state == RunState.CANCELLED

/** `StoreState.runFor`'s older-field translation is not a reader; `Delivery.phase` is. */
internal fun legacyDeliveryPhase(run: Run): DeliveryPhase = when {
    run.native?.stage == LEGACY_OUTBOX_FAILURE -> DeliveryPhase.REJECTED
    run.native?.stage == LEGACY_HTTP_UNKNOWN || run.native?.delivery == NativeDeliveryState.UNCERTAIN -> DeliveryPhase.UNCERTAIN
    run.native?.stage == LEGACY_HTTP_PENDING -> DeliveryPhase.PENDING
    else -> DeliveryPhase.ACCEPTED
}

/** `SessionSync.kt`'s `failureShown`, over the ids of the failed rows. */
internal fun legacyFailureShown(run: Run?, failedRunIds: Set<String>, failedTurnIds: Set<String>): Boolean {
    if (run == null || (run.state != RunState.FAILED && run.native?.delivery != NativeDeliveryState.FAILED)) return false
    if (run.native?.delivery == NativeDeliveryState.UNCERTAIN || run.native?.stage == "turn_outcome_unknown" || run.native?.stage == "acknowledged") return false
    if (run.id in failedRunIds) return true
    val native = run.native ?: return false
    if (native.delivery != NativeDeliveryState.FAILED) return false
    val received = native.nativeMessageId != null || native.timings?.get("observedAt") != null ||
        native.timings?.get("providerAcceptedAt") != null || native.stage == "provider_failed"
    return received && native.nativeTurnId != null && native.nativeTurnId in failedTurnIds
}

/** `SessionSync.kt`'s `needsLocalRow`. */
internal fun legacyNeedsLocalRow(run: Run): Boolean {
    val native = run.native
    if (native?.delivery == NativeDeliveryState.CANCELLED || native?.nativeMessageId != null) return false
    if (legacySettled(run)) return run.state == RunState.FAILED && native?.fingerprint == "client-pending"
    return run.state == RunState.QUEUED || run.state == RunState.RUNNING ||
        (native?.delivery == NativeDeliveryState.UNCERTAIN && native.queueReleasedAt == null)
}

/** `SessionSync.kt`'s handoff `terminal`. */
internal fun legacyHandoffTerminal(run: Run): Boolean =
    legacySettled(run) || (run.state == RunState.INTERRUPTED && run.native?.delivery != NativeDeliveryState.UNCERTAIN)

/** `SessionSync.kt`'s handoff drop: a steer or a cancelled run. */
internal fun legacyHandoffDropped(run: Run): Boolean = run.native?.intent == "steer" || run.state == RunState.CANCELLED

/** `SessionSync.kt#localRowIndex`'s `queued`, without the handoff clause. */
internal fun legacyHoldsPlace(run: Run): Boolean =
    run.native?.intent != "steer" && (run.state == RunState.QUEUED || run.state == RunState.RUNNING)

/** `SessionComposer.kt#startingStopRun`'s per-run test, without the session. */
internal fun legacyStopWhileStarting(run: Run): StopWhileStarting {
    val native = run.native ?: return StopWhileStarting.NEVER
    if (native.intent != null || native.queueReleasedAt != null ||
        (run.state != RunState.QUEUED && run.state != RunState.RUNNING)) return StopWhileStarting.NEVER
    return when (native.delivery) {
        NativeDeliveryState.QUEUED -> StopWhileStarting.WHEN_IDLE
        NativeDeliveryState.PREPARING, NativeDeliveryState.DISPATCHING,
        NativeDeliveryState.INPUT_SENT, NativeDeliveryState.OBSERVED -> StopWhileStarting.ALWAYS
        else -> StopWhileStarting.NEVER
    }
}

/** `TimelineRows.kt`: which turn list a message's run puts its turn on. */
internal fun legacyTurnEnd(run: Run): TurnEnd? {
    if (run.native?.intent == "steer") return null
    return if (run.native?.stage == "turn_outcome_unknown") TurnEnd.OUTCOME_UNKNOWN
    else if (run.state == RunState.INTERRUPTED || (run.state == RunState.CANCELLED && run.native?.stage != "acknowledged")) TurnEnd.INTERRUPTED
    else null
}

/** `TimelinePresenter.kt`'s `problem`. */
internal fun legacyProblem(run: Run): Boolean {
    val native = run.native
    return run.state in setOf(RunState.FAILED, RunState.INTERRUPTED, RunState.CANCELLED) ||
        native?.delivery in setOf(NativeDeliveryState.FAILED, NativeDeliveryState.CANCELLED, NativeDeliveryState.UNCERTAIN) ||
        native?.stage == "turn_outcome_unknown"
}

/** `Model.kt#isPendingUser`'s run clauses (the receipt clause is [legacyAcknowledgedReceipt]). */
internal fun legacyPendingPrompt(run: Run): Boolean {
    val delivery = run.native?.delivery
    return run.state == RunState.CANCELLED ||
        delivery == NativeDeliveryState.QUEUED || delivery == NativeDeliveryState.PREPARING || delivery == NativeDeliveryState.CANCELLED ||
        (run.state == RunState.QUEUED && run.native == null)
}

/** `Model.kt#isDispatchedUserRun`. */
internal fun legacyDispatched(run: Run): Boolean {
    val delivery = run.native?.delivery
    if (delivery == NativeDeliveryState.QUEUED || delivery == NativeDeliveryState.PREPARING || delivery == NativeDeliveryState.CANCELLED ||
        delivery == NativeDeliveryState.FAILED || delivery == NativeDeliveryState.UNCERTAIN) return false
    return run.state == RunState.RUNNING || (run.state == RunState.QUEUED && (
        delivery == NativeDeliveryState.DISPATCHING || delivery == NativeDeliveryState.INPUT_SENT || delivery == NativeDeliveryState.OBSERVED
        ))
}

/** `Model.kt#hasAcknowledgedReceipt`'s run clauses, without the id match against the transcript. */
internal fun legacyAcknowledgedReceipt(run: Run): Boolean {
    if (run.state != RunState.CANCELLED) return false
    val native = run.native ?: return false
    return native.stage == "acknowledged" && native.delivery == NativeDeliveryState.CANCELLED && native.nativeMessageId != null
}

/** `Model.kt` `latestUser.run.state == QUEUED && delivery != CANCELLED && delivery != FAILED`, and the later `state == QUEUED`. */
internal fun legacyNotYetRunning(run: Run): Boolean = run.state == RunState.QUEUED

internal fun legacyQueuedNotEnded(run: Run): Boolean =
    run.state == RunState.QUEUED && run.native?.delivery != NativeDeliveryState.CANCELLED && run.native?.delivery != NativeDeliveryState.FAILED

/** `Model.kt#outputFollowsCompletedRun`'s state test. */
internal fun legacyCompleted(run: Run): Boolean = run.state == RunState.COMPLETED

/** `SessionComposer.kt`: a queued message that can be withdrawn (`state == QUEUED && delivery == QUEUED && intent == null`). */
internal fun legacyQueuedMessage(run: Run): Boolean =
    run.state == RunState.QUEUED && run.native?.delivery == NativeDeliveryState.QUEUED && run.native?.intent == null

/** `SessionComposer.kt`: a run the send answered as failed (`accepted.state == FAILED`). */
internal fun legacyFailedRun(run: Run): Boolean = run.state == RunState.FAILED

/** `SessionComposer.kt`: a run the cancel answered as cancelled (`updated.state == CANCELLED`). */
internal fun legacyWithdrawn(run: Run): Boolean = run.state == RunState.CANCELLED

/** `SessionComposer.kt:625`: the source of a steer is already cancelled. */
internal fun legacySourceCancelled(run: Run): Boolean =
    run.native?.delivery == NativeDeliveryState.CANCELLED || run.state == RunState.CANCELLED

/** `SessionScreen.kt`'s `runs.lastOrNull { it.state == RUNNING }`. */
internal fun legacyTurnRunning(run: Run): Boolean = run.state == RunState.RUNNING

/** `deliveryLabel` as it was, with the L10n key it picked. */
internal fun legacyDeliveryLabel(run: Run?, stopShown: Boolean, hasTurnOutput: Boolean): String? {
    val native = run?.native ?: return null
    val recovery = legacyMessageRecovery(run)
    if (recovery.needsCheck) return L10n.uiText(if (recovery.taskOutcomeUnknown) "delivery.resultUnknown" else "delivery.unconfirmed")
    val isSteer = native.intent == "steer"
    val received = (!isSteer && (hasTurnOutput || run.state == RunState.RUNNING))
        || native.nativeMessageId != null
        || native.timings?.get("observedAt") != null
        || native.timings?.get("providerAcceptedAt") != null
        || native.delivery == NativeDeliveryState.OBSERVED
        || native.stage == "provider_failed"
        || native.stage == "turn_outcome_unknown"
    if (!(native.intent == "steer" || (native.stage != "steer_fallback" && native.timings?.get("fallbackAt") == null))) {
        when (native.delivery) {
            NativeDeliveryState.UNCERTAIN, NativeDeliveryState.FAILED, NativeDeliveryState.CANCELLED -> Unit
            else -> return L10n.uiText("delivery.steer.fallback")
        }
    }
    return when (native.delivery) {
        NativeDeliveryState.QUEUED -> if (received) null else L10n.uiText("delivery.sending")
        NativeDeliveryState.PREPARING -> when {
            received -> null
            isSteer && native.stage == "steer_waiting_boundary" -> L10n.uiText("delivery.steer.waitingBoundary")
            else -> L10n.uiText("delivery.sending")
        }
        NativeDeliveryState.DISPATCHING -> if (received) null else L10n.uiText("delivery.sending")
        NativeDeliveryState.INPUT_SENT -> when {
            isSteer && native.stage == "steer_confirmation" ->
                if (native.nativeMessageId != null || native.timings?.get("observedAt") != null) null else L10n.uiText("delivery.steer.waitingReceipt")
            received || run.state == RunState.COMPLETED -> null
            else -> L10n.uiText("delivery.sending")
        }
        NativeDeliveryState.OBSERVED -> if (native.intent == "steer") L10n.uiText("delivery.steer.sent") else null
        NativeDeliveryState.UNCERTAIN -> L10n.uiText("delivery.unconfirmed")
        NativeDeliveryState.FAILED -> L10n.uiText(if (native.nativeMessageId != null || native.stage == "provider_failed") "delivery.sentTurnFailed" else "delivery.sendFailed")
        NativeDeliveryState.CANCELLED -> if (native.nativeMessageId != null || run.state == RunState.INTERRUPTED) {
            if (stopShown) L10n.uiText("delivery.stopped") else null
        } else L10n.uiText("delivery.cancelled")
    }
}

/** `deliveryErrorDetails`'s gate: a diagnostic, or a failed delivery. */
internal fun legacyHasErrorDetails(run: Run): Boolean = run.native?.diagnostic != null || run.native?.delivery == NativeDeliveryState.FAILED
