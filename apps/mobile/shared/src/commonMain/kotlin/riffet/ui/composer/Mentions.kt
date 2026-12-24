package riffet.ui.composer

import androidx.compose.runtime.Composable
import androidx.compose.runtime.State
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import riffet.contracts.AgentIds
import riffet.contracts.AgentMember
import riffet.contracts.AgentMention
import riffet.contracts.NativeBackendId
import riffet.contracts.Session
import riffet.shared.RiffetApi
import riffet.shared.backends
import riffet.shared.memberOf
import riffet.shared.sortTeamMembers
import riffet.ui.state.SessionStore

private const val MENTION_PUNCTUATION = ",.;:!?，。；：！？、"

/** A team member the `@` menu offers, with the project it is bound to when it has one. */
class MentionMember(val member: AgentMember, val projectName: String?)

/** An Agent the `@` menu offers. */
class MentionAgent(
    /** The Agent's raw id, built-in or a plugin's. */
    val agent: String,
    val label: String,
)

/**
 * What `@` can name in a conversation of a server with team members (mobile.md §9.12): the members other than the
 * conversation's own, and the Agents that can run. The text is the record: [named] reads who it calls when it is sent.
 */
class MentionTargets(val members: List<MentionMember>, val agents: List<MentionAgent>) {
    fun mentionOf(target: MentionMember): AgentMention = AgentMention(
        backendId = target.member.target?.backendId ?: "claude",
        memberId = target.member.id,
        label = target.member.name,
    )

    fun mentionOf(target: MentionAgent): AgentMention = AgentMention(backendId = target.agent, label = target.label)

    /** The `@name` tokens the field deletes whole on backspace (both with and without the 1em picker slot). */
    val tokens: List<String> = members.map { "@" + it.member.name } +
        agents.flatMap { listOf("@${it.label}$AGENT_PICKER_SLOT", "@" + it.label) }

    /**
     * Who [text] calls: every target whose `@name` stands in it as a word, preserving any per-mention
     * provider/model override picked in [picked]. A member's name wins over an Agent of the same label.
     */
    fun named(text: String, picked: List<AgentMention> = emptyList()): List<AgentMention> {
        val clean = stripAgentPickerSlots(text)
        val pickedByKey = HashMap<String, AgentMention>(picked.size)
        for (item in activeMentionsInText(clean, picked)) {
            val key = item.memberId?.let { "member:$it" } ?: "agent:${item.backendId}"
            if (key !in pickedByKey) pickedByKey[key] = item
        }
        val memberNames = members.mapTo(mutableSetOf()) { it.member.name }
        val resolvedMembers = members.filter { mentionedIn(clean, it.member.name) }.map { target ->
            pickedByKey["member:${target.member.id}"] ?: mentionOf(target)
        }
        val resolvedAgents = agents.filter { it.label !in memberNames && mentionedIn(clean, it.label) }.map { target ->
            pickedByKey["agent:${target.agent}"] ?: mentionOf(target)
        }
        return resolvedMembers + resolvedAgents
    }
}

/** `@name` at the start or after a space, and followed by the end, a space or punctuation. */
private fun mentionedIn(text: String, name: String): Boolean {
    if (name.isEmpty()) return false
    val token = "@$name"
    var start = text.indexOf(token)
    while (start >= 0) {
        val beforeOk = start == 0 || text[start - 1].isWhitespace()
        val end = start + token.length
        val afterOk = end == text.length || text[end].isWhitespace() || text[end] in MENTION_PUNCTUATION
        if (beforeOk && afterOk) return true
        start = text.indexOf(token, start + 1)
    }
    return false
}

/** The targets for [session]; null where `@` does not call anyone (a quick chat or no available agents/members). */
@Composable
internal fun rememberMentionTargets(api: RiffetApi?, store: SessionStore, session: Session): MentionTargets? {
    val list by store.list.collectAsState() // compose-pitfalls: allow active composer mention lookup
    if (session.agent == null || session.agent == "chat") return null
    val serverId = list.serverOf(session.id)
    val members = if (serverId.isEmpty()) list.teamMembers.orEmpty() else list.linkedTeamMembersOf(serverId).orEmpty()
    val backends: State<List<riffet.contracts.NativeBackendCatalogEntry>> = key(api, serverId) {
        produceState(emptyList(), list.backendRevision) {
            value = api?.forServer(serverId)?.let { client -> runCatching { client.backends() }.getOrDefault(emptyList()) }.orEmpty()
        }
    }
    val own = if (members.isNotEmpty()) memberOf(session, list.projects, members) else null
    return remember(members, backends.value, own?.id, list.projects) {
        val visibleMembers = sortTeamMembers(members).filter { it.archivedAt == null && it.id != own?.id }.map { member ->
            MentionMember(member, member.takeIf { it.scope.kind == "project" }
                ?.let { m -> list.projects.firstOrNull { it.id == m.scope.projectIds?.firstOrNull() }?.name })
        }
        val visibleAgents = backends.value.filter { it.available && it.agent != "chat" }
            .map { MentionAgent(it.agent, it.label.ifBlank { riffet.shared.AgentRoster.fallbackAgentName(it.agent) }) }
        if (visibleMembers.isEmpty() && visibleAgents.isEmpty()) null else MentionTargets(visibleMembers, visibleAgents)
    }
}

/**
 * A backspace that lands inside one of the inserted [tokens] (`@name`, with the space after it) takes the whole token
 * out. Best effort: only a single-character deletion with the caret collapsed is read this way.
 */
internal fun withMentionDeleted(old: TextFieldValue, next: TextFieldValue, tokens: List<String>): TextFieldValue {
    if (tokens.isEmpty() || next.text.length != old.text.length - 1 || !next.selection.collapsed || !old.selection.collapsed) return next
    val at = next.selection.start
    if (old.text.removeRange(at, at + 1) != next.text) return next
    for (token in tokens) {
        var from = old.text.indexOf(token)
        while (from >= 0) {
            val end = from + token.length
            if (at in from..end) {
                val cut = if (end < old.text.length && old.text[end] == ' ') end + 1 else end
                return TextFieldValue(old.text.removeRange(from, cut), TextRange(from))
            }
            from = old.text.indexOf(token, from + 1)
        }
    }
    return next
}
