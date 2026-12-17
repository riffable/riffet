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
    fun importerIsCallableBothStaticallyAndOnInstance() {
        val json = """{"apps":[{"id":"a","groups":[{"key":1,"rules":[{"key":1,"matches":"[text='x']"}]}]}]}"""
        assertEquals(1, GkdSubscriptionImporter.importRules(json).size)
        assertEquals(1, GkdSubscriptionImporter().importRules(json).size)
        assertEquals(1, GkdSubscriptionImporter().`import`(json).size)
    }
}
