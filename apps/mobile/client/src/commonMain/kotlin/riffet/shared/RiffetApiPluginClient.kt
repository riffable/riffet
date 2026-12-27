package riffet.shared

import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsChannel
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.contentLength
import io.ktor.http.contentType
import io.ktor.utils.io.readAvailable
import kotlinx.serialization.Serializable
import riffet.contracts.PLUGIN_PACKAGE_BUDGET_ICON_BYTES
import riffet.i18n.L10n
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import riffet.contracts.RiffetJson

// RiffetApi endpoints for plugin UI on the phones and the Mac (docs/design/plugin-clients.md §5.1): approvals, the
// plugin page with subpages, and icon paths. Which kinds and views the server returns follows the capability header
// (`RiffetClientConfig.pluginCapabilities`). Transport and auth rules: see RiffetApi.kt.

/* ----------------------------------------------------------------------------------------- */
/* Approvals                                                                                  */
/* ----------------------------------------------------------------------------------------- */

/** One button of an approval; [tone] is `primary`, `danger` or `neutral`. */
@Serializable
data class PluginApprovalAction(val id: String, val label: String, val tone: String? = null)

/** An open write of a plugin that the owner confirms (`packages/contracts/src/plugins.ts`); [body] is short Markdown. */
@Serializable
data class PluginApproval(
    val id: String,
    val title: String,
    val body: String = "",
    val actions: List<PluginApprovalAction> = emptyList(),
    /** ISO timestamp after which it drops out undecided. */
    val expiresAt: String? = null,
    val sessionId: String? = null,
    val pluginId: String,
    val pluginName: String = "",
    /** The plugin's title by language tag; [pluginLabel] picks the reader's. */
    val pluginTitle: Map<String, String>? = null,
    val createdAt: String = "",
) {
    /** The plugin's title in [locale] (same fallback as other plugin text), else the server's [pluginName], else the id. */
    fun pluginLabel(locale: String = L10n.locale): String =
        pluginTitle?.let { localizedPluginText(it, locale) }?.takeIf { it.isNotBlank() } ?: pluginName.ifBlank { pluginId }

    /** Identifies the approval within one server: ids are scoped to their plugin. */
    val key: String get() = "$pluginId/$id"
}

/** `GET /api/plugin-approvals`. */
@Serializable
data class PluginApprovalList(val approvals: List<PluginApproval> = emptyList())

/** The decided approval is gone; [message] is what the plugin says about the result, by locale. */
@Serializable
data class PluginApprovalResult(val message: Map<String, String>? = null)

@Throws(Exception::class)
suspend fun RiffetApi.pluginApprovals(): List<PluginApproval> = get("/api/plugin-approvals").decode<PluginApprovalList>().approvals

/** `POST /api/plugin-approvals/:pluginId/:id/decide`; the plugin does the write and its refusal is the error. */
@Throws(Exception::class)
suspend fun RiffetApi.decidePluginApproval(pluginId: String, id: String, actionId: String): PluginApprovalResult =
    post("/api/plugin-approvals/${pluginId.enc()}/${id.enc()}/decide", buildJsonObject { put("actionId", JsonPrimitive(actionId)) }).decode()

/* ----------------------------------------------------------------------------------------- */
/* Plugin page                                                                                */
/* ----------------------------------------------------------------------------------------- */

/**
 * `GET /api/integrations/:id/page` for the root page ([path] null) or a subpage. [kinds] adds to what the capability
 * header already implies and may stay empty.
 */
@Throws(Exception::class)
suspend fun RiffetApi.readPluginPage(id: String, locale: String, path: String? = null, kinds: List<String> = emptyList()): PluginPageResponse =
    get("/api/integrations/${id.enc()}/page", pageQuery(locale, path, kinds)).decode()

/** `POST /api/integrations/:id/page` with a `set` of one key; a list is sent whole and [value] null clears it. */
@Throws(Exception::class)
suspend fun RiffetApi.setPluginPageValue(id: String, locale: String, path: String?, key: String, value: JsonElement?, kinds: List<String> = emptyList()): PluginPageResponse =
    postPage("/api/integrations/${id.enc()}/page", pageChange(locale, path, "set", buildJsonObject {
        put("key", JsonPrimitive(key))
        put("value", value ?: JsonNull)
    }), kinds).decode()

/** `POST /api/integrations/:id/page` with a `run` of one button. */
@Throws(Exception::class)
suspend fun RiffetApi.runPluginPageButton(id: String, locale: String, path: String?, action: String, item: String?, kinds: List<String> = emptyList()): PluginPageResponse =
    postPage("/api/integrations/${id.enc()}/page", pageChange(locale, path, "run", buildJsonObject {
        put("action", JsonPrimitive(action))
        item?.let { put("item", JsonPrimitive(it)) }
    }), kinds).decode()

private fun pageQuery(locale: String, path: String?, kinds: List<String>): List<Pair<String, String>> = buildList {
    add("locale" to locale)
    if (kinds.isNotEmpty()) add("kinds" to kinds.joinToString(","))
    if (path != null) add("path" to path)
}

private fun pageChange(locale: String, path: String?, kind: String, change: JsonElement): JsonElement = buildJsonObject {
    put("locale", JsonPrimitive(locale))
    if (path != null) put("path", JsonPrimitive(path))
    put(kind, change)
}

private suspend fun RiffetApi.postPage(path: String, body: JsonElement, kinds: List<String>) =
    request(io.ktor.http.HttpMethod.Post, path, if (kinds.isEmpty()) emptyList() else listOf("kinds" to kinds.joinToString(",")), body)

/* ----------------------------------------------------------------------------------------- */
/* Icon paths                                                                                 */
/* ----------------------------------------------------------------------------------------- */

/** One path of a normalised icon: draw [d] with a stroke or a fill in the client's own colour and width. */
@Serializable
data class IconPath(val d: String, val paint: String = "stroke") {
    val isFill: Boolean get() = paint == "fill"
}

/** `?format=paths` of `/api/agent-icons/:id` and `/api/view-icons/:id`; [digest] identifies the content. */
@Serializable
data class IconPaths(val digest: String, val viewBox: String, val paths: List<IconPath> = emptyList())

/** A missing icon and an SVG that cannot be converted to paths both return 404. */
internal data class IconPathResult(val paths: IconPaths?, val svgOnly: Boolean = false)

internal suspend fun RiffetApi.agentIconResult(id: String) = iconPaths("/api/agent-icons/${id.enc()}")

@Throws(Exception::class)
suspend fun RiffetApi.agentIconPaths(agentId: String): IconPaths? = agentIconResult(agentId).paths

internal suspend fun RiffetApi.viewIconResult(id: String) = iconPaths("/api/view-icons/${id.enc()}")

@Throws(Exception::class)
suspend fun RiffetApi.viewIconPaths(viewId: String): IconPaths? = viewIconResult(viewId).paths

/**
 * A plugin's declared package icon SVG (`GET /api/plugin-icons/:id?v=<version>`); null when absent (404),
 * not an SVG, or larger than [PLUGIN_PACKAGE_BUDGET_ICON_BYTES].
 */
@Throws(Exception::class)
suspend fun RiffetApi.pluginIconSvg(pluginId: String, version: String? = null): ByteArray? {
    val query = if (version.isNullOrEmpty()) emptyList() else listOf("v" to version)
    return iconSvg("/api/plugin-icons/${pluginId.enc()}", query)
}

internal suspend fun RiffetApi.agentIconSvg(id: String): ByteArray? = iconSvg("/api/agent-icons/${id.enc()}", emptyList())

private suspend fun RiffetApi.iconSvg(path: String, query: List<Pair<String, String>>): ByteArray? = try {
    streamGet(path, query) { response ->
        val type = response.contentType()
        if (type != null && !type.match(ContentType.Image.SVG)) return@streamGet null
        readBoundedBytes(response, PLUGIN_PACKAGE_BUDGET_ICON_BYTES)
    }
} catch (error: RiffetHttpException) {
    if (error.status == 404) null else throw error
}

private suspend fun RiffetApi.iconPaths(path: String): IconPathResult = try {
    IconPathResult(get(path, listOf("format" to "paths")).decode<IconPaths>())
} catch (error: RiffetHttpException) {
    if (error.status != 404) throw error
    IconPathResult(null, svgOnly = error.code == "ICON_NOT_PORTABLE")
}

/* ----------------------------------------------------------------------------------------- */
/* Isolated view queries & static assets                                                      */
/* ----------------------------------------------------------------------------------------- */

/** Largest web entry or asset the mobile host reads for an isolated plugin view (matches `MAX_ENTRY_BYTES` on Web). */
const val MAX_PLUGIN_WEB_FILE_BYTES: Long = 8L * 1024L * 1024L

/** `POST /api/integrations/:id/queries/:name`; read-only structured JSON for a plugin's isolated view. */
@Throws(Exception::class)
suspend fun RiffetApi.queryPlugin(
    queryId: String,
    params: JsonObject? = null,
    projectId: String? = null,
    sessionId: String? = null,
    locale: String? = null,
): JsonElement {
    val split = queryId.indexOf('/')
    require(split > 0 && split < queryId.length - 1) { "not a query id: $queryId" }
    val pluginId = queryId.substring(0, split)
    val name = queryId.substring(split + 1)
    val body = buildJsonObject {
        if (projectId != null) put("projectId", JsonPrimitive(projectId))
        if (sessionId != null) put("sessionId", JsonPrimitive(sessionId))
        if (locale != null) put("locale", JsonPrimitive(locale))
        if (params != null) put("params", params)
    }
    val response = request(
        io.ktor.http.HttpMethod.Post,
        "/api/integrations/${pluginId.enc()}/queries/${name.enc()}",
        body = body,
        timeoutMillis = 35_000,
    )
    val text = response.bodyAsText()
    if (text.isBlank()) return JsonNull
    return RiffetJson.instance.parseToJsonElement(text)
}

/** The summary route returns an empty object for an unfinished turn or an unconfigured model. */
@Throws(Exception::class)
suspend fun RiffetApi.pluginTurnSummary(sessionId: String, turn: String): String? {
    require(turn != "." && turn != "..")
    val result = get("/api/sessions/${sessionId.enc()}/turns/${turn.enc()}/summary").decode<JsonObject>()
    return (result["summary"] as? JsonPrimitive)?.takeIf { it.isString }?.content
}

/** Keep arbitrary JSON inside Kotlin when a native bridge calls a query. */
@Throws(Exception::class)
suspend fun RiffetApi.queryPluginJson(
    queryId: String,
    paramsJson: String?,
    projectId: String?,
    sessionId: String?,
    locale: String,
): String {
    val params = paramsJson?.let { RiffetJson.instance.parseToJsonElement(it) as JsonObject }
    return queryPlugin(queryId, params, projectId, sessionId, locale).toString()
}

/**
 * `GET /api/integrations/:id/files/<path>` read through Ktor (preserving Bearer auth, TLS pinning, mTLS,
 * server roaming and linked-server routing). Refuses paths with `..` or responses exceeding [maxBytes].
 */
@Throws(Exception::class)
suspend fun RiffetApi.pluginFile(
    pluginId: String,
    path: String,
    versionKey: String? = null,
    maxBytes: Long = MAX_PLUGIN_WEB_FILE_BYTES,
): ByteArray {
    require(maxBytes in 1..Int.MAX_VALUE.toLong()) { "Invalid plugin file limit" }
    val segments = path.split('/')
    require(path.isNotEmpty() && !path.startsWith('/') && segments.all { it.isNotEmpty() && it != "." && it != ".." && !it.contains('\\') }) {
        "Invalid plugin file path: $path"
    }
    val encodedPath = segments.joinToString("/") { it.enc() }
    val query = if (versionKey.isNullOrEmpty()) emptyList() else listOf("v" to versionKey)
    return pluginAsset("/api/integrations/${pluginId.enc()}/files/$encodedPath", query, maxBytes)
}

/** The package mark is available while the plugin is disabled too. */
@Throws(Exception::class)
suspend fun RiffetApi.pluginIcon(pluginId: String, version: String): ByteArray =
    pluginAsset("/api/plugin-icons/${pluginId.enc()}", listOf("v" to version), PLUGIN_PACKAGE_BUDGET_ICON_BYTES)

private suspend fun RiffetApi.pluginAsset(path: String, query: List<Pair<String, String>>, maxBytes: Long): ByteArray =
    streamGet(path, query) { response ->
        readBoundedBytes(response, maxBytes)
    }

private suspend fun readBoundedBytes(response: HttpResponse, maxBytes: Long): ByteArray {
    val declared = response.contentLength()
    if (declared != null && declared !in 0..maxBytes) error("Plugin file exceeds $maxBytes bytes")
    val channel = response.bodyAsChannel()
    val buffer = ByteArray(16 * 1024)
    var out = ByteArray(declared?.toInt()?.coerceAtLeast(0) ?: minOf(maxBytes, 64 * 1024L).toInt())
    var size = 0
    while (true) {
        val read = channel.readAvailable(buffer, 0, buffer.size)
        if (read < 0) break
        if (read == 0) continue
        if (size.toLong() + read > maxBytes) error("Plugin file exceeds $maxBytes bytes")
        if (size + read > out.size) out = out.copyOf(maxOf(minOf(out.size.toLong() * 2, maxBytes).toInt(), size + read))
        buffer.copyInto(out, size, 0, read)
        size += read
    }
    return out.copyOf(size)
}

/** Read only the fields used by the plugin's bot section. */
@Serializable
internal data class PluginChannels(val providers: List<NamedPluginContribution>, val accounts: List<PluginBotAccount>)

@Serializable
internal data class PluginBotAccount(
    val id: String,
    val kind: String,
    val botName: String? = null,
    val appId: String = "",
    val status: PluginStatus,
)

internal suspend fun RiffetApi.pluginChannels(): PluginChannels = get("/api/channels").decode()
