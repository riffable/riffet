package riffet.ui.composer

import riffet.ui.gesture.swallowTouches
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.MutableTransitionState
import androidx.compose.foundation.layout.Box
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.clearAndSetSemantics
import riffet.ui.theme.LocalRiffetMotion

/**
 * A block that opens in place while [value] is non-null and closes when it goes null, instead of
 * mounting and unmounting in one frame. The last non-null value is kept for the closing animation,
 * so the block shrinks with its content rather than emptying first. Touches are swallowed until
 * the opening animation settles and again while closing, so an arriving block cannot catch stray
 * taps mid-expansion; while closing it is also hidden from accessibility, since its values and
 * callbacks are stale.
 */
@Composable
internal fun <T : Any> Reveal(value: T?, modifier: Modifier = Modifier, onEnteredChanged: ((Boolean) -> Unit)? = null, content: @Composable (T) -> Unit) {
    val motion = LocalRiffetMotion.current
    val closing = value == null
    val transition = remember { MutableTransitionState(!closing) }
    transition.targetState = !closing
    val notifyEntered by rememberUpdatedState(onEnteredChanged)
    val entered = transition.isIdle && transition.currentState && !closing
    val enteredState = rememberUpdatedState(entered)
    LaunchedEffect(entered) { notifyEntered?.invoke(entered) }
    AnimatedVisibility(visibleState = transition, modifier = modifier, enter = motion.expandIn(), exit = motion.collapseOut()) {
        // Exit content owns the retained value. Release its callbacks as soon as the exit finishes.
        val last = remember { arrayOfNulls<Any>(1) }
        if (value != null) last[0] = value
        val inert = Modifier
            .swallowTouches { !enteredState.value }
            .then(if (closing) Modifier.clearAndSetSemantics {} else Modifier)
        Box(inert) {
            @Suppress("UNCHECKED_CAST")
            (last[0] as T?)?.let { content(it) }
        }
    }
}
