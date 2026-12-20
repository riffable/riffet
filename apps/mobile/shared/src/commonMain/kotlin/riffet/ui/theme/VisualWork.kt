package riffet.ui.theme

import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.withFrameNanos
import androidx.compose.runtime.Stable
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.referentialEqualityPolicy
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.layout
import androidx.compose.ui.unit.constrainHeight
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.snapshots.Snapshot
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.StateFlow
import riffet.contracts.ANDROID_HIDDEN_LIST_REFRESH_MS
import riffet.ui.state.ExecutionTier

// Flips on every push and pop: only its readers recompose, not the whole covered page.
internal val LocalPageActive = compositionLocalOf { true }
// On screen without being active: a tab sliding in or out under the finger. Its glass stays live, so
// the bar over it already blurs the page arriving instead of catching up once the pages settle.
internal val LocalPageInView = compositionLocalOf { false }

/**
 * Per-tab visibility holder: one stable instance per tab whose [State]-backed flags flip in place
 * on the same snapshot as tab selection and scroll state, so observers in effects or draw/pointer
 * callbacks track tab switches without recomposing the page root or waiting for a [SideEffect].
 */
@Stable
internal class PageVisibility(
    private val activeState: State<Boolean>,
    private val inViewState: State<Boolean>,
) {
    constructor(active: Boolean, inView: Boolean) : this(
        activeState = mutableStateOf(active),
        inViewState = mutableStateOf(inView),
    )

    val active: Boolean get() = activeState.value
    val inView: Boolean get() = inViewState.value
}

internal val LocalPageVisibility = compositionLocalOf<PageVisibility?> { null }

// Read in the warmup coroutine, never in composition. Visible work bypasses this signal.
internal val LocalWarmupAllowed = compositionLocalOf<() -> Boolean> { { true } }

// Read outside composition in ScrollSnapshot so tab transitions hold non-critical list churn.
internal val LocalTabSwitching = compositionLocalOf<() -> Boolean> { { false } }

/**
 * Split the first layout of an unseen tab across frames. Once exposed, even during
 * a cancelled swipe, keep the entire tab so hiding it never changes its scroll range.
 */
@Composable
internal fun rememberTabWarmup(steps: Int, immediate: Boolean): Int {
    val visibility = LocalPageVisibility.current
    // Restore with the scroll state so the first measure cannot clamp its saved position.
    var ready by rememberSaveable {
        val initiallyShown = immediate || (visibility != null && Snapshot.withoutReadObservation { visibility.active || visibility.inView })
        mutableIntStateOf(if (initiallyShown) steps else 0)
    }
    if (immediate || ready >= steps) return steps
    val showAll = if (visibility != null) {
        visibility.active || visibility.inView
    } else {
        val active = LocalPageActive.current
        val inView = LocalPageInView.current
        active || inView
    }
    if (showAll) {
        SideEffect { ready = steps }
        return steps
    }
    val allowed = LocalWarmupAllowed.current
    LaunchedEffect(steps, allowed) {
        while (ready < steps) {
            if (!allowed()) snapshotFlow(allowed).first { it }
            withFrameNanos { } // compose-pitfalls: allow finite stepped warmup counter
            if (allowed()) ready++
        }
    }
    return ready.coerceAtMost(steps)
}

/** Measure a quarter of the unseen lazy list at a time. The item provider, keys and
 * scroll anchor stay intact. Remove the extra layout once the viewport is ready. */
@Composable
internal fun Modifier.warmTabViewport(immediate: Boolean): Modifier {
    val steps = 4
    val ready = rememberTabWarmup(steps, immediate)
    if (ready == steps) return this
    return layout { measurable, constraints ->
        val limits = if (!constraints.hasBoundedHeight) constraints else {
            val height = (constraints.maxHeight / steps * ready).coerceAtLeast(1)
            constraints.copy(minHeight = height, maxHeight = height)
        }
        val child = measurable.measure(limits)
        layout(child.width, constraints.constrainHeight(child.height)) { child.place(0, 0) }
    }
}

private val LocalVisualHostResumed = compositionLocalOf<State<Boolean>> { mutableStateOf(true) }

/** Visual loops never own connection, job, or navigation lifetimes. */
@Composable
internal fun RiffetVisualWorkScope(content: @Composable () -> Unit) {
    val resumed = rememberUpdatedState(rememberVisualHostResumed())
    CompositionLocalProvider(LocalVisualHostResumed provides resumed, content = content)
}

/** Timers remain useful with reduced motion; only decorative loops are disabled by that setting. */
@Composable
internal fun visualWorkActive(visible: Boolean = true, decorative: Boolean = false): Boolean {
    // Every read runs on every composition. Short-circuited, a page pushed on top remounted whatever
    // the caller composed after this call (seen on device: transcript images flashed empty).
    val resumed = LocalVisualHostResumed.current
    val pageActive = LocalPageActive.current
    val visibility = LocalPageVisibility.current
    val tabActive = visibility == null || visibility.active
    // Focus often arrives a frame after resume. Observe their combined result and use this
    // window's focus: a dialog can be focused while the workbench behind it is not.
    val window = LocalWindowInfo.current
    val active by remember(resumed, window) { derivedStateOf { resumed.value && window.isWindowFocused } }
    val reduced = rememberReducedMotion()
    return pageActive && tabActive && visible && (!decorative || !reduced) && active
}

@Stable
internal class VisualWorkVisibility {
    var visible by mutableStateOf(false)
        internal set
}

@Composable
internal fun rememberVisualWorkVisibility(): VisualWorkVisibility = remember { VisualWorkVisibility() }

/** Clipped window bounds exclude retained lazy items outside the viewport. No visibility polling. */
internal fun Modifier.visualWorkVisibility(state: VisualWorkVisibility): Modifier = onGloballyPositioned { coordinates ->
    val bounds = coordinates.boundsInWindow()
    state.visible = coordinates.isAttached && bounds.width > 0f && bounds.height > 0f
}

@Composable
internal expect fun rememberVisualHostResumed(): Boolean

/**
 * Collect the session list, or another often-updated flow, read by a page that can sit off screen: a
 * tab beside the shown one, or the tabs under an open conversation. Off screen it takes at most one value per
 * [ANDROID_HIDDEN_LIST_REFRESH_MS]; running conversations update the list several times a second, and every covered
 * reader recomposed and laid itself out for each one. On screen, or sliding into view, it follows every value.
 */
@Composable
internal fun <T> StateFlow<T>.collectAsStateWhileShown(): State<T> {
    val visibility = LocalPageVisibility.current
    if (visibility != null) {
        val isShown = remember(visibility) { { visibility.active || visibility.inView } }
        return collectAsStateWhileStarted(shown = isShown)
    }
    val active = LocalPageActive.current
    val inView = LocalPageInView.current
    val shown = rememberUpdatedState(active || inView)
    val isShown = remember(shown) { { shown.value } }
    return collectAsStateWhileStarted(shown = isShown)
}

/**
 * Keep the last rendered snapshot while the window is stopped. Re-collect the StateFlow on start,
 * even in split screen when the window is visible but not focused. Never gate commands or events.
 */
@Composable
internal fun <T> StateFlow<T>.collectAsStateWhileStarted(shown: Boolean = true): State<T> {
    val state = remember(this) { mutableStateOf(value, referentialEqualityPolicy()) }
    WindowStartedEffect(this, shown) {
        if (shown) {
            collect { state.value = it }
        } else {
            while (true) {
                delay(ANDROID_HIDDEN_LIST_REFRESH_MS.toLong())
                state.value = value
            }
        }
    }
    return state
}

@Composable
internal fun <T> StateFlow<T>.collectAsStateWhileStarted(shown: () -> Boolean): State<T> {
    val state = remember(this) { mutableStateOf(value, referentialEqualityPolicy()) }
    val latestShown = rememberUpdatedState(shown)
    WindowStartedEffect(this, shown = true) {
        snapshotFlow { latestShown.value() }.distinctUntilChanged().collectLatest { visible ->
            if (visible) {
                collect { state.value = it }
            } else {
                while (true) {
                    delay(ANDROID_HIDDEN_LIST_REFRESH_MS.toLong())
                    state.value = value
                }
            }
        }
    }
    return state
}

// Lifecycle events must stop the collector directly. A stopped window may have no next Compose frame.
@Composable
internal expect fun WindowStartedEffect(source: Any, shown: Boolean, block: suspend () -> Unit)

/** Process execution tier supplied by the host; defaults to [ExecutionTier.FOREGROUND] in previews/tests. */
val LocalExecutionTier = compositionLocalOf<StateFlow<ExecutionTier>> { MutableStateFlow(ExecutionTier.FOREGROUND) }

/**
 * Runs [block] only while [enabled] is true and the host is in [ExecutionTier.FOREGROUND].
 * Cancels immediately on [ExecutionTier.BG_GRACE] or deeper, and restarts on returning to front.
 */
@Composable
internal fun InteractiveWorkEffect(
    vararg keys: Any?,
    enabled: Boolean = true,
    block: suspend CoroutineScope.() -> Unit,
) {
    val tierFlow = LocalExecutionTier.current
    val latestBlock = rememberUpdatedState(block)
    LaunchedEffect(tierFlow, enabled, *keys) {
        if (!enabled) return@LaunchedEffect
        tierFlow.map { it.allowInteractiveWork }.distinctUntilChanged().collectLatest { allowed ->
            if (allowed) coroutineScope { latestBlock.value.invoke(this) }
        }
    }
}

/**
 * Runs [block] while [enabled] is true and [ExecutionTier.allowSessionData] holds
 * ([ExecutionTier.FOREGROUND] or [ExecutionTier.BG_GRACE]). Cancels cleanly on [ExecutionTier.BG_WATCH]
 * or [ExecutionTier.BG_DORMANT].
 */
@Composable
internal fun SessionDataEffect(
    vararg keys: Any?,
    enabled: Boolean = true,
    block: suspend CoroutineScope.() -> Unit,
) {
    val tierFlow = LocalExecutionTier.current
    val latestBlock = rememberUpdatedState(block)
    LaunchedEffect(tierFlow, enabled, *keys) {
        if (!enabled) return@LaunchedEffect
        tierFlow.map { it.allowSessionData }.distinctUntilChanged().collectLatest { allowed ->
            if (allowed) coroutineScope { latestBlock.value.invoke(this) }
        }
    }
}
