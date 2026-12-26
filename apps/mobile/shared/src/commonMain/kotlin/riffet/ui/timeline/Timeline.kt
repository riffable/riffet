package riffet.ui.timeline

import riffet.ui.theme.motionDuration
import riffet.ui.theme.rememberReducedMotion
import riffet.ui.design.riffetMaterialSource
import riffet.ui.design.RiffetMaterialSourceContent
import riffet.ui.design.rememberListSettled
import riffet.ui.preview.LocalListSettled
import riffet.ui.theme.LocalPageActive
import riffet.ui.theme.LocalPageVisibility
import riffet.ui.page.plus

import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.theme.animatePremultipliedColorAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.interaction.collectIsDraggedAsState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Stable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onPlaced
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.PointerInputScope
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.Job
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.mapNotNull
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import riffet.core.PENDING_ROW_POS
import riffet.core.ReasoningChannel
import riffet.core.TimelineItem
import riffet.core.timelineItemTime
import riffet.core.runIdFromTurnKey
import riffet.contracts.SessionBlockage
import riffet.ui.focus.LocalFocusCoordinator
import riffet.ui.state.OpenTrace
import riffet.ui.state.lifecycleTrace
import riffet.ui.state.lifecycleTraceEnabled
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetMotion
import riffet.shared.LocalNativeFeatures
import riffet.shared.NativeFeature

/**
 * The conversation transcript: every [TimelineItem], in order, grouped into turns.
 *
 * This is the mobile counterpart of `TranscriptView` + `Timeline` + `TurnProcess` in
 * apps/web/src/app/session, and it renders what `:core` has already computed. Nothing here
 * re-derives a turn, a tool title, a diff or a speed: `timelineTurnKeys`,
 * `analyzeTimelineTurns`, `toolView`, `toolDiffStats`, `lineDiff` and `Speed.kt` all live in
 * `:core` precisely so that there is one projection and two renderers, not two projections.
 *
 * What it does own:
 *
 *  - one lazy item per [TimelineEntry]: a turn's process block is flattened (see
 *    `TimelineLayout.kt`), so a long turn is composed row by row as it scrolls into view instead of
 *    in one frame;
 *  - following the tail — when a row arrives *and* while the last row grows — and staying put the
 *    moment the reader scrolls up. On a phone, being yanked back to the bottom mid-read is the
 *    single most annoying thing a transcript can do. The state is [TimelineFollow], hoisted so the
 *    host draws the way back ([JumpToLatest]) and resumes following when the reader sends.
 *
 * @param layout the flattened rows, built by the caller so the turn rail can share it.
 * @param tail the newest timeline item; a change of identity (a new row, or the streaming row
 *   growing) re-pins the list to the bottom while the reader is following it.
 * @param folds retains process and tool choices for this visit.
 */
/** LazyColumn item key for a pending interaction card pinned at the end of the transcript. */
internal const val PENDING_INTERACTION_KEY = "timeline-pending-interaction"

@Composable
internal fun Timeline(
    layout: TimelineLayout,
    tail: TimelineItem?,
    folds: ProcessFolds,
    modifier: Modifier = Modifier,
    contentPadding: PaddingValues = PaddingValues(),
    root: String? = null,
    /** Output speed per answer row ([TimelineRow.key]), as [TimelinePresenter] resolves it. */
    speeds: Map<String, SpeedTag> = emptyMap(),
    onOpenFile: (String, Int?) -> Unit = { _, _ -> },
    listState: LazyListState = rememberLazyListState(),
    /** Drawn after the last row and scrolled with it — the web's 正在处理 line. */
    footer: (@Composable () -> Unit)? = null,
    /** Drawn after [footer] at the very end of the transcript (e.g. a pending InteractionCard). */
    trailingContent: (@Composable () -> Unit)? = null,
    /**
     * Called whenever the reader is within about two screens of the oldest loaded row, or everything
     * fits on one screen, and once after the first rows are drawn. It must be cheap and idempotent.
     * Rows keep their [TimelineEntry.key], so a page landing above leaves the reader where they are.
     */
    onReachTop: (() -> Unit)? = null,
    /**
     * What the host's older-page request depends on (loading, more to read, failure). A change re-arms
     * [onReachTop] while the reader is still near the top, so a request that was refused or made no
     * progress is asked again once the host could accept it.
     */
    reachTopKey: Any? = null,
    /** A message to bring into view and flash once, e.g. a search hit; see [TimelineFocusTarget]. */
    focus: TimelineFocusTarget? = null,
    /** The find occurrence to bring into view and mark, held until the next one or the end of find; see [FindLanding]. */
    find: FindLanding? = null,
    /** Whether the list follows the tail; hoisted so the host can offer 回到最新 and resume on send. */
    follow: TimelineFollow = remember { TimelineFollow() },
    viewportHeld: Boolean = false,
    /** Older rows exist above the resident window. */
    hasOlderHistory: Boolean = false,
    /** Newer rows exist below the resident window (window evicted bottom or jumped to an older turn). */
    hasNewerHistory: Boolean = false,
    /** True while a newer-history page (`onReachBottom`) is in flight. */
    loadingNewerHistory: Boolean = false,
    /** Called when the reader approaches the bottom of a window with [hasNewerHistory]. */
    onReachBottom: (() -> Unit)? = null,
    /** Re-arms [onReachBottom] when newer-paging state changes while still near the bottom. */
    reachBottomKey: Any? = null,
    /** Reports which end of the resident window the reader is nearer to, guiding over-budget eviction. */
    onReaderAtEndChanged: ((Boolean) -> Unit)? = null,
    /** Loads the window around a row `pos` when a [focus] target lies outside the resident window. */
    onJumpToPos: ((Long) -> Unit)? = null,
    /** Called once [focus] finishes landing (and flashing) so the host can clear transient jump state. */
    onFocusSettled: ((TimelineFocusTarget) -> Unit)? = null,
) {
    riffet.ui.page.TraceLifecycle("timeline")
    val openedSession = LocalSessionReferenceStore.current?.openSession?.collectAsState()?.value
    val hiddenStoppedTurns = remember(layout, openedSession?.sessionId, openedSession?.control?.blockage) {
        unconfirmedStopTurns(layout, openedSession?.sessionId, openedSession?.control?.blockage)
    }
    val motion = LocalRiffetMotion.current
    val metrics = LocalInterfaceStyle.current.metrics
    val reduced = rememberReducedMotion()
    val focusFadeMillis = motionDuration(reduced, motion.LONG * 2)
    val state = listState
    // A transcript that opens following its tail is measured at the tail from its first frame:
    // laid out from the top, it would compose a screen of the oldest rows only to jump past them.
    // The offset past the end is clamped by the measure itself, so a last answer taller than the
    // screen opens on its newest line (and the footer below it) instead of its first, one frame
    // before the pin below would get there.
    val opened = remember { booleanArrayOf(false) }
    if (!opened[0] && layout.entries.isNotEmpty()) {
        opened[0] = true
        val end = layout.entries.lastIndex + (if (footer != null) 1 else 0) + (if (trailingContent != null) 1 else 0)
        if (follow.following && focus == null) state.requestScrollToItem(end, PAST_THE_END)
    }
    val entries by rememberUpdatedState(layout.entries)
    WarmTranscriptViewport(state, layout)
    val reachTop by rememberUpdatedState(onReachTop)
    val reachKey by rememberUpdatedState(reachTopKey)
    val reachBottom by rememberUpdatedState(onReachBottom)
    val reachBottomState by rememberUpdatedState(reachBottomKey)
    val hasOlderNow by rememberUpdatedState(hasOlderHistory)
    val hasNewerNow by rememberUpdatedState(hasNewerHistory)
    val loadingNewerNow by rememberUpdatedState(loadingNewerHistory)
    val readerAtEndCallback by rememberUpdatedState(onReaderAtEndChanged)
    val jumpToPosNow by rememberUpdatedState(onJumpToPos)
    val focusSettledNow by rememberUpdatedState(onFocusSettled)
    val toggleProcess by rememberUpdatedState(folds::toggle)
    // Rows animate out and move only for a moment after the reader folds or unfolds a turn: at any
    // other time (streaming, following) nothing may slide underneath them.
    val scope = rememberCoroutineScope()
    var folding by remember { mutableStateOf(false) }
    val foldReset = remember { arrayOfNulls<Job>(1) }
    // Fallback scroll anchor preservation runs in LazyColumn's `Modifier.layout` (pre-measure, zero
    // composition side effects). When the first visible item's key still exists in `layout.entries`,
    // Compose's own `LazyListScrollPosition` handles index shift natively without disrupting drags.
    val anchorTracker = remember(state) { ScrollAnchorTracker() }
    val foldByReader: (String, Boolean) -> Unit = remember(motion, reduced, folds) {
        { key, open ->
            // Every toggle is launched on its own and always applied; only the end of the window is
            // restarted by the next one.
            scope.launch {
                // The rows leaving must already carry their exit when the toggle removes them, so
                // the flag is composed into them first.
                folding = true
                withFrameNanos { } // compose-pitfalls: allow two-frame fold exit composition yield
                withFrameNanos { } // compose-pitfalls: allow two-frame fold exit composition yield
                folds.setOpen(key, !open)
                foldReset[0]?.cancel()
                foldReset[0] = scope.launch {
                    delay(motionDuration(reduced, motion.LONG).toLong())
                    folding = false
                }
            }
        }
    }
    val foldingNow by rememberUpdatedState(folding)
    // The row hosting the focus flash, and whether it is lit; only that row runs an animation.
    var flashed by remember { mutableStateOf<String?>(null) }
    var flashLit by remember { mutableStateOf(false) }
    // Read inside each row rather than captured: a metrics frame then recomposes only the rows
    // whose own label changed, not every row on screen.
    val speedsState = rememberUpdatedState(speeds)

    suspend fun flashRow(key: String?) {
        flashed = key
        flashLit = true
        try {
            delay((motion.LONG * 4).toLong())
            flashLit = false
            delay(focusFadeMillis.toLong())
        } finally {
            flashLit = false
            flashed = null
        }
    }

    LaunchedEffect(focus, focusFadeMillis, motion) {
        val target = focus ?: return@LaunchedEffect
        anchorTracker.focusLanding = true
        val index = try {
            // The wait starts once the transcript has rows: a slow load is not a missing message.
            snapshotFlow { entries.isNotEmpty() }.first { it }
            var unfolded = false
            var jumped = false
            val located = withTimeoutOrNull(FOCUS_WAIT_MILLIS) {
                snapshotFlow { entries }.mapNotNull { current ->
                    if (current.revealGroup(folds) { it.event.sequence == target.sequence }) return@mapNotNull null
                    val exact = current.indexOfFirst { entry ->
                        entry !is TimelineEntry.ProcessHeader && entry !is TimelineEntry.ToolRun &&
                            (entry !is TimelineEntry.ProcessChild || entry.merged == null) &&
                            entrySequence(entry) == target.sequence
                    }
                    if (exact >= 0) return@mapNotNull exact
                    // A tool call inside a folded turn has no entry until the turn is unfolded; once.
                    if (!unfolded) {
                        val header = current.firstOrNull { entry ->
                            entry is TimelineEntry.ProcessHeader && !entry.open && entry.row.items.any { it.event.sequence == target.sequence }
                        } as TimelineEntry.ProcessHeader?
                        if (header != null) {
                            unfolded = true
                            toggleProcess(header.row)
                            return@mapNotNull null
                        }
                    }
                    // A search hit or outline turn outside the resident window asks Sync v3 for `around`.
                    if (!jumped && jumpToPosNow != null) {
                        val firstSeq = current.firstNotNullOfOrNull { entrySequence(it)?.takeIf { seq -> seq < PENDING_ROW_POS } }
                        val lastSeq = current.asReversed().firstNotNullOfOrNull { entrySequence(it)?.takeIf { seq -> seq < PENDING_ROW_POS } }
                        val outsideBefore = firstSeq != null && target.sequence < firstSeq && hasOlderNow
                        val outsideAfter = lastSeq != null && target.sequence > lastSeq && hasNewerNow
                        if (outsideBefore || outsideAfter) {
                            jumped = true
                            jumpToPosNow?.invoke(target.sequence)
                        }
                    }
                    null
                }.first()
            } ?: entries.indexOfLast { (entrySequence(it) ?: Long.MAX_VALUE) <= target.sequence }.takeIf { it >= 0 }
            val resolved = located ?: return@LaunchedEffect
            // Whatever arrives next must not pull the reader away from what they came to see.
            follow.following = false
            state.scrollToItem(resolved)
            resolved
        } finally {
            anchorTracker.focusLanding = false
        }
        try {
            flashRow(entries.getOrNull(index)?.key)
        } finally {
            focusSettledNow?.invoke(target)
        }
    }

    val pin = remember { TailPin() }
    val dragged = state.interactionSource.collectIsDraggedAsState()
    // A drag that starts inside a row's own scroller (a tool output, a long message) reaches the list
    // through nested scroll: the list moves, but its interaction source records no drag and it never
    // reports a scroll in progress, so without this the pin below takes it back every frame.
    val nestedDrag = remember { NestedDrag() }
    val readerDragging by remember { derivedStateOf { dragged.value || nestedDrag.active } }
    // Landing on a find occurrence: wait for its row while the window around it is loaded, land once
    // per request, and give up when the reader takes the list or a newer request arrives. A row the
    // mark cannot be drawn in is tinted whole instead.
    val findAnchor = remember { FindAnchor() }
    val listPlace = remember { arrayOfNulls<LayoutCoordinates>(1) }
    LaunchedEffect(find?.request, focusFadeMillis, motion) {
        val landing = find ?: return@LaunchedEffect
        var unfolded = false
        val located = withTimeoutOrNull(FIND_WAIT_MILLIS) {
            // The flow only reads: unfolding writes state, which a snapshot flow's read-only snapshot refuses.
            snapshotFlow { if (readerDragging) null else entries }.map { current ->
                if (current == null) return@map ABANDONED
                if (current.revealGroup(folds) { it.key == landing.key }) return@map NOT_YET
                val exact = current.indexOfFirst { it.holds(landing.key) }
                if (exact >= 0) {
                    val page = (current[exact] as? TimelineEntry.Row)?.page ?: return@map exact
                    val part = withContext(Dispatchers.Default) { // compose-pitfalls: allow explicit find resolves a target before scrolling
                        page.findPage(landing.highlight)
                    }
                    if (readerDragging) return@map ABANDONED
                    if (entries.getOrNull(exact) !== current[exact]) return@map NOT_YET
                    return@map exact + part
                }
                // An item inside a folded turn has no entry until the turn is unfolded; once.
                if (!unfolded) {
                    val header = current.firstOrNull { entry ->
                        entry is TimelineEntry.ProcessHeader && !entry.open && entry.row.items.any { it.key == landing.key }
                    } as TimelineEntry.ProcessHeader?
                    if (header != null) {
                        unfolded = true
                        toggleProcess(header.row)
                    }
                }
                NOT_YET
            }.first { it != NOT_YET }
        } ?: return@LaunchedEffect
        if (located < 0) return@LaunchedEffect
        follow.following = false
        state.scrollToItem(located)
        val entry = entries.getOrNull(located)
        val item = when (entry) {
            is TimelineEntry.Row -> (entry.row as? TimelineRow.Single)?.item
            is TimelineEntry.ProcessChild -> entry.item
            else -> null
        }
        if (entry == null) return@LaunchedEffect
        // Always a mark or a tint: a row the renderer cannot mark the words in (a tool's command, code)
        // is tinted, held as marked words are until the next step or the end of find, which cancel
        // this effect.
        if (!(item != null && item.key == landing.key && entry.marksFind(landing.key) && markDrawn(item, landing.highlight))) {
            flashed = entry.key
            flashLit = true
            try { awaitCancellation() } finally { flashLit = false; flashed = null }
        }
        // The row's top is in view; in a row taller than the screen the mark may not be. The block
        // holding it reports where it is drawn (the line, where the text knows it): a line is centred,
        // with what leads up to it above, and a block taller than half the view starts a quarter down.
        val place = withTimeoutOrNull(FIND_PLACE_WAIT_MILLIS) {
            snapshotFlow { findAnchor.place }.first { it != null && it.coordinates.isAttached }
        } ?: return@LaunchedEffect
        val list = listPlace[0]?.takeIf { it.isAttached } ?: return@LaunchedEffect
        if (readerDragging) return@LaunchedEffect
        val info = state.layoutInfo
        val origin = list.localPositionOf(place.coordinates, Offset.Zero).y
        val (start, end) = place.span() ?: (0f to place.coordinates.size.height.toFloat())
        val top = origin + start
        val height = end - start
        val view = (info.viewportSize.height - info.beforeContentPadding - info.afterContentPadding).toFloat()
        val wanted = if (height <= view / 2) info.beforeContentPadding + (view - height) / 2 else info.beforeContentPadding + view / 4
        state.scrollBy(top - wanted)
    }
    LaunchedEffect(state, follow, layout.entries) {
        val delta = anchorTracker.pendingDelta
        if (delta == 0f) return@LaunchedEffect
        withFrameNanos { } // compose-pitfalls: allow one-frame scroll anchor restore yield
        anchorTracker.pendingDelta = 0f
        if (!follow.following && !readerDragging) state.dispatchRawDelta(delta)
    }
    LaunchedEffect(state, follow) {
        // Only the reader's *own* gesture changes the intent to follow. Reaching the bottom of an
        // evicted older window (`hasNewerNow == true`) is NOT the live tail: keep `following = false`
        // so `onReachBottom` pages newer rows in seamlessly until the true live end is reached.
        snapshotFlow { Triple(readerDragging, state.canScrollForward || hasNewerNow, pin.animating) }
            .collect { (dragging, awayFromLiveEnd, ownScroll) ->
                if (dragging && !ownScroll) {
                    if (awayFromLiveEnd || !state.canScrollBackward) follow.following = false
                    else follow.resume()
                }
            }
    }
    LaunchedEffect(state, follow) {
        // Tell the sliding window which end the reader is nearer to, so over-budget eviction always
        // drops rows from the far end and never yanks rows out from under the reader.
        snapshotFlow {
            val measured = entries.isNotEmpty() && state.layoutInfo.visibleItemsInfo.isNotEmpty()
            follow.following || (measured && state.rowsBelowViewport() <= state.rowsAboveViewport())
        }.collect { atEnd -> readerAtEndCallback?.invoke(atEnd) }
    }
    LaunchedEffect(state, follow) {
        // Read older pages only after the reader leaves the tail. A short collapsed transcript can
        // fit on screen even with a full window; paging it while following would evict the newest rows.
        // The size re-arms after a page lands and the host's [reachTopKey] after request state moves.
        snapshotFlow {
            // Before the first measure both `canScroll*` read false, which would pass for "fits on screen".
            val measured = entries.isNotEmpty() && state.layoutInfo.visibleItemsInfo.isNotEmpty()
            val viewport = state.layoutInfo.viewportSize.height
            val near = measured && !follow.following && (
                state.firstVisibleItemIndex <= TOP_PREFETCH_ITEMS ||
                    state.rowsAboveViewport() <= TOP_PREFETCH_SCREENS * viewport ||
                    (!state.canScrollBackward && !state.canScrollForward)
                )
            Triple(near, entries.size, reachKey)
        }.collect { (near, _, _) -> if (near) reachTop?.invoke() }
    }
    LaunchedEffect(state, follow) {
        // While away from the live head (`hasNewerHistory`) and not already jumping back to live
        // (`!follow.following`), scrolling down toward the end of the resident window loads newer pages.
        snapshotFlow {
            val info = state.layoutInfo
            val visible = info.visibleItemsInfo
            val measured = entries.isNotEmpty() && visible.isNotEmpty()
            val lastVisibleIdx = visible.lastOrNull()?.index ?: 0
            val remaining = (info.totalItemsCount - 1 - lastVisibleIdx).coerceAtLeast(0)
            val near = measured && !follow.following && hasNewerNow && !loadingNewerNow && (
                remaining <= BOTTOM_PREFETCH_ITEMS ||
                    state.rowsBelowViewport() <= BOTTOM_PREFETCH_SCREENS * info.viewportSize.height ||
                    !state.canScrollForward
                )
            Triple(near, entries.size, reachBottomState)
        }.collect { (near, _, _) -> if (near) reachBottom?.invoke() }
    }
    LaunchedEffect(Unit) {
        snapshotFlow { entries.isNotEmpty() }.first { it }
        withFrameNanos { } // compose-pitfalls: allow one-frame yield before OpenTrace.end
        OpenTrace.end()
    }
    // A selection holds the list still: following the tail would scroll the selected row away, and a
    // row that leaves the lazy list takes its selection and Copy menu with it. The end of the
    // selection re-runs this and catches up with whatever streamed in meanwhile.
    val visibility = LocalPageVisibility.current
    val focusSelecting = LocalFocusCoordinator.current.selecting
    val pageActive = if (visibility == null) LocalPageActive.current else true
    val heldNow = viewportHeld || focusSelecting || !pageActive
    val heldState by rememberUpdatedState(heldNow)
    // Something new arrived while the reader is elsewhere: 回到最新 carries a dot until they return.
    var seenTail by remember { mutableStateOf(tail) }
    LaunchedEffect(tail) {
        if (!follow.following && seenTail != null && tail != seenTail) follow.unread = true
        seenTail = tail
    }
    // Keyed on `following` and `hasNewerHistory` too: when jumping back from an older evicted window,
    // wait for the latest window to land (`!hasNewerHistory`) instead of scrolling to the stale window's
    // bottom and clearing `pin.resuming` prematurely.
    LaunchedEffect(tail, heldNow, follow.following, hasNewerHistory, visibility, trailingContent != null) {
        if (!follow.following) {
            pin.wasFollowing = false
            pin.resuming = false
            return@LaunchedEffect
        }
        // The first run after following was off is a resume: it travels to the tail instead of
        // teleporting. Kept until the tail is reached, so a chunk arriving mid-travel carries on.
        if (!pin.wasFollowing) {
            pin.wasFollowing = true
            pin.resuming = true
        }
        if (heldState || entries.isEmpty() || hasNewerHistory) return@LaunchedEffect
        if (visibility != null && !visibility.active) {
            snapshotFlow { visibility.active }.first { it }
            if (heldState || entries.isEmpty() || hasNewerHistory) return@LaunchedEffect
        }
        // Jump to the last item (including footer / trailing interaction card), then to its end: a
        // long answer is taller than the screen, and its newest line — not its first — is what the
        // reader is waiting for. `scrollBy` clamps at the end of the content, so the large delta
        // only means "all the way". A reader's drag outranks this programmatic scroll and cancels it.
        val last = entries.lastIndex
        val expectedEnd = last + (if (footer != null) 1 else 0) + (if (trailingContent != null) 1 else 0)
        if (state.layoutInfo.totalItemsCount <= expectedEnd) {
            withFrameNanos { } // compose-pitfalls: allow single-frame yield for LazyColumn measure of new tail item
        }
        val end = maxOf(expectedEnd, state.layoutInfo.totalItemsCount - 1)
        val lastVisible = state.layoutInfo.visibleItemsInfo.lastOrNull()
        if (pin.resuming) {
            pin.animating = true
            try {
                // The list's real last item, which is the footer or trailing card while present. A
                // tall answer whose top is already above the viewport has nowhere to travel to but
                // its end: only the snap below applies, animating to its start would run backwards.
                if (!(lastVisible?.index == end && lastVisible.offset < 0)) state.animateScrollToItemNear(end)
                state.scrollBy(1_000_000f)
            } finally {
                pin.animating = false
            }
        } else {
            if (lastVisible?.index != end) state.scrollToItem(end)
            state.scrollBy(1_000_000f)
        }
        pin.resuming = false
    }
    // While following, the end of the content stays at the end of the viewport. The list is laid out
    // from the top, so nothing else moves it when the viewport shrinks (the keyboard opening — it
    // resizes every frame —, the composer growing, a card or the working line arriving below) or when
    // the last row grows without a new tail (an answer settling, a block opening): the newest lines
    // would slip behind what arrived. Content hanging below the viewport while following is put
    // right back, a frame behind the change. A resume's travel, a selection and the reader's own
    // scroll or fling are left alone.
    LaunchedEffect(state, follow, visibility) {
        snapshotFlow {
            val holding = heldState || (visibility != null && !visibility.active)
            Triple(
                state.layoutInfo.viewportSize.height,
                state.canScrollForward,
                follow.following && !hasNewerNow && !holding && !foldingNow && !pin.animating && !state.isScrollInProgress && !readerDragging && entries.isNotEmpty(),
            )
        }.collect { (_, overhang, ready) ->
            // A block opening under the reader's finger grows downward from its header, which stays put:
            // pinning to the end would scroll that header away, so the fold window is left alone.
            if (overhang && ready) {
                state.dispatchRawDelta(1_000_000f)
            }
        }
    }
    // `adb shell setprop log.tag.RiffetLifecycle DEBUG`, restart, then `adb logcat -s RiffetLifecycle`:
    // a settled row that changes height while on screen is logged as `shift`. Each one is a jump the
    // pin above only corrects a frame late, so a first frame that differs from the settled one.
    if (layoutShiftTracing) LaunchedEffect(state) {
        val heights = HashMap<Any, Int>()
        snapshotFlow { state.layoutInfo.visibleItemsInfo.map { it.key to it.size } }.collect { visible ->
            val live = entries.filter { it.live() }.mapTo(HashSet()) { it.key }
            for ((key, size) in visible) {
                val before = heights[key]
                if (before != null && before != size && key !in live) {
                    lifecycleTrace("shift $key $before→$size following=${follow.following}")
                }
            }
            heights.clear()
            for ((key, size) in visible) heights[key] = size
        }
    }

    val gutter = TimelineRhythm.gutter
    val fadeMillis = motionDuration(reduced, motion.SHORT)
    val colors = LocalRiffetColors.current
    val fadeIn = LocalNativeFeatures.current.isOn(NativeFeature.FADE_IN)
    val settled = rememberListSettled(state)
    RiffetMaterialSourceContent {
    CompositionLocalProvider(LocalListSettled provides settled, LocalTimelineList provides state) {
    LazyColumn(
        state = state,
        modifier = modifier
            .layout { measurable, constraints ->
                if (layout.entries !== anchorTracker.lastEntries) {
                    Snapshot.withoutReadObservation {
                        val prev = anchorTracker.lastEntries
                        val next = layout.entries
                        anchorTracker.lastEntries = next
                        if (!follow.following && !foldingNow && !anchorTracker.focusLanding && find == null && prev.isNotEmpty() && next.isNotEmpty()) {
                            val visible = state.layoutInfo.visibleItemsInfo
                            if (visible.isNotEmpty()) {
                                val firstIdx = state.firstVisibleItemIndex
                                val anchorItem = visible.firstOrNull { it.index == firstIdx } ?: visible.first()
                                if (next.none { it.key == anchorItem.key }) {
                                    val nextIndexByKey = HashMap<String, Int>(next.size * 2)
                                    val nextIndexByItem = HashMap<String, Int>(next.size * 2)
                                    next.forEachIndexed { idx, entry ->
                                        nextIndexByKey[entry.key] = idx
                                        for (itemKey in entry.anchorItemKeys()) nextIndexByItem.putIfAbsent(itemKey, idx)
                                    }
                                    var restored = false
                                    for (item in visible) {
                                        if (item.index < anchorItem.index) continue
                                        val keyStr = item.key as? String ?: continue
                                        val matched = nextIndexByKey[keyStr] ?: run {
                                            val prevEntry = prev.getOrNull(item.index)?.takeIf { it.key == keyStr }
                                                ?: prev.firstOrNull { it.key == keyStr }
                                            prevEntry?.anchorItemKeys()?.firstNotNullOfOrNull { nextIndexByItem[it] }
                                        }
                                        if (matched != null) {
                                            if (item.offset <= 0) {
                                                state.requestScrollToItem(matched, (-item.offset).coerceAtLeast(0))
                                                anchorTracker.pendingDelta = 0f
                                            } else {
                                                state.requestScrollToItem(matched, 0)
                                                anchorTracker.pendingDelta = -item.offset.toFloat()
                                            }
                                            restored = true
                                            break
                                        }
                                    }
                                    if (!restored && firstIdx > 0) {
                                        state.requestScrollToItem(firstIdx.coerceAtMost(next.lastIndex), state.firstVisibleItemScrollOffset)
                                    }
                                }
                            }
                        }
                    }
                }
                val placeable = measurable.measure(constraints)
                layout(placeable.width, placeable.height) { placeable.place(0, 0) }
            }
            .riffetMaterialSource(key = follow, enabled = riffet.ui.page.pageShowsGlass).nestedScroll(nestedDrag)
            .pointerInput(nestedDrag) { with(nestedDrag) { clearOnRelease() } }
            .onPlaced { listPlace[0] = it },
        // Every tail state clears the composer's edge by the same small amount, while top padding
        // leaves clean breathing room below the top bar's feather transition.
        contentPadding = remember(contentPadding, gutter, metrics) {
            contentPadding.plus(start = gutter, end = gutter, top = metrics.controlInset + 8.dp, bottom = metrics.controlInset / 2)
        },
    ) {
        items(
            items = layout.entries,
            key = { it.key },
            contentType = { it.contentType },
        ) { entry ->
            // Fade-in applies only to live rows arriving at the tail while following, or to a turn
            // the reader explicitly unfolds. History pages (`loadOlder` / `loadNewer`) and jumps paint
            // immediately at full opacity so scrolling through long history never flashes blank white.
            val allowFadeIn = folding || (fadeIn && follow.following && !hasNewerHistory && !pin.resuming)
            val itemModifier = if (allowFadeIn) {
                Modifier.animateItem(
                    fadeInSpec = tween(fadeMillis, easing = motion.Standard),
                    placementSpec = if (folding && !reduced) motion.spatial<IntOffset>() else null,
                    fadeOutSpec = if (folding) tween<Float>(motionDuration(reduced, motion.SHORT), easing = motion.Standard) else null,
                )
            } else {
                Modifier
            }
            val flashModifier = if (entry.key == flashed) {
                val flash by animatePremultipliedColorAsState(
                    targetValue = LocalRiffetSurfaces.current.selected.let { if (flashLit) it else it.copy(alpha = 0f) },
                    animationSpec = tween(if (flashLit) fadeMillis else focusFadeMillis, easing = motion.Standard),
                    label = "focus",
                )
                Modifier.background(flash, RoundedCornerShape(LocalInterfaceStyle.current.selectionRadius))
            } else {
                Modifier
            }
            val speed by remember(entry) { derivedStateOf { (entry as? TimelineEntry.Row)?.let { speedsState.value[it.row.key] } } }
            // Every row provides the local, null but for the find target: the chain does not change shape.
            val findHere = if (find != null && entry.marksFind(find.key) &&
                (entry as? TimelineEntry.Row)?.page?.matches(find.highlight) != false) find.highlight else null
            Box(itemModifier.fillMaxWidth().padding(top = entry.gap * (metrics.rowPadding / 16.dp)).then(flashModifier)) {
                CompositionLocalProvider(LocalFindHighlight provides findHere, LocalFindAnchor provides findAnchor, LocalTimelineEntryKey provides entry.key) {
                    TimelineEntryView(entry, root, speed, onOpenFile, foldByReader, hiddenStoppedTurns)
                }
            }
        }
        if (footer != null) {
            item(key = "timeline-footer", contentType = "footer") {
                Box(Modifier.fillMaxWidth()) { footer() }
            }
        }
        if (trailingContent != null) {
            item(key = PENDING_INTERACTION_KEY, contentType = "interaction") {
                Box(Modifier.fillMaxWidth().padding(top = metrics.controlInset)) { trailingContent() }
            }
        }
    }
    }
    }
}

/**
 * The tail pin's bookkeeping across effect restarts: whether following was on at the last run, and
 * whether the way back to the tail is still owed an animation ([resuming]). [animating] is read by
 * the scroll-intent observer, which must not mistake the pin's own animated scroll for the reader's.
 */
private class TailPin {
    var wasFollowing = true
    var resuming = false
    var animating by mutableStateOf(false)
}

/** Tracks the previous layout's entry list so fallback scroll re-anchoring runs before measure. */
private class ScrollAnchorTracker {
    var lastEntries: List<TimelineEntry> = emptyList()
    var pendingDelta: Float = 0f
    var focusLanding: Boolean = false
}

/**
 * Whether the reader's finger is dragging inside the list, including from a nested scroller. Set by
 * the first drag delta, cleared when the last finger lifts: by then the drag has settled whether the
 * list follows, and a fling that a later touch cancels never reports its end.
 */
private class NestedDrag : NestedScrollConnection {
    var active by mutableStateOf(false)

    override fun onPreScroll(available: Offset, source: NestedScrollSource): Offset {
        if (source == NestedScrollSource.UserInput) active = true
        return Offset.Zero
    }

    suspend fun PointerInputScope.clearOnRelease() {
        awaitEachGesture {
            awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
            while (awaitPointerEvent(PointerEventPass.Initial).changes.any { it.pressed }) Unit
            active = false
        }
    }
}

/**
 * Scrolls to [index] with an animation that never crosses more than a few screens: from far away
 * the list first jumps to just short of it, so the animation shows the arrival, not hundreds of rows
 * streaming past.
 */
internal suspend fun LazyListState.animateScrollToItemNear(index: Int) {
    val target = index.coerceIn(0, (layoutInfo.totalItemsCount - 1).coerceAtLeast(0))
    val first = firstVisibleItemIndex
    val last = layoutInfo.visibleItemsInfo.lastOrNull()?.index ?: first
    val distance = when {
        target > last -> target - last
        target < first -> first - target
        else -> 0
    }
    if (distance > JUMP_NEAR_ITEMS) {
        scrollToItem(if (target > first) (target - JUMP_LEAD_ITEMS).coerceAtLeast(0) else target + JUMP_LEAD_ITEMS)
    }
    animateScrollToItem(target)
}

/** Further than this many rows from the screen, a programmatic scroll jumps to within [JUMP_LEAD_ITEMS] first. */
private const val JUMP_NEAR_ITEMS = 8
private const val JUMP_LEAD_ITEMS = 3

/**
 * Whether a [Timeline] keeps the newest row in view, and whether rows arrived while it did not.
 * Only the reader's own scroll, a focus jump and [resume] change [following].
 */
@Stable
class TimelineFollow {
    var following by mutableStateOf(true)
        internal set
    var unread by mutableStateOf(false)
        internal set

    /** Leave the tail when the reader chooses an older turn. */
    fun pause() {
        following = false
    }

    /** Back to the newest row, and keep following it. */
    fun resume() {
        following = true
        unread = false
    }
}

private val layoutShiftTracing by lazy { lifecycleTraceEnabled() }

/** Still growing: a streaming answer or a running turn's block changes height by design. */
private fun TimelineEntry.live(): Boolean = when (this) {
    is TimelineEntry.Row -> when (val row = row) {
        is TimelineRow.Single -> row.footer == TurnFooter.HELD
        is TimelineRow.Process -> row.turnActive
        is TimelineRow.Trigger -> false
    }
    is TimelineEntry.ProcessHeader -> row.turnActive
    is TimelineEntry.ProcessChild -> turnActive
    is TimelineEntry.ToolRun -> !plan.stale
    is TimelineEntry.ProcessFooter -> row.turnActive
}

/** A scroll offset beyond any row: the list's measure clamps it to the end of the content. */
private const val PAST_THE_END = 1_000_000

/** How far above/below the viewport (in viewports or entry count) paging prefetches the next page. */
private const val TOP_PREFETCH_SCREENS = 2
private const val BOTTOM_PREFETCH_SCREENS = 2
private const val TOP_PREFETCH_ITEMS = 6
private const val BOTTOM_PREFETCH_ITEMS = 6

/**
 * Pixels between the top of the viewport and the oldest loaded row, estimated with the capped
 * average height of the rows on screen (capping prevents a single multi-screen Markdown answer
 * from exaggerating the distance above by 5-10x and suppressing top prefetch).
 */
private fun LazyListState.rowsAboveViewport(): Float {
    val visible = layoutInfo.visibleItemsInfo
    if (visible.isEmpty()) return 0f
    val viewport = layoutInfo.viewportSize.height.coerceAtLeast(1)
    val average = (visible.sumOf { it.size }.toFloat() / visible.size).coerceAtMost(viewport * 0.75f)
    return firstVisibleItemIndex * average + firstVisibleItemScrollOffset
}

/** Estimated pixels between the bottom of the viewport and the newest loaded row. */
private fun LazyListState.rowsBelowViewport(): Float {
    val info = layoutInfo
    val visible = info.visibleItemsInfo
    if (visible.isEmpty()) return 0f
    val viewport = info.viewportSize.height.coerceAtLeast(1)
    val last = visible.last()
    val remaining = (info.totalItemsCount - 1 - last.index).coerceAtLeast(0)
    val overhang = (last.offset + last.size - info.viewportEndOffset).coerceAtLeast(0)
    val average = (visible.sumOf { it.size }.toFloat() / visible.size).coerceAtMost(viewport * 0.75f)
    return remaining * average + overhang
}

/** A message the transcript brings into view once; [token] tells a repeated request apart. */
data class TimelineFocusTarget(val sequence: Long, val token: Long)

/**
 * A find occurrence to land on: the [nth] (0-based) occurrence of the lower-cased [needle] in the item
 * [key]. [request] grows with every selection, so the same occurrence selected again is landed on again.
 */
data class FindLanding(val key: String, val needle: String, val nth: Int, val request: Long) {
    internal val highlight = FindHighlight(needle, nth)
}

/** How long a find waits for the row of its occurrence, which may still be loading. */
private const val FIND_WAIT_MILLIS = 5_000L
/** How long a landed row has to draw its mark before find settles for the row's top. */
private const val FIND_PLACE_WAIT_MILLIS = 1_000L
private const val NOT_YET = -1
private const val ABANDONED = -2

/** Re-resolve after each fold. A merged detail may be inside a closed run and a closed turn. */
private inline fun List<TimelineEntry>.revealGroup(folds: ProcessFolds, matches: (TimelineItem) -> Boolean): Boolean {
    for (entry in this) {
        val reveal = when (entry) {
            is TimelineEntry.ToolRun -> !entry.open && entry.plan.items.any(matches)
            is TimelineEntry.ProcessChild -> !entry.mergedOpen && entry.merged?.items?.any(matches) == true
            else -> false
        }
        if (reveal) {
            folds.setOpen(entry.key, true)
            return true
        }
    }
    return false
}

/** Whether this entry draws the item [key], folded in or not. */
private fun TimelineEntry.holds(key: String): Boolean = when (this) {
    is TimelineEntry.Row -> when (val row = row) {
        is TimelineRow.Single -> row.item.key == key
        is TimelineRow.Trigger -> row.notices.any { it.key == key }
        is TimelineRow.Process -> false
    }
    is TimelineEntry.ProcessChild -> merged == null && item.key == key
    is TimelineEntry.ToolRun -> false
    is TimelineEntry.ProcessHeader, is TimelineEntry.ProcessFooter -> false
}

/** Whether the occurrence in item [key] is drawn as a mark in the text; otherwise the row is flashed. */
private fun TimelineEntry.marksFind(key: String): Boolean {
    val item = when (this) {
        is TimelineEntry.Row -> (row as? TimelineRow.Single)?.item
        is TimelineEntry.ProcessChild -> item
        else -> null
    } ?: return false
    if (item.key != key) return false
    return item is TimelineItem.User || item is TimelineItem.Assistant ||
        (item is TimelineItem.Thought && item.channel == ReasoningChannel.NARRATION)
}

/** How long a focus waits for its message (or an `around` history page) before settling for the nearest one. */
private const val FOCUS_WAIT_MILLIS = 5_000L

/** The event an entry starts at; a footer has none of its own. */
private fun entrySequence(entry: TimelineEntry): Long? = when (entry) {
    is TimelineEntry.Row -> when (val row = entry.row) {
        is TimelineRow.Single -> row.item.event.sequence
        is TimelineRow.Trigger -> row.notices.firstOrNull()?.event?.sequence
        is TimelineRow.Process -> row.items.firstOrNull()?.event?.sequence
    }
    is TimelineEntry.ProcessHeader -> entry.row.items.firstOrNull()?.event?.sequence
    is TimelineEntry.ProcessChild -> entry.item.event.sequence
    is TimelineEntry.ToolRun -> entry.plan.items.first().event.sequence
    is TimelineEntry.ProcessFooter -> null
}

/** A release blockage owns only its named execution turn, using the grouping's existing identity. */
private fun unconfirmedStopTurns(layout: TimelineLayout, sessionId: String?, blockage: SessionBlockage?): Set<String> {
    if (blockage?.reason != "stop_release_unconfirmed" || sessionId == null) return emptySet()
    val target = blockage.target ?: return emptySet()
    val runId = target.runId?.takeIf { it.isNotBlank() }
    val nativeTurnId = target.nativeTurnId?.takeIf { it.isNotBlank() }
    if (runId == null && nativeTurnId == null) return emptySet()
    fun matches(turnKey: String, items: List<TimelineItem>): Boolean {
        if (items.none { it.event.sessionId == sessionId }) return false
        if (runId != null && runIdFromTurnKey(turnKey) == runId ||
            nativeTurnId != null && turnKey == nativeTurnId) return true
        return items.any { item ->
            if (item.event.sessionId != sessionId) return@any false
            val run = (item as? TimelineItem.User)?.run
            runId != null && (item.event.runId == runId || run?.id == runId) ||
                nativeTurnId != null && (item.event.nativeTurnId == nativeTurnId || run?.native?.nativeTurnId == nativeTurnId)
        }
    }
    return buildSet {
        layout.entries.forEach { entry ->
            when (entry) {
                is TimelineEntry.ProcessHeader -> if (matches(entry.row.turnKey, entry.row.items)) add(entry.row.turnKey)
                is TimelineEntry.Row -> when (val row = entry.row) {
                    is TimelineRow.Single -> if (matches(row.turnKey, listOf(row.item))) add(row.turnKey)
                    is TimelineRow.Process -> if (matches(row.turnKey, row.items)) add(row.turnKey)
                    is TimelineRow.Trigger -> Unit
                }
                else -> Unit
            }
        }
    }
}

@Composable
private fun TimelineEntryView(
    entry: TimelineEntry,
    root: String?,
    speed: SpeedTag?,
    onOpenFile: (String, Int?) -> Unit,
    onFold: (String, Boolean) -> Unit,
    hiddenStoppedTurns: Set<String>,
) {
    when (entry) {
        is TimelineEntry.ProcessHeader -> TurnProcessHeader(
            row = entry.row,
            open = entry.open,
            onToggle = { onFold(entry.row.key, entry.open) },
            stopped = entry.row.stopped && entry.row.turnKey !in hiddenStoppedTurns,
        )

        is TimelineEntry.ProcessChild -> {
            val nested = entry.nesting
            if (nested == null) {
                ProcessItem(entry.item, running = entry.turnActive, root = root, onOpenFile = onOpenFile)
            } else {
                CompositionLocalProvider(LocalRunPrologueSkip provides nested.prologue) {
                    NestedDetail(spacing = 0.dp, first = nested.first, last = false) {
                        when {
                            entry.merged != null -> MergedToolRow(entry.merged, entry.mergedOpen) {
                                onFold(entry.key, entry.mergedOpen)
                            }
                            entry.detailIndex != null -> MergedToolDetail(
                                entry.item as TimelineItem.Tool, entry.detailIndex, root, onOpenFile,
                            )
                            else -> ProcessItem(entry.item, running = entry.turnActive, root = root, onOpenFile = onOpenFile)
                        }
                    }
                }
            }
        }
        is TimelineEntry.ToolRun -> ToolRun(entry.plan.summary, entry.open) { onFold(entry.key, entry.open) }

        is TimelineEntry.ProcessFooter -> TurnFooterRow(entry.row.answerText, entry.row.endedAt)

        is TimelineEntry.Row -> when (val row = entry.row) {
            is TimelineRow.Trigger -> TriggerRow(row.notices, root)
            is TimelineRow.Single -> SingleRow(row, speed, entry.page, root = root, onOpenFile = onOpenFile, stopped = row.stopped && row.turnKey !in hiddenStoppedTurns)
            // A process row is always laid out as a header entry; spelled out so the `when` stays
            // exhaustive without an `else` that would swallow a new row kind.
            is TimelineRow.Process -> Unit
        }
    }
}

@Composable
private fun SingleRow(
    row: TimelineRow.Single,
    speed: SpeedTag?,
    page: ProsePage?,
    root: String?,
    onOpenFile: (String, Int?) -> Unit,
    stopped: Boolean,
) {
    when (val item = row.item) {
        is TimelineItem.User -> UserRow(item, stopShown = stopped, hasTurnOutput = row.settled)
        is TimelineItem.Assistant -> AssistantRow(
            item = item,
            page = page,
            settled = row.settled,
            streaming = row.footer == TurnFooter.HELD,
            speed = speed,
            stopped = stopped && row.settled,
        )

        is TimelineItem.Tool -> Column {
            ToolRow(item, root = root, stale = row.footer != TurnFooter.HELD, onOpenFile = onOpenFile)
            AnimatedTurnFooter(visible = row.footer == TurnFooter.SHOWN, text = row.answerText, endedAt = timelineItemTime(item))
        }

        is TimelineItem.TaskNotification -> TaskNotificationRow(item)
        is TimelineItem.Activity -> ActivityRow(item)
        is TimelineItem.Status -> Column {
            StatusRow(item)
            AnimatedTurnFooter(visible = row.footer == TurnFooter.SHOWN, text = row.answerText, endedAt = timelineItemTime(item))
        }
        // Remaining process kinds are always folded into a Process row, so this is unreachable; it
        // is spelled out rather than using `else` so that adding a ninth variant is a compile
        // error here instead of a silently dropped row.
        is TimelineItem.Thought, is TimelineItem.Plan,
        is TimelineItem.Image,
        -> Unit
    }
}

/** One item inside a turn's process block. Mirrors the `switch` in TranscriptView.tsx. */
@Composable
private fun ProcessItem(
    item: TimelineItem,
    running: Boolean,
    root: String?,
    onOpenFile: (String, Int?) -> Unit,
) {
    when (item) {
        is TimelineItem.Thought -> ThoughtRow(item, streaming = running)
        is TimelineItem.Assistant -> AssistantRow(item = item, settled = false, speed = null)
        is TimelineItem.Tool -> ToolRow(item, root = root, stale = !running, onOpenFile = onOpenFile)
        is TimelineItem.Plan -> PlanRow(item)
        is TimelineItem.Image -> ImageRow(item.src)
        is TimelineItem.Status -> StatusRow(item)
        is TimelineItem.Activity -> ActivityRow(item)
        // A prompt or a lone notification never reaches the process block.
        is TimelineItem.User, is TimelineItem.TaskNotification -> Unit
    }
}
