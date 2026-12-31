package riffet.ui.timeline

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import riffet.contracts.WorkbenchEvent
import riffet.core.AssistantPhase
import riffet.core.ProjectedEvent
import riffet.core.ReasoningChannel
import riffet.core.TimelineItem
import riffet.prose.ProseSlice
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class TimelineViewportTest {
    private fun event(seq: Long, type: String, turn: String = "t1", data: JsonObject = JsonObject(emptyMap())): ProjectedEvent {
        val base = WorkbenchEvent(
            sequence = seq,
            sessionId = "s1",
            runId = turn,
            type = type,
            data = data,
            createdAt = "2026-12-31T00:00:0${seq % 10}Z",
        )
        return ProjectedEvent(base = base, projectionKey = "e:$seq", sourceEvents = listOf(base), turn = turn)
    }

    private fun assistant(seq: Long, text: String, turn: String = "t1", phase: AssistantPhase? = AssistantPhase.FINAL_ANSWER) =
        TimelineItem.Assistant(key = "a:$seq", text = text, event = event(seq, "agent_message_chunk", turn), phase = phase)

    private fun tool(seq: Long, turn: String = "t1", status: String = "completed") =
        TimelineItem.Tool(
            key = "tool:$seq",
            event = event(
                seq,
                "tool_call",
                turn,
                JsonObject(mapOf("kind" to JsonPrimitive("read"), "status" to JsonPrimitive(status), "title" to JsonPrimitive("Read $seq"))),
            ),
        )

    private fun narration(seq: Long, text: String, turn: String = "t1") =
        TimelineItem.Thought(
            key = "thought:$seq",
            text = text,
            event = event(seq, "agent_thought_chunk", turn),
            channel = ReasoningChannel.NARRATION,
        )

    @Test
    fun shortTranscriptDragDoesNotCancelFollowing() {
        assertTrue(
            decideFollowAfterUserDrag(
                currentlyFollowing = true,
                canScrollBackward = false,
                canScrollForward = false,
                hasNewerHistory = false,
            ),
        )
        assertFalse(
            decideFollowAfterUserDrag(
                currentlyFollowing = false,
                canScrollBackward = false,
                canScrollForward = false,
                hasNewerHistory = false,
            ),
        )
    }

    @Test
    fun userDragIntentRespectsTailAndEvictedWindow() {
        // Scrolling up away from bottom pauses follow.
        assertFalse(
            decideFollowAfterUserDrag(
                currentlyFollowing = true,
                canScrollBackward = true,
                canScrollForward = true,
                hasNewerHistory = false,
            ),
        )
        // Scrolling back flush to live tail resumes follow.
        assertTrue(
            decideFollowAfterUserDrag(
                currentlyFollowing = false,
                canScrollBackward = true,
                canScrollForward = false,
                hasNewerHistory = false,
            ),
        )
        // Reaching local bottom of an evicted older window does NOT resume follow.
        assertFalse(
            decideFollowAfterUserDrag(
                currentlyFollowing = false,
                canScrollBackward = true,
                canScrollForward = false,
                hasNewerHistory = true,
            ),
        )
    }

    @Test
    fun nestedDragIgnoresHorizontalAndSideEffectScrolls() {
        val nested = NestedDrag()
        nested.onPreScroll(Offset(x = -60f, y = 0f), NestedScrollSource.UserInput)
        assertFalse(nested.active)
        nested.onPreScroll(Offset(x = -60f, y = 10f), NestedScrollSource.UserInput)
        assertFalse(nested.active)
        nested.onPreScroll(Offset(x = 0f, y = 40f), NestedScrollSource.SideEffect)
        assertFalse(nested.active)
        nested.onPreScroll(Offset(x = 0f, y = 40f), NestedScrollSource.UserInput)
        assertTrue(nested.active)
    }

    @Test
    fun resumeToTailOnlyAnimatesWhenTailIsNotYetVisible() {
        assertTrue(shouldAnimateResumeToTail(lastVisibleIndex = null, tailIndex = 20))
        assertTrue(shouldAnimateResumeToTail(lastVisibleIndex = 18, tailIndex = 20))
        // Tail already visible at bottom of viewport (even with positive offset) needs no animateScrollToItemNear.
        assertFalse(shouldAnimateResumeToTail(lastVisibleIndex = 20, tailIndex = 20))
    }

    @Test
    fun computeNearJumpStartNeverJumpsOppositeToTravelDirection() {
        assertNull(computeNearJumpStart(firstVisible = 10, lastVisible = 15, target = 20))
        assertEquals(47, computeNearJumpStart(firstVisible = 10, lastVisible = 15, target = 50))
        // Never jumps backward if firstVisible is already past target - leadItems.
        assertEquals(48, computeNearJumpStart(firstVisible = 48, lastVisible = 40, target = 50))
        assertEquals(13, computeNearJumpStart(firstVisible = 50, lastVisible = 55, target = 10))
    }

    @Test
    fun anchorRestorationMapsMiddleItemInsideCollapsedProcessToItsHeader() {
        val tools = listOf(tool(1), tool(2), tool(3), tool(4))
        val answer = assistant(5, "Final answer")
        val runningGrouping = buildTimelineGrouping(tools, sessionRunning = true)
        val settledGrouping = buildTimelineGrouping(tools + answer, sessionRunning = false)

        val folds = ProcessFolds()
        val prevLayout = layoutTimeline(runningGrouping.rows, previous = null, folds = folds, plan = null, allowAutoFold = true)
        // Simulate process folding on turn settlement.
        val nextLayout = layoutTimeline(settledGrouping.rows, previous = prevLayout, folds = folds, plan = null, allowAutoFold = true)

        val middleEntryIndex = prevLayout.entries.indexOfFirst { it is TimelineEntry.ProcessChild && it.item.key == "tool:2" }
        assertTrue(middleEntryIndex >= 0)
        val middleEntry = prevLayout.entries[middleEntryIndex]

        val restoration = resolveScrollAnchor(
            prev = prevLayout.entries,
            next = nextLayout.entries,
            visible = listOf(VisibleItemSnapshot(middleEntryIndex, middleEntry.key, offset = -40, size = 80)),
            firstVisibleIndex = middleEntryIndex,
            firstVisibleOffset = 40,
        )
        assertNotNull(restoration)
        val headerIndex = nextLayout.entries.indexOfFirst { it is TimelineEntry.ProcessHeader }
        assertEquals(headerIndex, restoration.targetIndex)
        assertEquals(40, restoration.scrollOffset)
        assertEquals(0f, restoration.postFrameDelta)
    }

    @Test
    fun anchorRestorationPreservesIndexShiftWhenPrependingOlderRows() {
        val rowA = TimelineRow.Single("a:10", assistant(10, "A"), "t1", settled = true)
        val rowB = TimelineRow.Single("a:11", assistant(11, "B"), "t1", settled = true)
        val rowOlder = TimelineRow.Single("a:1", assistant(1, "Older"), "t0", settled = true)

        val prev = listOf(TimelineEntry.Row(rowA, rowA.key, 0.dp), TimelineEntry.Row(rowB, rowB.key, 0.dp))
        val next = listOf(
            TimelineEntry.Row(rowOlder, rowOlder.key, 0.dp),
            TimelineEntry.Row(rowA, rowA.key, 0.dp),
            TimelineEntry.Row(rowB, rowB.key, 0.dp),
        )

        // When not dragging, deterministically restores shifted index even if LazyListState forgot lastKnownKey.
        val restored = resolveScrollAnchor(
            prev = prev,
            next = next,
            visible = listOf(VisibleItemSnapshot(0, rowA.key, offset = -120, size = 300)),
            firstVisibleIndex = 0,
            firstVisibleOffset = 120,
            readerDragging = false,
        )
        assertEquals(AnchorRestoration(targetIndex = 1, scrollOffset = 120, postFrameDelta = 0f), restored)

        // During an active drag, yields to Compose's native scroll position without disrupting the drag.
        assertNull(
            resolveScrollAnchor(
                prev = prev,
                next = next,
                visible = listOf(VisibleItemSnapshot(0, rowA.key, offset = -120, size = 300)),
                firstVisibleIndex = 0,
                firstVisibleOffset = 120,
                readerDragging = true,
            ),
        )
    }

    @Test
    fun anchorRestorationPicksClosestSurvivingProsePageInsteadOfSnappingToPageZero() {
        val item = assistant(20, "Long message")
        val row = TimelineRow.Single(item.key, item, "t1", settled = true)
        fun fakePage(index: Int, last: Boolean) = ProsePage(
            index = index,
            slice = ProseSlice(index..index, index * 100),
            last = last,
            horizontal = null,
            codeWidth = null,
            fallbackEnd = (index + 1) * 100,
            reload = null,
            match = androidx.compose.runtime.mutableStateOf(null),
            locate = { 0 },
        )
        val prev = listOf(
            TimelineEntry.Row(row, row.key, 0.dp, fakePage(0, false)),
            TimelineEntry.Row(row, "${row.key}/prose:1", 0.dp, fakePage(1, false)),
            TimelineEntry.Row(row, "${row.key}/prose:2", 0.dp, fakePage(2, true)),
        )
        val next = listOf(
            TimelineEntry.Row(row, row.key, 0.dp, fakePage(0, false)),
            TimelineEntry.Row(row, "${row.key}/prose:1", 0.dp, fakePage(1, true)),
        )
        val restoration = resolveScrollAnchor(
            prev = prev,
            next = next,
            visible = listOf(VisibleItemSnapshot(2, "${row.key}/prose:2", offset = -30, size = 200)),
            firstVisibleIndex = 2,
            firstVisibleOffset = 30,
        )
        assertNotNull(restoration)
        assertEquals(1, restoration.targetIndex)
        assertEquals(30, restoration.scrollOffset)
    }

    @Test
    fun deferredAutoFoldKeepsProcessAndToolRunOpenWhileBrowsingOffTail() = runTest {
        val tools = listOf(tool(1), tool(2), tool(3))
        val trailingNarration = narration(4, "Inspecting next")
        val finalAnswer = assistant(5, "Done")
        val folds = ProcessFolds()
        val coordinator = TimelineLoadCoordinator(root = null)

        // Step 1: Turn is running at the tail with 3 tools; process and tool run are open.
        val step1 = buildTimelineGrouping(tools, sessionRunning = true)
        val plan1 = coordinator.prepare(step1)
        val layout1 = layoutTimeline(step1.rows, previous = null, folds = folds, plan = plan1, allowAutoFold = true)
        assertTrue(layout1.entries.any { it is TimelineEntry.ProcessHeader && it.open })
        assertTrue(layout1.entries.any { it is TimelineEntry.ToolRun && it.open })

        // Step 2: Reader scrolls up off-tail (allowAutoFold = false). Trailing narration arrives after the tool run.
        // The previously open tool run MUST remain open instead of collapsing mid-read.
        val step2 = buildTimelineGrouping(tools + trailingNarration, sessionRunning = true)
        val plan2 = coordinator.prepare(step2)
        val layout2 = layoutTimeline(step2.rows, previous = layout1, folds = folds, plan = plan2, allowAutoFold = false)
        assertTrue(layout2.entries.any { it is TimelineEntry.ToolRun && it.open })

        // Step 3: Turn completes while reader is still off-tail (allowAutoFold = false).
        // The previously open process block MUST stay open instead of collapsing 30+ rows above the viewport.
        val step3 = buildTimelineGrouping(tools + trailingNarration + finalAnswer, sessionRunning = false)
        val plan3 = coordinator.prepare(step3)
        val layout3 = layoutTimeline(step3.rows, previous = layout2, folds = folds, plan = plan3, allowAutoFold = false)
        assertTrue(layout3.entries.any { it is TimelineEntry.ProcessHeader && it.open })

        // Step 4: Reader returns to live tail (allowAutoFold = true). Deferred folds release cleanly.
        val layout4 = layoutTimeline(step3.rows, previous = layout3, folds = folds, plan = plan3, allowAutoFold = true)
        assertTrue(layout4.entries.any { it is TimelineEntry.ProcessHeader && !it.open })
    }

    @Test
    fun streamingAssistantMessageNeverSplitsIntoProsePages() = runTest {
        val longText = (1..20).joinToString("\n\n") { "Paragraph $it with enough content to exceed block budget." }
        val streamingItem = assistant(1, longText, phase = AssistantPhase.FINAL_ANSWER)
        val streamingGrouping = buildTimelineGrouping(listOf(streamingItem), sessionRunning = true)
        assertTrue(assistantPages(streamingItem, streaming = true).isEmpty())

        val coordinator = TimelineLoadCoordinator(root = null)
        val planLive = coordinator.prepare(streamingGrouping)
        assertTrue(planLive.documents[streamingItem.key]?.pages.isNullOrEmpty())

        // Settling the just-streamed message keeps it unsplit on screen so turn completion causes zero jump.
        val settledGrouping = buildTimelineGrouping(listOf(streamingItem), sessionRunning = false)
        val planSettled = coordinator.prepare(settledGrouping)
        assertTrue(planSettled.documents[streamingItem.key]?.pages.isNullOrEmpty())
    }
}
