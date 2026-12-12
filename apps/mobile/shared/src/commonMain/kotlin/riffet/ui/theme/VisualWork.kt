package riffet.ui.theme

import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.referentialEqualityPolicy
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalWindowInfo
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.StateFlow
import riffet.contracts.ANDROID_HIDDEN_LIST_REFRESH_MS

// Flips on every push and pop: only its readers recompose, not the whole covered page.
internal val LocalPageActive = compositionLocalOf { true }
// On screen without being active: a tab sliding in or out under the finger. Its glass stays live, so
// the bar over it already blurs the page arriving instead of catching up once the pages settle.
internal val LocalPageInView = compositionLocalOf { false }

private val LocalVisualHostResumed = staticCompositionLocalOf { true }

/** Visual loops never own connection, job, or navigation lifetimes. */
@Composable
internal fun RiffetVisualWorkScope(content: @Composable () -> Unit) {
    CompositionLocalProvider(LocalVisualHostResumed provides rememberVisualHostResumed(), content = content)
}

/** Timers remain useful with reduced motion; only decorative loops are disabled by that setting. */
@Composable
internal fun visualWorkActive(visible: Boolean = true, decorative: Boolean = false): Boolean {
    // Every read runs on every composition. Short-circuited, a page pushed on top remounted whatever
    // the caller composed after this call (seen on device: transcript images flashed empty).
    val resumed = LocalVisualHostResumed.current
    val pageActive = LocalPageActive.current
    val focused = LocalWindowInfo.current.isWindowFocused
    val reduced = rememberReducedMotion()
    return resumed && pageActive && focused && visible && (!decorative || !reduced)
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
 * [collectAsState] for the session list, or another often-updated flow, read by a page that can sit off screen: a
 * tab beside the shown one, or the tabs under an open conversation. Off screen it takes at most one value per
 * [ANDROID_HIDDEN_LIST_REFRESH_MS]; running conversations update the list several times a second, and every covered
 * reader recomposed and laid itself out for each one. On screen, or sliding into view, it follows every value.
 */
@Composable
internal fun <T> StateFlow<T>.collectAsStateWhileShown(): State<T> {
    val active = LocalPageActive.current
    val inView = LocalPageInView.current
    val shown = active || inView
    val state = remember(this) { mutableStateOf(value, referentialEqualityPolicy()) }
    LaunchedEffect(this, shown) {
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
