package riffet.ui.state

import kotlin.io.encoding.Base64
import kotlin.time.TimeSource
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import riffet.contracts.SPEECH_OUTPUT_BUDGET_BATCH_SEGMENT_CHARS
import riffet.contracts.SPEECH_OUTPUT_BUDGET_FIRST_SEGMENT_CHARS
import riffet.contracts.SPEECH_OUTPUT_BUDGET_MAX_CHUNK_BYTES
import riffet.contracts.SPEECH_OUTPUT_BUDGET_MAX_REPLY_CHARS
import riffet.contracts.SPEECH_OUTPUT_BUDGET_MAX_SEGMENT_CHARS
import riffet.contracts.SPEECH_OUTPUT_BUDGET_MAX_SEGMENT_SECONDS
import riffet.contracts.SPEECH_OUTPUT_BUDGET_PLAYBACK_BUFFER_MS
import riffet.contracts.SPEECH_OUTPUT_BUDGET_PLAYBACK_LEAD_MS
import riffet.contracts.SPEECH_OUTPUT_BUDGET_READ_TIMEOUT_MS
import riffet.contracts.SPEECH_OUTPUT_BUDGET_SAMPLE_RATE
import riffet.contracts.SPEECH_OUTPUT_BUDGET_WORKER_TIMEOUT_MS

/** Only time spent waiting for synthesis and transport counts, never waiting on the output device. */
private class Pacing(opened: JsonObject) {
    private val capabilities = opened["capabilities"] as? JsonObject
    private val history = opened["stats"] as? JsonObject
    private val streaming = capabilities?.get("output")?.jsonPrimitive?.content == "stream"
    val max = (capabilities?.get("maxSegmentChars")?.jsonPrimitive?.intOrNull
        ?: SPEECH_OUTPUT_BUDGET_BATCH_SEGMENT_CHARS).coerceAtMost(SPEECH_OUTPUT_BUDGET_MAX_SEGMENT_CHARS)
    private val short = minOf(max, SPEECH_OUTPUT_BUDGET_FIRST_SEGMENT_CHARS)
    private var firstMs = history?.get("firstAudioMs")?.jsonPrimitive?.doubleOrNull ?: 0.0
    private var rtf = history?.get("rtf")?.jsonPrimitive?.doubleOrNull ?: 0.0
    private var lastChars = 0

    init { require(max >= 2) }

    fun target(bufferedMs: Double): Int {
        if (streaming) return max
        val slack = bufferedMs - SPEECH_OUTPUT_BUDGET_PLAYBACK_LEAD_MS
        if (lastChars > 0 && firstMs > 0) {
            return (lastChars * slack / firstMs).toInt().coerceIn(1, max)
        }
        if (rtf >= 1 || firstMs > SPEECH_OUTPUT_BUDGET_PLAYBACK_BUFFER_MS) return 1
        if (lastChars == 0 || slack <= firstMs) return short
        return short + ((max - short) * (slack - firstMs) / SPEECH_OUTPUT_BUDGET_PLAYBACK_BUFFER_MS).toInt()
    }

    fun observe(chars: Int, latencyMs: Double, requestMs: Double, bytes: Int) {
        firstMs = latencyMs
        lastChars = chars
        rtf = requestMs * SPEECH_OUTPUT_BUDGET_SAMPLE_RATE * 2 / (1000.0 * bytes)
    }
}

/** Negotiate once without answer text. Only an explicit device response allows local speech. */
internal suspend fun SessionStore.synthesizeReply(
    answer: String, bufferedMs: () -> Double = { 0.0 }, play: suspend (ByteArray) -> Unit,
): Boolean {
    val opened = speechQuery(buildJsonObject { put("op", "open"); put("mode", "reply") }).jsonObject
    when (opened.getValue("engine").jsonPrimitive.content) {
        "device" -> return false
        "server" -> Unit
        else -> error("Unknown speech engine")
    }
    val id = opened.requiredString("id")
    check(id.isNotBlank())
    try {
        val wholeReply = opened["mode"]?.jsonPrimitive?.content == "reply"
        val plan = withContext(Dispatchers.Default) {
            val segments = speechSegments(answer, structured = wholeReply)
            check(segments.isNotEmpty())
            SpokenPlan(segments)
        }
        if (wholeReply) {
            val chars = withContext(Dispatchers.Default) {
                val text = plan.reply()
                var start = 0
                while (start < text.length) {
                    currentCoroutineContext().ensureActive()
                    var end = minOf(start + SPEECH_OUTPUT_BUDGET_MAX_REPLY_CHARS / 2, text.length)
                    if (end < text.length && text[end].isLowSurrogate()) end--
                    speechQuery(buildJsonObject {
                        put("op", "write")
                        put("id", id)
                        put("text", text.substring(start, end))
                    })
                    start = end
                }
                speechQuery(buildJsonObject { put("op", "flush"); put("id", id) })
                text.length
            }
            val segmentsNeeded = 1 + (chars - 1) / SPEECH_OUTPUT_BUDGET_MAX_SEGMENT_CHARS
            readSpeech(id, segmentsNeeded, play)
        } else {
            val pace = Pacing(opened)
            while (true) {
                val part = plan.next(pace.max, pace.target(bufferedMs())) ?: break
                readSpeech(id, 1, play, part, pace)
            }
        }
    } finally {
        withContext(NonCancellable) {
            runCatching {
                withTimeout(SPEECH_OUTPUT_BUDGET_READ_TIMEOUT_MS.toLong()) {
                    speechQuery(buildJsonObject { put("op", "stop"); put("id", id) })
                }
            }
        }
    }
    return true
}

private suspend fun SessionStore.readSpeech(
    id: String, segments: Int, play: suspend (ByteArray) -> Unit, part: String? = null, pace: Pacing? = null,
) {
    val limit = SPEECH_OUTPUT_BUDGET_SAMPLE_RATE * 2 * SPEECH_OUTPUT_BUDGET_MAX_SEGMENT_SECONDS * segments
    var first = true
    var size = 0
    var latencyMs = 0.0
    var requestMs = 0.0
    do {
        currentCoroutineContext().ensureActive()
        val start = TimeSource.Monotonic.markNow()
        // Empty reads keep the transport alive, but only new audio resets the worker timeout.
        val (pcm, done) = withTimeout(SPEECH_OUTPUT_BUDGET_WORKER_TIMEOUT_MS.toLong()) {
            withContext(Dispatchers.Default) {
                var bytes: ByteArray
                var finished: Boolean
                do {
                    currentCoroutineContext().ensureActive()
                    val response = speechQuery(buildJsonObject {
                        put("op", "read")
                        put("id", id)
                        if (first && part != null) put("text", part)
                    }).jsonObject
                    first = false
                    val encoded = response.requiredString("pcm")
                    check(encoded.length <= (SPEECH_OUTPUT_BUDGET_MAX_CHUNK_BYTES + 2) / 3 * 4)
                    bytes = Base64.decode(encoded)
                    check(bytes.size % 2 == 0 && bytes.size <= SPEECH_OUTPUT_BUDGET_MAX_CHUNK_BYTES)
                    finished = response.getValue("done").jsonPrimitive.boolean
                } while (bytes.isEmpty() && !finished)
                bytes to finished
            }
        }
        requestMs += start.elapsedNow().inWholeMicroseconds / 1000.0
        if (size == 0) latencyMs = requestMs
        size += pcm.size
        check(size <= limit)
        if (pcm.isNotEmpty()) play(pcm)
    } while (!done)
    check(size > 0)
    if (part != null) pace?.observe(part.length, latencyMs, requestMs, size)
}

private fun JsonObject.requiredString(key: String): String =
    (getValue(key) as JsonPrimitive).also { check(it.isString) }.content
