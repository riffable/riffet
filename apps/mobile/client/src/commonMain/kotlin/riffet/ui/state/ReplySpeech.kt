package riffet.ui.state

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.cancel
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import riffet.contracts.SPEECH_OUTPUT_BUDGET_PLAYBACK_BUFFER_MS
import riffet.contracts.SPEECH_OUTPUT_BUDGET_READ_TIMEOUT_MS
import riffet.contracts.SPEECH_OUTPUT_BUDGET_SAMPLE_RATE
import riffet.contracts.TurnOutlineV3
import riffet.core.AssistantPhase
import riffet.core.TimelineItem

/** All callbacks run on Main. Report completion with the id supplied to speak or playPcm. */
interface ReplySpeechListener {
    fun speak(id: Long, text: String)
    fun playPcm(id: Long, bytes: ByteArray, sampleRate: Int)
    fun stopSpeaking()
    fun changed(reading: Boolean)
    fun failed()
}

internal data class ReplyVisit(val sessionId: String, val epoch: Int, val dial: Int, val generation: String, val reset: Long)

/** One selected answer per page visit. Device synthesis stays offline. The built-in plugin may negotiate server audio. */
class ReplySpeech(
    private val store: SessionStore,
    private val sessionId: String,
    private val listener: ReplySpeechListener,
) {
    private val scope = MainScope()
    private var watching: Job? = null
    private var serial = 0L
    private class Receipt(val bytes: Int = 0) {
        val played = CompletableDeferred<Unit>()
    }
    private val pending = linkedMapOf<Long, Receipt>()
    private var buffered = 0

    fun canRead(key: String, turn: String, text: String): Boolean {
        if (store.replyVisit.value?.sessionId != sessionId || key in store.truncatedRows.value) return false
        val outline = store.outline.value ?: return false
        if (outline.sessionId != sessionId || outline.turns.none {
                it.turn == turn && it.status == TurnOutlineV3.Status.COMPLETED
            }) return false
        val item = store.timeline.value.firstOrNull { it.key == key } as? TimelineItem.Assistant ?: return false
        return item.event.turn == turn && item.phase != AssistantPhase.COMMENTARY && item.text == text
    }

    fun read(key: String, turn: String, text: String, adaptive: Boolean = false) {
        stop()
        val visit = store.replyVisit.value
        if (!canRead(key, turn, text)) return listener.failed()
        fun current() = visit == store.replyVisit.value && canRead(key, turn, text)
        watching = scope.launch(start = CoroutineStart.LAZY) {
            launch {
                combine(store.replyVisit, store.outline, store.timeline, store.truncatedRows) { _, _, _, _ -> current() }
                    .collect { if (!it) stop() }
            }
            try {
                if (!current()) return@launch stop()
                val server = adaptive && store.synthesizeReply(text, bufferedMs = { buffered * 1000.0 / (SPEECH_OUTPUT_BUDGET_SAMPLE_RATE * 2) }) { bytes ->
                    if (!current()) return@synthesizeReply stop()
                    schedule(bytes)
                }
                ensureActive()
                if (!server) {
                    val segments = withContext(Dispatchers.Default) { speechSegments(text) }
                    check(segments.isNotEmpty())
                    for (part in segments) {
                        if (!current()) return@launch stop()
                        val id = ++serial
                        val receipt = Receipt()
                        pending[id] = receipt
                        listener.speak(id, part.replace("`", ""))
                        receipt.played.await()
                    }
                }
                while (pending.isNotEmpty()) awaitOldest()
                if (isActive) stop()
            } catch (_: Exception) {
                if (isActive) {
                    listener.failed()
                    stop()
                }
            }
        }
        listener.changed(true)
        watching?.start()
    }

    private suspend fun schedule(bytes: ByteArray) {
        val limit = SPEECH_OUTPUT_BUDGET_SAMPLE_RATE * 2 * SPEECH_OUTPUT_BUDGET_PLAYBACK_BUFFER_MS / 1000
        while (buffered + bytes.size > limit) awaitOldest()
        val id = ++serial
        buffered += bytes.size
        pending[id] = Receipt(bytes.size)
        listener.playPcm(id, bytes, SPEECH_OUTPUT_BUDGET_SAMPLE_RATE)
    }

    private suspend fun awaitOldest() {
        val receipt = pending.values.first()
        withTimeout(SPEECH_OUTPUT_BUDGET_READ_TIMEOUT_MS.toLong()) { receipt.played.await() }
    }

    fun finished(id: Long, success: Boolean) {
        val receipt = pending.remove(id) ?: return
        buffered -= receipt.bytes
        if (success) receipt.played.complete(Unit) else {
            listener.failed()
            stop()
        }
    }

    fun stop() {
        val job = watching ?: return
        watching = null
        job.cancel()
        pending.clear()
        buffered = 0
        listener.stopSpeaking()
        listener.changed(false)
    }

    fun close() {
        stop()
        scope.cancel()
    }
}
