package riffet.ui.composer

import riffet.contracts.NativeBackendCapabilities
import riffet.contracts.NativeInteractionTransport
import riffet.contracts.NativeSlashCatalog
import riffet.contracts.NativeSlashItem

/*
 * The `/` menu's rules, ported from `apps/web/src/app/session/slashMenu.ts`: a slash opens a token at
 * the start of the draft or after whitespace; commands are offered only for the leading token, skills
 * also mid-message where the backend loads them there; a pick replaces just the typed token.
 */

/** A live `/` token under the caret: the query after the slash, where the slash sits, and whether it opens the message. */
data class SlashTrigger(val query: String, val start: Int, val leading: Boolean)

/** Commands go through the normal queue, never into a running turn as steering text. */
enum class SlashSubmission { MESSAGE, CONVERSATION, TERMINAL, REJECT }

// Same token boundary as the Web composer. A path or inline mention stays ordinary input.
private val leadingCommand = Regex("""^\s*/([A-Za-z0-9][A-Za-z0-9_.:-]*)(?=\s|$)""")
private val SLASH_BEFORE = Regex("""[\s(\[{"'（【「『《，。！？；：、]""")
private val SLASH_QUERY_STOP = Regex("""[\s)\]}"'）】」』》，。！？；：、]""")
private val SLASH_TOKEN = Regex("""(^|[\s(\[{"'（【「『《，。！？；：、])/([A-Za-z0-9][\w.:-]*)(?=$|[^A-Za-z0-9_.:/-])""")

/** One invoked `/command` or `/skill` range in UTF-16 code units for composer draft highlighting. */
data class SlashTokenRange(
    val start: Int,
    val end: Int,
    val name: String,
    val isSkill: Boolean,
)

/** A client-side workbench `/` shortcut merged into the slash menu (`slashRouting.ts`). */
data class WorkbenchSlashAction(
    val name: String,
    val description: String,
    val hint: String? = null,
    val query: Boolean = false,
    val enabled: Boolean = true,
)

/** Parsed leading `/name [args]` command. */
data class LeadingSlashCommand(val name: String, val args: String)

/** Parses a leading `/command [args]` invocation, returning `LeadingSlashCommand` or null. */
fun parseLeadingSlashCommand(text: String): LeadingSlashCommand? {
    val trimmed = text.trimStart()
    if (!trimmed.startsWith('/')) return null
    val match = leadingCommand.find(trimmed) ?: return null
    val name = match.groupValues[1]
    val args = trimmed.substring(match.range.last + 1).trim()
    return LeadingSlashCommand(name = name, args = args)
}

/**
 * Merges client-side workbench slash shortcuts with the provider's [catalog], matching
 * `conversationSlashRoutes` in `apps/web/src/app/session/slashRouting.ts`:
 * provider skills and file-backed commands take precedence, and provider `result == "conversation"`
 * owns query commands when advertised.
 */
fun mergeWorkbenchSlashItems(
    catalog: NativeSlashCatalog?,
    actions: List<WorkbenchSlashAction>,
): List<NativeSlashItem> {
    val providerItems = catalog?.items.orEmpty()
    val byName = providerItems.associateBy { it.name }
    val complete = catalog != null && catalog.reason == null
    val allowUnknown = catalog?.slashPolicy?.unknown != "reject"
    val local = LinkedHashMap<String, WorkbenchSlashAction>()
    for (action in actions) {
        val entry = byName[action.name]
        if (entry != null && (entry.isSkill || entry.path != null)) continue
        if (action.query && entry?.result == "conversation") continue
        if (action.query && !action.enabled && (entry != null || allowUnknown)) continue
        if (entry == null || action.query || entry.goal != null) {
            local[action.name] = action
        }
    }
    val merged = ArrayList<NativeSlashItem>()
    for (action in local.values) {
        if (!action.enabled) continue
        if (!complete && !action.query && byName[action.name]?.goal == null && action.name !in setOf("side", "btw", "plan", "handoff")) continue
        val hint = action.hint ?: if (action.query) byName[action.name]?.hint else null
        merged += NativeSlashItem(
            name = action.name,
            description = action.description,
            hint = hint,
            kind = "command",
        )
    }
    for (entry in providerItems) {
        if (entry.name !in local) merged += entry
    }
    return merged
}

/** Every invoked `/name` range in [text] that the backend or workbench will act on, in text order. */
fun slashTokenRanges(
    text: String,
    items: List<NativeSlashItem>,
    inlineSkills: Boolean,
): List<SlashTokenRange> {
    if (text.isEmpty() || items.isEmpty()) return emptyList()
    val byName = items.associateBy { it.name }
    val first = text.indexOfFirst { !it.isWhitespace() }
    val ranges = ArrayList<SlashTokenRange>()
    for (match in SLASH_TOKEN.findAll(text)) {
        val name = match.groupValues[2]
        val item = byName[name] ?: continue
        val start = match.range.first + match.groupValues[1].length
        val leading = start == first
        if (leading || (inlineSkills && item.isSkill)) {
            ranges += SlashTokenRange(
                start = start,
                end = start + 1 + name.length,
                name = name,
                isSkill = item.isSkill,
            )
        }
    }
    return ranges
}

fun slashSubmission(
    text: String,
    catalog: NativeSlashCatalog?,
    capabilities: NativeBackendCapabilities?,
): SlashSubmission {
    val name = leadingCommand.find(text)?.groupValues?.get(1) ?: return SlashSubmission.MESSAGE
    val item = catalog?.items?.firstOrNull { it.name == name }
    if (item?.isSkill == true) return SlashSubmission.MESSAGE
    val builtin = capabilities?.slashCommands?.firstOrNull { it.name.removePrefix("/") == name }
    val compact = capabilities?.compactCommand?.removePrefix("/")?.trim() == name
    val policy = catalog?.slashPolicy ?: capabilities?.slashPolicy
    if (item == null && builtin == null && !compact && policy?.unknown == "reject") {
        // Queue unclassified tokens for provider verification. Steering could inject a command into a live turn.
        return if (catalog != null && catalog.reason == null) SlashSubmission.REJECT else SlashSubmission.CONVERSATION
    }
    val result = item?.result ?: builtin?.result ?: when {
        compact -> "conversation"
        policy?.result != null -> policy.result
        capabilities?.interactionTransport == NativeInteractionTransport.BOTH -> "terminal"
        else -> "conversation"
    }
    return if (result == "terminal" && capabilities?.supportsTerminal != false) SlashSubmission.TERMINAL else SlashSubmission.CONVERSATION
}

fun detectSlashTrigger(text: String, caret: Int): SlashTrigger? {
    var index = caret - 1
    while (index >= 0) {
        val char = text[index]
        if (char == '/') {
            if (index > 0 && !SLASH_BEFORE.matches(text[index - 1].toString())) return null
            return SlashTrigger(text.substring(index + 1, caret), index, text.indexOfFirst { !it.isWhitespace() } == index)
        }
        if (SLASH_QUERY_STOP.matches(char.toString())) return null
        index -= 1
    }
    return null
}

fun slashCandidates(items: List<NativeSlashItem>, leading: Boolean, inlineSkills: Boolean): List<NativeSlashItem> = when {
    leading -> items
    inlineSkills -> items.filter { it.isSkill }
    else -> emptyList()
}

private fun isSubsequence(needle: String, haystack: String): Boolean {
    var at = 0
    for (char in haystack) if (at < needle.length && char == needle[at]) at += 1
    return at == needle.length
}

private fun slashScore(item: NativeSlashItem, query: String): Int? {
    if (query.isEmpty()) return 0
    val name = item.name.lowercase()
    val parts = name.split('-', ':', '_', '.').filter { it.isNotEmpty() }
    val initials = parts.joinToString("") { it[0].toString() }
    return when {
        name == query -> 0
        name.startsWith(query) -> 1
        parts.any { it.startsWith(query) } -> 2
        query in name -> 3
        query.length >= 2 && isSubsequence(query, initials) -> 4
        item.description?.lowercase()?.contains(query) == true -> 5
        else -> null
    }
}

/** Matching items, best first; ties keep the catalog's order. */
fun rankSlashItems(items: List<NativeSlashItem>, query: String, limit: Int = 50): List<NativeSlashItem> {
    val needle = query.trim().lowercase()
    return items.withIndex()
        .mapNotNull { (index, item) -> slashScore(item, needle)?.let { Triple(item, index, it) } }
        .sortedWith(compareBy({ it.third }, { it.second }))
        .take(limit)
        .map { it.first }
}

/** Commands first, then skills, each ranked on its own; empty groups are dropped. */
fun slashMenuGroups(items: List<NativeSlashItem>, query: String): List<Pair<Boolean, List<NativeSlashItem>>> =
    listOf(false, true).mapNotNull { skills ->
        rankSlashItems(items.filter { it.isSkill == skills }, query).takeIf { it.isNotEmpty() }?.let { skills to it }
    }

/** The draft with the token at [trigger] replaced by `/name`, and the caret just after it. */
fun applySlashPick(text: String, caret: Int, trigger: SlashTrigger, item: NativeSlashItem): Pair<String, Int> {
    val insert = if (text.getOrNull(caret)?.isWhitespace() == true) "/${item.name}" else "/${item.name} "
    val next = text.substring(0, trigger.start) + insert + text.substring(caret)
    return next to trigger.start + insert.length
}

/** The menu's groups for [trigger]. */
fun NativeSlashCatalog.groupsFor(trigger: SlashTrigger): List<Pair<Boolean, List<NativeSlashItem>>> =
    slashMenuGroups(slashCandidates(items, trigger.leading, inlineSkills), trigger.query)
