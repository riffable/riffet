package riffet.android

import io.ktor.client.HttpClient // compose-pitfalls: allow 宿主前台服务中继，桥接守护进程回环 socket 与服务器 WebSocket，非 Compose UI 传输
import io.ktor.client.plugins.websocket.webSocket // compose-pitfalls: allow 同上，宿主中继
import io.ktor.client.request.header // compose-pitfalls: allow 同上，宿主中继
import io.ktor.http.HttpHeaders
import io.ktor.websocket.Frame
import io.ktor.websocket.readText
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.channels.Channel
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import riffet.mobile.t2.wireless.MediaStreamMeta
import riffet.mobile.t2.wireless.T2InputClient
import riffet.mobile.t2.wireless.T2MediaClient
import riffet.shared.AppLog
import riffet.shared.DeviceControl
import riffet.shared.createRiffetHttpClient
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/**
 * Coordinates the daemon loopback media/input sockets with the Riffet Server WebSockets for the
 * Phase 2 H.264 push stream (`docs/design/virtual-screen-streaming-v2.md` §4).
 *
 * Media path: daemon `media` socket -> raw VS2 frames -> binary `WS /api/devices/me/media`;
 * server text control (`idr`/`adapt`/`stop`) -> daemon media control lines.
 * Input path: server `WS /api/devices/me/input` text pointer/key lines -> daemon `input` socket.
 *
 * Backpressure mirrors an OkHttp `webSocket.queueSize()` policy: once the outgoing byte backlog
 * exceeds [DROP_QUEUE_BYTES], pure `DELTA` frames are dropped so a slow 5G uplink cannot build a
 * latency queue. `CONFIG`/`KEY` frames are always forwarded. A single active relay exists;
 * [start] tears down any previous session first and [stop] is idempotent.
 *
 * The token is only ever passed in the `Authorization: Bearer` header / daemon handshake and is
 * never logged.
 */
internal object VirtualStreamRelay {
    private const val TAG = "virtual-stream"

    /** Mirrors the required OkHttp queue-size threshold (64 KiB). */
    private const val DROP_QUEUE_BYTES = 64L * 1024L
    private const val WS_OPEN_TIMEOUT_MS = 10_000L

    private val startMutex = Mutex()

    @Volatile
    private var session: Session? = null

    /** Current server origin + active device token resolved by [RiffetDevice]. */
    data class ServerConnection(val baseUrl: String, val token: String)

    private class Session(
        val media: T2MediaClient,
        val input: T2InputClient,
        val http: HttpClient,
        val scope: CoroutineScope,
    ) {
        private val closed = AtomicBoolean(false)

        fun close() {
            if (!closed.compareAndSet(false, true)) return
            runCatching { scope.cancel() }
            runCatching { media.close() }
            runCatching { input.close() }
            runCatching { http.close() }
        }
    }

    /**
     * Opens the daemon media/input sockets and both server WebSockets. Returns the negotiated
     * [MediaStreamMeta] once the media WebSocket is open. Throws on daemon/codec or WS failure so
     * the plugin can answer `T2_STREAM_FAILED` and let the server fall back to P1 JPEG.
     */
    suspend fun start(
        connection: ServerConnection,
        daemonPort: Int,
        daemonToken: String,
        target: String,
        maxEdge: Int,
        fps: Int,
        bitrate: Int,
    ): MediaStreamMeta = startMutex.withLock {
        stop()

        // Daemon handshake first: a codec/encoder failure is the signal for JPEG fallback.
        val media = T2MediaClient.connect(
            port = daemonPort,
            token = daemonToken,
            target = target,
            maxEdge = maxEdge,
            fps = fps,
            bitrate = bitrate,
        )
        val input = T2InputClient.connect(port = daemonPort, token = daemonToken)
        // Same OkHttp-backed, mTLS/pinned transport as RiffetApi (the Ktor OkHttp engine is
        // runtime-only on androidApp's compile classpath, so we go through the public factory).
        val http = createRiffetHttpClient()

        val mediaUrl = buildMediaUrl(connection.baseUrl, media.meta)
        val inputUrl = buildInputUrl(connection.baseUrl)
        // Completes normally once the media WS is open, exceptionally on handshake/connect failure.
        val openGate = CompletableDeferred<Unit>()

        val sessionScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val newSession = Session(media, input, http, sessionScope)
        // Publish before launching so an immediate control-off emission cannot orphan the session.
        session = newSession

        sessionScope.launch {
            val mediaJob = launch {
                runMediaWebSocket(http, media, connection.token, mediaUrl, openGate)
            }
            launch { runInputWebSocket(http, input, connection.token, inputUrl) }
            // Owner toggled control off: tear this session down immediately.
            launch {
                runCatching {
                    DeviceControl.allowed.collect { allowed ->
                        if (!allowed) stop()
                    }
                }
            }
            mediaJob.join()
            // Media WS ended (e.g. 2 s idle teardown or server stop): close input WS & daemon clients too.
            if (session === newSession) stop()
        }

        try {
            withTimeout(WS_OPEN_TIMEOUT_MS) { openGate.await() }
        } catch (t: Throwable) {
            stop()
            throw t
        }
        AppLog.log(TAG, "stream started target=${media.meta.target} ${media.meta.width}x${media.meta.height}")
        media.meta
    }

    /** Stops the active relay and closes every socket/client. Idempotent. */
    fun stop() {
        val current = session ?: return
        session = null
        current.close()
    }

    private suspend fun runMediaWebSocket(
        http: HttpClient,
        media: T2MediaClient,
        token: String,
        url: String,
        openGate: CompletableDeferred<Unit>,
    ) {
        try {
            http.webSocket(url, request = {
                header(HttpHeaders.Authorization, "Bearer $token")
            }) {
                openGate.complete(Unit)

                // Byte-accounted outbound queue equivalent to OkHttp's WebSocket.queueSize().
                val queuedBytes = AtomicLong(0)
                // perf-rules: allow 通道按字节记账（queuedBytes + DROP_QUEUE_BYTES）并丢弃 DELTA 帧，不是无界增长
                val outbound = Channel<ByteArray>(Channel.UNLIMITED)

                val sender = launch {
                    for (frame in outbound) {
                        try {
                            send(Frame.Binary(fin = true, data = frame))
                        } finally {
                            queuedBytes.addAndGet(-frame.size.toLong())
                        }
                    }
                }

                val reader = launch(Dispatchers.IO) {
                    runCatching {
                        media.readLoop { frame ->
                            val flags = frame[5].toInt() and 0xFF
                            if (flags == T2MediaClient.FLAG_DELTA &&
                                queuedBytes.get() > DROP_QUEUE_BYTES
                            ) {
                                return@readLoop
                            }
                            queuedBytes.addAndGet(frame.size.toLong())
                            // Unlimited channel + byte threshold: trySend cannot fail here.
                            outbound.trySend(frame)
                        }
                    }.onFailure { AppLog.log(TAG, "media read loop ended: ${it::class.simpleName}") }
                }

                try {
                    for (message in incoming) {
                        if (message is Frame.Text) {
                            // Server control text is forwarded verbatim to the daemon media socket.
                            runCatching { media.sendControl(message.readText()) }
                        }
                    }
                } finally {
                    reader.cancel()
                    sender.cancel()
                    outbound.close()
                    // Unblock the blocking readLoop and release the daemon media slot promptly.
                    runCatching { media.close() }
                }
            }
        } catch (t: Throwable) {
            if (!openGate.isCompleted) openGate.completeExceptionally(t)
            AppLog.log(TAG, "media websocket ended: ${t::class.simpleName}")
        }
    }

    private suspend fun runInputWebSocket(
        http: HttpClient,
        input: T2InputClient,
        token: String,
        url: String,
    ) {
        try {
            http.webSocket(url, request = {
                header(HttpHeaders.Authorization, "Bearer $token")
            }) {
                for (message in incoming) {
                    if (message is Frame.Text) {
                        val line = message.readText()
                        // Each input carries its own target, independent of the active video stream.
                        if (HostArbiter.instance.activeOwner() != null) {
                            val event = runCatching { Json.parseToJsonElement(line) as? JsonObject }.getOrNull()
                            if (event?.get("target") != JsonPrimitive("virtual")) continue
                        }
                        runCatching { input.sendLine(line) }
                    }
                }
            }
        } catch (t: Throwable) {
            // Input WS absence must not kill the media stream; plugin tap/key ops still work.
            AppLog.log(TAG, "input websocket ended: ${t::class.simpleName}")
        }
    }

    /** `http(s)://host[:port]` -> `ws(s)://host[:port]`, preserving any base path. */
    internal fun toWebSocketOrigin(baseUrl: String): String {
        val trimmed = baseUrl.trimEnd('/')
        return when {
            trimmed.startsWith("https://") -> "wss://" + trimmed.removePrefix("https://")
            trimmed.startsWith("http://") -> "ws://" + trimmed.removePrefix("http://")
            else -> trimmed.replaceFirst(Regex("^http"), "ws")
        }
    }

    private fun buildMediaUrl(baseUrl: String, meta: MediaStreamMeta): String = buildString {
        append(toWebSocketOrigin(baseUrl))
        append("/api/devices/me/media?v=2")
        append("&target=").append(meta.target)
        append("&w=").append(meta.width)
        append("&h=").append(meta.height)
        append("&fps=").append(meta.fps)
        append("&bitrate=").append(meta.bitrate)
    }

    private fun buildInputUrl(baseUrl: String): String =
        toWebSocketOrigin(baseUrl) + "/api/devices/me/input"
}
