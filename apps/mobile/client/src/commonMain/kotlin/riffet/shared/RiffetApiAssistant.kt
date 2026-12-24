package riffet.shared

import kotlinx.serialization.json.JsonPrimitive
import riffet.contracts.AgentIds
import riffet.contracts.AppSettings
import riffet.contracts.AssistantSettingsPatch
import riffet.contracts.AssistantSettingsUpdate
import riffet.contracts.NativeBackendId
import riffet.contracts.WorkItemSettingsPatch
import riffet.contracts.WorkItemSettingsUpdate

/** Tells the server the owner's time zone and unattended reporting language for background assistants. */
@Throws(Exception::class)
suspend fun RiffetApi.reportAssistantContext(timeZone: String? = null, locale: String? = null): AppSettings =
    patchAssistant(AssistantSettingsUpdate(timeZone = timeZone, locale = locale))

/** Tells the server the owner's time zone, which standing members are told the time in. */
@Throws(Exception::class)
suspend fun RiffetApi.reportAssistantTimeZone(zone: String): AppSettings =
    reportAssistantContext(timeZone = zone)

private suspend fun RiffetApi.patchAssistant(update: AssistantSettingsUpdate): AppSettings =
    patch("/api/settings", wireBody(AssistantSettingsPatch(update))).decode()

/** 任务看板: 新会话作为任务. */
@Throws(Exception::class)
suspend fun RiffetApi.setWorkItemComposerSessions(on: Boolean): AppSettings = patchWorkItems(WorkItemSettingsUpdate(composerSessions = on))

@Throws(Exception::class)
suspend fun RiffetApi.setWorkItemMemberComposerSessions(on: Boolean): AppSettings = patchWorkItems(WorkItemSettingsUpdate(memberComposerSessions = on))

/** 任务看板's agent and model for new tasks; a null [backendId] clears all three, a null [model] only the model. */
@Throws(Exception::class)
suspend fun RiffetApi.setWorkItemAgent(backendId: NativeBackendId?, profileId: String?, model: String?): AppSettings =
    patchWorkItems(WorkItemSettingsUpdate(
        backendId = AssistantSettingsUpdate.clearable(backendId?.let(AgentIds::wire)),
        profileId = AssistantSettingsUpdate.clearable(if (backendId == null) null else profileId),
        model = AssistantSettingsUpdate.clearable(if (backendId == null) null else model?.takeIf { it.isNotBlank() }),
    ))

/**
 * [setWorkItemAgent] for any Agent id, built-in or a plugin's: a null [agentId] clears all three. A plugin's id rides in
 * `agentId`, which the request folds back into `backendId` (see [AgentWire]).
 */
@Throws(Exception::class)
suspend fun RiffetApi.setWorkItemAgentId(agentId: String?, profileId: String?, model: String?): AppSettings {
    if (agentId == null) return setWorkItemAgent(null, null, null)
    AgentIds.builtin(agentId)?.let { return setWorkItemAgent(it, profileId, model) }
    return patchWorkItems(WorkItemSettingsUpdate(
        agentId = JsonPrimitive(agentId),
        profileId = AssistantSettingsUpdate.clearable(profileId),
        model = AssistantSettingsUpdate.clearable(model?.takeIf { it.isNotBlank() }),
    ))
}

private suspend fun RiffetApi.patchWorkItems(update: WorkItemSettingsUpdate): AppSettings =
    patch("/api/settings", wireBody(WorkItemSettingsPatch(update))).decode()
