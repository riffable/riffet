package riffet.shared

import io.ktor.client.plugins.websocket.DefaultClientWebSocketSession
import io.ktor.client.plugins.websocket.webSocket
import io.ktor.client.request.header
import io.ktor.http.HttpHeaders
import riffet.contracts.VOICE_ROUTE

private val VOICE_HTTP_PREFIX = Regex("^http")

/** `WS /api/voice/ws` full-duplex voice bus on the entry server (`docs/design/full-duplex-voice.md`). */
@Throws(Exception::class)
suspend fun RiffetApi.voiceSocket(block: suspend DefaultClientWebSocketSession.() -> Unit) {
    val token = readToken()
    val url = baseUrl.replaceFirst(VOICE_HTTP_PREFIX, "ws") + VOICE_ROUTE
    http.webSocket(url, request = {
        if (!token.isNullOrEmpty()) header(HttpHeaders.Authorization, "Bearer $token")
        if (config.features.isNotEmpty()) header(FeaturesHeader, config.features.joinToString(","))
        pluginCapabilities(config)
    }) { block() }
}
