package riffet.contracts

import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull

class VoiceTest {

    @Test
    fun `binary frames round trip their header and payload`() {
        val samples = listOf(
            VoiceBinaryHeader(
                kind = VOICE_FRAME_KIND_MIC_UP,
                flags = VOICE_FLAG_VAD_SPEECH or VOICE_FLAG_END_OF_SEGMENT,
                playbackGen = 7,
                seqOrTsMs = 42_123,
            ) to byteArrayOf(0x00, 0x01, 0x7f),
            VoiceBinaryHeader(
                kind = VOICE_FRAME_KIND_TTS_DOWN,
                flags = 0xffff,
                playbackGen = 0xdeadbeef.toInt(),
                seqOrTsMs = 0x80000000.toInt(),
            ) to byteArrayOf(0x00, 0x7f, 0x80.toByte(), 0xff.toByte()),
            VoiceBinaryHeader(
                kind = VOICE_FRAME_KIND_TTS_DOWN,
                playbackGen = Int.MAX_VALUE,
                seqOrTsMs = Int.MIN_VALUE,
            ) to ByteArray(0),
        )

        for ((header, payload) in samples) {
            val encoded = VoiceBinaryCodec.encode(header, payload)
            assertEquals(VOICE_HEADER_BYTES + payload.size, encoded.size)

            val decoded = assertIs<VoiceBinaryFrame>(VoiceBinaryCodec.decode(encoded))
            assertEquals(header, decoded.header)
            assertContentEquals(payload, decoded.payload)
        }
    }

    @Test
    fun `binary headers use little endian integer fields`() {
        val header = VoiceBinaryHeader(
            version = VOICE_PROTOCOL_VERSION,
            kind = VOICE_FRAME_KIND_TTS_DOWN,
            flags = 0xffff,
            playbackGen = 0xdeadbeef.toInt(),
            seqOrTsMs = 0x80000000.toInt(),
        )
        val payload = byteArrayOf(0x7f, 0x80.toByte())

        assertContentEquals(
            byteArrayOf(
                0x01, 0x02, 0xff.toByte(), 0xff.toByte(),
                0xef.toByte(), 0xbe.toByte(), 0xad.toByte(), 0xde.toByte(),
                0x00, 0x00, 0x00, 0x80.toByte(),
                0x7f, 0x80.toByte(),
            ),
            VoiceBinaryCodec.encode(header, payload),
        )
    }

    @Test
    fun `decode rejects truncated frames`() {
        for (size in 0 until VOICE_HEADER_BYTES) {
            assertNull(VoiceBinaryCodec.decode(ByteArray(size)), "frame size $size")
        }
    }

    @Test
    fun `decode rejects unsupported versions and kinds`() {
        val valid = VoiceBinaryCodec.encode(
            VoiceBinaryHeader(kind = VOICE_FRAME_KIND_MIC_UP),
            byteArrayOf(0x01),
        )

        for (version in listOf(0, VOICE_PROTOCOL_VERSION + 1, 0xff)) {
            val frame = valid.copyOf()
            frame[0] = version.toByte()
            assertNull(VoiceBinaryCodec.decode(frame), "version $version")
        }

        for (kind in listOf(0, VOICE_FRAME_KIND_TTS_DOWN + 1, 0x7f, 0xff)) {
            val frame = valid.copyOf()
            frame[1] = kind.toByte()
            assertNull(VoiceBinaryCodec.decode(frame), "kind $kind")
        }
    }

    @Test
    fun `phase from wire maps every phase and defaults unknown values to idle`() {
        val expected = listOf(
            "idle" to VoicePhase.Idle,
            "listening" to VoicePhase.Listening,
            "thinking" to VoicePhase.Thinking,
            "speaking" to VoicePhase.Speaking,
            "paused" to VoicePhase.Paused,
        )
        assertEquals(VoicePhase.entries.size, expected.size)

        for ((wire, phase) in expected) {
            assertEquals(wire, phase.wire)
            assertEquals(phase, VoicePhase.fromWire(wire))
        }

        assertEquals(VoicePhase.Idle, VoicePhase.fromWire(null))
        assertEquals(VoicePhase.Idle, VoicePhase.fromWire(""))
        assertEquals(VoicePhase.Idle, VoicePhase.fromWire("unknown"))
        assertEquals(VoicePhase.Idle, VoicePhase.fromWire("Listening"))
    }
}
