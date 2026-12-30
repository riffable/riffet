package riffet.mobile.t2.wireless

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import java.io.BufferedReader
import java.io.BufferedWriter
import java.io.Closeable
import java.io.EOFException
import java.io.IOException
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.net.InetSocketAddress
import java.net.Socket

/**
 * Authenticated loopback NDJSON client speaking directly to a locally running `riffet.t2.T2Daemon`
 * (`127.0.0.1:<port>`). Used by Android's `riffet.mobile.virtual-screen` plugin so Riffet Server
 * and Web can stream & control the phone's hidden VirtualDisplay over `DeviceChannel` even when
 * no USB cable or LAN ADB link exists.
 */
class T2LocalClient private constructor(
    private val socket: Socket,
    private val reader: BufferedReader,
    private val writer: BufferedWriter,
    val ready: T2DaemonReady,
    /** Loopback daemon token for the media/input sockets; never log it. */
    val token: String,
) : Closeable {
    private val lock = Mutex()
    private var nextId = 1

    val isOpen: Boolean get() = !socket.isClosed && socket.isConnected

    /** Sends one serialized NDJSON command and returns the parsed response object on `ok: true`. */
    suspend fun request(op: String, extra: Map<String, Any?> = emptyMap()): JsonObject = lock.withLock {
        withContext(Dispatchers.IO) {
            if (!isOpen) throw IOException("T2 daemon socket is closed")
            val id = nextId++
            val req = buildJsonObject {
                put("id", id)
                put("op", op)
                for ((k, v) in extra) {
                    when (v) {
                        null -> Unit
                        is String -> put(k, v)
                        is Int -> put(k, v)
                        is Long -> put(k, v)
                        is Boolean -> put(k, v)
                        is Double -> put(k, v)
                        is JsonArray -> put(k, v)
                        is JsonObject -> put(k, v)
                        else -> put(k, v.toString())
                    }
                }
            }
            val line = try {
                writer.write(req.toString())
                writer.write("\n")
                writer.flush()
                reader.readLine() ?: throw EOFException("T2 daemon closed connection during '$op'")
            } catch (error: IOException) {
                // A late response on this serialized stream must never satisfy the next request.
                close()
                throw error
            }
            val obj = T2ClientJson.parseToJsonElement(line) as? JsonObject
                ?: error("T2 daemon returned non-object JSON")
            if ((obj["ok"] as? JsonPrimitive)?.booleanOrNull != true) {
                val code = (obj["code"] as? JsonPrimitive)?.contentOrNull ?: "T2_DAEMON_FAILED"
                val msg = (obj["message"] as? JsonPrimitive)?.contentOrNull ?: "T2 daemon rejected '$op'"
                throw T2LocalException(code, msg)
            }
            obj
        }
    }

    override fun close() {
        runCatching { socket.close() }
    }

    class T2LocalException(val code: String, override val message: String) : RuntimeException(message)

    companion object {
        private val T2ClientJson = Json { ignoreUnknownKeys = true }

        /** Connects to `127.0.0.1:<ready.port>` and completes the 128-bit `auth` handshake. */
        suspend fun connect(
            ready: T2DaemonReady,
            token: String,
            connectTimeoutMs: Int = 5_000,
            readTimeoutMs: Int = 20_000,
        ): T2LocalClient = withContext(Dispatchers.IO) {
            val socket = Socket()
            try {
                socket.connect(InetSocketAddress("127.0.0.1", ready.port), connectTimeoutMs)
                socket.soTimeout = readTimeoutMs
                val reader = BufferedReader(InputStreamReader(socket.getInputStream(), Charsets.UTF_8))
                val writer = BufferedWriter(OutputStreamWriter(socket.getOutputStream(), Charsets.UTF_8))
                val client = T2LocalClient(socket, reader, writer, ready, token)
                client.request("auth", mapOf("token" to token))
                client
            } catch (e: Throwable) {
                runCatching { socket.close() }
                throw e
            }
        }
    }
}
