package riffet.ui.app

import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.ime
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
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
import riffet.ui.theme.rememberVisualHostResumed

/** Only an attached, focused window can admit deferred work. Never consume input. */
@Composable
fun Modifier.tempoFrames(
    tempo: Tempo?,
    ready: State<Boolean>,
    navigation: RiffetNavigation,
    touching: State<Boolean>,
): Modifier {
    if (tempo == null) return this
    val window = LocalWindowInfo.current
    val resumed = rememberVisualHostResumed()
    val ime = WindowInsets.ime
    val density = LocalDensity.current
    val drawn = remember(tempo) { CompletableDeferred<Unit>() }
    LaunchedEffect(tempo, resumed, window, ime, density, navigation, touching) {
        if (!resumed) return@LaunchedEffect
        drawn.await()
        tempo.contentDrawn()
        fun available() = window.isWindowFocused && !touching.value
        fun quiet() = !navigation.drawerOpen && !navigation.detailsOpen && ime.getBottom(density) == 0
        while (true) {
            snapshotFlow { tempo.pending && available() && tempo.next(quiet()) != null }.first { it }
            withFrameNanos { }
            if (available()) tempo.onFrame(quiet())
        }
    }
    // Observe readiness in draw. Publishing the cached list must not also change
    // the root modifier and recompose the entire app just to start deferred work.
    return remember(this, ready, drawn) {
        drawWithContent {
            drawContent()
            if (!drawn.isCompleted && ready.value) drawn.complete(Unit)
        }
    }
}
