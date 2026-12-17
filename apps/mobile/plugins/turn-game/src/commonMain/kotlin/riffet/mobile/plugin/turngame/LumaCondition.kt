package riffet.mobile.plugin.turngame

import riffet.mobile.plugin.GrayFrame
import riffet.mobile.plugin.RectNorm
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull

/**
 * Mean brightness of a normalized ROI over a [GrayFrame] (0..255 per pixel).
 *
 * Pure Kotlin so the threshold logic is unit-testable without a device. The pixel mapping mirrors
 * [riffet.mobile.plugin.FrameDiff.compare] exactly (the `/1000` inclusive convention) so a luma gate
 * samples the same region the change detector reports on.
 */
object RoiLuma {
    fun mean(frame: GrayFrame, roi: RectNorm): Double {
        val clamped = roi.clamp()
        val x0 = (clamped.left * frame.width / 1000).coerceIn(0, frame.width - 1)
        val x1 = ((clamped.right + 1) * frame.width / 1000).coerceIn(x0 + 1, frame.width)
        val y0 = (clamped.top * frame.height / 1000).coerceIn(0, frame.height - 1)
        val y1 = ((clamped.bottom + 1) * frame.height / 1000).coerceIn(y0 + 1, frame.height)

        var sum = 0L
        var count = 0
        for (y in y0 until y1) {
            val rowOffset = y * frame.width
            for (x in x0 until x1) {
                sum += frame.luma[rowOffset + x].toInt() and 0xFF
                count++
            }
        }
        return if (count == 0) 0.0 else sum.toDouble() / count.toDouble()
    }
}

/**
 * Deterministic turn signal: the ROI's mean luma crosses [threshold].
 *
 * Typical use: wait for Hearthstone's green End Turn button or Dou Dizhu's highlighted 出牌
 * button to light up (`mode = "above"`), or for a dimmed/disabled button to darken (`"below"`).
 * Unlike `waitRoiChange`, this does not depend on a baseline frame or animation diff ratio.
 */
data class LumaCondition(
    val roi: RectNorm,
    /** [MODE_ABOVE] or [MODE_BELOW]. */
    val mode: String,
    /** Mean-luma cutoff in 0..255; the gate fires when the mean reaches it. */
    val threshold: Double,
) {
    init {
        require(mode == MODE_ABOVE || mode == MODE_BELOW) {
            "lumaCondition.mode must be 'above' or 'below', was '$mode'"
        }
        require(threshold in 0.0..255.0) { "lumaCondition.threshold must be within 0..255, was $threshold" }
    }

    fun mean(frame: GrayFrame): Double = RoiLuma.mean(frame, roi)

    fun matchesMean(meanLuma: Double): Boolean = when (mode) {
        // Reaching the cutoff counts as crossing; real frames rarely sit exactly on the value.
        MODE_ABOVE -> meanLuma >= threshold
        MODE_BELOW -> meanLuma <= threshold
        else -> false
    }

    fun matches(frame: GrayFrame): Boolean = matchesMean(mean(frame))

    companion object {
        const val MODE_ABOVE = "above"
        const val MODE_BELOW = "below"

        /**
         * Parses the `lumaCondition` wire object. Returns `null` when absent; throws
         * [IllegalArgumentException] for a present but malformed condition (the op maps it to
         * `INVALID_ARGUMENT`). A missing `roi` falls back to [defaultRoi] (the profile's
         * `turnButtonRoi`).
         */
        fun parse(element: JsonElement?, defaultRoi: RectNorm? = null): LumaCondition? {
            if (element == null) return null
            val o = element as? JsonObject
                ?: throw IllegalArgumentException("lumaCondition must be an object")
            val roiElement = o["roi"]
            val roi = when {
                roiElement == null -> defaultRoi
                    ?: throw IllegalArgumentException("lumaCondition.roi is required: {left,top,right,bottom} in 0..999")
                else -> CardActionCodec.parseRect(roiElement)
                    ?: throw IllegalArgumentException("lumaCondition.roi must be {left,top,right,bottom} in 0..999")
            }

            val modeToken = (o["mode"] as? JsonPrimitive)
                ?.takeIf { it !is kotlinx.serialization.json.JsonNull }
                ?.contentOrNull
                ?.lowercase()
                ?.filter { it.isLetterOrDigit() }
            val mode = when (modeToken) {
                "above", "gt", "brighter", "bright", "up" -> MODE_ABOVE
                "below", "lt", "darker", "dark", "down" -> MODE_BELOW
                null -> throw IllegalArgumentException("lumaCondition.mode must be 'above' or 'below'")
                else -> throw IllegalArgumentException("lumaCondition.mode must be 'above' or 'below', got '$modeToken'")
            }

            val threshold = (o["threshold"] as? JsonPrimitive)
                ?.takeIf { it !is kotlinx.serialization.json.JsonNull }
                ?.doubleOrNull
                ?: throw IllegalArgumentException("lumaCondition.threshold must be a number from 0 to 255")
            if (threshold !in 0.0..255.0) {
                throw IllegalArgumentException("lumaCondition.threshold must be within 0..255, was $threshold")
            }
            return LumaCondition(roi = roi, mode = mode, threshold = threshold)
        }
    }
}
