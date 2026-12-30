package riffet.mobile.plugin.screenagent

import riffet.mobile.plugin.ActuatorOp
import riffet.mobile.plugin.GlobalNavAction
import riffet.mobile.plugin.PluginCallContext
import riffet.mobile.plugin.PluginCallResult
import riffet.mobile.plugin.PointNorm
import riffet.mobile.plugin.RectNorm
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

class ScreenAgentPluginTest {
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

    private fun JsonObject.steps(): JsonArray = getValue("steps") as JsonArray

    private fun JsonObject.stepAt(index: Int): JsonObject = steps()[index] as JsonObject

    private fun clickableTree(): riffet.mobile.plugin.UiTreeSnapshot = testSnapshot(
        listOf(
            testNode(
                id = "btn-confirm",
                text = "确定",
                className = "android.widget.Button",
                viewId = "com.example.demo:id/confirm",
                depth = 3,
                indexInParent = 0,
                bounds = RectNorm(200, 760, 880, 840),
                clickable = true,
            ),
            testNode(
                id = "btn-cancel",
                text = "取消",
                className = "android.widget.Button",
                viewId = "com.example.demo:id/cancel",
                depth = 3,
                indexInParent = 1,
                bounds = RectNorm(200, 860, 880, 940),
                clickable = true,
            ),
        ),
    )

    // -- manifest ----------------------------------------------------------------------------

    @Test
    fun `manifest declares the exact generic screen agent contract`() = runTest {
        val (plugin, _) = activated()
        val m = plugin.manifest
        assertEquals("riffet.mobile.screen-agent", m.id)
        assertEquals("通用读屏操控", m.name)
        assertEquals("0.1.0", m.version)
        assertTrue(m.defaultEnabled)
        assertEquals(
            setOf(
                riffet.mobile.plugin.HostPermission.EVENTS_READ,
                riffet.mobile.plugin.HostPermission.NODES_QUERY,
                riffet.mobile.plugin.HostPermission.VISION_CAPTURE,
                riffet.mobile.plugin.HostPermission.ACT_DISCRETE,
                riffet.mobile.plugin.HostPermission.ACT_GESTURE,
                riffet.mobile.plugin.HostPermission.APP_LAUNCH,
                riffet.mobile.plugin.HostPermission.SERVER_BRIDGE,
            ),
            m.permissions,
        )
        assertEquals(
            setOf(
                "observe", "act", "launch",
                "capture_frame", "wait_visual", "act_gestures", "status", "act_if_unchanged", "act_and_observe", "watch_frame",
                "entry_if_unchanged", "round_if_unchanged", "exit_if_unchanged",
            ),
            m.ops,
        )
    }

    // -- observe -----------------------------------------------------------------------------

    @Test
    fun `observe returns a full node list with stable refs`() = runTest {
        val (plugin, host) = activated()
        host.nodes.tree = clickableTree()

        val result = plugin.onRemoteCall(ctx("observe", args("{}")))
        val data = result.data()

        assertEquals(true, data["untrusted"]?.jsonPrimitive?.content?.toBoolean())
        assertEquals("s1", data["snapshotId"]!!.jsonPrimitive.content)
        assertEquals(TEST_PACKAGE, data["package"]!!.jsonPrimitive.content)
        assertNotNull(data["contentHash"])
        val nodes = data.getValue("nodes") as JsonArray
        assertEquals(2, nodes.size)
        assertEquals("@e1", (nodes[0] as JsonObject)["ref"]!!.jsonPrimitive.content)
        assertEquals("@e2", (nodes[1] as JsonObject)["ref"]!!.jsonPrimitive.content)
        assertEquals("button", (nodes[0] as JsonObject)["role"]!!.jsonPrimitive.content)
        assertEquals("confirm", (nodes[0] as JsonObject)["resourceId"]!!.jsonPrimitive.content)
        assertEquals(540, (nodes[0] as JsonObject)["centerX"]!!.jsonPrimitive.content.toInt())
        assertEquals(800, (nodes[0] as JsonObject)["centerY"]!!.jsonPrimitive.content.toInt())
        assertTrue(host.nodes.captures.isNotEmpty())
    }

    @Test
    fun `observe with since returns added changed removed diff`() = runTest {
        val (plugin, host) = activated()
        host.nodes.tree = clickableTree()
        val first = plugin.onRemoteCall(ctx("observe", args("{}"))).data()
        val snapshotId = first["snapshotId"]!!.jsonPrimitive.content

        host.nodes.tree = testSnapshot(
            listOf(
                testNode(
                    id = "btn-confirm",
                    text = "确认",
                    className = "android.widget.Button",
                    viewId = "com.example.demo:id/confirm",
                    depth = 3,
                    indexInParent = 0,
                    bounds = RectNorm(200, 1800, 880, 1980),
                    clickable = true,
                ),
                testNode(
                    id = "btn-new",
                    text = "新增",
                    className = "android.widget.Button",
                    viewId = "com.example.demo:id/new",
                    depth = 3,
                    indexInParent = 2,
                    bounds = RectNorm(200, 2200, 880, 2380),
                    clickable = true,
                ),
            ),
        )
        val second = plugin.onRemoteCall(ctx("observe", args("""{"since":"$snapshotId"}"""))).data()
        val diff = second.getValue("diff") as JsonObject
        val changed = diff.getValue("changed") as JsonArray
        val added = diff.getValue("added") as JsonArray
        val removed = diff.getValue("removed") as JsonArray
        assertEquals(1, changed.size)
        assertEquals("@e1", (changed[0] as JsonObject)["ref"]!!.jsonPrimitive.content)
        assertEquals(1, added.size)
        assertEquals("@e3", (added[0] as JsonObject)["ref"]!!.jsonPrimitive.content)
        assertEquals(listOf("@e2"), removed.map { it.jsonPrimitive.content })
    }

    @Test
    fun `observe uploads screenshot and returns fileId`() = runTest {
        val (plugin, host) = activated()
        host.nodes.tree = clickableTree()
        val uploads = mutableListOf<UploadedFile>()

        val result = plugin.onRemoteCall(
            ctx("observe", args("""{"includeScreenshot":true}"""), uploads = uploads),
        ).data()

        assertEquals("file-1", result["fileId"]!!.jsonPrimitive.content)
        assertEquals(1, uploads.size)
        assertEquals("image/jpeg", uploads.single().mimeType)
        assertTrue(host.vision.captures.isNotEmpty())
    }

    @Test
    fun `blocked foreground returns only blocked marker and never captures or uploads`() = runTest {
        val (plugin, host) = activated()
        host.safety.blockedPackages = setOf(BLOCKED_PACKAGE)
        host.signals.setPlace(BLOCKED_PACKAGE, "com.secret.bank.Main")
        host.nodes.tree = clickableTree()
        val uploads = mutableListOf<UploadedFile>()

        val result = plugin.onRemoteCall(
            ctx("observe", args("""{"includeScreenshot":true}"""), uploads = uploads),
        ).data()

        assertEquals(true, result["untrusted"]!!.jsonPrimitive.content.toBoolean())
        assertEquals(true, result["blocked"]!!.jsonPrimitive.content.toBoolean())
        assertEquals(BLOCKED_PACKAGE, result["package"]!!.jsonPrimitive.content)
        assertFalse(result.containsKey("nodes"))
        assertFalse(result.containsKey("diff"))
        assertFalse(result.containsKey("fileId"))
        assertTrue(host.nodes.captures.isEmpty())
        assertTrue(uploads.isEmpty())
        assertTrue(host.vision.captures.isEmpty())
    }

    @Test
    fun `observe hands off payment surfaces without leaking the tree`() = runTest {
        val (plugin, host) = activated()
        host.safety.forcedVerdict = riffet.mobile.plugin.SafetyVerdict.handoff("pay")

        val result = plugin.onRemoteCall(ctx("observe", args("{}")))
        val error = assertIs<PluginCallResult.Error>(result)
        assertEquals("DEVICE_HANDOFF_REQUIRED", error.code)
        assertTrue(host.nodes.captures.isEmpty())
    }

    // -- act ---------------------------------------------------------------------------------

    @Test
    fun `act runs a mixed batch and reports per-step effects without stoppedAt`() = runTest {
        val (plugin, host) = activated()
        host.nodes.tree = clickableTree()

        val steps = buildJsonArray {
            add(buildJsonObject {
                put("action", "tap"); put("x", 500); put("y", 600)
            })
            add(buildJsonObject { put("action", "back") })
            add(buildJsonObject { put("action", "home") })
            add(buildJsonObject { put("action", "swipe"); put("direction", "up") })
            add(buildJsonObject { put("action", "wait_stable"); put("timeoutMs", 100) })
        }
        val result = plugin.onRemoteCall(
            ctx("act", buildJsonObject { put("steps", steps) }),
        ).data()

        assertEquals(5, (result["steps"] as JsonArray).size)
        for (i in 0..4) {
            val step = result.stepAt(i)
            assertEquals(true, step["ok"]!!.jsonPrimitive.content.toBoolean())
            assertNotNull(step["effect"], "step $i should carry an effect")
        }
        assertFalse(result.containsKey("stoppedAt"))
        assertEquals(
            listOf("tap", "back", "home", "swipe", "wait_stable"),
            (result["steps"] as JsonArray).map { (it as JsonObject)["action"]!!.jsonPrimitive.content },
        )
        // tap → TapPoint; back/home → GlobalAction; swipe → DragStroke; wait_stable → vision only.
        assertTrue(host.actuator.ops[0] is ActuatorOp.TapPoint)
        assertEquals(GlobalNavAction.BACK, (host.actuator.ops[1] as ActuatorOp.GlobalAction).action)
        assertEquals(GlobalNavAction.HOME, (host.actuator.ops[2] as ActuatorOp.GlobalAction).action)
        assertTrue(host.actuator.ops[3] is ActuatorOp.DragStroke)
        assertEquals(1, host.vision.stableWaits)
    }

    @Test
    fun `act taps a ref through ClickNode with the normalized fallback point`() = runTest {
        val (plugin, host) = activated()
        host.nodes.tree = clickableTree()
        plugin.onRemoteCall(ctx("observe", args("{}")))

        val result = plugin.onRemoteCall(
            ctx("act", args("""{"steps":[{"action":"tap","ref":"@e1"}]}""")),
        ).data()

        assertEquals(true, result.stepAt(0)["ok"]!!.jsonPrimitive.content.toBoolean())
        val op = host.actuator.ops.single()
        val click = assertIs<ActuatorOp.ClickNode>(op)
        assertEquals("btn-confirm", click.nodeId)
        assertEquals(PointNorm(540, 800), click.fallbackPoint)
        assertEquals("确定", click.targetLabel)
    }

    @Test
    fun `act cannot reuse a ref when the previous step lost the window`() = runTest {
        val (plugin, host) = activated()
        host.nodes.tree = clickableTree()
        plugin.onRemoteCall(ctx("observe", args("{}")))
        host.actuator.onPerform = { host.nodes.tree = null }

        val result = plugin.onRemoteCall(
            ctx("act", args("""{"steps":[{"action":"back"},{"action":"tap","ref":"@e1"}]}""")),
        ).data()

        assertEquals(1, host.actuator.ops.size)
        assertEquals("REF_EXPIRED", result.stepAt(1)["code"]!!.jsonPrimitive.content)
    }

    @Test
    fun `act coordinate tap clamps and dispatches TapPoint`() = runTest {
        val (plugin, host) = activated()
        host.nodes.tree = clickableTree()

        plugin.onRemoteCall(
            ctx("act", args("""{"steps":[{"action":"tap","x":1200,"y":-5}]}""")),
        )
        val tap = assertIs<ActuatorOp.TapPoint>(host.actuator.ops.single())
        assertEquals(PointNorm(999, 0), tap.point)
    }

    @Test
    fun `act types text via SetText with the ref node id`() = runTest {
        val (plugin, host) = activated()
        val fieldTree = testSnapshot(
            listOf(
                testNode(
                    id = "input",
                    text = "",
                    className = "android.widget.EditText",
                    viewId = "com.example.demo:id/input",
                    depth = 2,
                    indexInParent = 0,
                    editable = true,
                    bounds = RectNorm(100, 500, 900, 700),
                ),
            ),
        )
        host.nodes.tree = fieldTree
        plugin.onRemoteCall(ctx("observe", args("{}")))

        val result = plugin.onRemoteCall(
            ctx("act", args("""{"steps":[{"action":"type","ref":"@e1","text":"hello","submit":true}]}""")),
        ).data()

        assertEquals(true, result.stepAt(0)["ok"]!!.jsonPrimitive.content.toBoolean())
        val setText = assertIs<ActuatorOp.SetText>(host.actuator.ops.single())
        assertEquals("hello", setText.text)
        assertEquals("input", setText.nodeId)
        assertTrue(setText.submit)
    }

    @Test
    fun `act aborts on stale ref and records stoppedAt without performing the tap`() = runTest {
        val (plugin, host) = activated()
        // Observe sees the confirm button labeled 确定.
        host.nodes.queue.add(clickableTree())
        // The act-time tree swaps the slot label to 取消 (list reorder / repurpose).
        host.nodes.queue.add(
            testSnapshot(
                listOf(
                    testNode(
                        id = "btn-confirm",
                        text = "取消",
                        className = "android.widget.Button",
                        viewId = "com.example.demo:id/confirm",
                        depth = 3,
                        indexInParent = 0,
                        bounds = RectNorm(200, 1800, 880, 1980),
                        clickable = true,
                    ),
                    testNode(
                        id = "btn-cancel",
                        text = "确定",
                        className = "android.widget.Button",
                        viewId = "com.example.demo:id/cancel",
                        depth = 3,
                        indexInParent = 1,
                        bounds = RectNorm(200, 2000, 880, 2180),
                        clickable = true,
                    ),
                ),
            ),
        )
        plugin.onRemoteCall(ctx("observe", args("{}")))

        val result = plugin.onRemoteCall(
            ctx("act", args("""{"steps":[{"action":"tap","ref":"@e1"},{"action":"home"}]}""")),
        ).data()

        assertEquals(0, result["stoppedAt"]!!.jsonPrimitive.content.toInt())
        val first = result.stepAt(0)
        assertEquals(false, first["ok"]!!.jsonPrimitive.content.toBoolean())
        assertEquals("REF_EXPIRED", first["code"]!!.jsonPrimitive.content)
        assertEquals(1, (result["steps"] as JsonArray).size) // short-circuit: home never ran
        assertTrue(host.actuator.ops.isEmpty())
    }

    @Test
    fun `act collects obstacle-clear reflex tags into intervenedBy`() = runTest {
        val (plugin, host) = activated()
        host.nodes.tree = clickableTree()
        host.actuator.onPerform = {
            host.arbiter.tryWithReflexSlot(
                ownerId = "reflex-gkd",
                isObstacleClear = true,
                ruleTag = "gkd:com.example.demo:popup",
            ) { }
        }

        val result = plugin.onRemoteCall(
            ctx("act", args("""{"steps":[{"action":"tap","x":500,"y":600}]}""")),
        ).data()

        val intervened = result.getValue("intervenedBy") as JsonArray
        assertTrue(intervened.map { it.jsonPrimitive.content }.contains("gkd:com.example.demo:popup"))
    }

    @Test
    fun `act emergency stop before the batch records stoppedAt and runs nothing`() = runTest {
        val (plugin, host) = activated()
        host.nodes.tree = clickableTree()
        host.safety.stopped = true

        val result = plugin.onRemoteCall(
            ctx("act", args("""{"steps":[{"action":"tap","x":500,"y":600}]}""")),
        ).data()

        assertEquals(0, result["stoppedAt"]!!.jsonPrimitive.content.toInt())
        assertEquals("DEVICE_STOPPED", result.stepAt(0)["code"]!!.jsonPrimitive.content)
        assertTrue(host.actuator.ops.isEmpty())
    }

    @Test
    fun `act emergency stop mid batch short-circuits the remaining steps`() = runTest {
        val (plugin, host) = activated()
        host.nodes.tree = clickableTree()
        host.actuator.onPerform = { host.safety.stopped = true }

        val result = plugin.onRemoteCall(
            ctx(
                "act",
                args("""{"steps":[{"action":"tap","x":500,"y":600},{"action":"back"},{"action":"home"}]}"""),
            ),
        ).data()

        assertEquals(1, result["stoppedAt"]!!.jsonPrimitive.content.toInt())
        assertEquals(2, (result["steps"] as JsonArray).size)
        assertEquals("DEVICE_STOPPED", result.stepAt(1)["code"]!!.jsonPrimitive.content)
        assertEquals(1, host.actuator.ops.size)
    }

    @Test
    fun `act with observe embeds a fresh observation`() = runTest {
        val (plugin, host) = activated()
        host.nodes.tree = clickableTree()

        val result = plugin.onRemoteCall(
            ctx("act", args("""{"steps":[{"action":"back"}],"observe":true}""")),
        ).data()

        assertNotNull(result["observation"])
        assertEquals("s1", result["snapshotId"]!!.jsonPrimitive.content)
    }

    @Test
    fun `act rejects empty and overlong step lists`() = runTest {
        val (plugin, _) = activated()
        val empty = plugin.onRemoteCall(ctx("act", args("""{"steps":[]}""")))
        assertEquals("INVALID_ARGUMENT", empty.errorCode())

        val tooMany = buildJsonArray { repeat(21) { add(buildJsonObject { put("action", "back") }) } }
        val overlong = plugin.onRemoteCall(ctx("act", buildJsonObject { put("steps", tooMany) }))
        assertEquals("INVALID_ARGUMENT", overlong.errorCode())

        val missing = plugin.onRemoteCall(ctx("act", args("{}")))
        assertEquals("INVALID_ARGUMENT", missing.errorCode())
    }

    @Test
    fun `act unknown action fails that step and stops`() = runTest {
        val (plugin, host) = activated()
        host.nodes.tree = clickableTree()
        val result = plugin.onRemoteCall(
            ctx("act", args("""{"steps":[{"action":"explode"}]}""")),
        ).data()
        assertEquals(0, result["stoppedAt"]!!.jsonPrimitive.content.toInt())
        assertEquals("INVALID_ARGUMENT", result.stepAt(0)["code"]!!.jsonPrimitive.content)
        assertTrue(host.actuator.ops.isEmpty())
    }

    // -- launch ------------------------------------------------------------------------------

    @Test
    fun `launch passes the safety gate and launches with a11y quiet settle`() = runTest {
        val (plugin, host) = activated()
        val result = plugin.onRemoteCall(ctx("launch", args("""{"packageName":"com.example.app"}""")))
        val data = result.data()
        assertEquals(true, data["launched"]!!.jsonPrimitive.content.toBoolean())
        assertEquals("com.example.app", data["package"]!!.jsonPrimitive.content)

        val launch = assertIs<ActuatorOp.LaunchApp>(host.actuator.ops.single())
        assertEquals("com.example.app", launch.packageName)
        assertEquals(riffet.mobile.plugin.SettleMode.A11Y_QUIET, host.actuator.settles.single())
        assertEquals(1, host.safety.checks.size)
        assertEquals("com.example.app", host.safety.checks.single().packageName)
    }

    @Test
    fun `launch denies device-blocked packages and never acts`() = runTest {
        val (plugin, host) = activated()
        host.safety.blockedPackages = setOf(BLOCKED_PACKAGE)

        val result = plugin.onRemoteCall(ctx("launch", args("""{"packageName":"$BLOCKED_PACKAGE"}""")))
        assertEquals("DEVICE_NOT_ALLOWED", result.errorCode())
        assertTrue(host.actuator.ops.isEmpty())
    }

    @Test
    fun `launch honours the owner allowlist while blocking off-scope packages`() = runTest {
        val (plugin, host) = activated()
        host.safety.allowlist = setOf("com.allowed.app")

        val allowed = plugin.onRemoteCall(ctx("launch", args("""{"packageName":"com.allowed.app"}""")))
        assertTrue(allowed is PluginCallResult.Ok)
        assertEquals(1, host.actuator.ops.size)

        val denied = plugin.onRemoteCall(ctx("launch", args("""{"packageName":"com.other.app"}""")))
        assertEquals("DEVICE_NOT_ALLOWED", denied.errorCode())
        assertEquals(1, host.actuator.ops.size)
    }

    @Test
    fun `launch requires packageName`() = runTest {
        val (plugin, _) = activated()
        assertEquals("INVALID_ARGUMENT", plugin.onRemoteCall(ctx("launch", args("{}"))).errorCode())
    }
}
