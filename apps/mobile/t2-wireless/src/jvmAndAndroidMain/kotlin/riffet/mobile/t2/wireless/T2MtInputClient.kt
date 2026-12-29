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
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.net.InetSocketAddress
import java.net.Socket
import java.util.Locale
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/** Handshake metadata returned by the daemon's loopback `mt_input` socket. */
data class MtInputMeta(
    val target: String,
    val displayId: Int,
    val displayWidth: Int,
    val displayHeight: Int,
    val rotation: Int,
    val leaseMs: Long,
    val maxSlots: Int,
    val coordScale: Int,
    val finishAckV1: Boolean = false,
) {
    val isLandscape: Boolean
        get() = displayWidth > 0 && displayHeight > 0 && displayWidth > displayHeight
}

/** One atomic sub-operation inside a `BATCH` multi-touch command. */
data class MtBatchOp(
    val kind: Kind,
    val slot: Int,
    val x: Float = 0f,
    val y: Float = 0f,
) {
    enum class Kind(val wireCode: String) {
        DOWN("D"),
        MOVE("M"),
        UP("U"),
    }

    companion object {
        fun down(slot: Int, x: Float, y: Float) = MtBatchOp(Kind.DOWN, slot, x, y)
        fun move(slot: Int, x: Float, y: Float) = MtBatchOp(Kind.MOVE, slot, x, y)
        fun up(slot: Int) = MtBatchOp(Kind.UP, slot)
    }
}

/** Reply from `PING <seq>` on the `mt_input` lane. */
data class MtPong(val seq: Long, val uptimeMs: Long)

/** Snapshot returned by `STATS` on the `mt_input` lane. */
data class MtStats(
    val displayId: Int,
    val activeSlots: Int,
    val injectedEvents: Long,
    val ignoredMoves: Long,
    val watchdogReleases: Long,
    val invalidOps: Long,
    val leaseMs: Long,
    val uptimeMs: Long,
)

/**
 * 10-slot concurrent multi-touch client over the daemon's loopback `mt_input` socket
 * (`127.0.0.1:<port>`, op `mt_input`).
 *
 * Uses the daemon's compact single-line text protocol (`DOWN`/`MOVE`/`UP`/`BATCH`/`RELEASE_ALL`/
 * `HB`/`PING`/`STATS`/`QUIT`) for minimal serialization latency, with optional automatic keepalive
 * heartbeats at `leaseMs * 0.4` so held fingers never trip the 500 ms lease watchdog during idle
 * holds. [finish] waits for a release acknowledgement. [close] only closes the transport.
 */
class T2MtInputClient internal constructor(
    private val socket: Socket,
    private val input: BufferedInputStream,
    private val output: BufferedOutputStream,
    val meta: MtInputMeta,
) : AutoCloseable {
    private val ioLock = Any()
    private val pingSeq = AtomicLong(0L)
    private val closed = AtomicBoolean(false)
    @Volatile private var heartbeatRunning = false
    @Volatile private var heartbeatThread: Thread? = null

    val isOpen: Boolean get() = !closed.get() && !socket.isClosed && socket.isConnected

    /** Starts a daemon keepalive thread sending `HB` every `max(40, leaseMs * 0.4)` ms. */
    fun startHeartbeat(intervalMs: Long = (meta.leaseMs * 4L / 10L).coerceAtLeast(40L)) {
        synchronized(this) {
            if (heartbeatRunning || !isOpen) return
            val period = intervalMs.coerceAtLeast(25L)
            heartbeatRunning = true
            val t = Thread({
                while (heartbeatRunning && isOpen) {
                    try {
                        Thread.sleep(period)
                    } catch (_: InterruptedException) {
                        break
                    }
                    if (!heartbeatRunning || !isOpen) break
                    runCatching { hb() }.onFailure { break }
                }
            }, "riffet-t2-mt-hb")
            t.isDaemon = true
            heartbeatThread = t
            t.start()
        }
    }

    /** Stops the automatic keepalive thread if running. */
    fun stopHeartbeat() {
        val t: Thread?
        synchronized(this) {
            heartbeatRunning = false
            t = heartbeatThread
            heartbeatThread = null
        }
        t?.interrupt()
    }

    fun down(slot: Int, x: Float, y: Float) {
        requireSlot(slot)
        sendLine("DOWN $slot ${fmt(x)} ${fmt(y)}")
    }

    fun move(slot: Int, x: Float, y: Float) {
        requireSlot(slot)
        sendLine("MOVE $slot ${fmt(x)} ${fmt(y)}")
    }

    fun up(slot: Int) {
        requireSlot(slot)
        sendLine("UP $slot")
    }

    fun up(slot: Int, x: Float, y: Float) {
        requireSlot(slot)
        sendLine("UP $slot ${fmt(x)} ${fmt(y)}")
    }

    fun batch(ops: List<MtBatchOp>) {
        if (ops.isEmpty()) return
        require(ops.size <= 64) { "BATCH supports at most 64 ops, got ${ops.size}" }
        val sb = StringBuilder(ops.size * 18 + 12)
        sb.append("BATCH ").append(ops.size)
        for (op in ops) {
            requireSlot(op.slot)
            sb.append(' ').append(op.kind.wireCode).append(' ').append(op.slot)
            if (op.kind != MtBatchOp.Kind.UP) {
                sb.append(' ').append(fmt(op.x)).append(' ').append(fmt(op.y))
            }
        }
        sendLine(sb.toString())
    }

    fun releaseAll(cancel: Boolean = false) {
        sendLine(if (cancel) "RELEASE_ALL CANCEL" else "RELEASE_ALL")
    }

    fun hb() {
        sendLine("HB")
    }

    fun ping(seq: Long = pingSeq.incrementAndGet()): MtPong {
        val reply = sendAndReadLine("PING $seq")
        val parts = reply.trim().split(Regex("\\s+"))
        if (parts.size < 3 || parts[0] != "PONG") {
            throw T2MtInputException("T2_MT_PROTOCOL", "Unexpected PING reply: $reply")
        }
        return MtPong(
            seq = parts[1].toLongOrNull() ?: seq,
            uptimeMs = parts[2].toLongOrNull() ?: 0L,
        )
    }

    fun stats(): MtStats {
        val reply = sendAndReadLine("STATS")
        val obj = MtJson.parseToJsonElement(reply) as? JsonObject
            ?: throw T2MtInputException("T2_MT_PROTOCOL", "Non-object STATS reply: $reply")
        return MtStats(
            displayId = (obj["displayId"] as? JsonPrimitive)?.intOrNull ?: meta.displayId,
            activeSlots = (obj["activeSlots"] as? JsonPrimitive)?.intOrNull ?: 0,
            injectedEvents = (obj["injectedEvents"] as? JsonPrimitive)?.longOrNull ?: 0L,
            ignoredMoves = (obj["ignoredMoves"] as? JsonPrimitive)?.longOrNull ?: 0L,
            watchdogReleases = (obj["watchdogReleases"] as? JsonPrimitive)?.longOrNull ?: 0L,
            invalidOps = (obj["invalidOps"] as? JsonPrimitive)?.longOrNull ?: 0L,
            leaseMs = (obj["leaseMs"] as? JsonPrimitive)?.longOrNull ?: meta.leaseMs,
            uptimeMs = (obj["uptimeMs"] as? JsonPrimitive)?.longOrNull ?: 0L,
        )
    }

    /** End this connection's gesture and return the daemon-confirmed number of released slots. */
    fun finish(cancel: Boolean = true): Int {
        if (!meta.finishAckV1) {
            close()
            throw T2MtInputException("T2_MT_UNSUPPORTED", "Missing FINISH acknowledgement support")
        }
        val reply = endSession(if (cancel) "FINISH CANCEL" else "FINISH UP")
        val count = reply.substringAfter("RELEASED ", "").toIntOrNull()
        if (count == null || count !in 0..meta.maxSlots || reply != "RELEASED $count") {
            throw T2MtInputException("T2_MT_RELEASE_FAILED", "Release was not confirmed")
        }
        return count
    }

    fun quit() {
        if (endSession("QUIT") != "BYE") {
            throw T2MtInputException("T2_MT_RELEASE_FAILED", "QUIT was not confirmed")
        }
    }

    private fun endSession(command: String): String {
        stopHeartbeat()
        check(closed.compareAndSet(false, true)) { "T2 mt_input socket is closed" }
        try {
            return synchronized(ioLock) {
                if (socket.soTimeout == 0) socket.soTimeout = meta.leaseMs.coerceIn(1L, Int.MAX_VALUE.toLong()).toInt()
                writeRawLine(command)
                readLine(input)
            }
        } finally {
            runCatching { socket.close() }
        }
    }

    override fun close() {
        stopHeartbeat()
        if (!closed.compareAndSet(false, true)) return
        runCatching { socket.close() }
    }

    private fun sendLine(line: String) {
        synchronized(ioLock) {
            check(isOpen) { "T2 mt_input socket is closed" }
            writeRawLine(line)
        }
    }

    private fun sendAndReadLine(line: String): String = synchronized(ioLock) {
        check(isOpen) { "T2 mt_input socket is closed" }
        writeRawLine(line)
        readLine(input)
    }

    private fun writeRawLine(line: String) {
        output.write(line.toByteArray(Charsets.UTF_8))
        output.write('\n'.code)
        output.flush()
    }

    private fun requireSlot(slot: Int) {
        require(slot in 0 until meta.maxSlots) {
            "Multi-touch slot $slot out of range 0..${meta.maxSlots - 1}"
        }
    }

    class T2MtInputException(val code: String, override val message: String) : RuntimeException(message)

    companion object {
        const val DEFAULT_LEASE_MS = 500L
        const val MAX_SLOTS = 10

        private val MtJson = Json { ignoreUnknownKeys = true }

        /**
         * Connects to the daemon's `mt_input` lane and completes the JSON handshake.
         *
         * When [requireLandscape] is `true`, retries until `displayWidth > displayHeight` or
         * [landscapeTimeoutMs] elapses. When [autoHeartbeat] is `true`, starts the `leaseMs * 0.4`
         * keepalive thread immediately after connecting.
         */
        suspend fun connect(
            port: Int,
            token: String,
            target: String = "main",
            leaseMs: Long = DEFAULT_LEASE_MS,
            coordScale: Int = 0,
            autoHeartbeat: Boolean = false,
            requireLandscape: Boolean = false,
            landscapeTimeoutMs: Long = 5_000L,
            landscapeRetryIntervalMs: Long = 200L,
            connectTimeoutMs: Int = 5_000,
            handshakeTimeoutMs: Int = 10_000,
            readTimeoutMs: Int = 0,
        ): T2MtInputClient {
            val client = if (!requireLandscape) {
                connectOnce(port, token, target, leaseMs, coordScale, connectTimeoutMs, handshakeTimeoutMs, readTimeoutMs)
            } else {
                connectLandscape(
                    port, token, target, leaseMs, coordScale,
                    landscapeTimeoutMs, landscapeRetryIntervalMs, connectTimeoutMs, handshakeTimeoutMs, readTimeoutMs,
                )
            }
            if (autoHeartbeat) client.startHeartbeat()
            return client
        }

        private suspend fun connectLandscape(
            port: Int,
            token: String,
            target: String,
            leaseMs: Long,
            coordScale: Int,
            landscapeTimeoutMs: Long,
            landscapeRetryIntervalMs: Long,
            connectTimeoutMs: Int,
            handshakeTimeoutMs: Int,
            readTimeoutMs: Int,
        ): T2MtInputClient {
            val deadlineNs = System.nanoTime() + landscapeTimeoutMs.coerceAtLeast(0L) * 1_000_000L
            var attempts = 0
            while (true) {
                val client = connectOnce(
                    port, token, target, leaseMs, coordScale, connectTimeoutMs, handshakeTimeoutMs, readTimeoutMs,
                )
                attempts++
                if (client.meta.isLandscape) return client
                val portraitDims = "${client.meta.displayWidth}x${client.meta.displayHeight}"
                client.close()
                val remMs = (deadlineNs - System.nanoTime()) / 1_000_000L
                if (remMs <= 0L) {
                    throw T2MtInputException(
                        "LANDSCAPE_TIMEOUT",
                        "mt_input display stayed portrait ($portraitDims) after ${landscapeTimeoutMs}ms ($attempts attempts)",
                    )
                }
                delay(minOf(landscapeRetryIntervalMs.coerceAtLeast(10L), remMs))
            }
        }

        private suspend fun connectOnce(
            port: Int,
            token: String,
            target: String,
            leaseMs: Long,
            coordScale: Int,
            connectTimeoutMs: Int,
            handshakeTimeoutMs: Int,
            readTimeoutMs: Int,
        ): T2MtInputClient = withContext(Dispatchers.IO) {
            val socket = Socket()
            try {
                socket.tcpNoDelay = true
                socket.connect(InetSocketAddress("127.0.0.1", port), connectTimeoutMs)
                socket.soTimeout = handshakeTimeoutMs
                val buffered = BufferedInputStream(socket.getInputStream())
                val output = BufferedOutputStream(socket.getOutputStream())

                val req = buildJsonObject {
                    put("op", "mt_input")
                    put("token", token)
                    put("target", target)
                    put("leaseMs", leaseMs)
                    put("coordScale", coordScale)
                }
                output.write(req.toString().toByteArray(Charsets.UTF_8))
                output.write('\n'.code)
                output.flush()

                val line = readLine(buffered)
                val obj = MtJson.parseToJsonElement(line) as? JsonObject
                    ?: throw T2MtInputException("T2_MT_FAILED", "Daemon returned non-object mt_input handshake")
                if ((obj["ok"] as? JsonPrimitive)?.booleanOrNull != true) {
                    val code = (obj["code"] as? JsonPrimitive)?.contentOrNull ?: "T2_MT_FAILED"
                    val msg = (obj["message"] as? JsonPrimitive)?.contentOrNull
                        ?: "Daemon rejected mt_input handshake"
                    throw T2MtInputException(code, msg)
                }
                val dw = (obj["displayWidth"] as? JsonPrimitive)?.intOrNull
                    ?: (obj["width"] as? JsonPrimitive)?.intOrNull ?: 0
                val dh = (obj["displayHeight"] as? JsonPrimitive)?.intOrNull
                    ?: (obj["height"] as? JsonPrimitive)?.intOrNull ?: 0
                val meta = MtInputMeta(
                    target = (obj["target"] as? JsonPrimitive)?.contentOrNull ?: target,
                    displayId = (obj["displayId"] as? JsonPrimitive)?.intOrNull ?: 0,
                    displayWidth = dw,
                    displayHeight = dh,
                    rotation = (obj["rotation"] as? JsonPrimitive)?.intOrNull ?: 0,
                    leaseMs = (obj["leaseMs"] as? JsonPrimitive)?.longOrNull ?: leaseMs,
                    maxSlots = (obj["maxSlots"] as? JsonPrimitive)?.intOrNull ?: MAX_SLOTS,
                    coordScale = (obj["coordScale"] as? JsonPrimitive)?.intOrNull ?: coordScale,
                    finishAckV1 = (obj["finishAckV1"] as? JsonPrimitive)?.booleanOrNull == true,
                )
                socket.soTimeout = readTimeoutMs
                T2MtInputClient(socket, buffered, output, meta)
            } catch (e: Throwable) {
                runCatching { socket.close() }
                throw e
            }
        }

        private fun fmt(v: Float): String {
            val rounded = kotlin.math.round(v)
            return if (kotlin.math.abs(v - rounded) < 1e-4f) {
                rounded.toInt().toString()
            } else {
                String.format(Locale.US, "%.2f", v)
            }
        }

        private fun readLine(input: BufferedInputStream): String {
            val bytes = ByteArrayOutputStream()
            while (true) {
                val b = input.read()
                if (b == -1) throw EOFException("T2 mt_input socket closed before reply")
                if (b == '\n'.code) break
                if (b != '\r'.code) bytes.write(b)
            }
            return bytes.toString(Charsets.UTF_8)
        }
    }
}
