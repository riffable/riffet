package riffet.ui.app

import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.ime
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.runtime.State
import androidx.compose.runtime.remember
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.first
import riffet.ui.state.traced
import riffet.ui.theme.rememberVisualHostResumed

/** Only an attached, focused window can admit deferred work. Never consume input. */
@Composable
fun Modifier.tempoFrames(
    tempo: Tempo?,
    ready: State<Boolean>,
    navigation: RiffetNavigation,
    load: TempoLoad,
): Modifier {
    if (tempo == null) {
        LaunchedEffect(load) {
            withFrameNanos { } // compose-pitfalls: allow one-frame yield before enabling enhanced visual capabilities
            load.markMainFlowSettled()
        }
        return this
    }
    DisposableEffect(tempo, load) {
        tempo.work.window = load
        onDispose { if (tempo.work.window === load) tempo.work.window = null }
    }
    val scope = rememberCoroutineScope()
    // Includes inertial scroll after ACTION_UP. Do not consume any of the delta.
    val scroll = remember(load, scope) {
        object : NestedScrollConnection {
            override fun onPreScroll(available: Offset, source: NestedScrollSource): Offset {
                if (available != Offset.Zero) load.scrolling(scope)
                return Offset.Zero
            }
        }
    }
    val window = LocalWindowInfo.current
    val resumed = rememberVisualHostResumed()
    val ime = WindowInsets.ime
    val density = LocalDensity.current
    val drawn = remember(tempo) { CompletableDeferred<Unit>() }
    LaunchedEffect(tempo, resumed, window, ime, density, navigation, load) {
        if (!resumed) return@LaunchedEffect
        drawn.await()
        tempo.contentDrawn()
        fun available() = window.isWindowFocused && !load.busy
        fun quiet() = !navigation.drawerOpen && !navigation.detailsOpen && ime.getBottom(density) == 0
        if (!load.capabilities.mainFlowSettled) {
            snapshotFlow { available() }.first { it }
            withFrameNanos { } // compose-pitfalls: allow one-frame yield before enabling post-main-flow visual capabilities
            load.markMainFlowSettled()
        }
        while (true) {
            snapshotFlow { tempo.pending && available() && tempo.next(quiet()) != null }.first { it }
            withFrameNanos { } // compose-pitfalls: allow gated by snapshotFlow; sleeps at 0 Hz when idle
            if (available()) tempo.onFrame(quiet())
        }
    }
    // Observe readiness in draw. Publishing the cached list must not also change
    // the root modifier and recompose the entire app just to start deferred work.
    return remember(this, ready, drawn, scroll) {
        var firstDraw = true
        nestedScroll(scroll).drawWithContent {
            drawContent()
            if (firstDraw) {
                traced("riffet.tempo.WORKBENCH_DRAW") { firstDraw = false }
            }
            if (!drawn.isCompleted && ready.value) drawn.complete(Unit)
        }
    }
}
