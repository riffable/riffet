package riffet.mobile.t2.wireless

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.EOFException
import java.io.OutputStream
import java.net.InetSocketAddress
import java.net.Socket

/**
 * Fire-and-forget NDJSON input client over the daemon's loopback `input` socket
 * (`127.0.0.1:<port>`, op `input`). After the `{"op":"input","token":...}` handshake the server
 * forwards pointer/key lines straight to the daemon, which injects them into the selected target
 * display. Writes are serialized and newline-terminated; the token is never logged.
 */
class T2InputClient internal constructor(
    private val socket: Socket,
    private val output: OutputStream,
) : AutoCloseable {
    private val writeLock = Any()

    val isOpen: Boolean get() = !socket.isClosed && socket.isConnected

    /** Thread-safe write of one NDJSON command line (`{"op":"pointer",...}` / `{"op":"key",...}`). */
    fun sendLine(jsonLine: String) {
        synchronized(writeLock) {
            check(isOpen) { "T2 input socket is closed" }
            output.write(jsonLine.toByteArray(Charsets.UTF_8))
            output.write('\n'.code)
            output.flush()
        }
    }

    override fun close() {
        runCatching { socket.close() }
    }

    class T2InputException(val code: String, override val message: String) : RuntimeException(message)

    companion object {
        private val InputJson = Json { ignoreUnknownKeys = true }

        /** Connects and completes the `input` handshake, expecting `{"ok":true,"role":"input"}`. */
        suspend fun connect(
            port: Int,
            token: String,
            connectTimeoutMs: Int = 5_000,
            handshakeTimeoutMs: Int = 10_000,
        ): T2InputClient = withContext(Dispatchers.IO) {
            val socket = Socket()
            try {
                socket.tcpNoDelay = true
                socket.connect(InetSocketAddress("127.0.0.1", port), connectTimeoutMs)
                socket.soTimeout = handshakeTimeoutMs
                val buffered = BufferedInputStream(socket.getInputStream())
                val output = BufferedOutputStream(socket.getOutputStream())

                val request = buildJsonObject {
                    put("op", "input")
                    put("token", token)
                }
                output.write(request.toString().toByteArray(Charsets.UTF_8))
                output.write('\n'.code)
                output.flush()

                val line = readLine(buffered)
                val obj = InputJson.parseToJsonElement(line) as? JsonObject
                    ?: throw T2InputException("T2_INPUT_FAILED", "Daemon returned non-object input handshake")
                if ((obj["ok"] as? JsonPrimitive)?.booleanOrNull != true) {
                    val code = (obj["code"] as? JsonPrimitive)?.contentOrNull ?: "T2_INPUT_FAILED"
                    val message = (obj["message"] as? JsonPrimitive)?.contentOrNull
                        ?: "Daemon rejected input handshake"
                    throw T2InputException(code, message)
                }
                socket.soTimeout = 0
                T2InputClient(socket, output)
            } catch (e: Throwable) {
                runCatching { socket.close() }
                throw e
            }
        }

        private fun readLine(input: BufferedInputStream): String {
            val bytes = java.io.ByteArrayOutputStream()
            while (true) {
                val b = input.read()
                if (b == -1) throw EOFException("T2 input socket closed before handshake")
                if (b == '\n'.code) break
                if (b != '\r'.code) bytes.write(b)
            }
            return bytes.toString(Charsets.UTF_8)
        }
    }
}
