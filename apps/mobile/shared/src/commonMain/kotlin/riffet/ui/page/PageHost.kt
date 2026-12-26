package riffet.ui.page

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.tween
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.focus.FocusProperties
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.PointerEvent
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.changedToDownIgnoreConsumed
import androidx.compose.ui.node.ModifierNodeElement
import androidx.compose.ui.node.PointerInputModifierNode
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import riffet.shared.LocalNativeFeatures
import riffet.shared.NativeFeature
import riffet.shared.PageAnimation
import riffet.ui.design.InterfaceStyleTokens
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.interfaceStyleTokens
import riffet.ui.gesture.SwipeDirection
import riffet.ui.gesture.SwipeDrag
import riffet.ui.gesture.SwipeSurface
import riffet.ui.gesture.SwipeVerdict
import riffet.ui.gesture.swallowTouches
import riffet.ui.gesture.swipeSurface
import riffet.ui.theme.LocalPageActive
import riffet.ui.theme.LocalPageVisibility
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetPageMotion
import riffet.ui.theme.PageVisibility
import riffet.ui.theme.RiffetPageMotion
import riffet.ui.theme.rememberReducedMotion

internal enum class PageSwipeMode { FULL, EDGE, NONE }

/**
 * Content below a pushed page waits for every enclosing transition before mounting costly UI.
 * Only its readers recompose when the transition ends, not the whole page.
 */
internal val LocalPageContentReady = compositionLocalOf { true }

/**
 * A page's body: composed once every enclosing transition has finished, then briefly faded in
 * when page motion is enabled. A body ready on its first frame (a root page, a page
 * returned to, a page built under another) shows at once. [RiffetPageScaffold] wraps its body in
 * this; pages without the scaffold wrap their own.
 */
@Composable
internal fun PageBody(modifier: Modifier = Modifier, content: @Composable () -> Unit) {
    val ready = LocalPageContentReady.current
    val pageMotion = LocalRiffetPageMotion.current
    val reduced = rememberReducedMotion()
    val progress = remember { Animatable(if (ready) 0f else 1f) }
    LaunchedEffect(ready, pageMotion, reduced) {
        if (ready && progress.value > 0f) {
            if (reduced || !pageMotion.enabled) progress.snapTo(0f)
            else progress.animateTo(0f, pageMotion.motion.short())
        }
    }
    Box(modifier.graphicsLayer {
        val value = if (reduced) 0f else progress.value
        alpha = pageMotion.revealAlpha(value)
    }) {
        if (ready) content()
    }
}

/** A system back preview shrinks the page to this scale before it is let go. */
private const val PREVIEW_SCALE = 0.9f

/**
 * One page visit's motion. Three independent amounts, all 0 at rest:
 *  - [entering]: 1 → 0 while a pushed page enters with the device's page motion;
 *  - [amount]: the page's exit progress, following a finger or a tapped back;
 *  - [preview]: the system back gesture's progress, shown as Android's predictive back (the page
 *    shrinks toward the gesture's edge with rounded corners) rather than as a slide, so it reads as
 *    the platform's own gesture. A completed preview then slides the shrunken page out.
 */
@Stable
internal class PageBackState(private val scope: CoroutineScope, enterFromRight: Boolean = false) : PageBackTarget {
    var amount by mutableStateOf(0f)
        private set
    // The first composition must already be offscreen; moving it there in an effect flashes the page.
    var entering by mutableStateOf(if (enterFromRight) 1f else 0f)
        private set
    var preview by mutableStateOf(0f)
        private set
    var previewFromLeft by mutableStateOf(true)
        private set
    var dragging by mutableStateOf(false)
        private set
    var settling by mutableStateOf(false)
        private set
    var style: InterfaceStyleTokens = interfaceStyleTokens()
    var pageMotion by mutableStateOf(RiffetPageMotion())
    var reduced = false
    // Direct manipulation always follows the finger, regardless of the tapped navigation effect.
    var swiping by mutableStateOf(false)
        private set
    val slides: Boolean get() = swiping || preview > 0f || pageMotion.animation == PageAnimation.SLIDE
    var onBack: () -> Unit = {}
    var clearFocus: () -> Unit = {}
    var allowBack: () -> Boolean = { true }
    private var animation: Job? = null
    private var previewAnimation: Job? = null

    /** How much of the page is off screen: 0 covers whatever is underneath, 1 reveals it fully. */
    val revealed: Float get() = maxOf(amount, entering)

    suspend fun enter() {
        val motion = style.motion
        if (reduced || !pageMotion.enabled) { entering = 0f; return }
        if (entering == 0f) return
        val value = Animatable(entering)
        value.animateTo(0f, tween(style.pageEnterMillis, easing = motion.EmphasizedDecelerate)) { entering = this.value }
        entering = 0f
    }

    override fun start() {
        if (settling || entering > 0f) return
        animation?.cancel()
        previewAnimation?.cancel()
        swiping = false
        dragging = true
    }

    /** The system gesture. The in-app swipe moves the page itself through [drag]. */
    override fun progress(amount: Float, fromLeft: Boolean) {
        if (!dragging) return
        previewFromLeft = fromLeft
        preview = amount.coerceIn(0f, 1f)
    }

    fun drag(amount: Float) {
        if (dragging) {
            swiping = true
            this.amount = amount.coerceIn(0f, 1f)
        }
    }

    /** Only a gesture this page took can be cancelled; a tapped back that is settling keeps going. */
    override fun cancel() {
        if (dragging) release(0f, back = false)
    }

    override fun request() {
        if (settling) return
        dragging = false
        if (!allowBack()) { settle(0f, 0f); unpreview(); return }
        leaveConfirmed()
    }

    /** A let-go swipe, [velocity] in screen widths per second: back if it went far or fast enough. */
    fun release(velocity: Float, back: Boolean) {
        dragging = false
        if (back) { if (allowBack()) { clearFocus(); settle(1f, velocity, onBack) } else settle(0f, 0f) }
        else { settle(0f, velocity); unpreview() }
    }

    fun leaveConfirmed() {
        dragging = false
        clearFocus()
        // A tap has no velocity to continue; use the page's exit timing rather than a spring's tail.
        settle(1f, null, onBack)
    }

    private fun settle(target: Float, velocity: Float?, after: () -> Unit = {}) {
        val motion = style.motion
        animation?.cancel()
        if (reduced || !pageMotion.enabled) {
            amount = target
            swiping = false
            settling = false
            after()
            return
        }
        animation = scope.launch {
            settling = true
            try {
                if (!reduced) {
                    val value = Animatable(amount)
                    if (velocity == null) value.animateTo(target, tween(style.pageExitMillis, easing = motion.Standard)) { amount = this.value }
                    // Back in place it lands on a fraction's threshold; leaving, the last percent is off the edge, and
                    // the longer tail would only hold the pop and the page under it.
                    else value.animateTo(target, if (target == 0f) motion.settleFraction() else motion.settle(), initialVelocity = velocity) { amount = this.value }
                }
                amount = target
                after()
            } finally {
                settling = false
                swiping = false
            }
        }
    }

    private fun unpreview() {
        val motion = style.motion
        if (preview == 0f) return
        previewAnimation?.cancel()
        if (reduced || !pageMotion.enabled) { preview = 0f; return }
        previewAnimation = scope.launch {
            if (!reduced) Animatable(preview).animateTo(0f, motion.settle()) { preview = this.value }
            preview = 0f
        }
    }
}

/**
 * Keeps each visited page mounted until it is popped. Previous pages retain drafts and scroll;
 * inactive pages neither handle back nor expose accessibility nodes, focus, or pointer events.
 * A covered page sits a quarter width to the left under a light scrim and follows the page above
 * it back into place, so pushing and returning read as one sheet sliding over another.
 */
@Composable
internal fun <T> PageHost(
    stack: PageStack<T>,
    modifier: Modifier = Modifier,
    swipeMode: (T) -> PageSwipeMode = { PageSwipeMode.FULL },
    content: @Composable (T, () -> Unit) -> Unit,
) {
    val entries = stack.entries
    val active = LocalPageActive.current
    val parentVisibility = LocalPageVisibility.current
    val depth = LocalPageDepth.current
    // Nested stacks can navigate without changing the app's top-level route (Files, Git, Settings).
    val snackbar = LocalRiffetSnackbar.current
    if (active && depth > 0 && snackbar != null) DisposableEffect(stack, snackbar) {
        snackbar.attach(stack)
        onDispose { snackbar.detach(stack) }
    }
    // Inside a tab, a pushed page takes the bar away (see [TabChrome]).
    val chrome = LocalTabChrome.current
    if (chrome != null && entries.size > 1) {
        DisposableEffect(chrome) {
            chrome.pushed += 1
            onDispose { chrome.pushed -= 1 }
        }
    }
    // Entries already on the stack when the host appears (a restored folder, a handed-over preview)
    // are where it opens: none slides in, and those beneath the top are built after it has shown.
    val initial = remember(stack) { entries.mapTo(HashSet()) { it.id } }
    val unbuilt = remember(stack) { entries.dropLast(1).mapTo(mutableStateListOf()) { it.id } }
    val parentReady by rememberUpdatedState(LocalPageContentReady.current)
    val motion = LocalInterfaceStyle.current.motion
    if (unbuilt.isNotEmpty()) LaunchedEffect(unbuilt) {
        snapshotFlow { parentReady }.first { it }
        // After the top page's body has faded in, so building them does not stutter the fade.
        delay(motion.SHORT * 2L)
        // One page a frame, nearest the top first: it is the one a back gesture reveals.
        while (unbuilt.isNotEmpty()) {
            withFrameNanos { } // compose-pitfalls: allow bounded one-page-per-frame back-stack warmup
            unbuilt.removeAt(unbuilt.lastIndex)
        }
    }
    val states = entries.mapIndexed { index, entry -> key(entry.id) { rememberPageBackState(animateEntrance = index > 0 && entry.id !in initial) } }
    val coveredVisibility = remember { PageVisibility(active = false, inView = false) }
    Box(modifier.fillMaxSize()) {
        entries.forEachIndexed { index, entry ->
            key(entry.id) {
                val top = index == entries.lastIndex
                CompositionLocalProvider(
                    LocalPageActive provides (active && top),
                    LocalPageVisibility provides if (top) parentVisibility else coveredVisibility,
                    LocalPageDepth provides (depth + 1),
                    LocalTabMenu provides LocalTabMenu.current?.takeIf { index == 0 },
                ) {
                    SwipeBackPage(
                        canGoBack = index > 0,
                        onBack = { if (stack.entries.lastOrNull()?.id == entry.id) stack.pop() },
                        mode = swipeMode(entry.route),
                        state = states[index],
                        cover = states.getOrNull(index + 1),
                        deferred = entry.id in unbuilt,
                        onBuilt = { unbuilt.remove(entry.id) },
                    ) { back -> content(entry.route, back) }
                }
            }
        }
    }
}

@Composable
internal fun rememberPageBackState(animateEntrance: Boolean): PageBackState {
    val scope = rememberCoroutineScope()
    val reduced = rememberReducedMotion()
    val style = LocalInterfaceStyle.current
    val pageMotion = LocalRiffetPageMotion.current
    return remember { PageBackState(scope, enterFromRight = animateEntrance && !reduced && pageMotion.enabled) }.also {
        it.reduced = reduced
        it.style = style
        it.pageMotion = pageMotion
    }
}

/**
 * The parallax and scrim a covered surface shows under [cover], the page above it. Shared with the
 * tabs under an open session, which are not a [PageHost] entry.
 *
 * The shift only plays while the page above is sliding (in, out, or under a finger). At rest it is
 * fully covered and sits in place, so a system back preview, which shrinks the page above instead of
 * sliding it, reveals this page whole rather than a shifted one with a bare strip beside it. The
 * scrim is drawn outside the shift for the same reason.
 */
@Composable
internal fun Modifier.coveredBy(cover: PageBackState?, opaqueCover: Boolean = false): Modifier {
    if (cover == null) return this
    val scrim = MaterialTheme.colorScheme.scrim
    return drawWithContent {
        // Keep the tabs measured for back gestures. Re-read both animation values at draw time
        // so the underlying page is painted on the very first exposed frame.
        val revealed = cover.revealed
        val preview = cover.preview
        if (opaqueCover && revealed == 0f && preview == 0f) return@drawWithContent
        drawContent()
        val covered = (1f - revealed) * (1f - preview * 0.5f)
        if (covered > 0f) drawRect(scrim, alpha = cover.style.coveredPageDim * covered)
    }.graphicsLayer {
        val sliding = cover.slides && cover.revealed > 0f && cover.preview == 0f
        translationX = if (sliding) -size.width * cover.style.coveredPageShift * (1f - cover.revealed) else 0f
    }
}

/** Also wraps the session: its root is the session list rather than another stack entry. */
@Composable
internal fun SwipeBackPage(
    canGoBack: Boolean,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
    mode: PageSwipeMode = PageSwipeMode.FULL,
    animateEntrance: Boolean = false,
    state: PageBackState = rememberPageBackState(animateEntrance),
    /** The page above this one, if any: this page shifts and dims under it. */
    cover: PageBackState? = null,
    /** Leaves [content] out until this page is active or [cover] starts to leave it; [onBuilt] then ends the deferral. */
    deferred: Boolean = false,
    onBuilt: () -> Unit = {},
    /** A leftward swipe goes on to the surface outside (the session's details drawer) instead of stopping here. */
    passLeftward: Boolean = false,
    content: @Composable (() -> Unit) -> Unit,
) {
    val callback = rememberUpdatedState(onBack)
    val focus = LocalFocusManager.current
    val active = LocalPageActive.current
    val visibility = LocalPageVisibility.current
    val parentReady = LocalPageContentReady.current
    val dispatcher = LocalPageBackDispatcher.current
    val colors = LocalRiffetColors.current
    val gestures = LocalNativeFeatures.current.isOn(NativeFeature.SWIPE_BACK)
    state.onBack = { callback.value() }
    state.clearFocus = { focus.clearFocus() }
    RegisterPageBackTarget(state, canGoBack)
    LaunchedEffect(state, state.pageMotion, state.reduced) { state.enter() }
    val latestActive = rememberUpdatedState(active)
    val covers = rememberUpdatedState(active && canGoBack && mode != PageSwipeMode.NONE)
    val swipes = rememberUpdatedState(gestures)
    val latestMode = rememberUpdatedState(mode)
    val latestPassLeftward = rememberUpdatedState(passLeftward)
    val density = LocalDensity.current.density
    val surface = remember(state, dispatcher, density, visibility) {
        SwipeSurface { start ->
            // A root page, an inactive one or a pane without swipe back covers nothing: the swipe is the tabs' or the drawers'.
            if (!covers.value || (visibility != null && !visibility.active)) return@SwipeSurface SwipeVerdict.Pass
            // A pushed page covers the tabs and the drawers beneath it: what it does not take, nobody does.
            if (start.direction == SwipeDirection.LEFT) return@SwipeSurface if (latestPassLeftward.value) SwipeVerdict.Pass else SwipeVerdict.Refuse
            if (!swipes.value || state.settling || state.dragging || state.entering > 0f) return@SwipeSurface SwipeVerdict.Refuse
            // Swipe back is this page's back: while back would close something on it first (a search), it waits.
            if (dispatcher != null && dispatcher.current !== state) return@SwipeSurface SwipeVerdict.Refuse
            val edge = start.position.x <= EdgeWidth * density
            if (latestMode.value == PageSwipeMode.EDGE && !edge) return@SwipeSurface SwipeVerdict.Refuse
            // The edge is the page's own: it takes the swipe from a scroller or pager under the finger too.
            SwipeVerdict.Take(overChildren = edge) { PageSwipe(state, start.size.width.toFloat().coerceAtLeast(1f), density) }
        }
    }
    val contentReady by remember(state, parentReady) { derivedStateOf { parentReady && state.entering == 0f } }
    val uncovering by remember(cover) {
        derivedStateOf { cover != null && (cover.dragging || cover.settling || cover.revealed > 0f || cover.preview > 0f) }
    }
    val built = !deferred || (active && (visibility == null || visibility.active)) || uncovering
    if (deferred && built) SideEffect { onBuilt() }

    val bars = if (LocalPageCoversBars.current) systemBarsPadding(includeDisplayCutout = false) else null
    // Inside a tab (visibility != null) with no covering page in this stack, the tab host already hides
    // inactive tabs from accessibility; toggling clearAndSetSemantics here on every tab flip rebuilds
    // the entire page's semantics tree.
    val hideFromA11y = cover != null || (visibility == null && !active)
    val accessibility = if (!hideFromA11y) Modifier else Modifier.clearAndSetSemantics { }
    val blockUnderlay = remember(latestActive, visibility) {
        { latestActive.value && (visibility == null || visibility.active) }
    }
    val focusBlock: FocusProperties.() -> Unit = remember(latestActive, visibility) {
        { canFocus = latestActive.value && (visibility == null || visibility.active) }
    }
    BoxWithConstraints(modifier.fillMaxSize()) {
        val widthPx = constraints.maxWidth.toFloat().coerceAtLeast(1f)
        // This sibling sits above the entire previous page, including the exposed strip. It also
        // prevents a covered page from catching a drag when the foreground rejects the gesture.
        // Kept mounted across active flips so tab switches never add or remove layout nodes.
        Box(Modifier.fillMaxSize().consumeTouchesWhen(blockUnderlay))
        // Enlisted on the stationary parent: the arbiter measures the finger in the window, so the
        // translated page never subtracts its own movement from the drag.
        Box(
            Modifier.fillMaxSize().swipeSurface(surface),
        ) {
            val corner = with(LocalDensity.current) { PreviewCorner.toPx() }
            val edgeShift = with(LocalDensity.current) { (widthPx / 20f - 8.dp.toPx()).coerceAtLeast(0f) }
            Box(Modifier.fillMaxSize().then(if (bars != null) Modifier.coverSystemBars(bars) else Modifier)
                .then(accessibility).focusProperties(focusBlock).graphicsLayer {
                val preview = state.preview
                val revealed = state.revealed
                val pageMotion = state.pageMotion
                val sliding = state.slides
                translationX = if (sliding) widthPx * revealed else pageMotion.translation(revealed, widthPx)
                alpha = if (sliding) 1f else pageMotion.alpha(revealed)
                scaleX = if (sliding) 1f else pageMotion.scale(revealed)
                scaleY = scaleX
                shape = RectangleShape
                clip = false
                if (preview > 0f) {
                    val scale = 1f - (1f - PREVIEW_SCALE) * preview
                    scaleX = scale
                    scaleY = scale
                    translationX += (if (state.previewFromLeft) 1f else -1f) * edgeShift * preview
                    shape = RoundedCornerShape(corner * preview)
                    clip = true
                }
                shadowElevation = if (revealed > 0f || preview > 0f) 8.dp.toPx() else 0f
            }.coveredBy(cover).pageBackground(colors.bg)) {
                Box(Modifier.fillMaxSize().then(if (bars != null) Modifier.padding(bars) else Modifier)) {
                    if (built) CompositionLocalProvider(LocalPageBack provides state, LocalPageContentReady provides contentReady) {
                        TraceLifecycle("page")
                        content(state::request)
                    }
                    // A second finger, accessibility action or tap cannot act on a page while it settles.
                    if (active && (state.dragging || state.settling || state.entering > 0f)) {
                        Box(Modifier.fillMaxSize().swallowTouches { true })
                    }
                }
            }
        }
    }
}

/**
 * Pages under this reach the window's edges: their host sits inside the app's system-bar padding, so a page's
 * status and navigation bar areas are its own, drawn by the page (mobile.md §4). [SwipeBackPage] then grows its
 * moving layer over the bars and restores the padding inside it: a fading layer is drawn offscreen and clipped to
 * its bounds, and a page that only overflowed into the bars would leave them to whatever lies beneath until the
 * fade ends (the settings home's cover stayed in the status bar of the page pushed over it).
 */
internal val LocalPageCoversBars = staticCompositionLocalOf { false }

/** The corner a page reaches at the end of a system back preview. */
private val PreviewCorner = 28.dp

/** From this close to the page's left edge, swipe back is the page's even over a horizontal child, in dp. */
private const val EdgeWidth = 24f

/** One in-app swipe back: the page follows the finger and the release decides back or stay. */
private class PageSwipe(private val state: PageBackState, private val width: Float, private val density: Float) : SwipeDrag {
    private var travelled = 0f

    init { state.start() }

    override fun drag(delta: Float) {
        travelled += delta
        state.drag(travelled / width)
    }

    override fun release(velocity: Float) =
        state.release(velocity / width, back = completesBackSwipe(state.amount, velocity / density))

    override fun cancel() = state.cancel()
}

/** Install a page's unsaved/in-flight guard for every way of returning, including the title bar. */
@Composable
internal fun PageLeaveGuard(allowLeave: () -> Boolean) {
    val state = LocalPageBack.current
    val callback = rememberUpdatedState(allowLeave)
    DisposableEffect(state) {
        state?.allowBack = { callback.value() }
        onDispose { state?.allowBack = { true } }
    }
}

/**
 * Over a page: while [blocking], the page's own controls get no touches, yet nothing is consumed,
 * so an ancestor's gesture (the tab swipe) still sees the whole drag. Otherwise touches pass
 * through to the page as usual. Read when a touch lands.
 */
internal fun Modifier.blockTouchesWhen(blocking: () -> Boolean): Modifier = this then BlockTouchesElement(blocking)

private class BlockTouchesElement(val blocking: () -> Boolean) : ModifierNodeElement<BlockTouchesNode>() {
    override fun create() = BlockTouchesNode(blocking)
    override fun update(node: BlockTouchesNode) { node.blocking = blocking }
    override fun equals(other: Any?) = other is BlockTouchesElement && other.blocking === blocking
    override fun hashCode() = blocking.hashCode()
}

private class BlockTouchesNode(var blocking: () -> Boolean) : Modifier.Node(), PointerInputModifierNode {
    override fun onPointerEvent(pointerEvent: PointerEvent, pass: PointerEventPass, bounds: IntSize) = Unit
    override fun onCancelPointerInput() = Unit
    // Sharing lets the page beneath receive the touch; not sharing keeps it on this layer alone.
    override fun sharePointerInputWithSiblings(): Boolean = !blocking()
}

/**
 * Under an active [SwipeBackPage]: while [active], stops siblings beneath (the previous page,
 * including its exposed strip) from receiving hits and consumes subsequent Main-pass events,
 * without adding or removing a layout node on [LocalPageActive] flips.
 */
private fun Modifier.consumeTouchesWhen(active: () -> Boolean): Modifier = this then ConsumeTouchesElement(active)

private class ConsumeTouchesElement(val active: () -> Boolean) : ModifierNodeElement<ConsumeTouchesNode>() {
    override fun create() = ConsumeTouchesNode(active)
    override fun update(node: ConsumeTouchesNode) { node.active = active }
    override fun equals(other: Any?) = other is ConsumeTouchesElement && other.active === active
    override fun hashCode() = active.hashCode()
}

private class ConsumeTouchesNode(var active: () -> Boolean) : Modifier.Node(), PointerInputModifierNode {
    override fun onPointerEvent(pointerEvent: PointerEvent, pass: PointerEventPass, bounds: IntSize) {
        if (pass != PointerEventPass.Main || !active()) return
        val changes = pointerEvent.changes
        if (changes.size == 1 && changes[0].changedToDownIgnoreConsumed()) return
        changes.forEach { it.consume() }
    }
    override fun onCancelPointerInput() = Unit
    override fun sharePointerInputWithSiblings(): Boolean = !active()
}
