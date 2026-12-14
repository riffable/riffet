package riffet.ui.page

import riffet.ui.design.AdaptiveSmallWindowHeightThreshold
import riffet.ui.design.AdaptiveTabletMinWidth
import riffet.ui.design.LocalAdaptiveModalTarget
import riffet.ui.design.LocalRiffetWindowInfo
import riffet.ui.design.RiffetWindowFold
import riffet.ui.design.separatingFold
import riffet.ui.design.trackForFolds
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.unit.Dp

@Immutable
internal data class AdaptiveWorkbenchLayout(
    val width: Dp,
    val height: Dp,
    val fold: RiffetWindowFold?,
    val windowWidth: Dp = width,
    val windowHeight: Dp = height,
) {
    val book get() = fold?.takeIf { it.vertical }
    val tabletop get() = fold?.takeUnless { it.vertical }
    val small get() = fold == null && windowWidth < AdaptiveTabletMinWidth && windowHeight < AdaptiveSmallWindowHeightThreshold
    val tablet get() = book != null || windowWidth >= AdaptiveTabletMinWidth
}

internal val LocalAdaptiveWorkbenchLayout = compositionLocalOf<AdaptiveWorkbenchLayout?> { null }
internal val LocalWorkbenchInsets = compositionLocalOf { PaddingValues() }

/** Keep a full window viewport. Its panes clip their own contents at the half-open hinge. */
@Composable
internal fun AdaptiveWorkbench(content: @Composable (AdaptiveWorkbenchLayout) -> Unit) {
    val window = LocalRiffetWindowInfo.current
    val insets = LocalWorkbenchInsets.current
    val direction = LocalLayoutDirection.current
    val density = LocalDensity.current
    BoxWithConstraints(Modifier.fillMaxSize()) {
        // The workbench is the scaffold's body. Use the same insets as its parent padding
        // before measuring either screen segment.
        val left = insets.calculateLeftPadding(direction)
        val top = insets.calculateTopPadding() // compose-pitfalls: allow static LocalWorkbenchInsets, not ChromeInsets
        val origin = with(density) { Offset(left.toPx(), top.toPx()) }
        val width = constraints.maxWidth.toFloat()
        val height = constraints.maxHeight.toFloat()
        val fold = separatingFold(window, origin, width, height)
        val layout = AdaptiveWorkbenchLayout(
            maxWidth, maxHeight, fold,
            maxWidth + left + insets.calculateRightPadding(direction),
            maxHeight + top + insets.calculateBottomPadding(), // compose-pitfalls: allow static LocalWorkbenchInsets, not ChromeInsets
        )
        if (riffet.ui.state.lifecycleTraceEnabled()) LaunchedEffect(layout) {
            riffet.ui.state.lifecycleTrace("workbench ${layout.width} x ${layout.height}; tablet=${layout.tablet}; fold=${layout.fold?.bounds}")
        }
        val main = when {
            fold == null -> Rect(0f, 0f, width, height)
            fold.vertical -> Rect(fold.bounds.right, 0f, width, height)
            else -> Rect(0f, 0f, width, fold.bounds.top)
        }
        CompositionLocalProvider(
            LocalAdaptiveWorkbenchLayout provides layout,
            LocalAdaptiveModalTarget provides main.translate(origin),
        ) { content(layout) }
    }
}

@Composable
internal fun AdaptivePaneContent(
    modifier: Modifier,
    /**
     * Cut what is drawn at the pane's edge: a pane beside a hinge. A whole window leaves it off, so pages still draw
     * under the system bars (`coverSystemBars`) as they do in the connected workbench.
     */
    clip: Boolean = true,
    content: @Composable () -> Unit,
) {
    var bounds by remember { mutableStateOf<Rect?>(null) }
    val window = LocalRiffetWindowInfo.current
    // The same node either way (a posture change only flips the flag), so the chain keeps its structure.
    Box(modifier.trackForFolds(window) { bounds = it.boundsInWindow() }.graphicsLayer { this.clip = clip }) {
        CompositionLocalProvider(LocalAdaptiveModalTarget provides (bounds ?: LocalAdaptiveModalTarget.current), content = content)
    }
}

/** The tabletop composer's sheets open on its own half of the screen. */
@Composable
internal fun TabletopInputModal(content: @Composable () -> Unit) {
    val layout = LocalAdaptiveWorkbenchLayout.current
    val hinge = layout?.tabletop
    val main = LocalAdaptiveModalTarget.current
    val target = if (layout != null && hinge != null && main != null) with(LocalDensity.current) {
        Rect(main.left, main.top + hinge.bounds.bottom, main.right, main.top + layout.height.toPx())
    } else main
    CompositionLocalProvider(LocalAdaptiveModalTarget provides target, content = content)
}

@Immutable
internal data class TabletPanes(val sidebarDocked: Boolean, val detailsDocked: Boolean, val canDockDetails: Boolean)

internal val LocalTabletPanes = compositionLocalOf<TabletPanes?> { null }
internal val LocalTabletSettingsDismiss = compositionLocalOf<(() -> Unit)?> { null }
