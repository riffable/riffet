package riffet.ui.timeline

import kotlinx.serialization.json.JsonObject
import riffet.contracts.MetricsWindow
import riffet.contracts.RunMetrics
import riffet.contracts.RunMetricsTokenSource
import riffet.contracts.WorkbenchEvent
import riffet.core.ProjectedEvent
import riffet.core.TimelineItem
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class TimelineTokensTest {
    private fun projected(seq: Long, type: String, runId: String): ProjectedEvent {
        val base = WorkbenchEvent(
            sequence = seq,
            sessionId = "s-1",
            runId = runId,
            type = type,
            data = JsonObject(emptyMap()),
            createdAt = "2026-01-01T00:00:0${seq}Z",
        )
        return ProjectedEvent(base = base, projectionKey = "event:$seq", sourceEvents = listOf(base), turn = "run:$runId")
    }

    @Test
    fun formatsCompactOutputTokensAndEstimatedFlag() {
        assertEquals("420", compactOutputTokens(420))
        assertEquals("2.3k", compactOutputTokens(2_300))
        assertEquals("24k", compactOutputTokens(23_600))
        assertEquals("1.5M", compactOutputTokens(1_500_000))

        val provider = tokenTag(RunMetrics(2_300, 41_000, RunMetricsTokenSource.PROVIDER, MetricsWindow.STREAM, 3))
        assertNotNull(provider)
        assertEquals("↓ 2.3k tokens", provider.label)
        assertFalse(provider.estimated)

        val estimated = tokenTag(RunMetrics(850, 12_000, RunMetricsTokenSource.ESTIMATED, MetricsWindow.OBSERVED, 1))
        assertNotNull(estimated)
        assertEquals("↓ ~850 tokens", estimated.label)
        assertTrue(estimated.estimated)

        assertNull(tokenTag(RunMetrics(0, 1_000, RunMetricsTokenSource.PROVIDER, MetricsWindow.STREAM, 1)))
    }

    @Test
    fun presentTimelineExposesSettledAndWorkingOutputTokens() {
        val user = TimelineItem.User(
            key = "u1",
            text = "hi",
            event = projected(1, "user_message_chunk", "run-1"),
            attachments = emptyList(),
        )
        val assistant = TimelineItem.Assistant(
            key = "a1",
            text = "hello",
            event = projected(2, "agent_message_chunk", "run-1"),
        )
        val metrics = mapOf(
            "run-1" to RunMetrics(2_300, 41_000, RunMetricsTokenSource.PROVIDER, MetricsWindow.STREAM, 2),
        )

        val settled = presentTimeline(
            previous = null,
            sessionId = "s-1",
            timeline = listOf(user, assistant),
            queuedRunIds = emptySet(),
            working = false,
            metricsByRun = metrics,
        )
        val answerRow = settled.grouping.rows.filterIsInstance<TimelineRow.Single>().last()
        assertEquals("↓ 2.3k tokens", settled.tokens[answerRow.key]?.label)
        assertNull(settled.workingTokens)

        val running = presentTimeline(
            previous = null,
            sessionId = "s-1",
            timeline = listOf(user, assistant),
            queuedRunIds = emptySet(),
            working = true,
            metricsByRun = metrics,
        )
        assertEquals("↓ 2.3k tokens", running.workingTokens?.label)
    }
}
