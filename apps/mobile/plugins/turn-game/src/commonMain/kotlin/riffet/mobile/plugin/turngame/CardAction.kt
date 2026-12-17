package riffet.mobile.plugin.turngame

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
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull

/**
 * Semantic card-game actions accepted by the `play` op.
 *
 * These are game-intent primitives; [TurnGamePlugin] lowers them onto the host [Actuator]
 * (`TapPoint` / `GesturePlanner.arcDrag` → `DragStroke`) and [VisionPipe] wait calls.
 */
sealed interface CardAction {
    companion object {
        /** Hard cap on actions in one `play` call; the server bridge enforces the same 64. */
        const val MAX_ACTIONS = 64
    }

    /** Tap a point: skill, End Turn, claim 碰/杠/胡, or select a card. */
    data class Tap(
        val point: PointNorm,
        val holdMs: Long = 50L,
        val label: String? = null,
    ) : CardAction

    /**
     * Curved card drag (hand → board/target, or Mahjong discard). Uses
     * [riffet.mobile.plugin.GesturePlanner.arcDrag]; negative [arcHeight] lifts upward.
     */
    data class DragCard(
        val from: PointNorm,
        val to: PointNorm,
        val arcHeight: Int = -80,
        val durationMs: Long = 380L,
        val label: String? = null,
    ) : CardAction

    /** Multi-select several cards then tap the confirm/play button (Dou Dizhu / Mahjong). */
    data class SelectAndPlay(
        val cardPoints: List<PointNorm>,
        val confirmPoint: PointNorm,
        val tapDelayMs: Long = 120L,
        val label: String? = null,
    ) : CardAction

    /** Explicitly wait for a region's deal/play animation to settle. */
    data class WaitStable(
        val roi: RectNorm = RectNorm.FULL,
        val timeoutMs: Long = 5_000L,
    ) : CardAction
}

// Bare-name aliases so callers can use `Tap(...)` / `DragCard(...)` without the `CardAction.`
// qualifier as well as the nested `CardAction.Tap` form.
typealias Tap = CardAction.Tap
typealias DragCard = CardAction.DragCard
typealias SelectAndPlay = CardAction.SelectAndPlay
typealias WaitStable = CardAction.WaitStable

/**
 * Decodes the `actions` JSON array from a `plugin.call` args object. The wire format is flexible:
 * a `type` discriminator (`tap` / `drag_card` / `select_and_play` / `wait_stable`, plus camelCase
 * and aliases) and both camelCase/snake_case field names; points/rects accept objects or arrays.
 */
object CardActionCodec {
    fun decodeActions(element: JsonElement?): List<CardAction> {
        val array = element as? JsonArray
            ?: throw IllegalArgumentException("play.actions must be an array")
        if (array.size > CardAction.MAX_ACTIONS) {
            throw IllegalArgumentException(
                "play.actions must contain at most ${CardAction.MAX_ACTIONS} items, got ${array.size}",
            )
        }
        return array.map { decodeAction(it) }
    }

    fun decodeAction(element: JsonElement): CardAction {
        val o = element as? JsonObject
            ?: throw IllegalArgumentException("each action must be a JSON object")
        // Collapse camelCase / snake_case / kebab / spaces to a single lowercased token so
        // "dragCard", "drag_card" and "drag-card" all resolve to the same action.
        val type = o.str("type", "action", "kind", "op")
            ?.lowercase()
            ?.filter { it.isLetterOrDigit() }
        return when (type) {
            "tap", "click", "tappoint" -> decodeTap(o)
            "drag", "dragcard", "swipe" -> decodeDrag(o)
            "selectandplay", "selectplay", "multitap", "select" -> decodeSelect(o)
            "waitstable", "wait", "stable" -> decodeWait(o)
            null -> infer(o)
            else -> throw IllegalArgumentException("unknown card action type '$type'")
        }
    }

    private fun infer(o: JsonObject): CardAction = when {
        o.containsKeyAny("cardPoints", "card_points", "points") && o.containsKeyAny("confirmPoint", "confirm_point", "confirm") ->
            decodeSelect(o)
        o.containsKeyAny("from", "start") && o.containsKeyAny("to", "end", "target") ->
            decodeDrag(o)
        o.containsKeyAny("roi", "region") || o.containsKey("timeoutMs") -> decodeWait(o)
        else -> decodeTap(o)
    }

    private fun decodeTap(o: JsonObject): CardAction {
        val point = o.point("point", "at", "target", "coords")
            ?: throw IllegalArgumentException("tap action requires a point {x,y}")
        return CardAction.Tap(
            point = point,
            holdMs = o.long("holdMs", "hold_ms", "hold") ?: 50L,
            label = o.str("label", "text", "name"),
        )
    }

    private fun decodeDrag(o: JsonObject): CardAction {
        val from = o.point("from", "start", "source")
            ?: throw IllegalArgumentException("drag action requires 'from' point")
        val to = o.point("to", "end", "target", "destination")
            ?: throw IllegalArgumentException("drag action requires 'to' point")
        return CardAction.DragCard(
            from = from,
            to = to,
            arcHeight = o.int("arcHeight", "arc_height") ?: -80,
            durationMs = o.long("durationMs", "duration_ms", "duration") ?: 380L,
            label = o.str("label", "text", "name"),
        )
    }

    private fun decodeSelect(o: JsonObject): CardAction {
        val cards = o.array("cardPoints", "card_points", "points")
            ?.mapNotNull { parsePoint(it) }
            ?: throw IllegalArgumentException("select_and_play requires cardPoints array")
        if (cards.isEmpty()) throw IllegalArgumentException("select_and_play cardPoints must not be empty")
        val confirm = o.point("confirmPoint", "confirm_point", "confirm")
            ?: throw IllegalArgumentException("select_and_play requires confirmPoint")
        return CardAction.SelectAndPlay(
            cardPoints = cards,
            confirmPoint = confirm,
            tapDelayMs = o.long("tapDelayMs", "tap_delay_ms", "delayMs", "delay") ?: 120L,
            label = o.str("label", "text", "name"),
        )
    }

    private fun decodeWait(o: JsonObject): CardAction = CardAction.WaitStable(
        roi = o.rect("roi", "region", "rect") ?: RectNorm.FULL,
        timeoutMs = o.long("timeoutMs", "timeout_ms", "timeout") ?: 5_000L,
    )

    // -- primitive / geometry helpers shared with the plugin arg parsing -----------------------

    fun parsePoint(element: JsonElement?): PointNorm? {
        return when (val e = element) {
            is JsonObject -> {
                val x = e.int("x", "left")
                val y = e.int("y", "top")
                if (x != null && y != null) PointNorm(x, y) else null
            }
            is JsonArray -> if (e.size >= 2) {
                val x = e[0].jsonPrimitive.intOrNull
                val y = e[1].jsonPrimitive.intOrNull
                if (x != null && y != null) PointNorm(x, y) else null
            } else null
            else -> null
        }
    }

    fun parseRectList(element: JsonElement?): List<RectNorm>? =
        (element as? JsonArray)?.mapNotNull { parseRect(it) }

    fun parseRect(element: JsonElement?): RectNorm? {
        return when (val e = element) {
            is JsonObject -> {
                val left = e.int("left", "x")
                val top = e.int("top", "y")
                val right = e.int("right", "width")?.let { w -> e.int("right") ?: (left?.plus(w)) }
                val bottom = e.int("bottom", "height")?.let { h -> e.int("bottom") ?: (top?.plus(h)) }
                if (left != null && top != null && right != null && bottom != null) {
                    RectNorm(left, top, right, bottom)
                } else null
            }
            is JsonArray -> if (e.size >= 4) {
                val l = e[0].jsonPrimitive.intOrNull
                val t = e[1].jsonPrimitive.intOrNull
                val r = e[2].jsonPrimitive.intOrNull
                val b = e[3].jsonPrimitive.intOrNull
                if (l != null && t != null && r != null && b != null) RectNorm(l, t, r, b) else null
            } else null
            else -> null
        }
    }

    private fun JsonObject.point(vararg keys: String): PointNorm? =
        keys.firstNotNullOfOrNull { parsePoint(this[it]) }

    private fun JsonObject.rect(vararg keys: String): RectNorm? =
        keys.firstNotNullOfOrNull { parseRect(this[it]) }

    private fun JsonObject.array(vararg keys: String): JsonArray? =
        keys.firstNotNullOfOrNull { (this[it] as? JsonArray) }

    private fun JsonObject.containsKeyAny(vararg keys: String): Boolean = keys.any { it in this }

    private fun JsonObject.str(vararg keys: String): String? = keys.firstNotNullOfOrNull { key ->
        (this[key] as? JsonPrimitive)?.takeIf { it !is kotlinx.serialization.json.JsonNull }?.contentOrNull
            ?.takeIf { it.isNotEmpty() }
    }

    private fun JsonObject.int(vararg keys: String): Int? = keys.firstNotNullOfOrNull { key ->
        (this[key] as? JsonPrimitive)?.takeIf { it !is kotlinx.serialization.json.JsonNull }?.intOrNull
    }

    private fun JsonObject.long(vararg keys: String): Long? = keys.firstNotNullOfOrNull { key ->
        (this[key] as? JsonPrimitive)?.takeIf { it !is kotlinx.serialization.json.JsonNull }?.longOrNull
    }

    fun JsonObject.double(vararg keys: String): Double? = keys.firstNotNullOfOrNull { key ->
        (this[key] as? JsonPrimitive)?.takeIf { it !is kotlinx.serialization.json.JsonNull }?.doubleOrNull
    }

    fun JsonObject.boolean(vararg keys: String): Boolean? = keys.firstNotNullOfOrNull { key ->
        (this[key] as? JsonPrimitive)?.takeIf { it !is kotlinx.serialization.json.JsonNull }?.booleanOrNull
    }
}
