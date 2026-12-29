package riffet.mobile.t2.wireless

import kotlinx.coroutines.runBlocking
import java.io.BufferedReader
import java.io.DataOutputStream
import java.io.File
import java.io.InputStreamReader
import java.lang.reflect.Proxy
import java.net.InetAddress
import java.net.ServerSocket
import java.net.URLClassLoader
import java.nio.file.Files
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import javax.tools.ToolProvider
import kotlin.concurrent.thread
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class T2MtInputClientTest {

    private data class CapturedEvent(
        val displayId: Int,
        val downTime: Long,
        val eventTime: Long,
        val action: Int,
        val pointerCount: Int,
        val pointerIds: IntArray,
        val xs: FloatArray,
        val ys: FloatArray,
        val pressures: FloatArray,
    )

    @Test
    fun javaMultiTouchStateMachineCoversTenSlotsBatchWatchdogIsolationAndLegacySinglePointer() {
        val compiler = requireNotNull(ToolProvider.getSystemJavaCompiler()) {
            "JDK compiler required for pure-Java MultiTouchStateMachine verification"
        }
        val t2SrcDir = resolveT2DaemonSrcDir()
        val miniJsonSrc = File(t2SrcDir, "MiniJson.java")
        val smSrc = File(t2SrcDir, "MultiTouchStateMachine.java")
        assertTrue(miniJsonSrc.isFile && smSrc.isFile)

        val outDir = Files.createTempDirectory("riffet-mt-jvmtest-").toFile()
        try {
            val rc = compiler.run(
                null, null, null,
                "-d", outDir.absolutePath,
                miniJsonSrc.absolutePath,
                smSrc.absolutePath,
            )
            assertEquals(0, rc, "MultiTouchStateMachine.java must compile with zero Android SDK dependencies")

            URLClassLoader(arrayOf(outDir.toURI().toURL())).use { loader ->
                val smCls = loader.loadClass("riffet.t2.MultiTouchStateMachine")
                val clockCls = loader.loadClass("riffet.t2.MultiTouchStateMachine\$Clock")
                val sinkCls = loader.loadClass("riffet.t2.MultiTouchStateMachine\$EventSink")
                val batchOpCls = loader.loadClass("riffet.t2.MultiTouchStateMachine\$BatchOp")

                val actionDown = smCls.getField("ACTION_DOWN").getInt(null)
                val actionUp = smCls.getField("ACTION_UP").getInt(null)
                val actionMove = smCls.getField("ACTION_MOVE").getInt(null)
                val actionCancel = smCls.getField("ACTION_CANCEL").getInt(null)
                val actionPointerDown = smCls.getField("ACTION_POINTER_DOWN").getInt(null)
                val actionPointerUp = smCls.getField("ACTION_POINTER_UP").getInt(null)
                val shift = smCls.getField("ACTION_POINTER_INDEX_SHIFT").getInt(null)
                val batchDown = smCls.getField("BATCH_DOWN").getInt(null)
                val batchMove = smCls.getField("BATCH_MOVE").getInt(null)
                val batchUp = smCls.getField("BATCH_UP").getInt(null)

                val nowMs = AtomicLong(1_000L)
                val events = mutableListOf<CapturedEvent>()
                var rejectCancel = false
                val clock = Proxy.newProxyInstance(loader, arrayOf(clockCls)) { _, _, _ -> nowMs.get() }
                val sink = Proxy.newProxyInstance(loader, arrayOf(sinkCls)) { _, _, args ->
                    val count = args[4] as Int
                    events += CapturedEvent(
                        displayId = args[0] as Int,
                        downTime = args[1] as Long,
                        eventTime = args[2] as Long,
                        action = args[3] as Int,
                        pointerCount = count,
                        pointerIds = (args[5] as IntArray).copyOf(count),
                        xs = (args[6] as FloatArray).copyOf(count),
                        ys = (args[7] as FloatArray).copyOf(count),
                        pressures = (args[8] as FloatArray).copyOf(count),
                    )
                    !rejectCancel || args[3] != actionCancel
                }

                val ctor = smCls.getConstructor(
                    Int::class.javaPrimitiveType,
                    Long::class.javaPrimitiveType,
                    clockCls,
                    sinkCls,
                )
                val batchCtor = batchOpCls.getConstructor(
                    Int::class.javaPrimitiveType,
                    Int::class.javaPrimitiveType,
                    Float::class.javaPrimitiveType,
                    Float::class.javaPrimitiveType,
                    Boolean::class.javaPrimitiveType,
                )
                val mDown = smCls.getMethod("down", Int::class.javaPrimitiveType, Float::class.javaPrimitiveType, Float::class.javaPrimitiveType)
                val mMove = smCls.getMethod("move", Int::class.javaPrimitiveType, Float::class.javaPrimitiveType, Float::class.javaPrimitiveType)
                val mUp = smCls.getMethod("up", Int::class.javaPrimitiveType)
                val mUpXY = smCls.getMethod("up", Int::class.javaPrimitiveType, Float::class.javaPrimitiveType, Float::class.javaPrimitiveType)
                val mBatch = smCls.getMethod("batch", List::class.java)
                val mReleaseAll = smCls.getMethod("releaseAll", Boolean::class.javaPrimitiveType)
                val mCheckLease = smCls.getMethod("checkLeaseOnce")
                val mActiveCount = smCls.getMethod("getActiveCount")
                val mIgnoredMoves = smCls.getMethod("getIgnoredMoves")
                val mWatchdogReleases = smCls.getMethod("getWatchdogReleases")
                val mExecLine = smCls.getMethod(
                    "executeLine",
                    String::class.java,
                    Int::class.javaPrimitiveType,
                    Int::class.javaPrimitiveType,
                    Int::class.javaPrimitiveType,
                )

                val sm = ctor.newInstance(0, 500L, clock, sink)

                // 1. Out-of-order 10-slot DOWN and UP index verification.
                val orderDown = intArrayOf(7, 2, 9, 0, 5, 1, 8, 3, 6, 4)
                val activeSet = sortedSetOf<Int>()
                for ((idx, slot) in orderDown.withIndex()) {
                    nowMs.addAndGet(5L)
                    assertTrue(mDown.invoke(sm, slot, slot * 100f, slot * 50f) as Boolean)
                    activeSet += slot
                    val ev = events.last()
                    assertEquals(0, ev.displayId)
                    assertEquals(1_005L, ev.downTime, "All 10 fingers share gestureDownTime")
                    assertEquals(activeSet.size, ev.pointerCount)
                    assertContentEquals(activeSet.toIntArray(), ev.pointerIds)
                    val expectedSortedIdx = activeSet.indexOf(slot)
                    if (idx == 0) {
                        assertEquals(actionDown, ev.action)
                    } else {
                        assertEquals(actionPointerDown or (expectedSortedIdx shl shift), ev.action)
                    }
                    assertTrue(ev.pressures.all { it == 1.0f })
                }
                assertEquals(10, mActiveCount.invoke(sm))

                // Out-of-order 10-slot UP: non-last lifts emit ACTION_POINTER_UP with ALL k pointers
                // and lifting slot pressure=0.0f BEFORE removing the slot.
                val orderUp = intArrayOf(0, 9, 5, 2, 8, 3, 7, 1, 6, 4)
                for (slot in orderUp) {
                    nowMs.addAndGet(5L)
                    val expectedSortedIdx = activeSet.indexOf(slot)
                    val countBefore = activeSet.size
                    assertTrue(mUp.invoke(sm, slot) as Boolean)
                    val ev = events.last()
                    assertEquals(countBefore, ev.pointerCount)
                    assertContentEquals(activeSet.toIntArray(), ev.pointerIds)
                    if (countBefore == 1) {
                        assertEquals(actionUp, ev.action)
                    } else {
                        assertEquals(actionPointerUp or (expectedSortedIdx shl shift), ev.action)
                    }
                    for (p in 0 until ev.pointerCount) {
                        val expectedPressure = if (ev.pointerIds[p] == slot) 0.0f else 1.0f
                        assertEquals(expectedPressure, ev.pressures[p])
                    }
                    activeSet.remove(slot)
                }
                assertEquals(0, mActiveCount.invoke(sm))

                // 2. BATCH coalescing: multiple MOVEs + idempotent DOWN on active slot -> ONE ACTION_MOVE.
                events.clear()
                nowMs.set(2_000L)
                mDown.invoke(sm, 0, 100f, 100f)
                mDown.invoke(sm, 1, 500f, 500f)
                events.clear()
                nowMs.set(2_016L)
                val ops = listOf(
                    batchCtor.newInstance(batchMove, 0, 110f, 120f, true),
                    batchCtor.newInstance(batchMove, 1, 510f, 520f, true),
                    batchCtor.newInstance(batchDown, 0, 115f, 125f, true), // idempotent downgrade -> coalesced MOVE
                    batchCtor.newInstance(batchDown, 2, 800f, 400f, true), // flushes pending MOVE first, then POINTER_DOWN
                    batchCtor.newInstance(batchMove, 2, 810f, 410f, true),
                    batchCtor.newInstance(batchUp, 1, 0f, 0f, false),      // flushes pending MOVE first, then POINTER_UP
                )
                assertTrue(mBatch.invoke(sm, ops) as Boolean)
                assertEquals(4, events.size, "Expected MOVE, POINTER_DOWN(2), MOVE, POINTER_UP(1)")
                assertEquals(actionMove, events[0].action)
                assertContentEquals(intArrayOf(0, 1), events[0].pointerIds)
                assertEquals(115f, events[0].xs[0])
                assertEquals(510f, events[0].xs[1])
                assertEquals(actionPointerDown or (2 shl shift), events[1].action)
                assertEquals(actionMove, events[2].action)
                assertEquals(810f, events[2].xs[2])
                assertEquals(actionPointerUp or (1 shl shift), events[3].action)

                // 3. 500ms lease watchdog boundary check.
                events.clear()
                nowMs.set(2_516L) // dt == 500ms -> still within lease
                assertFalse(mCheckLease.invoke(sm) as Boolean)
                assertEquals(2, mActiveCount.invoke(sm))
                nowMs.set(2_517L) // dt == 501ms -> expired!
                assertTrue(mCheckLease.invoke(sm) as Boolean)
                assertEquals(0, mActiveCount.invoke(sm))
                assertEquals(1L, mWatchdogReleases.invoke(sm))
                assertEquals(2, events.size) // high slot 2 POINTER_UP then slot 0 UP
                assertEquals(actionPointerUp or (1 shl shift), events[0].action)
                assertEquals(actionUp, events[1].action)

                // 4. Legacy single-finger compatibility (slot 0) + ACTION_CANCEL + displayId isolation.
                events.clear()
                val smVirtual = ctor.newInstance(7, 500L, clock, sink)
                nowMs.set(3_000L)
                assertTrue(mMove.invoke(sm, 0, 50f, 50f) as Boolean) // inactive move ignored
                assertEquals(1L, mIgnoredMoves.invoke(sm))
                assertTrue(events.isEmpty())

                assertTrue(mDown.invoke(sm, 0, 200f, 300f) as Boolean)
                assertTrue(mDown.invoke(smVirtual, 0, 400f, 500f) as Boolean)
                assertEquals(1, mActiveCount.invoke(sm))
                assertEquals(1, mActiveCount.invoke(smVirtual))
                assertEquals(0, events[0].displayId)
                assertEquals(7, events[1].displayId)

                assertTrue(mUpXY.invoke(sm, 0, 220f, 310f) as Boolean)
                assertEquals(actionUp, events[2].action)
                assertEquals(220f, events[2].xs[0])
                assertEquals(1, mActiveCount.invoke(smVirtual), "Display 7 remains unaffected")

                assertTrue(mReleaseAll.invoke(smVirtual, true) as Boolean)
                assertEquals(actionCancel, events.last().action)
                assertEquals(7, events.last().displayId)
                assertEquals(0.0f, events.last().pressures[0])
                assertEquals(0, mActiveCount.invoke(smVirtual))

                // 5. executeLine text & NDJSON with coordScale=999 & coordScale=10000.
                events.clear()
                nowMs.set(4_000L)
                assertNull(mExecLine.invoke(sm, "DOWN 0 999 500", 1000, 1000, 999))
                assertEquals(999f, events.last().xs[0], 0.01f)
                assertNull(mExecLine.invoke(sm, """{"op":"batch","ops":[["M",0,5000,5000],["D",1,10000,0]]}""", 2001, 1001, 10000))
                assertEquals(1000f, events[events.size - 2].xs[0], 0.01f)
                assertEquals(2000f, events.last().xs[1], 0.01f)
                val pong = mExecLine.invoke(sm, "PING 42", 2001, 1001, 0) as String
                assertEquals("PONG 42 4000", pong)
                val statsJson = mExecLine.invoke(sm, "STATS", 2001, 1001, 0) as String
                assertTrue(statsJson.contains("\"activeSlots\":2"), statsJson)
                assertEquals("BYE", mExecLine.invoke(sm, "QUIT", 2001, 1001, 0))
                assertEquals(0, mActiveCount.invoke(sm))

                // A new socket may begin as soon as FINISH is acknowledged. Delayed cleanup
                // and buffered commands from the old socket cannot release the new gesture.
                val begin = smCls.getMethod("beginInput", Any::class.java, Long::class.javaPrimitiveType)
                val end = smCls.getMethod("endInput", Any::class.java, Boolean::class.javaPrimitiveType)
                val line = smCls.getMethod(
                    "inputLine", Any::class.java, String::class.java, Integer.TYPE, Integer.TYPE, Integer.TYPE,
                )
                fun send(owner: Any, text: String) = line.invoke(sm, owner, text, 2001, 1001, 0)
                val old = Any()
                val next = Any()
                assertEquals(true, begin.invoke(sm, old, 500L))
                assertNull(send(old, "DOWN 0 10 10"))
                assertEquals(false, begin.invoke(sm, next, 100L))
                assertEquals("RELEASED 1", send(old, "FINISH CANCEL"))
                assertEquals(actionCancel, events.last().action)
                assertEquals(true, begin.invoke(sm, next, 500L))
                assertNull(send(next, "DOWN 0 20 20"))
                assertEquals("ERR NOT_OWNER", send(old, "RELEASE_ALL"))
                assertEquals(-1, end.invoke(sm, old, true))
                assertEquals(1, mActiveCount.invoke(sm))
                assertEquals(actionDown, events.last().action)
                rejectCancel = true
                assertEquals("ERR RELEASE_FAILED", send(next, "FINISH CANCEL"))
                assertEquals(true, begin.invoke(sm, Any(), 500L))
            }
        } finally {
            outDir.deleteRecursively()
        }
    }

    @Test
    fun clientHandshakeCommandsBatchPingStatsAutoHeartbeatAndFinish() = runBlocking {
        val server = ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"))
        val received = CopyOnWriteArrayList<String>()
        val releaseLatch = CountDownLatch(1)
        val hbLatch = CountDownLatch(2)

        val serverThread = thread {
            server.use { ss ->
                val sock = ss.accept()
                val reader = BufferedReader(InputStreamReader(sock.getInputStream(), Charsets.UTF_8))
                val out = DataOutputStream(sock.getOutputStream())
                val hs = reader.readLine()
                assertTrue(hs.contains("\"op\":\"mt_input\""), hs)
                assertTrue(hs.contains("\"token\":\"mt-token\""), hs)
                assertTrue(hs.contains("\"target\":\"main\""), hs)
                assertTrue(hs.contains("\"leaseMs\":200"), hs)
                out.write(
                    ("{\"ok\":true,\"role\":\"mt_input\",\"target\":\"main\",\"displayId\":0," +
                        "\"width\":2340,\"height\":1080,\"displayWidth\":2340,\"displayHeight\":1080," +
                        "\"rotation\":1,\"leaseMs\":200,\"maxSlots\":10,\"coordScale\":0,\"finishAckV1\":true}\n").toByteArray(),
                )
                out.flush()
                while (true) {
                    val line = reader.readLine() ?: break
                    received += line
                    when {
                        line.startsWith("PING ") -> {
                            val seq = line.substringAfter("PING ").trim()
                            out.write("PONG $seq 98765\n".toByteArray())
                            out.flush()
                        }
                        line == "STATS" -> {
                            out.write(
                                ("{\"ok\":true,\"displayId\":0,\"activeSlots\":2,\"injectedEvents\":7," +
                                    "\"ignoredMoves\":0,\"watchdogReleases\":0,\"invalidOps\":0," +
                                    "\"leaseMs\":200,\"uptimeMs\":98800}\n").toByteArray(),
                            )
                            out.flush()
                        }
                        line == "HB" -> hbLatch.countDown()
                        line == "FINISH CANCEL" -> {
                            out.write("RELEASED 2\n".toByteArray())
                            out.flush()
                        }
                    }
                }
                releaseLatch.countDown()
            }
        }

        try {
            val client = T2MtInputClient.connect(
                port = server.localPort,
                token = "mt-token",
                target = "main",
                leaseMs = 200L,
                coordScale = 0,
                autoHeartbeat = true,
            )
            assertEquals(0, client.meta.displayId)
            assertEquals(2340, client.meta.displayWidth)
            assertEquals(1080, client.meta.displayHeight)
            assertEquals(1, client.meta.rotation)
            assertEquals(200L, client.meta.leaseMs)
            assertEquals(10, client.meta.maxSlots)
            assertTrue(client.meta.isLandscape)

            client.down(0, 320f, 840.5f)
            client.move(0, 360f, 820f)
            client.batch(
                listOf(
                    MtBatchOp.move(0, 380f, 800f),
                    MtBatchOp.down(1, 1980f, 860f),
                    MtBatchOp.up(1),
                ),
            )
            client.up(0)

            val pong = client.ping(77L)
            assertEquals(77L, pong.seq)
            assertEquals(98765L, pong.uptimeMs)

            val stats = client.stats()
            assertEquals(2, stats.activeSlots)
            assertEquals(7L, stats.injectedEvents)
            assertEquals(200L, stats.leaseMs)

            // Verify auto-heartbeat fires while connected (200ms * 0.4 = 80ms period).
            assertTrue(hbLatch.await(1_500, TimeUnit.MILLISECONDS), "Auto-heartbeat should send HB frames")

            // Out-of-range slot rejected before writing.
            assertFailsWith<IllegalArgumentException> { client.down(10, 0f, 0f) }
            assertFailsWith<IllegalArgumentException> { client.up(-1) }

            assertEquals(2, client.finish())
            client.close()
            assertTrue(releaseLatch.await(2, TimeUnit.SECONDS), "finish must close the connection")

            assertTrue(received.contains("DOWN 0 320 840.50"), received.toString())
            assertTrue(received.contains("MOVE 0 360 820"), received.toString())
            assertTrue(received.contains("BATCH 3 M 0 380 800 D 1 1980 860 U 1"), received.toString())
            assertTrue(received.contains("UP 0"), received.toString())
            assertEquals("FINISH CANCEL", received.last())
            assertFalse(received.contains("RELEASE_ALL"), received.toString())
        } finally {
            server.close()
            serverThread.join(2_000)
        }
    }

    @Test
    fun releaseFailureIsNotAcknowledgedAndCloseSendsNothingMore() = runBlocking {
        ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { server ->
            val lines = CopyOnWriteArrayList<String>()
            val peer = thread {
                server.accept().use { socket ->
                    val reader = socket.getInputStream().bufferedReader()
                    reader.readLine()
                    val writer = socket.getOutputStream().bufferedWriter()
                    writer.write("{\"ok\":true,\"finishAckV1\":true,\"displayWidth\":100,\"displayHeight\":100}\n")
                    writer.flush()
                    lines += reader.readLine()
                    writer.write("ERR RELEASE_FAILED\n")
                    writer.flush()
                    reader.forEachLine { lines += it }
                }
            }
            T2MtInputClient.connect(server.localPort, "tok").use { client ->
                val failure = assertFailsWith<T2MtInputClient.T2MtInputException> { client.finish(cancel = false) }
                assertEquals("T2_MT_RELEASE_FAILED", failure.code)
                assertFalse(client.isOpen)
            }
            peer.join(2_000)
            assertEquals(listOf("FINISH UP"), lines.toList())
        }
    }

    @Test
    fun requireLandscapeRetriesAndRejectedHandshakeThrows() = runBlocking {
        val attempts = AtomicInteger(0)
        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val serverThread = thread {
            server.use { ss ->
                while (!ss.isClosed) {
                    val sock = runCatching { ss.accept() }.getOrNull() ?: break
                    thread {
                        sock.use { s ->
                            val r = BufferedReader(InputStreamReader(s.getInputStream(), Charsets.UTF_8))
                            val hs = r.readLine() ?: return@use
                            val o = DataOutputStream(s.getOutputStream())
                            if (hs.contains("\"token\":\"bad\"")) {
                                o.write("{\"ok\":false,\"code\":\"UNAUTHORIZED\",\"message\":\"bad token\"}\n".toByteArray())
                                o.flush()
                                return@use
                            }
                            val n = attempts.incrementAndGet()
                            val (w, h, rot) = if (n < 3) Triple(1080, 2340, 0) else Triple(2340, 1080, 1)
                            o.write(
                                ("{\"ok\":true,\"role\":\"mt_input\",\"target\":\"main\",\"displayId\":0," +
                                    "\"width\":$w,\"height\":$h,\"displayWidth\":$w,\"displayHeight\":$h," +
                                    "\"rotation\":$rot,\"leaseMs\":500,\"maxSlots\":10,\"coordScale\":0}\n").toByteArray(),
                            )
                            o.flush()
                            runCatching { r.readLine() }
                        }
                    }
                }
            }
        }

        try {
            val authErr = assertFailsWith<T2MtInputClient.T2MtInputException> {
                T2MtInputClient.connect(server.localPort, "bad")
            }
            assertEquals("UNAUTHORIZED", authErr.code)

            val client = T2MtInputClient.connect(
                port = server.localPort,
                token = "good",
                requireLandscape = true,
                landscapeTimeoutMs = 3_000L,
                landscapeRetryIntervalMs = 20L,
            )
            assertTrue(client.meta.isLandscape)
            assertEquals(3, attempts.get())
            client.close()
        } finally {
            server.close()
            serverThread.join(2_000)
        }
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
