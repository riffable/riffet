package riffet.ui.state

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import riffet.cache.CachedTimeline
import riffet.cache.MAIN_LANE
import riffet.cache.SyncWindow
import riffet.cache.TimelineSnapshot
import riffet.contracts.NativeContext
import riffet.contracts.RiffetJson
import riffet.contracts.SyncFrame
import riffet.contracts.SyncMode
import riffet.contracts.SyncOutline
import riffet.contracts.TimelinePage
import riffet.contracts.TimelineRow
import riffet.core.PENDING_ROW_POS
import riffet.shared.SyncCursor

/** How a fetched page merges into [RowWindow]: `BEFORE`/`FROM` extend the window; `AROUND`/`LATEST` replace it. */
internal enum class PageMode { BEFORE, FROM, AROUND, LATEST }

/** Outcome of merging one HTTP page into [RowWindow]. */
internal data class PageMergeResult(
    val applied: Boolean,
    val added: Int = 0,
    val full: Boolean = false,
    val replaced: Boolean = false,
    val edgeChanged: Boolean = false,
)

/**
 * One lane's rows as its frames leave them: the window, the lane seq the window is current to
 * ([applied], what the device copy resumes from), a snapshot being received, whether a delta has
 * reached the head the hello named, and [windowEpoch] fencing any in-flight page across resets,
 * snapshots, and window replacements.
 */
internal class LaneRows(private val cap: SyncWindow) {
    val window = RowWindow(cap)
    val expansions = RowExpansions(this, cap.bytes)
    var applied: SyncCursor? = null
        private set
    private var parts: MutableList<TimelineRow>? = null
    private var head: Long? = null
    private var resetPending = false

    /** Set after HTTP 409 `SYNC_GENERATION_CHANGED` so edge probes stop paging until the stream's reset/snapshot arrives. */
    var generationStale = false
        private set

    var caughtUp = false
        private set

    /** Bumped on every snapshot, reset, or full window replacement so overtaken HTTP pages cannot land. */
    var windowEpoch: Long = 0L
        private set

    fun restore(stored: CachedTimeline) {
        val meta = stored.meta
        window.install(meta.generation, stored.rows, meta.hasBefore, meta.hasAfter, stored.sizes)
        window.drain()
        applied = meta.lastSeq?.let { SyncCursor(meta.generation, it) }
        resetPending = false
        generationStale = false
        windowEpoch += 1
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
        resetPending = false
        generationStale = false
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
        resetPending = false
        generationStale = false
        caughtUp = true
        windowEpoch += 1
        return true
    }

    /** True when the frame changed the window. */
    fun rows(frame: SyncFrame.Rows): Boolean {
        val changed = window.apply(frame.upserts, frame.deletes.orEmpty(), seq = frame.to)
        applied = SyncCursor(frame.generation, frame.to)
        head?.let { if (frame.to >= it) caughtUp = true }
        return changed
    }

    fun reset() {
        applied = null
        parts = mutableListOf()
        head = null
        resetPending = true
        generationStale = false
        caughtUp = false
        windowEpoch += 1
    }

    fun markGenerationStale() {
        generationStale = true
    }

    /**
     * Explicit caught-up control frame: `rows` frames queue behind control frames on the server, so
     * compare `frame.headSeq` against what this lane has actually applied before marking caught up.
     */
    fun markCaughtUp(frame: SyncFrame.CaughtUp): Boolean {
        if (parts != null || resetPending || caughtUp) return false
        if (frame.generation != window.generation) return false
        val target = maxOf(head ?: 0L, frame.headSeq)
        head = target
        if ((applied?.seq ?: -1L) < target) return false
        caughtUp = true
        return true
    }

    /** The server went quiet after a hello: nothing more is coming, whatever the head said. */
    fun heartbeat(): Boolean {
        if (parts != null || resetPending || caughtUp) return false
        caughtUp = true
        return true
    }

    /** A dial after this asks for a fresh snapshot. */
    fun forgetCursor() {
        applied = null
    }

    /** Applies a page; `applied = false` when it belongs to another generation or a reset is pending. */
    fun page(mode: PageMode, page: TimelinePage): PageMergeResult {
        if (resetPending || page.generation != window.generation) return PageMergeResult(applied = false)
        val result = window.mergePage(mode, page)
        if (result.replaced) windowEpoch += 1
        return result
    }

    /**
     * What the device stores of this lane: only a window that still reaches the live head (`!hasAfter`),
     * and capped to a compact live tail so reopening paints quickly, resumes by delta, and retains
     * headroom for paging older rows without immediate bottom eviction.
     */
    fun capture(sessionId: String, context: NativeContext?, activity: String?, outline: SyncOutline?, synced: Boolean): TimelineSnapshot? {
        val generation = window.generation ?: return null
        if (window.hasAfter || parts != null || resetPending) return null
        val seq = applied?.takeIf { it.generation == generation }?.seq
        val tailLimit = cacheTailLimit(cap)
        val useTail = tailLimit != null && (window.size > tailLimit.rows || window.totalBytes > tailLimit.bytes)
        val tailSlice = if (useTail) {
            val (slice, trimmedBefore) = window.tail(tailLimit)
            // Validate before draining changed/deleted so a bailed capture never discards dirty keys.
            if ((trimmedBefore && slice.none { it.pos < PENDING_ROW_POS }) || (slice.isEmpty() && window.size > 0)) return null
            slice to trimmedBefore
        } else null
        val (changed, deleted) = window.drain()
        val rows: List<TimelineRow>
        val hasBefore: Boolean
        val effectiveChanged: Set<String>?
        val effectiveDeleted: Set<String>
        if (tailSlice != null) {
            rows = tailSlice.first
            hasBefore = tailSlice.second
            effectiveChanged = null
            effectiveDeleted = emptySet()
            // The disk copy now holds a trimmed subset of the in-memory window; force a full rewrite
            // if the window later shrinks back below `tailLimit` so omitted older rows are not lost.
            if (rows.size < window.size) window.markRewrite()
        } else {
            rows = window.list
            hasBefore = window.hasBefore
            effectiveChanged = changed
            effectiveDeleted = deleted
        }
        return TimelineSnapshot(
            sessionId = sessionId,
            lane = MAIN_LANE,
            generation = generation,
            lastSeq = seq,
            hasBefore = hasBefore,
            hasAfter = false,
            rows = rows,
            changed = effectiveChanged,
            deleted = effectiveDeleted,
            context = context,
            activity = activity,
            outline = outline,
            synced = synced,
            sizes = window.sizes(),
        )
    }

    private companion object {
        const val CACHE_TAIL_ROWS = 400
        const val CACHE_TAIL_BYTES = 1L * 1024L * 1024L

        fun cacheTailLimit(cap: SyncWindow): SyncWindow? =
            if (cap.rows >= 600 && cap.bytes >= 2L * 1024L * 1024L) SyncWindow(CACHE_TAIL_ROWS, CACHE_TAIL_BYTES) else null
    }
}

private enum class EvictEnd { TOP, BOTTOM }

private class RecentChange(val seq: Long, val row: TimelineRow?)

/**
 * A lane's rows in `pos` order, capped at [cap], with separate `placed` and `pending` arrays so
 * pending prompts (`pos >= PENDING_ROW_POS`) are never mistaken for `lastPos` or evicted ahead of
 * real rows. Over the cap, eviction drops **whole `pos` groups** from the end away from the reader.
 *
 * While any HTTP page is in flight ([beginPage]/[endPage]), every SSE upsert and delete is noted in
 * [recent] — even outside the current window — so [mergePage] never resurrects deleted rows or
 * overwrites newer stream updates.
 */
internal class RowWindow(private val cap: SyncWindow) {
    var generation: String? = null
        private set
    var hasBefore = false
        private set
    var hasAfter = false
        private set

    /**
     * Which end the reader is nearer to, as reported by the view: `true` near the live/bottom end,
     * `false` scrolled up near the top, `null` when no view has reported yet.
     */
    var readerAtEnd: Boolean? = null
        private set

    /** True when the last older page did not fit beside the reader's end; cleared when leaving the end. */
    var olderFull = false
        private set

    /** Symmetric guard for newer pages (`FROM`): true when the last newer page did not fit while reading near the top. */
    var newerFull = false
        private set

    private var placed = ArrayList<TimelineRow>()
    private var pending = ArrayList<TimelineRow>()
    private val byKey = HashMap<String, TimelineRow>()
    private val sizes = HashMap<String, Int>()
    private var bytes = 0L
    private var changed: MutableSet<String>? = mutableSetOf()
    private val deleted = mutableSetOf<String>()
    private var recent: HashMap<String, RecentChange>? = null
    private var pageRequests = 0
    private var cachedList: List<TimelineRow>? = null

    val list: List<TimelineRow>
        get() = cachedList ?: ArrayList<TimelineRow>(placed.size + pending.size).apply {
            addAll(placed)
            addAll(pending)
        }.also { cachedList = it }

    val size: Int get() = placed.size + pending.size
    val totalBytes: Long get() = bytes

    /** The oldest and newest placed rows; pending rows sit after all of them. */
    val firstPos: Long? get() = placed.firstOrNull()?.pos
    val lastPos: Long? get() = placed.lastOrNull()?.pos

    fun row(key: String): TimelineRow? = byKey[key]

    fun updateReaderAtEnd(atEnd: Boolean) {
        readerAtEnd = atEnd
        if (!atEnd) olderFull = false
        if (atEnd) newerFull = false
    }

    /** A page request starts; until the last one ends, stream mutations are recorded in [recent]. */
    fun beginPage() {
        if (pageRequests++ == 0) recent = HashMap()
    }

    fun endPage() {
        if (pageRequests > 0 && --pageRequests == 0) recent = null
    }

    /** [sizes], when given, are [rows]' wire sizes in order (the device copy read them off its log), so none is encoded again. */
    fun install(generation: String, rows: List<TimelineRow>, hasBefore: Boolean, hasAfter: Boolean = false, sizes: List<Int>? = null) {
        this.generation = generation
        this.hasBefore = hasBefore
        this.hasAfter = hasAfter
        this.olderFull = false
        this.newerFull = false
        placed.clear()
        pending.clear()
        byKey.clear()
        this.sizes.clear()
        bytes = 0
        cachedList = null
        val known = sizes?.takeIf { it.size == rows.size }
        rows.forEachIndexed { index, row ->
            val held = byKey[row.key]
            if (held == null) {
                insert(row, known?.get(index))
            } else if (row.seq >= held.seq) {
                removeRow(row.key, trackDelete = false)
                insert(row, known?.get(index))
            }
        }
        changed = null
        deleted.clear()
        evict(EvictEnd.TOP)
    }

    /** A `rows` frame; true when the window changed. [seq] is the frame's `to` for delete ordering. */
    fun apply(upserts: List<TimelineRow>, deletes: List<String>, seq: Long = 0L): Boolean {
        var any = false
        for (key in deletes) {
            if (seq > 0L) noteRecent(key, seq, null)
            val held = byKey[key]
            if (held != null && seq > 0L && held.seq > seq) continue
            if (removeRow(key, trackDelete = true)) any = true
        }
        for (row in upserts) {
            noteRecent(row.key, row.seq, row)
            val held = byKey[row.key]
            if (held != null && held.seq > row.seq) continue
            val fits = covers(row.pos)
            if (held != null) {
                removeRow(row.key, trackDelete = !fits)
                any = true
            }
            if (fits) {
                insert(row)
                changed?.add(row.key)
                deleted -= row.key
                any = true
            }
        }
        if (!any) return false
        evict(if (readerAtEnd == false) EvictEnd.BOTTOM else EvictEnd.TOP)
        return true
    }

    /** Merges an HTTP page with in-flight stream reconciliation (`recent`), newest version winning. */
    fun mergePage(mode: PageMode, page: TimelinePage): PageMergeResult {
        val incoming = LinkedHashMap<String, TimelineRow>(page.rows.size)
        for (row in page.rows) incoming[row.key] = row
        val placedIn = page.rows.filter { it.pos < PENDING_ROW_POS }
        val low = when (mode) {
            PageMode.FROM -> lastPos ?: Long.MIN_VALUE
            else -> if (page.hasBefore) placedIn.firstOrNull()?.pos ?: Long.MIN_VALUE else Long.MIN_VALUE
        }
        val high = when (mode) {
            PageMode.BEFORE -> firstPos ?: Long.MAX_VALUE
            PageMode.LATEST -> Long.MAX_VALUE
            else -> if (page.hasAfter) placedIn.lastOrNull()?.pos ?: Long.MAX_VALUE else Long.MAX_VALUE
        }
        recent?.forEach { (key, change) ->
            val known = incoming[key]
            if (known != null && known.seq >= change.seq) return@forEach
            val row = change.row
            if (row == null) {
                incoming.remove(key)
            } else {
                val inside = if (row.pos >= PENDING_ROW_POS) mode != PageMode.BEFORE else row.pos in low..high
                if (inside) incoming[key] = row else incoming.remove(key)
            }
        }
        if (mode == PageMode.AROUND || mode == PageMode.LATEST) {
            val beforeKeys = byKey.keys.toSet()
            val preservedPending = if (mode == PageMode.AROUND) pending.filter { it.key !in incoming } else emptyList()
            val merged = ArrayList<TimelineRow>(incoming.size + preservedPending.size).apply {
                addAll(incoming.values)
                addAll(preservedPending)
            }
            // Carry newer held versions across a jump so the stream never steps backwards.
            val reconciled = merged.map { row -> byKey[row.key]?.takeIf { it.seq > row.seq } ?: row }
            install(page.generation, reconciled, page.hasBefore, page.hasAfter)
            val added = byKey.keys.count { it !in beforeKeys }
            return PageMergeResult(applied = true, added = added, full = false, replaced = true, edgeChanged = true)
        }
        val beforeEdges = hasBefore to hasAfter
        val addedKeys = ArrayList<String>()
        for (row in incoming.values) {
            val held = byKey[row.key]
            if (held != null && held.seq >= row.seq) continue
            if (held != null) removeRow(row.key, trackDelete = false) else addedKeys += row.key
            insert(row)
            changed?.add(row.key)
            deleted -= row.key
        }
        if (mode == PageMode.BEFORE) hasBefore = page.hasBefore else hasAfter = page.hasAfter
        val edgeBefore = if (mode == PageMode.BEFORE) placed.firstOrNull()?.key else placed.lastOrNull()?.key
        val evictFrom = when (mode) {
            PageMode.BEFORE -> if (readerAtEnd == true) EvictEnd.TOP else EvictEnd.BOTTOM
            PageMode.FROM -> if (readerAtEnd == false) EvictEnd.BOTTOM else EvictEnd.TOP
            PageMode.AROUND, PageMode.LATEST -> EvictEnd.TOP
        }
        evict(evictFrom)
        val kept = addedKeys.count { it in byKey }
        val edgeAfter = if (mode == PageMode.BEFORE) placed.firstOrNull()?.key else placed.lastOrNull()?.key
        val full = kept == 0 && edgeAfter != edgeBefore
        if (mode == PageMode.BEFORE) olderFull = full else newerFull = full
        return PageMergeResult(applied = true, added = kept, full = full, replaced = false, edgeChanged = beforeEdges != (hasBefore to hasAfter))
    }

    /** The newest whole-`pos` groups + pending rows within [limit], for the compact device copy. */
    fun tail(limit: SyncWindow): Pair<List<TimelineRow>, Boolean> {
        var rows = pending.size
        var total = pending.sumOf { (sizes[it.key] ?: 0).toLong() }
        if (rows > limit.rows || total > limit.bytes) return emptyList<TimelineRow>() to (placed.isNotEmpty() || hasBefore)
        var start = placed.size
        while (start > 0) {
            val pos = placed[start - 1].pos
            var from = start
            var cost = 0L
            while (from > 0 && placed[from - 1].pos == pos) {
                from -= 1
                cost += sizes[placed[from].key] ?: 0
            }
            val group = start - from
            if (start < placed.size && (rows + group > limit.rows || total + cost > limit.bytes)) break
            if (start == placed.size && (rows + group > limit.rows || total + cost > limit.bytes)) {
                if (rows == 0) {
                    start = from
                    rows += group
                    total += cost
                }
                break
            }
            rows += group
            total += cost
            start = from
        }
        val slice = ArrayList<TimelineRow>(placed.size - start + pending.size)
        for (index in start until placed.size) slice.add(placed[index])
        slice.addAll(pending)
        return slice to (start > 0 || hasBefore)
    }

    /** What changed since the previous call; null keys mean the whole window was replaced. */
    fun drain(): Pair<Set<String>?, Set<String>> {
        val result = changed?.toSet() to deleted.toSet()
        changed = mutableSetOf()
        deleted.clear()
        return result
    }

    /** The next save rewrites the stored copy whole, e.g. after a failed write or trimmed tail save. */
    fun markRewrite() {
        changed = null
        deleted.clear()
    }

    /** Every held row's wire size by key, for the device copy to cap and write without encoding them again. */
    fun sizes(): Map<String, Int> = HashMap(sizes)

    private fun covers(pos: Long): Boolean {
        if (pos >= PENDING_ROW_POS) return true
        val first = placed.firstOrNull()?.pos
        val last = placed.lastOrNull()?.pos
        if (first == null || last == null) return !hasAfter
        return (!hasBefore || pos >= first) && (!hasAfter || pos <= last)
    }

    private fun noteRecent(key: String, seq: Long, row: TimelineRow?) {
        val map = recent ?: return
        val held = map[key]
        if (held == null || held.seq <= seq) map[key] = RecentChange(seq, row)
    }

    private fun evict(from: EvictEnd) {
        var rows = size
        var total = bytes
        var cut = 0
        // Always keep at least one placed `pos` group so the window keeps its paging anchor.
        while (cut < placed.size - 1 && (rows > cap.rows || total > cap.bytes)) {
            val pos = placed[if (from == EvictEnd.TOP) cut else placed.size - 1 - cut].pos
            var groupEnd = cut
            var groupBytes = 0L
            while (groupEnd < placed.size) {
                val candidate = placed[if (from == EvictEnd.TOP) groupEnd else placed.size - 1 - groupEnd]
                if (candidate.pos != pos) break
                groupBytes += sizes[candidate.key] ?: 0
                groupEnd += 1
            }
            if (groupEnd >= placed.size) break
            rows -= (groupEnd - cut)
            total -= groupBytes
            cut = groupEnd
        }
        if (cut == 0) return
        val gone = if (from == EvictEnd.TOP) {
            val dropped = placed.subList(0, cut).toList()
            placed = ArrayList(placed.subList(cut, placed.size))
            dropped
        } else {
            val keep = placed.size - cut
            val dropped = placed.subList(keep, placed.size).toList()
            placed = ArrayList(placed.subList(0, keep))
            dropped
        }
        for (row in gone) {
            byKey.remove(row.key)
            sizes.remove(row.key)?.let { bytes -= it }
            changed?.remove(row.key)
            deleted += row.key
        }
        if (from == EvictEnd.TOP) hasBefore = true else hasAfter = true
        cachedList = null
    }

    private fun insert(row: TimelineRow, known: Int? = null) {
        val target = if (row.pos >= PENDING_ROW_POS) pending else placed
        var low = 0
        var high = target.size
        while (low < high) {
            val mid = (low + high) ushr 1
            if (ORDER.compare(target[mid], row) < 0) low = mid + 1 else high = mid
        }
        target.add(low, row)
        sizes.remove(row.key)?.let { bytes -= it }
        val size = known ?: rowBytes(row)
        sizes[row.key] = size
        bytes += size
        byKey[row.key] = row
        cachedList = null
    }

    private fun removeRow(key: String, trackDelete: Boolean): Boolean {
        val held = byKey.remove(key) ?: return false
        val target = if (held.pos >= PENDING_ROW_POS) pending else placed
        var low = 0
        var high = target.size
        while (low < high) {
            val mid = (low + high) ushr 1
            if (target[mid].pos < held.pos) low = mid + 1 else high = mid
        }
        while (low < target.size && target[low].pos == held.pos) {
            if (target[low].key == key) {
                target.removeAt(low)
                break
            }
            low += 1
        }
        sizes.remove(key)?.let { bytes -= it }
        changed?.remove(key)
        if (trackDelete) deleted += key
        cachedList = null
        return true
    }

    private companion object {
        /** Deterministic position order: `pos`, then timestamp, then stable row key. */
        val ORDER = compareBy<TimelineRow> { it.pos }.thenBy { it.event.createdAt }.thenBy { it.key }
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
