package riffet.win

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import riffet.contracts.AgentIds
import riffet.contracts.NativeBackendCatalogEntry
import riffet.contracts.NativeBackendId
import riffet.contracts.RiffetJson
import riffet.i18n.L10n
import riffet.shared.RiffetApi
import riffet.shared.ToolGroups
import riffet.shared.agentCatalog
import riffet.shared.backends
import riffet.shared.settings
import riffet.ui.home.NewSessionChoice
import riffet.ui.home.NewSessionDraft
import riffet.ui.home.projectsForServer
import riffet.ui.home.initialRemoteHomeChoice
import riffet.ui.pickers.modelSelectionSummary
import riffet.ui.state.SessionStore

/** Only explicit picks cross the create boundary. The display values are never saved as defaults. */
@Serializable
internal data class CreationOptions(
    val projectId: String? = null,
    val targetServerId: String,
    val agentId: String? = null,
    val profileId: String? = null,
    val model: String? = null,
    val approval: String? = null,
) {
    val builtin get() = agentId?.let(AgentIds::builtin)
}

internal fun SessionStore.creationOptions(projectId: String?, args: JsonObject): CreationOptions {
    val list = list.value
    val peer = serverOf(projectId)
    val options = (args["options"] as? JsonObject)?.let {
        RiffetJson.instance.decodeFromJsonElement(CreationOptions.serializer(), it)
    } ?: CreationOptions(projectId, peer.orEmpty())
    val validProject = projectId == null || projectsForServer(list, peer.orEmpty()).any { it.id == projectId }
    check(validProject && options.projectId == projectId && options.targetServerId == peer.orEmpty() &&
        (peer == null || list.servers.any { it.id == peer && ToolGroups.isServerUsable(it, list.linkedStatus) })) {
        L10n.uiText("composer.error.sessionMissing")
    }
    if (options.agentId != null) {
        require(options.agentId.isNotBlank() && options.builtin != NativeBackendId.CHAT) {
            L10n.uiText("sessionDetail.catalogError")
        }
    }
    return options
}

internal data class CreationCatalog(
    val agents: List<NativeBackendCatalogEntry>,
    val listed: NativeBackendCatalogEntry,
    val catalog: NativeBackendCatalogEntry,
    val choice: NewSessionChoice,
)

internal suspend fun SessionStore.creationCatalog(api: RiffetApi, picks: CreationOptions): CreationCatalog {
    val peer = picks.targetServerId.ifEmpty { null }
    val target = api.forServer(peer)
    val agents = target.backends().filter { it.available && it.agent != AgentIds.wire(NativeBackendId.CHAT) }
    val settings = if (peer == null) list.value.settings ?: target.settings() else target.settings()
    val id = picks.agentId ?: initialRemoteHomeChoice(agents, settings)?.agent
    val listed = agents.firstOrNull { it.agent == id } ?: error(L10n.uiText("sessionDetail.catalogError"))
    val saved = settings.defaultsFor(listed.agent)
    val draft = NewSessionDraft(profileId = picks.profileId, model = picks.model, approval = picks.approval)
    val profile = draft.requestedProfile(listed, saved)
    check(picks.profileId == null || picks.profileId == profile) { L10n.uiText("sessionDetail.catalogError") }
    val entry = target.agentCatalog(listed.agent, profileId = profile, projectId = picks.projectId, global = picks.projectId == null)
    val resolved = draft.resolve(entry, saved, settings.defaultModel, listed)
    val caps = entry.capabilities
    check(entry.agent == listed.agent && (picks.model == null ||
        caps.supportsModelSelection && entry.models.isNotEmpty() && resolved.model == picks.model) &&
        (picks.approval == null || caps.supportsPermissionSelection && caps.permissions.any { it.id == picks.approval })) {
        L10n.uiText("sessionDetail.catalogError")
    }
    return CreationCatalog(agents, listed, entry, resolved)
}

internal fun WinHost.creationOptions(args: JsonObject): JsonObject {
    val projectId = args["projectId"]?.jsonPrimitive?.contentOrNull
    return storeCommand(args["baseUrl"]?.jsonPrimitive?.contentOrNull) { store, api ->
        val picks = store.creationOptions(projectId, args)
        val (agents, listed, entry, choice) = store.creationCatalog(api, picks)
        check(store === this.store.value && store.creationOptions(projectId, args) == picks) {
            L10n.uiText("composer.error.sessionMissing")
        }
        val profiles = listed.profiles.ifEmpty { entry.profiles }
        buildJsonObject {
            put("baseUrl", api.baseUrl)
            put("projectId", projectId)
            put("targetServerId", picks.targetServerId)
            put("agents", buildJsonArray {
                for (agent in agents) add(buildJsonObject {
                    put("id", agent.agent)
                    put("label", agent.label.ifBlank { agent.agent })
                })
            })
            put("agentId", listed.agent)
            put("profiles", buildJsonArray {
                for (provider in profiles) add(buildJsonObject {
                    put("id", provider.id)
                    put("label", provider.name.ifBlank { provider.id })
                })
            })
            put("profileId", choice.profileId)
            put("summary", modelSelectionSummary(entry.models, choice.model))
            put("composer", ComposerSelection(choice.model, choice.approval, false).payload(api.baseUrl, "", entry))
        }
    }
}
