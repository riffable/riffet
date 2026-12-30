package riffet.contracts

import kotlinx.serialization.Serializable

// Full-duplex voice bus (docs/design/full-duplex-voice.md), mirroring packages/contracts/src/voice.ts.

const val VOICE_ROUTE = "/api/voice/ws"
const val VOICE_PROTOCOL_VERSION = 1
const val VOICE_UPLINK_SAMPLE_RATE = 16_000
const val VOICE_DOWNLINK_SAMPLE_RATE = 24_000
const val VOICE_HEADER_BYTES = 12

const val VOICE_FRAME_KIND_MIC_UP = 1
const val VOICE_FRAME_KIND_TTS_DOWN = 2

const val VOICE_FLAG_VAD_SPEECH = 1 shl 0
const val VOICE_FLAG_END_OF_SEGMENT = 1 shl 1

const val VOICE_MAX_UPLINK_FRAME_BYTES = 3_200
const val VOICE_AEC_WARMUP_MS = 250L

@Serializable
enum class VoiceMode(val wire: String) {
    Dictation("dictation"),
    ReadAloud("read_aloud"),
    Turn("turn"),
    Call("call"),
}

@Serializable
enum class VoicePhase(val wire: String) {
    Idle("idle"),
    Listening("listening"),
    Thinking("thinking"),
    Speaking("speaking"),
    Paused("paused");

    companion object {
        fun fromWire(value: String?): VoicePhase = entries.firstOrNull { it.wire == value } ?: Idle
    }
}

data class VoiceBinaryHeader(
    val version: Int = VOICE_PROTOCOL_VERSION,
    val kind: Int,
    val flags: Int = 0,
    val playbackGen: Int = 0,
    val seqOrTsMs: Int = 0,
)

data class VoiceBinaryFrame(
    val header: VoiceBinaryHeader,
    val payload: ByteArray,
)

object VoiceBinaryCodec {
    fun encode(header: VoiceBinaryHeader, payload: ByteArray): ByteArray {
        val out = ByteArray(VOICE_HEADER_BYTES + payload.size)
        out[0] = (header.version and 0xff).toByte()
        out[1] = (header.kind and 0xff).toByte()
        out[2] = (header.flags and 0xff).toByte()
        out[3] = ((header.flags ushr 8) and 0xff).toByte()
        putIntLe(out, 4, header.playbackGen)
        putIntLe(out, 8, header.seqOrTsMs)
        payload.copyInto(out, destinationOffset = VOICE_HEADER_BYTES)
        return out
    }

    fun decode(frame: ByteArray): VoiceBinaryFrame? {
        if (frame.size < VOICE_HEADER_BYTES) return null
        val version = frame[0].toInt() and 0xff
        if (version != VOICE_PROTOCOL_VERSION) return null
        val kind = frame[1].toInt() and 0xff
        if (kind != VOICE_FRAME_KIND_MIC_UP && kind != VOICE_FRAME_KIND_TTS_DOWN) return null
        val flags = (frame[2].toInt() and 0xff) or ((frame[3].toInt() and 0xff) shl 8)
        val gen = getIntLe(frame, 4)
        val seq = getIntLe(frame, 8)
        val payload = frame.copyOfRange(VOICE_HEADER_BYTES, frame.size)
        return VoiceBinaryFrame(VoiceBinaryHeader(version, kind, flags, gen, seq), payload)
    }

    private fun putIntLe(buf: ByteArray, offset: Int, value: Int) {
        buf[offset] = (value and 0xff).toByte()
        buf[offset + 1] = ((value ushr 8) and 0xff).toByte()
        buf[offset + 2] = ((value ushr 16) and 0xff).toByte()
        buf[offset + 3] = ((value ushr 24) and 0xff).toByte()
    }

    private fun getIntLe(buf: ByteArray, offset: Int): Int =
        (buf[offset].toInt() and 0xff) or
            ((buf[offset + 1].toInt() and 0xff) shl 8) or
            ((buf[offset + 2].toInt() and 0xff) shl 16) or
            ((buf[offset + 3].toInt() and 0xff) shl 24)
}
