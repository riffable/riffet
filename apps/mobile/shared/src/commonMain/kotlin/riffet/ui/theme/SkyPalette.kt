package riffet.ui.theme

import androidx.compose.runtime.Immutable
import androidx.compose.ui.graphics.Color
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.sin
import riffet.ui.design.Oklch
import riffet.ui.design.SkyAxis
import riffet.ui.design.SkyDark
import riffet.ui.design.SkyDarkInk
import riffet.ui.design.SkyDarkInkAlpha
import riffet.ui.design.SkyKeyframe
import riffet.ui.design.SkyLight
import riffet.ui.design.SkyLightInkAlpha

/*
 * 天空's colours for a time of day (docs/design/system/mobile.md §9.13). The tokens hold OKLCH keyframes
 * (mobile-styles.ts `MOBILE_SKY`); between two neighbours on the day's axis every colour is mixed in OKLab with a
 * smoothstep, so dusk passes through its own hues instead of greying out, and numbers are mixed linearly.
 */

/** A colour in OKLab, the space 天空 mixes in. */
@Immutable
internal class Lab(val l: Float, val a: Float, val b: Float) {
    fun mix(other: Lab, t: Float) = Lab(l + (other.l - l) * t, a + (other.a - a) * t, b + (other.b - b) * t)

    fun color(alpha: Float = 1f): Color = oklab(l, a, b).copy(alpha = alpha)
}

internal fun Oklch.lab(): Lab {
    val radians = h * PI / 180
    return Lab(l, (c * cos(radians)).toFloat(), (c * sin(radians)).toFloat())
}

/** The sky at one moment; positions are on the 347 × 754 dp design frame. */
@Immutable
internal class SkyFrame(
    /** Four stops, top to the horizon. */
    val sky: List<Lab>,
    val sunX: Float, val sunY: Float, val sunScale: Float,
    val halo: Lab, val haloAlpha: Float, val core: Lab, val coreAlpha: Float,
    val horizon: Lab, val horizonAlpha: Float,
    /** How much of the stars and of the valley mist show, 0–1. */
    val stars: Float, val mist: Float,
    /** Four mountain layers, far to near, and the haze their feet fade into. */
    val mountains: List<Lab>, val haze: Lab,
    val horse: Color,
    /** Dark mode: the lights add up (screen) and the text is light. */
    val dark: Boolean,
    /** The text over the sky, by mode alone. */
    val ink: Color, val ink3: Color,
)

/** The sky at [hours] (local time, 0–24) in the light or the dark mode: the mode sets light or dark, the time the hue. */
internal fun skyAt(hours: Float, dark: Boolean): SkyFrame {
    val frames = if (dark) SkyDark else SkyLight
    var index = 0
    while (index < SkyAxis.size - 2 && hours >= SkyAxis[index + 1].first) index++
    val (fromHours, fromName) = SkyAxis[index]
    val (toHours, toName) = SkyAxis[index + 1]
    val linear = if (toHours > fromHours) ((hours - fromHours) / (toHours - fromHours)).coerceIn(0f, 1f) else 0f
    val t = linear * linear * (3f - 2f * linear)
    return mix(frames.getValue(fromName), frames.getValue(toName), t, dark)
}

private fun mix(from: SkyKeyframe, to: SkyKeyframe, t: Float, dark: Boolean): SkyFrame {
    fun c(x: Oklch, y: Oklch) = x.lab().mix(y.lab(), t)
    fun n(x: Float, y: Float) = x + (y - x) * t
    val darkInk = Oklch(SkyDarkInk[0], SkyDarkInk[1], SkyDarkInk[2]).lab()
    return SkyFrame(
        sky = from.sky.indices.map { c(from.sky[it], to.sky[it]) },
        sunX = n(from.sunX, to.sunX), sunY = n(from.sunY, to.sunY), sunScale = n(from.sunScale, to.sunScale),
        halo = c(from.halo, to.halo), haloAlpha = n(from.haloAlpha, to.haloAlpha),
        core = c(from.core, to.core), coreAlpha = n(from.coreAlpha, to.coreAlpha),
        horizon = c(from.horizon, to.horizon), horizonAlpha = n(from.horizonAlpha, to.horizonAlpha),
        stars = n(from.stars, to.stars), mist = n(from.mist, to.mist),
        mountains = from.mountains.indices.map { c(from.mountains[it], to.mountains[it]) }, haze = c(from.haze, to.haze),
        horse = c(from.horse, to.horse).color(),
        dark = dark,
        ink = if (dark) Color.White.copy(alpha = SkyLightInkAlpha[0]) else darkInk.color(SkyDarkInkAlpha[0]),
        ink3 = if (dark) Color.White.copy(alpha = SkyLightInkAlpha[1]) else darkInk.color(SkyDarkInkAlpha[1]),
    )
}
