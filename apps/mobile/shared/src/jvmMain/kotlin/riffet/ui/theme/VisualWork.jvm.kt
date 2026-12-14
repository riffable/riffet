package riffet.ui.theme

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect

// The JVM target is an offscreen verification host. Window focus still gates each consumer.
@Composable
internal actual fun rememberVisualHostResumed(): Boolean = true

@Composable
internal actual fun WindowStartedEffect(source: Any, shown: Boolean, block: suspend () -> Unit) {
    LaunchedEffect(source, shown) { block() }
}
