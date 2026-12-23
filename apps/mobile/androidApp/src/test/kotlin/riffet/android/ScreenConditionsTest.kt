package riffet.android

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import riffet.contracts.DeviceErrorCode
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
    private val refs = ScreenRefs()

    private fun window(id: Int = 1, active: Boolean = true, root: ScreenNode = ScreenNode()) =
        ScreenWindow(id, "app", pkg, active = active, root = root)

    private fun screen(vararg windows: ScreenWindow) = refs.snapshot(ScreenRead(windows.toList(), 100, 100))

    private fun decode(origin: riffet.shared.ScreenSnapshot, steps: String): List<ScreenStep> {
        val args = Json.parseToJsonElement("""{"snapshotId":"id","steps":[$steps],"observe":true}""").jsonObject
        return conditionalSteps(args, args.getValue("steps").jsonArray, origin)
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
    }

    @Test
    fun aGestureIsBoundToTheFollowingInputBeforeAnyTap() {
        fun decode(tail: String): List<ScreenStep> {
            val args = Json.parseToJsonElement(
                """{"snapshotId":"id","steps":[{"action":"tap","ref":"@e1","method":"gesture"},$tail]}"""
            ).jsonObject
            return conditionalSteps(args, args.getValue("steps").jsonArray, screen(window(root = field)))
        }
        assertFailsWith<IllegalArgumentException> { decode("""{"action":"wait_for","target":{"label":"Next"}}""") }
        val step = decode("""{"action":"type_when","target":{"resourceId":"query"},"text":"sample"}""").first()
        val input = field.copy(clickable = true, right = 100, bottom = 60)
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
}
