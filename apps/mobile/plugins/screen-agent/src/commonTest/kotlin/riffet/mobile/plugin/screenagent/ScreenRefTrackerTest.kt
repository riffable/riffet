package riffet.mobile.plugin.screenagent

import riffet.mobile.plugin.RectNorm
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class ScreenRefTrackerTest {
    private val tracker = ScreenRefTracker()

    private fun button(
        id: String,
        text: String,
        index: Int,
        viewId: String = "com.example.demo:id/item_title",
        depth: Int = 2,
        bounds: RectNorm = RectNorm(100, 100 + index * 120, 900, 200 + index * 120),
    ) = testNode(
        id = id,
        text = text,
        className = "android.widget.TextView",
        viewId = viewId,
        depth = depth,
        indexInParent = index,
        bounds = bounds,
        clickable = true,
    )

    // -- refs --------------------------------------------------------------------------------

    @Test
    fun `identical tree keeps stable refs across observations`() {
        val snapshot = testSnapshot(listOf(button("a", "确认", 0), button("b", "取消", 1)))

        val first = tracker.observe("sess", snapshot)
        val second = tracker.observe("sess", snapshot)

        assertEquals(listOf("@e1", "@e2"), first.nodes.map { it.ref })
        assertEquals(listOf("@e1", "@e2"), second.nodes.map { it.ref })
        assertEquals("s1", first.snapshotId)
        assertEquals("s2", second.snapshotId)
        assertNull(second.diff) // no since → full snapshot, no diff
    }

    @Test
    fun `whitespace and text normalization feed the label`() {
        val node = testNode(id = "a", text = "  确\n认  \n", indexInParent = 0)
        val obs = tracker.observe("sess", testSnapshot(listOf(node)))
        assertEquals("确 认", obs.nodes.single().label)
    }

    // -- since diff --------------------------------------------------------------------------

    @Test
    fun `since diff reports added changed and removed refs`() {
        val first = testSnapshot(listOf(
            button("a", "A", 0),
            button("b", "B", 1),
        ))
        val obs1 = tracker.observe("sess", first)
        assertEquals("s1", obs1.snapshotId)

        val second = testSnapshot(listOf(
            button("a", "A-changed", 0),
            button("c", "C", 2),
        ))
        val obs2 = tracker.observe("sess", second, since = "s1")

        val diff = requireNotNull(obs2.diff)
        assertEquals(listOf("@e1"), diff.changed.map { it.ref })
        assertEquals(listOf("@e3"), diff.added.map { it.ref })
        assertEquals(listOf("@e2"), diff.removed)
        assertEquals("s1", obs2.baseSnapshotId)
    }

    @Test
    fun `matching since id with no content change yields empty diff`() {
        val snapshot = testSnapshot(listOf(button("a", "A", 0)))
        tracker.observe("sess", snapshot)
        val again = tracker.observe("sess", snapshot, since = "s1")
        val diff = requireNotNull(again.diff)
        assertTrue(diff.added.isEmpty())
        assertTrue(diff.changed.isEmpty())
        assertTrue(diff.removed.isEmpty())
    }

    @Test
    fun `stale since id falls back to full snapshot without diff`() {
        val snapshot = testSnapshot(listOf(button("a", "A", 0)))
        val obs = tracker.observe("sess", snapshot, since = "s999")
        assertNull(obs.diff)
        assertNull(obs.baseSnapshotId)
        assertEquals(1, obs.nodes.size)
    }

    // -- list reorder / stale refs -----------------------------------------------------------

    @Test
    fun `list reorder makes the old ref resolve as stale text to prevent mis-tap`() {
        // Initial order: Apple at index 0 (@e1), Banana at index 1 (@e2).
        val first = testSnapshot(listOf(
            button("apple", "Apple", index = 0),
            button("banana", "Banana", index = 1),
        ))
        tracker.observe("sess", first)

        // Reordered list: Banana now occupies the index-0 slot, Apple the index-1 slot.
        val reordered = testSnapshot(listOf(
            button("banana", "Banana", index = 0),
            button("apple", "Apple", index = 1),
        ))

        val stale = tracker.resolve("sess", "@e1", reordered)
        val staleText = assertIs<RefResolution.StaleText>(stale)
        assertEquals("Apple", staleText.expectedLabel)
        assertEquals("Banana", staleText.actualLabel)
    }

    @Test
    fun `ref whose structure slot vanished is expired`() {
        val first = testSnapshot(listOf(button("a", "A", 0)))
        tracker.observe("sess", first)

        val empty = testSnapshot(emptyList(), rootId = null)
        val resolution = tracker.resolve("sess", "@e1", empty)
        assertIs<RefResolution.Expired>(resolution)
    }

    @Test
    fun `unknown ref is expired`() {
        tracker.observe("sess", testSnapshot(listOf(button("a", "A", 0))))
        assertIs<RefResolution.Expired>(tracker.resolve("sess", "@e99", testSnapshot(emptyList(), rootId = null)))
    }

    @Test
    fun `editable node text change is not treated as stale`() {
        val field = testNode(
            id = "field",
            text = "old",
            className = "android.widget.EditText",
            viewId = "com.example.demo:id/input",
            depth = 2,
            indexInParent = 0,
            editable = true,
        )
        tracker.observe("sess", testSnapshot(listOf(field)))

        val edited = testNode(
            id = "field",
            text = "newly typed",
            className = "android.widget.EditText",
            viewId = "com.example.demo:id/input",
            depth = 2,
            indexInParent = 0,
            editable = true,
        )
        val resolved = tracker.resolve("sess", "@e1", testSnapshot(listOf(edited)))
        assertIs<RefResolution.Resolved>(resolved)
    }

    @Test
    fun `withheld drops the sent baseline so next observe is full`() {
        val snapshot = testSnapshot(listOf(button("a", "A", 0)))
        tracker.observe("sess", snapshot)
        tracker.withheld("sess")
        assertNull(tracker.lastSnapshotId("sess"))

        val obs = tracker.observe("sess", snapshot, since = "s1")
        assertNull(obs.diff)
    }

    // -- sessions / LRU ----------------------------------------------------------------------

    @Test
    fun `keeps at most eight sessions with LRU eviction`() {
        val lru = ScreenRefTracker(maxSessions = 8)
        val snapshot = testSnapshot(listOf(button("a", "A", 0)))
        for (i in 0..8) lru.observe("session-$i", snapshot)

        assertEquals(8, lru.sessionCount())
        assertNull(lru.lastSnapshotId("session-0"))
        assertNotNull(lru.lastSnapshotId("session-8"))
        assertNotNull(lru.lastSnapshotId("session-1"))
    }

    @Test
    fun `session access refreshes LRU order`() {
        val lru = ScreenRefTracker(maxSessions = 2)
        val snapshot = testSnapshot(listOf(button("a", "A", 0)))
        lru.observe("a", snapshot)
        lru.observe("b", snapshot)
        // Touch "a" so it is most-recently used; inserting "c" must evict "b".
        assertNotNull(lru.lastSnapshotId("a"))
        lru.observe("c", snapshot)
        assertNotNull(lru.lastSnapshotId("a"))
        assertNotNull(lru.lastSnapshotId("c"))
        assertNull(lru.lastSnapshotId("b"))
        assertEquals(2, lru.sessionCount())
    }

    // -- hash / effect ------------------------------------------------------------------------

    @Test
    fun `fnv1a64 matches the standard empty and a vectors`() {
        assertEquals("cbf29ce484222325", ScreenRefTracker.fnv1a64Hex(""))
        assertEquals("af63dc4c8601ec8c", ScreenRefTracker.fnv1a64Hex("a"))
    }

    @Test
    fun `same tree classifies no_effect`() {
        val snapshot = testSnapshot(listOf(button("a", "A", 0)))
        val effect = ScreenActionEffect.classify(
            requireNotNull(ScreenActionEffect.fingerprint(snapshot)),
            requireNotNull(ScreenActionEffect.fingerprint(snapshot)),
        )
        assertEquals(ScreenActionEffect.NO_EFFECT, effect)
        assertEquals("no_effect", effect.wire)
    }

    @Test
    fun `foreground package change classifies place_changed`() {
        val before = testSnapshot(listOf(button("a", "A", 0)), packageName = "com.example.one")
        val after = testSnapshot(listOf(button("a", "A", 0)), packageName = "com.example.two")
        assertEquals(
            ScreenActionEffect.PLACE_CHANGED,
            ScreenActionEffect.classify(
                requireNotNull(ScreenActionEffect.fingerprint(before)),
                requireNotNull(ScreenActionEffect.fingerprint(after)),
            ),
        )
    }

    @Test
    fun `one to three changed slots classify small_change`() {
        val beforeNodes = listOf(button("a", "A", 0), button("b", "B", 1), button("c", "C", 2))
        val afterNodes = listOf(
            button("a", "A!", 0),
            button("b", "B", 1),
            button("c", "C", 2),
        )
        val effect = ScreenActionEffect.classify(
            requireNotNull(ScreenActionEffect.fingerprint(testSnapshot(beforeNodes))),
            requireNotNull(ScreenActionEffect.fingerprint(testSnapshot(afterNodes))),
        )
        assertEquals(ScreenActionEffect.SMALL_CHANGE, effect)
    }

    @Test
    fun `more than three changed slots classify done`() {
        val before = (0..5).map { button("n$it", "N$it", it) }
        val after = (0..5).map { button("n$it", "changed-$it", it) }
        val effect = ScreenActionEffect.classify(
            requireNotNull(ScreenActionEffect.fingerprint(testSnapshot(before))),
            requireNotNull(ScreenActionEffect.fingerprint(testSnapshot(after))),
        )
        assertEquals(ScreenActionEffect.DONE, effect)
        assertEquals("done", effect.wire)
    }

    @Test
    fun `bounds fall back from pixels to the normalized grid`() {
        val node = testNode(
            id = "a",
            text = "A",
            bounds = RectNorm(0, 0, 0, 0),
        ).copy(bounds = riffet.mobile.plugin.RectPx(100, 200, 1000, 1200))
        val snapshot = testSnapshot(listOf(node), width = 1080, height = 2400)
        val tracked = tracker.observe("s", snapshot).nodes.single()
        // grid(100,1080) ≈ 92; grid(200,2400) ≈ 83.
        assertTrue(tracked.bounds.left in 90..94)
        assertTrue(tracked.bounds.top in 80..86)
        assertFalse(tracked.point.x == 0)
    }
}
