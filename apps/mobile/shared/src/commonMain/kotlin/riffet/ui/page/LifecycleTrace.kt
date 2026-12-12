package riffet.ui.page

import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.currentCompositeKeyHash
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithContent
import riffet.ui.state.lifecycleTrace
import riffet.ui.state.lifecycleTraceEnabled

/**
 * Logs this point of the composition being created and disposed, when lifecycle tracing is on
 * (see [lifecycleTraceEnabled]). A `-` then `+` for the same tag while nothing left the screen
 * means the subtree remounted instead of recomposing: its remembered state and images restart.
 */
@Composable
internal fun TraceLifecycle(tag: String) {
    if (!lifecycleTraceEnabled()) return
    val id = currentCompositeKeyHash.toUInt().toString(16)
    DisposableEffect(Unit) {
        lifecycleTrace("+ $tag #$id")
        onDispose { lifecycleTrace("- $tag #$id") }
    }
}

/** Distinguish a newly composed layout from the first draw recorded for that layout. */
@Composable
internal fun Modifier.traceFirstDraw(label: String): Modifier {
    if (!lifecycleTraceEnabled()) return this
    val seen = remember(label) { booleanArrayOf(false) }
    return drawWithContent {
        drawContent()
        if (!seen[0]) {
            seen[0] = true
            lifecycleTrace("draw $label")
        }
    }
}
