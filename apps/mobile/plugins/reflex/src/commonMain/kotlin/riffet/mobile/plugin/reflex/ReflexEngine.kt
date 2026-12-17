package riffet.mobile.plugin.reflex

import riffet.mobile.plugin.NodeQueryPort
import riffet.mobile.plugin.UiNode
import riffet.mobile.plugin.UiTreeSnapshot

/** A rule with its selector strings parsed once. */
data class CompiledReflexRule(
    val rule: ReflexRule,
    val matches: List<Selector>,
    val anyMatches: List<Selector>,
    val excludeMatches: List<Selector>,
    val parseErrors: List<String> = emptyList(),
) {
    val valid: Boolean get() = parseErrors.isEmpty() && (matches.isNotEmpty() || anyMatches.isNotEmpty())
}

fun ReflexRule.compile(): CompiledReflexRule {
    val errors = ArrayList<String>()
    fun parseAll(list: List<String>, label: String): List<Selector> = list.mapNotNull { raw ->
        Selector.parseOrNull(raw) ?: run {
            errors += "Invalid $label selector for ${id}: $raw"
            null
        }
    }
    return CompiledReflexRule(
        rule = this,
        matches = parseAll(matches, "matches"),
        anyMatches = parseAll(anyMatches, "anyMatches"),
        excludeMatches = parseAll(excludeMatches, "excludeMatches"),
        parseErrors = errors,
    )
}

/** A resolved click target plus the evidence used. */
data class ResolvedHit(
    val target: UiNode,
    val viaFastQuery: Boolean,
    val snapshot: UiTreeSnapshot?,
    val selectorRaw: String?,
) {
    /** All visible text/desc available for the safety gate's anti-IAP scan. */
    fun safetyTexts(): List<String> {
        val snap = snapshot
        if (snap != null) {
            return snap.nodes.values.asSequence()
                .flatMap { sequenceOf(it.text, it.desc) }
                .filterNotNull()
                .filter { it.isNotBlank() }
                .take(250)
                .toList()
        }
        return listOfNotNull(target.text, target.desc).filter { it.isNotBlank() }
    }
}

/**
 * Pure tree evaluation of a compiled rule.
 *
 * Semantics: every `matches` selector must match (AND); when `anyMatches` is present at least one
 * must match (OR); any `excludeMatches` hit vetoes the rule. The click target is the `@`-marked
 * node of the first `matches` hit, else the first `anyMatches` hit.
 */
object ReflexMatcher {

    fun resolveInSnapshot(compiled: CompiledReflexRule, snapshot: UiTreeSnapshot): ResolvedHit? {
        for (exclude in compiled.excludeMatches) {
            if (exclude.matches(snapshot)) return null
        }

        var primary: SelectorMatch? = null
        for ((index, selector) in compiled.matches.withIndex()) {
            val hits = selector.evaluate(snapshot)
            if (hits.isEmpty()) return null
            if (index == 0) primary = hits.first()
        }

        var anyHit: SelectorMatch? = null
        if (compiled.anyMatches.isNotEmpty()) {
            for (selector in compiled.anyMatches) {
                val hits = selector.evaluate(snapshot)
                if (hits.isNotEmpty()) {
                    anyHit = hits.first()
                    break
                }
            }
            if (anyHit == null) return null
        }

        val chosen = primary ?: anyHit ?: return null
        val raw = compiled.matches.firstOrNull()?.raw ?: compiled.anyMatches.firstOrNull()?.raw
        return ResolvedHit(
            target = chosen.target,
            viaFastQuery = false,
            snapshot = snapshot,
            selectorRaw = raw,
        )
    }
}

/**
 * Selector resolution with the native fast-query fast path and a tree-snapshot fallback.
 *
 * Simple single-segment selectors with literal `id`/`text` anchors are resolved through
 * [NodeQueryPort] without capturing the whole tree. Anything relational, regex-only, or carrying
 * an exclusion falls back to a bounded snapshot and full evaluation.
 */
class ReflexQueryEngine(
    private val nodes: NodeQueryPort,
    private val maxNodes: Int = 2000,
    private val maxDepth: Int = 60,
) {

    suspend fun resolve(
        compiled: CompiledReflexRule,
        /** Optional shared snapshot loader (memoized by the caller across rules). */
        loadSnapshot: (suspend () -> UiTreeSnapshot?)? = null,
    ): ResolvedHit? {
        if (!compiled.valid) return null
        if (compiled.rule.fastQuery) {
            val fast = tryFast(compiled)
            if (fast != null) return fast
        }
        val snapshot = loadSnapshot?.invoke() ?: nodes.captureActiveTree(maxNodes, maxDepth) ?: return null
        return ReflexMatcher.resolveInSnapshot(compiled, snapshot)
    }

    private suspend fun tryFast(compiled: CompiledReflexRule): ResolvedHit? {
        // Relational chains and exclusions need the tree; the fast path only handles flat selectors.
        if (compiled.excludeMatches.isNotEmpty()) return null
        val all = compiled.matches + compiled.anyMatches
        if (all.any { it.hasCombinators }) return null

        var primaryTarget: UiNode? = null
        var primaryRaw: String? = null

        if (compiled.matches.isNotEmpty()) {
            for ((index, selector) in compiled.matches.withIndex()) {
                val node = fastResolveSelector(selector) ?: return null
                if (index == 0) {
                    primaryTarget = node
                    primaryRaw = selector.raw
                }
            }
        }

        if (compiled.anyMatches.isNotEmpty()) {
            var anyTarget: UiNode? = null
            var anyRaw: String? = null
            for (selector in compiled.anyMatches) {
                val node = fastResolveSelector(selector)
                if (node != null) {
                    anyTarget = node
                    anyRaw = selector.raw
                    break
                }
            }
            if (anyTarget == null) return null
            if (primaryTarget == null) {
                primaryTarget = anyTarget
                primaryRaw = anyRaw
            }
        }

        val target = primaryTarget ?: return null
        return ResolvedHit(
            target = target,
            viaFastQuery = true,
            snapshot = null,
            selectorRaw = primaryRaw,
        )
    }

    /** Native anchor lookup followed by a full predicate re-check (native text lookup is substring). */
    private suspend fun fastResolveSelector(selector: Selector): UiNode? {
        if (selector.steps.size != 1) return null
        val matcher = selector.steps.single().matcher
        val fast = selector.extractFastQuery()
        if (fast.isEmpty) return null

        val candidates = LinkedHashMap<String, UiNode>()
        for (viewId in fast.viewIds) {
            runCatching { nodes.findByViewId(viewId) }.getOrDefault(emptyList())
                .forEach { candidates[it.id] = it }
        }
        for (text in fast.allTextAnchors) {
            runCatching { nodes.findByText(text) }.getOrDefault(emptyList())
                .forEach { candidates[it.id] = it }
        }
        // Desc has no dedicated native port; such selectors intentionally fall back to the tree.

        return candidates.values.firstOrNull { matcher.matches(it) }
    }
}
