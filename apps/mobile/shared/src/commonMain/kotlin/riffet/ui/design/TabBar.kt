package riffet.ui.design

import androidx.compose.ui.graphics.CompositingStrategy
import riffet.ui.theme.LocalRiffetMotion
import riffet.ui.theme.animatePremultipliedColorAsState
import androidx.compose.foundation.border
import androidx.compose.foundation.background
import androidx.compose.foundation.indication
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import riffet.ui.icons.Icon
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.util.lerp
import kotlin.math.roundToInt
import kotlin.math.abs
import riffet.ui.theme.LocalAppearanceResources
import riffet.ui.theme.LocalRiffetColors

/** One destination of a [RiffetTabBar]. */
@Immutable
internal data class TabBarItem(val icon: ImageVector, val selectedIcon: ImageVector, val label: String, val badge: Int = 0, val dot: Boolean = false)

/** The bar's visible height, and its gap to the page's bottom edge. */
internal val DesignMetrics.tabBarPanelHeight: Dp get() = maxOf(56.dp, controlHeight)
internal val DesignMetrics.tabBarGap: Dp get() = maxOf(10.dp, tabBarBottomInset)

/** The folded bar: a disc as tall as the resting composer it sits beside. */
internal val DesignMetrics.tabDockSize: Dp get() = inputMinHeight

/** The room a docked composer leaves at its start for the folded bar. */
internal val DesignMetrics.tabDockInset: Dp get() = tabDockSize + controlInset * 2 / 3

/**
 * The first stretch of the keyboard's rise, over which a docked composer opens its tools and widens
 * past the folded bar: both are done by the time it has cleared the disc by its own height.
 */
internal val DesignMetrics.keyboardUnfoldSpan: Dp get() = tabDockInset * 9 / 5

/** A session composer's own gap to the page's bottom edge. */
internal val DesignMetrics.composerBottomGap: Dp get() = maxOf(12.dp, tabBarBottomInset)

/** What a page keeps under a docked composer, so the resting composer and the bar share one centre line. */
internal val DesignMetrics.tabDockBottomPadding: Dp
    get() = (tabBarGap + (tabBarPanelHeight - tabDockSize) / 2 - composerBottomGap).coerceAtLeast(0.dp)

/** Row widths written by outer Measure and interpolated by merge() in Placement/Draw without re-measuring. */
private class BarGeometry {
    var fullWidth = 0
    var mergedWidth = 0
    fun activeFull(merge: Float): Float = lerp(fullWidth.toFloat(), mergedWidth.toFloat(), merge)
}

/**
 * Destination hit regions fill the bar; selected faces stay at icon scale.
 *
 * Beside a docked composer the bar folds to its current destination: one disc at the page's start
 * edge, on the composer's line. [fold] runs from 0 (whole) to 1 (folded) and is read while laying
 * out and drawing only; [folded] is where it is heading. Tapping the folded disc calls [onUnfold].
 */
@Composable
internal fun RiffetTabBar(
    items: List<TabBarItem>,
    selected: Int,
    onSelect: (Int) -> Unit,
    modifier: Modifier = Modifier,
    onReselect: () -> Unit = {},
    folded: Boolean = false,
    fold: () -> Float = { 0f },
    onUnfold: () -> Unit = {},
    /** Where the selection stands, in items, while the pages behind the bar move; null springs to [selected]. */
    position: (() -> Float)? = null,
    /**
     * How far the bar has become the lower half of the page's composer card (the 团队 tab's dock, mobile.md §1.1):
     * 0 its own island, 1 bare icons over the card, as wide as the card. Read while laying out and drawing only.
     */
    merge: () -> Float = { 0f },
    /** The underlying tab page's surface tone for the bottom scrim fade (e.g. groupedPage on Settings). */
    scrimColor: androidx.compose.ui.graphics.Color = surfaces.page,
) {
    val style = LocalInterfaceStyle.current
    val recipe = style.components.navigation
    val metrics = style.metrics
    val motion = LocalRiffetMotion.current
    val s = surfaces
    val colors = LocalRiffetColors.current
    val resources = LocalAppearanceResources.current
    val hasWallpaper = resources?.background != null && resources.effective.background != null
    val backdropEnabled = materialBackdropEnabled
    val refractive = materialIsRefractive
    val gesture = with(LocalDensity.current) { WindowInsets.navigationBars.getBottom(this).toFloat() }
    // The island's geometry is the same under every material; SOLID only swaps blur for a plain fill.
    val panelShape = RoundedCornerShape(50)
    val geometry = remember { BarGeometry() }
    val pill: () -> Float = if (position != null) position else {
        val spring = animateFloatAsState(selected.toFloat(), motion.spatialFraction(), label = "tabPill")
        remember(spring) { { spring.value } }
    }
    // Keep the selection pill translucent over live backdrop materials so blur and refraction show through.
    val faceBase = when {
        !backdropEnabled -> s.selected
        else -> s.selected.copy(alpha = 0.72f)
    }
    // Folded, the disc itself says where you are; the face would only repeat its outline.
    val face = animatePremultipliedColorAsState(if (folded) faceBase.copy(alpha = 0f) else faceBase, motion.effects(), label = "tabFace")
    // What the folded disc hides: the other destinations' counts.
    val elsewhere = items.sumOf { it.badge } - (items.getOrNull(selected)?.badge ?: 0)
    Layout(
        content = {
            TabBarBackdrop(
                panelShape = panelShape,
                merge = merge,
                color = when {
                    recipe.cardSurface -> s.card
                    !backdropEnabled -> s.floating
                    else -> s.navigation
                },
            )
            Box(Modifier
                .clip(panelShape)
                // One face for the whole bar: it travels to the chosen destination purely in Draw phase.
                .drawBehind {
                    val m = merge().coerceIn(0f, 1f)
                    val activeFull = geometry.activeFull(m)
                    if (activeFull <= 0f || items.isEmpty()) return@drawBehind
                    val t = fold().coerceIn(0f, 1f)
                    val slot = activeFull / items.size
                    val faceInset = TabBarFaceInset.dp.toPx()
                    val p = pill()
                    val shift = if (t > 0f) {
                        val leading = slot * p + slot / 2f
                        val centre = if (layoutDirection == LayoutDirection.Rtl) activeFull - leading else leading
                        (centre - size.width / 2f) * t
                    } else 0f
                    val insetOffset = if (t == 0f) (size.width - activeFull) / 2f else 0f
                    val start = slot * p
                    val x = insetOffset + (if (layoutDirection == LayoutDirection.Rtl) activeFull - start - slot else start) - shift
                    drawRoundRect(
                        color = face.value,
                        topLeft = Offset(x + faceInset, faceInset),
                        size = Size((slot - faceInset * 2).coerceAtLeast(0f), (size.height - faceInset * 2).coerceAtLeast(0f)),
                        cornerRadius = CornerRadius(size.height / 2f),
                    )
                }) {
                // Items are measured once at the unmerged slot width; merge() and pill() are read only in Placement.
                Layout(
                    content = {
                        RiffetMaterialContent {
                            items.forEachIndexed { index, item ->
                                val on = selected == index
                                val source = remember { MutableInteractionSource() }
                                val focused by source.collectIsFocusedAsState()
                                val faceShape = RoundedCornerShape(50)
                                // The chosen icon settles to full size on the same spring the face arrives on.
                                val settle = animateFloatAsState(if (on) 1.04f else 0.96f, motion.spatial(), label = "tabSettle")
                                val tint = animatePremultipliedColorAsState(
                                    when {
                                        on && folded -> s.selectedContent
                                        on && recipe.accentSelection -> s.primaryAction
                                        on -> s.selectedContent
                                        else -> colors.fg3
                                    },
                                    motion.effects(), label = "tabInk",
                                )
                                Box(Modifier.fillMaxSize()
                                    // The destination the selection stands on stays; the rest fade as the bar folds.
                                    .graphicsLayer {
                                        val t = fold()
                                        alpha = if (t > 0f) 1f - t * (abs(pill() - index)).coerceIn(0f, 1f) else 1f
                                    }
                                    // Folded, the current destination's slot is the whole disc. A disabled slot still takes
                                    // its touches, so the others cannot be reached through the disc's edge.
                                    .selectable(on, enabled = on || !folded, role = Role.Tab, interactionSource = source, indication = null,
                                        onClick = { if (folded) onUnfold() else if (on) onReselect() else onSelect(index) }), contentAlignment = Alignment.Center) {
                                    // Equal slot insets keep each end face concentric with the outer capsule.
                                    Box(Modifier.fillMaxSize().padding(TabBarFaceInset.dp)
                                        .clip(faceShape)
                                        .then(if (focused) Modifier.border(metrics.focusWidth, s.focus, faceShape) else Modifier)
                                        .indication(source, androidx.compose.foundation.LocalIndication.current), contentAlignment = Alignment.Center) {
                                        BadgedBox(badge = {
                                            if (item.dot) Badge()
                                            else if (item.badge > 0) Badge { Text(if (item.badge > 99) "99+" else item.badge.toString()) }
                                        }) {
                                            Icon(
                                                imageVector = if (on) item.selectedIcon else item.icon,
                                                tint = { tint.value },
                                                contentDescription = item.label,
                                                modifier = Modifier.size(metrics.iconSize).graphicsLayer { scaleX = settle.value; scaleY = settle.value },
                                                strokeWidth = if (on) 1.9.dp else 1.5.dp,
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    },
                    modifier = Modifier.fillMaxSize().selectableGroup(),
                ) { itemMeasurables, itemConstraints ->
                    val count = itemMeasurables.size.coerceAtLeast(1)
                    val measureFull = geometry.fullWidth.takeIf { it > 0 } ?: itemConstraints.maxWidth
                    val itemWidth = (measureFull.toFloat() / count).roundToInt().coerceAtLeast(0)
                    val itemHeight = itemConstraints.maxHeight
                    val placeables = itemMeasurables.map { it.measure(Constraints.fixed(itemWidth, itemHeight)) }
                    layout(itemConstraints.maxWidth, itemHeight) {
                        val m = merge().coerceIn(0f, 1f)
                        val activeFull = geometry.activeFull(m).takeIf { it > 0f } ?: itemConstraints.maxWidth.toFloat()
                        val slot = activeFull / count
                        val t = fold().coerceIn(0f, 1f)
                        val shift = if (t > 0f) {
                            val leading = slot * pill() + slot / 2f
                            val centre = if (layoutDirection == LayoutDirection.Rtl) activeFull - leading else leading
                            (centre - itemConstraints.maxWidth / 2f) * t
                        } else 0f
                        val insetOffset = if (t == 0f) (itemConstraints.maxWidth - activeFull) / 2f else 0f
                        placeables.forEachIndexed { index, placeable ->
                            val itemLeading = slot * index + slot / 2f
                            val itemCenter = if (layoutDirection == LayoutDirection.Rtl) activeFull - itemLeading else itemLeading
                            val itemX = (insetOffset + itemCenter - shift - placeable.width / 2f).roundToInt()
                            placeable.place(itemX, 0)
                        }
                    }
                }
            }
            // The disc's count takes over in the fold's second half, after the items' own counts have
            // faded, so the two never show at once while the bar folds with a swipe.
            Box(Modifier.graphicsLayer { alpha = ((fold() - 0.5f) * 2f).coerceIn(0f, 1f) }) {
                if (elsewhere > 0) Badge { Text(if (elsewhere > 99) "99+" else elsewhere.toString()) }
            }
        },
        modifier = modifier.fillMaxWidth()
            .drawWithCache {
                val top = -18.dp.toPx()
                val bottom = size.height + gesture
                val scrimBrush = Brush.verticalGradient(
                    0f to scrimColor.copy(alpha = 0f),
                    0.35f to scrimColor.copy(alpha = 0.72f),
                    0.68f to scrimColor.copy(alpha = 0.96f),
                    0.82f to scrimColor,
                    1f to scrimColor,
                    startY = top,
                    endY = bottom,
                )
                val rectTopLeft = Offset(0f, top)
                val rectSize = Size(size.width, bottom - top)
                // The composer's card ends with the panel (`TabComposerDock`); the fade starts there from nothing, so its
                // top edge shows no step beside the card across the screen's width.
                val below = size.height - metrics.tabBarGap.toPx()
                val belowBrush = Brush.verticalGradient(
                    0f to scrimColor.copy(alpha = 0f),
                    0.6f to scrimColor,
                    1f to scrimColor,
                    startY = below,
                    endY = bottom,
                )
                val belowTopLeft = Offset(0f, below)
                val belowSize = Size(size.width, bottom - below)
                onDrawBehind {
                    // Only a blurred bar fades the page into itself; a solid one sits on crisp content.
                    if (hasWallpaper || refractive || !backdropEnabled) return@onDrawBehind
                    val scrimAlpha = (1f - fold()).coerceIn(0f, 1f)
                    if (scrimAlpha <= 0.01f) return@onDrawBehind
                    // Merged into the composer's card, the page fades only below it, under the gesture area.
                    val m = merge().coerceIn(0f, 1f)
                    if (m < 1f) drawRect(brush = scrimBrush, topLeft = rectTopLeft, size = rectSize, alpha = scrimAlpha * (1f - m))
                    if (m > 0f) drawRect(brush = belowBrush, topLeft = belowTopLeft, size = belowSize, alpha = scrimAlpha * m)
                }
            }
            .padding(bottom = metrics.tabBarGap),
    ) { measurables, constraints ->
        val t = fold().coerceIn(0f, 1f)
        val side = maxOf(24.dp, metrics.tabBarInset).roundToPx()
        val full = minOf(400.dp.roundToPx(), ((constraints.maxWidth - 2 * side) * 0.94f).roundToInt()).coerceAtLeast(0)
        val height = metrics.tabBarPanelHeight.roundToPx()
        val disc = metrics.tabDockSize.roundToPx()
        val width = lerp(full, disc, t)
        val panelHeight = lerp(height, disc, t)
        // Merged, the row spreads over the card's width, the page inset on each side.
        // When unfolded (t == 0f), merge() is read only in Placement/Draw so swiping across merged
        // and unmerged tabs never re-measures the bar or its 4 tab items.
        val inset = metrics.pageInset.roundToPx()
        val merged = (constraints.maxWidth - 2 * inset).coerceAtLeast(0)
        geometry.fullWidth = full
        geometry.mergedWidth = merged
        val panelWidth = if (t > 0f) lerp(width, merged, merge().coerceIn(0f, 1f)) else maxOf(full, merged)
        val surface = measurables[0].measure(Constraints.fixed(width, panelHeight))
        val panel = measurables[1].measure(Constraints.fixed(panelWidth, panelHeight))
        val badge = measurables[2].measure(Constraints())
        layout(constraints.maxWidth, height) {
            val docked = if (layoutDirection == LayoutDirection.Rtl) constraints.maxWidth - inset - disc else inset
            val x = lerp((constraints.maxWidth - full) / 2, docked, t)
            val y = (height - panelHeight) / 2
            surface.place(x, y)
            val panelX = if (t > 0f) lerp(x, inset, merge().coerceIn(0f, 1f)) else (constraints.maxWidth - panelWidth) / 2
            panel.place(panelX, y)
            badge.place(x + width - badge.width * 3 / 4, y - badge.height / 4)
        }
    }
}

/** Isolated tab bar backdrop so Tempo's LIVE_MATERIAL toggles never recompose RiffetTabBar or its items. */
@Composable
private fun TabBarBackdrop(
    panelShape: RoundedCornerShape,
    merge: () -> Float,
    color: androidx.compose.ui.graphics.Color,
) {
    Box(
        Modifier
            // The island's own surface, given up to the card it merges into. The alpha goes on each draw rather than
            // on an offscreen buffer: a buffer is only as big as the island, and while the merge is partial it cut the
            // island's shadow into a rectangle.
            .graphicsLayer {
                alpha = 1f - merge()
                compositingStrategy = CompositingStrategy.ModulateAlpha
            }
            .floatingShadow(panelShape, outlined = false)
            .clip(panelShape)
            // Without a backdrop material the island is solid: a translucent fill would only grey what is under it.
            .riffetMaterial(MaterialRole.NAVIGATION, panelShape, color),
    )
}
