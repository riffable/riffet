package riffet.ui.design

import kotlin.test.Test
import kotlin.test.assertSame

class ScrollSnapshotTest {
    private data class Frame(val rows: List<Int>)

    private fun publish(shown: Frame, next: Frame, settled: Boolean) =
        scrollSnapshot(shown, next, settled) { _, _ -> false }

    @Test
    fun stoppingPublishesAllRowsFromTheLastSnapshot() {
        val first = Frame(listOf(1))
        val second = Frame(listOf(1, 2))
        val last = Frame(listOf(1, 2, 3))
        var shown = publish(first, second, settled = false)
        shown = publish(shown, last, settled = false)
        assertSame(first, shown)
        assertSame(last, publish(shown, last, settled = true))
    }
}
