package riffet.ui.home

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.MutableFloatState
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.drawscope.withTransform
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.dp
import kotlin.math.PI
import kotlin.math.hypot
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlin.random.Random
import kotlinx.coroutines.delay
import org.jetbrains.compose.resources.pluralStringResource
import org.jetbrains.compose.resources.stringResource
import riffet.ui.app.blockTouchesWhen
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.NewSessionSkyCountText
import riffet.ui.design.SkyCoreBlur
import riffet.ui.design.SkyCoreSize
import riffet.ui.design.SkyCountGap
import riffet.ui.design.SkyCountLabelGap
import riffet.ui.design.SkyFarRidgeAlpha
import riffet.ui.design.SkyFoldedGap
import riffet.ui.design.SkyFoldedHorizon
import riffet.ui.design.SkyFoldedHorizonAboveDock
import riffet.ui.design.SkyFoldedHorizonGlowAbove
import riffet.ui.design.SkyFoldedMarkSize
import riffet.ui.design.SkyFoldedScale
import riffet.ui.design.SkyFoldedSunY
import riffet.ui.design.SkyFoldedTitleScale
import riffet.ui.design.SkyFrameHorizon
import riffet.ui.design.SkyFrameWidth
import riffet.ui.design.SkyGradientBelowHorizon
import riffet.ui.design.SkyHaloBlur
import riffet.ui.design.SkyHaloShare
import riffet.ui.design.SkyHaloSize
import riffet.ui.design.SkyHorizonAboveDock
import riffet.ui.design.SkyHorizonGlowAbove
import riffet.ui.design.SkyHorizonGlowBlur
import riffet.ui.design.SkyHorizonGlowHeight
import riffet.ui.design.SkyHorizonGlowRight
import riffet.ui.design.SkyHorizonGlowWidth
import riffet.ui.design.SkyMarkLift
import riffet.ui.design.SkyMarkSize
import riffet.ui.design.SkyMidBlur
import riffet.ui.design.SkyMidShare
import riffet.ui.design.SkyMidSize
import riffet.ui.design.SkyRidgeCycles
import riffet.ui.design.SkyRidgeDepth
import riffet.ui.design.SkyRidgeFade
import riffet.ui.design.SkyRidgeOffsets
import riffet.ui.design.SkyRidgeWaves
import riffet.ui.design.SkyServerGap
import riffet.ui.design.SkyStarBottom
import riffet.ui.design.SkyLightStarAlpha
import riffet.ui.design.SkyLightStarBottom
import riffet.ui.design.SkyLightStarCount
import riffet.ui.design.SkyLightStarGlow
import riffet.ui.design.SkyLightStarGlowAlpha
import riffet.ui.design.SkyStarAlpha
import riffet.ui.design.SkyStarCount
import riffet.ui.design.SkyStarLarge
import riffet.ui.design.SkyStarMoonClear
import riffet.ui.design.SkyStarTextBottom
import riffet.ui.design.SkyStarTextRight
import riffet.ui.design.SkyStarTop
import riffet.ui.design.SkyStarTries
import riffet.ui.design.SkyTextBelowBar
import riffet.ui.design.SkyTextInset
import riffet.ui.icons.LiveBrandMark
import riffet.ui.sessionlist.relativeTimeLabel
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetDarkTheme
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.theme.SkyFrame
import riffet.ui.theme.blurredDisc
import riffet.ui.theme.skyAt
import riffet.ui.theme.visualWorkActive
import riffet.ui.timeline.platformNowMillis
import riffet.ui.timeline.platformUtcOffsetMillis
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.session_sky_history
import riffet_mobile.shared.generated.resources.session_sky_running_label
import riffet_mobile.shared.generated.resources.session_switch_project

/*
 * 天空 (docs/design/system/mobile.md §9.13): the sky at the hour it is, the sun or the moon with the mark on it,
 * mountains seeded by the project's name, and over the sky's top left the project and what runs in it.
 *
 * The colours come from the theme layer ([skyAt]) once a minute while the page is in sight; nothing animates on
 * its own. The backdrop is one node of a fixed size whose gradients and paths are recorded once per minute; the
 * keyboard's fold only moves, scales and fades what is already recorded.
 */
internal class SkyScenery : NewSessionScenery {
    private val clock = SkyClock()

    /** The project's name stays in the scene, smaller, while the keyboard is up. */
    override val foldsIntoBar: Boolean get() = false

    /** The sky runs on under the composer and the tab bar. */
    override val scenic: Boolean get() = true

    @Composable
    override fun Scene(place: NewSessionPlace, fold: NewSessionFold, insets: PaddingValues) {
        // The page out of sight, the app in the background: the minute is not read again until it is back.
        val active = visualWorkActive()
        LaunchedEffect(active) {
            if (!active) return@LaunchedEffect
            while (true) {
                clock.tick()
                delay(MinuteMillis - platformNowMillis() % MinuteMillis + TickSlackMillis)
            }
        }
        SkyScene(clock.frame(LocalRiffetDarkTheme.current), clock.now, place, fold, insets)
    }
}

/**
 * The sky at this minute in the light or dark mode, read again each minute while the page is in sight: the settings
 * cover (mobile.md §2.4) paints the same sky as this page.
 */
@Composable
internal fun rememberSkyNow(dark: Boolean): SkyFrame {
    val clock = remember { SkyClock() }
    val active = visualWorkActive()
    LaunchedEffect(active) {
        if (!active) return@LaunchedEffect
        while (true) {
            clock.tick()
            delay(MinuteMillis - platformNowMillis() % MinuteMillis + TickSlackMillis)
        }
    }
    return clock.frame(dark)
}

/**
 * A debuggable Android build's time-of-day override (`debug.riffet.sky.time`, `HH:MM`) for checking the sky at any
 * hour; null everywhere else.
 */
internal expect fun debugSkyHours(): Float?

/** `HH:MM` as hours, or null. */
internal fun parseSkyHours(value: String): Float? {
    val parts = value.trim().split(':')
    val hours = parts.getOrNull(0)?.toIntOrNull() ?: return null
    val minutes = parts.getOrNull(1)?.toIntOrNull() ?: 0
    if (hours !in 0..23 || minutes !in 0..59) return null
    return hours + minutes / 60f
}

private const val MinuteMillis = 60_000L
private const val DayMillis = 86_400_000L

/** Past the minute's edge, so the tick never lands a hair early and reads the old minute again. */
private const val TickSlackMillis = 50L

/** The minute of the local day the sky shows, and the frame for it (recomputed only when either changes). */
@Stable
private class SkyClock {
    var now by mutableLongStateOf(platformNowMillis())
        private set
    private var minute by mutableIntStateOf(minuteOfDay(now))
    private var cached: SkyFrame? = null
    private var cachedKey = -1

    fun tick() {
        now = platformNowMillis()
        minute = minuteOfDay(now)
    }

    fun frame(dark: Boolean): SkyFrame {
        val key = minute * 2 + if (dark) 1 else 0
        cached?.takeIf { cachedKey == key }?.let { return it }
        return skyAt(minute / 60f, dark).also {
            cached = it
            cachedKey = key
        }
    }

    private fun minuteOfDay(at: Long): Int {
        debugSkyHours()?.let { return (it * 60).roundToInt() }
        return (((at + platformUtcOffsetMillis(at)) % DayMillis + DayMillis) % DayMillis / MinuteMillis).toInt()
    }
}

/** Where the scene's parts sit for a scene [height] (the composer's top edge) and the keyboard's [fold]. */
private class SkyPlacement(width: Float, height: Float, private val fold: Float, density: Float) {
    val horizon = height - lerp(SkyHorizonAboveDock, SkyFoldedHorizonAboveDock, fold) * density
    /** Pixels per design-frame unit: across, the width; down, the horizon's height over the frame's. */
    val unitX = width / SkyFrameWidth
    val unitY = horizon / lerp(SkyFrameHorizon, SkyFoldedHorizon, fold)
    /** How large the sun, its light and the mark are: smaller with the keyboard up. */
    val scale = lerp(1f, SkyFoldedScale, fold)

    fun sun(frame: SkyFrame) = Offset(frame.sunX * unitX, lerp(frame.sunY, SkyFoldedSunY, fold) * unitY)
}

@Composable
private fun SkyScene(frame: SkyFrame, now: Long, place: NewSessionPlace, fold: NewSessionFold, insets: PaddingValues) {
    val colors = LocalRiffetColors.current
    val windowHeight = LocalWindowInfo.current.containerSize.height
    // The scene's height, written while measuring and read while drawing: the backdrop keeps its size and
    // its recorded gradients while the keyboard moves the horizon.
    val sceneHeight = remember { mutableFloatStateOf(0f) }
    val seed = remember(place.title) { (place.title ?: "").hashCode() }
    Layout(
        content = {
            SkyBackdrop(frame, seed, fold, sceneHeight)
            LiveBrandMark(modifier = Modifier.fillMaxSize(), fg = frame.horse, accent = colors.accent)
            SkyCaption(place, frame, now, fold)
        },
    ) { measurables, constraints ->
        val width = constraints.maxWidth
        val height = constraints.maxHeight
        sceneHeight.floatValue = height.toFloat()
        val backdrop = measurables[0].measure(Constraints.fixed(width, maxOf(windowHeight, height)))
        val markSize = SkyMarkSize.dp.roundToPx()
        val mark = measurables[1].measure(Constraints.fixed(markSize, markSize))
        val inset = SkyTextInset.dp.roundToPx()
        // The text stops short of the sun's mark, so a long name never runs under it.
        val textRight = frame.sunX * width / SkyFrameWidth - markSize / 2f - inset / 2f
        // No caption while the project is still loading.
        val caption = measurables.getOrNull(2)?.measure(Constraints(maxWidth = (textRight - inset).roundToInt().coerceAtLeast(0)))
        layout(width, height) {
            backdrop.place(0, 0)
            val folded = fold.value()
            val at = SkyPlacement(width.toFloat(), height.toFloat(), folded, density).sun(frame)
            val markScale = lerp(1f, SkyFoldedMarkSize / SkyMarkSize, folded)
            // The mark sits on the sun, a hair high: its head, not its frame, is centred on it.
            mark.placeWithLayer((at.x - markSize / 2f).roundToInt(), (at.y - markSize / 2f - markSize * SkyMarkLift).roundToInt()) {
                scaleX = markScale
                scaleY = markScale
            }
            caption?.place(inset, (insets.calculateTopPadding() + SkyTextBelowBar.dp).roundToPx())
        }
    }
}

/** The sky, the light, the stars and the mountains: one node, recorded once a minute, moved by the fold. */
@Composable
private fun SkyBackdrop(frame: SkyFrame, seed: Int, fold: NewSessionFold, sceneHeight: MutableFloatState) {
    Spacer(
        Modifier.drawWithCache {
            val d = density
            val width = size.width
            val sky = Brush.verticalGradient(
                0f to frame.sky[0].color(), 0.4f to frame.sky[1].color(), 0.72f to frame.sky[2].color(), 1f to frame.sky[3].color(),
                startY = 0f, endY = 1f,
            )
            val below = frame.sky[3].color()
            // On a dark sky the lights add up; on a light one they lie over it.
            val blend = if (frame.dark) BlendMode.Screen else BlendMode.SrcOver
            val halo = SoftLight(frame.halo.color(frame.haloAlpha * SkyHaloShare), SkyHaloSize, SkyHaloBlur, d)
            val mid = SoftLight(frame.halo.mix(frame.core, 0.5f).color(frame.haloAlpha * SkyMidShare), SkyMidSize, SkyMidBlur, d)
            val core = SoftLight(frame.core.color(frame.coreAlpha), SkyCoreSize, SkyCoreBlur, d)
            val band = SoftLight(frame.horizon.color(frame.horizonAlpha), SkyHorizonGlowHeight, SkyHorizonGlowBlur, d)
            val stars = if (frame.stars > 0.02f) skyStars(frame) else emptyList()
            val ridges = skyRidges(frame, seed, width, d)
            onDrawBehind {
                val folded = fold.value()
                val at = SkyPlacement(width, sceneHeight.floatValue, folded, d)
                val skyBottom = at.horizon + SkyGradientBelowHorizon * d * at.scale
                withTransform({ scale(1f, skyBottom, Offset.Zero) }) { drawRect(sky, size = Size(width, 1f)) }
                drawRect(below, topLeft = Offset(0f, skyBottom), size = Size(width, size.height - skyBottom))

                val bandAt = Offset(width / 2f + SkyHorizonGlowRight * at.unitX, at.horizon - lerp(SkyHorizonGlowAbove, SkyFoldedHorizonGlowAbove, folded) * d)
                band.draw(this, bandAt, at.scale * SkyHorizonGlowWidth / SkyHorizonGlowHeight, at.scale, blend)
                val sun = at.sun(frame)
                val sunScale = frame.sunScale * at.scale
                for (light in arrayOf(halo, mid, core)) light.draw(this, sun, sunScale, sunScale, blend)

                for (star in stars) {
                    val center = Offset(star.x * at.unitX, star.y * at.unitY)
                    val alpha = star.alpha * frame.stars
                    // On the light night a bare dot is lost: a small glow lets it read.
                    if (!frame.dark) drawCircle(Color.White.copy(alpha = alpha * SkyLightStarGlowAlpha), radius = (star.size / 2f + SkyLightStarGlow) * d, center = center)
                    drawCircle(Color.White.copy(alpha = alpha), radius = star.size * d / 2f, center = center)
                }

                val gap = lerp(1f, SkyFoldedGap, folded)
                for (ridge in ridges) {
                    withTransform({
                        translate(0f, at.horizon)
                        scale(1f, gap, Offset.Zero)
                    }) { drawPath(ridge.path, ridge.brush, alpha = ridge.alpha) }
                }
            }
        },
    )
}

/**
 * A blurred disc of [sizeDp] blurred by [blurDp], as one radial gradient around the origin: drawn moved to its
 * place and scaled, so a fold frame records nothing new.
 */
internal class SoftLight(color: Color, sizeDp: Float, blurDp: Float, density: Float) {
    private val reach = sizeDp / 2f + 3f * blurDp
    private val radius = reach * density
    private val brush = Brush.radialGradient(*blurredDisc(color, sizeDp / 2f / reach, blurDp / reach), center = Offset.Zero, radius = radius)

    fun draw(scope: androidx.compose.ui.graphics.drawscope.DrawScope, at: Offset, scaleX: Float, scaleY: Float, blend: BlendMode, alpha: Float = 1f) = with(scope) {
        withTransform({
            translate(at.x, at.y)
            scale(scaleX, scaleY, Offset.Zero)
        }) { drawCircle(brush, radius = radius, center = Offset.Zero, alpha = alpha, blendMode = blend) }
    }
}

private class SkyStar(val x: Float, val y: Float, val size: Float, val alpha: Float)

/**
 * A few fixed stars in the sky's upper half, on the design frame: the same sky every night, none over the text or
 * the menu, none beside the moon. The light night has fewer, brighter ones, higher up.
 */
private fun skyStars(frame: SkyFrame): List<SkyStar> {
    var r = 11L
    fun next(): Float {
        r = (r * 9301 + 49297) % 233280
        return r / 233280f
    }
    val stars = ArrayList<SkyStar>()
    val count = (if (frame.dark) SkyStarCount else SkyLightStarCount).toInt()
    val bottom = if (frame.dark) SkyStarBottom else SkyLightStarBottom
    val (base, range) = (if (frame.dark) SkyStarAlpha else SkyLightStarAlpha).let { it[0] to it[1] }
    repeat(SkyStarTries.toInt()) {
        if (stars.size >= count) return stars
        val x = next() * SkyFrameWidth
        val y = SkyStarTop + next() * (bottom - SkyStarTop)
        val size = if (next() < SkyStarLarge) 1.5f else 1f
        val alpha = base + next() * range
        if (x < SkyStarTextRight && y < SkyStarTextBottom) return@repeat
        if (hypot(x - frame.sunX, y - frame.sunY) < SkyStarMoonClear) return@repeat
        stars += SkyStar(x, y, size, alpha)
    }
    return stars
}

private class SkyRidge(val path: Path, val brush: Brush, val alpha: Float)

/**
 * The four mountain layers, far to near, around a horizon at 0: solid fills, no strokes, each from its ridge's
 * colour to the haze, its foot in the valley mist. The waves' phases come from the project's name, so a project
 * keeps its skyline and another has its own; nothing in them is data.
 */
private fun skyRidges(frame: SkyFrame, seed: Int, width: Float, density: Float): List<SkyRidge> {
    val random = Random(seed)
    val mountains = frame.mountains
    val haze = frame.haze
    val fills = listOf(mountains[0].mix(haze, 0.55f), mountains[0], mountains[1], mountains[2])
    val bottoms = listOf(mountains[1], mountains[2], mountains[3], mountains[3])
    val step = 2f * density
    return List(4) { layer ->
        val (first, second) = SkyRidgeWaves[layer].let { it[0] to it[1] }
        val (cycles, finer) = SkyRidgeCycles[layer].let { it[0] to it[1] }
        val phase = random.nextFloat() * 2f * PI.toFloat()
        val finePhase = random.nextFloat() * 2f * PI.toFloat()
        fun ridge(x: Float): Float {
            val across = x / width * 2f * PI.toFloat()
            return (SkyRidgeOffsets[layer] + first * sin(across * cycles + phase) + second * sin(across * finer + finePhase)) * density
        }
        val path = Path()
        var top = Float.MAX_VALUE
        var x = -step * 2
        path.moveTo(x, ridge(x))
        while (x <= width + step * 2) {
            val y = ridge(x)
            top = minOf(top, y)
            path.lineTo(x, y)
            x += step
        }
        val depth = SkyRidgeDepth * density
        path.lineTo(x, depth)
        path.lineTo(-step * 2, depth)
        path.close()
        val fill = fills[layer]
        val nearest = layer == 3
        val foot = bottoms[layer].mix(haze, if (nearest) 0f else 0.2f).mix(fill.mix(haze, if (nearest) 0.12f else 0.42f), frame.mist)
        val brush = Brush.verticalGradient(
            0f to fill.color(), 0.55f to fill.mix(haze, 0.28f).color(), 1f to foot.color(),
            startY = top, endY = top + SkyRidgeFade * density,
        )
        SkyRidge(path, brush, if (layer == 0) SkyFarRidgeAlpha else 1f)
    }
}

/**
 * The project (title, ⌄), 「● 服务器」 and the sessions running in it, in the sky's ink. With the keyboard up the
 * title shrinks by [SkyFoldedTitleScale], the count leaves and the server line takes it: 「● 服务器 · N 个运行中」.
 */
@Composable
private fun SkyCaption(place: NewSessionPlace, frame: SkyFrame, now: Long, fold: NewSessionFold) {
    val metrics = LocalInterfaceStyle.current.metrics
    val typography = LocalRiffetTypography.current
    val title = place.title ?: return
    val pad = metrics.controlInset / 2
    Layout(
        content = {
            NewSessionTitle(
                title, chevron = place.onTitle != null, style = typography.largeTitle, chevronSize = metrics.smallIconSize,
                minFontSize = typography.pageTitle.fontSize, color = frame.ink, chevronColor = frame.ink3,
                modifier = Modifier.clip(RoundedCornerShape(metrics.controlRadius))
                    .clickable(enabled = place.onTitle != null, onClickLabel = stringResource(Res.string.session_switch_project),
                        role = Role.Button) { place.onTitle?.invoke() }
                    .padding(horizontal = pad),
            )
            NewSessionServerSwitch(place, typography.bodySmall, running = false, color = frame.ink3,
                modifier = Modifier.blockTouchesWhen { fold.value() > FoldHandover })
            NewSessionServerSwitch(place, typography.bodySmall, running = true, color = frame.ink3,
                modifier = Modifier.blockTouchesWhen { fold.value() < FoldHandover })
            SkyCount(place, frame, now)
        },
    ) { measurables, constraints ->
        val loose = constraints.copy(minWidth = 0, minHeight = 0)
        val parts = measurables.map { it.measure(loose) }
        val (name, server, serverFolded, count) = parts
        val width = parts.maxOf { it.width }
        val serverTop = name.height + SkyServerGap.dp.roundToPx()
        val countTop = serverTop + server.height + SkyCountGap.dp.roundToPx()
        val left = -pad.roundToPx()
        layout(width, countTop + count.height) {
            val folded = fold.value()
            val leaving = (1f - folded / FoldHandover).coerceIn(0f, 1f)
            val coming = ((folded - FoldHandover) / (1f - FoldHandover)).coerceIn(0f, 1f)
            val scale = lerp(1f, SkyFoldedTitleScale, folded)
            name.placeWithLayer(left, 0) {
                transformOrigin = TransformOrigin(0f, 0f)
                scaleX = scale
                scaleY = scale
            }
            val shrunk = (name.height * (1f - scale)).roundToInt()
            server.placeWithLayer(left, serverTop - shrunk) { alpha = leaving }
            serverFolded.placeWithLayer(left, serverTop - shrunk) { alpha = coming }
            count.placeWithLayer(0, countTop - shrunk) { alpha = leaving }
        }
    }
}

/**
 * The running sessions as one thin large figure, and beside it what it counts with the project's history under
 * that. None running still shows 0, in the secondary ink: the block keeps its place and the page says so plainly.
 */
@Composable
private fun SkyCount(place: NewSessionPlace, frame: SkyFrame, now: Long) {
    val typography = LocalRiffetTypography.current
    val history = place.history
    Row(verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(SkyCountLabelGap.dp)) {
        Text(history.running.toString(), style = NewSessionSkyCountText, color = if (history.running > 0) frame.ink else frame.ink3, maxLines = 1)
        Column(Modifier.padding(bottom = SkyServerGap.dp)) {
            Text(pluralStringResource(Res.plurals.session_sky_running_label, history.running), style = typography.body, color = frame.ink, maxLines = 1)
            val latest = history.latestAt
            if (history.total > 0 && latest != null) {
                Text(
                    stringResource(Res.string.session_sky_history, history.total, relativeTimeLabel(latest, now)),
                    style = typography.bodySmall, color = frame.ink3, maxLines = 1,
                )
            }
        }
    }
}
