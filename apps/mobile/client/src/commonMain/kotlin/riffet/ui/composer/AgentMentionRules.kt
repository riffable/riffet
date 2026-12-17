package riffet.ui.composer

import riffet.contracts.AgentMember
import riffet.contracts.AgentMention
import riffet.contracts.NativeBackendCatalogEntry
import riffet.shared.isStandingMemberAgent

/*
 * `@Agent` and `@Member` mention rules, ported from `apps/web/src/app/session/agentMentions.tsx`
 * and `apps/web/src/app/session/mentionMenu.ts` (docs/AGENT-CALLS.md §6, docs/TEAM.md §4.3).
 */

/** 1em placeholder slot appended inside a raw `@Agent` mention in the draft for its model chevron. */
const val AGENT_PICKER_SLOT: String = " "

/** Maximum `@Agent`/`@Member` mentions carried by one message (`AGENT_CALL_BUDGET.mentions`). */
const val MAX_AGENT_MENTIONS: Int = 3

/** One team member or Agent candidate offered by the `@` menu. */
data class AgentMentionCandidate(
    val backendId: String,
    val label: String,
    val member: AgentMember? = null,
) {
    /** Stable key for recency tracking and deduplication. */
    val key: String get() = member?.let { "member:${it.id}" } ?: "agent:$backendId"
    val isMember: Boolean get() = member != null
}

/** One non-overlapping inline `@mention` range in UTF-16 code units, indexing into the caller's label list. */
data class MentionRange(
    val start: Int,
    val end: Int,
    val index: Int,
    val hasSlot: Boolean = false,
)

enum class MentionGroupKind(val tieOrder: Int) {
    MEMBER(0),
    AGENT(1),
    SESSION(2),
    FILE(3),
}

const val MENTION_TIER_EXACT = 5
const val MENTION_TIER_PREFIX = 4
const val MENTION_TIER_WORD = 3
const val MENTION_TIER_CONTAINS = 2
const val MENTION_TIER_SECONDARY = 1
const val MENTION_TIER_NONE = 0

private val WORD_BREAK = Regex("""[\s\-_./:·]+|(?<=[a-z0-9])(?=[A-Z])""")

private fun isBeforeMentionReject(char: Char): Boolean =
    char in 'A'..'Z' || char in 'a'..'z' || char in '0'..'9' || char in "._%+-"

private fun isAfterMentionReject(char: Char): Boolean =
    char in 'A'..'Z' || char in 'a'..'z' || char in '0'..'9' || char in "_.-"

/** Team members (first) and installed non-chat Agents `@` can offer; archived members and self omitted. */
fun agentMentionCandidates(
    backends: List<NativeBackendCatalogEntry>,
    members: List<AgentMember>,
    currentMemberId: String? = null,
): List<AgentMentionCandidate> {
    val available = backends.filter { it.agent != "chat" && it.available }
    val fallbackBackend = available.firstOrNull { isStandingMemberAgent(it) }?.agent
        ?: available.firstOrNull()?.agent
        ?: "claude"
    val memberItems = members
        .filter { it.archivedAt == null && it.id != currentMemberId }
        .map { member ->
            AgentMentionCandidate(
                backendId = member.target?.backendId ?: fallbackBackend,
                label = member.name,
                member = member,
            )
        }
    val backendItems = available.map { entry ->
        AgentMentionCandidate(backendId = entry.agent, label = entry.label.ifBlank { entry.agent })
    }
    return memberItems + backendItems
}

/** The tier [query] (lowercase, non-empty) names [name] at, or `MENTION_TIER_NONE`. */
fun mentionNameTier(name: String?, query: String): Int {
    if (name.isNullOrEmpty() || query.isEmpty()) return MENTION_TIER_NONE
    val lower = name.lowercase()
    if (lower == query) return MENTION_TIER_EXACT
    if (lower.startsWith(query)) return MENTION_TIER_PREFIX
    if (name.split(WORD_BREAK).any { it.lowercase().startsWith(query) }) return MENTION_TIER_WORD
    if (query in lower) return MENTION_TIER_CONTAINS
    return MENTION_TIER_NONE
}

fun mentionAgentTier(candidate: AgentMentionCandidate, query: String): Int {
    val needle = query.trim().lowercase()
    if (needle.isEmpty()) return MENTION_TIER_NONE
    val member = candidate.member
    if (member == null) {
        return maxOf(mentionNameTier(candidate.label, needle), mentionNameTier(candidate.backendId, needle))
    }
    val named = mentionNameTier(candidate.label, needle)
    if (named > MENTION_TIER_NONE) return named
    val descMatch = member.description?.lowercase()?.contains(needle) == true
    val backendMatch = candidate.backendId.lowercase().contains(needle)
    return if (descMatch || backendMatch) MENTION_TIER_SECONDARY else MENTION_TIER_NONE
}

fun mentionFileTier(fileName: String, query: String): Int {
    val needle = query.trim().lowercase()
    if (needle.isEmpty()) return MENTION_TIER_NONE
    val dot = fileName.lastIndexOf('.')
    val stem = if (dot > 0) fileName.substring(0, dot) else fileName
    return maxOf(mentionNameTier(fileName, needle), mentionNameTier(stem, needle), MENTION_TIER_SECONDARY)
}

/**
 * Filters and ranks [candidates] by match relevance against [query], breaking ties by recency
 * ([recentKeys], most recent first) and then catalog/team order.
 */
fun rankAgentMentionCandidates(
    candidates: List<AgentMentionCandidate>,
    query: String,
    recentKeys: List<String> = emptyList(),
): List<AgentMentionCandidate> {
    val needle = query.trim().lowercase()
    val recentRank = HashMap<String, Int>(recentKeys.size)
    recentKeys.forEachIndexed { idx, key -> if (key !in recentRank) recentRank[key] = idx }
    return candidates.withIndex()
        .mapNotNull { (index, candidate) ->
            val tier = if (needle.isEmpty()) MENTION_TIER_NONE else mentionAgentTier(candidate, needle)
            if (needle.isNotEmpty() && tier == MENTION_TIER_NONE) return@mapNotNull null
            Triple(candidate, tier, Pair(recentRank[candidate.key] ?: Int.MAX_VALUE, index))
        }
        .sortedWith(
            compareByDescending<Triple<AgentMentionCandidate, Int, Pair<Int, Int>>> { it.second }
                .thenBy { it.third.first }
                .thenBy { it.third.second },
        )
        .map { it.first }
}

/** Active `@query` trigger under the caret. */
data class MentionTriggerMatch(val query: String, val start: Int)

/** Orders non-empty mention groups (pass `-1` for absent groups) by highest match tier descending, breaking ties by addressee-first order. */
fun orderMentionGroupKinds(
    memberTier: Int,
    agentTier: Int,
    sessionTier: Int,
    fileTier: Int,
): List<MentionGroupKind> = buildList {
    if (memberTier >= 0) add(MentionGroupKind.MEMBER to memberTier)
    if (agentTier >= 0) add(MentionGroupKind.AGENT to agentTier)
    if (sessionTier >= 0) add(MentionGroupKind.SESSION to sessionTier)
    if (fileTier >= 0) add(MentionGroupKind.FILE to fileTier)
}.sortedWith(
    compareByDescending<Pair<MentionGroupKind, Int>> { it.second }
        .thenBy { it.first.tieOrder },
).map { it.first }

/** Display label written inside `@<label>` for an [AgentMention]. */
fun agentMentionLabel(mention: AgentMention, fallbackLabel: String? = null): String =
    mention.label?.takeIf { it.isNotEmpty() }
        ?: mention.memberId?.takeIf { it.isNotEmpty() }
        ?: fallbackLabel?.takeIf { it.isNotEmpty() }
        ?: mention.backendId

/** Removes composer-only picker slots before sending or comparing submitted text. */
fun stripAgentPickerSlots(text: String): String = text.replace(AGENT_PICKER_SLOT, "")

/** Every non-overlapping `@<label>` occurrence in [text] in text order (longest-first on ties). */
fun mentionRanges(text: String, labels: List<String>): List<MentionRange> {
    if (text.isEmpty() || labels.isEmpty()) return emptyList()
    data class Hit(val start: Int, val end: Int, val index: Int, val hasSlot: Boolean, val beforeBlocked: Boolean)
    val candidates = ArrayList<Hit>()
    labels.forEachIndexed { index, label ->
        if (label.isEmpty()) return@forEachIndexed
        val token = "@$label"
        val endsWithAsciiIdent = isAfterMentionReject(label[label.length - 1])
        var at = text.indexOf(token)
        while (at >= 0) {
            val afterIndex = at + token.length
            val after = text.getOrNull(afterIndex)
            if (!endsWithAsciiIdent || after == null || !isAfterMentionReject(after)) {
                val hasSlot = after == AGENT_PICKER_SLOT[0]
                val beforeBlocked = at > 0 && isBeforeMentionReject(text[at - 1])
                candidates += Hit(at, afterIndex + if (hasSlot) 1 else 0, index, hasSlot, beforeBlocked)
            }
            at = text.indexOf(token, afterIndex)
        }
    }
    candidates.sortWith(compareBy<Hit> { it.start }.thenByDescending { it.end })
    val ranges = ArrayList<MentionRange>()
    val acceptedEnds = HashSet<Int>()
    var cursor = 0
    for (hit in candidates) {
        if (hit.start < cursor) continue
        if (hit.beforeBlocked && hit.start !in acceptedEnds) continue
        ranges += MentionRange(hit.start, hit.end, hit.index, hit.hasSlot)
        acceptedEnds += hit.end
        cursor = hit.end
    }
    return ranges
}

/** Re-inserts ` ` picker slots on raw `@Agent` mentions when restoring a draft from storage/queue. */
fun restoreAgentPickerSlots(text: String, mentions: List<AgentMention>): String {
    if (text.isEmpty() || mentions.isEmpty()) return text
    val labels = mentions.map { agentMentionLabel(it) }
    val ranges = mentionRanges(text, labels)
    if (ranges.isEmpty()) return text
    val out = StringBuilder(text.length + ranges.size)
    var cursor = 0
    for (range in ranges) {
        val mention = mentions[range.index]
        if (mention.memberId != null || range.hasSlot) continue
        out.append(text, cursor, range.end)
        out.append(AGENT_PICKER_SLOT)
        cursor = range.end
    }
    out.append(text, cursor, text.length)
    return out.toString()
}

/** Keeps only mentions still written in [text], deduplicated in original order. */
fun activeMentionsInText(text: String, mentions: List<AgentMention>): List<AgentMention> {
    if (text.isEmpty() || mentions.isEmpty()) return emptyList()
    val labels = mentions.map { agentMentionLabel(it) }
    val present = mentionRanges(text, labels).mapTo(HashSet()) { it.index }
    val seen = HashSet<String>()
    return mentions.filterIndexed { index, mention ->
        if (index !in present) return@filterIndexed false
        val dedupeKey = mention.memberId?.let { "member:$it" } ?: "agent:${mention.backendId}"
        seen.add(dedupeKey)
    }
}

/**
 * Detects an active `@query` trigger at [caret], ignoring `@` inside already-committed mentions or
 * email-like ASCII prefixes (`alice@example.com`), while allowing adjacent `@Claude@Codex`.
 */
fun detectMentionTrigger(text: String, caret: Int, committedRanges: List<MentionRange> = emptyList()): MentionTriggerMatch? {
    if (caret <= 0 || caret > text.length) return null
    var index = caret - 1
    while (index >= 0) {
        val char = text[index]
        if (char.isWhitespace()) return null
        if (char == '@') {
            if (committedRanges.any { index >= it.start && index < it.end }) return null
            if (index > 0 && isBeforeMentionReject(text[index - 1]) && committedRanges.none { it.end == index }) return null
            return MentionTriggerMatch(query = text.substring(index + 1, caret), start = index)
        }
        index -= 1
    }
    return null
}
