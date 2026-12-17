package riffet.contracts

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class ConversationRulesTest {
    private val baseSession = Session(
        id = "s-1",
        projectId = "p-1",
        kind = SessionKind.NATIVE,
        title = "Test",
        tags = emptyList(),
        state = SessionState.IDLE,
        backendId = NativeBackendId.CLAUDE,
        backendProfileId = "prof-1",
        model = "claude-opus-5-5[effort=high]",
        mode = "default",
        createdAt = "2026-01-01T00:00:00Z",
        updatedAt = "2026-01-01T00:00:00Z",
    )

    private val project = Project(
        id = "p-1",
        name = "Repo",
        cwd = "/work/repo/sub",
        createdAt = "2026-01-01T00:00:00Z",
        updatedAt = "2026-01-01T00:00:00Z",
    )

    @Test
    fun matchesModelPatternsWithAndWithoutParams() {
        assertEquals("claude-opus-5-5", stripModelParams("claude-opus-5-5[effort=high]"))
        assertTrue(matchesModelPattern("claude-opus-5-5", "claude-opus-5-5[effort=high]"))
        assertTrue(matchesModelPattern("*opus*", "claude-opus-5-5[fast=on]"))
        assertFalse(matchesModelPattern("gpt-5", "claude-opus-5-5"))
    }

    @Test
    fun matchesConditionsScopeAndExtensionsOff() {
        val rules = listOf(
            ConversationRule(
                id = "r-dir",
                name = "Repo Rule",
                content = "Keep diffs small",
                match = ConversationRuleMatch(
                    directories = listOf("/work/repo"),
                    agents = listOf("claude"),
                    models = listOf("*opus*"),
                ),
            ),
            ConversationRule(
                id = "r-member",
                name = "Member Only",
                content = "Team voice",
                scope = "member",
            ),
            ConversationRule(
                id = "r-disabled",
                name = "Off Globally",
                content = "Unused",
                enabled = false,
            ),
        )

        val matched = matchConversationRules(rules, baseSession, project = project)
        assertEquals(listOf("r-dir"), matched.map { it.id })

        val toggledOff = baseSession.copy(extensionsOff = listOf("${RULE_OFF_PREFIX}r-dir"))
        assertEquals(emptyList(), activeConversationRules(rules, toggledOff, project = project))
    }

    @Test
    fun decodesConversationRulesInsideAppSettings() {
        val json = """{"conversationRules":[{"id":"r1","name":"Concise","content":"Be brief","match":{"agents":["codex"]}}]}"""
        val decoded = RiffetJson.instance.decodeFromString(AppSettings.serializer(), json)
        assertEquals(1, decoded.conversationRules?.size)
        assertEquals("Concise", decoded.conversationRules?.first()?.name)
        assertEquals(listOf("codex"), decoded.conversationRules?.first()?.match?.agents)
    }
}
