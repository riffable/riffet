package riffet.ui.timeline

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.AnimationVector1D
import androidx.compose.animation.core.VectorConverter
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.interaction.collectIsDraggedAsState
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.PointerInputScope
import kotlin.math.abs
import kotlinx.coroutines.flow.first
import riffet.ui.theme.PageVisibility

/*
 * ============================================================================================
 * Single-owner transcript viewport controller
 * ============================================================================================
 *
 * All scroll-position ownership for `Timeline` lives here so follow-tail pinning, user drag
 * intent, reading-anchor preservation, resume animation and history paging share one state
 * machine instead of competing across uncoordinated effects.
 *
 * Decision rules (`decideFollowAfterUserDrag`, `resolveScrollAnchor`, `shouldAnimateResumeToTail`,
 * `computeNearJumpStart`) are pure functions covered directly by unit tests.
 */

/**
 * Whether a [Timeline] keeps the newest row in view, and whether rows arrived while it did not.
 * Only the reader's own vertical scroll, a focus/find jump and [resume] change [following].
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

/** Lightweight snapshot of one visible lazy item, decoupled from Compose layout interfaces for testing. */
internal data class VisibleItemSnapshot(
    val index: Int,
    val key: Any,
    val offset: Int,
    val size: Int,
)

/** Deterministic scroll restoration computed before measure when [TimelineLayout.entries] mutates. */
internal data class AnchorRestoration(
    val targetIndex: Int,
    val scrollOffset: Int,
    val postFrameDelta: Float = 0f,
)

/**
 * Decides the next [TimelineFollow.following] state during a user's own vertical drag.
 *
 * Invariants:
 *  - A short transcript that fits entirely inside the viewport (`!canScrollBackward && !canScrollForward && !hasNewerHistory`)
 *    never drops follow mode on an incidental touch/nudge; once streaming grows past one screen it keeps following.
 *  - While the resident window is evicted away from the live head (`hasNewerHistory`), reaching the local
 *    bottom must NOT resume following — `onReachBottom` loads newer pages seamlessly instead.
 *  - Scrolling away from the bottom (`canScrollForward`) pauses following; dragging back flush to the
 *    live tail (`!canScrollForward && !hasNewerHistory`) resumes it.
 */
internal fun decideFollowAfterUserDrag(
    currentlyFollowing: Boolean,
    canScrollBackward: Boolean,
    canScrollForward: Boolean,
    hasNewerHistory: Boolean,
): Boolean = when {
    hasNewerHistory -> false
    !canScrollBackward && !canScrollForward -> currentlyFollowing
    canScrollForward -> false
    else -> true
}

/**
 * Whether returning to live needs an animated scroll toward [tailIndex], or if [tailIndex] is
 * already visible and only needs a final `scrollBy(PAST_THE_END)` clamp.
 */
internal fun shouldAnimateResumeToTail(
    lastVisibleIndex: Int?,
    tailIndex: Int,
): Boolean = lastVisibleIndex == null || lastVisibleIndex < tailIndex

/**
 * Computes an optional instant pre-jump index before `animateScrollToItem(target)` so long jumps
 * never traverse hundreds of rows — and **never** jumps in the opposite direction of travel.
 */
internal fun computeNearJumpStart(
    firstVisible: Int,
    lastVisible: Int,
    target: Int,
    nearItems: Int = JUMP_NEAR_ITEMS,
    leadItems: Int = JUMP_LEAD_ITEMS,
): Int? {
    val distance = when {
        target > lastVisible -> target - lastVisible
        target < firstVisible -> firstVisible - target
        else -> 0
    }
    if (distance <= nearItems) return null
    return if (target > firstVisible) {
        maxOf(firstVisible, (target - leadItems).coerceAtLeast(0))
    } else {
        minOf(firstVisible, target + leadItems)
    }
}

/**
 * Resolves a deterministic reading anchor when [prev] transitions to [next] while the reader is
 * browsing history (`!follow.following`).
 *
 * Returns `null` when the first visible item's key is unchanged at the same index (or when Compose
 * can preserve it natively during an active drag).
 */
internal fun resolveScrollAnchor(
    prev: List<TimelineEntry>,
    next: List<TimelineEntry>,
    visible: List<VisibleItemSnapshot>,
    firstVisibleIndex: Int,
    firstVisibleOffset: Int,
    readerDragging: Boolean = false,
): AnchorRestoration? {
    if (prev.isEmpty() || next.isEmpty() || visible.isEmpty()) return null
    val anchorItem = visible.firstOrNull { it.index == firstVisibleIndex } ?: visible.first()
    val anchorKey = anchorItem.key as? String

    // Fast path: anchor key still exists in `next`.
    if (anchorKey != null) {
        val exactIndex = next.indexOfFirst { it.key == anchorKey }
        if (exactIndex >= 0) {
            // While dragging, let LazyListScrollPosition preserve the anchor natively without interrupting the gesture.
            if (readerDragging || exactIndex == firstVisibleIndex) return null
            return AnchorRestoration(exactIndex, firstVisibleOffset.coerceAtLeast(0))
        }
    }

    // Fallback path: the anchor entry disappeared (e.g. a group folded or a row re-projected).
    val nextIndexByKey = HashMap<String, Int>(next.size * 2)
    val nextIndicesByItem = HashMap<String, MutableList<Int>>(next.size * 2)
    next.forEachIndexed { idx, entry ->
        nextIndexByKey[entry.key] = idx
        for (itemKey in entry.anchorItemKeys()) {
            nextIndicesByItem.getOrPut(itemKey) { ArrayList(2) }.add(idx)
        }
    }

    for (item in visible) {
        if (item.index < anchorItem.index) continue
        val keyStr = item.key as? String ?: continue
        val matched = nextIndexByKey[keyStr] ?: run {
            val prevEntry = prev.getOrNull(item.index)?.takeIf { it.key == keyStr }
                ?: prev.firstOrNull { it.key == keyStr }
            val pageIndex = (prevEntry as? TimelineEntry.Row)?.page?.index
            prevEntry?.anchorItemKeys()?.firstNotNullOfOrNull { itemKey ->
                val candidates = nextIndicesByItem[itemKey] ?: return@firstNotNullOfOrNull null
                if (pageIndex != null) candidates[pageIndex.coerceAtMost(candidates.lastIndex)]
                else candidates.first()
            }
        }
        if (matched != null) {
            return if (item.offset <= 0) {
                AnchorRestoration(matched, (-item.offset).coerceAtLeast(0))
            } else {
                AnchorRestoration(matched, 0, postFrameDelta = -item.offset.toFloat())
            }
        }
    }

    // Nothing in the previous viewport survived (e.g. window replacement): clamp index safely and drop
    // the stale pixel offset belonging to a completely different item.
    return if (firstVisibleIndex > 0) {
        AnchorRestoration(firstVisibleIndex.coerceAtMost(next.lastIndex), 0)
    } else {
        null
    }
}

/**
 * Single owner of scroll state, follow-tail pinning, drag intent, and pre-measure anchoring for one
 * [Timeline] `LazyListState`.
 */
@Stable
internal class TimelineViewportController(val state: LazyListState) {
    val nestedDrag = NestedDrag()

    /** True while returning from browsing history back to the live tail (needs animated arrival). */
    var resuming by mutableStateOf(false)

    /** True while the user is actively dragging the list (direct or nested vertical scroll). */
    var readerDragging by mutableStateOf(false)
        internal set

    /** True while the controller's own resume animation is scrolling the list. */
    var animating by mutableStateOf(false)

    /** Animated height of the single tail slot (`PENDING_INTERACTION_KEY`), read by both slot and list measure. */
    var tailHeight by mutableStateOf<Animatable<Int, AnimationVector1D>?>(null)

    /** True while an explicit focus navigation is landing; suppresses fallback re-anchoring. */
    var focusLanding: Boolean = false

    internal var lastEntries: List<TimelineEntry> = emptyList()
        private set

    private var lastTailHeight: Int = 0
    private var lastBottomInset: Int = 0
    private var lastTailPresence: Int = 0

    internal var pendingAnchorDelta: Float = 0f
    internal var anchorCorrectionNonce by mutableIntStateOf(0)
        private set

    private fun needsTailPin(
        newRows: Boolean,
        hasFooter: Boolean,
        hasTrailing: Boolean,
        bottomInsetPx: Int,
    ): Boolean {
        val currentHeight = tailHeight?.value ?: 0
        val presence = (if (hasFooter) 1 else 0) or (if (hasTrailing) 2 else 0)
        val changed = state.canScrollForward ||
            newRows ||
            lastTailPresence != presence ||
            lastTailHeight != currentHeight ||
            lastBottomInset != bottomInsetPx
        lastTailHeight = currentHeight
        lastBottomInset = bottomInsetPx
        lastTailPresence = presence
        return changed
    }

    /**
     * Runs inside `LazyColumn`'s `Modifier.layout` immediately before `measurable.measure(constraints)`.
     * Owns both pre-measure tail pinning (when following) and reading-anchor restoration (when browsing).
     */
    fun onPreMeasure(
        entries: List<TimelineEntry>,
        tailIndex: Int,
        following: Boolean,
        held: Boolean,
        hasNewerHistory: Boolean,
        focusActive: Boolean,
        findActive: Boolean,
        folding: Boolean,
        readerDragging: Boolean,
        visible: Boolean,
        hasFooter: Boolean,
        hasTrailing: Boolean,
        bottomInsetPx: Int,
    ) {
        val entriesChanged = entries !== lastEntries
        val canPinTail = following &&
            !resuming &&
            !held &&
            !hasNewerHistory &&
            !focusActive &&
            !findActive &&
            !folding &&
            !readerDragging &&
            !state.isScrollInProgress &&
            visible &&
            tailIndex > 0

        if (canPinTail && needsTailPin(entriesChanged, hasFooter, hasTrailing, bottomInsetPx)) {
            state.requestScrollToItem(tailIndex, PAST_THE_END)
        }

        if (entriesChanged) {
            Snapshot.withoutReadObservation {
                val prev = lastEntries
                lastEntries = entries
                if (!following && !folding && !focusLanding && !findActive && prev.isNotEmpty() && entries.isNotEmpty()) {
                    val info = state.layoutInfo
                    val visibleSnapshots = info.visibleItemsInfo.map {
                        VisibleItemSnapshot(it.index, it.key, it.offset, it.size)
                    }
                    val restoration = resolveScrollAnchor(
                        prev = prev,
                        next = entries,
                        visible = visibleSnapshots,
                        firstVisibleIndex = state.firstVisibleItemIndex,
                        firstVisibleOffset = state.firstVisibleItemScrollOffset,
                        readerDragging = readerDragging,
                    )
                    if (restoration != null) {
                        state.requestScrollToItem(restoration.targetIndex, restoration.scrollOffset)
                        if (restoration.postFrameDelta != 0f) {
                            pendingAnchorDelta = restoration.postFrameDelta
                            anchorCorrectionNonce += 1
                        } else {
                            pendingAnchorDelta = 0f
                        }
                    }
                }
            }
        }
    }

    fun clearPendingAnchorDelta() {
        pendingAnchorDelta = 0f
    }
}

/**
 * Whether the reader's finger is dragging vertically inside the list, including from a nested
 * vertical scroller. Horizontal drags (e.g. scrolling a wide code block or table) are ignored so
 * inspecting wide code never cancels tail following.
 */
internal class NestedDrag : NestedScrollConnection {
    var active by mutableStateOf(false)

    override fun onPreScroll(available: Offset, source: NestedScrollSource): Offset {
        if (source == NestedScrollSource.UserInput &&
            available.y != 0f &&
            abs(available.y) >= abs(available.x)
        ) {
            active = true
        }
        return Offset.Zero
    }

    suspend fun PointerInputScope.clearOnRelease() {
        awaitEachGesture {
            awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
            while (awaitPointerEvent(PointerEventPass.Initial).changes.any { it.pressed }) {
                // Wait until all pointers lift.
            }
            active = false
        }
    }
}

/**
 * Installs all reactive viewport effects owned by [controller]:
 *  1. Vertical drag intent -> [TimelineFollow.following]
 *  2. Post-measure overhang catch-up when a child grows in place while following
 *  3. Smooth resume-to-live animation (never cancelled by streaming row arrivals)
 *  4. Nonce-keyed 1-frame anchor delta correction (never cancelled by streaming row arrivals)
 *  5. Bidirectional history prefetch + reader-end reporting
 */
@Composable
internal fun TimelineViewportEffects(
    controller: TimelineViewportController,
    follow: TimelineFollow,
    entries: List<TimelineEntry>,
    tailIndex: Int,
    heldNow: Boolean,
    foldingNow: Boolean,
    focusActive: Boolean,
    findActive: Boolean,
    hasNewerHistory: Boolean,
    loadingNewerHistory: Boolean,
    visibility: PageVisibility?,
    reachTop: (() -> Unit)?,
    reachTopKey: Any?,
    reachBottom: (() -> Unit)?,
    reachBottomKey: Any?,
    onReaderAtEndChanged: ((Boolean) -> Unit)?,
) {
    val state = controller.state
    val latestEntries by rememberUpdatedState(entries)
    val latestTailIndex by rememberUpdatedState(tailIndex)
    val latestHeld by rememberUpdatedState(heldNow)
    val latestFolding by rememberUpdatedState(foldingNow)
    val latestFocusActive by rememberUpdatedState(focusActive)
    val latestFindActive by rememberUpdatedState(findActive)
    val latestHasNewer by rememberUpdatedState(hasNewerHistory)
    val latestLoadingNewer by rememberUpdatedState(loadingNewerHistory)
    val latestReachTop by rememberUpdatedState(reachTop)
    val latestReachTopKey by rememberUpdatedState(reachTopKey)
    val latestReachBottom by rememberUpdatedState(reachBottom)
    val latestReachBottomKey by rememberUpdatedState(reachBottomKey)
    val latestReaderAtEnd by rememberUpdatedState(onReaderAtEndChanged)

    val dragged = state.interactionSource.collectIsDraggedAsState()
    val readerDragging by remember(controller) {
        derivedStateOf { dragged.value || controller.nestedDrag.active }
    }
    LaunchedEffect(controller) {
        snapshotFlow { readerDragging }.collect { controller.readerDragging = it }
    }

    // 1. Anchor delta correction: keyed on monotonic nonce (NOT `layout.entries`) so streaming
    //    chunks arriving on the next frame never cancel a pending restoration.
    LaunchedEffect(controller, controller.anchorCorrectionNonce) {
        val delta = controller.pendingAnchorDelta
        if (delta == 0f) return@LaunchedEffect
        withFrameNanos { } // compose-pitfalls: allow one-frame scroll anchor restore yield
        controller.clearPendingAnchorDelta()
        if (!follow.following && !readerDragging) {
            state.dispatchRawDelta(delta)
        }
    }

    // 2. User drag intent: only the reader's own vertical drag changes `follow.following`.
    LaunchedEffect(state, follow, controller) {
        snapshotFlow {
            DragIntentSnapshot(
                dragging = readerDragging,
                canScrollBackward = state.canScrollBackward,
                canScrollForward = state.canScrollForward,
                hasNewerHistory = latestHasNewer,
                ownAnimation = controller.animating,
            )
        }.collect { snap ->
            if (snap.dragging && !snap.ownAnimation) {
                val next = decideFollowAfterUserDrag(
                    currentlyFollowing = follow.following,
                    canScrollBackward = snap.canScrollBackward,
                    canScrollForward = snap.canScrollForward,
                    hasNewerHistory = snap.hasNewerHistory,
                )
                if (next != follow.following) {
                    if (next) follow.resume() else follow.following = false
                }
            }
        }
    }

    // 3. Post-measure overhang catch-up: when a streaming row grows in place without changing
    //    `layout.entries` (e.g. async markdown parse, image sizing, preview link resolution,
    //    AnimatedVisibility expansion), advance smoothly via `dispatchRawDelta` without wiping
    //    Compose's `lastKnownFirstItemKey` or resetting `itemAnimator`.
    LaunchedEffect(state, follow, controller, visibility) {
        snapshotFlow {
            val active = visibility == null || visibility.active
            val ready = follow.following &&
                !controller.resuming &&
                !controller.animating &&
                !latestHeld &&
                !latestHasNewer &&
                !latestFocusActive &&
                !latestFindActive &&
                !latestFolding &&
                !readerDragging &&
                !state.isScrollInProgress &&
                active &&
                latestEntries.isNotEmpty()
            ready && state.canScrollForward
        }.collect { hasOverhang ->
            if (hasOverhang) {
                state.dispatchRawDelta(PAST_THE_END.toFloat())
            }
        }
    }

    // 4. Resume-to-live animation: deliberately NOT keyed on `tailIndex` so new streaming rows
    //    arriving mid-travel never cancel the animation or strand the viewport above the tail.
    LaunchedEffect(state, follow, follow.following, hasNewerHistory, heldNow, visibility) {
        if (!follow.following) {
            controller.resuming = true
            return@LaunchedEffect
        }
        if (!controller.resuming || heldNow || hasNewerHistory) return@LaunchedEffect
        if (visibility != null) snapshotFlow { visibility.active }.first { it }
        snapshotFlow { latestTailIndex > 0 && state.layoutInfo.totalItemsCount >= latestTailIndex + 1 }.first { it }
        controller.animating = true
        try {
            val target = latestTailIndex
            val lastVisible = state.layoutInfo.visibleItemsInfo.lastOrNull()?.index
            if (shouldAnimateResumeToTail(lastVisible, target)) {
                state.animateScrollToItemNear(target)
            }
            // Streaming may have appended more rows during the animation; clamp all the way to live end.
            val finalTarget = latestTailIndex
            if ((state.layoutInfo.visibleItemsInfo.lastOrNull()?.index ?: -1) < finalTarget) {
                state.scrollToItem(finalTarget, PAST_THE_END)
            } else {
                state.scrollBy(PAST_THE_END.toFloat())
            }
        } finally {
            controller.animating = false
            controller.resuming = false
        }
    }

    // 5. Tell the sliding window which end the reader is nearer to, guiding over-budget eviction.
    LaunchedEffect(state, follow) {
        snapshotFlow {
            val measured = latestEntries.isNotEmpty() && state.layoutInfo.visibleItemsInfo.isNotEmpty()
            follow.following || (measured && state.rowsBelowViewport() <= state.rowsAboveViewport())
        }.collect { atEnd -> latestReaderAtEnd?.invoke(atEnd) }
    }

    // 6. Older history prefetch (only while not following the live tail).
    LaunchedEffect(state, follow) {
        snapshotFlow {
            val measured = latestEntries.isNotEmpty() && state.layoutInfo.visibleItemsInfo.isNotEmpty()
            val viewport = state.layoutInfo.viewportSize.height
            val near = measured && !follow.following && (
                state.firstVisibleItemIndex <= TOP_PREFETCH_ITEMS ||
                    state.rowsAboveViewport() <= TOP_PREFETCH_SCREENS * viewport ||
                    (!state.canScrollBackward && !state.canScrollForward)
                )
            Triple(near, latestEntries.size, latestReachTopKey)
        }.collect { (near, _, _) -> if (near) latestReachTop?.invoke() }
    }

    // 7. Newer history prefetch when scrolled away from live head (`hasNewerHistory`).
    LaunchedEffect(state, follow) {
        snapshotFlow {
            val info = state.layoutInfo
            val visible = info.visibleItemsInfo
            val measured = latestEntries.isNotEmpty() && visible.isNotEmpty()
            val lastVisibleIdx = visible.lastOrNull()?.index ?: 0
            val remaining = (info.totalItemsCount - 1 - lastVisibleIdx).coerceAtLeast(0)
            val near = measured && !follow.following && latestHasNewer && !latestLoadingNewer && (
                remaining <= BOTTOM_PREFETCH_ITEMS ||
                    state.rowsBelowViewport() <= BOTTOM_PREFETCH_SCREENS * info.viewportSize.height ||
                    !state.canScrollForward
                )
            Triple(near, latestEntries.size, latestReachBottomKey)
        }.collect { (near, _, _) -> if (near) latestReachBottom?.invoke() }
    }
}

private data class DragIntentSnapshot(
    val dragging: Boolean,
    val canScrollBackward: Boolean,
    val canScrollForward: Boolean,
    val hasNewerHistory: Boolean,
    val ownAnimation: Boolean,
)

/**
 * Scrolls to [index] with an animation that never crosses more than a few screens: from far away
 * the list first jumps to just short of it, and never jumps backwards against the travel direction.
 */
internal suspend fun LazyListState.animateScrollToItemNear(index: Int) {
    val target = index.coerceIn(0, (layoutInfo.totalItemsCount - 1).coerceAtLeast(0))
    val first = firstVisibleItemIndex
    val last = layoutInfo.visibleItemsInfo.lastOrNull()?.index ?: first
    val jumpStart = computeNearJumpStart(first, last, target)
    if (jumpStart != null) scrollToItem(jumpStart)
    animateScrollToItem(target)
}

/** Updates the animated tail slot height cleanly without resetting mid-stream. */
internal fun TimelineViewportController.updateTailSlotHeight(
    measuredHeight: Int,
    reducedMotion: Boolean,
    following: Boolean,
    animate: suspend (Animatable<Int, AnimationVector1D>, Int) -> Unit,
    launch: (suspend () -> Unit) -> Unit,
) {
    val current = tailHeight
    if (current == null || reducedMotion || !following || resuming) {
        tailHeight = Animatable(measuredHeight, Int.VectorConverter)
    } else if (current.targetValue != measuredHeight) {
        launch { animate(current, measuredHeight) }
    }
}

/**
 * Pixels between the top of the viewport and the oldest loaded row, estimated with the capped
 * average height of the rows on screen.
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

/** Further than this many rows from the screen, a programmatic scroll jumps to within [JUMP_LEAD_ITEMS] first. */
internal const val JUMP_NEAR_ITEMS = 8
internal const val JUMP_LEAD_ITEMS = 3

/** A scroll offset beyond any row: the list's measure clamps it to the end of the content. */
internal const val PAST_THE_END = 1_000_000

/** How far above/below the viewport (in viewports or entry count) paging prefetches the next page. */
private const val TOP_PREFETCH_SCREENS = 2
private const val BOTTOM_PREFETCH_SCREENS = 2
private const val TOP_PREFETCH_ITEMS = 6
private const val BOTTOM_PREFETCH_ITEMS = 6
