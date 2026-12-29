package riffet.win

import kotlin.io.encoding.Base64
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import riffet.contracts.DICTATION_BUDGET_FINISH_TIMEOUT_MS
import riffet.contracts.DICTATION_BUDGET_FRAME_BYTES
import riffet.contracts.DICTATION_BUDGET_MAX_DURATION_MS
import riffet.i18n.L10n
import riffet.ui.composer.DictationMicrophone
import riffet.ui.composer.DictationPhase
import riffet.ui.composer.DictationSink
import riffet.ui.composer.DictationTarget

/** Feed the WAV recorder's PCM16 payload through the shared dictation protocol. */
internal fun WinHost.transcribeRecording(args: JsonObject): JsonElement {
    val encoded = args.getValue("pcmBase64").jsonPrimitive.content
    val frameSize = DICTATION_BUDGET_FRAME_BYTES.toInt()
    val maxBytes = DICTATION_BUDGET_MAX_DURATION_MS / 100 * frameSize
    require(encoded.length <= ((maxBytes + 2) / 3) * 4)
    val pcm = Base64.decode(encoded)
    require(pcm.size in 2..maxBytes && pcm.size % 2 == 0) { L10n.uiText("dictation.failure.microphone") }
    return storeCommand(args["baseUrl"]?.jsonPrimitive?.contentOrNull, args["sessionId"]?.jsonPrimitive?.contentOrNull) { store, _ ->
        withTimeout(DICTATION_BUDGET_FINISH_TIMEOUT_MS.toLong()) {
            var transcript = ""
            val controller = store.dictation(this, object : DictationMicrophone {
                override fun start(sink: DictationSink) {
                    for (offset in pcm.indices step frameSize)
                        sink.frame(pcm.copyOfRange(offset, minOf(offset + frameSize, pcm.size)), 0f)
                    sink.interrupted()
                }
                override fun stop() = Unit
            })
            try {
                controller.start("", 0, 0, object : DictationTarget {
                    override fun replaceDraft(text: String, caret: Int) { transcript = text }
                })
                val result = controller.state.first { it.phase == DictationPhase.Idle || it.phase == DictationPhase.Failed }
                check(result.failure == null) { result.failure.orEmpty() }
                buildJsonObject { put("text", transcript) }
            } finally {
                controller.close()
            }
        }
    }
}
