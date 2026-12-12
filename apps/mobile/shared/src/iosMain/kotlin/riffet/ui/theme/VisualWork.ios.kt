package riffet.ui.theme

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect

// The shipped iOS UI is SwiftUI; shared Compose consumers retain their window/page gates.
@Composable
internal actual fun rememberVisualHostResumed(): Boolean = true

@Composable
internal actual fun WindowStartedEffect(source: Any, shown: Boolean, block: suspend () -> Unit) {
    LaunchedEffect(source, shown) { block() }
}
