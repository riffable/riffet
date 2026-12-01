package riffet.ui.state

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * Recovery rules of docs/MOBILE.md「连接状态」: a failure is a reason to check, not a verdict; offline
 * needs every address to fail past the settle window; a stop on purpose is not a failure.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class ServerReachabilityTest {
    /** A probe that takes [probeMillis] and answers from [answers] in turn (the last repeats). */
    private class Harness(test: TestScope, vararg answers: Boolean, val probeMillis: Long = 3_000L) {
        val scope = CoroutineScope(StandardTestDispatcher(test.testScheduler))
        private val queue = answers.toMutableList()
        var probes = 0
        var recoveries = 0
        val seen = mutableListOf<Reachability>()
        val reach = ServerReachability(scope, probe = {
            probes++
            delay(probeMillis)
            if (queue.size > 1) queue.removeAt(0) else queue.first()
        }, now = { test.testScheduler.currentTime })

        init {
            scope.launch { reach.state.collect { seen += it } }
            scope.launch { reach.recovered.collect { recoveries++ } }
        }
    }

    @Test
    fun firstDialLosingARaceAtStartNeverReadsAsOffline() = runTest {
        // The first address tried does not answer; the second probe moves the route and answers.
        val h = Harness(this, false, true)
        h.scope.launch { h.reach.failed("lists") }
        advanceTimeBy(20_000)
        runCurrent()
        assertEquals(Reachability.REACHABLE, h.reach.state.value)
        assertFalse(Reachability.UNREACHABLE in h.seen, "seen ${h.seen}")
        assertEquals(1, h.recoveries)
        h.scope.cancel()
    }

    @Test
    fun offlineOnlyOnceEveryProbeFailedPastTheSettleWindow() = runTest {
        val h = Harness(this, false)
        h.reach.failed("lists")
        advanceTimeBy(ServerReachability.SETTLE_MILLIS - 1)
        runCurrent()
        assertEquals(Reachability.CHECKING, h.reach.state.value)
        advanceTimeBy(5_000)
        runCurrent()
        assertEquals(Reachability.UNREACHABLE, h.reach.state.value)
        // Answering again is immediate, and tells the streams to redial.
        h.reach.reached()
        runCurrent()
        assertEquals(Reachability.REACHABLE, h.reach.state.value)
        assertEquals(1, h.recoveries)
        h.scope.cancel()
    }

    @Test
    fun aFailureLongAfterStartStillGetsTheSettleWindow() = runTest {
        val h = Harness(this, false)
        h.reach.reached()
        advanceTimeBy(60_000)
        runCurrent()
        h.reach.failed("sync")
        advanceTimeBy(3_100)
        runCurrent()
        // One failed probe is not enough while the failure is this fresh.
        assertEquals(Reachability.CHECKING, h.reach.state.value)
        advanceTimeBy(ServerReachability.SETTLE_MILLIS)
        runCurrent()
        assertEquals(Reachability.UNREACHABLE, h.reach.state.value)
        h.scope.cancel()
    }

    @Test
    fun streamsStoppedOnPurposeAreNotFailures() = runTest {
        val h = Harness(this, false)
        h.reach.reached()
        h.reach.paused()
        h.reach.failed("sync")
        advanceTimeBy(60_000)
        runCurrent()
        assertEquals(Reachability.REACHABLE, h.reach.state.value)
        assertEquals(0, h.probes)
        h.scope.cancel()
    }

    @Test
    fun noNetworkIsImmediateAndItsReturnIsChecked() = runTest {
        val h = Harness(this, true)
        h.reach.reached()
        h.reach.network(available = false)
        assertEquals(Reachability.NO_NETWORK, h.reach.state.value)
        // Reads failing without a network say nothing more.
        h.reach.failed("poll")
        assertEquals(Reachability.NO_NETWORK, h.reach.state.value)
        h.reach.network(available = true)
        assertEquals(Reachability.CHECKING, h.reach.state.value)
        advanceTimeBy(3_100)
        runCurrent()
        assertEquals(Reachability.REACHABLE, h.reach.state.value)
        h.scope.cancel()
    }

    @Test
    fun aStreamFailingWhileTheServerAnswersDoesNotFlap() = runTest {
        // Proved there, yet one stream keeps failing (its own error): no check per failure, no redial storm.
        val h = Harness(this, true)
        h.reach.failed("sync")
        advanceTimeBy(3_100)
        runCurrent()
        assertEquals(Reachability.REACHABLE, h.reach.state.value)
        repeat(5) {
            h.reach.failed("sync")
            advanceTimeBy(1_000)
            runCurrent()
        }
        assertEquals(1, h.probes)
        assertEquals(1, h.recoveries)
        assertTrue(h.seen.count { it == Reachability.CHECKING } <= 2, "seen ${h.seen}")
        h.scope.cancel()
    }
}
