package riffet.mobile.plugin.screenagent

import riffet.mobile.plugin.GrayFrame
import riffet.mobile.plugin.PointNorm
import riffet.mobile.plugin.RectNorm
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull

/**
 * Domain-agnostic normalized geometry codecs for the visual primitives.
 *
 * Coordinates are normalized to `0..999` on both axes. Every parser accepts both the object form
 * (`{left,top,right,bottom}` / `{x,y}`) and the compact array form (`[l,t,r,b]` / `[x,y]`); the
 * object form also tolerates `x/y` and `width/height` naming.
 */
object VisualGeometry {
    fun parsePoint(element: JsonElement?): PointNorm? {
        return when (val e = element) {
            is JsonObject -> {
                val x = e.vsInt("x", "left")
                val y = e.vsInt("y", "top")
                if (x != null && y != null) PointNorm(x, y) else null
            }
            is JsonArray -> if (e.size >= 2) {
                val x = (e[0] as? JsonPrimitive)?.intOrNull
                val y = (e[1] as? JsonPrimitive)?.intOrNull
                if (x != null && y != null) PointNorm(x, y) else null
            } else null
            else -> null
        }
    }

    fun parseRect(element: JsonElement?): RectNorm? {
        return when (val e = element) {
            is JsonObject -> {
                val left = e.vsInt("left", "x")
                val top = e.vsInt("top", "y")
                val width = e.vsInt("width", "w")
                val height = e.vsInt("height", "h")
                val right = e.vsInt("right") ?: width?.let { w -> left?.plus(w) }
                val bottom = e.vsInt("bottom") ?: height?.let { h -> top?.plus(h) }
                if (left != null && top != null && right != null && bottom != null) {
                    RectNorm(left, top, right, bottom)
                } else null
            }
            is JsonArray -> if (e.size >= 4) {
                val l = (e[0] as? JsonPrimitive)?.intOrNull
                val t = (e[1] as? JsonPrimitive)?.intOrNull
                val r = (e[2] as? JsonPrimitive)?.intOrNull
                val b = (e[3] as? JsonPrimitive)?.intOrNull
                if (l != null && t != null && r != null && b != null) RectNorm(l, t, r, b) else null
            } else null
            else -> null
        }
    }

    /** Parses a `rois` array; elements that are not valid rectangles are skipped. */
    fun parseRectList(element: JsonElement?): List<RectNorm> =
        (element as? JsonArray)?.mapNotNull { parseRect(it) } ?: emptyList()
}

/** Mean brightness of a normalized ROI over a [GrayFrame] (0..255 per pixel). */
object VisualRoiLuma {
    fun mean(frame: GrayFrame, roi: RectNorm, sourceWidth: Int = frame.width, sourceHeight: Int = frame.height): Double {
        // AUTO_MIRROR fits the source at its original aspect ratio, centered in the frame.
        // SurfaceControl and uncropped callers use the entire frame.
        require(sourceWidth > 0 && sourceHeight > 0)
        val width = minOf(frame.width, frame.height * sourceWidth / sourceHeight).coerceAtLeast(1)
        val height = minOf(frame.height, frame.width * sourceHeight / sourceWidth).coerceAtLeast(1)
        val left = (frame.width - width) / 2
        val top = (frame.height - height) / 2
        val clamped = roi.clamp()
        val x0 = left + clamped.left * width / 1000
        val x1 = (left + (clamped.right + 1) * width / 1000).coerceAtLeast(x0 + 1)
        val y0 = top + clamped.top * height / 1000
        val y1 = (top + (clamped.bottom + 1) * height / 1000).coerceAtLeast(y0 + 1)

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
 * Threshold gate on the mean luma of a normalized region: the condition fires when the ROI's
 * average brightness crosses [threshold] in [mode]. Pure Kotlin so it is unit-testable without a
 * device; the pixel mapping mirrors [riffet.mobile.plugin.FrameDiff.compare].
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
        require(threshold in 0.0..255.0) {
            "lumaCondition.threshold must be within 0..255, was $threshold"
        }
    }

    fun mean(frame: GrayFrame): Double = VisualRoiLuma.mean(frame, roi)

    fun matchesMean(meanLuma: Double): Boolean = when (mode) {
        // Reaching the cutoff counts as crossing; real frames rarely sit exactly on the value.
        MODE_ABOVE -> meanLuma >= threshold
        MODE_BELOW -> meanLuma <= threshold
        else -> false
    }

    companion object {
        const val MODE_ABOVE = "above"
        const val MODE_BELOW = "below"

        /**
         * Parses the `lumaCondition` wire object. Returns `null` when absent; throws
         * [IllegalArgumentException] for a present but malformed condition (the op maps it to
         * `INVALID_ARGUMENT`). A missing `roi` falls back to [defaultRoi].
         */
        fun parse(element: JsonElement?, defaultRoi: RectNorm? = null): LumaCondition? {
            if (element == null) return null
            val o = element as? JsonObject
                ?: throw IllegalArgumentException("lumaCondition must be an object")
            val roiElement = o["roi"]
            val roi = when {
                roiElement == null -> defaultRoi
                    ?: throw IllegalArgumentException(
                        "lumaCondition.roi is required: {left,top,right,bottom} in 0..999",
                    )
                else -> VisualGeometry.parseRect(roiElement)
                    ?: throw IllegalArgumentException(
                        "lumaCondition.roi must be {left,top,right,bottom} in 0..999",
                    )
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
                else -> throw IllegalArgumentException(
                    "lumaCondition.mode must be 'above' or 'below', got '$modeToken'",
                )
            }

            val threshold = (o["threshold"] as? JsonPrimitive)
                ?.takeIf { it !is kotlinx.serialization.json.JsonNull }
                ?.doubleOrNull
                ?: throw IllegalArgumentException("lumaCondition.threshold must be a number from 0 to 255")
            if (threshold !in 0.0..255.0) {
                throw IllegalArgumentException(
                    "lumaCondition.threshold must be within 0..255, was $threshold",
                )
            }
            return LumaCondition(roi = roi, mode = mode, threshold = threshold)
        }
    }
}

// -- tolerant JSON accessors shared by the visual codecs and handlers --------------------------

internal fun JsonObject.vsStr(vararg keys: String): String? = keys.firstNotNullOfOrNull { key ->
    (this[key] as? JsonPrimitive)
        ?.takeIf { it !is kotlinx.serialization.json.JsonNull }
        ?.contentOrNull
        ?.takeIf { it.isNotEmpty() }
}

internal fun JsonObject.vsInt(vararg keys: String): Int? = keys.firstNotNullOfOrNull { key ->
    (this[key] as? JsonPrimitive)
        ?.takeIf { it !is kotlinx.serialization.json.JsonNull }
        ?.intOrNull
}

internal fun JsonObject.vsLong(vararg keys: String): Long? = keys.firstNotNullOfOrNull { key ->
    (this[key] as? JsonPrimitive)
        ?.takeIf { it !is kotlinx.serialization.json.JsonNull }
        ?.longOrNull
}

internal fun JsonObject.vsDouble(vararg keys: String): Double? = keys.firstNotNullOfOrNull { key ->
    (this[key] as? JsonPrimitive)
        ?.takeIf { it !is kotlinx.serialization.json.JsonNull }
        ?.doubleOrNull
}

internal fun JsonObject.vsBool(vararg keys: String): Boolean? = keys.firstNotNullOfOrNull { key ->
    (this[key] as? JsonPrimitive)
        ?.takeIf { it !is kotlinx.serialization.json.JsonNull }
        ?.booleanOrNull
}
