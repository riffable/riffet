package riffet.win

import io.ktor.client.plugins.websocket.webSocket
import io.ktor.client.request.header
import io.ktor.http.HttpHeaders
import io.ktor.websocket.Frame
import io.ktor.websocket.WebSocketSession
import io.ktor.websocket.readText
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import riffet.contracts.BROWSER_PLUGIN_BUDGET_VIEWER_BUFFER_BYTES
import riffet.contracts.RiffetJson
import riffet.shared.RiffetApi
import riffet.shared.pluginCapabilities

/** One viewer per workbench. A new visit has a new id even when it returns to the same session. */
internal class WinBrowser(private val emit: (Long, ByteArray, Boolean) -> Unit) {
    private class Viewer(val id: Long) {
        var socket: WebSocketSession? = null
        var job: Job? = null
    }

    private var active: Viewer? = null

    fun close(id: Long? = null) {
        val viewer = active ?: return
        if (id != null && id != viewer.id) return
        active = null
        viewer.job?.cancel()
    }

    fun open(scope: CoroutineScope, api: RiffetApi, sessionId: String, id: Long) {
        close()
        val viewer = Viewer(id)
        active = viewer
        viewer.job = scope.launch {
            try {
                val token = api.readToken()
                val address = api.resolveUrl("/api/integrations/riffet.browser/channels/live", listOf("sessionId" to sessionId))
                api.http.webSocket("ws" + address.removePrefix("http"), request = {
                    url.parameters.append("sessionId", sessionId)
                    if (!token.isNullOrEmpty()) header(HttpHeaders.Authorization, "Bearer $token")
                    pluginCapabilities(api.config)
                }) {
                    maxFrameSize = BROWSER_PLUGIN_BUDGET_VIEWER_BUFFER_BYTES
                    viewer.socket = this
                    for (frame in incoming) {
                        if (active !== viewer) break
                        when (frame) {
                            is Frame.Binary -> if (frame.data.isNotEmpty() && frame.data.size <= BROWSER_PLUGIN_BUDGET_VIEWER_BUFFER_BYTES)
                                emit(id, frame.data, true)
                            is Frame.Text -> publish(id, frame.readText())
                            else -> Unit
                        }
                    }
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                // Missing plugin, unsupported peer or network loss all retire this viewer.
            } finally {
                if (active === viewer) {
                    active = null
                    emit(id, """{"closed":true}""".encodeToByteArray(), false)
                }
            }
        }
    }

    private fun publish(id: Long, text: String) {
        val event = RiffetJson.instance.parseToJsonElement(text).jsonObject
        val update = when (event["type"]?.jsonPrimitive?.contentOrNull) {
            "state" -> buildJsonObject {
                put("installed", event.getValue("installed"))
                put("tabs", event.getValue("tabs"))
                put("viewport", event.getValue("viewport"))
                event["pending"]?.let { put("pending", it) }
            }
            "error" -> buildJsonObject { put("error", event.getValue("message")) }
            else -> return
        }
        emit(id, update.toString().encodeToByteArray(), false)
    }

    fun input(id: Long, input: JsonObject): Boolean {
        val socket = active?.takeIf { it.id == id }?.socket ?: return false
        val action = input.getValue("command").jsonPrimitive.content
        val message = JsonObject((input - "command") + ("type" to JsonPrimitive(action)))
        return socket.outgoing.trySend(Frame.Text(message.toString())).isSuccess
    }
}
