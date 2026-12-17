package riffet.mobile.plugin.screenagent

import riffet.mobile.plugin.PointNorm
import riffet.mobile.plugin.RectNorm
import riffet.mobile.plugin.UiNode
import riffet.mobile.plugin.UiTreeSnapshot
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/** Wire values for what one action did, read off the trees before and after it (R3 `ScreenEffect`). */
enum class ScreenActionEffect(val wire: String) {
    PLACE_CHANGED("place_changed"),
    NO_EFFECT("no_effect"),
    SMALL_CHANGE("small_change"),
    DONE("done"),
    ;

    companion object {
        /** At most this many structural slots changed is a small change. */
        const val SMALL_CHANGE_LIMIT = 3

        /**
         * Classifies the effect of an action between two fingerprints. A foreground/place change wins;
         * identical content is `no_effect`; otherwise the count of changed structure slots decides
         * `small_change` vs `done`.
         */
        fun classify(before: ScreenFingerprint, after: ScreenFingerprint): ScreenActionEffect {
            if (before.packageName != after.packageName) return PLACE_CHANGED
            if (before.overallHash == after.overallHash) return NO_EFFECT
            val keys = before.signatures.keys + after.signatures.keys
            var changed = 0
            for (key in keys) {
                if (before.signatures[key] != after.signatures[key]) changed++
            }
            return if (changed <= SMALL_CHANGE_LIMIT) SMALL_CHANGE else DONE
        }

        /** Builds a location-independent fingerprint of a tree (null snapshot → null). */
        fun fingerprint(snapshot: UiTreeSnapshot?): ScreenFingerprint? {
            if (snapshot == null) return null
            val ordered = ScreenRefTracker.flatten(snapshot, ScreenRefTracker.DEFAULT_MAX_NODES)
            val ordinals = HashMap<String, Int>()
            val signatures = LinkedHashMap<String, String>()
            for (node in ordered) {
                val signature = ScreenRefTracker.structureSignature(node)
                val ordinal = ordinals[signature] ?: 0
                ordinals[signature] = ordinal + 1
                signatures["$signature#$ordinal"] =
                    ScreenRefTracker.contentHash(node, ScreenRefTracker.normBounds(node, snapshot))
            }
            val joined = buildString {
                append(snapshot.place?.packageName.orEmpty())
                append('|')
                for ((key, hash) in signatures) append(key).append('=').append(hash).append(';')
            }
            return ScreenFingerprint(
                packageName = snapshot.place?.packageName,
                overallHash = ScreenRefTracker.fnv1a64Hex(joined),
                signatures = signatures,
            )
        }
    }
}

/** Content fingerprint used by [ScreenActionEffect.classify]. */
data class ScreenFingerprint(
    val packageName: String?,
    val overallHash: String,
    val signatures: Map<String, String>,
)

/** One node with its stable ref and the data the agent needs. */
data class TrackedNode(
    val ref: String,
    val node: UiNode,
    val signature: String,
    val ordinal: Int,
    val contentHash: String,
    val label: String,
    val bounds: RectNorm,
    val point: PointNorm,
)

/** Incremental diff against the last observation the session was sent. */
data class ScreenDiff(
    val added: List<TrackedNode>,
    val changed: List<TrackedNode>,
    val removed: List<String>,
)

/** Result of [ScreenRefTracker.observe]. */
data class ScreenObservation(
    val snapshotId: String,
    val baseSnapshotId: String?,
    val packageName: String?,
    val nodes: List<TrackedNode>,
    val diff: ScreenDiff?,
    val contentHash: String,
)

/** Outcome of resolving an `@eN` step target against a freshly captured tree. */
sealed interface RefResolution {
    data class Resolved(
        val ref: String,
        val node: UiNode,
        val point: PointNorm,
        val label: String,
    ) : RefResolution

    /** Same structural slot, but the text the agent saw no longer matches (possible reorder/repurpose). */
    data class StaleText(
        val ref: String,
        val expectedLabel: String,
        val actualLabel: String,
        val node: UiNode,
        val point: PointNorm,
    ) : RefResolution

    data class Expired(val ref: String, val reason: String) : RefResolution
}

/**
 * Per-session stable `@eN` references over [UiTreeSnapshot]s.
 *
 * Refs survive across reads whenever a node keeps the same structure signature
 * (`className + viewId + depth + indexInParent`) and the same occurrence ordinal among identical
 * signatures. `since` diffing is anchored to the last observation actually sent to the agent;
 * act-time tree reads bind refs but never advance that sent baseline (mirroring R3 `ScreenRefs`).
 *
 * Not thread-safe: the executor serialises calls per session.
 */
class ScreenRefTracker(
    private val maxSessions: Int = DEFAULT_MAX_SESSIONS,
) {
    private class Session {
        var nextRef = 1
        var sequence = 0
        var lastId: String? = null

        /** Persistent structural key (`signature#ordinal`) → `@eN`. */
        val keyToRef = LinkedHashMap<String, String>()

        /** Ref → record of the last observation sent to the agent. */
        val sentByRef = LinkedHashMap<String, SentRef>()

        /** Last sent observation, ref → node, for `since` diffs. */
        var lastNodes: Map<String, TrackedNode> = emptyMap()
    }

    private data class SentRef(
        val ref: String,
        val label: String,
        val contentHash: String,
    )

    private val sessions = object : LinkedHashMap<String, Session>(INITIAL_CAPACITY, LOAD_FACTOR, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Session>): Boolean =
            size > maxSessions
    }

    /**
     * Ingests a tree, reuses refs by structure signature and records the observation as sent.
     * When [since] equals the session's last snapshot id the result carries an incremental [ScreenDiff].
     */
    fun observe(
        sessionId: String,
        snapshot: UiTreeSnapshot,
        since: String? = null,
        maxNodes: Int = DEFAULT_MAX_NODES,
    ): ScreenObservation {
        val session = session(sessionId)
        val bound = bindNodes(session, flatten(snapshot, maxNodes), snapshot)
        val id = "s${++session.sequence}"
        val baseId = session.lastId
        val sameBase = since != null && since == baseId
        val diff = if (sameBase) diffAgainst(session.lastNodes, bound) else null

        val observation = ScreenObservation(
            snapshotId = id,
            baseSnapshotId = if (sameBase) baseId else null,
            packageName = snapshot.place?.packageName,
            nodes = bound,
            diff = diff,
            contentHash = fnv1a64Hex(bound.joinToString(";") { it.contentHash }),
        )

        session.lastId = id
        session.lastNodes = bound.associateBy { it.ref }
        session.sentByRef.clear()
        for (tracked in bound) {
            session.sentByRef[tracked.ref] = SentRef(tracked.ref, tracked.label, tracked.contentHash)
        }
        return observation
    }

    /**
     * Binds refs for a fresh act-time tree without touching the sent baseline. New structural keys
     * may receive refs; existing keys keep theirs.
     */
    fun bind(sessionId: String, snapshot: UiTreeSnapshot?, maxNodes: Int = DEFAULT_MAX_NODES): List<TrackedNode> {
        if (snapshot == null) return emptyList()
        return bindNodes(session(sessionId), flatten(snapshot, maxNodes), snapshot)
    }

    /**
     * Resolves [ref] against a freshly captured [snapshot], applying the stale-text guard.
     * A ref whose structure slot vanished is [RefResolution.Expired]; one whose label changed on a
     * non-editable node is [RefResolution.StaleText].
     */
    fun resolve(sessionId: String, ref: String, snapshot: UiTreeSnapshot?): RefResolution {
        val session = sessions[sessionId]
            ?: return RefResolution.Expired(ref, "Unknown session $sessionId; observe again")
        val known = session.sentByRef.containsKey(ref) || session.keyToRef.values.contains(ref)
        if (!known) {
            return RefResolution.Expired(ref, "$ref has never been issued by observe")
        }
        val bound = bind(sessionId, snapshot)
        val current = bound.firstOrNull { it.ref == ref }
            ?: return RefResolution.Expired(ref, "$ref is no longer on screen; observe again")
        val sent = session.sentByRef[ref]
        if (sent != null && !current.node.editable && sent.label.isNotBlank() && current.label != sent.label) {
            return RefResolution.StaleText(
                ref = ref,
                expectedLabel = sent.label,
                actualLabel = current.label,
                node = current.node,
                point = current.point,
            )
        }
        return RefResolution.Resolved(ref, current.node, current.point, current.label)
    }

    /** Last snapshot id issued for [sessionId], or null before the first observe. */
    fun lastSnapshotId(sessionId: String): String? = sessions[sessionId]?.lastId

    /**
     * Forgets the sent baseline (e.g. after a blocked app is withheld). Ref assignment history is
     * retained so later reads keep stable refs, mirroring R3 `ScreenRefs.withheld`.
     */
    fun withheld(sessionId: String) {
        val session = sessions[sessionId] ?: return
        session.lastId = null
        session.lastNodes = emptyMap()
        session.sentByRef.clear()
    }

    fun sessionCount(): Int = sessions.size

    fun clear(sessionId: String) {
        sessions.remove(sessionId)
    }

    // -- internals ---------------------------------------------------------------------------

    private fun session(sessionId: String): Session =
        sessions.getOrPut(sessionId) { Session() }

    private fun bindNodes(session: Session, ordered: List<UiNode>, snapshot: UiTreeSnapshot): List<TrackedNode> {
        val ordinals = HashMap<String, Int>()
        return ordered.map { node ->
            val signature = structureSignature(node)
            val ordinal = ordinals[signature] ?: 0
            ordinals[signature] = ordinal + 1
            val key = "$signature#$ordinal"
            val ref = session.keyToRef.getOrPut(key) { "@e${session.nextRef++}" }
            val bounds = normBounds(node, snapshot)
            TrackedNode(
                ref = ref,
                node = node,
                signature = signature,
                ordinal = ordinal,
                contentHash = contentHash(node, bounds),
                label = labelOf(node),
                bounds = bounds,
                point = centerPoint(bounds),
            )
        }
    }

    private fun diffAgainst(old: Map<String, TrackedNode>, now: List<TrackedNode>): ScreenDiff {
        val nowByRef = now.associateBy { it.ref }
        val added = now.filter { it.ref !in old }
        val changed = now.filter { it.ref in old && old[it.ref]!!.contentHash != it.contentHash }
        val removed = old.keys.filter { it !in nowByRef }
        return ScreenDiff(added = added, changed = changed, removed = removed)
    }

    companion object {
        const val DEFAULT_MAX_SESSIONS = 8
        const val DEFAULT_MAX_NODES = 1000
        private const val INITIAL_CAPACITY = 8
        private const val LOAD_FACTOR = 0.75f

        /** Structure signature required by the plugin contract. */
        fun structureSignature(node: UiNode): String = listOf(
            node.className.orEmpty(),
            node.viewId.orEmpty(),
            node.depth.toString(),
            node.indexInParent.toString(),
        ).joinToString("|")

        fun labelOf(node: UiNode): String = clean(node.text ?: node.desc.orEmpty())

        /** Canonical content hash input for one node. */
        fun contentHash(node: UiNode, norm: RectNorm? = null): String {
            val bounds = norm ?: node.normBounds
            val canonical = listOf(
                node.className.orEmpty(),
                node.text.orEmpty(),
                node.desc.orEmpty(),
                node.viewId.orEmpty(),
                "${bounds.left},${bounds.top},${bounds.right},${bounds.bottom}",
                node.clickable,
                node.longClickable,
                node.editable,
                node.scrollable,
                node.checkable,
                node.checked,
                node.enabled,
                node.visibleToUser,
            ).joinToString("|")
            return fnv1a64Hex(canonical)
        }

        /** 64-bit FNV-1a over UTF-8 bytes, rendered as unsigned hex (content matching, not secrecy). */
        fun fnv1a64Hex(text: String): String {
            var hash = FNV_OFFSET
            for (byte in text.encodeToByteArray()) {
                hash = hash xor (byte.toLong() and 0xFFL)
                hash *= FNV_PRIME
            }
            return hash.toULong().toString(16)
        }

        // Signed Long rendering of the unsigned FNV offset basis 0xcbf29ce484222325.
        private const val FNV_OFFSET: Long = -0x340d631b7bdddcdbL
        private const val FNV_PRIME: Long = 0x100000001b3L

        private fun clean(value: String): String =
            value.replace(WHITESPACE, " ").trim().take(300)

        private val WHITESPACE = Regex("\\s+")

        /**
         * Document-order flattening: DFS from [UiTreeSnapshot.rootId] via childIds, then any nodes
         * the root walk did not reach, in map iteration order.
         */
        fun flatten(snapshot: UiTreeSnapshot, maxNodes: Int): List<UiNode> {
            val nodes = snapshot.nodes
            if (nodes.isEmpty() || maxNodes <= 0) return emptyList()
            val out = mutableListOf<UiNode>()
            val seen = HashSet<String>()
            val rootId = snapshot.rootId?.takeIf { it in nodes }
            if (rootId != null) {
                walk(rootId, snapshot, out, seen, maxNodes)
            }
            if (out.size < maxNodes) {
                for (node in nodes.values) {
                    if (seen.add(node.id)) {
                        out += node
                        if (out.size >= maxNodes) break
                    }
                }
            }
            return out.take(maxNodes)
        }

        private fun walk(
            id: String,
            snapshot: UiTreeSnapshot,
            out: MutableList<UiNode>,
            seen: MutableSet<String>,
            maxNodes: Int,
        ) {
            if (out.size >= maxNodes) return
            val node = snapshot.nodes[id] ?: return
            if (!seen.add(id)) return
            out += node
            for (childId in node.childIds) {
                walk(childId, snapshot, out, seen, maxNodes)
                if (out.size >= maxNodes) return
            }
        }

        /** Effective normalized bounds: prefer the host grid, fall back to pixel conversion. */
        fun normBounds(node: UiNode, snapshot: UiTreeSnapshot?): RectNorm {
            val norm = node.normBounds
            if (!norm.isEmptyBounds()) return norm
            val width = snapshot?.screenWidth ?: 0
            val height = snapshot?.screenHeight ?: 0
            if (width <= 1 || height <= 1) return norm
            val px = node.bounds
            return RectNorm(
                left = grid(px.left, width),
                top = grid(px.top, height),
                right = grid(px.right, width),
                bottom = grid(px.bottom, height),
            )
        }

        fun RectNorm.isEmptyBounds(): Boolean = width == 0 && height == 0

        fun centerPoint(bounds: RectNorm): PointNorm =
            if (bounds.isEmptyBounds()) PointNorm(500, 500)
            else PointNorm(bounds.centerX.coerceIn(0, 999), bounds.centerY.coerceIn(0, 999))

        /** Pixels to the 0..999 grid (inverse of the host's pixel() up to rounding). */
        fun grid(pixel: Int, size: Int): Int =
            if (size <= 1) 0 else min(999, max(0, (pixel * 999.0 / (size - 1)).roundToInt()))
    }
}
