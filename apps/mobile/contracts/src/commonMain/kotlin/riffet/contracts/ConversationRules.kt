package riffet.contracts

import kotlinx.serialization.Serializable

/**
 * Ported from `packages/contracts/src/conversation-rules.ts`.
 * Workbench-managed instructions injected across Agent CLIs based on session, agent,
 * provider profile, model, and project conditions.
 */
const val RULE_OFF_PREFIX: String = "rule:"

@Serializable
data class ConversationRuleMatch(
    val models: List<String>? = null,
    val agents: List<String>? = null,
    val profiles: List<String>? = null,
    val directories: List<String>? = null,
    val origins: List<String>? = null,
)

@Serializable
data class ConversationRule(
    val id: String,
    val name: String,
    val content: String,
    val enabled: Boolean? = null,
    val match: ConversationRuleMatch = ConversationRuleMatch(),
    /** `"standard"` (default, regular sessions), `"member"` (standing team members), or `"all"`. */
    val scope: String? = null,
)

private val MODEL_PARAMS_SUFFIX = Regex("""\[[^\]]*]$""")

/** Strips `[param=value]` suffixes from a Riffet model selector. */
fun stripModelParams(model: String): String = MODEL_PARAMS_SUFFIX.replace(model, "").trim()

fun matchesModelPattern(pattern: String, model: String): Boolean {
    val raw = pattern.trim().lowercase()
    if (raw.isEmpty()) return false
    val full = model.trim().lowercase()
    if (full.isEmpty()) return false
    val base = stripModelParams(full)
    if ('*' !in raw && '?' !in raw) {
        return full == raw || base == raw
    }
    val escaped = buildString(raw.length * 2) {
        append('^')
        for (ch in raw) {
            when (ch) {
                '*' -> append(".*")
                '?' -> append('.')
                '.', '+', '^', '$', '{', '}', '(', ')', '|', '[', ']', '\\' -> {
                    append('\\')
                    append(ch)
                }
                else -> append(ch)
            }
        }
        append('$')
    }
    val regex = Regex(escaped)
    return regex.matches(base) || regex.matches(full)
}

/**
 * Returns all enabled rules matching [session] and its project context, in priority order.
 * Quick chats and model councils are excluded.
 */
fun matchConversationRules(
    rules: List<ConversationRule>?,
    session: Session,
    project: Project? = null,
    originProject: Project? = null,
    effectiveModel: String? = null,
): List<ConversationRule> {
    if (rules.isNullOrEmpty()) return emptyList()
    val agent = session.agent ?: "cursor"
    if (
        agent == "chat"
        || project?.system == "quick-chat"
        || project?.system == "council"
        || session.origin?.kind == "council"
    ) {
        return emptyList()
    }
    val isMember = session.agentMemberId != null || project?.system == "assistant"
    return rules.filter { rule ->
        if (rule.enabled == false) return@filter false
        val scope = rule.scope ?: "standard"
        if (scope == "standard" && isMember) return@filter false
        if (scope == "member" && !isMember) return@filter false
        matchesRuleConditions(rule.match, session, agent, project, originProject, effectiveModel)
    }
}

/** Returns matched rules that have not been switched off via `Session.extensionsOff`. */
fun activeConversationRules(
    rules: List<ConversationRule>?,
    session: Session,
    project: Project? = null,
    originProject: Project? = null,
    effectiveModel: String? = null,
): List<ConversationRule> {
    val matched = matchConversationRules(rules, session, project, originProject, effectiveModel)
    val off = session.extensionsOff
    if (off.isNullOrEmpty()) return matched
    val disabled = off.toHashSet()
    return matched.filter { "$RULE_OFF_PREFIX${it.id}" !in disabled }
}

private fun matchesRuleConditions(
    match: ConversationRuleMatch,
    session: Session,
    agent: String,
    project: Project?,
    originProject: Project?,
    effectiveModel: String?,
): Boolean {
    val directories = match.directories
    if (!directories.isNullOrEmpty()) {
        val paths = listOfNotNull(project?.cwd, originProject?.cwd).filter { it.isNotEmpty() }
        if (directories.none { directory -> paths.any { pathWithin(it, directory) } }) return false
    }
    val agents = match.agents
    if (!agents.isNullOrEmpty() && agent !in agents) return false
    val profiles = match.profiles
    if (!profiles.isNullOrEmpty()) {
        val profileId = session.backendProfileId.orEmpty()
        if (profileId.isEmpty() || profileId !in profiles) return false
    }
    val models = match.models
    if (!models.isNullOrEmpty()) {
        val model = session.model ?: effectiveModel ?: ""
        if (model.isEmpty() || models.none { matchesModelPattern(it, model) }) return false
    }
    val origins = match.origins
    if (!origins.isNullOrEmpty()) {
        val kind = session.origin?.kind ?: "manual"
        val aliases = if (kind == "template" || kind == "schedule") listOf(kind, "automation") else listOf(kind)
        if (aliases.none { it in origins }) return false
    }
    return true
}

private fun pathWithin(candidate: String, directory: String): Boolean {
    val root = if (directory.length > 1) directory.trimEnd('/') else directory
    if (candidate == root) return true
    val prefix = if (root.endsWith('/')) root else "$root/"
    return candidate.startsWith(prefix)
}
