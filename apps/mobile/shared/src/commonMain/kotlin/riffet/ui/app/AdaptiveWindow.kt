package riffet.ui.app

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.Alignment
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInWindow
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.Constraints
import kotlin.math.roundToInt
import androidx.compose.ui.window.DialogProperties
import riffet.ui.design.AdaptiveSmallWindowHeightThreshold
import riffet.ui.design.AdaptiveTabletMinWidth

/** Physical features are window-relative pixels, independent of density and navigation insets. */
@Immutable
data class RiffetWindowFold(
    val bounds: Rect,
    val vertical: Boolean,
    val separating: Boolean,
    val occluding: Boolean,
    val halfOpened: Boolean,
)

@Immutable
data class RiffetWindowInfo(
    val folds: List<RiffetWindowFold> = emptyList(),
    val inMultiWindow: Boolean = false,
    val physicalKeyboard: Boolean = false,
)

val LocalRiffetWindowInfo = compositionLocalOf { RiffetWindowInfo() }

internal expect fun adaptiveDialogProperties(properties: DialogProperties): DialogProperties

/** Captured in the originating page; an independent modal cannot use its own position as anchor. */
private val LocalAdaptiveModalTarget = compositionLocalOf<Rect?> { null }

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
        val top = insets.calculateTopPadding()
        val origin = with(density) { Offset(left.toPx(), top.toPx()) }
        val width = constraints.maxWidth.toFloat()
        val height = constraints.maxHeight.toFloat()
        val fold = separatingFold(window, origin, width, height)
        val layout = AdaptiveWorkbenchLayout(
            maxWidth, maxHeight, fold,
            maxWidth + left + insets.calculateRightPadding(direction),
            maxHeight + top + insets.calculateBottomPadding(),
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

/** Full-window Popup/Dialog uses zero origin; an embedded viewport measures its page origin. */
@Composable
internal fun AdaptiveModalViewport(
    modifier: Modifier = Modifier,
    fullWindowCoordinates: Boolean = false,
    alignment: Alignment = Alignment.Center,
    content: @Composable BoxScope.() -> Unit,
) {
    var origin by remember { mutableStateOf(Offset.Zero) }
    val window = LocalRiffetWindowInfo.current
    val target = LocalAdaptiveModalTarget.current
    val density = LocalDensity.current
    BoxWithConstraints(modifier.fillMaxSize().trackForFolds(window) { origin = it.positionInWindow() }) {
        val safe = modalSafeBounds(window, if (fullWindowCoordinates) Offset.Zero else origin,
            constraints.maxWidth.toFloat(), constraints.maxHeight.toFloat(), target)
        Box(Modifier.offset(with(density) { safe.left.toDp() }, with(density) { safe.top.toDp() })
            .width(with(density) { safe.width.toDp() }).height(with(density) { safe.height.toDp() })
            .clipToBounds(), contentAlignment = alignment, content = content)
    }
}

/** Constrain the native sheet before its own anchor modifier measures the available height. */
@Composable
internal fun Modifier.adaptiveModalViewport(): Modifier {
    val window = LocalRiffetWindowInfo.current
    // Preserve the native sheet's wrap height and anchor measurement on ordinary phones/Pad.
    // A full-window outer layout is only needed to place a physically separated viewport.
    if (window.folds.none { it.halfOpened && (it.separating || it.occluding) }) return this
    val target = LocalAdaptiveModalTarget.current
    val clipping = remember(window, target) { arrayOfNulls<Rect>(1) }
    return this.drawWithContent {
        val safe = clipping[0]
        if (safe == null) drawContent()
        else clipRect(safe.left, safe.top, safe.right, safe.bottom) { this@drawWithContent.drawContent() }
    }.layout { measurable, constraints ->
        if (separatingFold(window, Offset.Zero, constraints.maxWidth.toFloat(), constraints.maxHeight.toFloat()) == null) {
            clipping[0] = null
            val child = measurable.measure(constraints)
            return@layout layout(child.width, child.height) { child.place(0, 0) }
        }
        val safe = modalSafeBounds(window, Offset.Zero, constraints.maxWidth.toFloat(), constraints.maxHeight.toFloat(), target)
        clipping[0] = safe
        val child = measurable.measure(Constraints(minWidth = 0, minHeight = 0,
            maxWidth = safe.width.roundToInt().coerceAtLeast(0), maxHeight = safe.height.roundToInt().coerceAtLeast(0)))
        layout(constraints.maxWidth, constraints.maxHeight) {
            child.place(safe.left.roundToInt() + (safe.width.roundToInt() - child.width) / 2, safe.top.roundToInt())
        }
    }
}

private fun modalSafeBounds(window: RiffetWindowInfo, origin: Offset, width: Float, height: Float, target: Rect?): Rect {
    val fold = separatingFold(window, origin, width, height) ?: return Rect(0f, 0f, width, height)
    val point = target?.center?.minus(origin)
    return if (fold.vertical && point != null && point.x < fold.bounds.left) Rect(0f, 0f, fold.bounds.left, height)
        else if (fold.vertical && point != null && point.x > fold.bounds.right) Rect(fold.bounds.right, 0f, width, height)
        else if (!fold.vertical && point != null && point.y < fold.bounds.top) Rect(0f, 0f, width, fold.bounds.top)
        else if (!fold.vertical && point != null && point.y > fold.bounds.bottom) Rect(0f, fold.bounds.bottom, width, height)
        else largestSegment(fold, width, height)
}

internal val RiffetWindowInfo.hasSeparatingFold: Boolean get() = folds.any { it.halfOpened && (it.separating || it.occluding) }

/**
 * A layout's window position only matters against a separating fold, so it is tracked only then,
 * and only while its page is active: a covered page slides under the one above it, which would
 * move it every frame and recompose everything inside. It reports once more on becoming active.
 */
@Composable
internal fun Modifier.trackForFolds(window: RiffetWindowInfo, onPositioned: (LayoutCoordinates) -> Unit): Modifier {
    val active = LocalPageActive.current
    val reporting by rememberUpdatedState(active)
    val report by rememberUpdatedState(onPositioned)
    val last = remember { arrayOfNulls<LayoutCoordinates>(1) }
    LaunchedEffect(active) { if (active) last[0]?.takeIf { it.isAttached }?.let(report) }
    return if (window.hasSeparatingFold) onGloballyPositioned { last[0] = it; if (reporting) report(it) } else this
}

internal fun separatingFold(window: RiffetWindowInfo, origin: Offset, width: Float, height: Float): RiffetWindowFold? =
    window.folds.firstNotNullOfOrNull { fold ->
        if (!fold.halfOpened || (!fold.separating && !fold.occluding)) return@firstNotNullOfOrNull null
        val bounds = fold.bounds.translate(-origin)
        // A feature outside this child/window, or lying on its edge, must not create an empty pane.
        val intersects = if (fold.vertical) bounds.left > 0f && bounds.right < width && bounds.bottom > 0f && bounds.top < height
            else bounds.top > 0f && bounds.bottom < height && bounds.right > 0f && bounds.left < width
        if (intersects) fold.copy(bounds = bounds) else null
    }

internal fun largestSegment(fold: RiffetWindowFold, width: Float, height: Float): Rect =
    if (fold.vertical) {
        if (fold.bounds.left >= width - fold.bounds.right) Rect(0f, 0f, fold.bounds.left, height)
        else Rect(fold.bounds.right, 0f, width, height)
    } else {
        if (fold.bounds.top >= height - fold.bounds.bottom) Rect(0f, 0f, width, fold.bounds.top)
        else Rect(0f, fold.bounds.bottom, width, height)
    }
