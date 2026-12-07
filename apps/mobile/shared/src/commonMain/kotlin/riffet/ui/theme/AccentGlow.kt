package riffet.ui.theme

import androidx.compose.runtime.Immutable
import androidx.compose.ui.graphics.Color
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.atan2
import kotlin.math.cbrt
import kotlin.math.cos
import kotlin.math.exp
import kotlin.math.pow
import kotlin.math.sin
import kotlin.math.sqrt
import riffet.ui.design.MistGlowDark
import riffet.ui.design.MistGlowLight
import riffet.ui.design.MistGlowRecipe

/**
 * A light of the 雾面 glow with its colour resolved: the recipe's OKLCH lightness and chroma on the theme
 * accent's hue, turned by the recipe's hue shift (docs/design/system/mobile.md §9.13).
 */
@Immutable
internal class MistLight(val color: Color, val recipe: MistGlowRecipe)

/** The accent chroma the recipe's chroma is written for (the default cobalt); a greyer accent tints less. */
private const val ReferenceChroma = 0.12f

/**
 * The 雾面 glow for [accent]: the accent's own hue and its two neighbours, at low chroma. The colours follow
 * the theme only (no time of day); a near-grey accent scales the chroma down with its own, so a grey theme
 * gets a grey glow instead of a hue it does not have.
 */
internal fun mistGlow(accent: Color, dark: Boolean): List<MistLight> {
    val (_, chroma, hue) = accent.toOklch()
    val tint = (chroma / ReferenceChroma).coerceIn(0f, 1f)
    return (if (dark) MistGlowDark else MistGlowLight).map { recipe ->
        MistLight(oklch(recipe.lightness, recipe.chroma * tint, hue + recipe.hueShift), recipe)
    }
}

/** OKLCH (lightness, chroma, hue in degrees) of an sRGB colour. */
internal fun Color.toOklch(): Triple<Float, Float, Float> {
    val r = red.linear()
    val g = green.linear()
    val b = blue.linear()
    val l = cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
    val m = cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
    val s = cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
    val lightness = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s
    val a = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s
    val bb = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s
    val hue = (atan2(bb, a) * 180 / PI).let { if (it < 0) it + 360 else it }
    return Triple(lightness.toFloat(), sqrt(a * a + bb * bb).toFloat(), hue.toFloat())
}

/** Colour components used to interpolate the settings paper gradient. */
@Immutable
internal class Oklab(private val l: Float, private val a: Float, private val b: Float) {
    fun mix(other: Oklab, t: Float) = Oklab(l + (other.l - l) * t, a + (other.a - a) * t, b + (other.b - b) * t)

    fun color(): Color = oklab(l, a, b)
}

internal fun Color.toOklab(): Oklab {
    val (lightness, chroma, hue) = toOklch()
    return oklchToOklab(lightness, chroma, hue)
}

/** An sRGB colour from OKLCH, clipped into the gamut channel by channel. */
internal fun oklch(lightness: Float, chroma: Float, hue: Float): Color =
    oklchToOklab(lightness, chroma, hue).color()

private fun oklchToOklab(lightness: Float, chroma: Float, hue: Float): Oklab {
    val radians = hue * PI / 180
    return Oklab(lightness, (chroma * cos(radians)).toFloat(), (chroma * sin(radians)).toFloat())
}

/** An sRGB colour from OKLab, clipped into the gamut channel by channel. */
private fun oklab(lightness: Float, a: Float, b: Float): Color {
    val l = (lightness + 0.3963377774 * a + 0.2158037573 * b).pow(3)
    val m = (lightness - 0.1055613458 * a - 0.0638541728 * b).pow(3)
    val s = (lightness - 0.0894841775 * a - 1.2914855480 * b).pow(3)
    return Color(
        red = (4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s).encoded(),
        green = (-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s).encoded(),
        blue = (-0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s).encoded(),
    )
}

private fun Float.linear(): Double = if (this <= 0.04045f) this / 12.92 else ((this + 0.055) / 1.055).pow(2.4)

private fun Double.encoded(): Float {
    val c = coerceIn(0.0, 1.0)
    return (if (c <= 0.0031308) c * 12.92 else 1.055 * c.pow(1 / 2.4) - 0.055).toFloat().coerceIn(0f, 1f)
}

/**
 * A disc of radius [disc] blurred by a Gaussian of [sigma] (both as fractions of the gradient's radius), as
 * radial gradient stops: what CSS's `filter: blur()` makes of a filled circle, with the tail trimmed to reach zero
 * at the edge. The colour stays and only the alpha falls, so the gradient cannot band in hue. The soft lights of
 * the new-session page are drawn with these: no blur pass, no offscreen layer.
 */
internal fun blurredDisc(color: Color, disc: Float, sigma: Float): Array<Pair<Float, Color>> {
    val scale = 1f / (sigma * sqrt(2f))
    fun cover(r: Float): Float = 0.5f * (erf((disc - r) * scale) + erf((disc + r) * scale))
    val peak = cover(0f)
    val tail = cover(1f)
    return Array(SoftLightStops + 1) { step ->
        val t = step / SoftLightStops.toFloat()
        val alpha = if (step == SoftLightStops) 0f else ((cover(t) - tail) / (1f - tail)).coerceIn(0f, peak)
        t to color.copy(alpha = alpha * color.alpha)
    }
}

/** Enough stops that the curve reads smooth across a 500 dp light. */
private const val SoftLightStops = 24

/** Abramowitz and Stegun 7.1.26: the error function to within 1.5e-7. */
private fun erf(x: Float): Float {
    val sign = if (x < 0) -1f else 1f
    val a = abs(x)
    val t = 1f / (1f + 0.3275911f * a)
    val poly = t * (0.254829592f + t * (-0.284496736f + t * (1.421413741f + t * (-1.453152027f + t * 1.061405429f))))
    return sign * (1f - poly * exp(-a * a))
}
