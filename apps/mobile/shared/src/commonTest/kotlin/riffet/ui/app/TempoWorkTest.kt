package riffet.ui.app

import androidx.compose.runtime.snapshots.Snapshot
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.Runnable
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import riffet.contracts.ANDROID_TEMPO_CONSTRAINED_RECOVERY_MS
import riffet.contracts.ANDROID_TEMPO_SCROLL_QUIET_MS
import riffet.ui.state.BackgroundWork.Slice
import kotlin.coroutines.CoroutineContext
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

@OptIn(ExperimentalCoroutinesApi::class)
class TempoWorkTest {
    @Test fun aGestureBetweenWritesLetsTheCurrentWriteFinishAndTheHigherPriorityReaderGoFirst() =
        runTest(UnconfinedTestDispatcher()) {
            val load = TempoLoad(testScheduler.timeSource).apply { lowMemory = true }
            val work = TempoWork(true, UnconfinedTestDispatcher(testScheduler)).apply { window = load; drawn = true }
            val events = mutableListOf<String>()
            val disk = CompletableDeferred<Unit>()
            launch {
                work.run(Slice.INDEX_WRITE) { disk.await(); events += "saved" }
                work.run(Slice.INDEX_WRITE) { events += "next" }
            }
            load.touching.value = true
            disk.complete(Unit)
            launch { work.run(Slice.PREFETCH_READ) { events += "read" } }
            val cancelled = launch { work.run(Slice.SHORTCUT_UPDATE) { events += "stale" } }
            cancelled.cancel()
            Snapshot.sendApplyNotifications()
            assertEquals(listOf("saved"), events)
            load.touching.value = false
            Snapshot.sendApplyNotifications()
            Snapshot.sendApplyNotifications()
            assertEquals(listOf("saved", "read", "next"), events)
        }

    @Test fun capacityFallsWithoutCancellingAnActiveSliceAndRecoversAfterHeatAndScroll() =
        runTest(UnconfinedTestDispatcher()) {
            val load = TempoLoad(testScheduler.timeSource)
            val work = TempoWork(true, UnconfinedTestDispatcher(testScheduler)).apply { window = load; drawn = true }
            val disk = CompletableDeferred<Unit>()
            var started = 0
            launch { work.run(Slice.PREFETCH_BUILD) { started++; disk.await() } }
            load.thermal = TempoLoad.Thermal.MODERATE
            launch { work.run(Slice.INDEX_WRITE) { started++; disk.await() } }
            assertEquals(1, started)
            load.thermal = TempoLoad.Thermal.NORMAL
            Snapshot.sendApplyNotifications()
            assertEquals(2, started)
            load.thermal = TempoLoad.Thermal.SEVERE
            disk.complete(Unit)
            launch { work.run(Slice.PREFETCH_SAVE) { started++ } }
            load.scrolling(this)
            load.thermal = TempoLoad.Thermal.NORMAL
            Snapshot.sendApplyNotifications()
            assertEquals(2, started)
            advanceTimeBy(ANDROID_TEMPO_SCROLL_QUIET_MS.toLong())
            runCurrent()
            Snapshot.sendApplyNotifications()
            assertEquals(3, started)
        }

    @Test fun aServiceWithoutAWindowCanDrainWorkWithoutComposeFrames() = runTest(UnconfinedTestDispatcher()) {
        val work = TempoWork(false, UnconfinedTestDispatcher(testScheduler))
        val disk = CompletableDeferred<Unit>()
        val events = mutableListOf<String>()
        launch { work.run(Slice.INDEX_WRITE) { disk.await(); events += "first" } }
        launch { work.run(Slice.PREFETCH_READ) { events += "second" } }
        assertTrue(events.isEmpty())
        disk.complete(Unit)
        assertEquals(listOf("first", "second"), events)
    }

    @Test fun sustainedMissesExtendRecoveryWithoutNeedingAnotherFrame() = runTest {
        val load = TempoLoad(testScheduler.timeSource).apply { lowMemory = true }
        load.frame(this, 17, 16)
        assertFalse(load.busy)
        load.frame(this, 17, 16)
        assertTrue(load.busy)
        val cooldown = ANDROID_TEMPO_CONSTRAINED_RECOVERY_MS.toLong()
        advanceTimeBy(cooldown - 1)
        load.frame(this, 32, 16)
        advanceTimeBy(2)
        assertTrue(load.busy)
        advanceTimeBy(cooldown)
        assertFalse(load.busy)
    }

    @Test fun removingAScrollOwnerBeforeDispatchCannotStrandTheNextInstallation() = runTest {
        val load = TempoLoad(testScheduler.timeSource)
        val owner = Job()
        load.scrolling(CoroutineScope(coroutineContext + owner))
        assertTrue(load.busy)
        owner.cancel()
        runCurrent()
        assertFalse(load.busy)

        load.scrolling(this)
        load.reset()
        load.frame(this, 32, 16)
        runCurrent()
        assertTrue(load.busy)
        load.reset()
    }

    @Test fun tabSwitchingBlocksWorkAndWarmupUntilQuietWindowElapses() = runTest(UnconfinedTestDispatcher()) {
        val load = TempoLoad(testScheduler.timeSource)
        val work = TempoWork(true, UnconfinedTestDispatcher(testScheduler)).apply { window = load; drawn = true }
        val events = mutableListOf<String>()

        load.tabSwitching(this)
        assertTrue(load.tabSwitching)
        assertTrue(load.busy)
        assertFalse(load.canWarm)

        launch {
            work.checkpoint()
            events += "checkpoint"
        }
        launch {
            work.run(Slice.PREFETCH_READ) { events += "prefetch" }
        }
        Snapshot.sendApplyNotifications()
        assertTrue(events.isEmpty())

        // A shorter scroll pause finishing must not clear tabSwitching early.
        load.scrolling(this)
        advanceTimeBy(ANDROID_TEMPO_SCROLL_QUIET_MS.toLong())
        runCurrent()
        Snapshot.sendApplyNotifications()
        assertTrue(load.tabSwitching)
        assertTrue(load.busy)
        assertFalse(load.canWarm)
        assertTrue(events.isEmpty())

        advanceTimeBy(600L - ANDROID_TEMPO_SCROLL_QUIET_MS.toLong())
        runCurrent()
        Snapshot.sendApplyNotifications()
        assertFalse(load.tabSwitching)
        assertFalse(load.busy)
        assertTrue(load.canWarm)
        assertEquals(listOf("checkpoint", "prefetch"), events)
    }

    @Test fun tabSwitchingExtendsDeadlineAndClearsCleanlyOnResetAndCancellation() = runTest {
        val load = TempoLoad(testScheduler.timeSource)
        load.tabSwitching(this, durationMs = 600)
        assertTrue(load.tabSwitching)
        assertTrue(load.busy)
        assertFalse(load.canWarm)

        advanceTimeBy(400)
        load.tabSwitching(this, durationMs = 600)
        advanceTimeBy(300)
        runCurrent()
        assertTrue(load.tabSwitching)
        assertTrue(load.busy)

        load.reset()
        assertFalse(load.tabSwitching)
        assertFalse(load.busy)
        assertTrue(load.canWarm)

        val owner = Job()
        load.tabSwitching(CoroutineScope(coroutineContext + owner))
        assertTrue(load.tabSwitching)
        owner.cancel()
        runCurrent()
        assertFalse(load.tabSwitching)
        assertFalse(load.busy)
    }

    @Test fun tempoWorkDispatchesSlicesOnConfiguredBackgroundDispatcher() = runTest(UnconfinedTestDispatcher()) {
        val load = TempoLoad(testScheduler.timeSource)
        var dispatches = 0
        val counting = object : CoroutineDispatcher() {
            override fun dispatch(context: CoroutineContext, block: Runnable) {
                dispatches++
                block.run()
            }
        }
        val work = TempoWork(true, counting).apply { window = load; drawn = true }
        val value = work.run(Slice.INDEX_WRITE) { 42 }
        assertEquals(42, value)
        assertTrue(dispatches > 0)
    }
}
