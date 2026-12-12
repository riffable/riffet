package riffet.ui.app

import riffet.ui.theme.LocalPageActive
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.compositionLocalOf

/** Activity-owned handlers for the currently visible Android workbench and composer. */
class AndroidShortcutHost {
    private data class Binding(val label: String, val run: () -> Boolean)

    private val bindings = mutableMapOf<AndroidShortcut, MutableList<Binding>>()

    internal fun register(action: AndroidShortcut, label: String, run: () -> Boolean): () -> Unit {
        val binding = Binding(label, run)
        val attached = bindings.getOrPut(action) { mutableListOf() }
        attached.add(binding)
        return { attached.remove(binding) }
    }

    fun label(action: AndroidShortcut): String? = bindings[action]?.lastOrNull()?.label

    fun dispatch(action: AndroidShortcut): Boolean = bindings[action]?.lastOrNull()?.run?.invoke() == true
}

val LocalAndroidShortcutHost = compositionLocalOf<AndroidShortcutHost?> { null }

@Composable
internal fun AndroidShortcutAction(action: AndroidShortcut, label: String, run: () -> Boolean) {
    val host = LocalAndroidShortcutHost.current
    val active = LocalPageActive.current
    val latest = rememberUpdatedState(run)
    DisposableEffect(host, action, label, active) {
        val dispose = host?.takeIf { active }?.register(action, label) { latest.value() }
        onDispose { dispose?.invoke() }
    }
}
