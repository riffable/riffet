package riffet.mobile.plugin.turngame

import riffet.mobile.plugin.PointNorm
import riffet.mobile.plugin.RectNorm
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class GameProfileTest {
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
