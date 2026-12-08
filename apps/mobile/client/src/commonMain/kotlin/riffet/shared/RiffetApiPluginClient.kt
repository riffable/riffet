package riffet.shared

import kotlinx.serialization.Serializable
import riffet.i18n.L10n
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject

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

/** An Agent's declared icon as paths; null when it declares none (404). */
@Throws(Exception::class)
suspend fun RiffetApi.agentIconPaths(agentId: String): IconPaths? = iconPaths("/api/agent-icons/${agentId.enc()}")

/** A view's declared icon as paths; null when it declares none (404). */
@Throws(Exception::class)
suspend fun RiffetApi.viewIconPaths(viewId: String): IconPaths? = iconPaths("/api/view-icons/${viewId.enc()}")

private suspend fun RiffetApi.iconPaths(path: String): IconPaths? = try {
    get(path, listOf("format" to "paths")).decode<IconPaths>()
} catch (error: RiffetHttpException) {
    if (error.status == 404) null else throw error
}
