package riffet.mobile.plugin.turngame

import riffet.mobile.plugin.PointNorm
import riffet.mobile.plugin.RectNorm
import kotlinx.serialization.json.Json
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class GameProfileTest {
    private val codec = Json { ignoreUnknownKeys = true; encodeDefaults = true }

    @Test
    fun `built-in templates are valid and complete`() {
        assertEquals(3, GameProfiles.BUILT_IN.size)
        for (profile in GameProfiles.BUILT_IN) {
            assertTrue(profile.id.isNotBlank())
            assertTrue(profile.packageNames.isNotEmpty(), "${profile.id} needs packages")
            assertTrue(profile.turnWatchRois.isNotEmpty(), "${profile.id} needs watch rois")
            assertTrue(profile.defaultSettleMs > 0)
            assertTrue(profile.minChangeRatio in 0.0..1.0)
            profile.turnWatchRois.forEach { roi ->
                val c = roi.clamp()
                assertTrue(c.left in 0..999 && c.right in 0..999)
            }
        }
    }

    @Test
    fun `built-in geometry rois are ordered inside the normalized bounds`() {
        for (profile in GameProfiles.BUILT_IN) {
            listOfNotNull(profile.handRoi, profile.boardRoi, profile.turnButtonRoi).forEach { roi ->
                assertTrue(roi.left in 0..999 && roi.right in 0..999, "${profile.id} roi x bounds: $roi")
                assertTrue(roi.top in 0..999 && roi.bottom in 0..999, "${profile.id} roi y bounds: $roi")
                assertTrue(roi.left < roi.right, "${profile.id} roi left<right: $roi")
                assertTrue(roi.top < roi.bottom, "${profile.id} roi top<bottom: $roi")
            }
            assertNotNull(profile.turnButtonRoi, "${profile.id} should ship a default turnButtonRoi")
        }
        // Hearthstone's button ROI is centered on its endTurnPoint.
        val hs = GameProfiles.HEARTHSTONE
        val button = hs.turnButtonRoi!!
        assertTrue(button.left < hs.endTurnPoint!!.x && hs.endTurnPoint.x < button.right)
        assertTrue(button.top < hs.endTurnPoint.y && hs.endTurnPoint.y < button.bottom)
    }

    @Test
    fun `geometry rois round-trip through JSON serialization`() {
        for (profile in GameProfiles.BUILT_IN) {
            val encoded = codec.encodeToString(GameProfile.serializer(), profile)
            val decoded = codec.decodeFromString(GameProfile.serializer(), encoded)
            assertEquals(profile.handRoi, decoded.handRoi, "${profile.id} handRoi")
            assertEquals(profile.boardRoi, decoded.boardRoi, "${profile.id} boardRoi")
            assertEquals(profile.turnButtonRoi, decoded.turnButtonRoi, "${profile.id} turnButtonRoi")
        }
    }

    @Test
    fun `payloads without turnButtonRoi decode to null for backward compatibility`() {
        val legacy = """
            {"id":"legacy","name":"Legacy","packageNames":["com.legacy.game"],
             "orientation":"landscape","turnWatchRois":[{"left":0,"top":0,"right":999,"bottom":999}],
             "handRoi":{"left":1,"top":2,"right":3,"bottom":4}}
        """.trimIndent()
        val profile = codec.decodeFromString(GameProfile.serializer(), legacy)
        assertEquals(RectNorm(1, 2, 3, 4), profile.handRoi)
        assertNull(profile.boardRoi)
        assertNull(profile.turnButtonRoi)
        assertNull(profile.endTurnPoint)
    }

    @Test
    fun `templates resolve by package`() {
        assertEquals("hearthstone", GameProfiles.forPackage("com.blizzard.wtcg.hearthstone")?.id)
        assertEquals("doudizhu", GameProfiles.forPackage("com.qqgame.hlddz")?.id)
        assertEquals("mahjong", GameProfiles.forPackage("com.tencent.qqgame.mj")?.id)
        assertEquals(null, GameProfiles.forPackage("com.evil.app"))
    }

    @Test
    fun `override replaces coordinates and packages while keeping other fields`() {
        val overridden = GameProfiles.HEARTHSTONE.override(
            packageNames = listOf("com.custom.hs"),
            endTurnPoint = PointNorm(1, 2),
        )
        assertEquals(listOf("com.custom.hs"), overridden.packageNames)
        assertEquals(PointNorm(1, 2), overridden.endTurnPoint)
        // Unspecified fields retained.
        assertEquals(GameProfiles.HEARTHSTONE.turnWatchRois, overridden.turnWatchRois)
        assertEquals(GameProfiles.HEARTHSTONE.defaultSettleMs, overridden.defaultSettleMs)
        assertTrue(overridden.matchesPackage("com.custom.hs"))
        assertFalse(overridden.matchesPackage(HS_PACKAGE))
    }

    @Test
    fun `mahjong template covers claim prompt and has no forced end-turn point`() {
        val mahjong = GameProfiles.MAHJONG
        assertTrue(mahjong.turnWatchRois.any { it.top in 500..700 })
        assertEquals(null, mahjong.endTurnPoint)
    }

    @Test
    fun `invalid orientation is rejected`() {
        val error = runCatching {
            GameProfile(
                id = "x",
                name = "X",
                packageNames = listOf("p"),
                orientation = "diagonal",
                turnWatchRois = listOf(RectNorm.FULL),
            )
        }.exceptionOrNull()
        assertTrue(error is IllegalArgumentException)
    }
}
