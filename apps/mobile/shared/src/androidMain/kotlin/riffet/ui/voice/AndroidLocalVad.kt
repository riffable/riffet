package riffet.ui.voice

/**
 * Adaptive speech-band + zero-crossing-rate local VAD with dynamic noise floor and higher
 * speaking-time threshold to reject desk taps, clicks, and residual speaker bleed.
 *
 * Implements `LocalVad` so an ONNX Silero VAD v5 engine can be dropped in without changing
 * `AndroidVoiceAudioEngine`.
 */
internal class AdaptiveLocalVad : LocalVad {
    private var noiseFloor = 0.004f
    private var consecutiveSpeech = 0
    private var hangoverFrames = 0

    override fun isSpeech(pcm: ByteArray, rms: Float, playing: Boolean): Boolean {
        val samples = pcm.size / 2
        if (samples < 16) return false
        var crossings = 0
        var prev = 0
        for (i in 0 until samples) {
            val s = (pcm[i * 2].toInt() and 0xff) or (pcm[i * 2 + 1].toInt() shl 8)
            val signed = s.toShort().toInt()
            if (i > 0 && ((signed >= 0 && prev < 0) || (signed < 0 && prev >= 0))) crossings++
            prev = signed
        }
        val zcr = crossings.toFloat() / samples
        val speechLikeZcr = zcr in 0.018f..0.42f
        val threshold = if (playing) {
            maxOf(0.026f, noiseFloor * 3.8f)
        } else {
            maxOf(0.010f, noiseFloor * 2.4f)
        }
        val hit = rms >= threshold && speechLikeZcr
        if (!hit && !playing) {
            noiseFloor = (noiseFloor * 0.96f + rms * 0.04f).coerceIn(0.002f, 0.025f)
        }
        if (hit) {
            consecutiveSpeech++
            val minFrames = if (playing) 4 else 2 // 80 ms while speaking vs 40 ms while quiet
            if (consecutiveSpeech >= minFrames) {
                hangoverFrames = 12 // 240 ms hangover
                return true
            }
        } else {
            consecutiveSpeech = 0
            if (hangoverFrames > 0) {
                hangoverFrames--
                return true
            }
        }
        return false
    }

    override fun reset() {
        consecutiveSpeech = 0
        hangoverFrames = 0
        noiseFloor = 0.004f
    }
}

/** Fixed-capacity ring buffer keeping the last ~240 ms of captured 16 kHz frames before VAD onset. */
internal class PreRollRingBuffer(private val capacity: Int = 12) {
    private val ring = ArrayDeque<Pair<ByteArray, Float>>(capacity)

    fun push(pcm: ByteArray, level: Float) {
        if (ring.size >= capacity) ring.removeFirst()
        ring.addLast(pcm to level)
    }

    fun drain(): List<Pair<ByteArray, Float>> {
        val items = ring.toList()
        ring.clear()
        return items
    }

    fun clear() = ring.clear()
}
