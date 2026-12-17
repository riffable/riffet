package riffet.mac

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpMethod
import io.ktor.http.content.TextContent
import io.ktor.http.headersOf
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import riffet.contracts.DeviceCall
import riffet.contracts.DeviceCallOutcome
import riffet.contracts.DeviceCapability
import riffet.contracts.DeviceErrorCode
import riffet.contracts.FILE_BUDGET_INLINE_ATTACHMENT_BYTES
import riffet.shared.AppPreferences
import riffet.shared.DeviceAppearanceSnapshot
import riffet.shared.ForegroundAppearance
import riffet.shared.RiffetApi
import riffet.shared.RiskCategory
import riffet.shared.ScreenNode
import riffet.shared.ScreenRefs
import riffet.shared.ThemeMode
import riffet.shared.installRiffetClient
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** The Mac's control switch and Accessibility permission decide which T0/T1 capabilities are reported and served. */
class MacDeviceTest {
    private class MemoryPreferences : AppPreferences {
        private val values = mutableMapOf<String, String>()
        override fun themeMode() = ThemeMode.SYSTEM
        override fun setThemeMode(mode: ThemeMode) {}
        override fun string(key: String) = values[key]
        override fun setString(key: String, value: String?) {
            if (value == null) values.remove(key) else values[key] = value
        }
    }

    private class Actions(
        var accessibility: Boolean = false,
        var approveConfirmation: Boolean = true,
        var screenRead: MacScreenRead? = null,
    ) : MacDeviceActions {
        var started = 0
        var clicks = 0
        var launches = 0
        var confirmations = 0

        override fun capabilities(): List<String> = buildList {
            addAll(listOf("notify", "clipboard.read", "clipboard.write", "open_url", "window.capture"))
            if (accessibility) addAll(listOf(DeviceCapability.SCREEN_OBSERVE, DeviceCapability.SCREEN_ACT, DeviceCapability.APP_LAUNCH))
        }

        override fun accessibilityGranted(): Boolean = accessibility
        override fun screenLocked(): Boolean = false
        override fun notify(callId: String, sessionId: String, title: String?, body: String, reply: MacActionReply) { started++ }
        override fun clipboardRead(callId: String, reply: MacActionReply) { started++ }
        override fun clipboardWrite(callId: String, text: String, reply: MacActionReply) { started++ }
        override fun openUrl(callId: String, url: String, reply: MacActionReply) { started++ }
        override fun listWindows(callId: String, reply: MacActionReply) { started++ }
        override fun captureWindow(callId: String, windowId: Long, attempt: Int, reply: MacActionReply) { started++ }

        override fun observeScreen(callId: String, windowId: Long, maxNodes: Int, maxDepth: Int, reply: MacActionReply) {
            started++
            val read = screenRead
            if (read != null) reply.screen(read) else reply.failed("no screen fixture")
        }

        override fun performClick(callId: String, elementId: String?, x: Int, y: Int, longPress: Boolean, reply: MacActionReply) {
            started++
            clicks++
            reply.done()
        }

        override fun performType(callId: String, elementId: String?, text: String, submit: Boolean, reply: MacActionReply) {
            started++
            reply.text("match")
        }

        override fun performShortcut(callId: String, key: String, modifiers: List<String>, reply: MacActionReply) {
            started++
            reply.done()
        }

        override fun performScroll(callId: String, x: Int, y: Int, direction: String, reply: MacActionReply) {
            started++
            reply.done()
        }

        override fun confirmSensitiveAction(callId: String, reason: String, reply: MacActionReply) {
            confirmations++
            reply.confirmed(approveConfirmation)
        }

        override fun listApps(callId: String, query: String?, reply: MacActionReply) {
            started++
            reply.apps(listOf(MacInstalledApp("com.apple.Safari", "Safari")))
        }

        override fun launchApp(callId: String, bundleId: String?, appName: String?, reply: MacActionReply) {
            started++
            launches++
            reply.launched(MacAppLaunchResult(bundleId ?: "com.apple.Safari", appName ?: "Safari", true, null, null))
        }

        override fun cancel(callId: String) = Unit
        override fun cancelAll() = Unit
    }

    private val reports = mutableListOf<String>()
    private val client = HttpClient(MockEngine { request ->
        if (request.method == HttpMethod.Put) {
            reports += (request.body as TextContent).text
            respond("""{"id":"d","name":"Mac","createdAt":"2026-11-20T00:00:00Z"}""", headers = headersOf(HttpHeaders.ContentType, "application/json"))
        } else {
            respond(": connected\n\n", headers = headersOf(HttpHeaders.ContentType, "text/event-stream"))
        }
    }) { installRiffetClient() }
    private val api = RiffetApi(client, "http://localhost", { "wkn_0123456789abcdef_secret" })

    private suspend fun until(done: () -> Boolean) = withTimeout(10_000) { while (!done()) delay(10) }

    private fun countNodes(node: ScreenNode): Int = 1 + node.children.sumOf(::countNodes)
    private fun maxDepthOf(node: ScreenNode): Int = if (node.children.isEmpty()) 0 else 1 + node.children.maxOf(::maxDepthOf)

    private fun axNode(
        role: String = "AXGroup",
        title: String? = null,
        clickable: Boolean = false,
        editable: Boolean = false,
        secret: Boolean = false,
        actions: List<String> = emptyList(),
        children: List<MacAxNode> = emptyList(),
        elementId: String? = null,
    ) = MacAxNode(
        role = role, title = title, desc = null, hint = null, identifier = null,
        left = 10, top = 20, right = 110, bottom = 60,
        clickable = clickable, longClickable = false, editable = editable, scrollable = false,
        checkable = false, checked = false, selected = false, focused = false, enabled = true,
        secret = secret, actions = actions, children = children, elementId = elementId,
    )

    @Test
    fun controlOffStillReportsOnlineWithAllowControlFalseAndNoT0() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val actions = Actions(accessibility = false)
        val device = MacDevice(scope, ForegroundAppearance(scope, "mac"))
        device.configure("test", actions)
        device.install(api) { true }
        try {
            device.setControlAllowed(api, false)
            until { reports.isNotEmpty() }
            // The stream stays up and the device registers even with control off.
            assertTrue(reports.last().contains("\"allowControl\":false"), reports.last())
            assertFalse(reports.last().contains("clipboard"), reports.last())

            device.setControlAllowed(api, true)
            until { reports.last().contains("clipboard.read") && reports.last().contains("\"allowControl\":true") }
            assertFalse(reports.last().contains("screen.observe"), reports.last())

            device.setControlAllowed(api, false)
            until { reports.last().contains("\"allowControl\":false") && !reports.last().contains("clipboard") }
            assertEquals(0, actions.started)
        } finally {
            device.setControlAllowed(api, false)
            device.clear()
            scope.cancel()
        }
    }

    @Test
    fun appearanceIsReportedIndependentlyOfControl() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val appearance = ForegroundAppearance(scope, "mac")
        appearance.configure("test", "installation-1") { _, _, _ ->
            DeviceAppearanceSnapshot(themeId = "paper", mode = "light", themes = emptyList())
        }
        val device = MacDevice(scope, appearance)
        device.configure("test", Actions())
        try {
            appearance.install(api) { true }
            assertTrue(appearance.setAllowed(api, true))
            appearance.foreground(true)
            device.install(api) { true }
            device.setControlAllowed(api, false)
            until { reports.any { it.contains(DeviceCapability.RIFFET_APPEARANCE) } }
            val report = reports.last { it.contains(DeviceCapability.RIFFET_APPEARANCE) }
            assertTrue(report.contains("\"allowControl\":false"), report)
            assertTrue(report.contains(DeviceCapability.RIFFET_APPEARANCE), report)
            assertFalse(report.contains("window.capture"), report)
            assertFalse(report.contains("clipboard.read"), report)
        } finally {
            device.clear()
            appearance.clear()
            scope.cancel()
        }
    }

    @Test
    fun t1CapabilitiesRequireBothControlAndAccessibilityPermission() = runBlocking {
        val all = listOf(
            DeviceCapability.CLIPBOARD_READ,
            DeviceCapability.WINDOW_CAPTURE,
            DeviceCapability.SCREEN_OBSERVE,
            DeviceCapability.SCREEN_ACT,
            DeviceCapability.APP_LAUNCH,
        )
        assertEquals(emptyList(), MacT1Validation.filterCapabilities(all, control = false, accessibilityGranted = false, appearanceUsable = false))
        assertEquals(emptyList(), MacT1Validation.filterCapabilities(all, control = false, accessibilityGranted = true, appearanceUsable = false))
        assertEquals(
            listOf(DeviceCapability.CLIPBOARD_READ, DeviceCapability.WINDOW_CAPTURE),
            MacT1Validation.filterCapabilities(all, control = true, accessibilityGranted = false, appearanceUsable = false),
        )
        assertEquals(
            all,
            MacT1Validation.filterCapabilities(all, control = true, accessibilityGranted = true, appearanceUsable = false),
        )

        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val actions = Actions(accessibility = false)
        val device = MacDevice(scope, ForegroundAppearance(scope, "mac"))
        device.configure("test", actions)
        device.install(api) { true }
        try {
            device.setControlAllowed(api, true)
            until { reports.isNotEmpty() }
            assertTrue(reports.last().contains("clipboard.read"), reports.last())
            assertFalse(reports.last().contains("screen.observe"), reports.last())
            assertFalse(reports.last().contains("screen.act"), reports.last())
            assertFalse(reports.last().contains("app.launch"), reports.last())

            val before = reports.size
            actions.accessibility = true
            device.refresh()
            until { reports.size > before }
            assertTrue(reports.last().contains("screen.observe"), reports.last())
            assertTrue(reports.last().contains("screen.act"), reports.last())
            assertTrue(reports.last().contains("app.launch"), reports.last())
        } finally {
            device.setControlAllowed(api, false)
            device.clear()
            scope.cancel()
        }
    }

    @Test
    fun windowCaptureBudgetAccountsForBase64ExpansionAndEnvelope() {
        val budget = FILE_BUDGET_INLINE_ATTACHMENT_BYTES
        // Largest raw size whose base64 (4/3) plus the envelope reserve still fits exactly.
        val maxRaw = 3 * ((budget - WindowCaptureBudget.ENVELOPE_RESERVE_BYTES) / 4)
        assertTrue(WindowCaptureBudget.fits(maxRaw))
        assertFalse(WindowCaptureBudget.fits(maxRaw + 1))
        // The budget itself as raw bytes already expands past the ceiling.
        assertFalse(WindowCaptureBudget.fits(budget))
        assertTrue(WindowCaptureBudget.fits(0))
    }

    @Test
    fun treePruningEnforcesNodeCapDepthCapAndRedactsSecrets() {
        val deepLeaf = axNode(role = "AXStaticText", title = "too deep")
        val level3 = axNode(role = "AXGroup", children = listOf(deepLeaf))
        val level2 = axNode(role = "AXGroup", children = listOf(level3))
        val secretField = axNode(role = "AXSecureTextField", title = "super-secret-password", editable = true, secret = true)
        val button = axNode(
            role = "AXButton",
            title = "Submit",
            clickable = true,
            actions = listOf("AXPress", "AXShowMenu", "AXPress"),
            elementId = "ax7",
        )
        val wideSiblings = (1..10).map { idx -> axNode(role = "AXStaticText", title = "row $idx") }
        val root = axNode(role = "AXWindow", children = listOf(secretField, button, level2) + wideSiblings)

        val pruned = MacScreenTree.prune(root, maxNodes = 6, maxDepth = 2)
        assertTrue(countNodes(pruned) <= 6, "Expected at most 6 nodes, got ${countNodes(pruned)}")
        assertTrue(maxDepthOf(pruned) <= 2, "Expected max depth 2, got ${maxDepthOf(pruned)}")

        val fullPruned = MacScreenTree.prune(root, maxNodes = 50, maxDepth = 2)
        assertTrue(maxDepthOf(fullPruned) <= 2)
        val secretNode = fullPruned.children.first()
        assertTrue(secretNode.password)
        assertNull(secretNode.text)

        val buttonNode = fullPruned.children[1]
        assertEquals("ax.button", buttonNode.className)
        assertEquals(listOf("AXPress", "AXShowMenu"), buttonNode.actions)
        assertEquals("ax7", buttonNode.handle)

        val refs = ScreenRefs()
        val read = MacScreenTree.toScreenRead(
            MacScreenRead(
                windows = listOf(MacAxWindow(10, "app", "com.apple.Safari", "Safari", "Demo", true, root)),
                originX = 0, originY = 0, width = 1440, height = 900,
            ),
            maxNodes = 50,
            maxDepth = 2,
        )
        val observation = refs.observe(refs.snapshot(read), since = null)
        assertEquals(JsonPrimitive(true), observation["untrusted"])
        val jsonText = observation.toString()
        assertFalse(jsonText.contains("super-secret-password"), "Secret field text must never appear in observation")
        assertTrue(jsonText.contains("AXPress"), "Executable AX actions should be included in observation")
    }

    @Test
    fun t1ParameterValidationRejectsPathsShellArgsAndDangerousShortcuts() {
        assertEquals("com.apple.Safari", MacT1Validation.validateBundleId("com.apple.Safari"))
        assertEquals("com.jetbrains.intellij-ce", MacT1Validation.validateBundleId("com.jetbrains.intellij-ce"))
        assertNull(MacT1Validation.validateBundleId("/Applications/Safari.app"))
        assertNull(MacT1Validation.validateBundleId("com.apple.Safari; rm -rf /"))
        assertNull(MacT1Validation.validateBundleId("../etc/passwd"))
        assertNull(MacT1Validation.validateBundleId(""))

        assertEquals("Visual Studio Code", MacT1Validation.validateAppName(" Visual Studio Code "))
        assertNull(MacT1Validation.validateAppName("/bin/sh"))
        assertNull(MacT1Validation.validateAppName("../Terminal"))
        assertNull(MacT1Validation.validateAppName("--open"))
        assertNull(MacT1Validation.validateAppName(".hidden"))
        assertNull(MacT1Validation.validateAppName("app:arg"))

        assertNotNull(MacT1Validation.parseShortcutCombo("cmd+c"))
        assertEquals(MacShortcut("p", listOf("command", "shift")), MacT1Validation.parseShortcutCombo("command+shift+p"))
        assertNull(MacT1Validation.parseShortcutCombo("cmd+space"))
        assertNull(MacT1Validation.parseShortcutCombo("cmd+opt+esc"))
        assertNull(MacT1Validation.parseShortcutCombo("ctrl+cmd+q"))
        assertNull(MacT1Validation.parseShortcutCombo("cmd+shift+q"))
        assertNull(MacT1Validation.parseShortcutCombo("cmd+unknownkey"))
        assertNull(MacT1Validation.validateShortcut("c", listOf("super")))

        assertEquals(RiskCategory.DELETE, MacT1Validation.classifyShortcutRisk(MacT1Validation.parseShortcutCombo("cmd+delete")!!))
        assertEquals(RiskCategory.SEND, MacT1Validation.classifyShortcutRisk(MacT1Validation.parseShortcutCombo("cmd+return")!!))
        assertEquals(RiskCategory.DELETE, MacT1Validation.classifyShortcutRisk(MacT1Validation.parseShortcutCombo("cmd+q")!!))
        assertNull(MacT1Validation.classifyShortcutRisk(MacT1Validation.parseShortcutCombo("cmd+c")!!))

        assertEquals(42L, MacT1Validation.validateWindowId(JsonPrimitive(42)))
        assertNull(MacT1Validation.validateWindowId(JsonPrimitive(0)))
        assertNull(MacT1Validation.validateWindowId(JsonPrimitive(-5)))
        assertNull(MacT1Validation.validateWindowId(JsonPrimitive("42")))
    }

    @Test
    fun screenGateEnforcesAccessibilityPermissionPathSafetyAndSensitiveConfirmation() = runBlocking {
        val gate = MacScreenGate(MemoryPreferences())
        val sendButton = axNode(role = "AXButton", title = "Send", clickable = true, actions = listOf("AXPress"), elementId = "ax1")
        val payButton = axNode(role = "AXButton", title = "Pay now", clickable = true, actions = listOf("AXPress"), elementId = "ax2")
        val root = axNode(role = "AXWindow", children = listOf(sendButton, payButton))
        val screen = MacScreenRead(
            windows = listOf(MacAxWindow(1, "app", "com.example.Mail", "Mail", "Compose", true, root)),
            originX = 0, originY = 0, width = 1000, height = 1000,
        )

        suspend fun runCall(actions: Actions, call: DeviceCall): DeviceCallOutcome =
            gate.execute(
                call = call,
                actions = actions,
                awaitAction = { start ->
                    val reply = MacActionReply()
                    start(reply)
                    reply.outcome.await()
                },
                captureWindow = { DeviceCallOutcome.failure(DeviceErrorCode.CAPABILITY_MISSING, "no screen recording") },
            )

        // 1. Missing Accessibility permission returns structured CAPABILITY_MISSING.
        val noAccess = Actions(accessibility = false, screenRead = screen)
        val observeDenied = runCall(noAccess, DeviceCall("c1", "s1", DeviceCapability.SCREEN_OBSERVE, JsonObject(emptyMap()), "2999-01-01T00:00:00Z", "2026-12-18T00:00:00Z"))
        assertFalse(observeDenied.ok)
        assertEquals(DeviceErrorCode.CAPABILITY_MISSING, observeDenied.code)

        // 2. app.launch rejects arbitrary executable paths before reaching Swift.
        val allowed = Actions(accessibility = true, approveConfirmation = false, screenRead = screen)
        val badLaunch = runCall(
            allowed,
            DeviceCall("c2", "s1", DeviceCapability.APP_LAUNCH, buildJsonObject { put("name", "/bin/sh") }, "2999-01-01T00:00:00Z", "2026-12-18T00:00:00Z"),
        )
        assertFalse(badLaunch.ok)
        assertEquals(DeviceErrorCode.FAILED, badLaunch.code)
        assertEquals(0, allowed.launches)

        // 3. Observe first so refs are populated, then tap "Send" when Touch ID is declined -> DEVICE_DENIED without clicking.
        val observed = runCall(allowed, DeviceCall("c3", "s1", DeviceCapability.SCREEN_OBSERVE, JsonObject(emptyMap()), "2999-01-01T00:00:00Z", "2026-12-18T00:00:00Z"))
        assertTrue(observed.ok)
        val windows = observed.result!!["windows"] as JsonArray
        val nodes = (windows[0] as JsonObject)["nodes"] as JsonArray
        val sendRef = (nodes.first { ((it as JsonObject)["text"] as? JsonPrimitive)?.content == "Send" } as JsonObject)["ref"]!!.let { (it as JsonPrimitive).content }
        val payRef = (nodes.first { ((it as JsonObject)["text"] as? JsonPrimitive)?.content == "Pay now" } as JsonObject)["ref"]!!.let { (it as JsonPrimitive).content }

        val sendAct = runCall(
            allowed,
            DeviceCall(
                "c4", "s1", DeviceCapability.SCREEN_ACT,
                buildJsonObject { put("steps", buildJsonArray { add(buildJsonObject { put("action", "tap"); put("ref", sendRef) }) }) },
                "2999-01-01T00:00:00Z", "2026-12-18T00:00:00Z",
            ),
        )
        assertTrue(sendAct.ok)
        assertEquals(JsonPrimitive(0), sendAct.result!!["stoppedAt"])
        val sendSteps = sendAct.result!!["steps"] as JsonArray
        assertEquals(JsonPrimitive(DeviceErrorCode.DENIED), (sendSteps[0] as JsonObject)["code"])
        assertEquals(1, allowed.confirmations)
        assertEquals(0, allowed.clicks)

        // 4. Tapping "Pay now" always triggers HANDOFF_REQUIRED without Touch ID or click.
        val payAct = runCall(
            allowed,
            DeviceCall(
                "c5", "s1", DeviceCapability.SCREEN_ACT,
                buildJsonObject { put("steps", buildJsonArray { add(buildJsonObject { put("action", "tap"); put("ref", payRef) }) }) },
                "2999-01-01T00:00:00Z", "2026-12-18T00:00:00Z",
            ),
        )
        assertTrue(payAct.ok)
        assertEquals(JsonPrimitive(0), payAct.result!!["stoppedAt"])
        val paySteps = payAct.result!!["steps"] as JsonArray
        assertEquals(JsonPrimitive(DeviceErrorCode.HANDOFF_REQUIRED), (paySteps[0] as JsonObject)["code"])
        assertEquals(1, allowed.confirmations)
        assertEquals(0, allowed.clicks)
    }
}
