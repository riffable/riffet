package riffet.ui.state

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import riffet.cache.CachedTimeline
import riffet.cache.MAIN_LANE
import riffet.cache.SyncWindow
import riffet.cache.TimelineSnapshot
import riffet.contracts.NativeContext
import riffet.contracts.SyncFrame
import riffet.contracts.SyncMode
import riffet.contracts.SyncOutline
import riffet.contracts.TimelinePage
import riffet.contracts.TimelineRow
import riffet.contracts.RiffetJson
import riffet.core.PENDING_ROW_POS
import riffet.shared.SyncCursor
import riffet.shared.TimelineAnchor

/**
 * One lane's rows as its frames leave them: the window, the lane seq the window is current to
 * ([applied], what the device copy resumes from), a snapshot being received, and whether a delta has
 * reached the head the hello named.
 */
internal class LaneRows(cap: SyncWindow) {
    val window = RowWindow(cap)
    var applied: SyncCursor? = null
        private set
    private var parts: MutableList<TimelineRow>? = null
    private var head: Long? = null
    var caughtUp = false
        private set

    fun restore(stored: CachedTimeline) {
        val meta = stored.meta
        window.install(meta.generation, stored.rows, meta.hasBefore, meta.hasAfter, stored.sizes)
        window.drain()
        applied = meta.lastSeq?.let { SyncCursor(meta.generation, it) }
    }

    /** True when the hello says the window is already at the head. */
    fun hello(frame: SyncFrame.Hello): Boolean {
        val resumed = frame.mode == SyncMode.DELTA && applied?.generation == frame.generation
        if (!resumed) {
            applied = null
            parts = mutableListOf()
            caughtUp = false
            head = null
            return false
        }
        // A snapshot cut short by a redial is not resumed by a delta.
        parts = null
        head = frame.headSeq
        caughtUp = (applied?.seq ?: -1) >= frame.headSeq
        return caughtUp
    }

    /** True once a snapshot is complete and has replaced the window. */
    fun snapshot(frame: SyncFrame.Snapshot): Boolean {
        val received = parts ?: mutableListOf<TimelineRow>().also { parts = it }
        received += frame.rows
        if (!frame.final) return false
        window.install(frame.generation, received, frame.hasBefore)
        applied = SyncCursor(frame.generation, frame.asOfSeq)
        parts = null
        head = null
        caughtUp = true
        return true
    }

    /** True when the frame changed the window. */
    fun rows(frame: SyncFrame.Rows): Boolean {
        val changed = window.apply(frame.upserts, frame.deletes.orEmpty())
        applied = SyncCursor(frame.generation, frame.to)
        head?.let { if (frame.to >= it) caughtUp = true }
        return changed
    }

    fun reset() {
        applied = null
        parts = mutableListOf()
        head = null
        caughtUp = false
    }

    /** The server went quiet after a hello: nothing more is coming, whatever the head said. */
    fun heartbeat(): Boolean {
        if (parts != null || caughtUp) return false
        caughtUp = true
        return true
    }

    /** A dial after this asks for a fresh snapshot. */
    fun forgetCursor() {
        applied = null
    }

    /** Applies a page; false when it belongs to another generation (the stream's reset will follow). */
    fun page(anchor: TimelineAnchor, page: TimelinePage): Boolean {
        if (page.generation != window.generation) return false
        when (anchor) {
            TimelineAnchor.BEFORE -> window.prepend(page.rows, page.hasBefore)
            TimelineAnchor.FROM -> window.appendPage(page.rows, page.hasAfter)
            TimelineAnchor.AROUND -> window.around(page.generation, page.rows, page.hasBefore, page.hasAfter)
        }
        return true
    }

    /** What the device stores of this lane: not resumable while the window is away from the head. */
    fun capture(sessionId: String, context: NativeContext?, activity: String?, outline: SyncOutline?, synced: Boolean): TimelineSnapshot? {
        val generation = window.generation ?: return null
        val (changed, deleted) = window.drain()
        val seq = applied?.takeIf { it.generation == generation && !window.hasAfter && parts == null }?.seq
        return TimelineSnapshot(
            sessionId = sessionId,
            lane = MAIN_LANE,
            generation = generation,
            lastSeq = seq,
            hasBefore = window.hasBefore,
            hasAfter = window.hasAfter,
            rows = window.list,
            changed = changed,
            deleted = deleted,
            context = context,
            activity = activity,
            outline = outline,
            synced = synced,
            sizes = window.sizes(),
        )
    }
}

/**
 * A lane's rows in `pos` order, capped at [cap], with what changed since the last [drain] (null
 * when the whole window was replaced). Rows past the end are not taken while [hasAfter].
 */
internal class RowWindow(private val cap: SyncWindow) {
    var generation: String? = null
        private set
    var hasBefore = false
        private set
    var hasAfter = false
        private set
    var list: List<TimelineRow> = emptyList()
        private set
    private val byKey = HashMap<String, TimelineRow>()
    private val sizes = HashMap<String, Int>()
    private var bytes = 0L
    private var changed: MutableSet<String>? = mutableSetOf()
    private val deleted = mutableSetOf<String>()

    val size: Int get() = list.size

    /** The oldest real row; pending rows sit after all of them. */
    val firstPos: Long? get() = list.firstOrNull { it.pos < PENDING_ROW_POS }?.pos
    val lastPos: Long? get() = list.lastOrNull { it.pos < PENDING_ROW_POS }?.pos

    fun row(key: String): TimelineRow? = byKey[key]

    /** [sizes], when given, are [rows]' wire sizes in order (the device copy read them off its log), so none is encoded again. */
    fun install(generation: String, rows: List<TimelineRow>, hasBefore: Boolean, hasAfter: Boolean = false, sizes: List<Int>? = null) {
        this.generation = generation
        this.hasBefore = hasBefore
        this.hasAfter = hasAfter
        byKey.clear()
        this.sizes.clear()
        bytes = 0
        val known = sizes?.takeIf { it.size == rows.size }
        rows.forEachIndexed { index, row -> put(row, known?.get(index)) }
        list = byKey.values.sortedWith(ORDER)
        changed = null
        deleted.clear()
        trimOldest()
    }

    /** A `rows` frame; true when the window changed. */
    fun apply(upserts: List<TimelineRow>, deletes: List<String>): Boolean {
        // A row outside the held range belongs to rows not held: before the window's start while
        // older rows exist, or past its end while away from the head. A held row that moved there
        // leaves, so the window's edges stay the paging cursors; the page that reaches it brings it back.
        val start = if (hasBefore) firstPos else null
        val end = if (hasAfter) lastPos else null
        var reorder = false
        var any = false
        for (row in upserts) {
            val held = byKey[row.key]
            if ((start != null && row.pos < start) || (end != null && row.pos > end)) {
                if (held != null && remove(row.key)) any = true
                continue
            }
            if (held == null || held.pos != row.pos) reorder = true
            put(row)
            changed?.add(row.key)
            deleted -= row.key
            any = true
        }
        for (key in deletes) if (remove(key)) any = true
        if (!any) return false
        list = if (reorder) byKey.values.sortedWith(ORDER) else list.mapNotNull { byKey[it.key] }
        if (!hasAfter) trimOldest()
        return true
    }

    /** Older rows paged in; past the cap the newest go and the window is away from the head. */
    fun prepend(rows: List<TimelineRow>, hasBefore: Boolean) {
        for (row in rows) if (row.key !in byKey) {
            put(row)
            changed?.add(row.key)
        }
        this.hasBefore = hasBefore
        list = byKey.values.sortedWith(ORDER)
        while (list.size > 1 && (list.size > cap.rows || bytes > cap.bytes)) {
            hasAfter = true
            drop(list.last().key)
            list = list.dropLast(1)
        }
    }

    /** Newer rows paged in while away from the head; past the cap the oldest go. */
    fun appendPage(rows: List<TimelineRow>, hasAfter: Boolean) {
        for (row in rows) {
            put(newest(row))
            changed?.add(row.key)
        }
        this.hasAfter = hasAfter
        list = byKey.values.sortedWith(ORDER)
        trimOldest()
    }

    /** The rows around a jump; a row the stream already brought further keeps that version. */
    fun around(generation: String, rows: List<TimelineRow>, hasBefore: Boolean, hasAfter: Boolean) =
        install(generation, rows.map(::newest), hasBefore, hasAfter)

    /** A page is read apart from the stream: a version of a row it already brought is not taken back. */
    private fun newest(row: TimelineRow): TimelineRow = byKey[row.key]?.takeIf { it.seq > row.seq } ?: row

    /** What changed since the previous call; null keys mean the whole window was replaced. */
    fun drain(): Pair<Set<String>?, Set<String>> {
        val result = changed?.toSet() to deleted.toSet()
        changed = mutableSetOf()
        deleted.clear()
        return result
    }

    /** The next save rewrites the stored copy whole, e.g. after a failed write. */
    fun markRewrite() {
        changed = null
        deleted.clear()
    }

    private fun trimOldest() {
        var cut = 0
        while (list.size - cut > 1 && (list.size - cut > cap.rows || bytes > cap.bytes)) {
            drop(list[cut].key)
            cut += 1
        }
        if (cut > 0) {
            hasBefore = true
            list = list.subList(cut, list.size).toList()
        }
    }

    /** Every held row's wire size by key, for the device copy to cap and write without encoding them again. */
    fun sizes(): Map<String, Int> = HashMap(sizes)

    private fun put(row: TimelineRow, known: Int? = null) {
        sizes.remove(row.key)?.let { bytes -= it }
        val size = known ?: rowBytes(row)
        sizes[row.key] = size
        bytes += size
        byKey[row.key] = row
    }

    private fun remove(key: String): Boolean {
        if (byKey.remove(key) == null) return false
        sizes.remove(key)?.let { bytes -= it }
        changed?.remove(key)
        deleted += key
        return true
    }

    private fun drop(key: String) {
        remove(key)
    }

    private companion object {
        /** By position; pending rows share one, and keep the order they were sent in. */
        val ORDER = compareBy<TimelineRow> { it.pos }.thenBy { it.event.createdAt }
    }
}

/** A row's size as the wire carries it: what the window's byte cap counts. */
private fun rowBytes(row: TimelineRow): Int = RiffetJson.instance.encodeToString(TimelineRow.serializer(), row).encodeToByteArray().size

/** [row] with the full content of its blob: the whole row when the blob is one, else its full text. */
internal fun expandedRow(row: TimelineRow, blob: String): TimelineRow? {
    // A whole row's blob is the server's row content, which carries no `seq` or `rev`: those
    // belong to the lane, so the held row lends them. Without them no tool row could be expanded.
    val whole = runCatching {
        val content = RiffetJson.instance.parseToJsonElement(blob) as JsonObject
        val placed = JsonObject(content + listOfNotNull(
            ("seq" to JsonPrimitive(row.seq)).takeIf { "seq" !in content },
            ("rev" to JsonPrimitive(row.rev)).takeIf { "rev" !in content },
        ))
        RiffetJson.instance.decodeFromJsonElement(TimelineRow.serializer(), placed)
    }.getOrNull()
    if (whole != null && whole.key == row.key && whole.body !is TimelineRow.Body.Unknown) return whole.copy(seq = row.seq, truncated = null)
    val body = when (val held = row.body) {
        is TimelineRow.Body.User -> held.copy(text = blob)
        is TimelineRow.Body.Assistant -> held.copy(text = blob)
        is TimelineRow.Body.Thought -> held.copy(text = blob)
        is TimelineRow.Body.Status -> held.copy(text = blob)
        else -> return null
    }
    return row.copy(body = body, truncated = null)
}
