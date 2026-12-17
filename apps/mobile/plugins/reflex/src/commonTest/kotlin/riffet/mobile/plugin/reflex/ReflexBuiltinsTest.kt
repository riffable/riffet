package riffet.mobile.plugin.reflex

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class ReflexBuiltinsTest {

    @Test
    fun templatesShipDisabledAndUnapprovedWithSplashSkip() {
        val templates = ReflexBuiltins.templates()
        assertTrue(templates.size >= 2)
        assertTrue(templates.all { !it.enabled }, "built-in templates must default disabled")
        assertTrue(templates.all { !it.approvedByOwner }, "built-in templates must wait for owner approval")

        val splash = templates.first { it.id == ReflexBuiltins.SPLASH_SKIP_ID }
        assertEquals(ReflexCategory.AD_SKIP, splash.category)
        assertFalse(splash.enabled)
        // Even curated templates wait for the local owner approval gate.
        assertFalse(splash.approvedByOwner)
        assertTrue(splash.isObstacleClear)
        assertTrue(splash.anyMatches.any { it.contains("跳过") })
        assertTrue(splash.fastQuery)
    }

    @Test
    fun splashTemplatesCoverLabelAndCountdownPatterns() {
        val templates = ReflexBuiltins.templates()
        val splash = templates.first { it.id == ReflexBuiltins.SPLASH_SKIP_ID }
        assertTrue(splash.anyMatches.contains("[text='跳过广告']"))

        val countdown = templates.first { it.id == ReflexBuiltins.COUNTDOWN_SKIP_ID }
        assertEquals(ReflexCategory.AD_SKIP, countdown.category)
        assertTrue(countdown.isObstacleClear)
        // The task's exact countdown patterns must be present as regex anchors.
        assertTrue(countdown.anyMatches.any { it.contains("\\d+s?\\s*跳过") })
        assertTrue(countdown.anyMatches.any { it.contains("跳过\\s*\\d+") })
        // Regex rules fall back to the tree query rather than the literal fast path.
        assertFalse(countdown.fastQuery)
    }

    @Test
    fun teenModeTemplateIsContextGatedPopupDismiss() {
        val teen = ReflexBuiltins.templates().first { it.id == ReflexBuiltins.TEEN_MODE_DISMISS_ID }
        assertEquals(ReflexCategory.POPUP_DISMISS, teen.category)
        assertTrue(teen.isObstacleClear)
        assertTrue(teen.matches.any { it.contains("我知道了") })
        assertTrue(teen.matches.any { it.contains("青少年") })
        assertFalse(teen.enabled)
        assertFalse(teen.approvedByOwner)
    }

    @Test
    fun updateAndRatingTemplatesUseDeferLabels() {
        val update = ReflexBuiltins.templates().first { it.id == ReflexBuiltins.UPDATE_DISMISS_ID }
        listOf("以后再说", "暂不更新", "下次再说").forEach { label ->
            assertTrue(update.anyMatches.any { it.contains(label) }, "update rule should cover $label")
        }
        val rate = ReflexBuiltins.templates().first { it.id == ReflexBuiltins.RATE_DIALOG_DISMISS_ID }
        assertTrue(rate.anyMatches.any { it.contains("残忍拒绝") })
        assertTrue(rate.anyMatches.any { it.contains("暂不评价") })
        assertTrue(rate.isObstacleClear)
    }

    @Test
    fun qrLoginConfirmIsConfirmCategoryAndNeverObstacleClear() {
        val qr = ReflexBuiltins.templates().first { it.id == ReflexBuiltins.QR_LOGIN_CONFIRM_ID }
        assertEquals(ReflexCategory.CONFIRM, qr.category)
        assertFalse(qr.isObstacleClear, "login confirmation must not run inside an obstacle lease")
        assertFalse(qr.enabled)
        assertFalse(qr.approvedByOwner)
        assertTrue(qr.matches.any { it.contains("确认登录") })
        assertTrue(qr.matches.any { it.contains("扫码登录") })
    }

    @Test
    fun everyTemplateSelectorParsesAndCompiles() {
        for (rule in ReflexBuiltins.templates()) {
            val compiled = rule.compile()
            assertTrue(compiled.parseErrors.isEmpty(), "${rule.id}: ${compiled.parseErrors}")
            assertTrue(compiled.valid, "${rule.id} must have at least one selector")
        }
    }

    @Test
    fun importerIsCallableBothStaticallyAndOnInstance() {
        val json = """{"apps":[{"id":"a","groups":[{"key":1,"rules":[{"key":1,"matches":"[text='x']"}]}]}]}"""
        assertEquals(1, GkdSubscriptionImporter.importRules(json).size)
        assertEquals(1, GkdSubscriptionImporter().importRules(json).size)
        assertEquals(1, GkdSubscriptionImporter().`import`(json).size)
    }
}
