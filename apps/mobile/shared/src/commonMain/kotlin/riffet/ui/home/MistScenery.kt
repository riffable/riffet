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
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Paint
import androidx.compose.ui.graphics.RadialGradientShader
import androidx.compose.ui.graphics.drawscope.drawIntoCanvas
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.dp
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlin.math.sqrt
import org.jetbrains.compose.resources.stringResource
import riffet.ui.page.blockTouchesWhen
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.MistGlowBreath
import riffet.ui.design.MistGlowClearance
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
import riffet.ui.theme.dither
import riffet.ui.theme.mistGlow
import riffet.ui.page.LocalTabletPanes
import riffet.ui.design.AdaptiveReadingWidth
import riffet.ui.pickers.pickerAnchor
import riffet.ui.pickers.PickerAnchor
import riffet.ui.theme.visualWorkActive
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.session_switch_project

/*
 * 雾面 (docs/design/system/mobile.md §9.13): the mark in the middle of the page, the project and its server under
 * it, and round the page's edges four soft lights of the theme's accent and its neighbouring hues. None sits behind
 * the mark: wherever a light drifts, it is pushed back out of a circle round the mark.
 *
 * Each light is one radial gradient whose stops follow a Gaussian-blurred disc, drawn with a dithered paint, so it
 * fades to nothing without a blur pass or an offscreen buffer, and without rings; its layer presses it into an
 * ellipse. The lights breathe and drift on one clock that only their layers read: a frame changes layer properties
 * and draws nothing new, recomposes nothing and measures nothing. The clock stops while the page is out of sight and
 * under reduced motion.
 */
@Composable
internal fun MistScenery(
    place: NewSessionPlace,
    fold: NewSessionFold,
    insets: PaddingValues,
    centeredDock: (@Composable () -> Unit)? = null,
    /** How far the page runs on below the scene, in px, read while placing; the lights spread over the whole page. */
    below: () -> Int = { 0 },
) {
    val colors = LocalRiffetColors.current
    val dark = LocalRiffetDarkTheme.current
    val lights = remember(colors.accent, dark) { mistGlow(colors.accent, dark) }
    // Light mode lays pale lights over the paper; dark mode adds them up, so the middle brightens.
    val blend = if (dark) BlendMode.Screen else BlendMode.SrcOver
    val clock = rememberAmbientClock()
    val metrics = LocalInterfaceStyle.current.metrics
    val field = remember { MistField() }
    Layout(
        content = {
            lights.forEach { light -> GlowLight(light, blend) }
            LiveBrandMark(modifier = Modifier.fillMaxSize(), fg = colors.fg, accent = colors.accent)
            MistCaption(place, fold)
            if (centeredDock != null) androidx.compose.foundation.layout.Box { centeredDock() }
        },
        // The lights reach past the scene, but only over its own page: down to the page's bottom (behind the composer
        // and, on a phone, under the system bars the page covers), never sideways under a docked pane, whose material
        // would blur them again on every frame.
        modifier = Modifier.drawWithContent {
            clipRect(0f, 0f, size.width, size.height + below()) { this@drawWithContent.drawContent() }
        },
    ) { measurables, constraints ->
        val glows = measurables.take(lights.size).mapIndexed { index, light ->
            val extent = (2f * lights[index].recipe.extentRadius()).dp.roundToPx()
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
            // The field is the page, from the scene's top to the page's bottom at rest; the keyboard takes off it
            // what it lifts the composer, so the lights press into the room above the composer. Size and drift shrink
            // with the fold.
            val pageBelow = below()
            if (folded == 0f) field.restBelow = pageBelow
            val fieldHeight = height + (field.restBelow.takeIf { it >= 0 } ?: pageBelow)
            val glowScale = lerp(1f, MistGlowFoldedScale, folded)
            val keepOff = (NewSessionMarkSize / 2 + MistGlowClearance).toPx()
            glows.forEachIndexed { index, placeable ->
                val light = lights[index]
                val recipe = light.recipe
                val homeX = recipe.x * width
                val homeY = recipe.y * fieldHeight
                val driftX = recipe.driftX.dp.toPx() * glowScale
                val driftY = recipe.driftY.dp.toPx() * glowScale
                // The longest half-axis of the disc (not its blur) plus the mark and a margin: the mark never sits
                // inside a light's disc, let alone at its centre.
                val clear = recipe.radius.dp.toPx() * maxOf(recipe.scaleX, recipe.scaleY) * glowScale + keepOff
                placeable.placeWithLayer(0, 0) {
                    val seconds = clock.seconds()
                    // Each light on its own slow figure (x and y at different periods), never in step with another.
                    var x = homeX + (driftX * sin(2 * PI * seconds / recipe.driftPeriodX + index)).toFloat()
                    var y = homeY + (driftY * sin(2 * PI * seconds / recipe.driftPeriodY + index * 2)).toFloat()
                    val dx = x - centreX
                    val dy = y - centreY
                    val distance = sqrt(dx * dx + dy * dy)
                    if (distance < clear && distance > 0f) {
                        x = centreX + dx / distance * clear
                        y = centreY + dy / distance * clear
                    }
                    translationX = x - placeable.width / 2f
                    translationY = y - placeable.height / 2f
                    scaleX = recipe.scaleX * glowScale
                    scaleY = recipe.scaleY * glowScale
                    rotationZ = recipe.rotation
                    val breath = 0.5 - 0.5 * cos(2 * PI * seconds / recipe.breathPeriod + index * 2)
                    alpha = (light.opacity * (1 - MistGlowBreath * breath)).toFloat()
                    // One draw per layer: the alpha goes on it, no offscreen buffer for a 900 dp light.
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

/**
 * How far the page ran on below the scene when the keyboard was down. Written and read while placing only; a plain
 * field, so it never invalidates anything.
 */
private class MistField {
    var restBelow = -1
}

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

/**
 * One light: its gradient is recorded once at its size, with a dithered paint so the long shallow fall shows no 8-bit
 * steps; the clock only moves, turns and fades its layer.
 */
@Composable
private fun GlowLight(light: MistLight, blend: BlendMode) {
    Spacer(
        Modifier.drawWithCache {
            val radius = size.minDimension / 2f
            val recipe = light.recipe
            val stops = blurredDisc(light.color, recipe.radius / recipe.extentRadius(), recipe.blur / recipe.extentRadius())
            val middle = Offset(size.width / 2f, size.height / 2f)
            val paint = Paint().dither().apply {
                shader = RadialGradientShader(middle, radius, stops.map { it.second }, stops.map { it.first })
                blendMode = blend
            }
            onDrawBehind { drawIntoCanvas { it.drawCircle(middle, radius, paint) } }
        },
    )
}

/** How far a light reaches from its centre, in dp: its disc and three blur radii, past which nothing is left. */
private fun riffet.ui.design.MistGlowRecipe.extentRadius(): Float = radius + 3f * blur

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
