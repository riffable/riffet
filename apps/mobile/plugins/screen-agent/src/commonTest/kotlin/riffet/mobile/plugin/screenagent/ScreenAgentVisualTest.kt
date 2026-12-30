package riffet.mobile.plugin.screenagent

import riffet.mobile.plugin.ActuatorOp
import riffet.mobile.plugin.CapturedFrame
import riffet.mobile.plugin.GrayFrame
import riffet.mobile.plugin.PluginCallContext
import riffet.mobile.plugin.PluginCallResult
import riffet.mobile.plugin.PointNorm
import riffet.mobile.plugin.RectNorm
import riffet.mobile.plugin.SafetyVerdict
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.coroutines.async
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.double
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class ScreenAgentVisualTest {
    @Test
    fun touchGatesSampleTheMirroredDisplayWithoutItsSideBars() {
        val frame = GrayFrame(6, 2, ByteArray(12) { if (it % 6 in 2..3) 100 else 0 }, timestampMs = 1)
        val edge = RectNorm(0, 0, 100, 999)
        assertEquals(0.0, VisualRoiLuma.mean(frame, edge))
        assertEquals(100.0, VisualRoiLuma.mean(frame, edge, 1080, 1080))
        assertEquals(100.0, VisualRoiLuma.mean(frame, RectNorm.FULL, 1080, 1080))
    }

    private val json = Json { ignoreUnknownKeys = true }

    private fun args(raw: String): JsonObject = json.parseToJsonElement(raw).jsonObject

    private fun ctx(
        op: String,
        args: JsonObject,
        sessionId: String = "sess-1",
        uploads: MutableList<UploadedFile> = mutableListOf(),
    ): PluginCallContext = PluginCallContext(
        callId = "call-1",
        sessionId = sessionId,
        op = op,
        args = args,
        deadlineEpochMs = Long.MAX_VALUE,
    ) { name, mimeType, bytes, width, height ->
        uploads += UploadedFile(name, mimeType, bytes, width, height)
        "file-${uploads.size}"
    }

    private suspend fun activated(): Pair<ScreenAgentPlugin, FakeMobilePluginHost> {
        val host = FakeMobilePluginHost()
        val plugin = ScreenAgentPlugin()
        plugin.onActivate(host)
        return plugin to host
    }

    private fun PluginCallResult.data(): JsonObject = assertIs<PluginCallResult.Ok>(this).data
    private fun PluginCallResult.errorCode(): String = assertIs<PluginCallResult.Error>(this).code

    private fun lumaFrame(
        width: Int = 32,
        height: Int = 18,
        fill: Int = 10,
        seed: Int = 0,
    ): CapturedFrame {
        val luma = ByteArray(width * height) { fill.toByte() }
        return CapturedFrame(
            jpegBytes = byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0xE0.toByte(), seed.toByte()),
            width = width,
            height = height,
            luma = GrayFrame(width, height, luma, timestampMs = 1_700_000_000_000L + seed),
            timestampMs = 1_700_000_000_000L + seed,
        )
    }

    private fun changedRegionFrame(
        width: Int = 32,
        height: Int = 18,
        bg: Int = 0,
        fg: Int = 255,
        x0: Int = 0,
        y0: Int = 0,
        x1: Int = width - 1,
        y1: Int = height - 1,
    ): CapturedFrame {
        val luma = ByteArray(width * height) { bg.toByte() }
        for (y in y0..y1) for (x in x0..x1) luma[y * width + x] = fg.toByte()
        return CapturedFrame(
            jpegBytes = byteArrayOf(0xFF.toByte(), 0xD8.toByte()),
            width = width,
            height = height,
            luma = GrayFrame(width, height, luma, timestampMs = 1_700_000_001_000L),
            timestampMs = 1_700_000_001_000L,
        )
    }

    // -- capture_frame -----------------------------------------------------------------------

    @Test
    fun `capture_frame captures stores session baseline and uploads jpeg`() = runTest {
        val (plugin, host) = activated()
        host.vision.frame = lumaFrame(fill = 120)
        val uploads = mutableListOf<UploadedFile>()

        val result = plugin.onRemoteCall(ctx("capture_frame", args("""{"maxEdge":512}"""), uploads = uploads))
        val d = result.data()

        assertEquals("file-1", d["fileId"]!!.jsonPrimitive.content)
        assertEquals(32, d["width"]!!.jsonPrimitive.content.toInt())
        assertEquals(18, d["height"]!!.jsonPrimitive.content.toInt())
        assertEquals(TEST_PACKAGE, d["packageName"]!!.jsonPrimitive.content)
        assertEquals(TEST_ACTIVITY, d["activityName"]!!.jsonPrimitive.content)
        assertEquals(1_700_000_000_000L, d["timestampMs"]!!.jsonPrimitive.content.toLong())
        assertEquals(512, host.vision.captures.single())
        assertEquals(1, uploads.size)
        assertEquals("image/jpeg", uploads.single().mimeType)

        val status = plugin.onRemoteCall(ctx("status", args("{}"))).data()
        assertTrue(status["hasBaseline"]!!.jsonPrimitive.content.toBoolean())
    }

    @Test
    fun `capture_frame clamps maxEdge and defaults to 1024`() = runTest {
        val (plugin, host) = activated()
        plugin.onRemoteCall(ctx("capture_frame", args("""{"maxEdge":99999}""")))
        assertEquals(4096, host.vision.captures.last())
        plugin.onRemoteCall(ctx("capture_frame", args("{}")))
        assertEquals(1024, host.vision.captures.last())
    }

    @Test
    fun `capture_frame is blocked before capture when safety denies`() = runTest {
        val (plugin, host) = activated()
        host.safety.forcedVerdict = SafetyVerdict.deny("DEVICE_NOT_ALLOWED", "blocked")

        val result = plugin.onRemoteCall(ctx("capture_frame", args("{}")))
        assertEquals("DEVICE_NOT_ALLOWED", result.errorCode())
        assertTrue(host.vision.captures.isEmpty())
    }

    @Test
    fun `capture_frame hands off payment surfaces`() = runTest {
        val (plugin, host) = activated()
        host.safety.forcedVerdict = SafetyVerdict.handoff("payment")

        val result = plugin.onRemoteCall(ctx("capture_frame", args("{}")))
        assertEquals("DEVICE_HANDOFF_REQUIRED", result.errorCode())
        assertTrue(host.vision.captures.isEmpty())
    }

    @Test
    fun `act_if_unchanged uses the original session frame once`() = runTest {
        val (plugin, host) = activated()
        host.vision.frame = lumaFrame()
        val frameId = plugin.onRemoteCall(ctx("capture_frame", args("{}"))).data()
            .getValue("frameId").jsonPrimitive.content
        assertEquals(16, frameId.length)
        val action = args("""{"frameId":"$frameId","gestures":[{"type":"tap","point":{"x":100,"y":200}}]}""")

        val other = plugin.onRemoteCall(ctx("act_if_unchanged", action, sessionId = "sess-2"))
        assertEquals("FRAME_UNKNOWN", other.errorCode())
        assertTrue(host.actuator.ops.isEmpty())

        plugin.onRemoteCall(ctx("act_if_unchanged", action)).data()
        val tap = assertIs<ActuatorOp.TapPoint>(host.actuator.ops.single())
        assertEquals(PointNorm(100, 200), tap.point)
        val dispatchedFrame = assertNotNull(tap.frame)

        val repeated = plugin.onRemoteCall(ctx("act_if_unchanged", action))
        assertEquals("FRAME_CONSUMED", repeated.errorCode())
        assertEquals(1, host.actuator.ops.size)

        // The same check also runs at the Android input boundary after reading overlay texts.
        plugin.revoke()
        plugin.onActivate(host)
        assertEquals(ScreenAgentErrors.NOT_ALLOWED, dispatchedFrame.rejection(host.signals.activePlace())?.code)
    }

    private fun oneTap(id: String, age: Long = 30_000L, timeout: Long = 2000L) = ctx(
        "act_and_observe",
        args("""{"frameId":"$id","gestures":[{"type":"tap","point":[100,200]}],
                 "roi":[0,0,300,300],"changeRoi":[600,600,999,999],"maxFrameAgeMs":$age,"timeoutMs":$timeout}"""),
    )

    @Test
    fun `post action waits for the requested area relative to the verified frame and returns a usable image once`() = runTest {
        val (plugin, host) = activated()
        host.vision.frame = lumaFrame(fill = 0)
        val id = plugin.onRemoteCall(ctx("capture_frame", args("{}"))).data().getValue("frameId").jsonPrimitive.content
        // The observed area changed during deliberation. Only changes after dispatch count.
        val justBefore = changedRegionFrame(x0 = 16, y0 = 9)
        // An unavailable screenshot sample after dispatch must not erase the successful tap.
        host.vision.captureQueue.addAll(listOf(justBefore, justBefore, null, host.vision.frame))
        val action = oneTap(id)
        val result = plugin.onRemoteCall(action).data()
        assertEquals("1", result.getValue("executed").jsonPrimitive.content)
        assertEquals("true", result.getValue("changed").jsonPrimitive.content)
        assertEquals("false", result.getValue("timedOut").jsonPrimitive.content)
        assertEquals(5, host.vision.captures.size)
        assertNotNull(result["fileId"])
        val nextId = result.getValue("frameId").jsonPrimitive.content
        assertTrue(nextId != id)
        assertEquals("FRAME_CONSUMED", plugin.onRemoteCall(action).errorCode())
        assertEquals(1, host.actuator.ops.size)
        val timeout = plugin.onRemoteCall(oneTap(nextId, timeout = 100)).data()
        assertEquals("true", timeout.getValue("timedOut").jsonPrimitive.content)
        assertEquals("false", timeout.getValue("changed").jsonPrimitive.content)
        assertNotNull(timeout["frameId"])
        assertEquals(2, host.actuator.ops.size)
    }

    @Test
    fun `visual tap notices a small changed button only inside the requested readback area`() = runTest {
        val (plugin, host) = activated()
        host.actuator.supportsGuardedTargets = true
        suspend fun tap(area: String): JsonObject {
            host.vision.frame = lumaFrame(width = 72, height = 160, fill = 0)
            val id = plugin.onRemoteCall(ctx("capture_frame", args("{}"))).data().getValue("frameId").jsonPrimitive.content
            host.actuator.onPerform = {
                host.vision.frame = changedRegionFrame(72, 160, x0 = 35, x1 = 37, y0 = 79, y1 = 81)
            }
            return plugin.onRemoteCall(ctx("round_if_unchanged", args(
                """{"frameId":"$id","visualPackage":"$TEST_PACKAGE","visualRegion":[0,100,999,850],
                    "pageLabel":"Practice","roundLabel":"#3","changeRoi":$area,"timeoutMs":500,
                    "gestures":[{"type":"tap","point":[500,500]}]}""",
            ))).data()
        }
        val result = tap("[0,100,999,850]")
        assertEquals("true", result.getValue("changed").jsonPrimitive.content)
        assertEquals("false", result.getValue("timedOut").jsonPrimitive.content)
        assertNotNull(result["frameId"])
        assertEquals("true", tap("[0,0,200,200]").getValue("timedOut").jsonPrimitive.content)
        assertEquals(2, host.actuator.ops.size)
    }

    @Test
    fun `restricted actions cannot fall back to an ordinary tap or exchange target types`() = runTest {
        val (plugin, host) = activated()
        host.vision.frame = lumaFrame()
        var id = plugin.onRemoteCall(ctx("capture_frame", args("{}"))).data().getValue("frameId").jsonPrimitive.content
        fun request(op: String, fields: String = "", extra: String = "") = ctx(
            op, args("""{"frameId":"$id","changeRoi":[0,0,999,999],"maxFrameAgeMs":5000,"timeoutMs":100,
                ${fields}"gestures":[{"type":"tap","point":[100,200]$extra}]}"""),
        )
        val exit = "exit_if_unchanged"
        val entry = "entry_if_unchanged"
        val round = "round_if_unchanged"
        val entryField = """"entryLabel":"Training","""
        val visual = """"visualPackage":"$TEST_PACKAGE","visualRegion":[0,100,999,850],"""
        val page = """"pageLabel":"Practice","""
        val number = """"roundLabel":"#0010","""
        val site = """"webHost":"example.org","""
        assertEquals("DEVICE_HANDOFF_REQUIRED", plugin.onRemoteCall(request(exit)).errorCode())
        host.actuator.supportsGuardedTargets = true
        assertEquals("DEVICE_HANDOFF_REQUIRED", plugin.onRemoteCall(request(entry, site + entryField)).errorCode())
        host.actuator.browser = TEST_PACKAGE
        for (bad in listOf(
            request("act_and_observe", site), request("act_gestures", site), request(entry, site.replace("example.org", "bad@host") + entryField),
            request(round, site.replace("example.org", "https://example.org") + page + number),
            request(exit, site.replace("example.org", "example.org:443")),
            request(exit, site.replace("example.org", "127.0.0.1")),
            request(exit, entryField), request(exit, number), request(exit, """"pageLabel":null,"""),
            request(exit, extra = ""","label":"Leave""""), request(exit, extra = ""","holdMs":3000"""),
            request(entry), request(entry, """"entryLabel":" ","""), request(entry, """"entryLabel":1,"""),
            request(round, number), request(round, page), request(round, page + number + entryField),
        )) assertEquals("INVALID_ARGUMENT", plugin.onRemoteCall(bad).errorCode())
        assertTrue(host.actuator.ops.isEmpty())
        suspend fun dispatch(op: String, fields: String): riffet.mobile.plugin.GestureFrame {
            val result = plugin.onRemoteCall(request(op, fields)).data()
            assertEquals("true", result.getValue("supportsVisualRegion").jsonPrimitive.content)
            assertEquals("true", result.getValue("supportsWebOrigin").jsonPrimitive.content)
            id = result.getValue("frameId").jsonPrimitive.content
            return assertNotNull(assertIs<ActuatorOp.TapPoint>(host.actuator.ops.last()).frame)
        }
        assertEquals("INVALID_ARGUMENT", plugin.onRemoteCall(request(exit, visual)).errorCode())
        assertEquals("DEVICE_HANDOFF_REQUIRED", plugin.onRemoteCall(request(entry, entryField + visual.replace(TEST_PACKAGE, "other.app"))).errorCode())
        val start = dispatch(entry, entryField + visual + site)
        assertEquals("example.org", start.webHost)
        assertEquals("Training", start.entryLabel)
        assertEquals(RectNorm(0, 100, 999, 850), start.visualRegion)
        val checked = dispatch(round, page + number + site)
        assertEquals("example.org", checked.webHost)
        assertEquals("Practice", checked.pageLabel)
        assertEquals("#0010", checked.roundLabel)
        assertFalse(checked.exitOnly)
        val leave = dispatch(exit, page + site)
        assertEquals("example.org", leave.webHost)
        assertTrue(leave.exitOnly)
        assertEquals("Practice", leave.pageLabel)
        assertNull(leave.entryLabel)
        assertNull(leave.roundLabel)
        assertEquals(3, host.actuator.ops.size)
    }

    @Test
    fun `frame age includes acquisition and stale input cannot be replayed with a longer deadline`() = runTest {
        val (plugin, host) = activated()
        host.vision.frame = lumaFrame()
        host.vision.onCapture = { _, _, _ ->
            // Device observation time uses a monotonic clock independent of the test scheduler.
            withContext(Dispatchers.Default) { delay(10) }
            host.vision.frame
        }
        val id = plugin.onRemoteCall(ctx("capture_frame", args("{}"))).data().getValue("frameId").jsonPrimitive.content
        assertEquals("INVALID_ARGUMENT", plugin.onRemoteCall(oneTap(id, age = 0)).errorCode())
        assertEquals("FRAME_EXPIRED", plugin.onRemoteCall(oneTap(id, age = 1)).errorCode())
        assertEquals("FRAME_EXPIRED", plugin.onRemoteCall(oneTap(id)).errorCode())
        assertTrue(host.actuator.ops.isEmpty())
        assertEquals(1, host.vision.captures.size)
    }

    @Test
    fun `expired observed tap refreshes once in the same window before dispatch only`() = runTest {
        val (plugin, host) = activated()
        val uploads = mutableListOf<UploadedFile>()
        host.vision.frame = lumaFrame()
        suspend fun expiredTap(): PluginCallContext {
            val id = plugin.onRemoteCall(ctx("capture_frame", args("{}"))).data().getValue("frameId").jsonPrimitive.content
            withContext(Dispatchers.Default) { delay(10) }
            return ctx("act_and_observe", args(
                """{"frameId":"$id","maxFrameAgeMs":1,"refreshOnChange":true,
                    "gestures":[{"type":"tap","point":[100,200]}],"changeRoi":[0,0,999,999]}""",
            ), uploads = uploads)
        }
        val tap = expiredTap()
        val fresh = plugin.onRemoteCall(tap).data()
        assertEquals("0", fresh.getValue("executed").jsonPrimitive.content)
        assertEquals("FRAME_EXPIRED", fresh.getValue("actionError").jsonPrimitive.content)
        assertTrue(fresh.getValue("frameId") != tap.args.getValue("frameId"))
        assertEquals("FRAME_EXPIRED", plugin.onRemoteCall(tap).errorCode())
        val switch = expiredTap()
        host.signals.setPlace(TEST_PACKAGE, "other")
        assertEquals("FRAME_CHANGED", plugin.onRemoteCall(switch).errorCode())
        val revoked = expiredTap()
        host.vision.onCapture = { _, _, _ ->
            plugin.revoke()
            host.vision.frame
        }
        assertEquals(ScreenAgentErrors.NOT_ALLOWED, plugin.onRemoteCall(revoked).errorCode())
        assertEquals(1, uploads.size)
        assertTrue(host.actuator.ops.isEmpty())
    }

    @Test
    fun `a late action readback never replaces a newer observation from the same session`() = runTest {
        val (plugin, host) = activated()
        host.vision.frame = lumaFrame()
        suspend fun capture() = plugin.onRemoteCall(ctx("capture_frame", args("{}"))).data().getValue("frameId").jsonPrimitive.content
        val id = capture()
        lateinit var fresh: String
        host.actuator.onPerform = {
            host.vision.onCapture = { _, _, _ ->
                host.vision.onCapture = null
                host.actuator.onPerform = null
                fresh = capture()
                changedRegionFrame()
            }
        }
        val result = plugin.onRemoteCall(oneTap(id)).data()
        assertEquals("1", result.getValue("executed").jsonPrimitive.content)
        assertEquals("FRAME_CHANGED", result.getValue("observationError").jsonPrimitive.content)
        assertNull(result["frameId"])
        assertEquals("1", plugin.onRemoteCall(oneTap(fresh)).data().getValue("executed").jsonPrimitive.content)
    }

    @Test
    fun `changing windows during readback reports the one executed input without uploading the new window`() = runTest {
        val (plugin, host) = activated()
        host.vision.frame = lumaFrame()
        val id = plugin.onRemoteCall(ctx("capture_frame", args("{}"))).data().getValue("frameId").jsonPrimitive.content
        host.actuator.onPerform = {
            host.vision.onCapture = { _, _, _ ->
                host.signals.setPlace("other.app")
                host.vision.frame
            }
        }
        val action = oneTap(id)
        val result = plugin.onRemoteCall(action).data()
        assertEquals("1", result.getValue("executed").jsonPrimitive.content)
        assertEquals("FRAME_CHANGED", result.getValue("observationError").jsonPrimitive.content)
        assertNull(result["fileId"])
        assertNull(result["frameId"])
        assertEquals("FRAME_CONSUMED", plugin.onRemoteCall(action).errorCode())
        assertEquals(1, host.actuator.ops.size)
    }

    @Test
    fun `rapid disable and reenable revokes pending leases and old frame ids`() = runTest {
        val (plugin, host) = activated()
        host.vision.frame = lumaFrame()
        val id = plugin.onRemoteCall(ctx("capture_frame", args("{}"))).data().getValue("frameId").jsonPrimitive.content
        val action = ctx("act_if_unchanged", args("""{"frameId":"$id","gestures":[{"type":"tap","point":[100,200]}]}"""))
        val (pending, _) = host.arbiter.withExclusiveLease("another-session") {
            val wait = async(start = CoroutineStart.UNDISPATCHED) { plugin.onRemoteCall(action) }
            plugin.revoke()
            plugin.onActivate(host)
            wait
        }
        assertEquals(ScreenAgentErrors.NOT_ALLOWED, pending.await().errorCode())
        assertEquals("FRAME_UNKNOWN", plugin.onRemoteCall(action).errorCode())
        assertEquals(1, host.vision.captures.size)
        assertTrue(host.actuator.ops.isEmpty())
    }

    @Test
    fun `deactivation during frame comparison prevents input even with the same host and screen`() = runTest {
        val (plugin, host) = activated()
        host.vision.frame = lumaFrame()
        val id = plugin.onRemoteCall(ctx("capture_frame", args("{}"))).data().getValue("frameId").jsonPrimitive.content
        host.vision.onCapture = { _, _, _ ->
            plugin.onDeactivate()
            plugin.onActivate(host)
            host.vision.frame
        }
        val action = ctx("act_if_unchanged", args("""{"frameId":"$id","gestures":[{"type":"tap","point":[100,200]}]}"""))
        assertEquals(ScreenAgentErrors.NOT_ALLOWED, plugin.onRemoteCall(action).errorCode())
        assertTrue(host.actuator.ops.isEmpty())
    }

    @Test
    fun `late capture cannot upload or replace a new activation's baseline`() = runTest {
        val (plugin, host) = activated()
        host.vision.frame = lumaFrame()
        val uploads = mutableListOf<UploadedFile>()
        lateinit var newId: String
        host.vision.onCapture = { _, _, _ ->
            host.vision.onCapture = null
            plugin.onDeactivate()
            plugin.onActivate(host)
            newId = plugin.onRemoteCall(ctx("capture_frame", args("{}"))).data().getValue("frameId").jsonPrimitive.content
            host.vision.frame
        }
        val late = plugin.onRemoteCall(ctx("capture_frame", args("{}"), uploads = uploads))
        assertEquals(ScreenAgentErrors.NOT_ALLOWED, late.errorCode())
        assertTrue(uploads.isEmpty())
        val action = ctx("act_if_unchanged", args("""{"frameId":"$newId","gestures":[{"type":"tap","point":[100,200]}]}"""))
        plugin.onRemoteCall(action).data()
        assertEquals(1, host.actuator.ops.size)
    }

    @Test
    fun `a guarded gesture must stay inside its watched region including the arc`() = runTest {
        val (plugin, host) = activated()
        host.vision.frame = lumaFrame()
        val id = plugin.onRemoteCall(ctx("capture_frame", args("{}"))).data().getValue("frameId").jsonPrimitive.content
        fun request(gesture: String) = ctx("act_if_unchanged", args(
            """{"frameId":"$id","roi":[200,400,800,800],"gestures":[$gesture]}"""
        ))
        for (gesture in listOf(
            """{"type":"tap","point":[120,700]}""",
            """{"type":"drag","from":[300,410],"to":[700,410],"arcHeight":-120}""",
        )) {
            assertEquals(ScreenAgentErrors.INVALID_ARGUMENT, plugin.onRemoteCall(request(gesture)).errorCode())
        }
        assertTrue(host.actuator.ops.isEmpty())
        plugin.onRemoteCall(request("""{"type":"tap","point":[400,500],"holdMs":70,"label":"Tile"}""")).data()
        val tap = assertIs<ActuatorOp.TapPoint>(host.actuator.ops.single())
        assertEquals(70L, tap.holdMs)
        assertEquals("Tile", tap.targetLabel)
    }

    @Test
    fun `guarded tap checks the last luma cell of the inclusive region`() = runTest {
        val (plugin, host) = activated()
        host.vision.frame = lumaFrame(width = 72, height = 160, fill = 0)
        val id = plugin.onRemoteCall(ctx("capture_frame", args("{}"))).data().getValue("frameId").jsonPrimitive.content
        host.vision.frame = changedRegionFrame(width = 72, height = 160, x0 = 36, y0 = 80, x1 = 36, y1 = 80)
        val action = args("""{"frameId":"$id","roi":[490,490,500,500],"gestures":[{"type":"tap","point":[500,500]}]}""")
        assertEquals("FRAME_CHANGED", plugin.onRemoteCall(ctx("act_if_unchanged", action)).errorCode())
        assertTrue(host.actuator.ops.isEmpty())
    }

    @Test
    fun `a small control change blocks a guarded tap while a distant countdown can advance`() = runTest {
        val (plugin, host) = activated()
        suspend fun tapWithChange(x: Int, y: Int): PluginCallResult {
            host.vision.frame = lumaFrame(72, 160, fill = 0)
            val id = plugin.onRemoteCall(ctx("capture_frame", args("{}"))).data().getValue("frameId").jsonPrimitive.content
            host.vision.frame = changedRegionFrame(72, 160, x0 = x, y0 = y, x1 = x + 2, y1 = y + 2)
            val action = args("""{"frameId":"$id","gestures":[{"type":"tap","point":[500,875]}]}""")
            return plugin.onRemoteCall(ctx("act_if_unchanged", action))
        }

        // Nine cells out of 11,520, below the full-screen change threshold.
        assertEquals("FRAME_CHANGED", tapWithChange(35, 141).errorCode())
        assertTrue(host.actuator.ops.isEmpty())
        tapWithChange(35, 117).data()
        assertEquals(1, host.actuator.ops.size)
    }

    @Test
    fun `identical pixels in a different application cannot authorize a gesture`() = runTest {
        val (plugin, host) = activated()
        host.vision.frame = lumaFrame()
        val frame = plugin.onRemoteCall(ctx("capture_frame", args("{}"))).data()
        val token = frame.getValue("frameId").jsonPrimitive.content
        host.signals.setPlace("another.app")
        val input = args("""{"frameId":"$token","gestures":[{"type":"tap","point":[420,500]}]}""")
        assertEquals("FRAME_CHANGED", plugin.onRemoteCall(ctx("act_if_unchanged", input)).errorCode())
        assertTrue(host.actuator.ops.isEmpty())
    }

    @Test
    fun `act_if_unchanged skips a tap when the frame changed`() = runTest {
        val (plugin, host) = activated()
        host.vision.frame = lumaFrame(fill = 10)
        val frameId = plugin.onRemoteCall(ctx("capture_frame", args("{}"))).data()
            .getValue("frameId").jsonPrimitive.content
        host.vision.frame = lumaFrame(fill = 200, seed = 1)
        val action = args("""{"frameId":"$frameId","gestures":[{"type":"tap","point":{"x":100,"y":200}}]}""")

        val result = plugin.onRemoteCall(ctx("act_if_unchanged", action))

        assertEquals("FRAME_CHANGED", result.errorCode())
        assertTrue(host.actuator.ops.isEmpty())
    }

    @Test
    fun `watch_frame reports changes and invalidates the frame without touching the screen`() = runTest {
        val (plugin, host) = activated()
        host.vision.frame = lumaFrame(fill = 10)
        val frameId = plugin.onRemoteCall(ctx("capture_frame", args("{}"))).data()
            .getValue("frameId").jsonPrimitive.content
        host.vision.frame = lumaFrame(fill = 200, seed = 1)
        val watch = args("""{"frameId":"$frameId","timeoutMs":1000}""")

        val result = plugin.onRemoteCall(ctx("watch_frame", watch)).data()
        assertTrue(result.getValue("changed").jsonPrimitive.content.toBoolean())

        host.vision.frame = lumaFrame(fill = 10)
        val action = args("""{"frameId":"$frameId","gestures":[{"type":"tap","point":{"x":100,"y":200}}]}""")
        val stale = plugin.onRemoteCall(ctx("act_if_unchanged", action))
        assertEquals("FRAME_CHANGED", stale.errorCode())
        assertTrue(host.actuator.ops.isEmpty())
    }

    private fun decisionWatch(id: String, uploads: MutableList<UploadedFile>, extra: String = "", timeout: Int = 1200) =
        ctx("watch_frame", args("""{"frameId":"$id","decisionWatch":true,"timeoutMs":$timeout$extra}"""), uploads = uploads)

    @Test
    fun `decision watch owns the transient matching sample before a concurrent stale tap`() = runTest {
        val (plugin, host) = activated()
        host.vision.frame = lumaFrame(fill = 0)
        val first = plugin.onRemoteCall(ctx("capture_frame", args("{}"))).data()
        assertEquals("true", first.getValue("supportsDecisionWatch").jsonPrimitive.content)
        val id = first.getValue("frameId").jsonPrimitive.content
        val target = changedRegionFrame(x0 = 16, y0 = 9)
        val images = mutableListOf<UploadedFile>()
        host.vision.onCapture = { _, jpeg, gray ->
            host.vision.onCapture = null
            assertTrue(jpeg && gray)
            delay(20)
            target // already back to the original pixels when input is checked
        }
        val request = decisionWatch(id, images, ""","rois":[[0,0,499,499],[500,500,999,999]]""")
        val watching = async(start = CoroutineStart.UNDISPATCHED) { plugin.onRemoteCall(request).data() }
        val tap = async(start = CoroutineStart.UNDISPATCHED) { plugin.onRemoteCall(oneTap(id)) }
        val hit = watching.await()
        assertEquals("FRAME_CHANGED", tap.await().errorCode())
        assertTrue(host.actuator.ops.isEmpty())
        assertEquals(2, host.vision.captures.size)
        assertTrue(target.jpegBytes.contentEquals(images.single().bytes))
        assertEquals("true", hit.getValue("changed").jsonPrimitive.content)
        assertEquals("1", hit.getValue("samples").jsonPrimitive.content)
        assertEquals("1", hit.getValue("matchedRoi").jsonPrimitive.content)
        assertEquals(hit.getValue("firstSampleMs"), hit.getValue("lastSampleMs"))
        val next = hit.getValue("frameId").jsonPrimitive.content
        val recovery = plugin.onRemoteCall(decisionWatch(next, images)).data()
        assertEquals("true", recovery.getValue("changed").jsonPrimitive.content)
        assertFalse("matchedRoi" in recovery)
        assertEquals(2, images.size)
    }

    @Test
    fun `decision watch skips missing frames and releases the input path between samples`() = runTest {
        val (plugin, host) = activated()
        host.vision.frame = lumaFrame()
        val id = plugin.onRemoteCall(ctx("capture_frame", args("{}"))).data().getValue("frameId").jsonPrimitive.content
        val images = mutableListOf<UploadedFile>()
        host.vision.captureQueue.addAll(listOf(null, host.vision.frame, host.vision.frame))
        val request = decisionWatch(id, images)
        val timeout = plugin.onRemoteCall(request).data()
        assertEquals("false", timeout.getValue("changed").jsonPrimitive.content)
        assertEquals("true", timeout.getValue("timedOut").jsonPrimitive.content)
        assertEquals("2", timeout.getValue("samples").jsonPrimitive.content)
        assertFalse("fileId" in timeout || "frameId" in timeout)
        val watching = async(start = CoroutineStart.UNDISPATCHED) { plugin.onRemoteCall(request) }
        val tap = ctx("act_if_unchanged", args("""{"frameId":"$id","gestures":[{"type":"tap","point":[100,200]}]}"""))
        plugin.onRemoteCall(tap).data()
        assertEquals("FRAME_CONSUMED", watching.await().errorCode())
        assertEquals("FRAME_CONSUMED", plugin.onRemoteCall(tap).errorCode())
        assertEquals(1, host.actuator.ops.size)
        assertTrue(images.isEmpty())
    }

    @Test
    fun `cancelling a watch as a change arrives discards the upload and still rejects the old tap`() = runTest {
        val (plugin, host) = activated()
        host.vision.frame = lumaFrame()
        val id = plugin.onRemoteCall(ctx("capture_frame", args("{}"))).data().getValue("frameId").jsonPrimitive.content
        val images = mutableListOf<UploadedFile>()
        val watching = async(start = CoroutineStart.LAZY) { plugin.onRemoteCall(decisionWatch(id, images)) }
        host.vision.onCapture = { _, _, _ ->
            host.vision.onCapture = null
            watching.cancel()
            lumaFrame(fill = 200)
        }
        watching.join()
        assertTrue(watching.isCancelled)
        assertEquals("FRAME_CHANGED", plugin.onRemoteCall(oneTap(id)).errorCode())
        assertTrue(host.actuator.ops.isEmpty())
        assertTrue(images.isEmpty())
    }

    @Test
    fun `decision watch never uploads a switched revoked resized or replaced frame`() = runTest {
        val (plugin, host) = activated()
        host.vision.frame = lumaFrame()
        val images = mutableListOf<UploadedFile>()
        suspend fun capture() = plugin.onRemoteCall(ctx("capture_frame", args("{}"))).data().getValue("frameId").jsonPrimitive.content
        suspend fun watchDuring(change: suspend () -> Unit): String {
            val request = decisionWatch(capture(), images)
            host.vision.onCapture = { _, _, _ ->
                host.vision.onCapture = null
                change()
                lumaFrame(fill = 200)
            }
            return plugin.onRemoteCall(request).errorCode()
        }
        assertEquals("FRAME_CHANGED", watchDuring { capture() })
        host.vision.captureQueue.addAll(listOf(host.vision.frame, lumaFrame(width = 40)))
        assertEquals("FRAME_CHANGED", plugin.onRemoteCall(decisionWatch(capture(), images)).errorCode())
        assertEquals("FRAME_CHANGED", watchDuring { host.signals.setPlace(TEST_PACKAGE, "other") })
        assertEquals(ScreenAgentErrors.NOT_ALLOWED, watchDuring {
            plugin.revoke()
            plugin.onActivate(host)
        })
        assertTrue(images.isEmpty())
        assertTrue(host.actuator.ops.isEmpty())
    }

    @Test
    fun `malformed decision regions cannot silently expand to watching the entire screen`() = runTest {
        val (plugin, host) = activated()
        host.vision.frame = lumaFrame()
        val id = plugin.onRemoteCall(ctx("capture_frame", args("{}"))).data().getValue("frameId").jsonPrimitive.content
        val images = mutableListOf<UploadedFile>()
        val oversized = List(9) { "[0,0,999,999]" }.joinToString(prefix = "[", postfix = "]")
        for (regions in listOf("[]", "[[0,0,1,1000]]", "[[100,0,99,100]]", oversized)) {
            val input = decisionWatch(id, images, ""","rois":$regions""")
            assertEquals(ScreenAgentErrors.INVALID_ARGUMENT, plugin.onRemoteCall(input).errorCode())
        }
        assertEquals(1, host.vision.captures.size)
    }

    @Test
    fun `a changed target can return a fresh decision frame without dispatch or replay`() = runTest {
        val (plugin, host) = activated()
        host.vision.frame = lumaFrame(fill = 0)
        val id = plugin.onRemoteCall(ctx("capture_frame", args("{}"))).data().getValue("frameId").jsonPrimitive.content
        host.vision.frame = lumaFrame(fill = 200)
        val action = ctx("act_and_observe", args(
            """{"frameId":"$id","refreshOnChange":true,"gestures":[{"type":"tap","point":[100,200]}],"changeRoi":[0,0,999,999]}""",
        ))
        val fresh = plugin.onRemoteCall(action).data()
        assertEquals("0", fresh.getValue("executed").jsonPrimitive.content)
        assertEquals("FRAME_CHANGED", fresh.getValue("actionError").jsonPrimitive.content)
        assertTrue(id != fresh.getValue("frameId").jsonPrimitive.content)
        assertEquals("FRAME_CHANGED", plugin.onRemoteCall(action).errorCode())
        assertTrue(host.actuator.ops.isEmpty())
    }

    @Test
    fun `wait by frame keeps the first matching picture across multiple regions and retires the source`() = runTest {
        val (plugin, host) = activated()
        host.vision.frame = lumaFrame(fill = 0)
        val first = plugin.onRemoteCall(ctx("capture_frame", args("{}"))).data()
        val id = first.getValue("frameId").jsonPrimitive.content
        val target = changedRegionFrame(x0 = 16, y0 = 9)
        val input = args("""{"frameId":"$id","rois":[[0,0,499,499],[500,500,999,999]],"timeoutMs":1000}""")
        assertEquals("FRAME_UNKNOWN", plugin.onRemoteCall(ctx("wait_visual", input, sessionId = "other")).errorCode())
        host.vision.captureQueue.add(target)
        val images = mutableListOf<UploadedFile>()
        val result = plugin.onRemoteCall(ctx("wait_visual", input, uploads = images)).data()
        assertEquals("1", result.getValue("matchedRoi").jsonPrimitive.content)
        assertEquals(target.timestampMs.toString(), result.getValue("timestampMs").jsonPrimitive.content)
        assertEquals(1, images.size)
        assertEquals(0, host.vision.stableWaits)
        assertEquals(2, host.vision.captures.size)
        assertEquals("FRAME_CHANGED", plugin.onRemoteCall(ctx("wait_visual", input)).errorCode())
        val next = result.getValue("frameId").jsonPrimitive.content
        host.vision.frame = target
        val unchanged = plugin.onRemoteCall(ctx("wait_visual", args("""{"frameId":"$next","timeoutMs":80}"""))).data()
        assertEquals("true", unchanged.getValue("timedOut").jsonPrimitive.content)
        assertTrue(next != unchanged.getValue("frameId").jsonPrimitive.content)
    }

    @Test
    fun `late frame wait cannot overwrite the next observation or publish an image after a window change`() = runTest {
        val (plugin, host) = activated()
        host.vision.frame = lumaFrame(fill = 0)
        suspend fun capture() = plugin.onRemoteCall(ctx("capture_frame", args("{}"))).data().getValue("frameId").jsonPrimitive.content
        val first = capture()
        val uploads = mutableListOf<UploadedFile>()
        suspend fun wait(id: String) = plugin.onRemoteCall(ctx("wait_visual", args("""{"frameId":"$id"}"""), uploads = uploads))
        lateinit var fresh: String
        host.vision.onCapture = { _, _, _ ->
            host.vision.onCapture = null
            fresh = capture()
            changedRegionFrame()
        }
        assertEquals("FRAME_CHANGED", wait(first).errorCode())
        host.vision.onCapture = { _, _, _ ->
            host.signals.setPlace("another.app")
            changedRegionFrame()
        }
        assertEquals("FRAME_CHANGED", wait(fresh).errorCode())
        assertTrue(uploads.isEmpty())
    }

    @Test
    fun `expired or imageless frame wait fails without sending a stale picture`() = runTest {
        val (plugin, host) = activated()
        host.vision.frame = lumaFrame()
        suspend fun capture() = plugin.onRemoteCall(ctx("capture_frame", args("{}"))).data().getValue("frameId").jsonPrimitive.content
        val old = capture()
        withContext(Dispatchers.Default) { delay(10) }
        val expired = plugin.onRemoteCall(ctx("wait_visual", args("""{"frameId":"$old","maxFrameAgeMs":1}""")))
        assertEquals("FRAME_EXPIRED", expired.errorCode())
        assertEquals(1, host.vision.captures.size)
        val fresh = capture()
        val sample = changedRegionFrame()
        host.vision.frame = CapturedFrame(null, sample.width, sample.height, sample.luma, sample.timestampMs)
        val uploads = mutableListOf<UploadedFile>()
        assertEquals("DEVICE_FAILED", plugin.onRemoteCall(ctx("wait_visual", args("""{"frameId":"$fresh"}"""), uploads = uploads)).errorCode())
        assertTrue(uploads.isEmpty())
    }

    @Test
    fun `wait for return observes a departure and recovery under a single deadline and never retaps`() = runTest {
        val (plugin, host) = activated()
        val start = lumaFrame(fill = 0)
        val away = changedRegionFrame(x1 = 15, y1 = 8)
        val returned = changedRegionFrame(x0 = 16, y0 = 9)
        host.vision.frame = start
        suspend fun capture() = plugin.onRemoteCall(ctx("capture_frame", args("{}"))).data().getValue("frameId").jsonPrimitive.content
        fun tap(id: String, timeout: Int = 2000, point: String = "[100,200]", op: String = "act_and_observe") = ctx(
            op, args("""{"frameId":"$id","changeRoi":[0,0,999,999],"waitForReturn":[0,0,499,499],"timeoutMs":$timeout,
                "gestures":[{"type":"tap","point":$point}]}"""),
        )
        val id = capture()
        assertEquals("INVALID_ARGUMENT", plugin.onRemoteCall(tap(id, point = "[800,800]")).errorCode())
        for (op in listOf("act_if_unchanged", "act_gestures", "entry_if_unchanged", "exit_if_unchanged")) {
            assertEquals("INVALID_ARGUMENT", plugin.onRemoteCall(tap(id, op = op)).errorCode())
        }
        assertTrue(host.actuator.ops.isEmpty())
        host.vision.captureQueue.addAll(listOf(start, start, away, returned))
        val success = plugin.onRemoteCall(tap(id)).data()
        assertEquals("true", success.getValue("departed").jsonPrimitive.content)
        assertEquals("true", success.getValue("returned").jsonPrimitive.content)
        assertEquals("false", success.getValue("timedOut").jsonPrimitive.content)
        assertNotNull(success["frameId"])
        assertEquals(1, host.actuator.ops.size)
        val second = capture()
        host.vision.captureQueue.addAll(listOf(start, away))
        val timeout = plugin.onRemoteCall(tap(second, timeout = 200)).data()
        assertEquals("true", timeout.getValue("departed").jsonPrimitive.content)
        assertEquals("false", timeout.getValue("returned").jsonPrimitive.content)
        assertEquals("true", timeout.getValue("timedOut").jsonPrimitive.content)
        assertEquals(away.timestampMs.toString(), timeout.getValue("timestampMs").jsonPrimitive.content)
        assertNotNull(timeout["frameId"])
        assertEquals(2, host.actuator.ops.size)
    }

    // -- wait_visual: diff -------------------------------------------------------------------

    @Test
    fun `wait_visual diff detects roi change then waits stable and uploads`() = runTest {
        val (plugin, host) = activated()
        host.vision.frame = lumaFrame(fill = 0)
        plugin.onRemoteCall(ctx("capture_frame", args("{}")))
        host.vision.frame = changedRegionFrame()

        val result = plugin.onRemoteCall(
            ctx(
                "wait_visual",
                args(
                    """{"rois":[[0,0,999,999]],"minChangeRatio":0.5,
                       "pollIntervalMs":50,"stableAfterChangeMs":0,"timeoutMs":1000}""",
                ),
            ),
        )
        val d = result.data()
        assertTrue(d["changed"]!!.jsonPrimitive.content.toBoolean())
        assertFalse(d["timedOut"]!!.jsonPrimitive.content.toBoolean())
        assertEquals(1.0, d["changeRatio"]!!.jsonPrimitive.double, 1e-6)
        assertEquals(0, d["matchedRoi"]!!.jsonPrimitive.content.toInt())
        assertNotNull(d["fileId"])
        val frameId = d.getValue("frameId").jsonPrimitive.content
        val tap = args("""{"frameId":"$frameId","gestures":[{"type":"tap","point":[100,200]}]}""")
        plugin.onRemoteCall(ctx("act_if_unchanged", tap)).data()
        assertEquals("FRAME_CONSUMED", plugin.onRemoteCall(ctx("act_if_unchanged", tap)).errorCode())
        assertEquals(1, host.vision.stableWaits)
    }

    @Test
    fun `wait_visual diff reports the strongest matching roi index`() = runTest {
        val (plugin, host) = activated()
        host.vision.frame = lumaFrame(fill = 0)
        plugin.onRemoteCall(ctx("capture_frame", args("{}")))
        // Only the top-left quarter changes.
        host.vision.frame = changedRegionFrame(x1 = 15, y1 = 8)

        val result = plugin.onRemoteCall(
            ctx(
                "wait_visual",
                args(
                    """{"rois":[{"left":0,"top":0,"right":499,"bottom":499},
                                {"left":500,"top":500,"right":999,"bottom":999}],
                       "minChangeRatio":0.2,"pollIntervalMs":50,"stableAfterChangeMs":0,"timeoutMs":1000}""",
                ),
            ),
        )
        val d = result.data()
        assertTrue(d["changed"]!!.jsonPrimitive.content.toBoolean())
        assertEquals(0, d["matchedRoi"]!!.jsonPrimitive.content.toInt())
    }

    @Test
    fun `wait_visual diff times out on an unchanged frame`() = runTest {
        val (plugin, host) = activated()
        host.vision.frame = lumaFrame(fill = 40)
        plugin.onRemoteCall(ctx("capture_frame", args("{}")))

        val result = plugin.onRemoteCall(
            ctx(
                "wait_visual",
                args("""{"minChangeRatio":0.05,"pollIntervalMs":50,"stableAfterChangeMs":0,"timeoutMs":120}"""),
            ),
        )
        val d = result.data()
        assertFalse(d["changed"]!!.jsonPrimitive.content.toBoolean())
        assertTrue(d["timedOut"]!!.jsonPrimitive.content.toBoolean())
        assertNotNull(d["fileId"])
    }

    // -- wait_visual: luma -------------------------------------------------------------------

    @Test
    fun `wait_visual luma above matches a bright roi`() = runTest {
        val (plugin, host) = activated()
        host.vision.frame = lumaFrame(fill = 240)

        val result = plugin.onRemoteCall(
            ctx(
                "wait_visual",
                args(
                    """{"pollIntervalMs":50,"timeoutMs":200,"stableAfterChangeMs":0,
                       "lumaCondition":{"roi":[0,0,999,999],"mode":"above","threshold":180}}""",
                ),
            ),
        )
        val d = result.data()
        assertTrue(d["changed"]!!.jsonPrimitive.content.toBoolean())
        assertFalse(d["timedOut"]!!.jsonPrimitive.content.toBoolean())
        assertEquals(240.0, d["meanLuma"]!!.jsonPrimitive.double, 1e-6)
    }

    @Test
    fun `wait_visual luma below matches a dark roi`() = runTest {
        val (plugin, host) = activated()
        host.vision.frame = lumaFrame(fill = 10)

        val result = plugin.onRemoteCall(
            ctx(
                "wait_visual",
                args(
                    """{"pollIntervalMs":50,"timeoutMs":200,"stableAfterChangeMs":0,
                       "lumaCondition":{"roi":{"left":0,"top":0,"right":999,"bottom":999},"mode":"below","threshold":60}}""",
                ),
            ),
        )
        assertTrue(result.data()["changed"]!!.jsonPrimitive.content.toBoolean())
    }

    @Test
    fun `wait_visual luma times out and reports measured mean`() = runTest {
        val (plugin, host) = activated()
        host.vision.frame = lumaFrame(fill = 12)

        val result = plugin.onRemoteCall(
            ctx(
                "wait_visual",
                args(
                    """{"pollIntervalMs":50,"timeoutMs":150,"stableAfterChangeMs":0,
                       "lumaCondition":{"roi":[0,0,999,999],"mode":"above","threshold":180}}""",
                ),
            ),
        )
        val d = result.data()
        assertFalse(d["changed"]!!.jsonPrimitive.content.toBoolean())
        assertTrue(d["timedOut"]!!.jsonPrimitive.content.toBoolean())
        assertEquals(12.0, d["meanLuma"]!!.jsonPrimitive.double, 1e-6)
    }

    @Test
    fun `wait_visual rejects malformed lumaCondition`() = runTest {
        val (plugin, _) = activated()
        val result = plugin.onRemoteCall(
            ctx(
                "wait_visual",
                args("""{"lumaCondition":{"roi":[0,0,1,1],"mode":"sideways","threshold":1}}"""),
            ),
        )
        assertEquals("INVALID_ARGUMENT", result.errorCode())
    }

    @Test
    fun `wait_visual rejects malformed rois`() = runTest {
        val (plugin, _) = activated()
        val result = plugin.onRemoteCall(ctx("wait_visual", args("""{"rois":[{"left":0}]}""")))
        assertEquals("INVALID_ARGUMENT", result.errorCode())
    }

    @Test
    fun `wait_visual safety block before polling returns error without capture`() = runTest {
        val (plugin, host) = activated()
        host.safety.forcedVerdict = SafetyVerdict.deny("DEVICE_NOT_ALLOWED", "blocked")

        val result = plugin.onRemoteCall(ctx("wait_visual", args("{}")))
        assertEquals("DEVICE_NOT_ALLOWED", result.errorCode())
        assertTrue(host.vision.captures.isEmpty())
    }

    @Test
    fun `wait_visual rechecks safety during polling and aborts on handoff`() = runTest {
        val (plugin, host) = activated()
        host.vision.frame = lumaFrame(fill = 12)
        plugin.onRemoteCall(ctx("capture_frame", args("{}")))
        host.vision.onCapture = { _, _, _ ->
            host.safety.forcedVerdict = SafetyVerdict.handoff("payment surface")
            host.vision.frame
        }

        val result = plugin.onRemoteCall(
            ctx(
                "wait_visual",
                args(
                    """{"pollIntervalMs":50,"timeoutMs":400,
                       "lumaCondition":{"roi":[0,0,999,999],"mode":"above","threshold":180}}""",
                ),
            ),
        )
        assertEquals("DEVICE_HANDOFF_REQUIRED", result.errorCode())
    }

    // -- act_gestures ------------------------------------------------------------------------

    @Test
    fun `act_gestures tap maps to TapPoint with label and observes after`() = runTest {
        val (plugin, host) = activated()
        val uploads = mutableListOf<UploadedFile>()

        val result = plugin.onRemoteCall(
            ctx(
                "act_gestures",
                args(
                    """{"gestures":[{"type":"tap","point":{"x":100,"y":200},"label":"ok"}]}""",
                ),
                uploads = uploads,
            ),
        )
        val d = result.data()
        assertEquals(1, d["executed"]!!.jsonPrimitive.content.toInt())
        val results = d.getValue("results") as JsonArray
        assertEquals(1, results.size)
        val r0 = results[0] as JsonObject
        assertEquals(0, r0["index"]!!.jsonPrimitive.content.toInt())
        assertEquals("tap", r0["type"]!!.jsonPrimitive.content)
        assertTrue(r0["ok"]!!.jsonPrimitive.content.toBoolean())

        val tap = host.actuator.ops.single() as ActuatorOp.TapPoint
        assertEquals(PointNorm(100, 200), tap.point)
        assertEquals("ok", tap.targetLabel)
        // Default frame_stable settle + observe-after capture.
        assertEquals(1, host.vision.stableWaits)
        assertEquals(1, uploads.size)
        assertNotNull(d["fileId"])
        assertEquals(TEST_PACKAGE, d["packageName"]!!.jsonPrimitive.content)
    }

    @Test
    fun `act_gestures arc_drag maps to arcDrag DragStroke`() = runTest {
        val (plugin, host) = activated()
        val result = plugin.onRemoteCall(
            ctx(
                "act_gestures",
                args(
                    """{"gestures":[{"type":"arc_drag","from":{"x":100,"y":800},"to":{"x":500,"y":400},
                       "arcHeight":-120,"durationMs":300}],"settleMode":"none","observeAfter":false}""",
                ),
            ),
        )
        result.data()
        val drag = host.actuator.ops.single() as ActuatorOp.DragStroke
        assertEquals(11, drag.stroke.points.size)
        assertEquals(300L, drag.stroke.durationMs)
        assertEquals(PointNorm(100, 800), drag.stroke.points.first())
        assertEquals(PointNorm(500, 400), drag.stroke.points.last())
        // Negative arc lifts the middle above the straight-line midpoint.
        assertTrue(drag.stroke.points[5].y < 600)
        assertEquals(0, host.vision.stableWaits)
    }

    @Test
    fun `act_gestures drag alias resolves to arc_drag`() = runTest {
        val (plugin, host) = activated()
        plugin.onRemoteCall(
            ctx(
                "act_gestures",
                args("""{"gestures":[{"type":"drag","from":[0,0],"to":[999,999]}],"settleMode":"none","observeAfter":false}"""),
            ),
        )
        assertTrue(host.actuator.ops.single() is ActuatorOp.DragStroke)
    }

    @Test
    fun `act_gestures multi_tap dispatches sequential TapPoints`() = runTest {
        val (plugin, host) = activated()
        val result = plugin.onRemoteCall(
            ctx(
                "act_gestures",
                args(
                    """{"gestures":[{"type":"multi_tap","points":[{"x":1,"y":2},{"x":3,"y":4}],"tapDelayMs":0}],
                       "settleMode":"none","observeAfter":false}""",
                ),
            ),
        )
        val d = result.data()
        assertEquals(1, d["executed"]!!.jsonPrimitive.content.toInt())
        assertEquals(2, host.actuator.ops.size)
        assertTrue(host.actuator.ops.all { it is ActuatorOp.TapPoint })
        val results = d.getValue("results") as JsonArray
        assertEquals("multi_tap", (results.single() as JsonObject)["type"]!!.jsonPrimitive.content)
    }

    @Test
    fun `a queued gesture batch never takes over the active controller's touch watcher`() = runTest {
        val host = FakeMobilePluginHost()
        var watched = false
        val plugin = ScreenAgentPlugin { run ->
            watched = true
            run()
        }
        plugin.onActivate(host)
        val action = ctx("act_gestures", args(
            """{"gestures":[{"type":"tap","point":[1,2]}],"settleMode":"none","observeAfter":false}""",
        ))
        val (pending, _) = host.arbiter.withExclusiveLease("another-session") {
            val wait = async(start = CoroutineStart.UNDISPATCHED) { plugin.onRemoteCall(action) }
            assertFalse(watched)
            wait
        }
        pending.await().data()
        assertTrue(watched)
    }

    @Test
    fun `act_gestures stops inside a multi_tap when the foreground changes`() = runTest {
        val (plugin, host) = activated()
        host.actuator.onPerform = { host.signals.setPlace("other.app") }
        val result = plugin.onRemoteCall(ctx("act_gestures", args(
            """{"gestures":[{"type":"multi_tap","points":[[1,2],[3,4]],"tapDelayMs":0}]}""",
        )))
        assertEquals("FRAME_CHANGED", result.errorCode())
        assertEquals(1, host.actuator.ops.size)
        assertEquals(0, host.vision.stableWaits)
    }

    @Test
    fun `act_gestures wait_stable calls the vision waiter once with no settle`() = runTest {
        val (plugin, host) = activated()
        val result = plugin.onRemoteCall(
            ctx(
                "act_gestures",
                args(
                    """{"gestures":[{"type":"wait_stable","roi":[10,20,900,900],"timeoutMs":1234}],
                       "settleMode":"none","observeAfter":false}""",
                ),
            ),
        )
        result.data()
        assertEquals(1, host.vision.stableWaits)
        assertTrue(host.actuator.ops.isEmpty())
    }

    @Test
    fun `act_gestures delay settle sleeps and observes`() = runTest {
        val (plugin, host) = activated()
        val result = plugin.onRemoteCall(
            ctx(
                "act_gestures",
                args(
                    """{"gestures":[{"type":"tap","point":{"x":1,"y":1}}],
                       "settleMode":"delay","settleMs":10,"observeAfter":true}""",
                ),
            ),
        )
        result.data()
        // Delay settle does not call the frame-stable waiter; the observe capture still happens.
        assertEquals(0, host.vision.stableWaits)
    }

    @Test
    fun `act_gestures mid-sequence emergency stop aborts remaining gestures`() = runTest {
        val (plugin, host) = activated()
        host.actuator.onPerform = {
            if (host.actuator.ops.size == 1) host.safety.triggerEmergencyStop("owner stop")
        }
        val uploads = mutableListOf<UploadedFile>()

        val result = plugin.onRemoteCall(
            ctx(
                "act_gestures",
                args(
                    """{"gestures":[
                        {"type":"tap","point":{"x":100,"y":100}},
                        {"type":"tap","point":{"x":200,"y":200}},
                        {"type":"tap","point":{"x":300,"y":300}}
                    ]}""",
                ),
                uploads = uploads,
            ),
        )
        assertEquals("DEVICE_STOPPED", result.errorCode())
        assertEquals(1, host.actuator.ops.size)
        // Abort skips settle and result upload.
        assertEquals(0, host.vision.stableWaits)
        assertTrue(uploads.isEmpty())
    }

    @Test
    fun `act_gestures payment handoff before a gesture blocks the rest`() = runTest {
        val (plugin, host) = activated()
        host.actuator.onPerform = {
            if (host.actuator.ops.size == 1) {
                host.safety.forcedVerdict = SafetyVerdict.handoff("payment surface")
            }
        }

        val result = plugin.onRemoteCall(
            ctx(
                "act_gestures",
                args(
                    """{"gestures":[
                        {"type":"tap","point":{"x":100,"y":100},"label":"first"},
                        {"type":"tap","point":{"x":200,"y":200},"label":"second"}
                    ],"settleMode":"none","observeAfter":false}""",
                ),
            ),
        )
        assertEquals("DEVICE_HANDOFF_REQUIRED", result.errorCode())
        assertEquals(1, host.actuator.ops.size)
        // The kernel gate received the per-gesture target label.
        assertTrue(host.safety.checks.any { it.targetLabel == "second" })
    }

    @Test
    fun `act_gestures rejects more than 64 gestures`() = runTest {
        val (plugin, _) = activated()
        val gestures = List(65) { """{"type":"tap","point":{"x":1,"y":1}}""" }.joinToString(",")
        val result = plugin.onRemoteCall(ctx("act_gestures", args("""{"gestures":[$gestures]}""")))
        assertEquals("INVALID_ARGUMENT", result.errorCode())
    }

    @Test
    fun `act_gestures rejects empty gestures and bad settleMode`() = runTest {
        val (plugin, _) = activated()
        assertEquals(
            "INVALID_ARGUMENT",
            plugin.onRemoteCall(ctx("act_gestures", args("""{"gestures":[]}"""))).errorCode(),
        )
        assertEquals(
            "INVALID_ARGUMENT",
            plugin.onRemoteCall(
                ctx(
                    "act_gestures",
                    args("""{"gestures":[{"type":"tap","point":{"x":1,"y":1}}],"settleMode":"zoom"}"""),
                ),
            ).errorCode(),
        )
    }

    @Test
    fun `act_gestures default lease forbids reflex obstacle clearing`() = runTest {
        val (plugin, host) = activated()
        var reflexResult: String? = "not-run"
        host.actuator.onPerform = {
            reflexResult = host.arbiter.tryWithReflexSlot("reflex", ruleTag = "ad:1") { "ran" }
        }

        plugin.onRemoteCall(
            ctx(
                "act_gestures",
                args("""{"gestures":[{"type":"tap","point":{"x":1,"y":1}}],"settleMode":"none","observeAfter":false}"""),
            ),
        )
        assertNull(reflexResult)
    }

    @Test
    fun `act_gestures allowObstacleClearing lets a reflex slot run in the lease`() = runTest {
        val (plugin, host) = activated()
        var reflexResult: String? = null
        host.actuator.onPerform = {
            reflexResult = host.arbiter.tryWithReflexSlot("reflex", ruleTag = "ad:1") { "ran" }
        }

        plugin.onRemoteCall(
            ctx(
                "act_gestures",
                args(
                    """{"gestures":[{"type":"tap","point":{"x":1,"y":1}}],"settleMode":"none",
                       "observeAfter":false,"allowObstacleClearing":true}""",
                ),
            ),
        )
        assertEquals("ran", reflexResult)
    }

    // -- status / baselines -------------------------------------------------------------------

    @Test
    fun `status reports sorted ops baseline and foreground place`() = runTest {
        val (plugin, host) = activated()
        val before = plugin.onRemoteCall(ctx("status", args("{}"))).data()
        assertEquals(ScreenAgentPlugin.PLUGIN_ID, before["id"]!!.jsonPrimitive.content)
        assertEquals(
            listOf(
                "act", "act_and_observe", "act_gestures", "act_if_unchanged", "capture_frame",
                "entry_if_unchanged", "exit_if_unchanged", "launch", "observe", "round_if_unchanged", "status", "wait_visual", "watch_frame",
            ),
            (before.getValue("ops") as JsonArray).map { it.jsonPrimitive.content },
        )
        assertFalse(before["hasBaseline"]!!.jsonPrimitive.content.toBoolean())
        assertEquals(TEST_PACKAGE, before["packageName"]!!.jsonPrimitive.content)

        host.vision.frame = lumaFrame(fill = 90)
        plugin.onRemoteCall(ctx("capture_frame", args("{}"), sessionId = "sess-1"))
        val same = plugin.onRemoteCall(ctx("status", args("{}"), sessionId = "sess-1")).data()
        assertTrue(same["hasBaseline"]!!.jsonPrimitive.content.toBoolean())
        val other = plugin.onRemoteCall(ctx("status", args("{}"), sessionId = "sess-2")).data()
        assertFalse(other["hasBaseline"]!!.jsonPrimitive.content.toBoolean())
        // Foreground place still read from the shared signal bus.
        assertEquals(TEST_ACTIVITY, other["activityName"]!!.jsonPrimitive.content)
    }

    @Test
    fun `session baselines evict oldest beyond the cap and follow lru recency`() = runTest {
        val baselines = SessionBaselines(maxSessions = 2)
        val frame = lumaFrame().luma!!
        baselines.put("a", frame)
        baselines.put("b", frame)
        baselines.put("c", frame)
        assertFalse(baselines.contains("a"))
        assertTrue(baselines.contains("b"))
        assertTrue(baselines.contains("c"))

        // Touch b (now most-recent), then insert d: c is the eldest and goes.
        assertNotNull(baselines.get("b"))
        baselines.put("d", frame)
        assertFalse(baselines.contains("c"))
        assertTrue(baselines.contains("b"))
        assertTrue(baselines.contains("d"))
    }
}
