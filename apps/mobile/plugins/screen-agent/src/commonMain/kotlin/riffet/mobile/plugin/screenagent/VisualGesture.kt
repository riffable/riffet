package riffet.mobile.plugin.screenagent

import riffet.mobile.plugin.PointNorm
import riffet.mobile.plugin.RectNorm
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/**
 * Domain-agnostic canvas / visual gestures accepted by the `act_gestures` op.
 *
 * Coordinates are normalized to `0..999`. These are generic input primitives (tap, curved drag,
 * multi-tap, wait-for-stable); nothing here names a vertical domain.
 */
sealed interface VisualGesture {
    companion object {
        /** Hard cap on gestures in one call; the server bridge enforces the same 64. */
        const val MAX_GESTURES = 64
    }

    /** Single point tap (optionally a long press via [holdMs]). */
    data class Tap(
        val point: PointNorm,
        val holdMs: Long = 50L,
        val label: String? = null,
    ) : VisualGesture

    /**
     * Curved drag from [from] to [to] via [riffet.mobile.plugin.GesturePlanner.arcDrag]; a
     * negative [arcHeight] lifts the path upward.
     */
    data class ArcDrag(
        val from: PointNorm,
        val to: PointNorm,
        val arcHeight: Int = -80,
        val durationMs: Long = 380L,
        val label: String? = null,
    ) : VisualGesture

    /** Sequential taps at [points] with [tapDelayMs] between them. */
    data class MultiTap(
        val points: List<PointNorm>,
        val tapDelayMs: Long = 120L,
        val holdMs: Long = 50L,
        val label: String? = null,
    ) : VisualGesture

    /** Waits for the pixels in [roi] to stop changing. */
    data class WaitStable(
        val roi: RectNorm = RectNorm.FULL,
        val timeoutMs: Long = 5_000L,
    ) : VisualGesture
}

/**
 * Decodes the `gestures` JSON array from a `plugin.call` args object. The wire format is flexible:
 * a `type` discriminator (`tap` / `arc_drag` / `drag` / `multi_tap` / `wait_stable`, plus
 * camelCase/aliases) and both camelCase/snake_case field names; points and rects accept objects or
 * arrays via [VisualGeometry].
 */
object VisualGestureCodec {
    fun decodeGestures(element: JsonElement?): List<VisualGesture> {
        val array = element as? JsonArray
            ?: throw IllegalArgumentException("act_gestures.gestures must be an array")
        if (array.isEmpty()) {
            throw IllegalArgumentException("act_gestures.gestures must contain at least 1 item")
        }
        if (array.size > VisualGesture.MAX_GESTURES) {
            throw IllegalArgumentException(
                "act_gestures.gestures must contain at most ${VisualGesture.MAX_GESTURES} items, got ${array.size}",
            )
        }
        return array.map { decodeGesture(it) }
    }

    fun decodeGesture(element: JsonElement): VisualGesture {
        val o = element as? JsonObject
            ?: throw IllegalArgumentException("each gesture must be a JSON object")
        // Collapse camelCase / snake_case / kebab / spaces to a single lowercased token so
        // "arcDrag", "arc_drag" and "arc-drag" all resolve to the same gesture.
        val type = o.vsStr("type", "action", "kind", "op")
            ?.lowercase()
            ?.filter { it.isLetterOrDigit() }
        return when (type) {
            "tap", "click", "tappoint", "touch" -> decodeTap(o)
            "arcdrag", "drag", "swipe", "curvedrag" -> decodeArcDrag(o)
            "multitap", "multiclick", "tapsequence" -> decodeMultiTap(o)
            "waitstable", "wait", "stable" -> decodeWaitStable(o)
            null -> infer(o)
            else -> throw IllegalArgumentException("unknown gesture type '$type'")
        }
    }

    private fun infer(o: JsonObject): VisualGesture = when {
        o["points"] != null && o["points"] is JsonArray -> decodeMultiTap(o)
        o.containsKey("from") || o.containsKey("start") -> decodeArcDrag(o)
        o.containsKey("roi") || o.containsKey("timeoutMs") || o.containsKey("timeout_ms") -> decodeWaitStable(o)
        else -> decodeTap(o)
    }

    private fun decodeTap(o: JsonObject): VisualGesture.Tap {
        val point = VisualGeometry.parsePoint(o["point"] ?: o["at"] ?: o["target"] ?: o["coords"])
            ?: throw IllegalArgumentException("tap gesture requires a point {x,y}")
        return VisualGesture.Tap(
            point = point,
            holdMs = o.vsLong("holdMs", "hold_ms", "hold") ?: 50L,
            label = o.vsStr("label", "text", "name"),
        )
    }

    private fun decodeArcDrag(o: JsonObject): VisualGesture.ArcDrag {
        val from = VisualGeometry.parsePoint(o["from"] ?: o["start"] ?: o["source"])
            ?: throw IllegalArgumentException("arc_drag gesture requires 'from' point")
        val to = VisualGeometry.parsePoint(o["to"] ?: o["end"] ?: o["target"] ?: o["destination"])
            ?: throw IllegalArgumentException("arc_drag gesture requires 'to' point")
        return VisualGesture.ArcDrag(
            from = from,
            to = to,
            arcHeight = o.vsInt("arcHeight", "arc_height") ?: -80,
            durationMs = o.vsLong("durationMs", "duration_ms", "duration") ?: 380L,
            label = o.vsStr("label", "text", "name"),
        )
    }

    private fun decodeMultiTap(o: JsonObject): VisualGesture.MultiTap {
        val rawPoints = (o["points"] as? JsonArray)
            ?: throw IllegalArgumentException("multi_tap gesture requires a points array")
        val points = rawPoints.mapNotNull { VisualGeometry.parsePoint(it) }
        if (points.isEmpty()) {
            throw IllegalArgumentException("multi_tap gesture points must not be empty")
        }
        return VisualGesture.MultiTap(
            points = points,
            tapDelayMs = o.vsLong("tapDelayMs", "tap_delay_ms", "delayMs", "delay") ?: 120L,
            holdMs = o.vsLong("holdMs", "hold_ms", "hold") ?: 50L,
            label = o.vsStr("label", "text", "name"),
        )
    }

    private fun decodeWaitStable(o: JsonObject): VisualGesture.WaitStable =
        VisualGesture.WaitStable(
            roi = VisualGeometry.parseRect(o["roi"] ?: o["region"] ?: o["rect"]) ?: RectNorm.FULL,
            timeoutMs = o.vsLong("timeoutMs", "timeout_ms", "timeout") ?: 5_000L,
        )
}
