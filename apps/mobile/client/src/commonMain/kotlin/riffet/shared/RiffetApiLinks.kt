package riffet.shared

import io.ktor.http.HttpMethod
import io.ktor.http.Url
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import riffet.contracts.LINK_BUDGET_CONTROL_MS
import riffet.contracts.LINK_BUDGET_HANDSHAKE_MS
import riffet.contracts.LinkWebAddressesResponse

/** Unlike the public auth status, the links list requires a valid credential even on loopback. */
internal suspend fun RiffetApi.checkLinkManagementAccess() {
    forServer(null).get("/api/links", timeoutMillis = LINK_BUDGET_CONTROL_MS.toLong()).discard()
}

internal suspend fun RiffetApi.createLinkInvite(url: String, inbound: Boolean): String {
    val response = forServer(null).request(
        HttpMethod.Post,
        "/api/links/invites",
        body = buildJsonObject { put("url", url); put("inbound", inbound) },
        timeoutMillis = LINK_BUDGET_CONTROL_MS.toLong(),
    ).decode<JsonObject>()
    return requireNotNull(response["link"]?.jsonPrimitive?.contentOrNull)
}

internal suspend fun RiffetApi.joinServerLink(link: String, inbound: Boolean) {
    // The peer's first handshake, its join acknowledgement and the reverse handshake.
    val timeoutMillis = 2L * LINK_BUDGET_HANDSHAKE_MS + LINK_BUDGET_CONTROL_MS
    forServer(null).request(
        HttpMethod.Post,
        "/api/links/join",
        body = buildJsonObject { put("link", link); put("inbound", inbound) },
        timeoutMillis = timeoutMillis,
    ).discard()
}

/** A browser destination on the linked peer, as advertised by the entry server. */
@Throws(Exception::class)
suspend fun RiffetApi.linkedServerWebAddress(serverId: String, entryIsLocal: Boolean): String? {
    if (serverId.isBlank()) return null
    val link = forServer(null).get("/api/links").decode<LinkWebAddressesResponse>()
        .links.firstOrNull { it.serverId == serverId } ?: return null
    return link.localWebUrl.takeIf { entryIsLocal }?.let(::webBase) ?: link.webUrl?.let(::webBase)
}

internal fun webBase(value: String): String? {
    if (value.any { it.isWhitespace() || it.isISOControl() || it in "\\?#" }) return null
    val scheme = value.substringBefore("://", "").lowercase()
    if (scheme != "http" && scheme != "https") return null
    val authority = value.substringAfter("://").substringBefore('/')
    if (authority.isEmpty() || authority.startsWith(':') || '@' in authority) return null
    val url = runCatching { Url(value) }.getOrNull() ?: return null
    return value.takeIf { url.host.isNotBlank() && url.port in 1..65535 }
}
