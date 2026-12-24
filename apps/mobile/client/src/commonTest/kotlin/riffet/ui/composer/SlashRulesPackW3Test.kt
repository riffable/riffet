package riffet.ui.composer

import riffet.contracts.ModelConfigOption
import riffet.contracts.ModelConfigOptionValue
import riffet.contracts.ModelInfo
import riffet.contracts.NativeBackendCapabilities
import riffet.contracts.NativeBackendId
import riffet.contracts.NativeInteractionTransport
import riffet.contracts.NativeSlashAutoCompact
import riffet.contracts.NativeSlashCatalog
import riffet.contracts.NativeSlashItem
import riffet.contracts.NativeSlashPolicy
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class SlashRulesPackW3Test {
    private fun capabilities() = NativeBackendCapabilities(
        backendId = NativeBackendId.CURSOR, label = "Cursor", interactionTransport = NativeInteractionTransport.BOTH,
        supportsResume = true, supportsInterrupt = true, supportsHistory = true,
        supportsModelSelection = true, supportsModeSelection = true, supportsPermissionSelection = true,
        supportsTerminal = true, compactCommand = "summarize", slashPolicy = NativeSlashPolicy(result = "terminal"),
    )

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

    @Test
    fun `compact follows the provider spelling without opening a terminal`() {
        val cursor = capabilities()
        assertEquals(SlashRoute("/summarize Keep ABC", SlashSubmission.CONVERSATION),
            routeSlash("/Compact Keep ABC", NativeSlashCatalog(), cursor, false))
        assertEquals(SlashRoute("/compact", SlashSubmission.CONVERSATION),
            routeSlash("/Compact", null, cursor.copy(compactCommand = "compact"), false))
        assertEquals(SlashSubmission.CONVERSATION, slashSubmission("/compact", NativeSlashCatalog(slashPolicy = cursor.slashPolicy), null))
        assertEquals(SlashSubmission.CONVERSATION, slashSubmission("/Compact", null, cursor.copy(compactCommand = null)))
        assertNull(compactPrompt(cursor, NativeSlashCatalog(listOf(NativeSlashItem("summarize", kind = "skill")))))
        assertEquals(SlashSubmission.TERMINAL, slashSubmission("/other", NativeSlashCatalog(), cursor))
    }

    @Test
    fun `a complete threshold command routes its arguments to the conversation`() {
        val command = NativeSlashItem("autocompact", result = "terminal", autoCompact = NativeSlashAutoCompact(100_000))
        val catalog = NativeSlashCatalog(listOf(command))
        val cursor = capabilities()
        assertEquals(command, autoCompactCommand(catalog))
        assertEquals(SlashSubmission.CONVERSATION, slashSubmission("/autocompact 100k", catalog, cursor))
        assertEquals(SlashSubmission.TERMINAL, slashSubmission("/autocompact", catalog, cursor))
        assertEquals(SlashSubmission.TERMINAL, slashSubmission("/autocompact 100k", catalog.copy(reason = "offline"), cursor))
        assertNull(autoCompactCommand(NativeSlashCatalog(listOf(command.copy(path = "/commands/autocompact")))))
        assertNull(autoCompactCommand(NativeSlashCatalog(listOf(command.copy(kind = "skill")))))
    }

    @Test
    fun `threshold input honors the provider minimum and Web integer limit`() {
        assertEquals("auto", parseAutoCompactValue(" AUTO ", 100_000))
        assertEquals("100k", parseAutoCompactValue(" 100K ", 100_000))
        assertEquals("1m", parseAutoCompactValue("1m", 100_000))
        assertEquals("9007199254740991", parseAutoCompactValue("9007199254740991", 100_000))
        for (invalid in listOf("99k", "0.1m", "100 k", "-100k", "9007199254740992", "9007199255m")) {
            assertNull(parseAutoCompactValue(invalid, 100_000), invalid)
        }
    }

    @Test
    fun `a local alias waits for discovery and yields to a skill`() {
        val cursor = capabilities()
        assertEquals(SlashSubmission.REJECT, slashSubmission("/compact", NativeSlashCatalog(reason = "offline"), cursor))
        val skills = NativeSlashCatalog(listOf(NativeSlashItem("compact", kind = "skill"), NativeSlashItem("rename", kind = "skill")))
        assertEquals(SlashRoute("/compact", SlashSubmission.MESSAGE), routeSlash("/compact", skills, cursor, false))
        assertEquals(false, isLocalSlash("rename", "x", skills))
        assertEquals(false, isLocalSlash("plan", "", null))
    }

    @Test
    fun `only a bare new in a standing conversation gets the topic fallback`() {
        val caps = capabilities()
        assertEquals(SlashSubmission.CONVERSATION, routeSlash("/new", null, caps, true).submission)
        assertEquals(SlashSubmission.TERMINAL, routeSlash("/new topic", null, caps, true).submission)
        assertEquals(SlashSubmission.TERMINAL, routeSlash("/new", null, caps, false).submission)
    }

    @Test
    fun `fast preserves effort and native queries own arguments`() {
        val options = listOf("true", "false").map { ModelConfigOptionValue(it, it) }
        val fast = ModelConfigOption("fast", "Fast", category = "model_config", type = "select", currentValue = "false", options = options)
        val effort = ModelConfigOption("effort", "Effort", category = "thought_level", type = "select", currentValue = "low",
            options = listOf("low", "high").map { ModelConfigOptionValue(it, it) })
        val models = listOf(ModelInfo("test", "Test", listOf(effort, fast)))
        val changed = fastSelection(models, "test[effort=high]", "on")
        assertEquals(mapOf("fast" to "true", "effort" to "high"), riffet.ui.pickers.parseSelection(changed).params)
        assertNull(fastSelection(models, "test", "other"))
        val catalog = NativeSlashCatalog(listOf(NativeSlashItem("usage", result = "terminal")))
        assertEquals(true, isLocalSlash("usage", "", catalog))
        assertEquals(false, isLocalSlash("usage", "account", catalog))
    }
}
