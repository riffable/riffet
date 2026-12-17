package riffet.ui.composer

import riffet.contracts.NativeSlashCatalog
import riffet.contracts.NativeSlashItem
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class SlashRulesPackW3Test {
    @Test
    fun `slashTokenRanges highlights leading commands and inline skills only when supported`() {
        val items = listOf(
            NativeSlashItem(name = "plan", kind = "command"),
            NativeSlashItem(name = "review", kind = "skill"),
        )
        val leading = slashTokenRanges("/plan 设计方案", items, inlineSkills = false)
        assertEquals(listOf(SlashTokenRange(0, 5, "plan", false)), leading)

        val inlineOff = slashTokenRanges("请帮我 /review 这段代码", items, inlineSkills = false)
        assertEquals(emptyList(), inlineOff)

        val inlineOn = slashTokenRanges("请帮我（/review）这段代码", items, inlineSkills = true)
        assertEquals(listOf(SlashTokenRange(4, 11, "review", true)), inlineOn)
    }

    @Test
    fun `mergeWorkbenchSlashItems respects provider skills and conversation query precedence`() {
        val catalog = NativeSlashCatalog(
            items = listOf(
                NativeSlashItem(name = "context", description = "Native context", kind = "command", result = "conversation"),
                NativeSlashItem(name = "side", description = "Skill side", kind = "skill"),
                NativeSlashItem(name = "compact", description = "Compact", kind = "command"),
            ),
            inlineSkills = true,
        )
        val actions = listOf(
            WorkbenchSlashAction("context", "上下文用量", query = true, enabled = true),
            WorkbenchSlashAction("side", "在侧边讨论", enabled = true),
            WorkbenchSlashAction("plan", "进入计划模式", enabled = true),
            WorkbenchSlashAction("handoff", "交接会话…", enabled = true),
            WorkbenchSlashAction("usage", "账号额度", query = true, enabled = false),
        )
        val merged = mergeWorkbenchSlashItems(catalog, actions)
        assertEquals(listOf("plan", "handoff", "context", "side", "compact"), merged.map { it.name })
    }

    @Test
    fun `parseLeadingSlashCommand extracts command name and trimmed args`() {
        assertEquals(LeadingSlashCommand("plan", "重构路由"), parseLeadingSlashCommand("  /plan   重构路由  "))
        assertEquals(LeadingSlashCommand("context", ""), parseLeadingSlashCommand("/context"))
        assertNull(parseLeadingSlashCommand("hello /plan"))
    }
}
