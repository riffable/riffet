package riffet.ui.session

import kotlinx.serialization.json.JsonObject
import riffet.contracts.WorkbenchEvent
import riffet.core.ProjectedEvent
import riffet.core.TimelineItem
import riffet.ui.timeline.PreparedTimeline
import riffet.ui.timeline.TimelinePlan
import riffet.ui.timeline.TimelineGrouping
import riffet.ui.timeline.TimelinePresentation
import riffet.ui.timeline.buildTimelineGrouping
import kotlin.test.Test
import kotlin.test.assertSame

class PreviousTimelineTest {
    private fun item(seq: Long, text: String): TimelineItem.Assistant {
        val base = WorkbenchEvent(
            sequence = seq,
            sessionId = "s1",
            runId = "r1",
            type = "agent_message_chunk",
            data = JsonObject(emptyMap()),
            createdAt = "2026-12-22T00:00:00Z",
        )
        val event = ProjectedEvent(base = base, projectionKey = "e:$seq", sourceEvents = listOf(base), turn = "r1")
        return TimelineItem.Assistant(key = "a:$seq", text = text, event = event)
    }

    private fun frame(loaded: Boolean, items: List<TimelineItem>): PreparedTimeline<TimelinePresentation> {
        val grouping: TimelineGrouping = buildTimelineGrouping(items, sessionRunning = false)
        val frame = TimelinePresentation(
            sessionId = "s1",
            loaded = loaded,
            grouping = grouping,
            todos = emptyList(),
            step = null,
            showsWorking = false,
            heldFooter = null,
            compactAbove = List(grouping.rows.size) { false },
        )
        return PreparedTimeline(frame, TimelinePlan())
    }

    @Test
    fun retainsLiveSnapshotAcrossResubscribeResetAndStaleCacheOnBack() {
        val previous = PreviousTimeline()
        val coldCache = frame(loaded = true, items = listOf(item(1, "cached")))
        val live = frame(loaded = true, items = listOf(item(1, "cached"), item(2, "live")))
        val emptyReset = frame(loaded = false, items = emptyList())
        val staleCache = frame(loaded = true, items = listOf(item(1, "stale")))
        val refreshedLive = frame(loaded = true, items = listOf(item(1, "cached"), item(2, "live"), item(3, "newer")))

        // Cold open shows cache immediately, then advances to live.
        assertSame(coldCache, previous.retain(coldCache, cached = true))
        assertSame(live, previous.retain(live, cached = false))

        // Covered by a pushed child session: incoming is null, live snapshot stays intact.
        assertSame(live, previous.retain(null, cached = false))

        // Popping back triggers SessionSync.open() -> empty loaded=false reset + disk cache replay.
        assertSame(live, previous.retain(emptyReset, cached = false))
        assertSame(live, previous.retain(staleCache, cached = true))

        // Once the live stream settles, the fresh snapshot replaces the retained one.
        assertSame(refreshedLive, previous.retain(refreshedLive, cached = false))
    }
}
