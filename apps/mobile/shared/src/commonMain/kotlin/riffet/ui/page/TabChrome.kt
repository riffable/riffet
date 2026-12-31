package riffet.ui.page

import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.State
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import riffet.ui.theme.LocalPageActive
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.offset
import kotlin.math.roundToInt
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.keyboardUnfoldSpan
import riffet.ui.design.tabBarGap
import riffet.ui.design.tabBarPanelHeight
import riffet.ui.design.tabDockBottomPadding
import riffet.ui.design.tabDockInset

/**
 * Pages pushed inside a tab (a settings section, say) report here, so the bar shows on the three
 * roots only. The workbench's own pages and the session already cover the bar; this is the one rule
 * for the rest, kept by [PageHost] rather than by each page.
 */
@Stable
internal class TabChrome {
    var pushed by mutableStateOf(0)
        internal set

    /** Full-screen modal stages inside a tab root (e.g. Member pure-voice stage) that hide the bottom tab bar. */
    var hiddenByStage by mutableStateOf(0)
        internal set

    val barHidden: Boolean get() = pushed > 0 || hiddenByStage > 0

    /** Bumped when the current tab is tapped again: its root list scrolls back to the top. */
    var reselected by mutableStateOf(0)
        internal set

    /** How far the bar has opened over a docked composer: 0 folded beside it, 1 open. Read while drawing. */
    var dockOpen: State<Float>? = null
        internal set
}

/** Hides the phone bottom tab bar smoothly while the enclosing active stage is shown. */
@Composable
internal fun HideTabBarWhileShown() {
    val chrome = LocalTabChrome.current ?: return
    val active = LocalPageActive.current
    DisposableEffect(chrome, active) {
        if (!active) return@DisposableEffect onDispose {}
        chrome.hiddenByStage += 1
        onDispose { chrome.hiddenByStage = (chrome.hiddenByStage - 1).coerceAtLeast(0) }
    }
}

internal val LocalTabChrome = staticCompositionLocalOf<TabChrome?> { null }
internal val LocalTabContentBottomPadding = compositionLocalOf { 0.dp }

/** The room a tab's composer leaves at its start for the folded bar; zero where the bar is not docked beside it. */
internal val LocalTabDockInset = compositionLocalOf { 0.dp }

/**
 * The 团队 tab's dock (mobile.md §1.1): the composer card runs on down behind the bar, whose icons then sit on it.
 * [hang] is how far, in px, read while laying out: the bar's height, less what the keyboard has risen past.
 */
@Stable
internal class TabDockMerge(
    val hang: androidx.compose.ui.unit.Density.() -> Int,
    /** The card's lower corners: concentric with the selected tab's face, which sits `TabBarFaceInset` inside them. */
    val lowerRadius: androidx.compose.ui.unit.Dp,
) {
    /** The merged card's outline: the composer's corners on top, [lowerRadius] below. */
    fun shape(radius: androidx.compose.ui.unit.Dp) = RoundedCornerShape(topStart = radius, topEnd = radius, bottomStart = lowerRadius, bottomEnd = lowerRadius)
}

internal val LocalTabDockMerge = compositionLocalOf<TabDockMerge?> { null }

/**
 * A card in a merged dock, laid out as if it ended on the bar's top edge while measured [TabDockMerge.hang] taller.
 * Goes before the card's clip and fill; [dockHangSurface] goes after them.
 */
internal fun Modifier.dockHangRoom(merge: TabDockMerge?): Modifier = if (merge == null) this else layout { measurable, constraints ->
    val hang = with(merge) { hang() }
    val placeable = measurable.measure(constraints.copy(maxHeight = if (constraints.hasBoundedHeight) constraints.maxHeight + hang else constraints.maxHeight))
    layout(placeable.width, (placeable.height - hang).coerceAtLeast(0)) { placeable.place(0, 0) }
}

/** The card's fill runs on down behind the bar by the hang; its content keeps its own height. */
internal fun Modifier.dockHangSurface(merge: TabDockMerge?): Modifier = if (merge == null) this else layout { measurable, constraints ->
    val hang = with(merge) { hang() }
    val placeable = measurable.measure(constraints.offset(vertical = -hang))
    layout(placeable.width, placeable.height + hang) { placeable.place(0, 0) }
}

/**
 * A tab whose page ends in a session composer: the bar folds to a disc and the resting composer
 * takes the rest of its line, so the two no longer stack. The page keeps these values while it
 * leaves, so nothing in it moves during the tab transition.
 */
@Composable
internal fun TabComposerDock(enabled: Boolean, merged: Boolean = false, content: @Composable () -> Unit) {
    val metrics = LocalInterfaceStyle.current.metrics
    if (merged) {
        // The composer stands on the bar's line, the bar under it: the page's room is the bar's, as on any tab.
        val ime = WindowInsets.ime
        // The card ends with the bar's panel, so the selected tab's face is as far from its lower edge as from its sides,
        // and the card stands as far above the gesture bar as the floating bar does.
        val panel = metrics.tabBarPanelHeight
        val gap = metrics.tabBarGap
        val merge = remember(ime, panel, gap) {
            TabDockMerge(
                hang = {
                    // The bar stands on the window's bottom edge, gesture area included, as the keyboard does.
                    val rise = ime.getBottom(this)
                    // The card's lower edge stays put until the keyboard reaches it, then rides the keyboard's top.
                    (panel.roundToPx() + gap.roundToPx() - rise).coerceIn(0, panel.roundToPx())
                },
                // The face's radius (half its height) plus its inset: half the panel.
                lowerRadius = panel / 2,
            )
        }
        CompositionLocalProvider(LocalTabDockMerge provides if (enabled) merge else null, LocalTabDockInset provides 0.dp, content = content)
        return
    }
    CompositionLocalProvider(
        LocalTabContentBottomPadding provides if (enabled) metrics.tabDockBottomPadding else LocalTabContentBottomPadding.current,
        LocalTabDockInset provides if (enabled) metrics.tabDockInset else 0.dp,
        content = content,
    )
}

/**
 * The composer card beside the folded bar. The room is given up as the keyboard carries the card
 * clear of the disc, so the card is full width while writing; it fades while the bar is open over it.
 */
@Composable
internal fun Modifier.besideTabDock(): Modifier {
    val inset = LocalTabDockInset.current
    val chrome = LocalTabChrome.current
    val ime = WindowInsets.ime
    val bars = WindowInsets.navigationBars
    val unfoldSpan = with(LocalDensity.current) { LocalInterfaceStyle.current.metrics.keyboardUnfoldSpan.toPx() }
    return graphicsLayer { alpha = if (inset > 0.dp) 1f - (chrome?.dockOpen?.value ?: 0f) else 1f }
        .layout { measurable, constraints ->
            val full = inset.roundToPx()
            // The card rises with the keyboard; it starts to widen once it is above the disc.
            val rise = (ime.getBottom(this) - bars.getBottom(this)).coerceAtLeast(0)
            val clear = (unfoldSpan / 2f).coerceAtLeast(1f)
            val start = (full * (1f - ((rise - clear) / clear).coerceIn(0f, 1f))).roundToInt()
            val placeable = measurable.measure(constraints.offset(horizontal = -start))
            layout(placeable.width + start, placeable.height) { placeable.placeRelative(start, 0) }
        }
}
