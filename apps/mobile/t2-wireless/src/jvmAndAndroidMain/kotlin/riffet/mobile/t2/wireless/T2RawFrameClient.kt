package riffet.mobile.t2.wireless

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.EOFException
import java.net.InetSocketAddress
import java.net.Socket

/** Handshake metadata returned by the daemon's loopback `rawframe` socket. */
data class RawFrameStreamMeta(
    val target: String,
    val width: Int,
    val height: Int,
    val fps: Int,
    val pixelFormat: Int,
    val format: String,
    val mirrorTier: String,
    val displayId: Int,
    val displayWidth: Int,
    val displayHeight: Int,
    val rotation: Int,
) {
    val isLandscape: Boolean
        get() = displayWidth > 0 && displayHeight > 0 && displayWidth > displayHeight
}

/** Display geometry confirmed by [T2RawFrameClient.waitForLandscape]. */
data class LandscapeGeometry(
    val displayId: Int,
    val displayWidth: Int,
    val displayHeight: Int,
    val rotation: Int,
)

/** Parsed 28-byte big-endian RFR1 header. */
data class Rfr1Header(
    val version: Int,
    val pixelFormat: Int,
    val width: Int,
    val height: Int,
    val rotation: Int,
    val flags: Int,
    val seq: Long,
    val captureUptimeUs: Long,
    val payloadLen: Int,
) {
    val isKey: Boolean get() = (flags and T2RawFrameClient.FLAG_KEY) != 0
    val isSecureBlack: Boolean get() = (flags and T2RawFrameClient.FLAG_SECURE_BLACK) != 0
    val droppedPrev: Boolean get() = (flags and T2RawFrameClient.FLAG_DROPPED_PREV) != 0

    fun expectedRawSize(): Int? = when (pixelFormat) {
        T2RawFrameClient.FMT_RGBA_8888 -> width * height * 4
        T2RawFrameClient.FMT_RGB_888 -> width * height * 3
        T2RawFrameClient.FMT_GRAY_8 -> width * height
        else -> null
    }
}

/** One decoded RFR1 frame (header + payload). */
data class Rfr1FramePacket(
    val header: Rfr1Header,
    val payload: ByteArray,
    val payloadLength: Int = payload.size,
) {
    fun copyPayload(): ByteArray = payload.copyOf(payloadLength)

    override fun equals(other: Any?): Boolean {
        if (this === other) return true
        if (other !is Rfr1FramePacket) return false
        return header == other.header &&
            payloadLength == other.payloadLength &&
            payload.copyOf(payloadLength).contentEquals(other.payload.copyOf(other.payloadLength))
    }

    override fun hashCode(): Int {
        var result = header.hashCode()
        result = 31 * result + payloadLength
        for (i in 0 until payloadLength) {
            result = 31 * result + payload[i].toInt()
        }
        return result
    }
}

/**
 * Low-latency RFR1 raw frame stream client over the daemon's loopback `rawframe` socket
 * (`127.0.0.1:<port>`, op `rawframe`).
 *
 * Wire layout: 28-byte big-endian header (`RFR1`, version=1, pixelFormat, width u16, height u16,
 * rotation u8, flags u8, seq u32, captureUptimeUs u64, payloadLen u32) followed by `payloadLen`
 * bytes. Shares one [BufferedInputStream] across the JSON handshake line and the binary frame
 * stream so bytes prefetched after the handshake newline are never lost.
 */
class T2RawFrameClient internal constructor(
    private val socket: Socket,
    private val input: DataInputStream,
    val meta: RawFrameStreamMeta,
) : AutoCloseable {
    private val headerScratch = ByteArray(HEADER_BYTES)
    private var payloadScratch = ByteArray(
        (meta.width * meta.height * (if (meta.pixelFormat == FMT_GRAY_8) 1 else 3)).coerceAtLeast(1024),
    )

    val isOpen: Boolean get() = !socket.isClosed && socket.isConnected

    /**
     * Reads one complete RFR1 frame. Returns `null` on a clean end-of-stream before the next
     * header; throws [T2RawFrameException] on bad magic, unsupported version, oversized payload,
     * raw raster size mismatch, or mid-frame EOF.
     *
     * When [reuseBuffer] is `true`, the returned [Rfr1FramePacket.payload] references an internal
     * scratch array valid only until the next [readFrame] call (`payloadLength` gives the active
     * byte count).
     */
    fun readFrame(reuseBuffer: Boolean = false): Rfr1FramePacket? {
        try {
            input.readFully(headerScratch, 0, HEADER_BYTES)
        } catch (_: EOFException) {
            return null
        }
        val header = decodeHeader(headerScratch, 0)
        val expectedRaw = header.expectedRawSize()
        if (expectedRaw != null && header.payloadLen != expectedRaw) {
            throw T2RawFrameException(
                "T2_BAD_FRAME",
                "RFR1 raw payload mismatch: got ${header.payloadLen}, expected $expectedRaw " +
                    "for ${header.width}x${header.height} fmt=${header.pixelFormat}",
            )
        }

        val payloadLen = header.payloadLen
        if (reuseBuffer) {
            if (payloadScratch.size < payloadLen) {
                payloadScratch = ByteArray(payloadLen)
            }
            if (payloadLen > 0) {
                try {
                    input.readFully(payloadScratch, 0, payloadLen)
                } catch (e: EOFException) {
                    throw T2RawFrameException("T2_TRUNCATED_FRAME", "EOF while reading RFR1 payload")
                }
            }
            return Rfr1FramePacket(header, payloadScratch, payloadLen)
        }

        val payload = ByteArray(payloadLen)
        if (payloadLen > 0) {
            try {
                input.readFully(payload, 0, payloadLen)
            } catch (e: EOFException) {
                throw T2RawFrameException("T2_TRUNCATED_FRAME", "EOF while reading RFR1 payload")
            }
        }
        return Rfr1FramePacket(header, payload, payloadLen)
    }

    /** Blocking frame loop; invoke on an IO dispatcher. Stops at EOF or when [close] runs. */
    fun readLoop(reuseBuffer: Boolean = false, onFrame: (Rfr1FramePacket) -> Unit) {
        while (true) {
            val frame = readFrame(reuseBuffer = reuseBuffer) ?: return
            onFrame(frame)
        }
    }

    override fun close() {
        runCatching { socket.close() }
    }

    class T2RawFrameException(val code: String, override val message: String) : RuntimeException(message)

    companion object {
        const val HEADER_BYTES = 28
        const val VERSION = 1
        const val MAX_PAYLOAD_BYTES = 32 * 1024 * 1024

        const val FMT_RGBA_8888 = 1
        const val FMT_RGB_888 = 2
        const val FMT_GRAY_8 = 3
        const val FMT_JPEG = 4
        const val FMT_LZ4_RGB888 = 5

        const val FLAG_KEY = 0x01
        const val FLAG_SECURE_BLACK = 0x02
        const val FLAG_DROPPED_PREV = 0x04

        private val MAGIC = byteArrayOf('R'.code.toByte(), 'F'.code.toByte(), 'R'.code.toByte(), '1'.code.toByte())
        private val FrameJson = Json { ignoreUnknownKeys = true }

        /** Encodes a 28-byte big-endian RFR1 header. */
        fun encodeHeader(
            pixelFormat: Int,
            width: Int,
            height: Int,
            rotation: Int,
            flags: Int,
            seq: Long,
            captureUptimeUs: Long,
            payloadLen: Int,
        ): ByteArray {
            val h = ByteArray(HEADER_BYTES)
            h[0] = MAGIC[0]
            h[1] = MAGIC[1]
            h[2] = MAGIC[2]
            h[3] = MAGIC[3]
            h[4] = VERSION.toByte()
            h[5] = (pixelFormat and 0xFF).toByte()
            h[6] = ((width ushr 8) and 0xFF).toByte()
            h[7] = (width and 0xFF).toByte()
            h[8] = ((height ushr 8) and 0xFF).toByte()
            h[9] = (height and 0xFF).toByte()
            h[10] = (rotation and 0xFF).toByte()
            h[11] = (flags and 0xFF).toByte()
            h[12] = ((seq ushr 24) and 0xFFL).toByte()
            h[13] = ((seq ushr 16) and 0xFFL).toByte()
            h[14] = ((seq ushr 8) and 0xFFL).toByte()
            h[15] = (seq and 0xFFL).toByte()
            for (i in 0 until 8) {
                h[16 + i] = ((captureUptimeUs ushr (56 - 8 * i)) and 0xFFL).toByte()
            }
            h[24] = ((payloadLen ushr 24) and 0xFF).toByte()
            h[25] = ((payloadLen ushr 16) and 0xFF).toByte()
            h[26] = ((payloadLen ushr 8) and 0xFF).toByte()
            h[27] = (payloadLen and 0xFF).toByte()
            return h
        }

        /** Decodes and validates a 28-byte big-endian RFR1 header. */
        fun decodeHeader(bytes: ByteArray, offset: Int = 0): Rfr1Header {
            if (offset < 0 || offset + HEADER_BYTES > bytes.size) {
                throw T2RawFrameException("T2_BAD_FRAME", "RFR1 header requires $HEADER_BYTES bytes")
            }
            if (bytes[offset] != MAGIC[0] || bytes[offset + 1] != MAGIC[1] ||
                bytes[offset + 2] != MAGIC[2] || bytes[offset + 3] != MAGIC[3]
            ) {
                throw T2RawFrameException("T2_BAD_FRAME", "Invalid RFR1 magic header")
            }
            val version = bytes[offset + 4].toInt() and 0xFF
            if (version != VERSION) {
                throw T2RawFrameException("T2_BAD_FRAME", "Unsupported RFR1 version $version")
            }
            val pixelFormat = bytes[offset + 5].toInt() and 0xFF
            val width = u16(bytes, offset + 6)
            val height = u16(bytes, offset + 8)
            val rotation = bytes[offset + 10].toInt() and 0xFF
            val flags = bytes[offset + 11].toInt() and 0xFF
            val seq = u32Long(bytes, offset + 12)
            val captureUptimeUs = u64(bytes, offset + 16)
            val payloadLenLong = u32Long(bytes, offset + 24)
            if (payloadLenLong > MAX_PAYLOAD_BYTES) {
                throw T2RawFrameException(
                    "T2_BAD_FRAME",
                    "RFR1 payload length $payloadLenLong exceeds $MAX_PAYLOAD_BYTES",
                )
            }
            return Rfr1Header(
                version = version,
                pixelFormat = pixelFormat,
                width = width,
                height = height,
                rotation = rotation,
                flags = flags,
                seq = seq,
                captureUptimeUs = captureUptimeUs,
                payloadLen = payloadLenLong.toInt(),
            )
        }

        /**
         * Connects to the daemon's `rawframe` lane and completes the JSON handshake.
         *
         * When [requireLandscape] is `true`, retries until the daemon reports
         * `displayWidth > displayHeight` or [landscapeTimeoutMs] elapses.
         */
        suspend fun connect(
            port: Int,
            token: String,
            target: String = "main",
            width: Int = 480,
            height: Int = 270,
            fps: Int = 30,
            format: String = "rgb24",
            quality: Int = 75,
            connectTimeoutMs: Int = 5_000,
            handshakeTimeoutMs: Int = 10_000,
            requireLandscape: Boolean = false,
            landscapeTimeoutMs: Long = 5_000L,
            landscapeRetryIntervalMs: Long = 200L,
            readTimeoutMs: Int = 0,
        ): T2RawFrameClient {
            if (!requireLandscape) {
                return connectOnce(
                    port, token, target, width, height, fps, format, quality,
                    connectTimeoutMs, handshakeTimeoutMs, readTimeoutMs,
                )
            }
            val deadlineNs = System.nanoTime() + landscapeTimeoutMs.coerceAtLeast(0L) * 1_000_000L
            var attempts = 0
            while (true) {
                val client = connectOnce(
                    port, token, target, width, height, fps, format, quality,
                    connectTimeoutMs, handshakeTimeoutMs, readTimeoutMs,
                )
                attempts++
                if (client.meta.isLandscape) return client
                val portraitDims = "${client.meta.displayWidth}x${client.meta.displayHeight}"
                client.close()
                val remMs = (deadlineNs - System.nanoTime()) / 1_000_000L
                if (remMs <= 0L) {
                    throw T2RawFrameException(
                        "LANDSCAPE_TIMEOUT",
                        "rawframe display stayed portrait ($portraitDims) after ${landscapeTimeoutMs}ms ($attempts attempts)",
                    )
                }
                delay(minOf(landscapeRetryIntervalMs.coerceAtLeast(10L), remMs))
            }
        }

        /**
         * Landscape handshake gate: polls the daemon's control `ping` op for [target] until the
         * display reports landscape geometry (`displayWidth > displayHeight`), without interrupting
         * any active `rawframe` or `media` stream.
         */
        suspend fun waitForLandscape(
            port: Int,
            token: String,
            target: String = "main",
            timeoutMs: Long = 8_000L,
            retryIntervalMs: Long = 200L,
            connectTimeoutMs: Int = 5_000,
        ): LandscapeGeometry = withContext(Dispatchers.IO) {
            val deadlineNs = System.nanoTime() + timeoutMs.coerceAtLeast(0L) * 1_000_000L
            val socket = Socket()
            try {
                socket.tcpNoDelay = true
                socket.connect(InetSocketAddress("127.0.0.1", port), connectTimeoutMs)
                socket.soTimeout = connectTimeoutMs
                val buffered = BufferedInputStream(socket.getInputStream())
                val output = BufferedOutputStream(socket.getOutputStream())

                writeJsonLine(output, buildJsonObject {
                    put("id", 1)
                    put("op", "auth")
                    put("token", token)
                })
                val authObj = parseHandshakeObject(readLine(buffered), "auth")
                if ((authObj["ok"] as? JsonPrimitive)?.booleanOrNull != true) {
                    val code = (authObj["code"] as? JsonPrimitive)?.contentOrNull ?: "UNAUTHORIZED"
                    val msg = (authObj["message"] as? JsonPrimitive)?.contentOrNull ?: "Daemon rejected auth"
                    throw T2RawFrameException(code, msg)
                }

                var reqId = 2
                var lastDims = "0x0"
                while (true) {
                    writeJsonLine(output, buildJsonObject {
                        put("id", reqId++)
                        put("op", "ping")
                        put("target", target)
                    })
                    val pingObj = parseHandshakeObject(readLine(buffered), "ping")
                    if ((pingObj["ok"] as? JsonPrimitive)?.booleanOrNull != true) {
                        val code = (pingObj["code"] as? JsonPrimitive)?.contentOrNull ?: "T2_PING_FAILED"
                        val msg = (pingObj["message"] as? JsonPrimitive)?.contentOrNull ?: "Daemon rejected ping"
                        throw T2RawFrameException(code, msg)
                    }
                    val dw = (pingObj["displayWidth"] as? JsonPrimitive)?.intOrNull
                        ?: (pingObj["width"] as? JsonPrimitive)?.intOrNull ?: 0
                    val dh = (pingObj["displayHeight"] as? JsonPrimitive)?.intOrNull
                        ?: (pingObj["height"] as? JsonPrimitive)?.intOrNull ?: 0
                    val rot = (pingObj["rotation"] as? JsonPrimitive)?.intOrNull ?: 0
                    val displayId = if (target == "main") 0
                        else (pingObj["displayId"] as? JsonPrimitive)?.intOrNull ?: 0
                    if (dw > 0 && dh > 0 && dw > dh) {
                        return@withContext LandscapeGeometry(displayId, dw, dh, rot)
                    }
                    lastDims = "${dw}x${dh}"
                    val remMs = (deadlineNs - System.nanoTime()) / 1_000_000L
                    if (remMs <= 0L) {
                        throw T2RawFrameException(
                            "LANDSCAPE_TIMEOUT",
                            "Display stayed portrait ($lastDims) after ${timeoutMs}ms",
                        )
                    }
                    delay(minOf(retryIntervalMs.coerceAtLeast(10L), remMs))
                }
                @Suppress("UNREACHABLE_CODE")
                throw T2RawFrameException("LANDSCAPE_TIMEOUT", "Display stayed portrait ($lastDims)")
            } finally {
                runCatching { socket.close() }
            }
        }

        private suspend fun connectOnce(
            port: Int,
            token: String,
            target: String,
            width: Int,
            height: Int,
            fps: Int,
            format: String,
            quality: Int,
            connectTimeoutMs: Int,
            handshakeTimeoutMs: Int,
            readTimeoutMs: Int,
        ): T2RawFrameClient = withContext(Dispatchers.IO) {
            val socket = Socket()
            try {
                socket.tcpNoDelay = true
                runCatching { socket.receiveBufferSize = 1024 * 1024 }
                socket.connect(InetSocketAddress("127.0.0.1", port), connectTimeoutMs)
                socket.soTimeout = handshakeTimeoutMs
                val buffered = BufferedInputStream(socket.getInputStream(), 128 * 1024)
                val input = DataInputStream(buffered)
                val output = BufferedOutputStream(socket.getOutputStream())

                writeJsonLine(output, buildJsonObject {
                    put("op", "rawframe")
                    put("token", token)
                    put("target", target)
                    put("width", width)
                    put("height", height)
                    put("fps", fps)
                    put("fmt", format)
                    put("quality", quality)
                })

                val obj = parseHandshakeObject(readLine(buffered), "rawframe")
                if ((obj["ok"] as? JsonPrimitive)?.booleanOrNull != true) {
                    val code = (obj["code"] as? JsonPrimitive)?.contentOrNull ?: "RAWFRAME_FAILED"
                    val msg = (obj["message"] as? JsonPrimitive)?.contentOrNull
                        ?: "Daemon rejected rawframe handshake"
                    throw T2RawFrameException(code, msg)
                }
                val meta = RawFrameStreamMeta(
                    target = (obj["target"] as? JsonPrimitive)?.contentOrNull ?: target,
                    width = (obj["width"] as? JsonPrimitive)?.intOrNull ?: width,
                    height = (obj["height"] as? JsonPrimitive)?.intOrNull ?: height,
                    fps = (obj["fps"] as? JsonPrimitive)?.intOrNull ?: fps,
                    pixelFormat = (obj["pixelFormat"] as? JsonPrimitive)?.intOrNull ?: FMT_RGB_888,
                    format = (obj["format"] as? JsonPrimitive)?.contentOrNull ?: format,
                    mirrorTier = (obj["mirrorTier"] as? JsonPrimitive)?.contentOrNull ?: "unknown",
                    displayId = (obj["displayId"] as? JsonPrimitive)?.intOrNull ?: 0,
                    displayWidth = (obj["displayWidth"] as? JsonPrimitive)?.intOrNull ?: 0,
                    displayHeight = (obj["displayHeight"] as? JsonPrimitive)?.intOrNull ?: 0,
                    rotation = (obj["rotation"] as? JsonPrimitive)?.intOrNull ?: 0,
                )
                socket.soTimeout = readTimeoutMs
                T2RawFrameClient(socket, input, meta)
            } catch (e: Throwable) {
                runCatching { socket.close() }
                throw e
            }
        }

        private fun writeJsonLine(output: BufferedOutputStream, obj: JsonObject) {
            output.write(obj.toString().toByteArray(Charsets.UTF_8))
            output.write('\n'.code)
            output.flush()
        }

        private fun parseHandshakeObject(line: String, op: String): JsonObject =
            FrameJson.parseToJsonElement(line) as? JsonObject
                ?: throw T2RawFrameException("T2_RAWFRAME_FAILED", "Daemon returned non-object $op response")

        private fun readLine(input: BufferedInputStream): String {
            val bytes = ByteArrayOutputStream()
            while (true) {
                val b = input.read()
                if (b == -1) throw EOFException("T2 rawframe socket closed before handshake")
                if (b == '\n'.code) break
                if (b != '\r'.code) bytes.write(b)
            }
            return bytes.toString(Charsets.UTF_8)
        }

        private fun u16(b: ByteArray, off: Int): Int =
            ((b[off].toInt() and 0xFF) shl 8) or (b[off + 1].toInt() and 0xFF)

        private fun u32Long(b: ByteArray, off: Int): Long =
            ((b[off].toLong() and 0xFFL) shl 24) or
                ((b[off + 1].toLong() and 0xFFL) shl 16) or
                ((b[off + 2].toLong() and 0xFFL) shl 8) or
                (b[off + 3].toLong() and 0xFFL)

        private fun u64(b: ByteArray, off: Int): Long {
            var v = 0L
            for (i in 0 until 8) {
                v = (v shl 8) or (b[off + i].toLong() and 0xFFL)
            }
            return v
        }
    }
}
