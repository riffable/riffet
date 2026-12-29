package riffet.ui.session

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import riffet.contracts.WorkflowAttempt
import riffet.contracts.WorkflowAttemptStatus
import riffet.contracts.WorkflowDelivery
import riffet.contracts.WorkflowInputDelivery
import riffet.contracts.WorkflowRepeat
import riffet.contracts.WorkflowRun
import riffet.contracts.WorkflowStep
import riffet.contracts.WorkflowVerdict

class WorkflowReviewTest {
    @Test
    fun reworkOnlyComparesReadsOfAnInputFromTheSameStepAndBase() {
        val read = WorkflowDelivery("read", "", "start", "", "", "", "", "", false, 1, true)
        val unread = read.copy(versionId = "unread")
        val writer = WorkflowAttempt("old", "build", delivery = unread, deliveries = listOf(read))
        val reader = WorkflowAttempt(
            "reader", "review", inputDeliveries = listOf(WorkflowInputDelivery("old", "workspace", "session", read)),
            reviewedVersionIds = listOf("read", "unread"),
        )
        val retry = WorkflowAttempt("new", "build", delivery = read.copy(versionId = "new"))
        val run = WorkflowRun("run", attempts = listOf(writer, reader, retry))
        val current = run.deliveryHistory().first()
        assertTrue(current.onlyEarlierRead)
        assertEquals(read, current.lastRead)
        assertEquals(unread, current.previous)
        val changed = retry.copy(delivery = read.copy(versionId = "changed", base = "different"))
        val other = retry.copy(stepId = "other")
        val (differentStep, differentBase) = run.copy(attempts = listOf(writer, reader, changed, other)).deliveryHistory()
        assertFalse(differentStep.onlyEarlierRead)
        assertTrue(differentBase.onlyEarlierRead)
        assertNull(differentStep.lastRead)
        assertNull(differentBase.lastRead)
    }

    @Test
    fun ownerFailCannotOfferAnotherRoundBeyondTheLimit() {
        val gate = WorkflowStep("gate", repeat = WorkflowRepeat("build", WorkflowVerdict.FAIL, 1))
        val first = WorkflowAttempt("a", gate.id, status = WorkflowAttemptStatus.WAITING)
        val run = WorkflowRun("run", attempts = listOf(first))
        assertTrue(run.canRequestRework(gate, first))
        val done = first.copy(status = WorkflowAttemptStatus.COMPLETED, verdict = WorkflowVerdict.FAIL, supersededAt = "then")
        val second = first.copy(id = "b")
        assertFalse(run.copy(attempts = listOf(done, second)).canRequestRework(gate, second))
    }
}
