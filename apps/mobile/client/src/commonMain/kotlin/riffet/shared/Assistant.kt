@file:Suppress("DEPRECATION")

package riffet.shared

import riffet.contracts.AgentIds
import riffet.contracts.AppSettings
import riffet.contracts.AssistantSettings
import riffet.contracts.NativeBackendCatalogEntry
import riffet.contracts.NativeBackendDefaults
import riffet.contracts.NativeBackendId
import riffet.contracts.Project
import riffet.contracts.Session

/** The assistant's project, once the server has made it. */
fun assistantProject(projects: List<Project>): Project? = projects.firstOrNull { it.isAssistant && it.archivedAt == null }

/**
 * The one long conversation (docs/ASSISTANT.md §3): the project's `mainSessionId`, unless it names a
 * session that is gone or archived, which counts as none.
 */
fun assistantMain(project: Project?, sessions: List<Session>): Session? {
    val id = project?.mainSessionId ?: return null
    return sessions.firstOrNull { it.id == id && it.projectId == project.id && it.archivedAt == null }
}

/**
 * The agents the assistant runs on, first the one it starts on: those that launch it isolated from the
 * owner's own configuration, `ASSISTANT_BACKENDS` of `packages/contracts`.
 */
@Deprecated("Fixed to the built-in Agents; use assistantAgentIds(catalog), which also lists a plugin's Agent that supports standing members.")
val ASSISTANT_BACKENDS = listOf(NativeBackendId.CLAUDE, NativeBackendId.CODEX, NativeBackendId.CURSOR, NativeBackendId.ANTIGRAVITY, NativeBackendId.TRAEX)

/** The Agents the assistant prefers to start on, in order; [assistantAgentIds] puts them first. */
private val ASSISTANT_PREFERRED = listOf("claude", "codex", "cursor", "antigravity", "traex")

/** [isStandingMemberBackend] for any Agent id, built-in or a plugin's: the catalog's own word, else the built-in default. */
fun isStandingMemberAgent(entry: NativeBackendCatalogEntry): Boolean =
    entry.capabilities.supportsStandingMember ?: (entry.agent != "traex" && entry.agent in ASSISTANT_PREFERRED)

/**
 * The Agent ids the assistant and team members can run on, from [catalog] (one server's `/api/backends`): the
 * preferred built-ins first, in their order, then any other that supports standing members, in the server's order.
 */
fun assistantAgentIds(catalog: List<NativeBackendCatalogEntry>): List<String> {
    val offered = catalog.filter(::isStandingMemberAgent).map { it.agent }
    return ASSISTANT_PREFERRED.filter { it in offered } + offered.filter { it !in ASSISTANT_PREFERRED }
}

/** The Agent the assistant starts on when nothing is saved: the first of [assistantAgentIds] that can run. */
fun assistantStartAgent(catalog: List<NativeBackendCatalogEntry>): String? =
    assistantAgentIds(catalog).firstOrNull { id -> catalog.any { it.agent == id && it.available } }

fun isAssistantBackend(id: NativeBackendId): Boolean = id in ASSISTANT_BACKENDS

fun isStandingMemberBackend(entry: NativeBackendCatalogEntry): Boolean =
    entry.capabilities.supportsStandingMember ?: (entry.backendId != NativeBackendId.TRAEX && isAssistantBackend(entry.backendId))

/**
 * The agent the assistant's composer starts with, `assistantChoice` of `packages/contracts`: the saved
 * choice while its agent is still offered and one it runs on, else the first of [ASSISTANT_BACKENDS] that
 * can run, then any other available standing-member backend. A saved provider that is gone falls back to
 * the agent's default one, and its model with it.
 */
@Deprecated("Turns a saved plugin Agent into the \"pi\" stand-in; use assistantAgentChoice, which also offers a plugin Agent that supports standing members.")
fun assistantChoice(saved: AssistantSettings?, backends: List<NativeBackendCatalogEntry>): AssistantChoice? {
    val selected = backends.firstOrNull { it.backendId == saved?.backendId && isStandingMemberBackend(it) }
    if (selected == null && saved?.backendId == NativeBackendId.TRAEX) return AssistantChoice(NativeBackendId.TRAEX, saved.profileId, saved.model)
    val backend = selected
        ?: ASSISTANT_BACKENDS.firstNotNullOfOrNull { id -> backends.firstOrNull { it.backendId == id && it.available && isStandingMemberBackend(it) } }
        ?: backends.firstOrNull { it.available && isStandingMemberBackend(it) }
        ?: return null
    // A saved provider and model belong to the saved agent only.
    val kept = backend.backendId == saved?.backendId && (saved.profileId == null || backend.profiles.any { it.id == saved.profileId })
    return AssistantChoice(backend.backendId, saved?.profileId.takeIf { kept }, saved?.model.takeIf { kept })
}

/**
 * [assistantChoice] over any Agent id, built-in or a plugin's: the saved choice while its agent still supports
 * standing members, else the first of [assistantAgentIds] that can run (`packages/contracts/src/assistant-choice.ts`).
 */
fun assistantAgentChoice(saved: AssistantSettings?, backends: List<NativeBackendCatalogEntry>): AssistantChoice? {
    val savedAgent = saved?.agent
    val selected = backends.firstOrNull { it.agent == savedAgent && isStandingMemberAgent(it) }
    // After a CLI downgrade, keep the saved identity so launch reports the incompatible profile.
    if (selected == null && savedAgent == "traex") return AssistantChoice(NativeBackendId.TRAEX, saved?.profileId, saved?.model)
    val entry = selected
        ?: assistantAgentIds(backends).firstNotNullOfOrNull { id -> backends.firstOrNull { it.agent == id && it.available } }
        ?: backends.firstOrNull { it.available && isStandingMemberAgent(it) }
        ?: return null
    val kept = entry.agent == savedAgent && (saved?.profileId == null || entry.profiles.any { it.id == saved.profileId })
    return AssistantChoice.of(entry.agent, saved?.profileId.takeIf { kept }, saved?.model.takeIf { kept })
}

/**
 * [settings] with the assistant's choice standing in for the agent's own, as the composer reads them; null while
 * unread. Uses [assistantAgentChoice] (not the built-in-only [assistantChoice]), so a plugin Agent saved as the
 * assistant's is not turned into the "pi" stand-in here.
 */
fun assistantSettings(settings: AppSettings?, backends: List<NativeBackendCatalogEntry>): AppSettings? {
    settings ?: return null
    val saved = settings.assistant
    // Before the agent list is read, the saved agent (if it is one the assistant could run on) or Claude Code.
    val choice = assistantAgentChoice(saved, backends)
        ?: saved?.agent?.takeIf { it in ASSISTANT_PREFERRED }?.let { AssistantChoice.of(it, saved.profileId, saved.model) }
        ?: AssistantChoice.of(ASSISTANT_PREFERRED.first(), null, null)
    return settings.withAssistantChoice(choice)
}

class AssistantChoice(val backendId: NativeBackendId, val profileId: String?, val model: String?) {
    /** Set only by [of], for a plugin Agent which [backendId] cannot hold; [agent] reads either kind. */
    var agentId: String? = null
        private set

    /** The Agent this choice names, built-in or a plugin's. */
    val agent: String get() = agentId ?: AgentIds.wire(backendId)

    companion object {
        /** [backendId]'s stand-in when [agentId] names a plugin: never read directly, only through [agent]. */
        private val STAND_IN = NativeBackendId.PI

        /** Builds the right shape for any Agent id, built-in or a plugin's. */
        fun of(agentId: String, profileId: String?, model: String?): AssistantChoice {
            val builtin = AgentIds.builtin(agentId)
            val choice = AssistantChoice(builtin ?: STAND_IN, profileId, model)
            if (builtin == null) choice.agentId = agentId
            return choice
        }
    }
}

/** The settings a composer reads its opening model from, with the assistant's choice in the agent's place. */
fun AppSettings.withAssistantChoice(choice: AssistantChoice): AppSettings {
    val agent = choice.agent
    val saved = defaultsFor(agent)
    val replaced = (saved ?: NativeBackendDefaults()).copy(profileId = choice.profileId, model = choice.model)
    return if (choice.agentId == null) {
        copy(defaultBackendId = choice.backendId, nativeBackendDefaults = (nativeBackendDefaults ?: emptyMap()) + (choice.backendId to replaced))
    } else {
        copy(defaultAgentId = agent, agentDefaults = (agentDefaults ?: emptyMap()) + (agent to replaced))
    }
}

