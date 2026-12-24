package riffet.shared

import io.ktor.http.Url
import riffet.contracts.LinkWebAddressesResponse

/** A browser destination on the linked peer, as advertised by the entry server. */
@Throws(Exception::class)
suspend fun RiffetApi.linkedServerWebAddress(serverId: String, entryIsLocal: Boolean): String? {
    if (serverId.isBlank()) return null
    val link = forServer(null).get("/api/links").decode<LinkWebAddressesResponse>()
        .links.firstOrNull { it.serverId == serverId } ?: return null
    return link.localWebUrl.takeIf { entryIsLocal }?.let(::webBase) ?: link.webUrl?.let(::webBase)
}

private fun webBase(value: String): String? {
    if (value.any { it.isWhitespace() || it.isISOControl() || it in "\\?#" }) return null
    val scheme = value.substringBefore("://", "").lowercase()
    if (scheme != "http" && scheme != "https") return null
    val authority = value.substringAfter("://").substringBefore('/')
    if (authority.isEmpty() || authority.startsWith(':') || '@' in authority) return null
    val url = runCatching { Url(value) }.getOrNull() ?: return null
    return value.takeIf { url.host.isNotBlank() && url.port in 1..65535 }
}
