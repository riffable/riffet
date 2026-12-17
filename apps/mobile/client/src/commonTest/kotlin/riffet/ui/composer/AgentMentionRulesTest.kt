package riffet.ui.composer

import riffet.contracts.*
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class AgentMentionRulesTest {
    private fun backend(id: NativeBackendId, label: String, available: Boolean = true) = NativeBackendCatalogEntry(
        backendId = id,
        label = label,
        available = available,
        capabilities = NativeBackendCapabilities(
            backendId = id,
            label = label,
            interactionTransport = NativeInteractionTransport.BOTH,
            supportsResume = true,
            supportsInterrupt = true,
            supportsHistory = true,
            supportsModelSelection = true,
            supportsModeSelection = true,
            supportsPermissionSelection = true,
        ),
    )

    private fun member(id: String, name: String, description: String? = null, archivedAt: String? = null) = AgentMember(
        id = id,
        name = name,
        description = description,
        scope = AgentMemberScope("global"),
        sessionMode = "continuous",
        target = AgentMemberTarget(backendId = "claude"),
        projectId = "proj-member",
        archivedAt = archivedAt,
        createdAt = "2026-12-01T00:00:00Z",
        updatedAt = "2026-12-01T00:00:00Z",
    )

    @Test
    fun `agentMentionCandidates puts active team members before installed non-chat backends`() {
        val list = agentMentionCandidates(
            backends = listOf(
                backend(NativeBackendId.CHAT, "Chat"),
                backend(NativeBackendId.CLAUDE, "Claude Code"),
                backend(NativeBackendId.CODEX, "Codex"),
                backend(NativeBackendId.CURSOR, "Cursor", available = false),
            ),
            members = listOf(
                member("m1", "架构师", "负责系统设计"),
                member("m2", "当前成员"),
                member("m3", "已归档", archivedAt = "2026-12-02T00:00:00Z"),
            ),
            currentMemberId = "m2",
        )
        assertEquals(listOf("member:m1", "agent:claude", "agent:codex"), list.map { it.key })
    }

    @Test
    fun `rankAgentMentionCandidates ranks by match tier then recency`() {
        val candidates = listOf(
            AgentMentionCandidate("claude", "Claude Code"),
            AgentMentionCandidate("codex", "Codex"),
            AgentMentionCandidate("cursor", "Cursor"),
        )
        val emptyQuery = rankAgentMentionCandidates(candidates, "", recentKeys = listOf("agent:codex"))
        assertEquals(listOf("codex", "claude", "cursor"), emptyQuery.map { it.backendId })

        val prefixQuery = rankAgentMentionCandidates(candidates, "co", recentKeys = listOf("agent:claude"))
        assertEquals(listOf("codex", "claude"), prefixQuery.map { it.backendId })
    }

    @Test
    fun `mentionRanges and picker slot restoration handle wrapped, repeated, and adjacent mentions`() {
        val mentions = listOf(
            AgentMention(backendId = "claude", label = "Claude Code", model = "claude-opus-4"),
            AgentMention(backendId = "codex", label = "Codex"),
            AgentMention(backendId = "claude", memberId = "m1", label = "架构师"),
        )
        val restored = restoreAgentPickerSlots("请 @Claude Code 和 @Codex 以及 @架构师 再问一次 @Claude Code", mentions)
        assertEquals(
            "请 @Claude Code${AGENT_PICKER_SLOT} 和 @Codex${AGENT_PICKER_SLOT} 以及 @架构师 再问一次 @Claude Code${AGENT_PICKER_SLOT}",
            restored,
        )
        val ranges = mentionRanges(restored, mentions.map { agentMentionLabel(it) })
        assertEquals(4, ranges.size)
        assertEquals(listOf(true, true, false, true), ranges.map { it.hasSlot })
        assertEquals("请 @Claude Code 和 @Codex 以及 @架构师 再问一次 @Claude Code", stripAgentPickerSlots(restored))
    }

    @Test
    fun `detectMentionTrigger ignores emails and committed mentions`() {
        assertNull(detectMentionTrigger("alice@example.com", 10))
        val text = "请 @Claude${AGENT_PICKER_SLOT} 审查 @co"
        val committed = mentionRanges(text, listOf("Claude"))
        assertEquals(MentionTriggerMatch("co", text.lastIndexOf('@')), detectMentionTrigger(text, text.length, committed))
        assertNull(detectMentionTrigger(text, 6, committed))
    }

    @Test
    fun `orderMentionGroupKinds sorts by best tier with addressee-first tie break`() {
        assertEquals(
            listOf(MentionGroupKind.MEMBER, MentionGroupKind.AGENT, MentionGroupKind.SESSION, MentionGroupKind.FILE),
            orderMentionGroupKinds(MENTION_TIER_NONE, MENTION_TIER_NONE, MENTION_TIER_NONE, MENTION_TIER_NONE),
        )
        assertEquals(
            listOf(MentionGroupKind.FILE, MentionGroupKind.AGENT, MentionGroupKind.MEMBER),
            orderMentionGroupKinds(MENTION_TIER_SECONDARY, MENTION_TIER_CONTAINS, -1, MENTION_TIER_EXACT),
        )
    }
}
