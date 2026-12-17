package riffet.mobile.plugin.turngame

import riffet.mobile.plugin.PointNorm
import riffet.mobile.plugin.RectNorm
import kotlinx.serialization.json.Json
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertTrue

class CardActionCodecTest {
    private val json = Json { ignoreUnknownKeys = true }
    private fun decode(raw: String): List<CardAction> =
        CardActionCodec.decodeActions(json.parseToJsonElement(raw))

    @Test
    fun `decodes tap with camelCase and defaults`() {
        val action = assertIs<CardAction.Tap>(decode("""[{"type":"tap","point":{"x":10,"y":20}}]""").single())
        assertEquals(PointNorm(10, 20), action.point)
        assertEquals(50L, action.holdMs)
        assertEquals(null, action.label)
    }

    @Test
    fun `decodes snake_case tap and array point`() {
        val action = assertIs<CardAction.Tap>(
            decode("""[{"type":"click","point":[100,200],"hold_ms":120,"label":"碰"}]""").single(),
        )
        assertEquals(PointNorm(100, 200), action.point)
        assertEquals(120L, action.holdMs)
        assertEquals("碰", action.label)
    }

    @Test
    fun `decodes drag card and maps arc parameters`() {
        val action = assertIs<CardAction.DragCard>(
            decode("""[{"type":"drag_card","from":[1,2],"to":{"x":3,"y":4},"arc_height":-120,"duration_ms":420}]""").single(),
        )
        assertEquals(PointNorm(1, 2), action.from)
        assertEquals(PointNorm(3, 4), action.to)
        assertEquals(-120, action.arcHeight)
        assertEquals(420L, action.durationMs)
    }

    @Test
    fun `decodes select and play with multiple card points`() {
        val action = assertIs<CardAction.SelectAndPlay>(
            decode(
                """[{"type":"select_and_play","cardPoints":[[1,2],[3,4]],"confirmPoint":{"x":9,"y":8},"tapDelayMs":77}]""",
            ).single(),
        )
        assertEquals(listOf(PointNorm(1, 2), PointNorm(3, 4)), action.cardPoints)
        assertEquals(PointNorm(9, 8), action.confirmPoint)
        assertEquals(77L, action.tapDelayMs)
    }

    @Test
    fun `decodes wait stable with rect object and array roi`() {
        val objectRoi = assertIs<CardAction.WaitStable>(
            decode("""[{"type":"wait_stable","roi":{"left":0,"top":0,"right":10,"bottom":10},"timeoutMs":2500}]""").single(),
        )
        assertEquals(RectNorm(0, 0, 10, 10), objectRoi.roi)
        assertEquals(2500L, objectRoi.timeoutMs)

        val arrayRoi = assertIs<CardAction.WaitStable>(
            decode("""[{"type":"wait","roi":[1,2,3,4]}]""").single(),
        )
        assertEquals(RectNorm(1, 2, 3, 4), arrayRoi.roi)
        assertEquals(5000L, arrayRoi.timeoutMs)
    }

    @Test
    fun `infers action type when discriminator absent`() {
        val drag = decode("""[{"from":{"x":1,"y":1},"to":{"x":2,"y":2}}]""").single()
        assertTrue(drag is CardAction.DragCard)
        val select = decode(
            """[{"cardPoints":[{"x":1,"y":1}],"confirmPoint":{"x":2,"y":2}}]""",
        ).single()
        assertTrue(select is CardAction.SelectAndPlay)
        val tap = decode("""[{"point":{"x":5,"y":5}}]""").single()
        assertTrue(tap is CardAction.Tap)
    }

    @Test
    fun `bare top-level action aliases construct with defaults`() {
        val tap: CardAction = Tap(PointNorm(1, 2))
        assertEquals(50L, (tap as CardAction.Tap).holdMs)
        val drag: CardAction = DragCard(PointNorm(1, 1), PointNorm(9, 9))
        assertEquals(-80, (drag as CardAction.DragCard).arcHeight)
        val wait: CardAction = WaitStable()
        assertEquals(RectNorm.FULL, (wait as CardAction.WaitStable).roi)
    }

    @Test
    fun `rejects action missing required geometry`() {
        val error = runCatching { decode("""[{"type":"tap"}]""") }.exceptionOrNull()
        assertTrue(error is IllegalArgumentException)
    }

    @Test
    fun `accepts exactly 64 actions and rejects 65`() {
        val tap = """{"type":"tap","point":{"x":1,"y":2}}"""
        val exactly64 = "[${List(64) { tap }.joinToString(",")}]"
        assertEquals(64, decode(exactly64).size)

        val tooMany = "[${List(65) { tap }.joinToString(",")}]"
        val error = runCatching { decode(tooMany) }.exceptionOrNull()
        assertTrue(error is IllegalArgumentException)
        assertTrue(error!!.message!!.contains("64"))
    }

    @Test
    fun `MAX_ACTIONS constant is the hard cap`() {
        assertEquals(64, CardAction.MAX_ACTIONS)
    }
}
