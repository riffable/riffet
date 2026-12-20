package riffet.ui.pager

import androidx.compose.animation.core.AnimationSpec
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.tween
import androidx.compose.foundation.gestures.TargetedFlingBehavior
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.PagerDefaults
import androidx.compose.foundation.pager.PagerState
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.State
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.unit.LayoutDirection
import riffet.shared.PageAnimation
import riffet.ui.gesture.horizontalSwipeChild
import riffet.ui.theme.LocalRiffetPageMotion
import riffet.ui.theme.rememberReducedMotion
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.roundToInt

/*
 * The swipe container behind the app's single-page tab surfaces (today: the Git panel's
 * 改动 / 检查点 / Worktree).
 *
 * The tab strip stays the caller's own segmented control: this file only owns the page area, so a
 * panel keeps its header, its banners and its "there is a diff open, the tabs are gone" state
 * exactly as before, and only the `when (tab)` that swapped three bodies for one becomes a pager.
 *
 * Both directions are wired, and neither is allowed to fight the other:
 *
 *  - a swipe that settles on a page reports that page as the selection, *on settle* — dragging past
 *    a tab and releasing back must not fire a load for a page that was never shown;
 *  - a selection made elsewhere (a tap on the strip) scrolls the pager to that page; a page two or
 *    more away is switched to at once. The animation is also skipped when page motion is disabled
 *    or the reader asked for reduced motion. Released
 *    swipes also snap immediately there, while the drag keeps following the finger.
 *
 * A page that is swiped away leaves composition, so its scroll position and its remembered fields
 * are dropped — the same thing the old `when (tab)` did, so this is not a regression the pager adds.
 * `beyondViewportPageCount` is left at 0 for the same reason: a neighbouring tab is composed only
 * while it is being dragged into view, so its `LaunchedEffect`s (a checkpoint or worktree fetch
 * behind an explicit tab switch) do not run before the reader asks for it.
 */

/**
 * A horizontal pager an external tab strip drives, and that drives the strip back.
 *
 * @param selected the current page, owned by the caller's tab state.
 * @param onSelect called once a swipe has settled on another page.
 * @param pageCount how many pages the strip has. Changing it re-creates the pager's state (the
 *   page count is `rememberPagerState`'s key), which is what a panel wants when its tab set changes.
 * @param pagerState optional shared state for a tab indicator that follows the swipe position.
 * @param userScrollEnabled false pins the pager: it takes no swipe itself, and the caller may drive
 *   [pagerState] (the bottom tabs do, see `TabSwipe`). True, it keeps the swipes it can page by; past
 *   its first or last page they go on to the page's swipe back.
 * @param beyondViewportPageCount pages kept composed on each side of the visible one. 0 composes a
 *   neighbour only while it is dragged into view (a panel whose tabs load on demand); the bottom
 *   tabs keep theirs, so a swipe does not compose a whole page in its first frame.
 * @param followFinger the pages always slide with the drag. Off, a fade or scale page motion keeps
 *   the pages in place and cross-fades them instead.
 */
@Composable
internal fun RiffetTabPager(
    selected: Int,
    onSelect: (Int) -> Unit,
    pageCount: Int,
    modifier: Modifier = Modifier,
    userScrollEnabled: Boolean = true,
    pagerState: PagerState? = null,
    followFinger: Boolean = false,
    /** When provided, horizontal sliding is used only while finger-swiping; tab taps crossfade in place. */
    isSwiping: (() -> Boolean)? = null,
    beyondViewportPageCount: Int = 0,
    content: @Composable (Int) -> Unit,
) {
    val defaultState = rememberPagerState(initialPage = selected.coerceIn(0, (pageCount - 1).coerceAtLeast(0))) { pageCount }
    val state = pagerState ?: defaultState
    val pageMotion = LocalRiffetPageMotion.current
    val reduced = rememberReducedMotion()
    val layoutDirection = LocalLayoutDirection.current
    val pageDirection = if (layoutDirection == LayoutDirection.Rtl) -1f else 1f
    val fling = rememberTabPagerFling(state)
    // The effects below are keyed on the pager state, so they must not capture a stale selection:
    // the strip can be tapped while a previous settle is still being collected.
    val latestSelected by rememberUpdatedState(selected)
    val latestOnSelect by rememberUpdatedState(onSelect)

    LaunchedEffect(state) {
        snapshotFlow { state.settledPage }.collect { page ->
            if (page != latestSelected) latestOnSelect(page)
        }
    }

    LaunchedEffect(state, selected, pageMotion, reduced) {
        if (state.currentPage != selected || state.currentPageOffsetFraction != 0f) {
            // Bottom-bar taps snap immediately: animateScrollToPage + alpha crossfade triggers
            // per-frame LazyLayout remeasures, semantics rebuilds, and dual full-screen VkImage layers.
            val tapSnap = isSwiping != null && !isSwiping()
            if (tapSnap || !pageMotion.enabled || reduced || abs(selected - state.currentPage - state.currentPageOffsetFraction) > 1f) {
                state.scrollToPage(selected)
            } else {
                state.animateScrollToPage(
                    selected,
                    animationSpec = tween(pageMotion.motion.pageEnter, easing = pageMotion.motion.EmphasizedDecelerate),
                )
            }
        }
    }

    val scrolls by rememberUpdatedState(userScrollEnabled)
    HorizontalPager(
        state = state,
        // A pager the finger drives keeps the swipes it can still page by; past its first or last page
        // they reach the page's swipe back. A pinned pager leaves all of them to its driver.
        modifier = modifier.horizontalSwipeChild { revealsStart ->
            scrolls && if (revealsStart) state.canScrollBackward else state.canScrollForward
        }.fillMaxSize(),
        userScrollEnabled = userScrollEnabled,
        flingBehavior = fling,
        // 0 by default: a neighbouring tab must not be composed (and so must not run its own load)
        // until the reader drags it into view.
        beyondViewportPageCount = beyondViewportPageCount,
        // Named, not trailing: `pageContent` is the parameter this version of the pager names, and a
        // trailing lambda would silently bind to the last parameter if that ever changes.
        pageContent = { page ->
            Box(Modifier.fillMaxSize().graphicsLayer {
                val signedOffset = page - state.currentPage - state.currentPageOffsetFraction
                val progress = abs(signedOffset)
                if (isSwiping != null && !isSwiping()) {
                    translationX = 0f
                    alpha = 1f
                    scaleX = 1f
                    scaleY = 1f
                } else if (!followFinger && (pageMotion.animation == PageAnimation.FADE || pageMotion.animation == PageAnimation.SCALE)) {
                    if (progress < 1f) {
                        translationX = -signedOffset * size.width * pageDirection
                        alpha = pageMotion.alpha(progress)
                        scaleX = pageMotion.scale(progress)
                        scaleY = scaleX
                    } else {
                        translationX = 0f
                        alpha = 0f
                        scaleX = 1f
                        scaleY = 1f
                    }
                } else {
                    translationX = 0f
                    alpha = 1f
                    scaleX = 1f
                    scaleY = 1f
                }
            }) { content(page) }
        },
    )
}

/**
 * State for a fixed-count retained tab host ([RiffetRetainedTabPager]): mounts pages lazily on
 * demand and never evicts a visited page, while sliding via RenderNode translation with zero
 * `HorizontalPager` / `LazyLayout` remeasure or offscreen alpha layers.
 */
@Stable
internal class RetainedTabPagerState(initialPage: Int, val pageCount: Int) {
    private val lastIndex: Int get() = (pageCount - 1).coerceAtLeast(0)

    /** Logical settled page, updated on snap/tap or when a finger swipe settles. */
    var currentPage by mutableIntStateOf(initialPage.coerceIn(0, lastIndex))
        internal set

    /** Continuous position in pages `[0f, pageCount - 1]`, driven by finger swipes or snapped on tap. */
    var position by mutableFloatStateOf(currentPage.toFloat())
        internal set

    /** True while an external swipe driver is dragging or settling [position]. */
    var isScrollInProgress by mutableStateOf(false)
        internal set

    /** Measured viewport width in pixels; written in layout without triggering recomposition. */
    internal var pageWidthPx: Int = 0

    /** Optional hook installed by an external swipe driver to cancel an in-flight drag or settle before programmatic snaps. */
    internal var onCancelActiveScroll: (() -> Unit)? = null

    internal fun cancelActiveScroll() {
        onCancelActiveScroll?.invoke()
    }

    private val mounted = Array(pageCount) { mutableStateOf(it == currentPage) }

    /** Nearest page to the current continuous [position]. */
    val targetPage: Int
        get() = position.roundToInt().coerceIn(0, lastIndex)

    internal fun mountedState(page: Int): State<Boolean> = mounted[page]

    /** Lazily mounts [page] if not yet mounted; mounted pages are never evicted. */
    fun ensureMounted(page: Int) {
        if (pageCount <= 0) return
        val clamped = page.coerceIn(0, lastIndex)
        if (!mounted[clamped].value) mounted[clamped].value = true
    }

    /** Ensures both pages intersecting continuous position [at] are mounted for finger-following swipes. */
    fun ensureVisibleMounted(at: Float) {
        if (pageCount <= 0) return
        val clamped = at.coerceIn(0f, lastIndex.toFloat())
        ensureMounted(floor(clamped).toInt())
        ensureMounted(ceil(clamped).toInt())
    }

    /** Immediately snaps to [page] with zero animation or offscreen layer. */
    fun snapTo(page: Int) {
        if (pageCount <= 0) return
        val clamped = page.coerceIn(0, lastIndex)
        ensureMounted(clamped)
        currentPage = clamped
        position = clamped.toFloat()
    }

    fun hasUnmountedPages(): Boolean {
        for (slot in mounted) {
            if (!slot.value) return true
        }
        return false
    }

    /** Mounts the nearest unmounted page to [currentPage], preferring forward neighbours on ties. */
    fun mountNextNearest(): Boolean {
        if (pageCount <= 0) return false
        val origin = currentPage
        for (distance in 1..lastIndex) {
            val forward = origin + distance
            if (forward < pageCount && !mounted[forward].value) {
                mounted[forward].value = true
                return true
            }
            val backward = origin - distance
            if (backward >= 0 && !mounted[backward].value) {
                mounted[backward].value = true
                return true
            }
        }
        return false
    }
}

@Composable
internal fun rememberRetainedTabPagerState(initialPage: Int, pageCount: Int): RetainedTabPagerState =
    remember(pageCount) { RetainedTabPagerState(initialPage, pageCount) }

/**
 * Retained fixed-slot tab host for the bottom tabs:
 *  - Bottom-bar taps and programmatic selections snap immediately via [RetainedTabPagerState.snapTo]
 *    (zero `animateScrollToPage`, zero `LazyLayout` remeasure, zero full-screen alpha offscreen layers).
 *  - Finger swipes driven externally update [RetainedTabPagerState.position] and slide mounted pages
 *    purely in the RenderNode layer phase (`graphicsLayer.translationX`).
 *  - Visited tabs stay mounted asymmetrically (never evicted when visiting another tab, and never
 *    prematurely composing unvisited neighbours).
 */
@Composable
internal fun RiffetRetainedTabPager(
    selected: () -> Int,
    onSelect: (Int) -> Unit,
    state: RetainedTabPagerState,
    modifier: Modifier = Modifier,
    content: @Composable (Int) -> Unit,
) {
    val layoutDirection = LocalLayoutDirection.current
    val pageDirection = if (layoutDirection == LayoutDirection.Rtl) -1f else 1f
    val latestSelected by rememberUpdatedState(selected)
    val latestOnSelect by rememberUpdatedState(onSelect)

    LaunchedEffect(state) {
        snapshotFlow { state.currentPage }.collect { page ->
            if (page != latestSelected()) latestOnSelect(page)
        }
    }

    LaunchedEffect(state) {
        snapshotFlow { latestSelected() }.collect { page ->
            if (state.currentPage != page || (!state.isScrollInProgress && state.position != page.toFloat())) {
                state.cancelActiveScroll()
                state.snapTo(page)
            }
        }
    }

    Box(
        modifier = modifier
            .fillMaxSize()
            .clipToBounds()
            .layout { measurable, constraints ->
                state.pageWidthPx = constraints.maxWidth
                val placeable = measurable.measure(constraints)
                layout(placeable.width, placeable.height) { placeable.place(0, 0) }
            },
    ) {
        for (page in 0 until state.pageCount) {
            key(page) {
                RetainedTabSlot(
                    page = page,
                    mounted = state.mountedState(page),
                    state = state,
                    pageDirection = pageDirection,
                    content = content,
                )
            }
        }
    }
}

@Composable
private fun RetainedTabSlot(
    page: Int,
    mounted: State<Boolean>,
    state: RetainedTabPagerState,
    pageDirection: Float,
    content: @Composable (Int) -> Unit,
) {
    if (!mounted.value) return
    Box(
        Modifier.fillMaxSize().graphicsLayer {
            val signedOffset = page - state.position
            val width = size.width
            // Cache the 2 sliding full-screen tabs into hardware FBO textures while actively
            // swiping/settling so RenderThread blits two quads instead of re-rasterizing both
            // full-screen pages on every 120Hz frame. Release immediately when settled.
            compositingStrategy = if (state.isScrollInProgress && abs(signedOffset) < 1f) {
                CompositingStrategy.Offscreen
            } else {
                CompositingStrategy.Auto
            }
            translationX = when {
                signedOffset >= 1f -> width * pageDirection
                signedOffset <= -1f -> -width * pageDirection
                else -> signedOffset * width * pageDirection
            }
        },
    ) {
        content(page)
    }
}

/** The settle after a release: null when page motion is off or reduced (the pages jump), else the theme's settle. */
@Composable
internal fun rememberTabSettle(): AnimationSpec<Float>? {
    val pageMotion = LocalRiffetPageMotion.current
    val reduced = rememberReducedMotion()
    return if (!pageMotion.enabled || reduced) null else pageMotion.motion.settle()
}

@Composable
private fun rememberTabPagerFling(state: PagerState): TargetedFlingBehavior =
    PagerDefaults.flingBehavior(state, snapAnimationSpec = rememberTabSettle() ?: snap())
