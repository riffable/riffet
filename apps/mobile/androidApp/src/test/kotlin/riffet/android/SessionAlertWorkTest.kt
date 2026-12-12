package riffet.android

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withContext
import riffet.contracts.SessionState
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class SessionAlertWorkTest {
    @Test fun lateInteractionCannotOverwriteANewerTurnOrCancelAnotherServer() = runTest {
        val work = SessionAlertWork()
        val gate = CompletableDeferred<Unit>()
        val posted = mutableListOf<String>()
        for (origin in listOf("a", "b")) {
            work.submit(this, origin, "same", SessionState.WAITING, load = {
                withContext(NonCancellable) { gate.await() }
                origin
            }) { posted += it }
        }
        work.submit(this, "a", "same", SessionState.IDLE, load = { "done" }) { posted += it }
        gate.complete(Unit)
        testScheduler.runCurrent()
        assertEquals(listOf("done", "b"), posted)
        assertTrue(work.isEmpty)
    }

    @Test fun aNewStateOrAReceiptInvalidatesAPendingReadWithoutAnotherAlert() = runTest {
        val work = SessionAlertWork()
        val gate = CompletableDeferred<Unit>()
        for (id in listOf("moved", "answered", "removed")) {
            work.submit(this, "a", id, SessionState.WAITING, load = {
                withContext(NonCancellable) { gate.await() }
            }) { error("obsolete alert for $id") }
        }
        work.reconcile("a", mapOf("moved" to SessionState.RUNNING, "answered" to SessionState.WAITING))
        work.cancel("a", "answered")
        gate.complete(Unit)
        testScheduler.runCurrent()
        assertTrue(work.isEmpty)
    }
}
