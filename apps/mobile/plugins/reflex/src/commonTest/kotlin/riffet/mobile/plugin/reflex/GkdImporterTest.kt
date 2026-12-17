package riffet.mobile.plugin.reflex

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class GkdImporterTest {

    private val subscription = """
    {
      "id": "riffet-test-sub",
      "name": "测试订阅",
      "apps": [
        {
          "id": "com.example.video",
          "name": "示例视频",
          "groups": [
            {
              "key": 0,
              "name": "开屏广告",
              "enable": true,
              "fastQuery": true,
              "activityIds": ["com.example.video.SplashActivity"],
              "excludeActivityIds": ["com.example.video.PayActivity"],
              "cd": 1000,
              "actionDelay": 120,
              "matchTime": 8000,
              "actionMaximum": 3,
              "rules": [
                {
                  "key": 0,
                  "name": "跳过按钮",
                  "matches": "[id='com.example.video:id/skip']",
                  "fastQuery": true
                },
                {
                  "key": 1,
                  "name": "跳过文字",
                  "matches": ["[text='跳过']", "[text*='Skip']"],
                  "anyMatches": ["[desc='关闭']"]
                }
              ]
            },
            {
              "key": 1,
              "name": "弹窗",
              "enable": false,
              "rules": [
                { "key": 0, "matches": "[text='关闭']" }
              ]
            }
          ]
        },
        {
          "id": "com.example.shop",
          "groups": [
            {
              "key": 2,
              "name": "支付确认不应被自动点",
              "rules": [
                { "key": 9, "matches": "[text='立即支付']" }
              ]
            }
          ]
        }
      ]
    }
    """.trimIndent()

    @Test
    fun importsRulesAndMapsGroupFields() {
        val rules = GkdSubscriptionImporter.importRules(subscription)
        // 2 + 1 + 1 = 4 rules
        assertEquals(4, rules.size)

        val skip = rules.first { it.id == "gkd:com.example.video:g0:r0" }
        assertEquals("跳过按钮", skip.name)
        assertEquals(listOf("com.example.video"), skip.appIds)
        assertEquals(listOf("com.example.video.SplashActivity"), skip.activityIds)
        assertEquals(listOf("com.example.video.PayActivity"), skip.excludeActivityIds)
        assertEquals(1000L, skip.cdMs)
        assertEquals(120L, skip.actionDelayMs)
        assertEquals(8000L, skip.matchTimeMs)
        assertEquals(3, skip.actionMaximum)
        assertTrue(skip.fastQuery)
        assertEquals(listOf("[id='com.example.video:id/skip']"), skip.matches)
        // Category inferred from 跳过/开屏.
        assertEquals(ReflexCategory.AD_SKIP, skip.category)
        assertTrue(skip.isObstacleClear)
        // The hard security invariant: every imported rule is unapproved.
        assertFalse(skip.approvedByOwner)
    }

    @Test
    fun handlesStringOrArraySelectorsAndDisabledGroups() {
        val textRule = rules().first { it.id == "gkd:com.example.video:g0:r1" }
        assertEquals(2, textRule.matches.size)
        assertEquals(listOf("[desc='关闭']"), textRule.anyMatches)

        val disabledGroup = rules().first { it.id == "gkd:com.example.video:g1:r0" }
        assertFalse(disabledGroup.enabled, "group enable=false must map to disabled rule")
        assertFalse(disabledGroup.approvedByOwner)
    }

    @Test
    fun paymentLikeRuleIsNotMarkedObstacleClear() {
        val pay = rules().first { it.id == "gkd:com.example.shop:g2:r9" }
        assertEquals(ReflexCategory.CONFIRM, pay.category)
        assertFalse(pay.isObstacleClear)
        assertFalse(pay.approvedByOwner)
    }

    @Test
    fun packCarriesMetadataAndSkipsRulesWithoutSelectors() {
        val pack = GkdSubscriptionImporter.importPack(subscription, nowMs = 42L, name = "x")
        assertEquals("gkd-subscription", pack.source)
        assertEquals(42L, pack.importedAtMs)
        assertEquals("x", pack.name)

        val noisy = """{"apps":[{"id":"a","groups":[{"key":1,"rules":[{"key":1},{"key":2,"matches":"[text='x']"}]}]}]}"""
        val only = GkdSubscriptionImporter.importRules(noisy)
        assertEquals(1, only.size)
        assertEquals("gkd:a:g1:r2", only.single().id)
    }

    @Test
    fun malformedJsonReturnsEmptyRatherThanThrowing() {
        assertTrue(GkdSubscriptionImporter.importRules("not json").isEmpty())
        assertTrue(GkdSubscriptionImporter.importRules("{}").isEmpty())
    }

    @Test
    fun toleratesJson5CommentsAndTrailingCommas() {
        val json5 = """
        {
          // line comment
          "apps": [
            {
              "id": "com.example.json5",
              /* block
                 comment */
              "groups": [
                {
                  "key": 1,
                  "name": "跳过",
                  "rules": [
                    { "key": 1, "matches": "[text='跳过']", },
                  ],
                },
              ],
            },
          ],
          "extra": true,
        }
        """.trimIndent()
        val rules = GkdSubscriptionImporter.importRules(json5)
        assertEquals(1, rules.size)
        assertEquals("gkd:com.example.json5:g1:r1", rules.single().id)
        assertFalse(rules.single().approvedByOwner)
    }

    @Test
    fun sanitizerKeepsCommentMarkersAndCommasInsideStrings() {
        val raw = """{"apps":[{"id":"a","groups":[{"key":1,"rules":[{"key":1,"matches":"[text='a // b /* c */ ,']",},],},],},]}"""
        val rules = GkdSubscriptionImporter.importRules(raw)
        assertEquals(1, rules.size)
        assertEquals("[text='a // b /* c */ ,']", rules.single().matches.single())
    }

    @Test
    fun sanitizeJson5IsExposedAndIdempotent() {
        val raw = "{ // c\n\"a\": [1, 2,], /* x */ }"
        val once = sanitizeJson5(raw)
        assertTrue(once.contains("\"a\": [1, 2]"))
        assertEquals(once, sanitizeJson5(once))
    }

    private fun rules(): List<ReflexRule> = GkdSubscriptionImporter.importRules(subscription)
}
