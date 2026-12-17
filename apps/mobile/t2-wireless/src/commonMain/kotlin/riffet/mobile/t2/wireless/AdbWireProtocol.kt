package riffet.mobile.t2.wireless

/**
 * Clean-room Apache-2.0 implementation of the AOSP ADB transport message framing protocol
 * (24-byte little-endian header + payload). Used by Riffet's untethered on-device Wireless
 * Debugging client to open `shell:` streams and bootstrap `riffet-t2.dex` without a USB cable.
 */
object AdbCommand {
    const val A_SYNC: Int = 0x434e5953 // "SYNC"
    const val A_CNXN: Int = 0x4e584e43 // "CNXN"
    const val A_AUTH: Int = 0x48545541 // "AUTH"
    const val A_OPEN: Int = 0x4e45504f // "OPEN"
    const val A_OKAY: Int = 0x59414b4f // "OKAY"
    const val A_CLSE: Int = 0x45534c43 // "CLSE"
    const val A_WRTE: Int = 0x45545257 // "WRTE"
    const val A_STLS: Int = 0x534c5453 // "STLS" (Android 11+ TLS upgrade)

    const val PROTOCOL_VERSION: Int = 0x01000001
    const val MAX_DATA_V1: Int = 256 * 1024
    const val STLS_VERSION: Int = 0x01000000

    const val AUTH_TOKEN: Int = 1
    const val AUTH_SIGNATURE: Int = 2
    const val AUTH_RSAPUBLICKEY: Int = 3

    const val HEADER_BYTES: Int = 24
}

/** One framed ADB transport packet. */
data class AdbPacket(
    val command: Int,
    val arg0: Int,
    val arg1: Int,
    val payload: ByteArray = ByteArray(0),
) {
    val magic: Int get() = command xor -1 // 0xFFFFFFFF

    fun encode(): ByteArray {
        val out = ByteArray(AdbCommand.HEADER_BYTES + payload.size)
        putLe32(out, 0, command)
        putLe32(out, 4, arg0)
        putLe32(out, 8, arg1)
        putLe32(out, 12, payload.size)
        putLe32(out, 16, checksum(payload))
        putLe32(out, 20, magic)
        payload.copyInto(out, destinationOffset = AdbCommand.HEADER_BYTES)
        return out
    }

    override fun equals(other: Any?): Boolean {
        if (this === other) return true
        if (other !is AdbPacket) return false
        return command == other.command && arg0 == other.arg0 && arg1 == other.arg1 && payload.contentEquals(other.payload)
    }

    override fun hashCode(): Int {
        var r = command
        r = 31 * r + arg0
        r = 31 * r + arg1
        r = 31 * r + payload.contentHashCode()
        return r
    }

    companion object {
        fun checksum(data: ByteArray): Int {
            var sum = 0
            for (b in data) sum += (b.toInt() and 0xFF)
            return sum
        }

        /** Parses a 24-byte header, validating `magic == command xor 0xFFFFFFFF` and payload cap. */
        fun decodeHeader(header: ByteArray, maxPayload: Int = 1024 * 1024): Header {
            require(header.size == AdbCommand.HEADER_BYTES) { "Header must be 24 bytes, got ${header.size}" }
            val cmd = getLe32(header, 0)
            val arg0 = getLe32(header, 4)
            val arg1 = getLe32(header, 8)
            val len = getLe32(header, 12)
            val crc = getLe32(header, 16)
            val magic = getLe32(header, 20)
            require(magic == (cmd xor -1)) { "Invalid ADB packet magic" }
            require(len in 0..maxPayload) { "ADB payload length $len out of bounds (0..$maxPayload)" }
            return Header(cmd, arg0, arg1, len, crc)
        }

        fun decode(bytes: ByteArray): AdbPacket {
            require(bytes.size >= AdbCommand.HEADER_BYTES) { "Packet shorter than 24 bytes" }
            val h = decodeHeader(bytes.copyOfRange(0, AdbCommand.HEADER_BYTES))
            require(bytes.size == AdbCommand.HEADER_BYTES + h.dataLength) {
                "Expected ${AdbCommand.HEADER_BYTES + h.dataLength} bytes, got ${bytes.size}"
            }
            val payload = bytes.copyOfRange(AdbCommand.HEADER_BYTES, bytes.size)
            // Note: Android 9+ skips checksum verification when zero on TLS/v1 connections,
            // but if non-zero it must match the unsigned byte sum.
            if (h.checksum != 0) {
                require(checksum(payload) == h.checksum) { "ADB payload checksum mismatch" }
            }
            return AdbPacket(h.command, h.arg0, h.arg1, payload)
        }

        fun cnxn(banner: String = "host::riffet-wireless"): AdbPacket =
            AdbPacket(AdbCommand.A_CNXN, AdbCommand.PROTOCOL_VERSION, AdbCommand.MAX_DATA_V1, (banner + "\u0000").encodeToByteArray())

        fun stls(): AdbPacket = AdbPacket(AdbCommand.A_STLS, AdbCommand.STLS_VERSION, 0)

        fun open(localId: Int, destination: String): AdbPacket =
            AdbPacket(AdbCommand.A_OPEN, localId, 0, (destination + "\u0000").encodeToByteArray())

        fun okay(localId: Int, remoteId: Int): AdbPacket = AdbPacket(AdbCommand.A_OKAY, localId, remoteId)

        fun wrte(localId: Int, remoteId: Int, data: ByteArray): AdbPacket = AdbPacket(AdbCommand.A_WRTE, localId, remoteId, data)

        fun clse(localId: Int, remoteId: Int): AdbPacket = AdbPacket(AdbCommand.A_CLSE, localId, remoteId)

        private fun putLe32(buf: ByteArray, offset: Int, v: Int) {
            buf[offset] = (v and 0xFF).toByte()
            buf[offset + 1] = ((v ushr 8) and 0xFF).toByte()
            buf[offset + 2] = ((v ushr 16) and 0xFF).toByte()
            buf[offset + 3] = ((v ushr 24) and 0xFF).toByte()
        }

        private fun getLe32(buf: ByteArray, offset: Int): Int =
            (buf[offset].toInt() and 0xFF) or
                ((buf[offset + 1].toInt() and 0xFF) shl 8) or
                ((buf[offset + 2].toInt() and 0xFF) shl 16) or
                ((buf[offset + 3].toInt() and 0xFF) shl 24)
    }

    data class Header(val command: Int, val arg0: Int, val arg1: Int, val dataLength: Int, val checksum: Int)
}
