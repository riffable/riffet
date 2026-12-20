package riffet.ui.app

import androidx.compose.runtime.snapshots.Snapshot
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import riffet.ui.design.TempoCapability
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

@OptIn(ExperimentalCoroutinesApi::class)
class TempoCapabilitiesTest {
    @Test fun coldStartGatesLiveMaterialAndWarmupUntilMainFlowSettles() {
        val load = TempoLoad()
        assertFalse(load.capabilities.isAllowed(TempoCapability.LIVE_MATERIAL))
        assertFalse(load.capabilities.isAllowed(TempoCapability.BACKGROUND_WARMUP))
        assertTrue(load.capabilities.isAllowed(TempoCapability.DEFERRED_CONTENT))

        load.markMainFlowSettled()
        assertTrue(load.capabilities.isAllowed(TempoCapability.LIVE_MATERIAL))
        assertTrue(load.capabilities.isAllowed(TempoCapability.BACKGROUND_WARMUP))
        assertTrue(load.capabilities.isAllowed(TempoCapability.DEFERRED_CONTENT))
    }

    @Test fun interactiveMotionSuspendsImmediatelyAndDebouncesRestoreAcrossConsecutiveSwipes() =
        runTest(UnconfinedTestDispatcher()) {
            val load = TempoLoad(testScheduler.timeSource)
            load.markMainFlowSettled()

            load.setInteractiveMotion(this, active = true)
            assertFalse(load.capabilities.isAllowed(TempoCapability.LIVE_MATERIAL))
            assertFalse(load.capabilities.isAllowed(TempoCapability.BACKGROUND_WARMUP))
            assertFalse(load.capabilities.isAllowed(TempoCapability.DEFERRED_CONTENT))
            assertFalse(load.canWarm)

            // First swipe finishes: DEFERRED_CONTENT opens immediately (0 ms), while
            // LIVE_MATERIAL & BACKGROUND_WARMUP stay held during the 180 ms quiet cooldown.
            load.setInteractiveMotion(this, active = false, restoreDelayMs = 180)
            assertTrue(load.capabilities.isAllowed(TempoCapability.DEFERRED_CONTENT))
            assertFalse(load.capabilities.isAllowed(TempoCapability.LIVE_MATERIAL))
            assertFalse(load.capabilities.isAllowed(TempoCapability.BACKGROUND_WARMUP))
            advanceTimeBy(100)
            runCurrent()
            assertFalse(load.capabilities.isAllowed(TempoCapability.LIVE_MATERIAL))

            load.setInteractiveMotion(this, active = true)
            assertFalse(load.capabilities.isAllowed(TempoCapability.DEFERRED_CONTENT))
            advanceTimeBy(200)
            runCurrent()
            assertFalse(load.capabilities.isAllowed(TempoCapability.LIVE_MATERIAL))

            // Second swipe finishes and stays quiet for 180ms: restores cleanly.
            load.setInteractiveMotion(this, active = false, restoreDelayMs = 180)
            assertTrue(load.capabilities.isAllowed(TempoCapability.DEFERRED_CONTENT))
            advanceTimeBy(179)
            runCurrent()
            assertFalse(load.capabilities.isAllowed(TempoCapability.LIVE_MATERIAL))

            advanceTimeBy(1)
            runCurrent()
            assertTrue(load.capabilities.isAllowed(TempoCapability.LIVE_MATERIAL))
            assertTrue(load.capabilities.isAllowed(TempoCapability.BACKGROUND_WARMUP))
            assertTrue(load.capabilities.isAllowed(TempoCapability.DEFERRED_CONTENT))
            assertTrue(load.canWarm)
        }

    @Test fun motionRestoreWaitsForFingerUpWithoutStranding() =
        runTest(UnconfinedTestDispatcher()) {
            val load = TempoLoad(testScheduler.timeSource)
            load.markMainFlowSettled()

            load.touching.value = true
            load.setInteractiveMotion(this, active = true)
            load.setInteractiveMotion(this, active = false, restoreDelayMs = 180)

            advanceTimeBy(250)
            runCurrent()
            assertFalse(load.capabilities.isAllowed(TempoCapability.LIVE_MATERIAL))

            load.touching.value = false
            Snapshot.sendApplyNotifications()
            runCurrent()
            assertTrue(load.capabilities.isAllowed(TempoCapability.LIVE_MATERIAL))
        }

    @Test fun severeThermalSuspendsLiveMaterialAndWarmupAndRecoversOnNormal() {
        val load = TempoLoad()
        load.markMainFlowSettled()

        load.thermal = TempoLoad.Thermal.SEVERE
        assertFalse(load.capabilities.isAllowed(TempoCapability.LIVE_MATERIAL))
        assertFalse(load.capabilities.isAllowed(TempoCapability.BACKGROUND_WARMUP))

        load.thermal = TempoLoad.Thermal.NORMAL
        assertTrue(load.capabilities.isAllowed(TempoCapability.LIVE_MATERIAL))
        assertTrue(load.capabilities.isAllowed(TempoCapability.BACKGROUND_WARMUP))
    }

    @Test fun pulseInteractiveMotionDefersLiveMaterialWithoutBlockingDeferredContent() =
        runTest(UnconfinedTestDispatcher()) {
            val load = TempoLoad(testScheduler.timeSource)
            load.markMainFlowSettled()

            load.pulseInteractiveMotion(this, durationMs = 180)
            assertFalse(load.capabilities.isAllowed(TempoCapability.LIVE_MATERIAL))
            assertFalse(load.capabilities.isAllowed(TempoCapability.BACKGROUND_WARMUP))
            assertTrue(load.capabilities.isAllowed(TempoCapability.DEFERRED_CONTENT))

            advanceTimeBy(179)
            runCurrent()
            assertFalse(load.capabilities.isAllowed(TempoCapability.LIVE_MATERIAL))

            advanceTimeBy(1)
            runCurrent()
            assertTrue(load.capabilities.isAllowed(TempoCapability.LIVE_MATERIAL))
            assertTrue(load.capabilities.isAllowed(TempoCapability.BACKGROUND_WARMUP))
        }
}
