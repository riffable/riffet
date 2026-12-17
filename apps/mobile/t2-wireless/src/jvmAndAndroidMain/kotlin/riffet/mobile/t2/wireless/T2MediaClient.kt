package riffet.mobile.t2.wireless

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.DataInputStream
import java.io.EOFException
import java.io.OutputStream
import java.net.InetSocketAddress
import java.net.Socket

/**
 * Handshake metadata returned by the daemon's loopback `media` socket for one VS2 stream.
 * Mirrors the JSON line `{"ok":true,"streamId":1,"target":"virtual","codec":"avc",...}`.
 */
data class MediaStreamMeta(
    val streamId: Int,
    val target: String,
    val codec: String,
    val width: Int,
    val height: Int,
    val fps: Int,
    val bitrate: Int,
)

/**
 * A raw VS2 H.264 frame reader over the daemon's loopback media socket
 * (`127.0.0.1:<port>`, op `media`).
 *
 * Wire layout (docs/design/virtual-screen-streaming-v2.md §4.3): a 24-byte big-endian header
 * (`RVS2`, version, flags, streamId u16, seq u32, ptsUs u64, payloadLen u32) followed by
 * `payloadLen` Annex-B H.264 bytes. [readFrame] returns the complete `24 + payloadLen` byte
 * array so the caller can forward it verbatim as one binary WebSocket message.
 *
 * The handshake line is read from the same buffered stream as the binary frames: a fresh
 * `BufferedInputStream` may already have buffered the first frame bytes, so the JSON line and
 * the header reads must share it.
 */
class T2MediaClient internal constructor(
    private val socket: Socket,
    private val input: DataInputStream,
    private val output: OutputStream,
    val meta: MediaStreamMeta,
) : AutoCloseable {
    private val writeLock = Any()

    val isOpen: Boolean get() = !socket.isClosed && socket.isConnected

    /**
     * Reads exactly one complete VS2 frame. Returns `null` on a clean end of stream; throws
     * [T2MediaException] for a bad magic or an implausibly large payload length.
     */
    fun readFrame(): ByteArray? {
        val header = ByteArray(HEADER_BYTES)
        try {
            input.readFully(header)
        } catch (_: EOFException) {
            return null
        }
        if (header[0] != MAGIC[0] || header[1] != MAGIC[1] ||
            header[2] != MAGIC[2] || header[3] != MAGIC[3]
        ) {
            throw T2MediaException("T2_BAD_FRAME", "Invalid VS2 magic header")
        }
        val payloadLen = u32(header, 20)
        if (payloadLen > MAX_PAYLOAD_BYTES) {
            throw T2MediaException(
                "T2_BAD_FRAME",
                "VS2 payload length $payloadLen exceeds $MAX_PAYLOAD_BYTES",
            )
        }
        val frame = ByteArray(HEADER_BYTES + payloadLen)
        System.arraycopy(header, 0, frame, 0, HEADER_BYTES)
        if (payloadLen > 0) {
            input.readFully(frame, HEADER_BYTES, payloadLen)
        }
        return frame
    }

    /** Blocking frame loop; invoke on an IO dispatcher. Stops at EOF or when [close] runs. */
    fun readLoop(onFrame: (ByteArray) -> Unit) {
        while (true) {
            val frame = readFrame() ?: return
            onFrame(frame)
        }
    }

    /**
     * Writes one control JSON line (`{"t":"idr"}`, `{"t":"adapt",...}`, `{"t":"stop"}`) back to
     * the daemon. Thread-safe and newline-terminated.
     */
    fun sendControl(jsonLine: String) {
        synchronized(writeLock) {
            check(isOpen) { "T2 media socket is closed" }
            output.write(jsonLine.toByteArray(Charsets.UTF_8))
            output.write('\n'.code)
            output.flush()
        }
    }

    override fun close() {
        runCatching { socket.close() }
    }

    class T2MediaException(val code: String, override val message: String) : RuntimeException(message)

    companion object {
        const val HEADER_BYTES = 24
        const val MAX_PAYLOAD_BYTES = 4 * 1024 * 1024

        private val MAGIC = byteArrayOf('R'.code.toByte(), 'V'.code.toByte(), 'S'.code.toByte(), '2'.code.toByte())

        /** flags bit 0: SPS/PPS codec config. */
        const val FLAG_CONFIG = 0x01
        /** flags bit 1: IDR/key frame. */
        const val FLAG_KEY = 0x02
        /** flags bit 2: P-frame delta. */
        const val FLAG_DELTA = 0x04

        private val MediaJson = Json { ignoreUnknownKeys = true }

        /**
         * Connects to the daemon media socket and completes the `media` handshake. The daemon
         * answers one JSON metadata line before any VS2 frame.
         */
        suspend fun connect(
            port: Int,
            token: String,
            target: String = "virtual",
            maxEdge: Int = 720,
            fps: Int = 30,
            bitrate: Int = 1_500_000,
            connectTimeoutMs: Int = 5_000,
            handshakeTimeoutMs: Int = 10_000,
        ): T2MediaClient = withContext(Dispatchers.IO) {
            val socket = Socket()
            try {
                socket.tcpNoDelay = true
                socket.connect(InetSocketAddress("127.0.0.1", port), connectTimeoutMs)
                socket.soTimeout = handshakeTimeoutMs
                val buffered = BufferedInputStream(socket.getInputStream())
                val input = DataInputStream(buffered)
                val output = BufferedOutputStream(socket.getOutputStream())

                val request = buildJsonObject {
                    put("op", "media")
                    put("token", token)
                    put("target", target)
                    put("maxEdge", maxEdge)
                    put("fps", fps)
                    put("bitrate", bitrate)
                }
                output.write(request.toString().toByteArray(Charsets.UTF_8))
                output.write('\n'.code)
                output.flush()

                val line = readLine(buffered)
                val obj = MediaJson.parseToJsonElement(line) as? JsonObject
                    ?: throw T2MediaException("T2_MEDIA_FAILED", "Daemon returned non-object media handshake")
                if ((obj["ok"] as? JsonPrimitive)?.booleanOrNull != true) {
                    val code = (obj["code"] as? JsonPrimitive)?.contentOrNull ?: "T2_MEDIA_FAILED"
                    val message = (obj["message"] as? JsonPrimitive)?.contentOrNull
                        ?: "Daemon rejected media handshake"
                    throw T2MediaException(code, message)
                }
                val meta = MediaStreamMeta(
                    streamId = (obj["streamId"] as? JsonPrimitive)?.intOrNull ?: 1,
                    target = (obj["target"] as? JsonPrimitive)?.contentOrNull ?: target,
                    codec = (obj["codec"] as? JsonPrimitive)?.contentOrNull ?: "avc",
                    width = (obj["width"] as? JsonPrimitive)?.intOrNull ?: 0,
                    height = (obj["height"] as? JsonPrimitive)?.intOrNull ?: 0,
                    fps = (obj["fps"] as? JsonPrimitive)?.intOrNull ?: fps,
                    bitrate = (obj["bitrate"] as? JsonPrimitive)?.intOrNull ?: bitrate,
                )
                // Frames may follow indefinitely; do not impose the handshake read timeout on them.
                socket.soTimeout = 0
                T2MediaClient(socket, input, output, meta)
            } catch (e: Throwable) {
                runCatching { socket.close() }
                throw e
            }
        }

        /** Reads one LF-terminated UTF-8 line from the shared buffered stream. */
        private fun readLine(input: BufferedInputStream): String {
            val bytes = java.io.ByteArrayOutputStream()
            while (true) {
                val b = input.read()
                if (b == -1) throw EOFException("T2 media socket closed before handshake")
                if (b == '\n'.code) break
                if (b != '\r'.code) bytes.write(b)
            }
            return bytes.toString(Charsets.UTF_8)
        }

        private fun u32(header: ByteArray, offset: Int): Int =
            ((header[offset].toInt() and 0xFF) shl 24) or
                ((header[offset + 1].toInt() and 0xFF) shl 16) or
                ((header[offset + 2].toInt() and 0xFF) shl 8) or
                (header[offset + 3].toInt() and 0xFF)
    }
}
