package riffet.ui.timeline

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.layout
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.v2.runComposeUiTest
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import riffet.contracts.WorkbenchEvent
import riffet.core.AssistantPhase
import riffet.core.ProjectedEvent
import riffet.core.TimelineItem
import riffet.prose.ProseEngine
import kotlin.math.abs
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

@OptIn(ExperimentalTestApi::class)
class TimelineComposeScrollTest {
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

    private fun assistant(seq: Long, text: String, turn: String = "t1") =
        TimelineItem.Assistant(key = "a:$seq", text = text, event = event(seq, "agent_message_chunk", turn), phase = AssistantPhase.FINAL_ANSWER)

    private fun tool(seq: Long, turn: String = "t1") = TimelineItem.Tool(
        key = "tool:$seq",
        event = event(
            seq,
            "tool_call",
            turn,
            JsonObject(mapOf("kind" to JsonPrimitive("read"), "status" to JsonPrimitive("completed"), "title" to JsonPrimitive("Read $seq"))),
        ),
    )

    @Composable
    private fun TestTimelineHost(
        layout: TimelineLayout,
        follow: TimelineFollow,
        listState: LazyListState,
        rowHeightDp: (TimelineEntry) -> Int,
        tailHeightDp: Int = 24,
    ) {
        val viewport = remember(listState) { TimelineViewportController(listState) }
        val tailIndex = layout.entries.size
        val readerDragging = TimelineViewportEffects(
            controller = viewport,
            follow = follow,
            entries = layout.entries,
            tailIndex = tailIndex,
            heldNow = false,
            foldingNow = false,
            focusActive = false,
            findActive = false,
            hasNewerHistory = false,
            loadingNewerHistory = false,
            visibility = null,
            reachTop = null,
            reachTopKey = null,
            reachBottom = null,
            reachBottomKey = null,
            onReaderAtEndChanged = null,
        )
        LazyColumn(
            state = listState,
            modifier = Modifier
                .size(width = 360.dp, height = 400.dp)
                .layout { measurable, constraints ->
                    viewport.onPreMeasure(
                        entries = layout.entries,
                        tailIndex = tailIndex,
                        following = follow.following,
                        held = false,
                        hasNewerHistory = false,
                        focusActive = false,
                        findActive = false,
                        folding = false,
                        readerDragging = readerDragging,
                        visible = true,
                        hasFooter = true,
                        hasTrailing = false,
                        bottomInsetPx = 0,
                    )
                    val placeable = measurable.measure(constraints)
                    layout(placeable.width, placeable.height) { placeable.place(0, 0) }
                },
        ) {
            items(items = layout.entries, key = { it.key }) { entry ->
                Box(Modifier.fillMaxWidth().height(rowHeightDp(entry).dp))
            }
            item(key = PENDING_INTERACTION_KEY) {
                Box(Modifier.fillMaxWidth().height(tailHeightDp.dp))
            }
        }
    }

    @Test
    fun streamingChunksStayPinnedAtTailWithoutBackwardJump() = runComposeUiTest {
        val folds = ProcessFolds()
        val follow = TimelineFollow()
        var itemsList by mutableStateOf((1L..15L).map { assistant(it, "Row $it", turn = "t$it") })
        var tailExtraHeight by mutableIntStateOf(60)
        lateinit var listState: LazyListState

        setContent {
            listState = rememberLazyListState()
            val grouping = buildTimelineGrouping(itemsList, sessionRunning = true)
            val layout = layoutTimeline(grouping.rows, previous = null, folds = folds, plan = null, allowAutoFold = follow.following)
            TestTimelineHost(
                layout = layout,
                follow = follow,
                listState = listState,
                rowHeightDp = { entry -> if (entry.key == itemsList.last().key) tailExtraHeight else 80 },
            )
        }
        waitForIdle()
        assertFalse(listState.canScrollForward, "Initial open while following must pin to tail")

        var maxLastVisibleIndex = listState.layoutInfo.visibleItemsInfo.last().index
        // Stream 25 rapid chunks growing the last item across multiple viewports + appending new rows.
        for (step in 1..25) {
            tailExtraHeight += 35
            itemsList = if (step % 5 == 0) {
                itemsList + assistant(15L + step, "New row $step", turn = "t${15 + step}")
            } else {
                itemsList.dropLast(1) + assistant(itemsList.last().event.sequence, "Row chunk $step", turn = itemsList.last().event.turn ?: "t15")
            }
            waitForIdle()
            val lastIdx = listState.layoutInfo.visibleItemsInfo.last().index
            assertTrue(lastIdx >= maxLastVisibleIndex, "Viewport must never jump backward during streaming (step=$step, prev=$maxLastVisibleIndex, now=$lastIdx)")
            maxLastVisibleIndex = lastIdx
            assertFalse(listState.canScrollForward, "Viewport must remain flush at bottom while following (step=$step)")
        }
    }

    @Test
    fun inPlaceGrowthWithoutEntriesChangeCatchesUpWhileFollowing() = runComposeUiTest {
        val folds = ProcessFolds()
        val follow = TimelineFollow()
        val baseItems = (1L..10L).map { assistant(it, "Row $it", turn = "t$it") }
        val fixedGrouping = buildTimelineGrouping(baseItems, sessionRunning = true)
        val fixedLayout = layoutTimeline(fixedGrouping.rows, previous = null, folds = folds, plan = null, allowAutoFold = true)
        var lastRowHeight by mutableIntStateOf(80)
        lateinit var listState: LazyListState

        setContent {
            listState = rememberLazyListState()
            TestTimelineHost(
                layout = fixedLayout,
                follow = follow,
                listState = listState,
                rowHeightDp = { entry -> if (entry.key == "a:10") lastRowHeight else 80 },
            )
        }
        waitForIdle()
        assertFalse(listState.canScrollForward)

        // Grow the last row in place WITHOUT changing `fixedLayout.entries` (simulating async Markdown/image layout).
        lastRowHeight = 520
        waitForIdle()
        assertFalse(listState.canScrollForward, "Post-measure overhang watcher must keep tail flush after in-place child growth")
        assertEquals(fixedLayout.entries.size, listState.layoutInfo.visibleItemsInfo.last().index)
    }

    @Test
    fun offTailReadingHoldsExactAnchorAcrossStreamingAndTurnCompletionAutoFold() = runComposeUiTest {
        val folds = ProcessFolds()
        val follow = TimelineFollow()
        val initialTools = (1L..10L).map { tool(it, turn = "t2") }
        var itemsList by mutableStateOf(
            listOf(assistant(0, "Earlier turn", turn = "t1")) + initialTools + listOf(
                assistant(11, "Streaming answer 1", turn = "t2"),
                assistant(12, "Streaming answer 2", turn = "t2"),
                assistant(13, "Streaming answer 3", turn = "t2"),
            ),
        )
        var running by mutableStateOf(true)
        var currentLayout: TimelineLayout? = null
        lateinit var listState: LazyListState

        setContent {
            listState = rememberLazyListState()
            val grouping = buildTimelineGrouping(itemsList, sessionRunning = running)
            val layout = remember(itemsList, running, follow.following, folds.version) {
                layoutTimeline(grouping.rows, previous = currentLayout, folds = folds, plan = null, allowAutoFold = follow.following)
                    .also { currentLayout = it }
            }
            TestTimelineHost(
                layout = layout,
                follow = follow,
                listState = listState,
                rowHeightDp = { 90 },
            )
        }
        waitForIdle()

        // Reader scrolls up into the middle of the transcript and pauses follow.
        follow.pause()
        runOnIdle { listState.requestScrollToItem(index = 6, scrollOffset = 35) }
        waitForIdle()

        val anchorBefore = listState.layoutInfo.visibleItemsInfo.firstOrNull { it.index == listState.firstVisibleItemIndex }
        assertNotNull(anchorBefore)
        val anchorKey = anchorBefore.key
        val anchorOffset = anchorBefore.offset

        // Stream 8 more rows AND then complete the turn (triggering Process `canAutoFold = true`).
        for (i in 1..8) {
            itemsList = itemsList + assistant(13L + i, "More streaming $i", turn = "t2")
            waitForIdle()
            val visibleNow = listState.layoutInfo.visibleItemsInfo.firstOrNull { it.key == anchorKey }
            assertNotNull(visibleNow, "Reading anchor $anchorKey must remain visible during streaming step $i")
            assertEquals(anchorOffset, visibleNow.offset, "Reading anchor must not drift while streaming (step=$i)")
        }

        // Complete the turn while reader is still off-tail: Process block MUST stay open (deferred fold) with 0px drift!
        running = false
        waitForIdle()
        val afterSettle = listState.layoutInfo.visibleItemsInfo.firstOrNull { it.key == anchorKey }
        assertNotNull(afterSettle, "Reading anchor must stay visible when turn settles off-tail")
        assertEquals(anchorOffset, afterSettle.offset, "Turn completion must cause 0px drift while reading off-tail")
        assertTrue(currentLayout!!.entries.any { it is TimelineEntry.ProcessHeader && it.open }, "Process auto-fold must be deferred while reading off-tail")

        // Returning to live releases deferred folds and scrolls cleanly to the true tail.
        follow.resume()
        waitForIdle()
        val settledLayout = requireNotNull(currentLayout)
        assertTrue(settledLayout.entries.any { it is TimelineEntry.ProcessHeader && !it.open }, "Deferred fold must release upon returning to live tail")
        assertFalse(listState.canScrollForward, "Returning to live must land flush at the bottom")
    }

    @Test
    fun prependingOlderHistoryWhileOffTailPreservesReadingAnchor() = runComposeUiTest {
        val folds = ProcessFolds()
        val follow = TimelineFollow()
        var itemsList by mutableStateOf((20L..35L).map { assistant(it, "Row $it", turn = "t$it") })
        var prevLayout: TimelineLayout? = null
        lateinit var listState: LazyListState

        setContent {
            listState = rememberLazyListState()
            val grouping = buildTimelineGrouping(itemsList, sessionRunning = false)
            val layout = remember(itemsList, follow.following) {
                layoutTimeline(grouping.rows, previous = prevLayout, folds = folds, plan = null, allowAutoFold = follow.following)
                    .also { prevLayout = it }
            }
            TestTimelineHost(layout = layout, follow = follow, listState = listState, rowHeightDp = { 80 })
        }
        waitForIdle()

        follow.pause()
        runOnIdle { listState.requestScrollToItem(index = 3, scrollOffset = 25) }
        waitForIdle()
        val anchorKey = listState.layoutInfo.visibleItemsInfo.first { it.index == listState.firstVisibleItemIndex }.key
        val anchorOffset = listState.layoutInfo.visibleItemsInfo.first { it.index == listState.firstVisibleItemIndex }.offset

        // Prepend 15 older rows above the current window.
        val older = (5L..19L).map { assistant(it, "Older $it", turn = "t$it") }
        itemsList = older + itemsList
        waitForIdle()

        val afterPrepend = listState.layoutInfo.visibleItemsInfo.firstOrNull { it.key == anchorKey }
        assertNotNull(afterPrepend, "Anchor $anchorKey must remain on screen after prepending older rows")
        assertTrue(abs(afterPrepend.offset - anchorOffset) <= 1, "Anchor offset must stay locked (before=$anchorOffset, after=${afterPrepend.offset})")
    }

    @Test
    fun midStreamResumeNeverStrandsViewportWhenNewRowsArrive() = runComposeUiTest {
        val folds = ProcessFolds()
        val follow = TimelineFollow()
        var itemsList by mutableStateOf((1L..30L).map { assistant(it, "Row $it", turn = "t$it") })
        lateinit var listState: LazyListState

        setContent {
            listState = rememberLazyListState()
            val grouping = buildTimelineGrouping(itemsList, sessionRunning = true)
            val layout = remember(itemsList, follow.following) {
                layoutTimeline(grouping.rows, previous = null, folds = folds, plan = null, allowAutoFold = follow.following)
            }
            TestTimelineHost(layout = layout, follow = follow, listState = listState, rowHeightDp = { 80 })
        }
        waitForIdle()

        // Jump all the way to the top (far away from tail).
        follow.pause()
        runOnIdle { listState.requestScrollToItem(0, 0) }
        waitForIdle()
        assertEquals(0, listState.firstVisibleItemIndex)

        // Resume to live AND simultaneously append new streaming rows every tick.
        follow.resume()
        for (i in 1..6) {
            itemsList = itemsList + assistant(30L + i, "Live $i", turn = "t${30 + i}")
            mainClock.advanceTimeByFrame()
        }
        waitForIdle()

        assertFalse(listState.canScrollForward, "Mid-stream resume must reach the final live tail even as new rows arrive")
        assertEquals(itemsList.size, listState.layoutInfo.visibleItemsInfo.last().index)
    }

    @Test
    fun proseCacheEvictionNeverUnsplitsSettledDocument() = runTest {
        if (!ProseEngine.isAvailable) return@runTest
        val longText = (1..24).joinToString("\n\n") { "Paragraph $it has enough text to split into multiple prose pages on mobile." }
        val settled = assistant(1, longText, turn = "t1")
        // Warm native prose cache so settled document splits into multiple pages.
        ProseEngine.parseCached(longText, proseFlagsFor(streaming = false))
        val grouping1 = buildTimelineGrouping(listOf(settled), sessionRunning = false)
        val coordinator = TimelineLoadCoordinator(root = null)
        val plan1 = coordinator.prepare(grouping1)
        val initialPages = plan1.documents[settled.key]?.pages.orEmpty()
        assertTrue(initialPages.size > 1, "Expected settled long document to split into >1 prose pages")

        // Evict the entire prose cache and append an unrelated streaming message.
        ProseEngine.clearCache()
        val grouping2 = buildTimelineGrouping(listOf(settled, assistant(2, "New streaming chunk", turn = "t2")), sessionRunning = true)
        val plan2 = coordinator.prepare(grouping2)
        assertEquals(
            initialPages.size,
            plan2.documents[settled.key]?.pages?.size,
            "Prose cache eviction must NEVER collapse an already-split settled message back to 1 page",
        )
        assertTrue(plan2.documents["a:2"]?.pages.isNullOrEmpty(), "Active streaming message must remain unsplit")
    }
}
