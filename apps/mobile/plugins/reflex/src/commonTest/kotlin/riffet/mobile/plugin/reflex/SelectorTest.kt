package riffet.mobile.plugin.reflex

import riffet.mobile.plugin.UiNode
import riffet.mobile.plugin.UiTreeSnapshot
import riffet.mobile.plugin.RectNorm
import riffet.mobile.plugin.RectPx
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.test.assertFailsWith

class SelectorTest {

    private fun node(
        id: String = "n",
        className: String? = "android.widget.TextView",
        text: String? = null,
        desc: String? = null,
        viewId: String? = null,
        clickable: Boolean = false,
        enabled: Boolean = true,
        visible: Boolean = true,
        depth: Int = 0,
        index: Int = 0,
        childCount: Int = 0,
        width: Int = 100,
        height: Int = 50,
        parentId: String? = null,
        childIds: List<String> = emptyList(),
    ) = UiNode(
        id = id,
        packageName = "com.demo",
        className = className,
        text = text,
        desc = desc,
        viewId = viewId,
        bounds = RectPx(0, 0, width, height),
        normBounds = RectNorm(0, 0, width, height),
        clickable = clickable,
        enabled = enabled,
        visibleToUser = visible,
        depth = depth,
        indexInParent = index,
        childCount = childCount,
        parentId = parentId,
        childIds = childIds,
    )

    private fun snapshot(vararg nodes: UiNode, rootId: String? = nodes.firstOrNull()?.id) =
        UiTreeSnapshot(null, 1080, 1920, rootId, nodes.associateBy { it.id }, 1L)

    // --- type matching -------------------------------------------------------

    @Test
    fun wildcardTypeMatchesAnything() {
        val s = Selector.parse("*")
        assertTrue(s.matches(snapshot(node(className = "android.widget.Button"))))
        assertTrue(s.matches(snapshot(node(className = "com.x.CustomView"))))
    }

    @Test
    fun typeMatchesSimpleNameAndFullClassName() {
        val textView = node(className = "android.widget.TextView")
        assertTrue(Selector.parse("TextView").matches(snapshot(textView)))
        assertTrue(Selector.parse("android.widget.TextView").matches(snapshot(textView)))
        assertFalse(Selector.parse("Button").matches(snapshot(textView)))

        // A selector given as a bare class name also matches an exact full class name.
        val bare = node(className = "TextView")
        assertTrue(Selector.parse("TextView").matches(snapshot(bare)))
    }

    // --- attributes and operators --------------------------------------------

    @Test
    fun textOperators() {
        val n = node(text = "跳过广告")
        val snap = snapshot(n)
        assertTrue(Selector.parse("[text='跳过广告']").matches(snap))
        assertTrue(Selector.parse("[text=\"跳过广告\"]").matches(snap))
        assertTrue(Selector.parse("[text*='跳过']").matches(snap))
        assertTrue(Selector.parse("[text^='跳过']").matches(snap))
        assertTrue(Selector.parse("[text$='广告']").matches(snap))
        assertTrue(Selector.parse("[text!='跳过']").matches(snap))
        assertFalse(Selector.parse("[text='跳过']").matches(snap))
        assertFalse(Selector.parse("[text*='登录']").matches(snap))
        assertFalse(Selector.parse("[text^='广告']").matches(snap))
    }

    @Test
    fun regexOperator() {
        val n = node(text = "3 秒后跳过")
        val snap = snapshot(n)
        assertTrue(Selector.parse("[text~='\\d+']").matches(snap))
        assertTrue(Selector.parse("[text~='跳过']").matches(snap))
        assertFalse(Selector.parse("[text~='^跳过']").matches(snap))
        // Invalid regex never matches instead of throwing during evaluation.
        assertFalse(Selector.parse("[text~='[']").matches(snap))
    }

    @Test
    fun descAttribute() {
        val snap = snapshot(node(desc = "关闭按钮"))
        assertTrue(Selector.parse("[desc='关闭按钮']").matches(snap))
        assertTrue(Selector.parse("[desc*='关闭']").matches(snap))
        assertTrue(Selector.parse("[desc$='按钮']").matches(snap))
        assertFalse(Selector.parse("[desc*='广告']").matches(snap))
    }

    @Test
    fun idMatchesFullAndShortViewId() {
        val n = node(viewId = "com.example.app:id/skip_btn")
        val snap = snapshot(n)
        assertEquals("skip_btn", n.shortViewId)
        assertTrue(Selector.parse("[id='skip_btn']").matches(snap))
        assertTrue(Selector.parse("[id='com.example.app:id/skip_btn']").matches(snap))
        assertTrue(Selector.parse("[id*='skip']").matches(snap))
        assertTrue(Selector.parse("[vid='skip_btn']").matches(snap))
        assertFalse(Selector.parse("[vid='other']").matches(snap))
    }

    @Test
    fun nameMatchesClassNameAndSimpleName() {
        val n = node(className = "android.widget.ImageButton")
        val snap = snapshot(n)
        assertTrue(Selector.parse("[name='ImageButton']").matches(snap))
        assertTrue(Selector.parse("[name='android.widget.ImageButton']").matches(snap))
    }

    @Test
    fun booleanAndNumericAttributes() {
        val n = node(clickable = true, enabled = false, visible = true, depth = 3,
            index = 2, childCount = 4, width = 200, height = 80)
        val snap = snapshot(n)
        assertTrue(Selector.parse("[clickable=true]").matches(snap))
        assertTrue(Selector.parse("[clickable='true']").matches(snap))
        assertTrue(Selector.parse("[enabled=false]").matches(snap))
        assertTrue(Selector.parse("[visibleToUser=true]").matches(snap))
        assertTrue(Selector.parse("[depth=3]").matches(snap))
        assertTrue(Selector.parse("[childCount>=4]").matches(snap))
        assertTrue(Selector.parse("[index<5]").matches(snap))
        assertTrue(Selector.parse("[width>100]").matches(snap))
        assertTrue(Selector.parse("[height<=80]").matches(snap))
        assertFalse(Selector.parse("[width>=201]").matches(snap))
        assertFalse(Selector.parse("[clickable=false]").matches(snap))
    }

    @Test
    fun logicalAndOrInsideBracketsAndAcrossBrackets() {
        val n = node(text = "跳过", clickable = true)
        val snap = snapshot(n)
        assertTrue(Selector.parse("[text='跳过' && clickable=true]").matches(snap))
        assertTrue(Selector.parse("[text='登录' || clickable=true]").matches(snap))
        assertFalse(Selector.parse("[text='登录' && clickable=false]").matches(snap))
        // Adjacent brackets are AND-ed.
        assertTrue(Selector.parse("[text='跳过'][clickable=true]").matches(snap))
        assertFalse(Selector.parse("[text='跳过'][clickable=false]").matches(snap))
    }

    @Test
    fun unknownAttributeDoesNotMatch() {
        val snap = snapshot(node())
        assertFalse(Selector.parse("[doesNotExist=1]").matches(snap))
        // != on an absent attribute is still false (no value to differ).
        assertFalse(Selector.parse("[doesNotExist!=1]").matches(snap))
    }

    // --- combinators ---------------------------------------------------------

    private fun relationshipTree(): UiTreeSnapshot {
        val root = node("root", className = "android.widget.FrameLayout",
            viewId = "com.demo:id/root", parentId = null,
            childIds = listOf("ad", "panel"), depth = 0)
        val ad = node("ad", className = "android.widget.FrameLayout",
            viewId = "com.demo:id/ad", parentId = "root",
            childIds = listOf("label", "skip"), depth = 1, index = 0)
        val label = node("label", text = "广告", viewId = "com.demo:id/label", parentId = "ad", depth = 2, index = 0)
        val skip = node("skip", text = "跳过", viewId = "com.demo:id/skip_btn",
            clickable = true, parentId = "ad", depth = 2, index = 1, width = 120, height = 60)
        val panel = node("panel", className = "android.widget.LinearLayout", parentId = "root",
            childIds = listOf("close"), depth = 1, index = 1)
        val close = node("close", text = "关闭", clickable = true, parentId = "panel", depth = 2, index = 0)
        return snapshot(root, ad, label, skip, panel, close)
    }

    @Test
    fun childCombinator() {
        val snap = relationshipTree()
        val matches = Selector.parse("FrameLayout > TextView[text='跳过']").evaluate(snap)
        assertEquals(1, matches.size)
        assertEquals("skip", matches.single().target.id)
    }

    @Test
    fun parentCombinator() {
        val snap = relationshipTree()
        val m = Selector.parse("TextView[text='跳过'] < FrameLayout").evaluate(snap)
        // Default target is the last step (the parent `ad`).
        assertEquals(listOf("skip", "ad"), m.single().path.map { it.id })
        assertEquals("ad", m.single().target.id)
    }

    @Test
    fun ancestorCombinatorSkipsLevels() {
        val snap = relationshipTree()
        val m = Selector.parse("TextView[text='跳过'] << [id='root']").evaluate(snap)
        assertEquals(1, m.size)
        assertEquals("root", m.single().target.id)
    }

    @Test
    fun siblingCombinators() {
        val snap = relationshipTree()
        // label and skip are adjacent siblings under `ad`; label immediately precedes skip.
        val next = Selector.parse("TextView[text='广告'] + TextView[text='跳过']").evaluate(snap)
        assertEquals("skip", next.single().target.id)

        val prev = Selector.parse("TextView[text='跳过'] - TextView[text='广告']").evaluate(snap)
        assertEquals("label", prev.single().target.id)
    }

    @Test
    fun targetMarkerSelectsEarlierChainNode() {
        val snap = relationshipTree()
        // `@` on the first step: even though `root` is the last step, the click target is `skip`.
        val m = Selector.parse("TextView[text='跳过']@ << [id='root']").evaluate(snap)
        assertEquals("skip", m.single().target.id)
        assertEquals(0, m.single().targetIndex)

        // @ on a middle step of a three-step chain.
        val three = Selector.parse("[id='skip_btn'] << [id='ad']@ > [text='广告']").evaluate(snap)
        assertEquals("ad", three.single().target.id)
        assertEquals(1, three.single().targetIndex)
    }

    @Test
    fun noMatchReturnsEmpty() {
        val snap = relationshipTree()
        assertTrue(Selector.parse("[text='不存在']").evaluate(snap).isEmpty())
        assertTrue(Selector.parse("[text='跳过'] > [text='关闭']").evaluate(snap).isEmpty())
    }

    // --- fast query extraction ----------------------------------------------

    @Test
    fun extractFastQueryIdTextAndContains() {
        val idOnly = Selector.parse("[id='skip_btn']").extractFastQuery()
        assertEquals(listOf("skip_btn"), idOnly.viewIds)
        assertEquals("skip_btn", idOnly.id)

        val exactText = Selector.parse("[text='跳过']").extractFastQuery()
        assertEquals(listOf("跳过"), exactText.textExact)
        assertEquals("跳过", exactText.text)

        val containsText = Selector.parse("[text*='跳过']").extractFastQuery()
        assertEquals(listOf("跳过"), containsText.textContains)
        assertEquals("跳过", containsText.text)

        val desc = Selector.parse("[desc*='关闭']").extractFastQuery()
        assertEquals(listOf("关闭"), desc.descContains)
    }

    @Test
    fun extractFastQueryIgnoresRegexAndNumeric() {
        val fq = Selector.parse("[text~='\\d+'][depth>2]").extractFastQuery()
        assertTrue(fq.isEmpty)
    }

    @Test
    fun extractFastQueryCollectsMultipleAnchorsAcrossGroups() {
        val fq = Selector.parse("[id='a'][text='x' || text*='y']").extractFastQuery()
        assertEquals(listOf("a"), fq.viewIds)
        assertTrue(fq.textExact.contains("x"))
        assertTrue(fq.textContains.contains("y"))
    }

    // --- parser errors -------------------------------------------------------

    @Test
    fun invalidSelectorsThrowOrReturnNull() {
        assertFailsWith<SelectorParseException> { Selector.parse("") }
        assertFailsWith<SelectorParseException> { Selector.parse("[text='x") }
        assertFailsWith<SelectorParseException> { Selector.parse("TextView >") }
        assertNull(Selector.parseOrNull("@@@"))
    }
}
