package riffet.ui.state

import riffet.contracts.Run
import riffet.contracts.RiffetJson
import riffet.core.canRestore
import riffet.core.hasInputReceipt
import riffet.core.holdsUnconfirmed
import riffet.core.isActive
import riffet.core.isBeingDelivered
import riffet.core.isCancelledRun
import riffet.core.isCompleted
import riffet.core.isDelivered
import riffet.core.isDispatched
import riffet.core.isFailedRun
import riffet.core.isInFlight
import riffet.core.isOutputActive
import riffet.core.isPendingPrompt
import riffet.core.isProblem
import riffet.core.isQueuedMessage
import riffet.core.isQueuedState
import riffet.core.isReleasedWithReceipt
import riffet.core.isSettled
import riffet.core.isSteer
import riffet.core.isTurnRunning
import riffet.core.isUncertainRun
import riffet.core.isWithdrawn
import riffet.core.steerFellBack
import riffet.core.turnEnd
import riffet.i18n.L10n
import riffet.ui.timeline.deliveryErrorDetails
import riffet.ui.timeline.deliveryLabel
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/*
 * The standing readers against the frozen older-field readers (LegacyRunReaders.kt), on every row the server writes
 * (RunStandingFixtures.kt, generated from apps/server/src/store/run-lifecycle-rows.ts and
 * tests/run-standing-parity.test.ts) and the copies this client makes locally.
 *
 * Every row where a helper and its legacy copy part is an entry in [EXCEPTIONS]: row, helper, legacy value, value now,
 * why. An entry that no longer holds, and a difference without an entry, both fail, so the list cannot go stale.
 */
class RunStandingParityTest {
    private val rows: List<Pair<String, Run>> = RUN_STANDING_FIXTURES.map { (name, json) -> name to RiffetJson.instance.decodeFromString(Run.serializer(), json) }

    private class Helper(val name: String, val legacy: (Run) -> Any?, val now: (Run) -> Any?)

    private val helpers: List<Helper> = listOf(
        Helper("sendPhase", ::legacySendPhase, ::sendPhase),
        Helper("messageRecovery.needsCheck", { legacyMessageRecovery(it).needsCheck }, { messageRecovery(it).needsCheck }),
        Helper("messageRecovery.canRetry", { legacyMessageRecovery(it).canRetry }, { messageRecovery(it).canRetry }),
        Helper("messageRecovery.taskOutcomeUnknown", { legacyMessageRecovery(it).taskOutcomeUnknown }, { messageRecovery(it).taskOutcomeUnknown }),
        Helper("canRestoreUnsentMessage", ::legacyCanRestoreUnsentMessage, ::canRestoreUnsentMessage),
        Helper("canRestoreUnsentSteer", ::legacyCanRestoreUnsentSteer, ::canRestoreUnsentSteer),
        Helper("isInFlight (preparing, IN_FLIGHT)", ::legacyPreparing, { it.isInFlight() }),
        Helper("isSteer", ::legacyIsSteer, { it.isSteer() }),
        Helper("steerFellBack", ::legacySteerFellBack, { it.steerFellBack() }),
        Helper("isDelivered (runObservedActive)", ::legacyObservedActive, { it.isDelivered() }),
        Helper("isOutputActive (turnOutputActive)", ::legacyTurnOutputActive, { it.isOutputActive() }),
        Helper("holdsUnconfirmed (unconfirmed)", ::legacyUnconfirmed, { it.holdsUnconfirmed() }),
        Helper("canRetry (local unknown)", ::legacyLocalUnknown, { messageRecovery(it).canRetry }),
        Helper("isBeingDelivered (starting)", ::legacyStarting, { it.isBeingDelivered() }),
        Helper("isSettled", ::legacySettled, { it.isSettled() }),
        Helper("Delivery.phase", ::legacyDeliveryPhase, { Delivery(it).phase }),
        Helper("failureShown (run id named)", { legacyFailureShown(it, setOf(it.id), emptySet()) }, { failureShown(it, setOf(it.id), emptySet()) }),
        Helper("failureShown (turn named)", { legacyFailureShown(it, emptySet(), setOf("turn")) }, { failureShown(it, emptySet(), setOf("turn")) }),
        Helper("needsLocalRow", ::legacyNeedsLocalRow, ::needsLocalRow),
        Helper("isHandoffTerminal", ::legacyHandoffTerminal, { it.isHandoffTerminal() }),
        Helper("handoff dropped (steer or withdrawn)", ::legacyHandoffDropped, { it.isSteer() || it.isWithdrawn() }),
        Helper("holds a place (not steer, active)", ::legacyHoldsPlace, { !it.isSteer() && it.isActive() }),
        Helper("stopWhileStarting", ::legacyStopWhileStarting, ::stopWhileStarting),
        Helper("turnEnd", ::legacyTurnEnd, { it.turnEnd() }),
        Helper("isProblem", ::legacyProblem, { it.isProblem() }),
        Helper("isPendingPrompt", ::legacyPendingPrompt, { it.isPendingPrompt() }),
        Helper("isDispatched", ::legacyDispatched, { it.isDispatched() }),
        Helper("isReleasedWithReceipt (acknowledged)", ::legacyAcknowledgedReceipt, { it.isReleasedWithReceipt() && it.hasInputReceipt() }),
        Helper("isQueuedState (state QUEUED)", ::legacyNotYetRunning, { it.isQueuedState() }),
        Helper("isQueuedState (not cancelled, not failed)", ::legacyQueuedNotEnded, { it.isQueuedState() }),
        Helper("isCompleted", ::legacyCompleted, { it.isCompleted() }),
        Helper("isQueuedMessage", ::legacyQueuedMessage, { it.isQueuedMessage() }),
        Helper("isFailedRun", ::legacyFailedRun, { it.isFailedRun() }),
        Helper("isUncertainRun (delivery uncertain)", { it.native?.delivery == riffet.contracts.NativeDeliveryState.UNCERTAIN }, { it.isUncertainRun() }),
        Helper("isWithdrawn", ::legacyWithdrawn, { it.isWithdrawn() }),
        Helper("isCancelledRun (source cancelled)", ::legacySourceCancelled, { it.isCancelledRun() }),
        Helper("isTurnRunning", ::legacyTurnRunning, { it.isTurnRunning() }),
        Helper("canRestore (local rejection)", { it.native?.stage == LEGACY_OUTBOX_FAILURE }, { it.isRejectedLocally() }),
        Helper("deliveryErrorDetails gate", ::legacyHasErrorDetails, { it.native?.diagnostic != null || it.isFailedRun() }),
        Helper("messagePlace (idle, next)", { legacyMessagePlace(it, sessionWorking = false, next = true) }, { messagePlace(it, sessionWorking = false, next = true) }),
        Helper("messagePlace (working)", { legacyMessagePlace(it, sessionWorking = true, next = false) }, { messagePlace(it, sessionWorking = true, next = false) }),
    ) + listOf(false to false, true to false, false to true, true to true).map { (stopShown, output) ->
        Helper("deliveryLabel (stopShown=$stopShown, hasTurnOutput=$output)", { legacyDeliveryLabel(it, stopShown, output) }, { deliveryLabel(it, stopShown, output) })
    }

    private fun differences(): List<String> = rows.flatMap { (name, run) ->
        helpers.mapNotNull { helper ->
            val legacy = helper.legacy(run)
            val now = helper.now(run)
            if (legacy == now) null else listOf(name, helper.name, legacy.toString(), now.toString()).joinToString(" | ")
        }
    }

    @Test
    fun everyDifferenceIsAnException() {
        // STANDING_EXCEPTIONS records delivery labels in the source locale.
        val previous = L10n.locale
        // STANDING_EXCEPTIONS resolves its delivery labels through L10n.uiText, so it must first
        // initialize under the source locale the keys are recorded in. The field-level access used
        // to build it at construction, when the host JVM default (e.g. en on CI) was still active.
        val (found, declared) = try {
            L10n.locale = "zh-Hans"
            differences().toSet() to STANDING_EXCEPTIONS.map { it.key }
        } finally {
            L10n.locale = previous
        }
        assertEquals(declared.size, declared.toSet().size, "an exception is listed twice")
        val unexplained = found - declared.toSet()
        val stale = declared.toSet() - found
        assertTrue(unexplained.isEmpty(), "differences without an exception:\n" + unexplained.sorted().joinToString("\n"))
        assertTrue(stale.isEmpty(), "exceptions that no longer hold:\n" + stale.sorted().joinToString("\n"))
    }

    @Test
    fun everyRowCarriesAStanding() {
        for ((name, run) in rows) assertTrue(run.native?.standing != null, name)
    }

    @Test
    fun theServerStandingIsAlwaysKnown() {
        for ((name, run) in rows) assertTrue(run.native?.standing?.status != riffet.contracts.RunStatus.UNKNOWN, name)
        for ((name, run) in rows) if (run.canRestore()) assertTrue(!run.isActive(), "$name restorable but active")
    }
}
