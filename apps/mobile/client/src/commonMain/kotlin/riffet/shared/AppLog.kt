package riffet.shared

import kotlin.concurrent.Volatile
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.IO
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.getAndUpdate
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import riffet.cache.LocalFiles
import riffet.cache.createLogFiles
import riffet.contracts.CLIENT_WORK_BUDGET_LOG_LINE_BYTES
import riffet.contracts.CLIENT_WORK_BUDGET_LOG_QUEUE_BYTES
import riffet.ui.timeline.formatDateTime
import riffet.ui.timeline.platformNowMillis
import riffet.ui.timeline.platformUtcOffsetMillis

/**
 * The app's own log: what the stream, the store and the screen did, with millisecond times, kept
 * on the device so it can be exported from 设置 and read off the phone.
 *
 * [log] only queues the line, from any thread; a writer coroutine appends batches to
 * `logs/current.log` under the app's private directory and rolls it over to `logs/previous.log`
 * past [ROLL_BYTES], so two files bound the space it takes.
 */
object AppLog {
    private val queue = LogQueue()

    /**
     * "Lines are waiting". The writer never takes a line out of [queue] before it holds [fileLock],
     * so an export or a clear always sees every line logged before it.
     */
    private val pending = Channel<Unit>(Channel.CONFLATED)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val fileLock = Mutex()
    private val files: LocalFiles by lazy { createLogFiles() }
    private val writer by lazy { scope.launch { drain() } }

    /**
     * Whether per-frame lines (each stream frame received and handled) are written. Off by default:
     * a streaming turn delivers many frames a second, and two lines per frame cost more than the
     * frame itself. Ordinary events have priority over frame detail at capacity.
     */
    var frameLogging: Boolean = false

    /** A per-frame line, built only when [frameLogging] is on. */
    inline fun detail(tag: String, message: () -> String) {
        if (frameLogging) record(tag, message(), detail = true)
    }

    fun log(tag: String, message: String) = record(tag, message, detail = false)

    /**
     * Told every line that is logged, as it is logged, in addition to the file. Per-frame detail
     * is not passed on: there are many lines of it and it says nothing about the connection.
     *
     * The app's log file stays on the device where few can read it. An in-app network channel
     * keeps a record of its own that can be read back, and it passes a listener here so that the
     * two accounts are read together.
     */
    @Volatile
    private var lineListener: ((String) -> Unit)? = null

    fun onLine(listener: (String) -> Unit) {
        lineListener = listener
    }

    /** Offers one line to the listener, if a channel set one. Never fails the caller. */
    private fun offer(line: String) {
        lineListener?.let { runCatching { it(line) } }
    }

    @PublishedApi
    internal fun record(tag: String, message: String, detail: Boolean) {
        val limit = CLIENT_WORK_BUDGET_LOG_LINE_BYTES.toInt()
        val line = "${timestamp(platformNowMillis())} [${tag.take(limit)}] ${message.take(limit)}\n"
        if (!detail) offer(line)
        queue.add(line, detail)
        pending.trySend(Unit)
        writer
    }

    /** Drain pending records without reading the log history into memory. */
    suspend fun flush(): Boolean = withContext(Dispatchers.IO) {
        fileLock.withLock { flushQueued() }
    }

    /** Both files, oldest line first, with everything queued so far written out. */
    suspend fun export(): String = withContext(Dispatchers.IO) {
        fileLock.withLock {
            flushQueued()
            (files.read(PREVIOUS).orEmpty() + files.read(CURRENT).orEmpty())
        }
    }

    suspend fun clear() = withContext(Dispatchers.IO) {
        fileLock.withLock {
            queue.clear()
            files.delete(PREVIOUS)
            files.delete(CURRENT)
        }
    }

    private suspend fun drain() {
        while (true) {
            pending.receive()
            // A burst of frames becomes one append rather than one file write per line.
            delay(BATCH_MILLIS)
            fileLock.withLock { flushQueued() }
        }
    }

    private fun flushQueued(): Boolean {
        val batch = queue.drain()
        if (batch.isEmpty()) return true
        return runCatching {
            files.append(CURRENT, batch)
            if (files.size(CURRENT) > ROLL_BYTES) {
                files.write(PREVIOUS, files.read(CURRENT).orEmpty())
                files.delete(CURRENT)
            }
        }.isSuccess
    }

    /** A file name for an export made now, e.g. `riffet-log-10-6_1612-05.txt`. */
    fun exportName(): String {
        val now = platformNowMillis()
        val day = formatDateTime(now, platformUtcOffsetMillis(now)).replace('/', '-').replace(' ', '_').replace(":", "")
        return "riffet-log-$day-${timestamp(now).substring(6, 8)}.txt"
    }

    private fun timestamp(epochMillis: Long): String {
        val local = epochMillis + platformUtcOffsetMillis(epochMillis)
        val withinDay = ((local % DAY_MILLIS) + DAY_MILLIS) % DAY_MILLIS
        fun two(value: Long) = value.toString().padStart(2, '0')
        return "${two(withinDay / 3_600_000)}:${two(withinDay / 60_000 % 60)}:${two(withinDay / 1_000 % 60)}." +
            (withinDay % 1_000).toString().padStart(3, '0')
    }

    private const val CURRENT = "logs/current.log"
    private const val PREVIOUS = "logs/previous.log"
    private const val ROLL_BYTES = 2L * 1024 * 1024
    private const val BATCH_MILLIS = 300L
    private const val DAY_MILLIS = 86_400_000L
}

/**
 * Producers push to immutable stacks in O(1). A single swap cuts off the batch even under a flood.
 * Keep detail separate so that regular records can reclaim its space without scanning the queue.
 */
internal class LogQueue {
    private class Line(val text: String, val order: Long, val previous: Line?) {
        val count: Int = 1 + (previous?.count ?: 0)
    }

    private class Batch(
        val records: Line? = null,
        val details: Line? = null,
        val bytes: Long = 0,
        val detailBytes: Long = 0,
        val dropped: Long = 0,
    )

    private val pending = MutableStateFlow(Batch())

    fun add(text: String, detail: Boolean) {
        val limit = CLIENT_WORK_BUDGET_LOG_LINE_BYTES.toInt()
        val encoded = text.take(limit + 1).encodeToByteArray()
        // Leave room for the marker and for a replacement character at a split UTF-8 boundary.
        val truncated = encoded.size > limit
        val line = if (truncated) encoded.decodeToString(endIndex = limit - 7) + "...\n" else text
        val weight = if (truncated) limit else encoded.size
        if (weight == 0) return
        pending.update { old ->
            val full = old.bytes + weight > CLIENT_WORK_BUDGET_LOG_QUEUE_BYTES
            val records = old.records
            val details = if (full && !detail) null else old.details
            val detailBytes = if (details == null) 0L else old.detailBytes
            val bytes = old.bytes - old.detailBytes + detailBytes
            val dropped = old.dropped + if (full && !detail) old.details?.count ?: 0 else 0
            val order = maxOf(records?.order ?: 0L, details?.order ?: 0L) + 1
            when {
                bytes + weight > CLIENT_WORK_BUDGET_LOG_QUEUE_BYTES -> Batch(records, details, bytes, detailBytes, dropped + 1)
                detail -> Batch(records, Line(line, order, details), bytes + weight, detailBytes + weight, dropped)
                else -> Batch(Line(line, order, records), details, bytes + weight, detailBytes, dropped)
            }
        }
    }

    fun clear() { pending.value = Batch() }

    fun drain(): String {
        val batch = pending.getAndUpdate { Batch() }
        val lines = ArrayDeque<String>()
        var records = batch.records
        var details = batch.details
        while (records != null || details != null) {
            if (details != null && (records == null || details.order > records.order)) {
                lines.addFirst(details.text)
                details = details.previous
            } else {
                val line = checkNotNull(records)
                lines.addFirst(line.text)
                records = line.previous
            }
        }
        return buildString {
            lines.forEach { append(it) }
            if (batch.dropped > 0) append("[log] dropped=${batch.dropped}\n")
        }
    }
}
