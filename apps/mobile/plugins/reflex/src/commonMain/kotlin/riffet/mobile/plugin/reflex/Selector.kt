package riffet.mobile.plugin.reflex

import riffet.mobile.plugin.UiNode
import riffet.mobile.plugin.UiTreeSnapshot

/**
 * Clean-room implementation of the GKD-core selector subset used by `:plugins:reflex`.
 *
 * Syntax (a deliberately small, independent implementation of the documented behavior):
 * ```
 * selector   := step (combinator step)*
 * step       := type? ('[' boolean-expr ']')* '@'?
 * boolean    := or
 * or         := and ('||' and)*
 * and        := atom ('&&' atom)*
 * atom       := attr op value
 * combinator := '<<' | '>' | '<' | '+' | '-'
 * ```
 *
 * A chain is read left to right: `A > B` means `B` is a direct child of `A`; `A << B` means
 * `B` is an ancestor of `A`. The trailing `@` marks the node that should actually be clicked when
 * a chain matches; without it the final step is the target.
 *
 * This file contains no third-party/GPL code — only the grammar and evaluation semantics
 * described by the product specification.
 */

/** Comparisons supported inside attribute filters. */
enum class SelectorOp(val wire: String) {
    EQ("="),
    NEQ("!="),
    CONTAINS("*="),
    STARTS_WITH("^="),
    ENDS_WITH("$="),
    REGEX("~="),
    GT(">"),
    LT("<"),
    GTE(">="),
    LTE("<="),
    ;

    companion object {
        /** Longest operators first so `<=`/`>=` win over `<`/`>`. */
        fun parse(raw: String): SelectorOp? = entries.firstOrNull { it.wire == raw }
    }
}

/** Relationship between two adjacent selector steps. */
enum class Combinator(val wire: String) {
    CHILD(">"),
    PARENT("<"),
    NEXT_SIBLING("+"),
    PREV_SIBLING("-"),
    ANCESTOR("<<"),
}

/** A single atomic attribute comparison, e.g. `text*="跳过"`. */
data class AtomPredicate(
    val attr: String,
    val op: SelectorOp,
    val value: String,
) : Predicate

/** Boolean predicate tree inside one `[...]` group. */
sealed interface Predicate {
    data class And(val left: Predicate, val right: Predicate) : Predicate
    data class Or(val left: Predicate, val right: Predicate) : Predicate
}

/** One matcher segment: optional type plus all `[...]` groups (groups are AND-ed). */
data class Matcher(
    /** `null` or `"*"` means any class; otherwise matched against simple/full class name. */
    val type: String? = null,
    val groups: List<Predicate> = emptyList(),
) {
    fun matches(node: UiNode): Boolean {
        val typeOk = when {
            type == null || type == "*" -> true
            else -> type == node.simpleName || type == node.className
        }
        return typeOk && groups.all { it.eval(node) }
    }
}

/** One chain step: how it relates to the previous step, its matcher, and the `@` target flag. */
data class SelectorStep(
    val combinator: Combinator? = null,
    val matcher: Matcher,
    val target: Boolean = false,
)

/** A parsed selector. */
data class Selector(
    val raw: String,
    val steps: List<SelectorStep>,
) {
    /** True when the selector navigates the tree (needs a snapshot rather than a bare fast query). */
    val hasCombinators: Boolean get() = steps.any { it.combinator != null }

    /** Index of the `@`-marked target step, or the final step when no marker is present. */
    val targetIndex: Int
        get() = steps.indexOfLast { it.target }.let { if (it < 0) steps.lastIndex else it }

    /** All chain matches, each carrying the full path and the resolved click target. */
    fun evaluate(snapshot: UiTreeSnapshot): List<SelectorMatch> {
        if (steps.isEmpty()) return emptyList()
        var paths: List<List<UiNode>> = snapshot.nodes.values
            .filter { steps.first().matcher.matches(it) }
            .map { listOf(it) }

        for (i in 1..steps.lastIndex) {
            val step = steps[i]
            val next = ArrayList<List<UiNode>>(paths.size)
            for (path in paths) {
                val current = path.last()
                val neighbours = navigate(step.combinator, current, snapshot)
                for (n in neighbours) {
                    if (step.matcher.matches(n)) next.add(path + n)
                }
            }
            paths = next
            if (paths.isEmpty()) return emptyList()
        }

        val ti = targetIndex
        return paths.map { path ->
            SelectorMatch(target = path[ti], path = path, targetIndex = ti)
        }
    }

    /** Convenience: target nodes of every match. */
    fun matchTargets(snapshot: UiTreeSnapshot): List<UiNode> = evaluate(snapshot).map { it.target }

    /** Whether at least one chain match exists. */
    fun matches(snapshot: UiTreeSnapshot): Boolean = evaluate(snapshot).isNotEmpty()

    /**
     * Single-node test for a flat (non-relational) selector. Relational selectors need a tree
     * snapshot and return `false` here; use [evaluate] for those.
     */
    fun matches(node: UiNode): Boolean =
        !hasCombinators && steps.size == 1 && steps.single().matcher.matches(node)

    /** Alias of [matches] for callers that prefer an explicit name. */
    fun matchesNode(node: UiNode): Boolean = matches(node)

    /**
     * Extracts native fast-query anchors from the selector. Only literal equality/substring atoms
     * are usable by `findByViewId` / `findByText`; regex and numeric-only filters are ignored.
     */
    fun extractFastQuery(): FastQuery = FastQueryExtractor.extract(this)

    private fun navigate(
        combinator: Combinator?,
        current: UiNode,
        snapshot: UiTreeSnapshot,
    ): List<UiNode> = when (combinator) {
        Combinator.CHILD -> snapshot.childrenOf(current)
        Combinator.PARENT -> listOfNotNull(snapshot.parentOf(current))
        Combinator.ANCESTOR -> {
            val out = ArrayList<UiNode>()
            var p = snapshot.parentOf(current)
            while (p != null) {
                out += p
                p = snapshot.parentOf(p)
            }
            out
        }
        Combinator.NEXT_SIBLING -> siblings(current, snapshot).nextOf(current)
        Combinator.PREV_SIBLING -> siblings(current, snapshot).prevOf(current)
        null -> emptyList()
    }

    private fun List<UiNode>.nextOf(current: UiNode): List<UiNode> {
        val idx = indexOfFirst { it.id == current.id }
        return if (idx >= 0 && idx + 1 < size) listOf(this[idx + 1]) else emptyList()
    }

    private fun List<UiNode>.prevOf(current: UiNode): List<UiNode> {
        val idx = indexOfFirst { it.id == current.id }
        return if (idx > 0) listOf(this[idx - 1]) else emptyList()
    }

    private fun siblings(current: UiNode, snapshot: UiTreeSnapshot): List<UiNode> {
        val parent = snapshot.parentOf(current) ?: return emptyList()
        val ordered = parent.childIds.mapNotNull { snapshot.node(it) }
        if (ordered.size >= parent.childIds.size) return ordered
        return snapshot.nodes.values
            .filter { it.parentId == parent.id }
            .sortedBy { it.indexInParent }
    }

    companion object {
        fun parse(input: String): Selector = SelectorParser.parse(input)
        fun parseOrNull(input: String): Selector? = runCatching { parse(input) }.getOrNull()
    }
}

/** One fully matched chain. */
data class SelectorMatch(
    val target: UiNode,
    val path: List<UiNode>,
    val targetIndex: Int,
)

/**
 * Native fast-query anchors extracted from a [Selector]. The plugin tries these through
 * `NodeQueryPort` before capturing a whole tree.
 */
data class FastQuery(
    val viewIds: List<String> = emptyList(),
    val textExact: List<String> = emptyList(),
    val textContains: List<String> = emptyList(),
    val descExact: List<String> = emptyList(),
    val descContains: List<String> = emptyList(),
) {
    val isEmpty: Boolean
        get() = viewIds.isEmpty() && textExact.isEmpty() && textContains.isEmpty() &&
            descExact.isEmpty() && descContains.isEmpty()

    /** First exact `id`/`vid` anchor (alias [id]). */
    val viewId: String? get() = viewIds.firstOrNull()
    val id: String? get() = viewId

    /** Best text anchor: exact first, then substring (alias [text]). */
    val text: String? get() = textExact.firstOrNull() ?: textContains.firstOrNull()

    val textAnchor: String? get() = text

    val desc: String? get() = descExact.firstOrNull() ?: descContains.firstOrNull()

    /** Every literal text anchor, exact or substring, usable with `findByText`. */
    val allTextAnchors: List<String> get() = textExact + textContains
    val allDescAnchors: List<String> get() = descExact + descContains
}

internal object FastQueryExtractor {
    fun extract(selector: Selector): FastQuery {
        val viewIds = LinkedHashSet<String>()
        val textExact = LinkedHashSet<String>()
        val textContains = LinkedHashSet<String>()
        val descExact = LinkedHashSet<String>()
        val descContains = LinkedHashSet<String>()

        for (step in selector.steps) {
            for (group in step.matcher.groups) {
                forEachAtom(group) { atom ->
                    val value = atom.value
                    when (atom.attr.lowercase()) {
                        "id", "vid" -> if (atom.op == SelectorOp.EQ && value.isNotEmpty()) viewIds += value
                        "text" -> when (atom.op) {
                            SelectorOp.EQ -> if (value.isNotEmpty()) textExact += value
                            SelectorOp.CONTAINS -> if (value.isNotEmpty()) textContains += value
                            else -> Unit
                        }
                        "desc" -> when (atom.op) {
                            SelectorOp.EQ -> if (value.isNotEmpty()) descExact += value
                            SelectorOp.CONTAINS -> if (value.isNotEmpty()) descContains += value
                            else -> Unit
                        }
                        else -> Unit
                    }
                }
            }
        }
        return FastQuery(
            viewIds = viewIds.toList(),
            textExact = textExact.toList(),
            textContains = textContains.toList(),
            descExact = descExact.toList(),
            descContains = descContains.toList(),
        )
    }

    private fun forEachAtom(predicate: Predicate, consumer: (AtomPredicate) -> Unit) {
        when (predicate) {
            is AtomPredicate -> consumer(predicate)
            is Predicate.And -> {
                forEachAtom(predicate.left, consumer)
                forEachAtom(predicate.right, consumer)
            }
            is Predicate.Or -> {
                forEachAtom(predicate.left, consumer)
                forEachAtom(predicate.right, consumer)
            }
        }
    }
}

/** Boolean evaluation of a predicate tree against a node. */
internal fun Predicate.eval(node: UiNode): Boolean = when (this) {
    is AtomPredicate -> evalAtom(this, node)
    is Predicate.And -> left.eval(node) && right.eval(node)
    is Predicate.Or -> left.eval(node) || right.eval(node)
}

private fun evalAtom(atom: AtomPredicate, node: UiNode): Boolean {
    val candidates = attrCandidates(node, atom.attr)
    if (candidates.isEmpty()) return false
    val value = atom.value
    return when (atom.op) {
        SelectorOp.EQ -> candidates.any { it == value || looseEquals(it, value) }
        SelectorOp.NEQ -> candidates.none { it == value || looseEquals(it, value) }
        SelectorOp.CONTAINS -> candidates.any { it.contains(value) }
        SelectorOp.STARTS_WITH -> candidates.any { it.startsWith(value) }
        SelectorOp.ENDS_WITH -> candidates.any { it.endsWith(value) }
        SelectorOp.REGEX -> {
            val regex = runCatching { Regex(value) }.getOrNull() ?: return false
            candidates.any { regex.containsMatchIn(it) }
        }
        SelectorOp.GT, SelectorOp.LT, SelectorOp.GTE, SelectorOp.LTE -> {
            val target = value.toDoubleOrNull() ?: return false
            candidates.any { raw ->
                val n = raw.toDoubleOrNull() ?: return@any false
                when (atom.op) {
                    SelectorOp.GT -> n > target
                    SelectorOp.LT -> n < target
                    SelectorOp.GTE -> n >= target
                    SelectorOp.LTE -> n <= target
                    else -> false
                }
            }
        }
    }
}

/** Numeric/boolean tolerant equality for unquoted literal values. */
private fun looseEquals(actual: String, expected: String): Boolean {
    if (actual == expected) return true
    val a = actual.lowercase()
    val e = expected.lowercase()
    if ((e == "true" || e == "1") && (a == "true" || a == "1")) return true
    if ((e == "false" || e == "0") && (a == "false" || a == "0")) return true
    return false
}

private fun attrCandidates(node: UiNode, attr: String): List<String> = when (attr.lowercase()) {
    "text" -> listOfNotNull(node.text)
    "desc" -> listOfNotNull(node.desc)
    // `id` accepts both the fully qualified resource id and the short `:id/` suffix.
    "id" -> listOfNotNull(node.viewId, node.shortViewId)
    "vid" -> listOfNotNull(node.shortViewId)
    // `name` matches either the full class name or the simple class name.
    "name" -> listOfNotNull(node.className, node.simpleName)
    "class", "clazz" -> listOfNotNull(node.className)
    "clickable" -> listOf(node.clickable.toString())
    "longclickable" -> listOf(node.longClickable.toString())
    "enabled" -> listOf(node.enabled.toString())
    "visible" , "visibletouser" -> listOf(node.visibleToUser.toString())
    "depth" -> listOf(node.depth.toString())
    "childcount" -> listOf(node.childCount.toString())
    "index" -> listOf(node.indexInParent.toString())
    "width" -> listOf(node.bounds.width.toString())
    "height" -> listOf(node.bounds.height.toString())
    "checkable" -> listOf(node.checkable.toString())
    "checked" -> listOf(node.checked.toString())
    "scrollable" -> listOf(node.scrollable.toString())
    else -> emptyList()
}
