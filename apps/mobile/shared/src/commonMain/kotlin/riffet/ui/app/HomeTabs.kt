package riffet.ui.app

import riffet.ui.page.LocalScrollAway
import riffet.ui.page.LocalTabChrome
import riffet.ui.page.LocalTabContentBottomPadding
import riffet.ui.page.LocalTabletPanes
import riffet.ui.page.PageBackHandler
import riffet.ui.page.PageBackTarget
import riffet.ui.page.TabChrome
import riffet.ui.page.TabComposerDock
import riffet.ui.page.pageColor
import riffet.ui.page.rememberScrollAway
import riffet.ui.page.scrollsAway
import riffet.ui.page.snackbarBottomBar

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.AnimationSpec
import androidx.compose.animation.core.animate
import androidx.compose.ui.input.pointer.PointerEvent
import androidx.compose.ui.node.ModifierNodeElement
import androidx.compose.ui.node.PointerInputModifierNode
import androidx.compose.ui.unit.IntSize
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.launch
import riffet.ui.pager.RetainedTabPagerState

import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.ui.unit.LayoutDirection
import riffet.ui.theme.appearancePageBackground
import riffet.ui.gesture.SwipeDrag
import riffet.ui.gesture.SwipeStart
import riffet.ui.gesture.SwipeSurface
import riffet.ui.gesture.SwipeVerdict
import riffet.ui.gesture.blockSwipes
import riffet.ui.gesture.swallowTouches

import riffet.ui.design.riffetMaterial
import riffet.ui.design.MaterialRole
import riffet.ui.design.RiffetMaterialContent
import androidx.compose.ui.graphics.RectangleShape


import riffet.ui.focus.keyboardPadding
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.pressScale
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.border
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.layout.offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.LocalContentColor
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.State
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.foundation.layout.ime
import androidx.compose.ui.input.pointer.changedToDown
import androidx.compose.ui.layout.layout
import androidx.compose.ui.unit.offset
import kotlin.math.roundToInt
import kotlin.math.abs
import riffet.ui.design.keyboardUnfoldSpan
import riffet.ui.design.tabDockBottomPadding
import riffet.ui.design.tabDockInset
import riffet.ui.design.tabBarGap
import riffet.ui.design.tabBarPanelHeight
import androidx.compose.runtime.setValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.Stable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.runtime.derivedStateOf
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import riffet.ui.theme.LocalRiffetMotion
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import riffet.ui.icons.Icon
import androidx.compose.material3.NavigationRailItemDefaults
import androidx.compose.material3.NavigationRail
import androidx.compose.material3.NavigationRailItem
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import riffet.ui.design.TabBarItem
import riffet.ui.design.RiffetTabBar
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.dp
import org.jetbrains.compose.resources.StringResource
import org.jetbrains.compose.resources.stringResource
import riffet.ui.icons.LiveBrandMark
import riffet.ui.icons.RiffetIcons
import riffet.ui.theme.LocalRiffetColors
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.assistant_tab
import riffet_mobile.shared.generated.resources.team_tab
import riffet_mobile.shared.generated.resources.session_settings
import riffet_mobile.shared.generated.resources.session_tab_new
import riffet_mobile.shared.generated.resources.session_tab_sessions

/** The workbench's destinations, in the bar's order. [key] is the form the launch preference stores. */
enum class HomeTab(val key: String) {
    NEW_SESSION("new"), ASSISTANT("assistant"), TASKS("tasks"), SETTINGS("settings")
}

/** A tab's badge: the waiting conversations it lists. */
private fun badge(entry: HomeTab, waiting: Int, teamWaiting: Int): Int = when (entry) {
    HomeTab.TASKS -> waiting
    HomeTab.ASSISTANT -> teamWaiting
    else -> 0
}

/** The tab a launch opens: the stored [HomeTab.key]; anything unrecognized (and a first launch) is 新会话. */
internal fun homeTab(raw: String?): HomeTab = HomeTab.entries.firstOrNull { it.key == raw } ?: HomeTab.NEW_SESSION

/** The key a stored launch choice stands for: an unrecognized one is the default, 新会话. */
internal fun homeTabKey(raw: String?): String = homeTab(raw).key

/** 新会话 / 设置's back to 任务: the bar's own step, not a layer over the page, so the drawer still opens. */
internal class TabBackTarget(private val onBack: () -> Unit) : PageBackTarget {
    override fun request() = onBack()
}

/**
 * The bottom tabs as a pager: a horizontal drag on a tab root scrolls [pager] by the finger's
 * pixels, and the release settles on the next or previous tab, so the page and the bar follow the
 * hand exactly. It is the tabs' [SwipeSurface] (see `riffet.ui.gesture`): a page pushed inside a tab
 * refuses swipes before they reach it, and the first tab passes a rightward one on to the drawer.
 *
 * Each release commits to a tab at once ([heading]), and a swipe during the settle counts from
 * that tab: quick swipes advance one tab each instead of waiting for the pages to land.
 */
@Stable
internal class TabSwipe(
    private val pager: RetainedTabPagerState,
    private val scope: CoroutineScope,
    private val onSwitching: () -> Unit = {},
    private val onMotionChange: (Boolean) -> Unit = {},
) : SwipeSurface {
    /** Written after each composition: false on the rail or under a session. */
    var enabled = false
    /** The settle after a release; null jumps (reduced motion). */
    var settle: AnimationSpec<Float>? = null
    /** Release speed, in px/s, past which a short swipe still turns the page. */
    var minFlingVelocity = 0f

    /** The tab the last release settles on, until it lands or another scroll takes over. */
    private var committed by mutableStateOf<Int?>(null)

    /** The tab the pages are going to: a release's choice the moment the finger lifts. */
    val heading: Int get() = committed ?: pager.targetPage

    /** The drag in progress; each drag keeps its own distance and release, so a quick next one cannot take them. */
    private var drag by mutableStateOf<Drag?>(null)

    /** True while a finger swipe or its settle is driving the pager (false on bottom-bar taps). */
    val isSwiping: Boolean get() = drag != null || committed != null

    init {
        pager.onCancelActiveScroll = ::cancelActiveScroll
    }

    private inner class Drag(val from: Int, val dir: Float) : SwipeDrag {
        /** Wakes the scroll session; the distance itself adds up in [pending], so none is lost. */
        val moved = Channel<Unit>(Channel.CONFLATED)
        var pending = 0f
        var travelled = 0f
        var velocity = 0f
        var cancelled = false
        fun take(): Float = pending.also { pending = 0f }

        override fun drag(delta: Float) {
            pending += delta
            travelled += delta
            moved.trySend(Unit)
        }

        override fun release(velocity: Float) {
            this.velocity = velocity
            finish()
        }

        /** Cancelled input goes back to the tab the drag started from. */
        override fun cancel() {
            cancelled = true
            finish()
        }

        private fun finish() {
            moved.close()
            if (this@TabSwipe.drag === this) this@TabSwipe.drag = null
        }
    }

    override fun decide(start: SwipeStart): SwipeVerdict {
        if (!enabled) return SwipeVerdict.Pass
        val forward = !start.revealsStart
        if (HomeTab.entries.getOrNull(heading + if (forward) 1 else -1) == null) return SwipeVerdict.Pass
        val dir = if (start.layoutDirection == LayoutDirection.Rtl) 1f else -1f
        return SwipeVerdict.Take { begin(dir) }
    }

    private fun begin(dir: Float): SwipeDrag {
        onSwitching()
        onMotionChange(true)
        val current = Drag(heading, dir)
        drag = current
        // One scroll session per drag: it takes over from the previous settle,
        // follows every delta, then settles from the release velocity. The pager reports the settled tab.
        scrollSession {
            for (signal in current.moved) scrollByPx(current.dir * current.take())
            scrollByPx(current.dir * current.take())
            val to = if (current.cancelled) current.from else target(current)
            committed = to
            onSwitching()
            settleTo(to, current.dir * current.velocity)
        }
        return current
    }

    /** Cancels any active finger drag or in-flight settle cleanly before a programmatic snap. */
    fun cancelActiveScroll() {
        drag?.cancel()
        drag = null
        if (activeJob?.isActive == true || committed != null || pager.isScrollInProgress) {
            ++session
            activeJob?.cancel()
            activeJob = null
            committed = null
            pager.isScrollInProgress = false
            onMotionChange(false)
        }
    }

    /**
     * A tab chosen on the bar snaps the pager immediately without animating a full-screen slide;
     * returns false if a finger drag is currently in progress so the caller leaves the tab alone.
     * Any in-flight swipe settle is cancelled cleanly so it cannot overwrite the tap.
     */
    fun select(page: Int): Boolean {
        if (drag != null) return false
        if (page != heading) onSwitching()
        cancelActiveScroll()
        pager.snapTo(page)
        return true
    }

    /** The scroll session that owns [committed]; an earlier one, taken over, leaves it alone. */
    private var session = 0
    private var activeJob: Job? = null

    private fun scrollSession(block: suspend () -> Unit) {
        val mine = ++session
        activeJob?.cancel()
        activeJob = scope.launch {
            pager.isScrollInProgress = true
            try {
                block()
            } finally {
                if (session == mine) {
                    committed = null
                    pager.isScrollInProgress = false
                    activeJob = null
                    onMotionChange(false)
                }
            }
        }
    }

    private fun scrollByPx(deltaPx: Float) {
        if (deltaPx == 0f || pager.pageCount <= 0) return
        val width = pager.pageWidthPx.toFloat().coerceAtLeast(1f)
        val next = (pager.position + deltaPx / width).coerceIn(0f, (pager.pageCount - 1).toFloat())
        pager.position = next
        pager.ensureVisibleMounted(next)
    }

    private suspend fun settleTo(page: Int, velocity: Float) {
        val width = pager.pageWidthPx.toFloat().coerceAtLeast(1f)
        val pages = page - pager.position
        val spec = settle
        pager.ensureMounted(page)
        if (spec == null || abs(pages) < 0.0001f) {
            pager.snapTo(page)
        } else {
            val startPx = pager.position * width
            val targetPx = page * width
            animate(startPx, targetPx, velocity, spec) { value, _ ->
                val next = (value / width).coerceIn(0f, (pager.pageCount - 1).toFloat())
                pager.position = next
                pager.ensureVisibleMounted(next)
            }
            pager.snapTo(page)
        }
    }

    /**
     * One tab per swipe, counted from where the drag began heading. A fling turns it in the drag's
     * direction, a fling back against the drag cancels it, and a slow release turns it past halfway.
     */
    private fun target(current: Drag): Int {
        val page = pager.pageWidthPx.toFloat().coerceAtLeast(1f)
        val forwardTravel = current.dir * current.travelled
        val forwardVelocity = current.dir * current.velocity
        val moved = if (forwardTravel > 0f) 1 else -1
        val flung = when {
            forwardVelocity > minFlingVelocity -> 1
            forwardVelocity < -minFlingVelocity -> -1
            else -> 0
        }
        val step = when {
            flung != 0 -> if (flung == moved) moved else 0
            abs(forwardTravel) > page / 2f -> moved
            else -> 0
        }
        return (current.from + step).coerceIn(0, HomeTab.entries.size - 1)
    }
}

/**
 * The tab chrome around [content]: the app's [RiffetTabBar] on a phone (centred icons, one
 * sliding pill), a navigation rail when [rail]. The keyboard covers the bar, and a page pushed
 * inside a tab slides it away. 任务 and 团队 each carry the number of their conversations waiting on the reader.
 */
@Composable
internal fun HomeShell(
    tab: HomeTab,
    onTab: (HomeTab) -> Unit,
    waiting: Int,
    /** 团队's count: members' conversations waiting on the reader, which 任务 does not list. */
    teamWaiting: Int = 0,
    rail: Boolean,
    /** The tab whose page ends in a docked composer ([TabComposerDock]): there the bar folds beside it. */
    dockTab: HomeTab? = null,
    /** The tabs whose composer (or setup card) the bar becomes the lower half of (`TabComposerDock(merged = true)`). */
    mergedTabs: Set<HomeTab> = emptySet(),
    /** The pages' scroll position in tabs (0 is the first), read while laying out and drawing. */
    position: () -> Float = { tab.ordinal.toFloat() },
    /**
     * The tab the pages are heading to: the drag's nearer page, or where a release or a tap lands.
     * The bar shows it as selected at once, rather than after the pages settle and [tab] follows.
     */
    heading: () -> HomeTab = { tab },
    /** True while a finger swipe or its settle is driving [position]. */
    isSwiping: () -> Boolean = { false },
    content: @Composable () -> Unit,
) {
    val dock = tab == dockTab
    val metrics = LocalInterfaceStyle.current.metrics
    val motion = LocalRiffetMotion.current
    val colors = LocalRiffetColors.current
    val chrome = remember { TabChrome() }
    val style = LocalInterfaceStyle.current
    val surfaces = LocalRiffetSurfaces.current
    val tabletPanes = LocalTabletPanes.current != null
    // RiffetTabBar always reserves the full panel, even when folded. Match its two
    // pixel roundings so the first layout already places the composer above the bar.
    val density = LocalDensity.current
    val barHeight = if (rail || tabletPanes) 0.dp else with(density) {
        (metrics.tabBarPanelHeight.roundToPx() + metrics.tabBarGap.roundToPx()).toDp()
    }
    // Reading on moves the bar (and a tab's composer above it) out of the way; a rail or the tablet's panes stay.
    val away = rememberScrollAway()
    val tabContent: @Composable () -> Unit = {
        CompositionLocalProvider(LocalTabChrome provides chrome,
            LocalTabContentBottomPadding provides if (!rail && chrome.pushed == 0) barHeight else 0.dp,
            LocalScrollAway provides away.takeIf { !rail && !tabletPanes },
            content = content)
    }
    // Another tab, or a page pushed over this one or popped off it, starts with the bar in place.
    LaunchedEffect(away, tab, chrome.pushed) { away.show() }
    if (tabletPanes) {
        Box(Modifier.fillMaxSize().keyboardPadding()) { tabContent() }
        return
    }
    if (rail) {
        Row(Modifier.fillMaxSize()) {
            if (chrome.pushed == 0) {
                val destinations: @Composable () -> Unit = {
                    HomeTab.entries.forEach { entry ->
                        val face = tabFace(entry)
                        val update = if (entry == HomeTab.SETTINGS) riffet.ui.settings.updateSummary() else ""
                        val selected = entry == tab
                        val select = { if (selected) chrome.reselected += 1 else onTab(entry) }
                        if ((style.components.navigation.rail == riffet.ui.design.ComponentBackend.MATERIAL)) {
                            NavigationRailItem(
                                selected = selected,
                                onClick = select,
                                icon = { TabIcon(if (selected) face.selected else face.icon, face.label, badge(entry, waiting, teamWaiting), update) },
                                alwaysShowLabel = false,
                                colors = NavigationRailItemDefaults.colors(
                                    selectedIconColor = surfaces.selectedContent,
                                    unselectedIconColor = colors.fg2,
                                    indicatorColor = surfaces.selected,
                                ),
                            )
                        } else {
                            val source = remember { MutableInteractionSource() }
                            val focused by source.collectIsFocusedAsState()
                            val shape = RoundedCornerShape(style.controlRadius)
                            Box(
                                Modifier.size(64.dp, 56.dp).pressScale(source).clip(shape)
                                    .then(if (focused) Modifier.border(style.metrics.focusWidth, surfaces.focus, shape) else Modifier)
                                    .selectable(selected, interactionSource = source, indication = LocalIndication.current,
                                        role = Role.Tab, onClick = select),
                                contentAlignment = Alignment.Center,
                            ) {
                                CompositionLocalProvider(LocalContentColor provides if (selected) colors.accent else colors.fg3) {
                                    TabIcon(if (selected) face.selected else face.icon, face.label, badge(entry, waiting, teamWaiting), update)
                                }
                            }
                        }
                    }
                }
                val railSurface = Modifier.riffetMaterial(MaterialRole.NAVIGATION, RectangleShape, pageColor())
                RiffetMaterialContent {
                if ((style.components.navigation.rail == riffet.ui.design.ComponentBackend.MATERIAL)) {
                    NavigationRail(modifier = railSurface, containerColor = Color.Transparent, windowInsets = WindowInsets(0, 0, 0, 0)) {
                        Spacer(Modifier.height(12.dp))
                        destinations()
                    }
                } else {
                    Column(
                        Modifier.width(80.dp).fillMaxHeight().then(railSurface)
                            .padding(horizontal = 8.dp, vertical = 12.dp).selectableGroup(),
                        verticalArrangement = Arrangement.spacedBy(metrics.controlInset / 2),
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) { destinations() }
                }
                }
            }
            Box(Modifier.weight(1f).fillMaxHeight().keyboardPadding()) { tabContent() }
        }
        return
    }
    // The keyboard covers the bar the way a chat app's does: the bar never leaves the layout, and the
    // page above it only gives up what the keyboard rises past the bar. The page follows the inset
    // frame by frame and settles back on the bar, so nothing moves twice.
    val barShown = chrome.pushed == 0
    // A page pushed inside a tab takes the bar's room at once (it is laid out full height from its
    // first frame), while the bar itself slides down out of the way over it, and back up on return.
    val hidden = animateFloatAsState(if (barShown) 0f else 1f, motion.spatialFraction(), label = "bar")
    val barComposed by remember { derivedStateOf { hidden.value < 1f } }
    // Beside a docked composer the bar is a disc until it is tapped; any touch elsewhere folds it again.
    var navOpen by remember { mutableStateOf(false) }
    LaunchedEffect(dock) { if (!dock) navOpen = false }
    val folded = dock && !navOpen
    // The fold follows the pages: the docked tab's page coming into view folds the bar, leaving it
    // unfolds it, at the finger's pace. Opening the disc unfolds it on its own spring.
    val unfolded = animateFloatAsState(if (navOpen) 1f else 0f, motion.spatialFraction(), label = "dock")
    val latestPosition = rememberUpdatedState(position)
    val latestHeading = rememberUpdatedState(heading)
    val latestIsSwiping = rememberUpdatedState(isSwiping)
    val latestMotion = rememberUpdatedState(motion)
    // Bottom-bar taps snap the pager without re-measuring full-screen pages; this lightweight
    // Animatable drives the bar's pill, fold and merge smoothly ONLY while a tap transition is
    // running, while finger swipes, swipe settles, and programmatic snaps read [position] directly
    // with zero 1-frame lag or jump.
    val tapAnim = remember { Animatable(tab.ordinal.toFloat()) }
    var tapDriven by remember { mutableStateOf(false) }
    var tapAnimReady by remember { mutableStateOf(false) }
    var tapTarget by remember { mutableIntStateOf(tab.ordinal) }
    var tapStart by remember { mutableFloatStateOf(tab.ordinal.toFloat()) }
    var tapSeq by remember { mutableIntStateOf(0) }
    val effectivePosition: () -> Float = remember(tapAnim) {
        {
            if (tapDriven && !latestIsSwiping.value() && latestHeading.value().ordinal == tapTarget) {
                if (tapAnimReady) tapAnim.value else tapStart
            } else {
                latestPosition.value()
            }
        }
    }
    val handleTab: (HomeTab) -> Unit = remember(onTab, effectivePosition) {
        { target ->
            val from = effectivePosition().coerceIn(0f, HomeTab.entries.lastIndex.toFloat())
            onTab(target)
            if (!latestIsSwiping.value()) {
                tapStart = from
                tapTarget = target.ordinal
                tapAnimReady = false
                tapDriven = true
                tapSeq += 1
            }
        }
    }
    LaunchedEffect(tapSeq) {
        if (!tapDriven) return@LaunchedEffect
        val mine = tapSeq
        val target = tapTarget.toFloat()
        tapAnim.snapTo(tapStart)
        tapAnimReady = true
        try {
            if (tapAnim.value != target) {
                tapAnim.animateTo(target, latestMotion.value.spatialFraction())
            }
        } finally {
            if (tapSeq == mine) {
                tapDriven = false
                tapAnimReady = false
            }
        }
    }
    // Bring the bar back once when a finger swipe starts (not on every float frame), and cancel
    // any in-flight tap animation immediately so it never fights or flashes after a swipe settles.
    LaunchedEffect(away, tapAnim) {
        snapshotFlow { latestIsSwiping.value() }.distinctUntilChanged().collect { swiping ->
            if (swiping) {
                away.show()
                if (tapDriven) {
                    tapDriven = false
                    tapAnimReady = false
                    tapAnim.stop()
                }
            }
        }
    }
    val fold = remember(dockTab) {
        derivedStateOf {
            val docked = dockTab ?: return@derivedStateOf 0f
            (1f - kotlin.math.abs(effectivePosition() - docked.ordinal)).coerceIn(0f, 1f) * (1f - unfolded.value)
        }
    }
    // The merge follows the pages the same way: a merged page coming into view lays its card under the bar. Between
    // two merged pages (新会话 and 团队) it stays whole, so the bar never comes apart halfway across.
    val merge = remember(mergedTabs) {
        derivedStateOf {
            if (mergedTabs.isEmpty()) return@derivedStateOf 0f
            val at = effectivePosition().coerceIn(0f, HomeTab.entries.lastIndex.toFloat())
            val before = kotlin.math.floor(at).toInt()
            val after = kotlin.math.ceil(at).toInt()
            fun merged(index: Int) = if (HomeTab.entries[index] in mergedTabs) 1f else 0f
            merged(before) + (merged(after) - merged(before)) * (at - before)
        }
    }
    val opened = rememberUpdatedState(dock && navOpen)
    chrome.dockOpen = animateFloatAsState(if (opened.value) 1f else 0f, motion.effects(), label = "dockOpen")
    PageBackHandler(enabled = dock && navOpen) { navOpen = false }
    val navBottomPx = WindowInsets.navigationBars.getBottom(density)
    Layout(
        contents = listOf(
            {
                Box(
                    Modifier
                        // A docked composer sits on the bar's line, so the keyboard lifts it from the first pixel.
                        .consumeWindowInsets(PaddingValues(bottom = if (!barShown) 0.dp else if (dock) metrics.tabDockBottomPadding else barHeight))
                        .keyboardPadding()
                        // The bar opened over a docked composer is modal: the next touch only folds it.
                        .blockSwipes { opened.value }
                        .pointerInput(Unit) {
                            awaitPointerEventScope {
                                while (true) {
                                    val event = awaitPointerEvent(PointerEventPass.Initial)
                                    if (opened.value) {
                                        if (event.changes.any { it.changedToDown() }) navOpen = false
                                        event.changes.forEach { it.consume() }
                                    }
                                }
                            }
                        },
                ) { tabContent() }
            },
            {
                if (barShown || barComposed) {
                    // Read here, so only the bar recomposes when the heading changes.
                    val latestHeading by rememberUpdatedState(heading)
                    val shown by remember { derivedStateOf { latestHeading() } }
                    val gesture = WindowInsets.navigationBars.getBottom(density).toFloat()
                    val hasTeam = LocalHasTeam.current
                    val newLabel = stringResource(Res.string.session_tab_new)
                    val assistantLabel = stringResource(if (hasTeam) Res.string.team_tab else Res.string.assistant_tab)
                    val tasksLabel = stringResource(Res.string.session_tab_sessions)
                    val update = riffet.ui.settings.updateSummary()
                    val settingsLabel = listOfNotNull(stringResource(Res.string.session_settings), update.takeIf { it.isNotEmpty() }).joinToString(" · ")
                    val items = remember(hasTeam, newLabel, assistantLabel, tasksLabel, settingsLabel, waiting, teamWaiting) {
                        listOf(
                            TabBarItem(RiffetIcons.MessageSquarePlus, RiffetIcons.MessageSquarePlusFilled, newLabel, 0),
                            TabBarItem(
                                if (hasTeam) RiffetIcons.Users else RiffetIcons.Bot,
                                if (hasTeam) RiffetIcons.Users else RiffetIcons.Bot,
                                assistantLabel,
                                teamWaiting,
                            ),
                            TabBarItem(RiffetIcons.ListTodo, RiffetIcons.ListTodo, tasksLabel, waiting),
                            TabBarItem(RiffetIcons.Settings, RiffetIcons.SettingsFilled, settingsLabel, dot = update.isNotEmpty()),
                        )
                    }
                    val onSelectIndex = remember(handleTab) { { index: Int -> handleTab(HomeTab.entries[index]) } }
                    val tabScrimColor = if (shown == HomeTab.SETTINGS) surfaces.groupedPage else surfaces.page
                    RiffetTabBar(
                        items = items,
                        selected = HomeTab.entries.indexOf(shown),
                        onSelect = onSelectIndex,
                        onReselect = { if (dock) navOpen = false else chrome.reselected += 1 },
                        folded = shown == dockTab && !navOpen,
                        fold = { fold.value },
                        merge = { merge.value },
                        position = effectivePosition,
                        onUnfold = { navOpen = true },
                        scrimColor = tabScrimColor,
                        // The page is padded off the gesture bar; the bar's colour runs under it anyway.
                        modifier = Modifier
                            .then(if (barShown) Modifier.snackbarBottomBar(barHeight) else Modifier.leaving())
                            .scrollsAway(away)
                            .graphicsLayer { translationY = (size.height + gesture) * hidden.value },
                    )
                }
            },
            {
                // Keep the system 3-button / gesture navigation bar area readable even while ScrollAway hides the tab bar.
                val latestHeading by rememberUpdatedState(heading)
                val shown by remember { derivedStateOf { latestHeading() } }
                val hasWallpaper = riffet.ui.theme.LocalAppearanceResources.current?.background != null
                val navHeight = with(density) { WindowInsets.navigationBars.getBottom(this).toDp() }
                if (!hasWallpaper && navHeight > 0.dp && barShown) {
                    val navColor = if (shown == HomeTab.SETTINGS) surfaces.groupedPage else surfaces.page
                    val fade = 10.dp
                    Box(
                        Modifier
                            .fillMaxWidth()
                            .height(navHeight + fade)
                            .background(
                                androidx.compose.ui.graphics.Brush.verticalGradient(
                                    0f to navColor.copy(alpha = 0f),
                                    0.25f to navColor.copy(alpha = 0.94f),
                                    1f to navColor,
                                ),
                            ),
                    )
                }
            },
        ),
        modifier = Modifier.fillMaxSize(),
    ) { (page, bar, navScrim), constraints ->
        val width = constraints.maxWidth
        val height = constraints.maxHeight
        val navPx = navBottomPx
        val fadePx = 10.dp.roundToPx()
        val barPlaceable = bar.firstOrNull()?.measure(constraints.copy(minWidth = width, minHeight = 0))
        val navScrimPlaceable = navScrim.firstOrNull()?.measure(Constraints.fixed(width, navPx + fadePx))
        val pagePlaceable = page.first().measure(Constraints.fixed(width, height))
        layout(width, height) {
            pagePlaceable.place(0, 0)
            // HomeTabs is inset above navigationBars while RiffetPageScaffold draws behind them via coverSystemBars;
            // place the scrim starting just above the bar's bottom edge so it covers the actual 3-button nav strip.
            navScrimPlaceable?.place(0, height - fadePx)
            barPlaceable?.place(0, height - barPlaceable.height)
        }
    }
}

/** A bar on its way out: it no longer takes touches or reads to accessibility. */
private fun Modifier.leaving(): Modifier = clearAndSetSemantics { }.swallowTouches { true }

/** A destination's outline glyph, its filled form while selected (Material's bar convention), and its label. */
private class TabFace(val icon: ImageVector, val selected: ImageVector, val label: String)

/**
 * Whether the connected server has team members (docs/TEAM.md): the second tab is then 团队, else the single 个人助理
 * of an older server, or of no server yet.
 */
internal val LocalHasTeam = compositionLocalOf { false }

/** A tab's name, for the bar and for the launch choice in 设置. */
internal fun HomeTab.title(team: Boolean): StringResource = when (this) {
    HomeTab.NEW_SESSION -> Res.string.session_tab_new
    HomeTab.ASSISTANT -> if (team) Res.string.team_tab else Res.string.assistant_tab
    HomeTab.TASKS -> Res.string.session_tab_sessions
    HomeTab.SETTINGS -> Res.string.session_settings
}

@Composable
private fun tabFace(tab: HomeTab): TabFace = when (tab) {
    HomeTab.NEW_SESSION -> TabFace(RiffetIcons.MessageSquarePlus, RiffetIcons.MessageSquarePlusFilled, stringResource(Res.string.session_tab_new))
    HomeTab.ASSISTANT -> if (LocalHasTeam.current) TabFace(RiffetIcons.Users, RiffetIcons.Users, stringResource(Res.string.team_tab))
        else TabFace(RiffetIcons.Bot, RiffetIcons.Bot, stringResource(Res.string.assistant_tab))
    // A checklist has no filled form; the indicator pill carries the selection.
    HomeTab.TASKS -> TabFace(RiffetIcons.ListTodo, RiffetIcons.ListTodo, stringResource(Res.string.session_tab_sessions))
    HomeTab.SETTINGS -> TabFace(RiffetIcons.Settings, RiffetIcons.SettingsFilled, stringResource(Res.string.session_settings))
}

@Composable
private fun TabIcon(icon: ImageVector, label: String, count: Int, update: String) {
    val metrics = LocalInterfaceStyle.current.metrics
    if (update.isNotEmpty()) {
        BadgedBox(badge = { Badge() }) {
            Icon(icon, contentDescription = "$label · $update", modifier = Modifier.size(metrics.iconSize))
        }
        return
    }
    if (!(LocalInterfaceStyle.current.components.navigation.badges == riffet.ui.design.ComponentBackend.MATERIAL)) {
        val colors = LocalRiffetColors.current
        Box {
            Icon(icon, contentDescription = label, modifier = Modifier.size(metrics.iconSize))
            if (count > 0) Box(
                Modifier.align(Alignment.TopEnd).offset(x = 10.dp, y = (-5).dp)
                    .background(colors.danger, CircleShape).padding(horizontal = 5.dp, vertical = 1.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(if (count > 99) "99+" else "$count", color = Color.White,
                    style = riffet.ui.theme.LocalRiffetTypography.current.caption, maxLines = 1)
            }
        }
        return
    }
    BadgedBox(badge = { if (count > 0) Badge { Text(if (count > 99) "99+" else "$count") } }) {
        Icon(icon, contentDescription = label, modifier = Modifier.size(metrics.iconSize))
    }
}

/** The empty side of the two panes before a session is chosen: the mark, nothing to read. */
@Composable
internal fun EmptyPane() {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    Box(Modifier.fillMaxSize().appearancePageBackground(colors.bg), contentAlignment = Alignment.Center) {
        LiveBrandMark(fg = colors.fg4, accent = colors.fg4, modifier = Modifier.size(metrics.controlHeight))
    }
}
