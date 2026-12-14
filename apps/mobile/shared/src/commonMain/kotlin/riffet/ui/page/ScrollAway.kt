package riffet.ui.page

import riffet.ui.theme.LocalPageActive
import androidx.compose.animation.core.Animatable
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.ime
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.layout.findRootCoordinates
import androidx.compose.ui.layout.onPlaced
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import kotlin.math.roundToInt
import kotlin.math.sign
import kotlinx.coroutines.flow.collectLatest
import riffet.ui.theme.LocalRiffetMotion

/**
 * The bottom chrome that makes way for reading (mobile.md §1.1): the tab bar and a conversation's composer leave by
 * the bottom edge as one block while the reader's drags and flings carry the content forward (the finger going up),
 * and come back on a scroll the other way, when the tabs move, and whenever a page pins them (a question or a
 * blockage waiting above the composer).
 *
 * Only the reader's own scrolls reach a [NestedScrollConnection]: a list the app moves (a stream it follows, a jump
 * to a turn) leaves the chrome where it is.
 */
@Stable
internal class ScrollAway : NestedScrollConnection {
    private var away by mutableStateOf(false)
    private val pins = mutableStateMapOf<Any, Unit>()
    private val slots = mutableStateListOf<ScrollAwaySlot>()
    /** The distance a scroll keeps one way before the chrome turns, so a finger's wobble while reading moves nothing. */
    internal var turn = 0f
    internal var keyboardUp: () -> Boolean = { false }
    private var run = 0f

    /** 0 in place, 1 off the bottom edge. */
    internal val progress = Animatable(0f)

    val hidden: Boolean get() = away && pins.isEmpty()

    fun show() {
        away = false
        run = 0f
    }

    /** While [pinned] the chrome stays; pinning also undoes an earlier scroll away, so letting go never hides it. */
    fun pin(key: Any, pinned: Boolean) {
        if (pinned) {
            show()
            pins[key] = Unit
        } else pins.remove(key)
    }

    internal fun register(slot: ScrollAwaySlot) { slots += slot }
    internal fun unregister(slot: ScrollAwaySlot) { slots -= slot }

    /**
     * How far [slot] is moved now. Everything moves by the tallest active part's height above the bottom edge, so a
     * composer and the bar under it travel together; never less than the slot's own, so it always clears the edge.
     */
    internal fun offset(slot: ScrollAwaySlot): Float {
        val value = progress.value
        if (value == 0f) return 0f
        var reach = slot.reach
        for (other in slots) if (other.active && other.reach > reach) reach = other.reach
        return value * reach
    }

    /** Reaching an end of the content brings nothing back: the reader scrolls back when they want the chrome. */
    override fun onPostScroll(consumed: Offset, available: Offset, source: NestedScrollSource): Offset {
        if (consumed.y == 0f) return Offset.Zero
        if (consumed.y.sign != run.sign) run = 0f
        run += consumed.y
        if (run >= turn) show()
        else if (run <= -turn && !keyboardUp()) {
            away = true
            run = 0f
        }
        return Offset.Zero
    }
}

/** One part that moves with a [ScrollAway]: its height above the window's bottom edge, while its page is the one shown. */
@Stable
internal class ScrollAwaySlot {
    var reach by mutableIntStateOf(0)
    var active by mutableStateOf(true)
}

/** The tab shell's (or a page's own) [ScrollAway]; the pages' scaffolds feed it their bodies' scrolls. */
internal val LocalScrollAway = compositionLocalOf<ScrollAway?> { null }

/** A body that feeds nothing. */
internal object NoScrollAway : NestedScrollConnection

@Composable
internal fun rememberScrollAway(): ScrollAway {
    val chrome = remember { ScrollAway() }
    val density = LocalDensity.current
    val ime = WindowInsets.ime
    chrome.turn = with(density) { ScrollAwayTurn.toPx() }
    chrome.keyboardUp = { ime.getBottom(density) > 0 }
    // The bar's own travel when a page is pushed over it; the platform's duration scale snaps it under reduced motion.
    val spec = LocalRiffetMotion.current.spatialFraction()
    LaunchedEffect(chrome) {
        snapshotFlow { chrome.hidden }.collectLatest { hidden -> chrome.progress.animateTo(if (hidden) 1f else 0f, spec) }
    }
    return chrome
}

/** About a line of text: a deliberate scroll, not the drift of a finger resting on the page. */
private val ScrollAwayTurn = 24.dp

/**
 * This part leaves with [chrome]. Its page's [LocalPageActive] decides whether its height sets the block's travel;
 * with [enabled] false (a tabletop dock under the hinge) it stays put.
 */
@Composable
internal fun Modifier.scrollsAway(chrome: ScrollAway, enabled: Boolean = true): Modifier {
    val slot = remember { ScrollAwaySlot() }
    val active = LocalPageActive.current && enabled
    SideEffect { slot.active = active }
    val on by rememberUpdatedState(enabled)
    DisposableEffect(chrome) {
        chrome.register(slot)
        onDispose { chrome.unregister(slot) }
    }
    return onPlaced { coordinates ->
        val root = coordinates.findRootCoordinates()
        slot.reach = (root.size.height - coordinates.positionInRoot().y).roundToInt().coerceAtLeast(0)
    }.graphicsLayer { translationY = if (on) chrome.offset(slot) else 0f }
}

/** A control resting on the chrome's top edge (jump to latest) that drops by [height] px as the chrome leaves. */
internal fun Modifier.dropsWithScrollAway(chrome: ScrollAway, height: Density.() -> Float): Modifier =
    graphicsLayer { translationY = chrome.progress.value.takeIf { it > 0f }?.let { it * height().coerceAtLeast(0f) } ?: 0f }
