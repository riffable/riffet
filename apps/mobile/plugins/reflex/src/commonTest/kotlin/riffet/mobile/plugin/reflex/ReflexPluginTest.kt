package riffet.mobile.plugin.reflex

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import riffet.mobile.plugin.ActuatorOp
import riffet.mobile.plugin.PluginCallResult
import riffet.mobile.plugin.PointNorm
import riffet.mobile.plugin.RectNorm
import riffet.mobile.plugin.RectPx
import riffet.mobile.plugin.UiNode
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

class ReflexPluginTest {

    private fun skipNode(
        id: String = "skip-node",
        text: String = "跳过",
        viewId: String? = "com.demo:id/skip_btn",
        clickable: Boolean = true,
    ) = UiNode(
        id = id,
        packageName = "com.demo",
        className = "android.widget.TextView",
        text = text,
        viewId = viewId,
        clickable = clickable,
        bounds = RectPx(0, 0, 200, 100),
        normBounds = RectNorm(450, 800, 650, 850),
        enabled = true,
        visibleToUser = true,
        depth = 4,
        indexInParent = 1,
    )

    private fun approvedRule(
        id: String = "r-skip",
        selector: String = "[id='skip_btn']",
        packageName: String = "com.demo",
        cdMs: Long = 0L,
        actionMaximum: Int? = null,
        isObstacleClear: Boolean = true,
        fastQuery: Boolean = true,
        matchTimeMs: Long? = null,
    ) = ReflexRule(
        id = id,
        name = "跳过",
        category = ReflexCategory.AD_SKIP,
        enabled = true,
        approvedByOwner = true,
        appIds = listOf(packageName),
        fastQuery = fastQuery,
        matches = listOf(selector),
        cdMs = cdMs,
        actionMaximum = actionMaximum,
        isObstacleClear = isObstacleClear,
        matchTimeMs = matchTimeMs,
    )

    private fun context(
        op: String,
        args: kotlinx.serialization.json.JsonObject = buildJsonObject { },
        upload: suspend (String, String, ByteArray, Int?, Int?) -> String = { _, _, _, _, _ -> "file-1" },
    ) = riffet.mobile.plugin.PluginCallContext(
        callId = "call-1",
        sessionId = "sess-1",
        op = op,
        args = args,
        deadlineEpochMs = Long.MAX_VALUE,
        uploadFile = upload,
    )

    // --- manifest ------------------------------------------------------------

    @Test
    fun manifestDeclaresExactIdPermissionsAndOps() {
        val plugin = ReflexPlugin()
        assertEquals("riffet.mobile.reflex", plugin.manifest.id)
        assertEquals(
            setOf(
                riffet.mobile.plugin.HostPermission.EVENTS_READ,
                riffet.mobile.plugin.HostPermission.NODES_QUERY,
                riffet.mobile.plugin.HostPermission.VISION_CAPTURE,
                riffet.mobile.plugin.HostPermission.ACT_DISCRETE,
                riffet.mobile.plugin.HostPermission.ACT_GESTURE,
                riffet.mobile.plugin.HostPermission.SERVER_BRIDGE,
                riffet.mobile.plugin.HostPermission.STORAGE,
            ),
            plugin.manifest.permissions,
        )
        assertEquals(
            setOf("snapshot", "rules.list", "rules.propose", "rules.import_gkd", "stats"),
            plugin.manifest.ops,
        )
        // Approval, enablement, and deletion are strictly on-device owner actions.
        assertFalse(plugin.manifest.ops.contains("rules.approve"))
        assertFalse(plugin.manifest.ops.contains("rules.set_enabled"))
        assertFalse(plugin.manifest.ops.contains("rules.delete"))
    }

    // --- happy path -----------------------------------------------------------

    @Test
    fun approvedRuleUsesFastQueryAndClicksNode() = runTest {
        val host = FakeHost()
        val plugin = ReflexPlugin(debounceMs = 0L, actionDelayer = { })
        plugin.onActivate(host)
        host.nodes.viewIdHits["skip_btn"] = listOf(skipNode())
        plugin.installRule(approvedRule())

        plugin.handleSignal(activityChanged("com.demo", "MainActivity", 1_000L))

        assertEquals(1, host.actuator.performed.size)
        val click = host.actuator.performed.single() as ActuatorOp.ClickNode
        assertEquals("skip-node", click.nodeId)
        assertEquals(PointNorm(550, 825), click.fallbackPoint)
        assertTrue(host.nodes.viewIdCalls.contains("skip_btn"))
        assertEquals(0, host.nodes.captureCount, "flat id selector must not capture the tree")
        assertEquals(1, plugin.statsSnapshot().totalHits)
        assertTrue(plugin.statsSnapshot().events.single().viaFastQuery)
        plugin.onDeactivate()
    }

    @Test
    fun relationalSelectorFallsBackToTreeSnapshot() = runTest {
        val host = FakeHost()
        val plugin = ReflexPlugin(debounceMs = 0L, actionDelayer = { })
        plugin.onActivate(host)

        val b = TreeBuilder()
        val root = b.add("root", className = "android.widget.FrameLayout", children = listOf("ad"))
        val ad = b.add("ad", className = "android.widget.FrameLayout", parent = "root", children = listOf("skip"), depth = 1)
        b.add("skip", text = "跳过", viewId = "com.demo:id/skip_btn", clickable = true, parent = "ad", depth = 2)
        host.nodes.tree = b.snapshot()

        plugin.installRule(approvedRule(selector = "FrameLayout > TextView[text='跳过']"))
        plugin.handleSignal(activityChanged("com.demo", "MainActivity"))

        assertEquals(1, host.actuator.performed.size)
        assertEquals(1, host.nodes.captureCount)
        val event = plugin.statsSnapshot().events.single()
        assertFalse(event.viaFastQuery)
        plugin.onDeactivate()
    }

    // --- approval gate --------------------------------------------------------

    @Test
    fun remoteDraftIsUnapprovedAndNeverExecutesUntilLocalApproval() = runTest {
        val host = FakeHost()
        val plugin = ReflexPlugin(debounceMs = 0L, actionDelayer = { })
        plugin.onActivate(host)
        host.nodes.textHits["跳过"] = listOf(skipNode())

        val draftArgs = buildJsonObject {
            put("id", "draft-1")
            put("name", "Agent 草稿")
            putJsonArray("appIds") { add(JsonPrimitive("com.demo")) }
            putJsonArray("anyMatches") { add(JsonPrimitive("[text='跳过']")) }
        }
        val proposed = plugin.onRemoteCall(context("rules.propose", draftArgs))
        assertTrue(proposed is PluginCallResult.Ok)
        val data = (proposed as PluginCallResult.Ok).data
        assertEquals(false, data["approvedByOwner"]!!.let { (it as JsonPrimitive).boolean })
        assertEquals(false, (data["enabled"] as JsonPrimitive).boolean)

        // Remote enable must be refused while unapproved.
        val enable = plugin.onRemoteCall(
            context("rules.set_enabled", buildJsonObject {
                put("id", "draft-1"); put("enabled", true)
            }),
        )
        assertTrue(enable is PluginCallResult.Error)
        assertEquals("UNKNOWN_OP", (enable as PluginCallResult.Error).code)

        // Signal with the draft present -> nothing clicked.
        plugin.handleSignal(activityChanged("com.demo"))
        assertTrue(host.actuator.performed.isEmpty())
        assertEquals(0, plugin.statsSnapshot().totalHits)

        // Local owner approval + enable -> now it fires.
        val approved = plugin.approveRule("draft-1", enabled = true)
        assertNotNull(approved)
        assertTrue(approved!!.approvedByOwner)
        assertTrue(approved.enabled)

        // Remote propose must NOT overwrite an already owner-approved rule by id.
        val overwrite = plugin.onRemoteCall(
            context("rules.propose", buildJsonObject {
                put("id", "draft-1")
                put("name", "overwrite attempt")
                putJsonArray("appIds") { add(JsonPrimitive("com.demo")) }
                putJsonArray("matches") { add(JsonPrimitive("TextView[id='skip_btn']")) }
            }),
        )
        assertTrue(overwrite is PluginCallResult.Error)
        assertEquals("RULE_APPROVED_PROTECTED", (overwrite as PluginCallResult.Error).code)

        plugin.handleSignal(activityChanged("com.demo"))
        assertEquals(1, host.actuator.performed.size)
        plugin.onDeactivate()
    }

    // --- arbiter --------------------------------------------------------------

    @Test
    fun exclusiveArbiterLeaseBlocksReflex() = runTest {
        val host = FakeHost()
        val plugin = ReflexPlugin(debounceMs = 0L, actionDelayer = { })
        plugin.onActivate(host)
        host.nodes.viewIdHits["skip_btn"] = listOf(skipNode())
        plugin.installRule(approvedRule())

        val entered = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        val lease = async {
            host.arbiter.withExclusiveLease("screen-agent", allowObstacleClear = false) {
                entered.complete(Unit)
                release.await()
                "lease-done"
            }
        }
        entered.await()

        plugin.handleSignal(activityChanged("com.demo"))

        assertTrue(host.actuator.performed.isEmpty())
        assertEquals(1, plugin.statsSnapshot().blockedArbiter)
        assertEquals("blocked_arbiter", plugin.statsSnapshot().events.single().outcome)

        release.complete(Unit)
        lease.await()
        plugin.onDeactivate()
    }

    @Test
    fun obstacleClearRuleRunsInsideAllowedExclusiveLease() = runTest {
        val host = FakeHost()
        val plugin = ReflexPlugin(debounceMs = 0L, actionDelayer = { })
        plugin.onActivate(host)
        host.nodes.viewIdHits["skip_btn"] = listOf(skipNode())
        plugin.installRule(approvedRule(isObstacleClear = true))

        val entered = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        val lease = async {
            host.arbiter.withExclusiveLease("screen-agent", allowObstacleClear = true) {
                entered.complete(Unit)
                release.await()
                "lease-done"
            }
        }
        entered.await()

        plugin.handleSignal(activityChanged("com.demo"))
        assertEquals(1, host.actuator.performed.size)

        release.complete(Unit)
        val (_, interventions) = lease.await()
        assertEquals(listOf("reflex:r-skip"), interventions)
        plugin.onDeactivate()
    }

    // --- safety --------------------------------------------------------------

    @Test
    fun paymentSurfaceHandoffBlocksAction() = runTest {
        val host = FakeHost()
        val plugin = ReflexPlugin(debounceMs = 0L, actionDelayer = { })
        plugin.onActivate(host)
        host.nodes.viewIdHits["skip_btn"] = listOf(skipNode())
        plugin.installRule(approvedRule(packageName = "com.android.vending"))

        plugin.handleSignal(activityChanged("com.android.vending", "BillingActivity"))

        assertTrue(host.actuator.performed.isEmpty())
        assertEquals(1, plugin.statsSnapshot().blockedSafety)
        val check = host.safety.checks.single()
        assertEquals("com.android.vending", check.pkg)
        plugin.onDeactivate()
    }

    @Test
    fun iapPromptTextTriggersSafetyHandoff() = runTest {
        val host = FakeHost()
        val plugin = ReflexPlugin(debounceMs = 0L, actionDelayer = { })
        plugin.onActivate(host)
        // The matched node itself carries a payment keyword.
        host.nodes.textHits["立即支付"] = listOf(skipNode(text = "立即支付"))
        plugin.installRule(approvedRule(selector = "[text='立即支付']"))

        plugin.handleSignal(activityChanged("com.demo", "ShopActivity"))

        assertTrue(host.actuator.performed.isEmpty())
        assertEquals(1, plugin.statsSnapshot().blockedSafety)
        plugin.onDeactivate()
    }

    // --- rate limiting --------------------------------------------------------

    @Test
    fun actionMaximumStopsRepeatClicksUntilPageChange() = runTest {
        val host = FakeHost()
        host.now = 0L
        val plugin = ReflexPlugin(debounceMs = 0L, actionDelayer = { })
        plugin.onActivate(host)
        host.nodes.viewIdHits["skip_btn"] = listOf(skipNode())
        plugin.installRule(approvedRule(cdMs = 0L, actionMaximum = 2))

        plugin.handleSignal(activityChanged("com.demo", "A")); host.now = 10
        plugin.handleSignal(activityChanged("com.demo", "A")); host.now = 20
        plugin.handleSignal(activityChanged("com.demo", "A"))

        assertEquals(2, host.actuator.performed.size)
        assertEquals(1, plugin.statsSnapshot().blockedLimit)

        // New activity resets the per-page cap.
        host.now = 100
        plugin.handleSignal(activityChanged("com.demo", "B"))
        assertEquals(3, host.actuator.performed.size)
        plugin.onDeactivate()
    }

    @Test
    fun cooldownSuppressesImmediateRepeat() = runTest {
        val host = FakeHost()
        host.now = 0L
        val plugin = ReflexPlugin(debounceMs = 0L, actionDelayer = { })
        plugin.onActivate(host)
        host.nodes.viewIdHits["skip_btn"] = listOf(skipNode())
        plugin.installRule(approvedRule(cdMs = 1_000L))

        plugin.handleSignal(activityChanged("com.demo", "A"))
        host.now = 500
        plugin.handleSignal(activityChanged("com.demo", "A"))
        host.now = 1_000
        plugin.handleSignal(activityChanged("com.demo", "A"))

        assertEquals(2, host.actuator.performed.size)
        plugin.onDeactivate()
    }

    // --- remote snapshot / import / delete / stats ----------------------------

    @Test
    fun snapshotReturnsPlaceTreeAndUploadedFileId() = runTest {
        val host = FakeHost()
        val plugin = ReflexPlugin(debounceMs = 0L)
        plugin.onActivate(host)
        val place = riffet.mobile.plugin.ForegroundPlace("com.demo", "MainActivity")
        host.signals.setPlace(place)
        val b = TreeBuilder()
        b.add("n1", text = "跳过", viewId = "com.demo:id/skip")
        host.nodes.tree = b.snapshot()

        var uploadedName: String? = null
        var uploadedBytes: ByteArray? = null
        val result = plugin.onRemoteCall(
            context(
                "snapshot",
                buildJsonObject { put("includeScreenshot", true) },
                upload = { name, _, bytes, _, _ ->
                    uploadedName = name
                    uploadedBytes = bytes
                    "file-42"
                },
            ),
        )
        val data = (result as PluginCallResult.Ok).data
        assertEquals("file-42", (data["screenshotFileId"] as JsonPrimitive).content)
        assertNotNull(data["tree"])
        assertTrue(data["tree"].toString().contains("跳过"))
        assertNotNull(uploadedName)
        assertTrue(uploadedBytes!!.isNotEmpty())
        assertEquals(1, host.vision.captureCount)
        plugin.onDeactivate()
    }

    @Test
    fun importGkdListDeleteAndStatsRoundTrip() = runTest {
        val host = FakeHost()
        val plugin = ReflexPlugin(debounceMs = 0L)
        plugin.onActivate(host)

        val subscription = """
            {"apps":[{"id":"com.x","groups":[{"key":1,"name":"g","rules":[
              {"key":1,"matches":"[text='跳过']"}
            ]}]}]}
        """.trimIndent()
        val imported = plugin.onRemoteCall(
            context("rules.import_gkd", buildJsonObject { put("subscription", subscription) }),
        )
        val importData = (imported as PluginCallResult.Ok).data
        assertEquals(1, (importData["imported"] as JsonPrimitive).int)

        // Remote GKD imports are always disabled drafts, regardless of the subscription enable flag.
        val importedRule = plugin.currentRules().first { it.id == "gkd:com.x:g1:r1" }
        assertFalse(importedRule.enabled)
        assertFalse(importedRule.approvedByOwner)

        val list = plugin.onRemoteCall(context("rules.list")) as PluginCallResult.Ok
        // 2 built-in templates + 1 imported.
        assertTrue((list.data["count"] as JsonPrimitive).int >= 3)
        assertTrue(list.data.toString().contains("gkd:com.x:g1:r1"))

        val stats = plugin.onRemoteCall(context("stats")) as PluginCallResult.Ok
        assertNotNull(stats.data["totalHits"])

        val deletedRemote = plugin.onRemoteCall(
            context("rules.delete", buildJsonObject { put("id", "gkd:com.x:g1:r1") }),
        )
        assertTrue(deletedRemote is PluginCallResult.Error)
        assertEquals("UNKNOWN_OP", (deletedRemote as PluginCallResult.Error).code)

        // Local owner delete succeeds.
        assertTrue(plugin.deleteRuleLocal("gkd:com.x:g1:r1"))
        val list2 = plugin.onRemoteCall(context("rules.list")) as PluginCallResult.Ok
        assertFalse(list2.data.toString().contains("gkd:com.x:g1:r1"))
        plugin.onDeactivate()
    }

    @Test
    fun snapshotBlockedWhenSafetyGateDenies() = runTest {
        val host = FakeHost()
        host.safety.forced = riffet.mobile.plugin.SafetyVerdict.deny("DEVICE_NOT_ALLOWED", "Blocked banking app")
        val plugin = ReflexPlugin(debounceMs = 0L)
        plugin.onActivate(host)
        host.signals.setPlace(riffet.mobile.plugin.ForegroundPlace("com.eg.android.AlipayGphone", "Main"))

        val res = plugin.onRemoteCall(context("snapshot", buildJsonObject { put("includeScreenshot", true) }))
        assertTrue(res is PluginCallResult.Error)
        assertEquals("DEVICE_NOT_ALLOWED", (res as PluginCallResult.Error).code)
        assertEquals(0, host.vision.captureCount)
        plugin.onDeactivate()
    }

    // --- live subscription wiring --------------------------------------------

    @Test
    fun activatedPluginReactsToEmittedActivitySignal() = runTest {
        val host = FakeHost()
        val plugin = ReflexPlugin(debounceMs = 1L, actionDelayer = { }, externalScope = this)
        plugin.onActivate(host)
        host.nodes.viewIdHits["skip_btn"] = listOf(skipNode())
        plugin.installRule(approvedRule())

        // Let the lazily-dispatched collector subscribe before publishing.
        advanceUntilIdle()
        host.signals.emit(activityChanged("com.demo", "MainActivity"))
        advanceUntilIdle()

        assertEquals(1, host.actuator.performed.size)
        plugin.onDeactivate()
    }
}
