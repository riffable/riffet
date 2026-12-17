package riffet.mobile.t2.wireless

import java.io.DataInputStream
import java.io.OutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * Clean-room Apache-2.0 implementation of the AOSP ADB Wireless Debugging Pairing wire protocol
 * (`PairingPacketHeader` + SPAKE25519 + AES-128-GCM encrypted `PeerInfo`).
 *
 * Packet header (6 bytes, big-endian):
 * - `version: u8 = 1`
 * - `type: u8` (`0 = SPAKE2_MSG`, `1 = PEER_INFO`)
 * - `payloadSize: u32`
 *
 * `PeerInfo` (8192 bytes):
 * - `type: u8` (`0 = ADB_RSA_PUB_KEY`, `1 = ADB_DEVICE_GUID`)
 * - `data: byte[8191]` (null-terminated ASCII)
 */
object AdbPairingProtocol {
    const val VERSION: Int = 1
    const val TYPE_SPAKE2_MSG: Int = 0
    const val TYPE_PEER_INFO: Int = 1
    const val PEER_TYPE_RSA_PUB_KEY: Byte = 0
    const val PEER_TYPE_DEVICE_GUID: Byte = 1
    const val PEER_INFO_BYTES: Int = 8192
    private const val MAX_PACKET_PAYLOAD = 16384
    private const val GCM_TAG_BITS = 128

    data class PeerInfo(val type: Byte, val text: String)

    /**
     * Executes the client (Alice) half of Android Wireless Debugging pairing over an already
     * handshaked TLS 1.3 socket. [exportedKeyingMaterial] must be the 64-byte RFC 5705/8446 EKM
     * exported with label `"adb-label\u0000"` and no context.
     *
     * Returns the server's [PeerInfo] (usually `ADB_DEVICE_GUID`) on success.
     */
    fun pairAsClient(
        input: DataInputStream,
        output: OutputStream,
        pairingCode: String,
        exportedKeyingMaterial: ByteArray,
        adbPublicKeyLine: ByteArray,
    ): PeerInfo {
        require(T2BootstrapCommands.isValidPairingCode(pairingCode)) { "Pairing code must be 6 digits" }
        require(exportedKeyingMaterial.size == Spake25519.TLS_EXPORTER_LENGTH) {
            "Expected ${Spake25519.TLS_EXPORTER_LENGTH}-byte TLS EKM, got ${exportedKeyingMaterial.size}"
        }

        val password = pairingCode.trim().toByteArray(Charsets.US_ASCII) + exportedKeyingMaterial
        val spake = Spake25519(Spake25519.Role.ALICE)
        val ourMsg = spake.generateMessage(password)

        writePacket(output, TYPE_SPAKE2_MSG, ourMsg)
        val (peerType, peerMsg) = readPacket(input)
        check(peerType == TYPE_SPAKE2_MSG) { "Expected SPAKE2_MSG (0), got $peerType" }

        val sharedKey = spake.processMessage(peerMsg)
        val aesKey = Spake25519.deriveAes128Key(sharedKey)

        val ourPeerInfo = encodePeerInfo(PEER_TYPE_RSA_PUB_KEY, adbPublicKeyLine)
        val ct = aesGcmEncrypt(aesKey, sequence = 0L, plaintext = ourPeerInfo)
        writePacket(output, TYPE_PEER_INFO, ct)

        val (peerInfoType, peerCt) = readPacket(input)
        check(peerInfoType == TYPE_PEER_INFO) { "Expected PEER_INFO (1), got $peerInfoType" }
        val peerPt = aesGcmDecrypt(aesKey, sequence = 0L, ciphertext = peerCt)
        return decodePeerInfo(peerPt)
    }

    /**
     * Executes the server (Bob) half of Android Wireless Debugging pairing. Used in JVM unit tests
     * and live interoperability verification against AOSP `adb pair`.
     */
    fun pairAsServer(
        input: DataInputStream,
        output: OutputStream,
        pairingCode: String,
        exportedKeyingMaterial: ByteArray,
        deviceGuid: String = "riffet-device",
    ): PeerInfo {
        require(exportedKeyingMaterial.size == Spake25519.TLS_EXPORTER_LENGTH)
        val password = pairingCode.trim().toByteArray(Charsets.US_ASCII) + exportedKeyingMaterial
        val spake = Spake25519(Spake25519.Role.BOB)
        val ourMsg = spake.generateMessage(password)

        val (peerType, peerMsg) = readPacket(input)
        check(peerType == TYPE_SPAKE2_MSG) { "Expected SPAKE2_MSG (0), got $peerType" }
        writePacket(output, TYPE_SPAKE2_MSG, ourMsg)

        val sharedKey = spake.processMessage(peerMsg)
        val aesKey = Spake25519.deriveAes128Key(sharedKey)

        val (peerInfoType, peerCt) = readPacket(input)
        check(peerInfoType == TYPE_PEER_INFO) { "Expected PEER_INFO (1), got $peerInfoType" }
        val clientPeer = decodePeerInfo(aesGcmDecrypt(aesKey, sequence = 0L, ciphertext = peerCt))

        val serverPeer = encodePeerInfo(PEER_TYPE_DEVICE_GUID, (deviceGuid + "\u0000").toByteArray(Charsets.US_ASCII))
        writePacket(output, TYPE_PEER_INFO, aesGcmEncrypt(aesKey, sequence = 0L, plaintext = serverPeer))
        return clientPeer
    }

    internal fun encodePeerInfo(type: Byte, data: ByteArray): ByteArray {
        require(data.size <= PEER_INFO_BYTES - 1) { "PeerInfo payload too large (${data.size})" }
        val out = ByteArray(PEER_INFO_BYTES)
        out[0] = type
        data.copyInto(out, destinationOffset = 1)
        return out
    }

    internal fun decodePeerInfo(bytes: ByteArray): PeerInfo {
        require(bytes.size == PEER_INFO_BYTES) { "Expected $PEER_INFO_BYTES-byte PeerInfo, got ${bytes.size}" }
        val type = bytes[0]
        var end = 1
        while (end < bytes.size && bytes[end] != 0.toByte()) end++
        val text = bytes.copyOfRange(1, end).toString(Charsets.US_ASCII)
        return PeerInfo(type, text)
    }

    private fun writePacket(output: OutputStream, type: Int, payload: ByteArray) {
        val hdr = ByteBuffer.allocate(6).order(ByteOrder.BIG_ENDIAN)
            .put(VERSION.toByte())
            .put(type.toByte())
            .putInt(payload.size)
            .array()
        output.write(hdr)
        output.write(payload)
        output.flush()
    }

    private fun readPacket(input: DataInputStream): Pair<Int, ByteArray> {
        val hdr = ByteArray(6)
        input.readFully(hdr)
        val buf = ByteBuffer.wrap(hdr).order(ByteOrder.BIG_ENDIAN)
        val version = buf.get().toInt() and 0xFF
        val type = buf.get().toInt() and 0xFF
        val size = buf.getInt()
        require(version == VERSION) { "Unsupported pairing protocol version $version" }
        require(size in 0..MAX_PACKET_PAYLOAD) { "Invalid pairing payload size $size" }
        val payload = ByteArray(size)
        if (size > 0) input.readFully(payload)
        return type to payload
    }

    private fun nonceFor(sequence: Long): ByteArray {
        val nonce = ByteArray(12)
        ByteBuffer.wrap(nonce).order(ByteOrder.LITTLE_ENDIAN).putLong(sequence)
        return nonce
    }

    private fun aesGcmEncrypt(key: ByteArray, sequence: Long, plaintext: ByteArray): ByteArray {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(GCM_TAG_BITS, nonceFor(sequence)))
        return cipher.doFinal(plaintext)
    }

    private fun aesGcmDecrypt(key: ByteArray, sequence: Long, ciphertext: ByteArray): ByteArray {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(GCM_TAG_BITS, nonceFor(sequence)))
        return cipher.doFinal(ciphertext)
    }
}
