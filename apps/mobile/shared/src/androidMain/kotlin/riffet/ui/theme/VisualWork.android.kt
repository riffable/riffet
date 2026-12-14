package riffet.ui.theme

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.findViewTreeLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle

@Composable
internal actual fun rememberVisualHostResumed(): Boolean {
    val lifecycle = LocalView.current.findViewTreeLifecycleOwner()?.lifecycle
    var resumed by remember(lifecycle) { mutableStateOf(lifecycle?.currentState?.isAtLeast(Lifecycle.State.RESUMED) ?: true) }
    DisposableEffect(lifecycle) {
        val observer = LifecycleEventObserver { _, _ -> resumed = lifecycle?.currentState?.isAtLeast(Lifecycle.State.RESUMED) ?: true }
        lifecycle?.addObserver(observer)
        onDispose { lifecycle?.removeObserver(observer) }
    }
    return resumed
}

@Composable
internal actual fun WindowStartedEffect(source: Any, shown: Boolean, block: suspend () -> Unit) {
    val lifecycle = LocalView.current.findViewTreeLifecycleOwner()?.lifecycle
    LaunchedEffect(lifecycle, source, shown) {
        if (lifecycle == null) block() else lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) { block() }
    }
}
