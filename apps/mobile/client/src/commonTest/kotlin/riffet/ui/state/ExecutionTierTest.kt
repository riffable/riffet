package riffet.ui.state

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

@OptIn(ExperimentalCoroutinesApi::class)
class ExecutionTierTest {
    @Test
    fun tierCapabilityFlagsMatchSpec() {
        assertTrue(ExecutionTier.FOREGROUND.allowInteractiveWork)
        assertTrue(ExecutionTier.FOREGROUND.allowSessionData)
        assertTrue(ExecutionTier.FOREGROUND.allowControlPlane)
        assertFalse(ExecutionTier.FOREGROUND.isBackground)

        assertFalse(ExecutionTier.BG_GRACE.allowInteractiveWork)
        assertTrue(ExecutionTier.BG_GRACE.allowSessionData)
        assertTrue(ExecutionTier.BG_GRACE.allowControlPlane)
        assertTrue(ExecutionTier.BG_GRACE.isBackground)

        assertFalse(ExecutionTier.BG_WATCH.allowInteractiveWork)
        assertFalse(ExecutionTier.BG_WATCH.allowSessionData)
        assertTrue(ExecutionTier.BG_WATCH.allowControlPlane)
        assertTrue(ExecutionTier.BG_WATCH.isBackground)

        assertFalse(ExecutionTier.BG_DORMANT.allowInteractiveWork)
        assertFalse(ExecutionTier.BG_DORMANT.allowSessionData)
        assertFalse(ExecutionTier.BG_DORMANT.allowControlPlane)
        assertTrue(ExecutionTier.BG_DORMANT.isBackground)
    }

    @Test
    fun backgroundWithoutWatchTransitionsThroughGraceToDormant() = runTest {
        val controller = ExecutionTierController(backgroundScope, graceMillis = 15_000L)
        assertEquals(ExecutionTier.FOREGROUND, controller.tier.value)

        controller.setForeground(false)
        assertEquals(ExecutionTier.BG_GRACE, controller.tier.value)

        advanceTimeBy(14_999L)
        runCurrent()
        assertEquals(ExecutionTier.BG_GRACE, controller.tier.value)

        advanceTimeBy(1L)
        runCurrent()
        assertEquals(ExecutionTier.BG_DORMANT, controller.tier.value)
    }

    @Test
    fun returningToForegroundDuringGraceCancelsDowngrade() = runTest {
        val controller = ExecutionTierController(backgroundScope, graceMillis = 15_000L)

        controller.setForeground(false)
        advanceTimeBy(10_000L)
        runCurrent()
        assertEquals(ExecutionTier.BG_GRACE, controller.tier.value)

        controller.setForeground(true)
        assertEquals(ExecutionTier.FOREGROUND, controller.tier.value)

        advanceTimeBy(30_000L)
        runCurrent()
        assertEquals(ExecutionTier.FOREGROUND, controller.tier.value)
    }

    @Test
    fun repeatedCallsAreIdempotentAndDoNotResetGraceTimer() = runTest {
        val controller = ExecutionTierController(backgroundScope, graceMillis = 15_000L)

        controller.setForeground(false)
        advanceTimeBy(10_000L)
        runCurrent()
        controller.setForeground(false)
        controller.setBackgroundWatch(false)

        advanceTimeBy(5_000L)
        runCurrent()
        assertEquals(ExecutionTier.BG_DORMANT, controller.tier.value)
    }

    @Test
    fun backgroundWithWatchTransitionsToWatchThenAlertTailToDormant() = runTest {
        val controller = ExecutionTierController(backgroundScope, graceMillis = 15_000L)
        controller.setBackgroundWatch(true)

        controller.setForeground(false)
        assertEquals(ExecutionTier.BG_GRACE, controller.tier.value)

        advanceTimeBy(15_000L)
        runCurrent()
        assertEquals(ExecutionTier.BG_WATCH, controller.tier.value)

        // Watch turns off while in BG_WATCH: keeps BG_WATCH during alert-tail grace.
        controller.setBackgroundWatch(false)
        advanceTimeBy(14_999L)
        runCurrent()
        assertEquals(ExecutionTier.BG_WATCH, controller.tier.value)

        advanceTimeBy(1L)
        runCurrent()
        assertEquals(ExecutionTier.BG_DORMANT, controller.tier.value)
    }

    @Test
    fun reEnablingWatchDuringAlertTailCancelsDowngrade() = runTest {
        val controller = ExecutionTierController(backgroundScope, graceMillis = 15_000L)
        controller.setBackgroundWatch(true)
        controller.setForeground(false)
        advanceTimeBy(15_000L)
        runCurrent()
        assertEquals(ExecutionTier.BG_WATCH, controller.tier.value)

        controller.setBackgroundWatch(false)
        advanceTimeBy(10_000L)
        runCurrent()
        controller.setBackgroundWatch(true)

        advanceTimeBy(20_000L)
        runCurrent()
        assertEquals(ExecutionTier.BG_WATCH, controller.tier.value)
    }

    @Test
    fun watchTurningOnDuringGraceLandsInWatch() = runTest {
        val controller = ExecutionTierController(backgroundScope, graceMillis = 15_000L)
        controller.setForeground(false)
        advanceTimeBy(5_000L)
        runCurrent()
        controller.setBackgroundWatch(true)

        advanceTimeBy(10_000L)
        runCurrent()
        assertEquals(ExecutionTier.BG_WATCH, controller.tier.value)
    }

    @Test
    fun dormantWakesImmediatelyToWatchWhenWatchBecomesNeeded() = runTest {
        val controller = ExecutionTierController(backgroundScope, graceMillis = 15_000L)
        controller.setForeground(false)
        advanceTimeBy(15_000L)
        runCurrent()
        assertEquals(ExecutionTier.BG_DORMANT, controller.tier.value)

        controller.setBackgroundWatch(true)
        assertEquals(ExecutionTier.BG_WATCH, controller.tier.value)
    }

    @Test
    fun immediateDormantModeSkipsGraceWhenNoWatchNeeded() = runTest {
        val controller = ExecutionTierController(
            backgroundScope,
            graceMillis = 15_000L,
            immediateDormantWhenNoWatch = true,
        )

        controller.setForeground(false)
        assertEquals(ExecutionTier.BG_DORMANT, controller.tier.value)

        controller.setForeground(true)
        assertEquals(ExecutionTier.FOREGROUND, controller.tier.value)
    }

    @Test
    fun coldBackgroundStartBeginsDormantAndPromotesDirectlyToWatchOrForeground() = runTest {
        val controller = ExecutionTierController(
            backgroundScope,
            graceMillis = 15_000L,
            initialForeground = false,
        )
        assertEquals(ExecutionTier.BG_DORMANT, controller.tier.value)

        // Background alarm wake enables watch without ever entering foreground.
        controller.setBackgroundWatch(true)
        assertEquals(ExecutionTier.BG_WATCH, controller.tier.value)

        // Foregrounding later jumps straight to FOREGROUND.
        controller.setForeground(true)
        assertEquals(ExecutionTier.FOREGROUND, controller.tier.value)
    }
}
