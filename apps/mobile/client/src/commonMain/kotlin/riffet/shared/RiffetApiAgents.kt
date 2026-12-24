package riffet.shared

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import riffet.contracts.LoadedExtensions
import riffet.contracts.ModelInfo
import riffet.contracts.NativeBackendCatalogEntry
import riffet.contracts.NativeBackendModelProbeResponse
import riffet.contracts.NativeBackendProfileSettings
import riffet.contracts.NativeBackendProfileSettingsUpdate
import riffet.contracts.NativeBackendProfilesResponse
import riffet.contracts.NativeBackendUsage
import riffet.contracts.NativeSlashCatalog

// RiffetApi endpoints — an Agent named by its raw id, so the macOS app can reach a plugin's Agent
// (docs/design/plugin-system.md §5.1). The `backendCatalog`, `backendUsage` and `slashCatalog`
// overloads over `NativeBackendId` forward here. Transport and auth rules: see RiffetApi.kt.

/** `GET /api/backends/:id/catalog` for any Agent id, built in or a plugin's. */
@Throws(Exception::class)
suspend fun RiffetApi.agentCatalog(
    agentId: String,
    profileId: String? = null,
    projectId: String? = null,
    allModels: Boolean = false,
    global: Boolean = false,
): NativeBackendCatalogEntry = get(
    "/api/backends/${agentId.enc()}/catalog",
    buildList {
        require(!global || projectId == null) { "Global catalog cannot select a project" }
        if (global) add("scope" to "global")
        if (profileId != null) add("profileId" to profileId)
        if (projectId != null) add("projectId" to projectId)
        if (allModels) add("allModels" to "1")
    },
).decode()

/** `GET /api/backends/:id/usage` for any Agent id. */
@Throws(Exception::class)
suspend fun RiffetApi.agentUsage(
    agentId: String,
    projectId: String? = null,
    profileId: String? = null,
    sessionId: String? = null,
    global: Boolean = false,
): NativeBackendUsage = get("/api/backends/${agentId.enc()}/usage", scopeQuery(projectId, profileId, sessionId, global)).decode()

/** `GET /api/backends/:id/slash` for any Agent id. */
@Throws(Exception::class)
suspend fun RiffetApi.agentSlashCatalog(
    agentId: String,
    projectId: String? = null,
    profileId: String? = null,
    sessionId: String? = null,
    global: Boolean = false,
): NativeSlashCatalog = get("/api/backends/${agentId.enc()}/slash", scopeQuery(projectId, profileId, sessionId, global)).decode()

private fun scopeQuery(projectId: String?, profileId: String?, sessionId: String?, global: Boolean): List<Pair<String, String>> = buildList {
    require(!global || projectId == null && sessionId == null) { "Global scope cannot select a project or session" }
    if (global) add("scope" to "global")
    if (projectId != null) add("projectId" to projectId)
    if (profileId != null) add("profileId" to profileId)
    if (sessionId != null) add("sessionId" to sessionId)
}

/** `GET /api/backends/:id/profiles` for any Agent id. */
@Throws(Exception::class)
suspend fun RiffetApi.agentProfiles(agentId: String): NativeBackendProfilesResponse =
    get("/api/backends/${agentId.enc()}/profiles").decode()

/** `GET /api/backends/:id/command-observation` for any Agent id: `unsupported`, `inactive`, `untrusted` or `active`. */
@Throws(Exception::class)
suspend fun RiffetApi.agentCommandObservation(agentId: String): String =
    get("/api/backends/${agentId.enc()}/command-observation").decode<JsonObject>().observationState()

/** `POST /api/backends/:id/command-observation/trust` for any Agent id. */
@Throws(Exception::class)
suspend fun RiffetApi.trustAgentCommandObservation(agentId: String): String =
    post("/api/backends/${agentId.enc()}/command-observation/trust", buildJsonObject {}).decode<JsonObject>().observationState()

private fun JsonObject.observationState(): String = this["state"]?.jsonPrimitive?.contentOrNull ?: "unsupported"

/** `POST /api/backends/:id/profiles` for any Agent id; the receipt rule is that of `createBackendProfile`. */
@Throws(Exception::class)
suspend fun RiffetApi.createAgentProfile(agentId: String, id: String, body: NativeBackendProfileSettingsUpdate): NativeBackendProfileSettings {
    val fields = WireJson.encodeToJsonElement(body) as JsonObject
    val payload = buildJsonObject {
        put("id", JsonPrimitive(id))
        fields.forEach { (name, value) -> put(name, value) }
    }
    val response: NativeBackendProfilesResponse = post("/api/backends/${agentId.enc()}/profiles", payload).decode()
    return response.profiles.find { it.id == id } ?: missingProfileReceipt()
}

/** `PATCH /api/backends/:id/profiles/:profileId` for any Agent id. */
@Throws(Exception::class)
suspend fun RiffetApi.updateAgentProfile(agentId: String, profileId: String, body: NativeBackendProfileSettingsUpdate): NativeBackendProfileSettings {
    val response: NativeBackendProfilesResponse =
        patch("/api/backends/${agentId.enc()}/profiles/${profileId.enc()}", wireBody(body)).decode()
    return response.profiles.find { it.id == profileId } ?: missingProfileReceipt()
}

/** `DELETE /api/backends/:id/profiles/:profileId` for any Agent id. */
@Throws(Exception::class)
suspend fun RiffetApi.deleteAgentProfile(agentId: String, profileId: String): NativeBackendProfilesResponse =
    delete("/api/backends/${agentId.enc()}/profiles/${profileId.enc()}").decode()

/** `POST /api/backends/:id/model-probe` for any Agent id; persists nothing. */
@Throws(Exception::class)
suspend fun RiffetApi.probeAgentModels(agentId: String, body: ProbeBackendModelsBody): List<ModelInfo> =
    post("/api/backends/${agentId.enc()}/model-probe", wireBody(body)).decode<NativeBackendModelProbeResponse>().models

/** `GET /api/backends/:id/loaded-extensions` for any Agent id. */
@Throws(Exception::class)
suspend fun RiffetApi.loadedAgentExtensions(agentId: String, profileId: String?, projectId: String, sessionId: String? = null): LoadedExtensions =
    get("/api/backends/${agentId.enc()}/loaded-extensions", listOfNotNull(
        profileId?.let { "profileId" to it }, "projectId" to projectId,
        sessionId?.let { "sessionId" to it }, sessionId?.let { "view" to "launch" },
    ), 30_000).decode()
