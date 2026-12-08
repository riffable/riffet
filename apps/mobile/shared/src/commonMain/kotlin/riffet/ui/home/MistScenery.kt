package riffet.ui.home

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.withFrameNanos
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.dp
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.roundToInt
import kotlin.math.sin
import org.jetbrains.compose.resources.stringResource
import riffet.ui.app.blockTouchesWhen
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.MistGlowBreath
import riffet.ui.design.MistGlowFoldedScale
import riffet.ui.design.NewSessionMarkFoldedSize
import riffet.ui.design.NewSessionMarkGap
import riffet.ui.design.NewSessionMarkSize
import riffet.ui.design.NewSessionPlaceGap
import riffet.ui.icons.LiveBrandMark
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetDarkTheme
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.theme.MistLight
import riffet.ui.theme.blurredDisc
import riffet.ui.theme.mistGlow
import riffet.ui.app.LocalTabletPanes
import riffet.ui.design.AdaptiveReadingWidth
import riffet.ui.pickers.pickerAnchor
import riffet.ui.pickers.PickerAnchor
import riffet.ui.theme.visualWorkActive
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.session_switch_project

/*
 * 雾面 (docs/design/system/mobile.md §9.13): the mark in the middle of the page, the project and its server under
 * it, and behind the mark a soft glow of the theme's accent and its two neighbouring hues.
 *
 * Each light is one radial gradient whose stops follow a Gaussian-blurred disc, so it fades to nothing without a
 * blur pass or an offscreen buffer, and without rings. The lights breathe and drift on one clock that only their
 * layers read: a frame changes layer properties and draws nothing new, recomposes nothing and measures nothing.
 * The clock stops while the page is out of sight and under reduced motion.
 */
@Composable
internal fun MistScenery(place: NewSessionPlace, fold: NewSessionFold, insets: PaddingValues, centeredDock: (@Composable () -> Unit)? = null) {
    val colors = LocalRiffetColors.current
    val dark = LocalRiffetDarkTheme.current
    val lights = remember(colors.accent, dark) { mistGlow(colors.accent, dark) }
    // Light mode lays pale lights over the paper; dark mode adds them up, so the middle brightens.
    val blend = if (dark) BlendMode.Screen else BlendMode.SrcOver
    val clock = rememberAmbientClock()
    val metrics = LocalInterfaceStyle.current.metrics
    Layout(
        content = {
            lights.forEach { light -> GlowLight(light, blend) }
            LiveBrandMark(modifier = Modifier.fillMaxSize(), fg = colors.fg, accent = colors.accent)
            MistCaption(place, fold)
            if (centeredDock != null) androidx.compose.foundation.layout.Box { centeredDock() }
        },
    ) { measurables, constraints ->
        val glows = measurables.take(lights.size).mapIndexed { index, light ->
            val extent = lights[index].recipe.extent().dp.roundToPx()
            light.measure(Constraints.fixed(extent, extent))
        }
        val markSize = NewSessionMarkSize.roundToPx()
        val mark = measurables[lights.size].measure(Constraints.fixed(markSize, markSize))
        val caption = measurables[lights.size + 1].measure(Constraints(maxWidth = constraints.maxWidth))
        val width = constraints.maxWidth
        val height = constraints.maxHeight
        val dockWidth = minOf(AdaptiveReadingWidth.roundToPx(), (width - metrics.pageInset.roundToPx() * 2).coerceAtLeast(0))
        val dock = measurables.getOrNull(lights.size + 2)?.measure(Constraints.fixedWidth(dockWidth))
        val dockGap = if (dock != null && dock.height > 0) metrics.sectionGap.roundToPx() else 0
        layout(width, height) {
            val folded = fold.value()
            val top = insets.calculateTopPadding().roundToPx()
            val bottom = if (dock != null) insets.calculateBottomPadding().roundToPx() else 0
            val room = (height - top - bottom).coerceAtLeast(0)
            // At rest the mark and the caption are one group centred in the room; folded, the mark alone is.
            val group = markSize + NewSessionMarkGap.roundToPx() + caption.height + dockGap + (dock?.height ?: 0)
            val rest = top + ((room - group) / 2).coerceAtLeast(0) + markSize / 2f
            val centreY = lerp(rest, top + room / 2f, folded)
            val centreX = width / 2f
            val markScale = lerp(1f, NewSessionMarkFoldedSize / NewSessionMarkSize, folded)
            val glowScale = lerp(1f, MistGlowFoldedScale, folded)
            glows.forEachIndexed { index, placeable ->
                val recipe = lights[index].recipe
                val x = centreX + recipe.dx.dp.toPx() * glowScale - placeable.width / 2f
                val y = centreY + recipe.dy.dp.toPx() * glowScale - placeable.height / 2f
                placeable.placeWithLayer(x.roundToInt(), y.roundToInt()) {
                    val seconds = clock.seconds()
                    // Each light on its own slow figure (x and y at different periods), never in step with another.
                    val drift = 2 * PI * seconds / recipe.driftPeriod
                    translationX = (recipe.driftX.dp.toPx() * sin(drift + index) * glowScale).toFloat()
                    translationY = (recipe.driftY.dp.toPx() * sin(drift * DriftRatio + index * 2) * glowScale).toFloat()
                    scaleX = glowScale
                    scaleY = glowScale
                    val breath = 0.5 - 0.5 * cos(2 * PI * seconds / recipe.breathPeriod + index * 2)
                    alpha = (recipe.opacity * (1 - MistGlowBreath * breath)).toFloat()
                    // One draw per layer: the alpha goes on it, no offscreen buffer for a 500 dp light.
                    compositingStrategy = CompositingStrategy.ModulateAlpha
                }
            }
            val markTop = centreY - markSize / 2f
            mark.placeWithLayer((centreX - markSize / 2f).roundToInt(), markTop.roundToInt()) {
                scaleX = markScale
                scaleY = markScale
            }
            val captionTop = centreY + markSize * markScale / 2f + NewSessionMarkGap.toPx()
            caption.placeWithLayer(((width - caption.width) / 2f).roundToInt(), captionTop.roundToInt()) {
                // Gone before the top bar's switcher comes in (FoldHandover), moving up with the mark meanwhile.
                alpha = (1f - folded / FoldHandover).coerceIn(0f, 1f)
            }
            if (dock != null) {
                val restingY = rest + markSize / 2f + NewSessionMarkGap.toPx() + caption.height + dockGap
                val typingY = (height - bottom - dock.height - metrics.controlInset.roundToPx()).coerceAtLeast(top)
                dock.place((width - dock.width) / 2, lerp(restingY.coerceAtMost(typingY.toFloat()), typingY.toFloat(), folded).roundToInt())
            }
        }
    }
}

/** The ratio between a light's vertical and horizontal drift periods: a slow, open figure rather than a line. */
private const val DriftRatio = 0.77

/** The project (title, ⌄) and 「● server · N 个运行中」 under the mark. */
@Composable
private fun MistCaption(place: NewSessionPlace, fold: NewSessionFold) {
    val metrics = LocalInterfaceStyle.current.metrics
    val typography = LocalRiffetTypography.current
    val anchor = if (LocalTabletPanes.current != null) remember { PickerAnchor() } else null
    Column(
        Modifier.padding(horizontal = metrics.pageInset).blockTouchesWhen { fold.value() > FoldHandover },
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        val title = place.title
        if (title != null) {
            NewSessionTitle(
                title, chevron = place.onTitle != null, style = typography.largeTitle, chevronSize = metrics.smallIconSize,
                // A long name steps down to the page title's size, then is cut short.
                minFontSize = typography.pageTitle.fontSize,
                modifier = Modifier
                    .pickerAnchor(anchor)
                    .clip(RoundedCornerShape(metrics.controlRadius))
                    .clickable(enabled = place.onTitle != null, onClickLabel = stringResource(Res.string.session_switch_project),
                        role = Role.Button) { place.onTitle?.invoke(anchor) }
                    .padding(horizontal = metrics.controlInset / 2),
            )
            if (LocalTabletPanes.current == null) {
                Spacer(Modifier.height(NewSessionPlaceGap / 2))
                NewSessionServerSwitch(place, typography.subhead)
            }
        }
    }
}

/** One light: its gradient is recorded once at its size; the clock only moves and fades its layer. */
@Composable
private fun GlowLight(light: MistLight, blend: BlendMode) {
    Spacer(
        Modifier.drawWithCache {
            val radius = size.minDimension / 2f
            val recipe = light.recipe
            val stops = blurredDisc(light.color, recipe.size / 2f / recipe.extentRadius(), recipe.blur / recipe.extentRadius())
            val middle = Offset(size.width / 2f, size.height / 2f)
            val brush = Brush.radialGradient(*stops, center = middle, radius = radius)
            onDrawBehind { drawCircle(brush, radius = radius, center = middle, blendMode = blend) }
        },
    )
}

/** How far a light reaches from its centre, in dp: its disc and three blur radii, past which nothing is left. */
private fun riffet.ui.design.MistGlowRecipe.extentRadius(): Float = size / 2f + 3f * blur
private fun riffet.ui.design.MistGlowRecipe.extent(): Float = 2f * extentRadius()

private fun lerp(from: Float, to: Float, fraction: Float) = from + (to - from) * fraction

/** The glow's clock: frame time while the page is in sight and motion is on, held where it stopped otherwise. */
@Stable
private class AmbientClock {
    val nanos = mutableLongStateOf(0L)

    /** Read inside a layer block only. */
    fun seconds(): Double = nanos.longValue / 1_000_000_000.0
}

@Composable
private fun rememberAmbientClock(): AmbientClock {
    val clock = remember { AmbientClock() }
    // A hidden tab, a page on top, the app in the background, or reduced motion: no frames at all.
    val running = visualWorkActive(decorative = true)
    LaunchedEffect(running) {
        if (!running) return@LaunchedEffect
        var origin = -1L
        // motion-loop: the 雾面 glow's breathing and drift (mobile.md §9.13); stops with the page and under reduced motion.
        while (true) {
            withFrameNanos { now ->
                if (origin < 0L) origin = now - clock.nanos.longValue
                clock.nanos.longValue = now - origin
            }
        }
    }
    return clock
}
