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
        val action = args("""{"frameId":"$frameId","gestures":[{"type":"tap","point":{"x":100,"y":200}}]}""")

        val other = plugin.onRemoteCall(ctx("act_if_unchanged", action, sessionId = "sess-2"))
        assertEquals("FRAME_EXPIRED", other.errorCode())
        assertTrue(host.actuator.ops.isEmpty())

        plugin.onRemoteCall(ctx("act_if_unchanged", action)).data()
        val tap = assertIs<ActuatorOp.TapPoint>(host.actuator.ops.single())
        assertEquals(PointNorm(100, 200), tap.point)
        val dispatchedFrame = assertNotNull(tap.frame)

        val repeated = plugin.onRemoteCall(ctx("act_if_unchanged", action))
        assertEquals("FRAME_EXPIRED", repeated.errorCode())
        assertEquals(1, host.actuator.ops.size)

        // The same check also runs at the Android input boundary after reading overlay texts.
        plugin.revoke()
        plugin.onActivate(host)
        assertEquals(ScreenAgentErrors.NOT_ALLOWED, dispatchedFrame.rejection(host.signals.activePlace())?.code)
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
        assertEquals("FRAME_EXPIRED", plugin.onRemoteCall(action).errorCode())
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
        assertEquals("FRAME_EXPIRED", stale.errorCode())
        assertTrue(host.actuator.ops.isEmpty())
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
        assertEquals("FRAME_EXPIRED", plugin.onRemoteCall(ctx("act_if_unchanged", tap)).errorCode())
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
                "act", "act_gestures", "act_if_unchanged", "capture_frame", "launch",
                "observe", "status", "wait_visual", "watch_frame",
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
