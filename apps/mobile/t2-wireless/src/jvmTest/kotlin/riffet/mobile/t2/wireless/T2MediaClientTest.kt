package riffet.mobile.t2.wireless

import kotlinx.coroutines.runBlocking
import java.io.BufferedReader
import java.io.DataOutputStream
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.ServerSocket
import kotlin.concurrent.thread
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

class T2MediaClientTest {

    @Test
    fun handshakeParsesMetadataAndFramesAreDelimitedByteExact() = runBlocking {
        val frames = listOf(
            vs2Frame(flags = T2MediaClient.FLAG_CONFIG, streamId = 3, seq = 0, ptsUs = 1_000, payload = byteArrayOf(0, 0, 0, 1, 0x67, 0x42)),
            vs2Frame(flags = T2MediaClient.FLAG_KEY, streamId = 3, seq = 1, ptsUs = 33_000, payload = byteArrayOf(0, 0, 0, 1, 0x65, 0x88.toByte(), 0x80.toByte())),
            vs2Frame(flags = T2MediaClient.FLAG_DELTA, streamId = 3, seq = 2, ptsUs = 66_000, payload = ByteArray(128) { it.toByte() }),
        )
        val server = ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"))
        val serverThread = thread {
            server.use { ss ->
                val sock = ss.accept()
                sock.tcpNoDelay = true
                val reader = BufferedReader(InputStreamReader(sock.getInputStream(), Charsets.UTF_8))
                val handshake = reader.readLine()
                assertTrue(handshake.contains("\"op\":\"media\""), handshake)
                assertTrue(handshake.contains("\"token\":\"secret-token\""), handshake)
                assertTrue(handshake.contains("\"target\":\"main\""), handshake)
                val out = DataOutputStream(sock.getOutputStream())
                out.write(
                    ("{\"ok\":true,\"streamId\":3,\"target\":\"main\",\"codec\":\"avc\"," +
                        "\"width\":480,\"height\":1072,\"fps\":30,\"bitrate\":1500000}\n").toByteArray(),
                )
                out.flush()
                frames.forEach { out.write(it); out.flush() }
                // Hold until the client closes its side; its close surfaces as EOF here.
                runCatching { reader.readLine() }
            }
        }

        try {
            val client = T2MediaClient.connect(
                port = server.localPort,
                token = "secret-token",
                target = "main",
                maxEdge = 720,
                fps = 30,
                bitrate = 1_500_000,
                handshakeTimeoutMs = 5_000,
            )
            assertEquals(3, client.meta.streamId)
            assertEquals("main", client.meta.target)
            assertEquals("avc", client.meta.codec)
            assertEquals(480, client.meta.width)
            assertEquals(1072, client.meta.height)
            assertEquals(30, client.meta.fps)
            assertEquals(1_500_000, client.meta.bitrate)

            frames.forEach { expected ->
                val actual = client.readFrame()!!
                assertEquals(expected.size, actual.size, "full frame length")
                assertTrue(actual.contentEquals(expected), "frame bytes identical")
                assertEquals('R'.code.toByte(), actual[0])
                assertEquals('2'.code.toByte(), actual[3])
            }
            client.close()
        } finally {
            server.close()
            serverThread.join(2_000)
        }
    }

    @Test
    fun controlLinesAreWrittenAndRoundTripped() = runBlocking {
        val server = ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"))
        val received = mutableListOf<String>()
        val latch = java.util.concurrent.CountDownLatch(2)
        val serverThread = thread {
            server.use { ss ->
                val sock = ss.accept()
                val reader = BufferedReader(InputStreamReader(sock.getInputStream(), Charsets.UTF_8))
                val out = DataOutputStream(sock.getOutputStream())
                reader.readLine() // media handshake
                out.write(
                    ("{\"ok\":true,\"streamId\":1,\"target\":\"virtual\",\"codec\":\"avc\"," +
                        "\"width\":10,\"height\":20,\"fps\":30,\"bitrate\":1}\n").toByteArray(),
                )
                out.flush()
                repeat(2) {
                    received += reader.readLine()
                    latch.countDown()
                }
            }
        }
        try {
            val client = T2MediaClient.connect(server.localPort, "tok")
            client.sendControl("""{"t":"idr"}""")
            client.sendControl("""{"t":"adapt","bitrate":900000}""")
            assertTrue(latch.await(2, java.util.concurrent.TimeUnit.SECONDS))
            assertEquals("""{"t":"idr"}""", received[0])
            assertEquals("""{"t":"adapt","bitrate":900000}""", received[1])
            client.close()
        } finally {
            server.close()
            serverThread.join(2_000)
        }
    }

    @Test
    fun badMagicAndOversizedPayloadAreRejected() = runBlocking {
        val badFrames = listOf(
            vs2Frame(flags = 0x04, streamId = 1, seq = 0, ptsUs = 0, payload = ByteArray(2), magic = byteArrayOf('X'.code.toByte(), 'V'.code.toByte(), 'S'.code.toByte(), '2'.code.toByte())),
            oversizedHeader(),
        )
        badFrames.forEach { bad ->
            val server = ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"))
            val serverThread = thread {
                server.use { ss ->
                    val sock = ss.accept()
                    val reader = BufferedReader(InputStreamReader(sock.getInputStream(), Charsets.UTF_8))
                    reader.readLine() // handshake
                    val out = DataOutputStream(sock.getOutputStream())
                    out.write(
                        ("{\"ok\":true,\"streamId\":1,\"target\":\"virtual\",\"codec\":\"avc\"," +
                            "\"width\":1,\"height\":1,\"fps\":1,\"bitrate\":1}\n").toByteArray(),
                    )
                    out.flush()
                    out.write(bad)
                    out.flush()
                    // Keep the connection open long enough for the client to read the header.
                    Thread.sleep(500)
                }
            }
            try {
                val client = T2MediaClient.connect(server.localPort, "tok", handshakeTimeoutMs = 5_000)
                assertFailsWith<T2MediaClient.T2MediaException> { client.readFrame() }
                client.close()
            } finally {
                server.close()
                serverThread.join(2_000)
            }
        }
    }

    private fun oversizedHeader(): ByteArray {
        val frame = vs2Frame(
            flags = T2MediaClient.FLAG_DELTA,
            streamId = 1,
            seq = 0,
            ptsUs = 0,
            payload = ByteArray(0),
        )
        val len = T2MediaClient.MAX_PAYLOAD_BYTES + 1
        frame[20] = ((len ushr 24) and 0xFF).toByte()
        frame[21] = ((len ushr 16) and 0xFF).toByte()
        frame[22] = ((len ushr 8) and 0xFF).toByte()
        frame[23] = (len and 0xFF).toByte()
        return frame
    }

    private fun vs2Frame(
        flags: Int,
        streamId: Int,
        seq: Long,
        ptsUs: Long,
        payload: ByteArray,
        magic: ByteArray = byteArrayOf('R'.code.toByte(), 'V'.code.toByte(), 'S'.code.toByte(), '2'.code.toByte()),
    ): ByteArray {
        val out = java.io.ByteArrayOutputStream()
        out.write(magic)
        out.write(2) // version
        out.write(flags)
        writeU16(out, streamId)
        writeU32(out, seq.toInt())
        writeU64(out, ptsUs)
        writeU32(out, payload.size)
        out.write(payload)
        return out.toByteArray()
    }

    private fun writeU16(out: java.io.ByteArrayOutputStream, value: Int) {
        out.write((value ushr 8) and 0xFF)
        out.write(value and 0xFF)
    }

    private fun writeU32(out: java.io.ByteArrayOutputStream, value: Int) {
        out.write((value ushr 24) and 0xFF)
        out.write((value ushr 16) and 0xFF)
        out.write((value ushr 8) and 0xFF)
        out.write(value and 0xFF)
    }

    private fun writeU64(out: java.io.ByteArrayOutputStream, value: Long) {
        for (shift in 56 downTo 0 step 8) out.write(((value ushr shift) and 0xFFL).toInt())
    }
}
