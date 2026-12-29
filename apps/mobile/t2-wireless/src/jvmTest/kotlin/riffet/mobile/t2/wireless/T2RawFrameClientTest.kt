package riffet.mobile.t2.wireless

import kotlinx.coroutines.runBlocking
import java.io.BufferedReader
import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
import java.io.File
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.ServerSocket
import java.net.SocketTimeoutException
import java.net.URLClassLoader
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicInteger
import javax.tools.ToolProvider
import kotlin.concurrent.thread
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class T2RawFrameClientTest {

    @Test
    fun javaRfr1FrameZeroAndroidDepsAndByteExactParityWithKotlinCodec() {
        val compiler = requireNotNull(ToolProvider.getSystemJavaCompiler()) {
            "JDK compiler required for pure-Java Rfr1Frame verification"
        }
        val t2SrcDir = resolveT2DaemonSrcDir()
        val rfr1Source = File(t2SrcDir, "Rfr1Frame.java")
        assertTrue(rfr1Source.isFile, "Missing ${rfr1Source.absolutePath}")

        val outDir = Files.createTempDirectory("riffet-rfr1-jvmtest-").toFile()
        try {
            val rc = compiler.run(null, null, null, "-d", outDir.absolutePath, rfr1Source.absolutePath)
            assertEquals(0, rc, "Rfr1Frame.java must compile with zero Android SDK dependencies")

            URLClassLoader(arrayOf(outDir.toURI().toURL())).use { loader ->
                val cls = loader.loadClass("riffet.t2.Rfr1Frame")
                val parsePixelFormat = cls.getMethod("parsePixelFormat", String::class.java)
                val formatName = cls.getMethod("formatName", Int::class.javaPrimitiveType)
                val bytesPerPixel = cls.getMethod("bytesPerPixel", Int::class.javaPrimitiveType)
                val buildHeader = cls.getMethod(
                    "buildHeader",
                    Int::class.javaPrimitiveType,
                    Int::class.javaPrimitiveType,
                    Int::class.javaPrimitiveType,
                    Int::class.javaPrimitiveType,
                    Int::class.javaPrimitiveType,
                    Long::class.javaPrimitiveType,
                    Long::class.javaPrimitiveType,
                    Int::class.javaPrimitiveType,
                )
                val decodeHeader = cls.getMethod("decodeHeader", ByteArray::class.java, Int::class.javaPrimitiveType)
                val writeFrame = cls.getMethod(
                    "writeFrame",
                    java.io.OutputStream::class.java,
                    ByteArray::class.java,
                    Int::class.javaPrimitiveType,
                    Int::class.javaPrimitiveType,
                    Int::class.javaPrimitiveType,
                    Int::class.javaPrimitiveType,
                    Int::class.javaPrimitiveType,
                    Long::class.javaPrimitiveType,
                    Long::class.javaPrimitiveType,
                    ByteArray::class.java,
                    Int::class.javaPrimitiveType,
                    Int::class.javaPrimitiveType,
                )

                assertEquals(T2RawFrameClient.FMT_RGBA_8888, parsePixelFormat.invoke(null, "rgba8888"))
                assertEquals(T2RawFrameClient.FMT_RGB_888, parsePixelFormat.invoke(null, "rgb24"))
                assertEquals(T2RawFrameClient.FMT_GRAY_8, parsePixelFormat.invoke(null, "gray8"))
                assertEquals(T2RawFrameClient.FMT_JPEG, parsePixelFormat.invoke(null, "jpeg"))
                assertEquals("rgb24", formatName.invoke(null, T2RawFrameClient.FMT_RGB_888))
                assertEquals(3, bytesPerPixel.invoke(null, T2RawFrameClient.FMT_RGB_888))
                assertEquals(4, bytesPerPixel.invoke(null, T2RawFrameClient.FMT_RGBA_8888))
                assertEquals(1, bytesPerPixel.invoke(null, T2RawFrameClient.FMT_GRAY_8))
                assertEquals(0, bytesPerPixel.invoke(null, T2RawFrameClient.FMT_JPEG))

                // Exercise u32 seq > Int.MAX_VALUE and large u64 captureUptimeUs.
                val seq = 0x8000_0042L
                val uptimeUs = 0x0102_0304_0506_0708L
                val flags = T2RawFrameClient.FLAG_KEY or T2RawFrameClient.FLAG_DROPPED_PREV
                val payloadLen = 480 * 270 * 3

                val javaHdr = buildHeader.invoke(
                    null,
                    T2RawFrameClient.FMT_RGB_888,
                    480,
                    270,
                    1,
                    flags,
                    seq,
                    uptimeUs,
                    payloadLen,
                ) as ByteArray
                val kotlinHdr = T2RawFrameClient.encodeHeader(
                    pixelFormat = T2RawFrameClient.FMT_RGB_888,
                    width = 480,
                    height = 270,
                    rotation = 1,
                    flags = flags,
                    seq = seq,
                    captureUptimeUs = uptimeUs,
                    payloadLen = payloadLen,
                )
                assertEquals(28, javaHdr.size)
                assertContentEquals(javaHdr, kotlinHdr, "Java and Kotlin 28B RFR1 headers must match byte-for-byte")

                // Verify both decoders recover identical fields.
                val kDecoded = T2RawFrameClient.decodeHeader(javaHdr)
                assertEquals(1, kDecoded.version)
                assertEquals(T2RawFrameClient.FMT_RGB_888, kDecoded.pixelFormat)
                assertEquals(480, kDecoded.width)
                assertEquals(270, kDecoded.height)
                assertEquals(1, kDecoded.rotation)
                assertEquals(flags, kDecoded.flags)
                assertEquals(seq, kDecoded.seq)
                assertEquals(uptimeUs, kDecoded.captureUptimeUs)
                assertEquals(payloadLen, kDecoded.payloadLen)
                assertTrue(kDecoded.isKey)
                assertTrue(kDecoded.droppedPrev)
                assertFalse(kDecoded.isSecureBlack)

                val jDecoded = decodeHeader.invoke(null, kotlinHdr, 0)
                val hdrCls = jDecoded.javaClass
                assertEquals(480, hdrCls.getField("width").getInt(jDecoded))
                assertEquals(270, hdrCls.getField("height").getInt(jDecoded))
                assertEquals(seq, hdrCls.getField("seq").getLong(jDecoded))
                assertEquals(uptimeUs, hdrCls.getField("captureUptimeUs").getLong(jDecoded))
                assertEquals(payloadLen, hdrCls.getField("payloadLen").getInt(jDecoded))

                // Verify writeFrame zero-alloc scratch output.
                val payload = ByteArray(12) { (it * 19 + 3).toByte() }
                val baos = ByteArrayOutputStream()
                val scratch = ByteArray(28)
                writeFrame.invoke(
                    null, baos, scratch,
                    T2RawFrameClient.FMT_RGB_888, 2, 2, 3,
                    T2RawFrameClient.FLAG_KEY or T2RawFrameClient.FLAG_SECURE_BLACK,
                    99L, 123_456_789L, payload, 0, payload.size,
                )
                val wire = baos.toByteArray()
                assertEquals(28 + 12, wire.size)
                val h2 = T2RawFrameClient.decodeHeader(wire, 0)
                assertEquals(99L, h2.seq)
                assertTrue(h2.isSecureBlack)
                assertContentEquals(payload, wire.copyOfRange(28, 40))
            }
        } finally {
            outDir.deleteRecursively()
        }
    }

    @Test
    fun handshakeAndFragmentedFramesIncludingDroppedAndSecureFlagsAreParsed() = runBlocking {
        val w = 4
        val h = 2
        val rgbPayload = ByteArray(w * h * 3) { (it * 7 + 11).toByte() }
        val grayPayload = ByteArray(w * h) { (it * 13).toByte() }
        val jpegPayload = byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0x01, 0x02, 0xFF.toByte(), 0xD9.toByte())

        val wireFrames = listOf(
            rfr1Packet(T2RawFrameClient.FMT_RGB_888, w, h, 1, T2RawFrameClient.FLAG_KEY, 0L, 10_000L, rgbPayload),
            rfr1Packet(
                T2RawFrameClient.FMT_GRAY_8, w, h, 1,
                T2RawFrameClient.FLAG_KEY or T2RawFrameClient.FLAG_DROPPED_PREV or T2RawFrameClient.FLAG_SECURE_BLACK,
                1L, 43_333L, grayPayload,
            ),
            rfr1Packet(T2RawFrameClient.FMT_JPEG, w, h, 3, T2RawFrameClient.FLAG_KEY, 2L, 76_666L, jpegPayload),
        )

        val server = ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"))
        val serverThread = thread {
            server.use { ss ->
                val sock = ss.accept()
                sock.tcpNoDelay = true
                val reader = BufferedReader(InputStreamReader(sock.getInputStream(), Charsets.UTF_8))
                val hs = reader.readLine()
                assertTrue(hs.contains("\"op\":\"rawframe\""), hs)
                assertTrue(hs.contains("\"token\":\"raw-token\""), hs)
                assertTrue(hs.contains("\"target\":\"main\""), hs)
                val out = DataOutputStream(sock.getOutputStream())
                out.write(
                    ("{\"ok\":true,\"role\":\"rawframe\",\"target\":\"main\",\"width\":4,\"height\":2," +
                        "\"fps\":30,\"pixelFormat\":2,\"format\":\"rgb24\",\"mirrorTier\":\"auto_mirror\"," +
                        "\"displayId\":0,\"displayWidth\":2340,\"displayHeight\":1080,\"rotation\":1}\n").toByteArray(),
                )
                out.flush()
                // Fragment writes into 5-byte chunks to verify partial-read assembly.
                wireFrames.forEach { pkt ->
                    var pos = 0
                    while (pos < pkt.size) {
                        val step = minOf(5, pkt.size - pos)
                        out.write(pkt, pos, step)
                        out.flush()
                        pos += step
                    }
                }
                sock.shutdownOutput()
                runCatching { reader.readLine() }
            }
        }

        try {
            val client = T2RawFrameClient.connect(
                port = server.localPort,
                token = "raw-token",
                target = "main",
                width = w,
                height = h,
                fps = 30,
                format = "rgb24",
            )
            assertEquals("main", client.meta.target)
            assertEquals("auto_mirror", client.meta.mirrorTier)
            assertEquals(2340, client.meta.displayWidth)
            assertEquals(1080, client.meta.displayHeight)
            assertEquals(1, client.meta.rotation)
            assertTrue(client.meta.isLandscape)

            val f0 = assertNotNull(client.readFrame(reuseBuffer = false))
            assertEquals(0L, f0.header.seq)
            assertEquals(T2RawFrameClient.FMT_RGB_888, f0.header.pixelFormat)
            assertFalse(f0.header.droppedPrev)
            assertContentEquals(rgbPayload, f0.copyPayload())

            val f1 = assertNotNull(client.readFrame(reuseBuffer = true))
            assertEquals(1L, f1.header.seq)
            assertTrue(f1.header.droppedPrev)
            assertTrue(f1.header.isSecureBlack)
            assertEquals(grayPayload.size, f1.payloadLength)
            assertContentEquals(grayPayload, f1.copyPayload())

            val f2 = assertNotNull(client.readFrame(reuseBuffer = false))
            assertEquals(2L, f2.header.seq)
            assertEquals(T2RawFrameClient.FMT_JPEG, f2.header.pixelFormat)
            assertEquals(3, f2.header.rotation)
            assertContentEquals(jpegPayload, f2.copyPayload())

            assertNull(client.readFrame(), "Clean EOF returns null")
            client.close()
        } finally {
            server.close()
            serverThread.join(2_000)
        }
    }

    @Test
    fun stalledGrayStreamTimesOutInsteadOfReusingTheLastFrame() = runBlocking {
        val gray = ByteArray(64 * 64) { it.toByte() }
        ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { server ->
            val peer = thread {
                server.accept().use { socket ->
                    val reader = socket.getInputStream().bufferedReader()
                    reader.readLine()
                    val output = socket.getOutputStream()
                    output.write("""{"ok":true,"width":64,"height":64,"pixelFormat":3}""".toByteArray())
                    output.write(10)
                    output.write(rfr1Packet(T2RawFrameClient.FMT_GRAY_8, 64, 64, 0, 1, 1, 1000, gray))
                    output.flush()
                    // Bound the peer too, so removing the client timeout cannot hang this test.
                    socket.soTimeout = 2_000
                    runCatching { reader.readLine() }
                }
            }
            T2RawFrameClient.connect(server.localPort, "tok", format = "gray8", readTimeoutMs = 300).use { client ->
                assertContentEquals(gray, assertNotNull(client.readFrame(reuseBuffer = true)).payload)
                assertFailsWith<SocketTimeoutException> { client.readFrame(reuseBuffer = true) }
            }
            peer.join(2_000)
        }
    }

    @Test
    fun badMagicBadVersionOversizedAndRawSizeMismatchAreRejected() = runBlocking {
        val badMagic = rfr1Packet(T2RawFrameClient.FMT_RGB_888, 2, 2, 0, 1, 0, 0, ByteArray(12)).also {
            it[0] = 'X'.code.toByte()
        }
        val badVersion = rfr1Packet(T2RawFrameClient.FMT_RGB_888, 2, 2, 0, 1, 0, 0, ByteArray(12)).also {
            it[4] = 9
        }
        val oversized = T2RawFrameClient.encodeHeader(
            T2RawFrameClient.FMT_JPEG, 2, 2, 0, 1, 0, 0, T2RawFrameClient.MAX_PAYLOAD_BYTES + 1,
        )
        val rawMismatch = rfr1Packet(T2RawFrameClient.FMT_RGB_888, 4, 4, 0, 1, 0, 0, ByteArray(10))

        for (bad in listOf(badMagic, badVersion, oversized, rawMismatch)) {
            val server = ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"))
            val serverThread = thread {
                server.use { ss ->
                    val sock = ss.accept()
                    val reader = BufferedReader(InputStreamReader(sock.getInputStream(), Charsets.UTF_8))
                    reader.readLine()
                    val out = DataOutputStream(sock.getOutputStream())
                    out.write(
                        ("{\"ok\":true,\"role\":\"rawframe\",\"target\":\"main\",\"width\":2,\"height\":2," +
                            "\"fps\":30,\"pixelFormat\":2,\"format\":\"rgb24\",\"mirrorTier\":\"auto_mirror\"," +
                            "\"displayId\":0,\"displayWidth\":1600,\"displayHeight\":720,\"rotation\":1}\n").toByteArray(),
                    )
                    out.flush()
                    out.write(bad)
                    out.flush()
                    Thread.sleep(300)
                }
            }
            try {
                val client = T2RawFrameClient.connect(server.localPort, "tok")
                assertFailsWith<T2RawFrameClient.T2RawFrameException> { client.readFrame() }
                client.close()
            } finally {
                server.close()
                serverThread.join(2_000)
            }
        }
    }

    @Test
    fun waitForLandscapeRetriesUntilLandscapeAndTimesOutWhenPortrait() = runBlocking {
        // Case 1: portrait twice, then landscape on 3rd ping.
        val pingCount = AtomicInteger(0)
        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val serverThread = thread {
            server.use { ss ->
                val sock = ss.accept()
                val reader = BufferedReader(InputStreamReader(sock.getInputStream(), Charsets.UTF_8))
                val out = DataOutputStream(sock.getOutputStream())
                val authLine = reader.readLine()
                assertTrue(authLine.contains("\"op\":\"auth\""), authLine)
                out.write("{\"id\":1,\"ok\":true,\"displayId\":5}\n".toByteArray())
                out.flush()
                while (true) {
                    val line = reader.readLine() ?: break
                    assertTrue(line.contains("\"op\":\"ping\""), line)
                    val n = pingCount.incrementAndGet()
                    val (dw, dh, rot) = if (n < 3) Triple(1080, 2340, 0) else Triple(2340, 1080, 1)
                    out.write(
                        ("{\"id\":${n + 1},\"ok\":true,\"displayId\":5,\"width\":1080,\"height\":2340," +
                            "\"displayWidth\":$dw,\"displayHeight\":$dh,\"rotation\":$rot}\n").toByteArray(),
                    )
                    out.flush()
                }
            }
        }
        try {
            val geom = T2RawFrameClient.waitForLandscape(
                port = server.localPort,
                token = "tok",
                target = "main",
                timeoutMs = 3_000L,
                retryIntervalMs = 20L,
            )
            assertEquals(0, geom.displayId)
            assertEquals(2340, geom.displayWidth)
            assertEquals(1080, geom.displayHeight)
            assertEquals(1, geom.rotation)
            assertEquals(3, pingCount.get())
        } finally {
            server.close()
            serverThread.join(2_000)
        }

        // Case 2: connect(requireLandscape=true) times out when daemon stays portrait.
        val portraitServer = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val portraitAttempts = AtomicInteger(0)
        val portraitThread = thread {
            portraitServer.use { ss ->
                while (!ss.isClosed) {
                    val sock = runCatching { ss.accept() }.getOrNull() ?: break
                    thread {
                        sock.use { s ->
                            val r = BufferedReader(InputStreamReader(s.getInputStream(), Charsets.UTF_8))
                            r.readLine()
                            portraitAttempts.incrementAndGet()
                            val o = DataOutputStream(s.getOutputStream())
                            o.write(
                                ("{\"ok\":true,\"role\":\"rawframe\",\"target\":\"main\",\"width\":480,\"height\":270," +
                                    "\"fps\":30,\"pixelFormat\":2,\"format\":\"rgb24\",\"mirrorTier\":\"auto_mirror\"," +
                                    "\"displayId\":0,\"displayWidth\":1080,\"displayHeight\":2340,\"rotation\":0}\n")
                                    .toByteArray(),
                            )
                            o.flush()
                        }
                    }
                }
            }
        }
        try {
            val err = assertFailsWith<T2RawFrameClient.T2RawFrameException> {
                T2RawFrameClient.connect(
                    port = portraitServer.localPort,
                    token = "tok",
                    requireLandscape = true,
                    landscapeTimeoutMs = 120L,
                    landscapeRetryIntervalMs = 25L,
                )
            }
            assertEquals("LANDSCAPE_TIMEOUT", err.code)
            assertTrue(portraitAttempts.get() >= 2, "Expected retries before timeout, got ${portraitAttempts.get()}")
        } finally {
            portraitServer.close()
            portraitThread.join(2_000)
        }
    }

    private fun rfr1Packet(
        pixelFormat: Int,
        width: Int,
        height: Int,
        rotation: Int,
        flags: Int,
        seq: Long,
        captureUptimeUs: Long,
        payload: ByteArray,
    ): ByteArray {
        val hdr = T2RawFrameClient.encodeHeader(
            pixelFormat, width, height, rotation, flags, seq, captureUptimeUs, payload.size,
        )
        return hdr + payload
    }

    private fun resolveT2DaemonSrcDir(): File {
        val candidates = listOf(
            File("../t2-daemon/src/riffet/t2"),
            File("apps/mobile/t2-daemon/src/riffet/t2"),
        )
        return candidates.firstOrNull { it.isDirectory }
            ?: error("Unable to locate t2-daemon Java sources from cwd=${File(".").absolutePath}")
    }
}
