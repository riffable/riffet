package riffet.mobile.plugin.turngame

import riffet.mobile.plugin.GrayFrame
import riffet.mobile.plugin.RectNorm
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class LumaConditionTest {
    private val json = Json { ignoreUnknownKeys = true }

    private fun grayFrame(width: Int, height: Int, fill: Int, paint: ((Int, Int) -> Int)? = null): GrayFrame {
        val luma = ByteArray(width * height) { i ->
            val x = i % width
            val y = i / width
            val value = paint?.invoke(x, y) ?: fill
            value.coerceIn(0, 255).toByte()
        }
        return GrayFrame(width, height, luma, timestampMs = 1L)
    }

    @Test
    fun `mean of a uniform frame is its luma value`() {
        val frame = grayFrame(8, 8, 200)
        assertEquals(200.0, RoiLuma.mean(frame, RectNorm.FULL), 1e-9)
    }

    @Test
    fun `mean samples only the normalized ROI using the FrameDiff mapping`() {
        val frame = grayFrame(4, 4, 10) { x, _ -> if (x < 2) 200 else 10 }
        // left 0..499 maps to columns 0..1 on a 4 px frame.
        assertEquals(200.0, RoiLuma.mean(frame, RectNorm(0, 0, 499, 999)), 1e-9)
        // Full width mixes the bright and dark columns: (2*200 + 2*10) / 4.
        assertEquals(105.0, RoiLuma.mean(frame, RectNorm.FULL), 1e-9)
    }

    @Test
    fun `condition above and below compare against the threshold inclusively`() {
        val bright = grayFrame(4, 4, 240)
        val dark = grayFrame(4, 4, 20)
        val above = LumaCondition(RectNorm.FULL, LumaCondition.MODE_ABOVE, 180.0)
        assertTrue(above.matches(bright))
        assertFalse(above.matches(dark))
        // Equality reaches the cutoff.
        val exact = grayFrame(4, 4, 180)
        assertTrue(above.matches(exact))

        val below = LumaCondition(RectNorm.FULL, LumaCondition.MODE_BELOW, 60.0)
        assertTrue(below.matches(dark))
        assertFalse(below.matches(bright))
    }

    @Test
    fun `rejects unknown mode and out-of-range threshold`() {
        assertFailsWith<IllegalArgumentException> {
            LumaCondition(RectNorm.FULL, "sideways", 100.0)
        }
        assertFailsWith<IllegalArgumentException> {
            LumaCondition(RectNorm.FULL, "above", 256.0)
        }
        assertFailsWith<IllegalArgumentException> {
            LumaCondition(RectNorm.FULL, "below", -1.0)
        }
    }

    @Test
    fun `parses wire object with array roi and mode aliases`() {
        val parsed = LumaCondition.parse(
            json.parseToJsonElement(
                """{"roi":[852,388,978,612],"mode":"gt","threshold":150}""",
            ),
        )!!
        assertEquals(RectNorm(852, 388, 978, 612), parsed.roi)
        assertEquals(LumaCondition.MODE_ABOVE, parsed.mode)
        assertEquals(150.0, parsed.threshold, 1e-9)

        val dark = LumaCondition.parse(
            json.parseToJsonElement("""{"roi":{"left":0,"top":0,"right":10,"bottom":10},"mode":"dark","threshold":40}"""),
        )!!
        assertEquals(LumaCondition.MODE_BELOW, dark.mode)
    }

    @Test
    fun `returns null when absent and throws on malformed condition`() {
        assertEquals(null, LumaCondition.parse(null))
        assertFailsWith<IllegalArgumentException> {
            LumaCondition.parse(json.parseToJsonElement("""{"mode":"above","threshold":100}"""))
        }
        assertFailsWith<IllegalArgumentException> {
            LumaCondition.parse(json.parseToJsonElement("""{"roi":[0,0,1,1],"mode":"above"}"""))
        }
        assertFailsWith<IllegalArgumentException> {
            LumaCondition.parse(json.parseToJsonElement("""{"roi":[0,0,1,1],"mode":"middle","threshold":1}"""))
        }
        // A present JSON null is treated as absent by the caller's args lookup; an explicit
        // non-object is malformed.
        assertFailsWith<IllegalArgumentException> {
            LumaCondition.parse(json.parseToJsonElement("""42"""))
        }
    }

    @Test
    fun `parse uses defaultRoi when roi omitted but rejects a malformed roi`() {
        val default = RectNorm(1, 2, 3, 4)
        val parsed = LumaCondition.parse(
            json.parseToJsonElement("""{"mode":"above","threshold":100}"""),
            default,
        )!!
        assertEquals(default, parsed.roi)

        assertFailsWith<IllegalArgumentException> {
            LumaCondition.parse(json.parseToJsonElement("""{"roi":"nope","mode":"above","threshold":1}"""), default)
        }
    }

    @Test
    fun `parse accepts a JsonObject from plugin args`() {
        val obj = json.parseToJsonElement("""{"roi":[1,2,3,4],"mode":"below","threshold":12.5}""").jsonObject
        assertEquals(12.5, LumaCondition.parse(obj)!!.threshold, 1e-9)
    }
}
