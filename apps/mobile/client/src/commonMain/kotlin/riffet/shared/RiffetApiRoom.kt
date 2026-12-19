package riffet.shared

import io.ktor.client.HttpClient
import io.ktor.client.plugins.HttpTimeoutConfig
import io.ktor.client.plugins.sse.SSEClientException
import io.ktor.client.plugins.sse.sse
import io.ktor.client.plugins.timeout
import io.ktor.client.request.header
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsText
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.sse.ServerSentEvent
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.produceIn
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import riffet.contracts.RiffetJson
import riffet.contracts.RoomSendRequest
import riffet.contracts.RoomSendResponse
import riffet.contracts.RoomSnapshot
import riffet.contracts.RoomStreamEvent
import riffet.contracts.RoomTurn
import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds

/*
 * Multi-participant room HTTP & SSE endpoints (`apps/server/src/routes/room.ts`).
 */

@Serializable
private data class RoomTurnCancelResponse(val turn: RoomTurn? = null)

/** Decodes string-typed `backendId` payloads directly without `AgentWire.lift` rewriting plugin ids to `"pi"`. */
internal fun <T> decodeDirectJson(text: String, serializer: KSerializer<T>): T =
    RiffetJson.instance.decodeFromString(serializer, text)

internal suspend fun <T> RiffetApi.decodeDirect(response: HttpResponse, serializer: KSerializer<T>): T {
    val text = response.bodyAsText()
    return withContext(parseContext) { decodeDirectJson(text, serializer) }
}

/** `GET /api/sessions/:id/room`: participants and guest turns for a room conversation. */
@Throws(Exception::class)
suspend fun RiffetApi.sessionRoom(sessionId: String): RoomSnapshot =
    decodeDirect(get("/api/sessions/${sessionId.enc()}/room"), RoomSnapshot.serializer())

/** `POST /api/sessions/:id/room/send`: dispatches a leading-mention message to addressed room participants. */
@Throws(Exception::class)
suspend fun RiffetApi.sendRoomMessage(sessionId: String, request: RoomSendRequest): RoomSendResponse =
    decodeDirect(post("/api/sessions/${sessionId.enc()}/room/send", wireBody(request)), RoomSendResponse.serializer())

/** `POST /api/sessions/:id/room/turns/:turnId/cancel`: cancels an active guest room turn. */
@Throws(Exception::class)
suspend fun RiffetApi.cancelRoomTurn(sessionId: String, turnId: String): RoomTurn? =
    decodeDirect(post("/api/sessions/${sessionId.enc()}/room/turns/${turnId.enc()}/cancel"), RoomTurnCancelResponse.serializer()).turn

/** Active SSE subscription for `GET /api/sessions/:id/room/stream`. */
class RoomStreamSession(
    val events: Flow<RoomStreamEvent>,
    val connection: StateFlow<StreamConnection>,
    private val kicks: Channel<Unit>,
) {
    /** Cuts any active reconnect backoff short (e.g. foreground resume or network change). */
    fun kick() {
        kicks.trySend(Unit)
    }
}

/** `GET /api/sessions/:id/room/stream`: SSE stream emitting `snapshot`, `turn`, and `participant` frames. */
fun RiffetApi.streamSessionRoom(sessionId: String): RoomStreamSession = RoomStreamSource(
    http = http,
    url = resolveUrl("/api/sessions/${sessionId.enc()}/room/stream"),
    tokenProvider = tokenProvider,
    config = config,
).open()

/** Server beats every 15 s; three missed beats indicates a dead socket. */
private val ROOM_STREAM_SILENCE: Duration = 45.seconds

/** Decodes a single SSE frame from `/api/sessions/:id/room/stream`; skips comments, pings, and malformed frames. */
internal fun decodeRoomStreamFrame(event: ServerSentEvent): RoomStreamEvent? {
    val raw = event.data?.takeIf { it.isNotBlank() } ?: return null
    val decoded = runCatching {
        RiffetJson.instance.decodeFromString(RoomStreamEvent.serializer(), raw)
    }.getOrNull() ?: return null
    return decoded
}

private class RoomStreamSource(
    private val http: HttpClient,
    private val url: String,
    private val tokenProvider: suspend () -> String?,
    private val config: RiffetClientConfig,
) {
    fun open(): RoomStreamSession {
        val connection = MutableStateFlow<StreamConnection>(StreamConnection.Connecting)
        val kicks = Channel<Unit>(Channel.CONFLATED)
        val events = flow {
            var attempt = 0
            while (true) {
                connection.value = if (attempt == 0) StreamConnection.Connecting else StreamConnection.Reconnecting(attempt)
                kicks.tryReceive()
                try {
                    val token = tokenProvider()
                    AppLog.log("room", "dial attempt=$attempt")
                    http.sse(
                        urlString = url,
                        request = {
                            timeout {
                                requestTimeoutMillis = HttpTimeoutConfig.INFINITE_TIMEOUT_MS
                                socketTimeoutMillis = HttpTimeoutConfig.INFINITE_TIMEOUT_MS
                            }
                            if (!token.isNullOrEmpty()) header(HttpHeaders.Authorization, "Bearer $token")
                            if (config.features.isNotEmpty()) header(FeaturesHeader, config.features.joinToString(","))
                            pluginCapabilities(config)
                        },
                        showCommentEvents = true,
                    ) {
                        val incomingEvents = incoming.produceIn(this)
                        try {
                            var live = false
                            while (true) {
                                val received = withTimeoutOrNull(ROOM_STREAM_SILENCE) { incomingEvents.receiveCatching() }
                                if (received == null) {
                                    AppLog.log("room", "watchdog: silent, redialling")
                                    break
                                }
                                val frame = received.getOrNull()
                                if (frame == null) {
                                    AppLog.log("room", "closed by server")
                                    break
                                }
                                if (!live) {
                                    live = true
                                    attempt = 0
                                    connection.value = StreamConnection.Live
                                }
                                decodeRoomStreamFrame(frame)?.let { emit(it) }
                            }
                        } finally {
                            incomingEvents.cancel()
                        }
                    }
                } catch (cancellation: CancellationException) {
                    AppLog.log("room", "cancelled")
                    throw cancellation
                } catch (error: Throwable) {
                    if (error.isUnauthorized()) {
                        AppLog.log("room", "unauthenticated, not redialling")
                        return@flow
                    }
                    if ((error is RiffetHttpException && error.status == 404) ||
                        (error is SSEClientException && error.response?.status == HttpStatusCode.NotFound)
                    ) {
                        AppLog.log("room", "route missing on this server, not redialling")
                        return@flow
                    }
                    AppLog.log("room", "failed ${error::class.simpleName}: ${error.message}")
                }
                withTimeoutOrNull(config.retry.delayFor(attempt)) { kicks.receive() }
                attempt += 1
            }
        }
        return RoomStreamSession(events, connection.asStateFlow(), kicks)
    }
}
