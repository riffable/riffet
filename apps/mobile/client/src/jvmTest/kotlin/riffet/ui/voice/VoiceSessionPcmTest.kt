package riffet.ui.voice

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class VoiceSessionPcmTest {
    @Test
    fun pcm16RmsHandlesSilenceEmptyAndSignal() {
        assertEquals(0f, pcm16Rms(ByteArray(0)))
        assertEquals(0f, pcm16Rms(ByteArray(1)))
        assertEquals(0f, pcm16Rms(ByteArray(64)))

        val samples = 160
        val amp = 16_384
        val buf = ByteArray(samples * 2)
        for (i in 0 until samples) {
            val v = if (i % 2 == 0) amp else -amp
            buf[i * 2] = (v and 0xff).toByte()
            buf[i * 2 + 1] = ((v shr 8) and 0xff).toByte()
        }
        val rms = pcm16Rms(buf)
        assertTrue(rms in 0.49f..0.51f, "Expected ~0.5 RMS, got $rms")
    }
}
