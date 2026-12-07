package riffet.ui.theme

import androidx.compose.runtime.Immutable
import androidx.compose.ui.graphics.Color
import riffet.ui.design.PlaceDarkBase
import riffet.ui.design.PlaceDarkGlow
import riffet.ui.design.PlaceDarkMini
import riffet.ui.design.PlaceFieldVivid
import riffet.ui.design.PlaceGlowRecipe
import riffet.ui.design.PlaceHues
import riffet.ui.design.PlaceLightBase
import riffet.ui.design.PlaceLightGlow
import riffet.ui.design.PlaceLightMini
import riffet.ui.design.PlaceMiniVivid
import riffet.ui.design.PlaceVivid
import riffet.ui.design.PlaceVividDays

/*
 * 画面's colour field for a project (docs/design/system/mobile.md §9.13): one of eight low-chroma hues picked by
 * the project's name, faded by how long it has been idle. Light or dark is the theme's mode; the project only sets
 * the hue. The values are in `MOBILE_PLACE` (mobile-styles.ts).
 */

/** A project's hue: the same name always lands on the same one of the eight. */
internal fun placeHue(name: String): Float {
    // FNV-1a over the UTF-16 units, as the design page hashes names.
    var hash = 2166136261u
    for (unit in name) {
        hash = hash xor unit.code.toUInt()
        hash *= 16777619u
    }
    return PlaceHues[(hash % PlaceHues.size.toUInt()).toInt()]
}

/** How much colour a project keeps, 0–1, from the days since it was last active (null: never). */
internal fun placeVividness(idleDays: Float?): Float {
    if (idleDays == null) return PlaceVivid.last()
    val step = PlaceVividDays.indexOfFirst { idleDays <= it }
    return if (step < 0) PlaceVivid.last() else PlaceVivid[step]
}

/** One light of the field with its colour resolved. */
@Immutable
internal class PlaceLight(val color: Color, val recipe: PlaceGlowRecipe)

/** A project's field: the gradient's stops above the page colour, and the lights over it. */
@Immutable
internal class PlaceField(val base: List<Color>, val lights: List<PlaceLight>, val dark: Boolean)

/** The page's field for a project of [hue] and [vividness] in the light or dark mode. */
internal fun placeField(hue: Float, vividness: Float, dark: Boolean): PlaceField {
    val v = PlaceFieldVivid[0] + PlaceFieldVivid[1] * vividness
    val base = (if (dark) PlaceDarkBase else PlaceLightBase).map { (lightness, chroma) -> oklch(lightness, chroma * v, hue) }
    return PlaceField(base, (if (dark) PlaceDarkGlow else PlaceLightGlow).map { it.resolve(hue, v) }, dark)
}

/** The lights of a project's card in the overview; positions and sizes are fractions of the card. */
internal fun placeMiniLights(hue: Float, vividness: Float, dark: Boolean): List<PlaceLight> {
    val v = PlaceMiniVivid[0] + PlaceMiniVivid[1] * vividness
    return (if (dark) PlaceDarkMini else PlaceLightMini).map { it.resolve(hue, v) }
}

private fun PlaceGlowRecipe.resolve(hue: Float, v: Float) = PlaceLight(oklch(lightness, chroma * v, hue + hueShift), this)
