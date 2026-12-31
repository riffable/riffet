package riffet.android

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import riffet.contracts.DeviceCall
import riffet.contracts.DeviceCallOutcome
import riffet.contracts.DeviceCapability
import riffet.contracts.DeviceErrorCode
import riffet.mobile.plugin.ForegroundPlace
import riffet.mobile.plugin.GestureFrame
import riffet.mobile.plugin.PointNorm
import riffet.mobile.plugin.RectNorm
import kotlin.time.TimeSource
import riffet.shared.ScreenNode
import riffet.shared.ScreenRead
import riffet.shared.ScreenRefs
import riffet.shared.ScreenWindow
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

@OptIn(ExperimentalCoroutinesApi::class)
class ScreenConditionsTest {
    private val pkg = "test.app"
    private val field = ScreenNode(resourceId = "$pkg:id/query", editable = true, focused = true)
    private val target = ScreenTarget(id = "query", label = null, focused = true, input = true)
    private val refs = ScreenRefs(includeLineBreaks = true)

    private fun window(id: Int = 1, active: Boolean = true, root: ScreenNode = ScreenNode()) =
        ScreenWindow(id, "app", pkg, active = active, root = root)

    private fun screen(vararg windows: ScreenWindow) = refs.snapshot(ScreenRead(windows.toList(), 100, 100))

    @Test
    fun visualScopeAllowsAToolbarOutsideTheCanvasButNeverOverridesControlsOrExit() {
        val place = ForegroundPlace(pkg, windowId = 1)
        val deadline = TimeSource.Monotonic.markNow()
        val area = RectNorm(0, 100, 999, 870)
        val entry = GestureFrame(place, deadline, entryLabel = "练习", visualRegion = area) { true }
        val round = GestureFrame(place, deadline, pageLabel = "练习室", roundLabel = "#0003", visualRegion = area) { true }
        val toolbar = ScreenNode(editable = true, left = 10, right = 90, top = 2, bottom = 9)
        val footer = ScreenNode(clickable = true, left = 10, right = 90, top = 90, bottom = 100)
        val canvas = window(root = ScreenNode(children = listOf(toolbar, footer)))
        val point = PointNorm(250, 445)
        for (task in listOf(entry, round)) {
            assertTrue(screen(canvas).verifiedTargets(task, point, place).isEmpty())
            assertFailsWith<ConditionFailure> { screen(canvas).verifiedTargets(task, PointNorm(250, 55), place) }
            assertFailsWith<ConditionFailure> { screen(canvas.copy(truncated = true)).verifiedTargets(task, point, place) }
            val other = footer.copy(text = "其他入口", top = 40, bottom = 50)
            assertFailsWith<ConditionFailure> { screen(window(root = other)).verifiedTargets(task, point, place) }
            assertFailsWith<ConditionFailure> { screen(window(root = other.copy(left = 60))).verifiedTargets(task, point, place) }
        }
        val strict = GestureFrame(place, deadline, entryLabel = "练习") { true }
        val exit = GestureFrame(place, deadline, exitOnly = true, visualRegion = area) { true }
        val sensitive = GestureFrame(place, deadline, entryLabel = "支付", visualRegion = area) { true }
        for (bad in listOf(strict, exit, sensitive)) {
            assertFailsWith<ConditionFailure> { screen(canvas).verifiedTargets(bad, point, place) }
        }
    }

    @Test
    fun scopedBrowserTapRequiresCompleteNativeAddressOutsideThePage() {
        val chrome = ForegroundPlace("com.android.chrome", windowId = 1)
        val url = "https://example.org/play"
        val bar = ScreenNode(className = "android.widget.EditText", text = url, right = 90, bottom = 10,
            resourceId = "com.android.chrome:id/url_bar")
        fun address(
            node: ScreenNode, place: ForegroundPlace = chrome, truncated: Boolean = false, point: PointNorm = PointNorm(500, 500),
        ): String? {
            val app = window(root = node).copy(packageName = place.packageName, truncated = truncated)
            val read = ScreenRead(listOf(app), 100, 100)
            return refs.snapshot(read).verifiedAddress(read, place, "example.org", point).text
        }
        assertEquals(url, address(bar))
        val samsung = chrome.copy(packageName = "com.sec.android.app.sbrowser")
        assertEquals(url, address(bar.copy(resourceId = "com.sec.android.app.sbrowser:id/location_bar_edit_text"), samsung))
        val port = "https://example.org:443"
        assertEquals(port, address(bar.copy(text = port)))
        for (bad in listOf("example.org", "http://example.org", "https://example.org.bad", "https://example.org@other.org", // privacy: allow reserved URL parsing fixtures
            "https://other.org/?url=$url", "https://example.org:444", "$url…", url + "x".repeat(500))) {
            assertFailsWith<ConditionFailure> { address(bar.copy(text = bad)) }
        }
        for (bad in listOf(bar.copy(resourceId = "url_bar"), bar.copy(focused = true), bar.copy(editable = true),
            bar.copy(showingHint = true), bar.copy(text = null, desc = url), ScreenNode(children = listOf(bar, bar)),
            ScreenNode(className = "android.webkit.WebView", children = listOf(bar)))) {
            assertFailsWith<ConditionFailure> { address(bad) }
        }
        assertFailsWith<ConditionFailure> { address(bar, truncated = true) }
        assertFailsWith<ConditionFailure> { address(bar, point = PointNorm(500, 50)) }
        assertFailsWith<ConditionFailure> { address(bar, chrome.copy(windowId = 2)) }
        assertFailsWith<ConditionFailure> { address(bar, chrome.copy(packageName = "unknown.app")) }
    }

    @Test
    fun constrainedTapsRequireExactIndependentControlsAndCurrentPage() {
        val place = ForegroundPlace(pkg, windowId = 1)
        val deadline = TimeSource.Monotonic.markNow()
        val point = PointNorm(500, 500)
        val exit = GestureFrame(place, deadline, exitOnly = true) { true }
        val entry = GestureFrame(place, deadline, entryLabel = "练习") { true }
        val round = GestureFrame(place, deadline, roundLabel = "#0003", pageLabel = "练习室") { true }
        val button = ScreenNode(text = "确认离桌", clickable = true, left = 10, top = 40, right = 90, bottom = 60)
        val title = ScreenNode(text = "练习室", left = 5, top = 5, right = 40, bottom = 10)
        val number = title.copy(text = "#0003", top = 15, bottom = 20)
        fun verify(frame: GestureFrame, vararg controls: ScreenNode) =
            screen(window(root = ScreenNode(children = controls.toList()))).verifiedTargets(frame, point, place)

        assertEquals("确认离桌", verify(exit, button).single().label)
        val scheduled = button.copy(text = "本手结束后离桌")
        assertEquals(scheduled.text, verify(exit, scheduled).single().label)
        assertFailsWith<ConditionFailure> { verify(exit, scheduled.copy(text = "取消本手结束后离桌")) }
        assertFailsWith<ConditionFailure> { verify(exit, scheduled.copy(checkable = true)) }
        assertEquals("练习", verify(entry, button.copy(text = "练习")).single().label)
        for (bad in listOf(button.copy(text = "确认"), button.copy(text = "返回"), button.copy(text = "确认离桌并支付"),
            button.copy(desc = "支付"), button.copy(resourceId = "test:id/btn_pay"), button.copy(clickable = false),
            button.copy(enabled = false), button.copy(password = true), button.copy(children = listOf(field)))) {
            assertFailsWith<ConditionFailure> { verify(exit, bad) }
        }
        assertFailsWith<ConditionFailure> { verify(exit, button, button.copy(top = 0, bottom = 10)) }
        assertFailsWith<ConditionFailure> { verify(exit, button, button.copy(text = "其他")) }
        assertFailsWith<ConditionFailure> { verify(entry, button.copy(text = "快速入座"), button.copy(text = "练习", left = 60)) }
        assertEquals(listOf("练习室", "#0003"), verify(round, title, number).map { it.label })
        assertFailsWith<ConditionFailure> { verify(round, title.copy(text = "普通房"), number) }
        assertFailsWith<ConditionFailure> { verify(round, title, number.copy(text = "#0004")) }
        assertFailsWith<ConditionFailure> { verify(round, title, number, number) }
        assertFailsWith<ConditionFailure> { verify(round, title, number, number.copy(text = "#0004")) }
        assertFailsWith<ConditionFailure> { verify(round, title, number, button.copy(text = "支付")) }
        assertFailsWith<ConditionFailure> { screen(window(root = button).copy(truncated = true)).verifiedTargets(exit, point, place) }
    }

    @Test
    fun searchRebindsOnlyToAnEmptyEditorInTheSameAppVersionAndSession() = runTest {
        val session = ScreenSession()
        val editor = field.copy(resourceId = "$pkg:id/search_input", clickable = true)
        val result = ScreenNode(resourceId = "$pkg:id/results", text = "result")
        var version = 1L
        var executed = 0
        suspend fun search(id: Int, query: String, key: String? = null, page: ScreenNode = editor, hideField: Boolean = false): DeviceCallOutcome {
            val origin = session.refs.snapshot(ScreenRead(listOf(window(id, root = page)), 100, 100))
            session.refs.observe(origin, null)
            val ref = origin.elements.first().ref
            val step = if (key == null) """{"action":"learn_search","ref":"$ref","resultId":"results","text":"$query"}"""
                else """{"action":"search","searchId":"$key","text":"$query"}"""
            val args = Json.parseToJsonElement("""{"snapshotId":"${session.refs.sentId}","observe":true,"steps":[$step]}""").jsonObject
            val call = DeviceCall("c$id", "session", DeviceCapability.SCREEN_ACT_CONDITIONAL, args, "later", "now")
            return session.act(call, { version }) { expanded ->
                val args = expanded.call.args
                val steps = conditionalSteps(args, args.getValue("steps").jsonArray, origin)
                val history = screen(window(id, root = ScreenNode(children = listOf(editor, result))))
                assertFailsWith<ConditionFailure> { expanded.checkSearchInput(history, history.elements.first()) }
                expanded.checkSearchInput(origin, origin.elements.first())
                assertEquals(listOf("tap", "type_when", "wait_for"), steps.map { it.action })
                assertEquals(ref, steps.first().ref)
                assertEquals(query, steps[1].text)
                assertFalse(steps[1].submit)
                executed++
                val after = window(id, root = if (hideField) result else ScreenNode(children = listOf(editor.copy(text = query), result)))
                val snapshot = session.refs.snapshot(ScreenRead(listOf(after), 100, 100))
                val observation = session.refs.observe(snapshot, null)
                DeviceCallOutcome.success(buildJsonObject {
                    put("observation", observation)
                    put("steps", Json.parseToJsonElement("""[{"action":"tap","ok":true},{"action":"type_when","ok":true,"verified":"match"},{"action":"wait_for","ok":true}]"""))
                })
            }
        }
        val key = requireNotNull(search(1, "first").result?.string("searchId"))
        assertEquals(key, search(2, "second", key).result?.string("searchId"))
        assertFalse(search(3, "third", key, editor.copy(text = "draft")).ok)
        assertFalse(search(4, "fourth", key).ok)
        val next = requireNotNull(search(5, "learn").result?.string("searchId"))
        version++
        assertFalse(search(6, "changed", next).ok)
        assertFalse(search(7, "address", page = editor.copy(submitNav = true)).ok)
        val failed = requireNotNull(search(8, "no-field", hideField = true).result)
        assertNull(failed["searchId"])
        assertEquals(2, failed.int("stoppedAt"))
        assertEquals(session.refs.sentId, failed.getValue("observation").jsonObject.string("snapshotId"))
        val receipts = failed.getValue("steps").jsonArray
        assertEquals("match", receipts[1].jsonObject.string("verified"))
        assertEquals("SCREEN_CHANGED", receipts[2].jsonObject.string("code"))
        assertEquals(4, executed)
    }

    @Test
    fun settledActionReusesItsReadUnlessTheScreenChangedOrControlEnded() {
        val settled = screen(window(root = field.copy(text = "after")))
        val latest = screen(window(root = field.copy(text = "later")))
        val observed = 4L to settled
        val own = ScreenRefs()
        val other = ScreenRefs()
        other.observe(latest, null)
        val stable = own.actionReadback(true, null, observed, 4, { error("Unchanged action already read") }, { true })
        assertEquals(settled, stable)
        assertEquals(latest, own.actionReadback(true, null, observed, 5, { latest }, { true }))
        for (partial in listOf(screen(), screen(window().copy(truncated = true)))) {
            assertEquals(latest, own.actionReadback(true, null, 4L to partial, 4, { latest }, { true }))
        }
        assertEquals(latest, own.actionReadback(true, "GUARD_CHANGED", observed, 4, { latest }, { true }))
        own.observe(settled, null)
        assertNull(own.actionReadback(true, null, observed, 4, { latest }, { false }))
        assertNull(own.sentId)
        for (code in listOf(DeviceErrorCode.DENIED, DeviceErrorCode.HANDOFF_REQUIRED, DeviceErrorCode.STOPPED)) {
            own.observe(settled, null)
            assertNull(own.actionReadback(true, code, observed, 5, { error("Do not read after handoff") }, { true }))
            assertNull(own.sentId)
            assertNull(own.sent)
            assertEquals(latest, other.sent)
        }
    }

    @Test
    fun inputEventRequiresSameFieldAndActualValue() = runTest {
        val start = screen(window(root = field.copy(text = "1")))
        val after = screen(window(root = field.copy(text = "3")))
        val changes = MutableStateFlow(0L)
        var reads = 0
        suspend fun runOne(page: riffet.shared.ScreenSnapshot, race: Boolean = false) =
            awaitInputEcho(changes, 0, { 120L }, start, "query", "3") {
                reads++
                if (race) changes.value++
                page
            }
        assertNull(runOne(after))
        assertEquals(0, reads)
        changes.value++
        assertEquals(after, runOne(after)?.second)
        val activeIme = window(2, active = true).copy(type = "ime")
        val afterWithActiveIme = screen(activeIme, window(root = field.copy(text = "3")))
        assertEquals(afterWithActiveIme, runOne(afterWithActiveIme)?.second)
        assertNull(runOne(start))
        assertNull(runOne(screen(window(3, root = field.copy(text = "3")))))
        assertNull(runOne(screen(window(root = field.copy(text = "3", focused = false)))))
        assertNull(runOne(screen(window(root = field.copy(text = "3", password = true)))))
        assertNull(runOne(after, race = true))
        changes.value = 0
        val before = reads
        val job = launch { runOne(after) }
        delay(5)
        job.cancel()
        changes.value++
        job.join()
        assertEquals(before, reads)
    }

    @Test
    fun focusKeepsTheSameRefThroughKeyboardLayoutChanges() {
        val ime = window(2, false).copy(type = "ime")
        val input = field.copy(text = "0", clickable = true)
        val label = ScreenNode(text = "Unit")
        fun page(vararg row: ScreenNode) = screen(ime, window(root = ScreenNode(children = row.toList())))
        val before = page(input.copy(focused = false), label)
        val ref = before.elements.single { it.editable }.ref
        assertTrue(page(input).focusedAfterLayout(before, ref))
        val activeIme = window(2, active = true).copy(type = "ime")
        val beforeActiveIme = screen(activeIme, window(root = ScreenNode(children = listOf(input.copy(focused = false), label))))
        val afterActiveIme = screen(activeIme, window(root = ScreenNode(children = listOf(input))))
        assertTrue(afterActiveIme.focusedAfterLayout(beforeActiveIme, beforeActiveIme.elements.single { it.editable }.ref))
        assertFalse(page(input, label).focusedAfterLayout(before, ref))
        assertFalse(page(label, input).focusedAfterLayout(before, ref))
        assertFalse(page(input.copy(text = "1")).focusedAfterLayout(before, ref))
        assertFalse(page(input, input).focusedAfterLayout(before, ref))
        assertFalse(page(input.copy(password = true)).focusedAfterLayout(before, ref))
    }

    @Test
    fun rowCountAndRowIndexAreExposedOnlyForNonSecretNodes() {
        val list = ScreenNode(
            scrollable = true,
            rowCount = 42,
            actions = listOf("ACTION_SCROLL_FORWARD", "ACTION_SCROLL_DOWN"),
            children = listOf(
                ScreenNode(text = "Visible row", rowIndex = 3),
                ScreenNode(text = "secret", password = true, rowIndex = 4),
            ),
        )
        val snap = screen(window(root = list))
        val container = snap.elements.first { it.scrollable }.json()
        assertEquals("42", container["rowCount"].toString())
        assertEquals(2, container["actions"]!!.jsonArray.size)
        val visible = snap.elements.first { it.text == "Visible row" }.json()
        assertEquals("3", visible["rowIndex"].toString())
        val secretNode = snap.elements.first { it.secret }.json()
        assertNull(secretNode["rowCount"])
        assertNull(secretNode["rowIndex"])
    }

    @Test
    fun lineBoundariesSurviveNormalizationAndInvalidateTheSameRef() {
        val button = ScreenNode(text = "  🌊 A\t\r\n B\nC ", clickable = true, resourceId = "row")
        val moved = button.copy(text = "🌊\nA B\nC")
        val first = screen(window(root = button))
        val next = screen(window(root = moved))
        val node = first.elements.single()
        assertEquals("🌊 A B C", node.label)
        assertEquals(node.label, next.elements.single().label)
        assertEquals(listOf(4, 6), node.lineBreaks)
        refs.observe(first, null)
        val diff = refs.observe(next, refs.sentId).getValue("diff").jsonObject
        val change = diff.getValue("changed").jsonArray.single().jsonObject
        assertEquals("[2,6]", change.getValue("lineBreaks").toString())
        val step = ScreenStep("tap", ref = node.ref, conditional = true)
        assertFailsWith<ConditionFailure> { checkEntry(first, next, step) }
        assertFailsWith<ConditionFailure> { ScreenGuard(node).check(next) }
        val parent = ScreenNode(clickable = true)
        fun row(child: ScreenNode) = screen(window(root = parent.copy(children = listOf(child.copy(clickable = false)))))
        val origin = row(button)
        val tap = step.copy(ref = origin.elements.first().ref)
        assertFailsWith<ConditionFailure> { checkEntry(origin, row(moved), tap) }
        for (hidden in listOf(button.copy(password = true), button.copy(editable = true),
            button.copy(showingHint = true), button.copy(text = "a\nb" + "x".repeat(300)))) {
            assertFalse("lineBreaks" in screen(window(root = hidden)).elements.single().json())
        }
    }

    @Test
    fun aConditionalTapChecksOnlyItsOwnSwitchAndRow() {
        val toggle = ScreenNode(resourceId = "switch", text = "Option", clickable = true, checkable = true)
        val before = screen(window(root = toggle))
        val step = ScreenStep("tap", ref = before.elements.single().ref, conditional = true)
        for (changed in listOf(toggle.copy(checked = true), toggle.copy(checkable = false))) {
            assertFailsWith<ConditionFailure> { checkEntry(before, screen(window(root = changed)), step) }
        }
        fun list(first: Boolean, second: Boolean) = screen(window(root = ScreenNode(children =
            listOf(first, second).map { checked ->
                ScreenNode(clickable = true, text = "Option", children = listOf(toggle.copy(clickable = false, checked = checked)))
            }
        )))
        val original = list(false, false)
        val row = step.copy(ref = original.elements.first().ref)
        checkEntry(original, list(false, true), row)
        assertFailsWith<ConditionFailure> { checkEntry(original, list(true, false), row) }
    }

    @Test
    fun sameWindowReplacementExcludesSystemBarsButRetainsPartialUpdates() {
        val bar = window(id = 2, active = false, root = ScreenNode(text = "clock")).copy(type = "system")
        val row = ScreenNode(resourceId = "row", text = "One", clickable = true)
        val before = screen(bar, window(root = row))
        val tapped = before.elements.single { it.clickable }.ref
        val detail = window(root = field)
        assertTrue(screen(bar, detail).replacedAppContent(before, tapped))
        assertFalse(screen(bar, window(root = row.copy(text = "Two", children = listOf(field)))).replacedAppContent(before, tapped))
        assertFalse(screen(bar, window()).replacedAppContent(before, tapped))
        assertFalse(screen(bar, detail.copy(id = 3)).replacedAppContent(before, tapped))
        val overlay = window(id = 4, active = false)
        assertFalse(screen(overlay, detail).replacedAppContent(screen(overlay, window(root = row)), tapped))
    }

    @Test
    fun navigationCanRetainControlsWhileLocalUpdatesKeepTheirDiff() {
        val tab = ScreenNode(resourceId = "tab", clickable = true)
        val nav = ScreenNode(resourceId = "nav", text = "Menu")
        fun page(vararg items: ScreenNode) = screen(window(root = ScreenNode(children = listOf(nav, *items))))
        val before = page(tab)
        val target = before.elements.single { it.clickable }.ref
        val result = ScreenNode(resourceId = "value", text = "1")
        assertTrue(page(field, result).replacedAppContent(before, target))
        assertFalse(page(result).replacedAppContent(before, target))
        assertFalse(page(tab, result, field, field).replacedAppContent(before, target))
        // A stable wait has no tapped ref. Distinguish navigation from pure expansion.
        assertTrue(page(field, result).replacedAppContent(before))
        assertFalse(page(result).replacedAppContent(before))
        assertFalse(page(tab, result, field, field).replacedAppContent(before))
    }

    @Test
    fun directedOpenRejectsAnInvalidLinkInsteadOfLaunchingTheAppAlone() {
        fun target(url: String) = buildJsonObject {
            put("package", pkg)
            put("url", url)
            put("observe", true)
        }
        assertTrue(target("https://example.org:8443/path?q=1#top").validOpenTarget())
        assertTrue(target("http://example.org/").validOpenTarget())
        assertTrue(buildJsonObject { put("package", pkg) }.validOpenTarget())
        for (url in listOf("", "file:///test", "intent://example.org", "https:example.org",
            "https:///example.org", "https://host@example.org", "https://@example.org", "https://host\\@example.org",
            "https://host%40example.org", "https://example.org:", "https://example.org:65536", "https://example.org\n")) {
            assertFalse(target(url).validOpenTarget(), url)
        }
        assertFalse(buildJsonObject { put("name", "App") }.validOpenTarget())
        assertFalse(buildJsonObject { put("package", pkg); put("list", true) }.validOpenTarget())
        assertFalse(buildJsonObject { put("package", pkg); put("url", true) }.validOpenTarget())
        assertFalse(buildJsonObject { put("package", "App"); put("url", "https://example.org") }.validOpenTarget())
    }

    @Test
    fun launchObservationIncludesOnlyOneCompleteTargetWindow() {
        val app = window(root = ScreenNode(text = "Ready"))
        val bar = app.copy(id = 2, type = "system", active = false, packageName = "system")
        fun read(vararg windows: ScreenWindow) = refs.launchSnapshot(ScreenRead(windows.toList(), 100, 100), pkg)
        assertEquals(listOf(pkg), read(bar, app)?.windows?.map { it.packageName })
        assertNull(read(app.copy(packageName = "other")))
        assertNull(read(app.copy(truncated = true)))
        assertNull(read(app.copy(active = false)))
        assertNull(read(app, bar.copy(active = true)))
        assertNull(read(app, app.copy(id = 2, active = false)))
        assertNull(read(app.copy(root = field.copy(password = true))))
        assertNull(refs.sentId)
    }

    @Test
    fun launchWaitsOnlyThroughMissingAppWindowsAndStopsOnRevocation() = runTest {
        val changes = MutableStateFlow(0L)
        val bar = window().copy(type = "system", active = false)
        val empty = ScreenRead(listOf(bar), 100, 100)
        val app = ScreenRead(listOf(window()), 100, 100)
        val dialog = ScreenRead(listOf(bar.copy(active = true)), 100, 100)
        launch { delay(15); changes.value++ }
        val result = awaitLaunchWindows(changes, { 80 - testScheduler.currentTime }, 50) {
            if (changes.value == 0L) empty else app
        }
        assertEquals(1L to app, result)
        assertEquals(15L, testScheduler.currentTime)
        assertEquals(1L to dialog, awaitLaunchWindows(changes, { 10L }, 5L) { dialog })
        var reads = 0
        assertNull(awaitLaunchWindows(changes, { 80 - testScheduler.currentTime }, 20) {
            if (reads++ == 0) empty else null
        })
        assertEquals(2, reads)
        reads = 0
        assertNull(awaitLaunchWindows(changes, { 80 - testScheduler.currentTime }, 20) { reads++; empty })
        assertEquals(3, reads)
        assertEquals(80L, testScheduler.currentTime)
        assertNull(awaitLaunchWindows(changes, { 90 - testScheduler.currentTime }, 20) { delay(15); app })
        val ready = awaitLaunchWindows(changes, { 120 - testScheduler.currentTime }, 20,
            settled = { changes.value++; delay(5); true },
        ) { app }
        assertEquals(changes.value to app, ready)
        assertNull(awaitLaunchWindows(changes, { 105 - testScheduler.currentTime }, 20,
            settled = { delay(10); true },
        ) { error("must not read after deadline") })
    }

    @Test
    fun onlyFinalReadCanWaitAcrossSystemBarsAndStillRejectsAnotherApp() = runTest {
        val changes = MutableStateFlow(0L)
        val bar = window().copy(type = "system", active = false)
        val empty = window().copy(packageName = null, root = null)
        fun gap(vararg windows: ScreenWindow) = ScreenRead(windows.toList(), 100, 100).awaitingAppRoot()
        assertTrue(gap(bar))
        assertTrue(gap(bar, empty))
        assertFalse(gap(empty.copy(active = false)))
        assertFalse(gap(empty.copy(packageName = "other")))
        assertFalse(gap(empty.copy(root = field, truncated = true)))
        assertFalse(gap(empty, window(2, active = false)))
        assertFalse(gap(empty, bar.copy(type = "overlay")))
        assertFalse(gap(empty, bar.copy(type = "ime")))
        val ready = screen(window(root = field))
        suspend fun wait(lag: Long?, read: () -> riffet.shared.ScreenSnapshot?) =
            target.await(changes, { 100 - testScheduler.currentTime }, read, pkg, lag)
        assertEquals("SCREEN_CHANGED", assertFailsWith<ConditionFailure> { wait(null) { null } }.code)
        assertEquals("SCREEN_CHANGED", assertFailsWith<ConditionFailure> { wait(20) { screen(bar.copy(active = true)) } }.code)
        assertEquals("SCREEN_CHANGED", assertFailsWith<ConditionFailure> {
            wait(20) { screen(window().copy(packageName = "other")) }
        }.code)
        var reads = 0
        assertEquals("SCREEN_CHANGED", assertFailsWith<ConditionFailure> {
            wait(20) { if (reads++ == 0) null else screen(window().copy(packageName = "other")) }
        }.code)
        reads = 0
        assertEquals(ready, wait(20) { if (reads++ == 0) null else ready }.first)
        assertEquals("TARGET_TIMEOUT", assertFailsWith<ConditionFailure> { wait(20) { null } }.code)
        assertEquals(100L, testScheduler.currentTime)
    }

    private fun decode(origin: riffet.shared.ScreenSnapshot, steps: String): List<ScreenStep> {
        val args = Json.parseToJsonElement("""{"snapshotId":"id","steps":[$steps],"observe":true}""").jsonObject
        return conditionalSteps(args, args.getValue("steps").jsonArray, origin)
    }

    @Test
    fun buttonSequenceRejectsAnInvalidSuffixBeforeInputAndRechecksEachLabel() {
        fun page(vararg labels: String) = screen(window(root = ScreenNode(children =
            listOf(field.copy(text = "A")) + labels.map { ScreenNode(text = it, clickable = true) })))
        val steps = """{"action":"tap_label","label":"A"},{"action":"tap_label","label":"B"}"""
        val origin = page("A", "B")
        val plan = decode(origin, steps)
        assertEquals(listOf("A", "B"), plan.map { origin.byRef[it.ref]?.label })
        val unsafe = steps.replace("B", "删除")
        assertEquals(DeviceErrorCode.NOT_ALLOWED, assertFailsWith<ConditionFailure> { decode(page("A", "删除"), unsafe) }.code)
        assertFailsWith<ConditionFailure> { decode(page("A"), steps) }
        assertFailsWith<ConditionFailure> { decode(page("A", "B", "B"), steps) }
        assertFailsWith<ConditionFailure> { checkEntry(origin, page("A", "B", "B"), plan.last()) }
        assertFailsWith<ConditionFailure> { checkEntry(origin, page("B", "A"), plan.last()) }
    }

    @Test
    fun conditionalSendRequiresOneExactNonSecretDraftThroughoutConfirmation() {
        val text = "a  b\n" + "x".repeat(4950)
        val draft = field.copy(text = text)
        fun read(node: ScreenNode) = screen(window(root = node))
        val approved = read(draft).sendDraft()
        assertEquals(text, read(draft).sendDraft(approved).node.text)
        for (changed in listOf(
            draft.copy(text = text + "!"), draft.copy(text = text.replace("  ", " ")),
            draft.copy(resourceId = "other"), draft.copy(password = true), draft.copy(showingHint = true),
            draft.copy(text = null), draft.copy(text = "x".repeat(5001)), draft.copy(children = listOf(field)),
        )) {
            val failure = assertFailsWith<ConditionFailure> { read(changed).sendDraft(approved) }
            assertEquals("SCREEN_CHANGED", failure.code)
        }
        assertFailsWith<ConditionFailure> { read(draft.copy(password = true)).sendDraft() }
        assertFailsWith<ConditionFailure> { read(draft.copy(text = "x".repeat(5001))).sendDraft() }
    }

    @Test
    fun incompleteWindowsCannotProveAUniqueTargetOrSupplyAGuard() {
        val first = field.copy(text = "query")
        val full = window(root = first.copy(children = List(1499) { ScreenNode(text = "item") }))
        assertEquals("query", target.resolve(screen(full), pkg)?.label)
        val hiddenDuplicate = first.copy(children = requireNotNull(full.root).children + first)
        val partial = screen(window(root = hiddenDuplicate))
        val platformLimit = screen(window(root = first).copy(truncated = true))
        for (snapshot in listOf(partial, platformLimit)) {
            assertEquals("SCREEN_CHANGED", assertFailsWith<ConditionFailure> { target.resolve(snapshot, pkg) }.code)
            assertFailsWith<ConditionFailure> {
                decode(snapshot, """{"action":"type_when","target":{"resourceId":"query"},"text":"test","guard":{"resourceId":"query","label":"query"}}""")
            }
        }
    }

    @Test
    fun changeWaitUsesTheObservedLabelAndIgnoresUnrelatedEvents() = runTest {
        val title = ScreenNode(resourceId = "$pkg:id/title", text = "Loading")
        val origin = screen(window(root = title))
        val wait = decode(origin, """{"action":"wait_change","target":{"resourceId":"title"}}""").single()
        val target = requireNotNull(wait.target)
        val noise = screen(window(root = title.copy(children = listOf(ScreenNode(text = "score")))))
        val ready = screen(window(root = title.copy(text = "Updated")))
        val changes = MutableStateFlow(0L)
        launch { delay(35); changes.value++ }
        val result = target.await(changes, { 100 - testScheduler.currentTime }, {
            if (changes.value == 0L) noise else ready
        }, pkg)
        assertEquals(35L, testScheduler.currentTime)
        assertEquals("Updated", result.second.label)
        val duplicate = screen(window(root = title.copy(children = listOf(title.copy(text = "Other")))))
        assertEquals("TARGET_AMBIGUOUS", assertFailsWith<ConditionFailure> { target.resolve(duplicate, pkg) }.code)
    }

    @Test
    fun anUnchangedButtonCannotUseAStaleDecision() {
        val button = ScreenNode(text = "Blue", clickable = true)
        val title = ScreenNode(resourceId = "$pkg:id/title", text = "Goal Blue", children = listOf(button))
        val origin = screen(window(root = title))
        val steps = """{"action":"tap_when","target":{"label":"Blue"},"guard":{"resourceId":"title","label":"Goal Blue"}},
            {"action":"wait_for","target":{"label":"Done"}}"""
        val guard = requireNotNull(decode(origin, steps).first().guard)
        guard.check(origin)
        val newGoal = screen(window(root = title.copy(text = "Goal Amber")))
        assertEquals("GUARD_CHANGED", assertFailsWith<ConditionFailure> { guard.check(newGoal) }.code)
        assertFailsWith<IllegalArgumentException> { decode(newGoal, steps) }
        assertFailsWith<IllegalArgumentException> {
            decode(origin, """{"action":"tap","ref":"@e1"},{"action":"wait_change","target":{"resourceId":"absent"}}""")
        }
    }

    @Test
    fun anEmptyTapGuardRequiresAUniqueEmptyControlAtObservationAndBeforeTheTap() {
        val steps = """{"action":"tap_when","target":{"label":"1"},"guard":{"resourceId":"query","label":""}},
            {"action":"wait_for","target":{"label":"1"}}"""
        val origin = screen(window(root = field))
        val guard = requireNotNull(decode(origin, steps).first().guard)
        guard.check(screen(window(root = field.copy(text = ""))))
        for (node in listOf(
            field.copy(text = "7"), field.copy(text = " "), field.copy(desc = "7"),
            field.copy(text = "hint", showingHint = true), field.copy(password = true),
            field.copy(children = listOf(field)), field.copy(resourceId = "other"),
        )) {
            val changed = screen(window(root = node))
            assertFailsWith<IllegalArgumentException> { decode(changed, steps) }
            assertEquals("GUARD_CHANGED", assertFailsWith<ConditionFailure> { guard.check(changed) }.code)
        }
        val inactive = screen(window(active = false, root = field))
        assertFailsWith<ConditionFailure> { decode(inactive, steps) }
        assertFailsWith<ConditionFailure> { guard.check(inactive) }
        assertFailsWith<IllegalArgumentException> { decode(origin, steps.replace("\"\"", "\" \"")) }
        assertFailsWith<IllegalArgumentException> {
            decode(origin, """{"action":"type_when","target":{"resourceId":"query"},"text":"1","guard":{"resourceId":"query","label":""}}""")
        }
    }

    @Test
    fun delayedTouchMatchesItsOwnClickExactlyOnce() {
        val clicks = NodeClicks()
        clicks.record(100, 255)
        clicks.record(140, 295)
        assertTrue(clicks.isOwnTouch(-1, touchscreen = true, gestureInFlight = true, time = 145))
        assertFalse(clicks.isOwnTouch(-1, touchscreen = false, gestureInFlight = true, time = 145))
        assertFalse(clicks.isOwnTouch(-1, touchscreen = true, gestureInFlight = false, time = 145))
        assertFalse(clicks.isOwnTouch(5, touchscreen = true, gestureInFlight = true, time = 145))
        assertFalse(clicks.isOwnTouch(0, touchscreen = false, gestureInFlight = true, time = 145))
        assertTrue(clicks.isOwnTouch(0, touchscreen = true, gestureInFlight = true, time = 145))
        fun virtualTouch(time: Long) = clicks.isOwnTouch(0, touchscreen = true, gestureInFlight = false, time = time)
        assertFalse(virtualTouch(99))
        assertTrue(virtualTouch(145))
        assertFalse(virtualTouch(145))
        assertTrue(virtualTouch(109))
        assertFalse(virtualTouch(296))
    }

    @Test
    fun tapRequiresOneUnambiguousEnabledButtonEvenIfTheRefWasReused() {
        val tap = ScreenTarget(null, "Next", focused = false, input = false, tap = true)
        val button = ScreenNode(text = "Next", clickable = true)
        val stale = screen(window(root = button.copy(text = "Previous")))
        val ready = screen(window(root = button))
        assertNull(tap.resolve(stale, pkg))
        assertEquals(stale.elements.single().ref, tap.resolve(ready, pkg)?.ref)
        assertNull(tap.resolve(screen(window(root = button.copy(enabled = false))), pkg))
        val duplicate = screen(window(root = button.copy(children = listOf(button))))
        assertEquals("TARGET_AMBIGUOUS", assertFailsWith<ConditionFailure> { tap.resolve(duplicate, pkg) }.code)
    }

    @Test
    fun refreshedLabelsMatchObservationWhitespaceButNotATruncatedPrefix() {
        val tap = ScreenTarget(null, "Next step", focused = false, input = false, tap = true)
        assertTrue(tap.matchesLabel(" Next\n  step ", null, false))
        assertTrue(tap.matchesLabel("Hint", "Next\tstep", true))
        val text = "x".repeat(301)
        val observed = screen(window(root = ScreenNode(text = text, clickable = true)))
        val partial = ScreenTarget(null, observed.elements.single().label, focused = false, input = false, tap = true)
        assertNull(partial.resolve(observed, pkg))
        assertFalse(partial.matchesLabel(text, null, false))
    }

    @Test
    fun standaloneRefsRequireObservationAndCannotInvokeGestures() {
        val button = ScreenNode(text = "Next", clickable = true)
        val origin = screen(window(root = button))
        val tap = """{"action":"tap","ref":"@e1"}"""
        val scroll = """{"action":"scroll","ref":"@e1","direction":"down"}"""
        val step = decode(origin, tap).single()
        assertTrue(step.conditional)
        checkEntry(origin, origin, step)
        assertFailsWith<ConditionFailure> { checkEntry(origin, screen(window(root = button.copy(text = "Send"))), step) }
        for (action in listOf(tap, scroll)) {
            val args = Json.parseToJsonElement("""{"snapshotId":"id","steps":[$action]}""").jsonObject
            assertFailsWith<IllegalArgumentException> { conditionalSteps(args, args.getValue("steps").jsonArray, origin) }
            for (extra in listOf(""""method":"gesture"""", """"x":20,"y":10""", """"timeoutMs":10""")) {
                assertFailsWith<IllegalArgumentException> { decode(origin, action.dropLast(1) + ",$extra}") }
            }
        }
        assertFailsWith<IllegalArgumentException> { decode(origin, scroll.replace("down", "left")) }
        assertFailsWith<IllegalArgumentException> { decode(origin, """$scroll,{"action":"wait_for","target":{"label":"Next"}}""") }
    }

    @Test
    fun scrollRequiresTheSameUniqueContainerInCompleteActiveWindows() {
        val list = ScreenNode(resourceId = "$pkg:id/list", scrollable = true)
        val initial = window(root = list)
        val origin = screen(initial)
        val step = decode(origin, """{"action":"scroll","ref":"@e1","direction":"up"}""").single()
        assertTrue(step.conditional)
        val fresh = screen(initial)
        assertTrue(checkedScrollArea(origin, fresh, step) === fresh.elements.single())
        for (other in listOf(
            initial.copy(id = 2), initial.copy(active = false), initial.copy(packageName = "other"),
            initial.copy(truncated = true), window(root = list.copy(children = listOf(list))),
            window(root = list.copy(enabled = false)), window(root = list.copy(scrollable = false)),
            window(root = list.copy(password = true)), window(root = list.copy(editable = true)),
            window(root = list.copy(resourceId = "other")), window(root = list.copy(text = "Changed")),
        )) {
            val changed = screen(other)
            assertFailsWith<ConditionFailure> { checkedScrollArea(origin, changed, step) }
            assertFailsWith<ConditionFailure> { checkedScrollArea(changed, origin, step) }
        }
        // Distinct sibling scrollable containers (e.g. horizontal tab bar + vertical feed) are allowed when the ref is unique.
        val tabs = ScreenNode(resourceId = "$pkg:id/category_strip", scrollable = true, left = 0, top = 0, right = 100, bottom = 20)
        val feed = ScreenNode(resourceId = "$pkg:id/feed_list", scrollable = true, left = 0, top = 20, right = 100, bottom = 100)
        val multiOrigin = screen(window(root = ScreenNode(children = listOf(tabs, feed))))
        val feedRef = multiOrigin.elements.single { it.resourceId == "feed_list" }.ref
        val multiStep = decode(multiOrigin, """{"action":"scroll","ref":"$feedRef","direction":"down"}""").single()
        val multiFresh = screen(window(root = ScreenNode(children = listOf(tabs, feed))))
        assertEquals(feedRef, checkedScrollArea(multiOrigin, multiFresh, multiStep).ref)
        val movedFeed = screen(window(root = ScreenNode(children = listOf(tabs, feed.copy(top = 30)))))
        assertFailsWith<ConditionFailure> { checkedScrollArea(multiOrigin, movedFeed, multiStep) }
    }

    @Test
    fun aGestureIsBoundToTheFollowingInputBeforeAnyTap() {
        val input = field.copy(clickable = true, right = 100, bottom = 60, handle = Any(), focused = false)
        fun decode(tail: String, root: ScreenNode = input): List<ScreenStep> {
            val args = Json.parseToJsonElement(
                """{"snapshotId":"id","steps":[{"action":"tap","ref":"@e1","method":"gesture"},$tail]}"""
            ).jsonObject
            return conditionalSteps(args, args.getValue("steps").jsonArray, screen(window(root = root)))
        }
        assertFailsWith<IllegalArgumentException> { decode("""{"action":"wait_for","target":{"label":"Next"}}""") }
        val type = """{"action":"type_when","target":{"resourceId":"query"},"text":"sample"}"""
        assertFailsWith<IllegalArgumentException> { decode(type, input.copy(children = listOf(input))) }
        val steps = decode(type)
        val step = steps.first()
        val original = requireNotNull(steps[1].gestureField)
        val focused = input.copy(focused = true, bottom = 40)
        fun recheck(node: ScreenNode) {
            val current = screen(window(root = node))
            original.checkInput(current, current.elements.first())
        }
        recheck(focused)
        val overlay = screen(window(root = focused), ScreenWindow(2, "overlay", null, active = false, root = null))
        assertFailsWith<ConditionFailure> { original.checkInput(overlay, overlay.elements.first()) }
        val hint = original.copy(node = input.copy(hint = "Title", text = "Title", showingHint = true))
        assertTrue(hint.sameInput(null, false, "Title", null))
        assertFalse(hint.sameInput("Title", false, "Title", null))
        val draft = original.copy(node = input.copy(text = "abc "))
        assertTrue(draft.sameInput("abc ", false, null, null))
        assertFalse(draft.sameInput("abc", false, null, null))
        for (changed in listOf(focused.copy(text = "other"), focused.copy(text = " "), focused.copy(handle = Any()),
            focused.copy(password = true), focused.copy(children = listOf(input)))) {
            assertFailsWith<ConditionFailure> { recheck(changed) }
        }
        val seen = screen(window(root = input))
        checkEntry(seen, seen, step)
        assertFailsWith<ConditionFailure> { checkEntry(seen, screen(window(root = input.copy(left = 10))), step) }
        val other = screen(window(root = input.copy(resourceId = "$pkg:id/other")))
        assertFailsWith<ConditionFailure> { checkEntry(other, other, step.copy(ref = other.elements.single().ref)) }
    }

    @Test
    fun anEventDuringTheFirstReadWakesTheWaiter() = runTest {
        val revision = MutableStateFlow(0L)
        val empty = screen(window())
        val ready = screen(window(root = field))
        val deadline = testScheduler.currentTime + 1000

        val (_, match) = target.await(revision, { deadline - testScheduler.currentTime }, read = {
            if (revision.value == 0L) {
                revision.value++
                empty
            } else ready
        }, pkg = pkg)

        assertEquals(ready.elements.single(), match)
        assertEquals(0L, testScheduler.currentTime)
    }

    @Test
    fun anEventDuringAMatchingReadRechecksUniquenessWithoutWaitingForQuiet() = runTest {
        val revision = MutableStateFlow(0L)
        val ready = screen(window(root = field))
        val duplicate = screen(window(root = field.copy(children = listOf(field))))
        val failure = assertFailsWith<ConditionFailure> {
            target.await(revision, { 100 - testScheduler.currentTime }, read = {
                if (revision.value++ == 0L) ready else duplicate
            }, pkg = pkg)
        }
        assertEquals("TARGET_AMBIGUOUS", failure.code)
        val noise = screen(window(root = field.copy(children = listOf(ScreenNode(text = "score")))))
        val (latest, _) = target.await(revision, { 100 - testScheduler.currentTime }, read = {
            if (revision.value++ == 2L) ready else noise
        }, pkg = pkg)
        assertEquals(noise, latest)
        assertEquals(0L, testScheduler.currentTime)
    }

    @Test
    fun unrelatedEventsDoNotExtendTheDeadline() = runTest {
        val revision = MutableStateFlow(0L)
        val empty = screen(window())
        val deadline = testScheduler.currentTime + 100
        backgroundScope.launch {
            repeat(4) {
                delay(30)
                revision.value++
            }
        }

        val failure = assertFailsWith<ConditionFailure> {
            target.await(revision, { deadline - testScheduler.currentTime }, read = { empty }, pkg = pkg)
        }

        assertEquals("TARGET_TIMEOUT", failure.code)
        assertEquals(3L, revision.value)
        assertEquals(deadline, testScheduler.currentTime)
    }

    @Test
    fun aSameAppDialogCannotSupplyTheInputField() {
        val covered = screen(window(id = 2, root = field), window(active = false, root = field))

        val failure = assertFailsWith<ConditionFailure> { target.resolve(covered, pkg) }

        assertEquals("SCREEN_CHANGED", failure.code)
    }

    @Test
    fun aMatchingPasswordFieldRequiresTheOwner() {
        val passwordScreen = screen(window(root = field.copy(password = true)))

        val failure = assertFailsWith<ConditionFailure> { target.resolve(passwordScreen, pkg) }

        assertEquals(DeviceErrorCode.HANDOFF_REQUIRED, failure.code)
    }

    @Test
    fun awaitFocusedInputWakesOnRevisionAndStopsAtBudget() = runTest {
        val changes = MutableStateFlow(0L)
        assertEquals("immediate", awaitFocusedInput(changes, { 100L }, 50L) { "immediate" })

        var ready = false
        launch {
            delay(20)
            ready = true
            changes.value++
        }
        val woke = awaitFocusedInput(changes, { 200 - testScheduler.currentTime }, 50L) {
            if (ready) "webview-input" else null
        }
        assertEquals("webview-input", woke)
        assertEquals(20L, testScheduler.currentTime)

        val missed = awaitFocusedInput(changes, { 100 - testScheduler.currentTime }, 30L) { null }
        assertNull(missed)
        assertEquals(100L, testScheduler.currentTime)
    }

    @Test
    fun observedTapBindsTheExactItemAndRejectsRollback() {
        fun page(value: String, title: String = "A", duplicate: Boolean = false): riffet.shared.ScreenSnapshot {
            val name = ScreenNode(resourceId = "$pkg:id/name", text = title)
            val count = ScreenNode(resourceId = "$pkg:id/count", text = value)
            val row = ScreenNode(clickable = true, children = listOf(name, count))
            val button = ScreenNode(resourceId = "$pkg:id/inc", text = "+", clickable = true)
            return screen(window(root = ScreenNode(children = listOf(row, button) + if (duplicate) listOf(name) else emptyList())))
        }
        val overlay = window(id = 2, active = false).copy(type = "overlay", root = null, packageName = null)
        fun pending(layer: ScreenWindow) = ScreenRead(listOf(layer, window()), 100, 100).pendingOverlay(pkg)
        assertTrue(pending(overlay))
        assertFalse(pending(overlay.copy(active = true)))
        assertFalse(pending(overlay.copy(packageName = "other")))
        assertFalse(pending(overlay.copy(type = "ime")))
        val origin = page("2")
        val button = origin.elements.single { it.resourceId == "inc" }.ref
        val name = origin.elements.single { it.resourceId == "name" }.ref
        val wait = """{"action":"wait_change","identity":"$name","target":{"resourceId":"count"}}"""
        val steps = decode(origin, """{"action":"tap","ref":"$button"},$wait""")
        val reading = requireNotNull(steps.first().reading)
        assertTrue(reading === steps.last().reading)
        assertFailsWith<IllegalArgumentException> { decode(origin, wait) }
        reading.check(origin, true)
        val changed = page("3")
        assertFailsWith<ConditionFailure> { reading.check(changed, true) }
        assertFailsWith<ConditionFailure> { reading.check(page("2", title = "B"), true) }
        assertFailsWith<ConditionFailure> { reading.check(page("2", duplicate = true), true) }
        assertFailsWith<ConditionFailure> { reading.verify(changed, page("2")) }
        assertFailsWith<ConditionFailure> { reading.verify(changed, page("4")) }
        reading.verify(changed, page("3"))
    }
}
